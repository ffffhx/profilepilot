import { isGoogleLoginCookie } from "../shared/login-notice";
import {
  chromeCookieToCdpCookieParam,
  extractCookieHost,
  type CdpCookieParam,
  type CdpCookieRecord,
  type ChromeCookieRecord,
  type LoginStateOriginEntry,
  type StagedLoginState
} from "./account-sync";
import { CdpBrowserClient, requestCdpVersionInfo } from "./cdp-client";
import { isRecord } from "./fs-util";
import {
  extractOriginHost,
  filterLoginState,
  hostMatchesDomainFilters,
  normalizeDomainFilters,
  type FilteredLoginStateResult
} from "./login-state-bundle";
import { ProfileManagerError } from "./profile-manager-error";

const EMPTY_HTML_BASE64 = Buffer.from("<!doctype html><title></title>", "utf8").toString("base64");
const DEFAULT_MAX_LOCAL_STORAGE_ORIGINS = 40;
const ORIGIN_NAV_TIMEOUT_MS = 5_000;

export interface ExportCdpLoginStateOptions {
  homeDir?: string;
  domains?: readonly string[] | null;
  includeGoogle?: boolean;
  includeLocalStorage?: boolean;
  maxLocalStorageOrigins?: number;
}

export interface InjectCdpLoginStateOptions {
  homeDir?: string;
  allowPartial?: boolean;
}

export interface InjectCdpLoginStateResult {
  cookiesRequested: number;
  cookiesApplied: number;
  originsRequested: number;
  originsApplied: number;
  originsSkipped: string[];
}

export function assertCompleteCdpLoginStateInjection(result: InjectCdpLoginStateResult): void {
  if (
    result.originsSkipped.length > 0 ||
    result.cookiesApplied !== result.cookiesRequested ||
    result.originsApplied !== result.originsRequested
  ) {
    throw new ProfileManagerError(
      `CDP 登录态注入未全部成功（Cookies ${result.cookiesApplied}/${result.cookiesRequested}，localStorage 站点 ${result.originsApplied}/${result.originsRequested}，失败/跳过 ${result.originsSkipped.length} 个），已中止并保留暂存状态以便重试。`,
      "CDP_LOGIN_STATE_PARTIAL_FAILURE",
      {
        cookiesRequested: result.cookiesRequested,
        cookiesApplied: result.cookiesApplied,
        originsRequested: result.originsRequested,
        originsApplied: result.originsApplied,
        originsSkipped: result.originsSkipped
      }
    );
  }
}

interface TargetInfoEntry {
  targetId?: string;
  type?: string;
  url?: string;
}

async function withSyntheticOriginSession<T>(
  client: CdpBrowserClient,
  run: (visitOrigin: (origin: string) => Promise<boolean>, sessionId: string) => Promise<T>
): Promise<T> {
  const created = await client.send<{ targetId?: string }>(
    "Target.createTarget",
    { url: "about:blank" },
    10_000
  );
  const targetId = created?.targetId;
  if (!targetId) {
    throw new ProfileManagerError("无法在目标浏览器中创建临时存储同步页面。", "CDP_TARGET_CREATE_FAILED");
  }

  let sessionId: string | undefined;
  let loadResolver: (() => void) | null = null;
  const previousOnEvent = client.onEvent;

  try {
    const attached = await client.send<{ sessionId?: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
      10_000
    );
    sessionId = attached?.sessionId;
    if (!sessionId) {
      throw new ProfileManagerError("无法附着临时存储同步页面。", "CDP_TARGET_ATTACH_FAILED");
    }

    const activeSessionId = sessionId;
    client.onEvent = (method, params, eventSessionId) => {
      previousOnEvent?.(method, params, eventSessionId);
      if (eventSessionId !== activeSessionId) return;
      if (method === "Fetch.requestPaused" && isRecord(params) && typeof params.requestId === "string") {
        // Intercept every navigation/subresource request with an empty HTML document so
        // localStorage can be read/written for the origin with zero network traffic.
        void client
          .send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
              body: EMPTY_HTML_BASE64
            },
            5_000,
            activeSessionId
          )
          .catch(() => undefined);
        return;
      }
      if (method === "Page.loadEventFired" || method === "Page.domContentEventFired") {
        const resolve = loadResolver;
        loadResolver = null;
        resolve?.();
      }
    };

    await client.send("Page.enable", {}, 5_000, activeSessionId);
    await client.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, 5_000, activeSessionId);

    const visitOrigin = async (origin: string): Promise<boolean> => {
      let parsedOrigin: string;
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
        parsedOrigin = parsed.origin;
      } catch {
        return false;
      }

      const loaded = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (loadResolver === finish) loadResolver = null;
          resolve();
        }, ORIGIN_NAV_TIMEOUT_MS);
        const finish = (): void => {
          clearTimeout(timer);
          resolve();
        };
        loadResolver = finish;
      });

      const nav = await client.send<{ errorText?: string }>(
        "Page.navigate",
        { url: `${parsedOrigin}/` },
        ORIGIN_NAV_TIMEOUT_MS,
        activeSessionId
      );
      if (nav?.errorText) {
        loadResolver = null;
        return false;
      }
      await loaded;

      const check = await client.send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        { expression: "window.location.origin", returnByValue: true },
        5_000,
        activeSessionId
      );
      return check?.result?.value === parsedOrigin;
    };

    return await run(visitOrigin, activeSessionId);
  } finally {
    client.onEvent = previousOnEvent;
    if (sessionId) {
      await client.send("Fetch.disable", {}, 2_000, sessionId).catch(() => undefined);
    }
    await client.send("Target.closeTarget", { targetId }, 3_000).catch(() => undefined);
  }
}

function collectCandidateOrigins(
  targets: readonly TargetInfoEntry[],
  cookies: readonly CdpCookieParam[],
  normalizedFilters: readonly string[],
  includeGoogle: boolean,
  maxOrigins: number
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const coveredHosts = new Set<string>();

  const tryAddOrigin = (rawOrigin: string): void => {
    if (ordered.length >= maxOrigins) return;
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
    const host = parsed.hostname.toLowerCase();
    if (!hostMatchesDomainFilters(host, normalizedFilters)) return;
    if (!includeGoogle && isGoogleLoginCookie({ url: parsed.origin })) return;
    if (seen.has(parsed.origin)) return;
    seen.add(parsed.origin);
    coveredHosts.add(host);
    ordered.push(parsed.origin);
  };

  // Prioritize open page targets because they preserve exact scheme + port (e.g., 127.0.0.1:<port>).
  for (const target of targets) {
    if (target.type === "page" && typeof target.url === "string" && /^https?:\/\//.test(target.url)) {
      tryAddOrigin(target.url);
    }
  }

  // Also include cookie hosts that are not already represented by an open tab.
  for (const cookie of cookies) {
    const host = extractCookieHost(cookie);
    if (!host || coveredHosts.has(host)) continue;
    const scheme = cookie.secure ? "https" : "http";
    tryAddOrigin(`${scheme}://${host}`);
  }

  return ordered;
}

export async function exportLoginStateOverCdp(
  cdpPort: number,
  options: ExportCdpLoginStateOptions = {}
): Promise<FilteredLoginStateResult> {
  const hasExplicitDomainFilter = options.domains !== undefined && options.domains !== null;
  const normalizedFilters = hasExplicitDomainFilter ? normalizeDomainFilters(options.domains) : [];
  if (hasExplicitDomainFilter && normalizedFilters.length === 0) {
    throw new ProfileManagerError(
      "域名白名单（--domains）无效：规范化后为空，已拒绝回退为全量导出。",
      "INVALID_ARGUMENTS"
    );
  }

  const version = await requestCdpVersionInfo(cdpPort, options.homeDir);
  if (!version.webSocketDebuggerUrl) {
    throw new ProfileManagerError(
      `无法获取 CDP 端口 ${cdpPort} 的 WebSocket 调试地址。`,
      "CDP_WEBSOCKET_MISSING"
    );
  }

  const client = await CdpBrowserClient.connect(version.webSocketDebuggerUrl, 5_000);
  try {
    const cookieResponse = await client.send<{ cookies?: CdpCookieRecord[] }>(
      "Storage.getCookies",
      {},
      10_000
    );
    const rawCookies = Array.isArray(cookieResponse?.cookies) ? cookieResponse.cookies : [];
    const convertedCookies = rawCookies
      .map((cookie) => chromeCookieToCdpCookieParam(cookie as unknown as ChromeCookieRecord))
      .filter((cookie): cookie is CdpCookieParam => cookie !== null);

    const includeGoogle = options.includeGoogle === true;
    const includeLocalStorage = options.includeLocalStorage !== false;
    const maxOrigins = options.maxLocalStorageOrigins ?? DEFAULT_MAX_LOCAL_STORAGE_ORIGINS;

    const origins: LoginStateOriginEntry[] = [];
    if (includeLocalStorage && maxOrigins > 0) {
      let targets: TargetInfoEntry[] = [];
      try {
        const targetRes = await client.send<{ targetInfos?: TargetInfoEntry[] }>("Target.getTargets", {}, 5_000);
        targets = Array.isArray(targetRes?.targetInfos) ? targetRes.targetInfos : [];
      } catch {
        targets = [];
      }

      const candidateOrigins = collectCandidateOrigins(
        targets,
        convertedCookies,
        normalizedFilters,
        includeGoogle,
        maxOrigins
      );

      if (candidateOrigins.length > 0) {
        try {
          await withSyntheticOriginSession(client, async (visitOrigin, sessionId) => {
            for (const origin of candidateOrigins) {
              try {
                const ok = await visitOrigin(origin);
                if (!ok) continue;
                const evalRes = await client.send<{ result?: { value?: unknown } }>(
                  "Runtime.evaluate",
                  {
                    expression: `(() => {
                      const out = [];
                      for (let i = 0; i < window.localStorage.length; i += 1) {
                        const k = window.localStorage.key(i);
                        if (k !== null) {
                          const v = window.localStorage.getItem(k);
                          if (v !== null) out.push({ name: k, value: v });
                        }
                      }
                      return out;
                    })()`,
                    returnByValue: true
                  },
                  5_000,
                  sessionId
                );
                const rawItems = evalRes?.result?.value;
                if (Array.isArray(rawItems) && rawItems.length > 0) {
                  const items = rawItems.filter(
                    (item): item is { name: string; value: string } =>
                      isRecord(item) && typeof item.name === "string" && typeof item.value === "string"
                  );
                  if (items.length > 0) {
                    origins.push({ origin, localStorage: items });
                  }
                }
              } catch {
                // Skip unreadable origins cleanly without failing export.
              }
            }
          });
        } catch {
          // Fake CDP servers in unit tests may not support Target.createTarget / Fetch; keep cookies export intact.
        }
      }
    }

    return filterLoginState(convertedCookies, origins, {
      domains: options.domains,
      includeGoogle
    });
  } finally {
    client.close();
  }
}

export async function injectLoginStateOverCdp(
  cdpPort: number,
  state: Pick<StagedLoginState, "cookies" | "origins" | "replace">,
  options: InjectCdpLoginStateOptions = {}
): Promise<InjectCdpLoginStateResult> {
  const cookies = Array.isArray(state.cookies) ? state.cookies : [];
  const origins = Array.isArray(state.origins) ? state.origins : [];
  const replace = state.replace === true;

  if (!cookies.length && !origins.length && !replace) {
    return {
      cookiesRequested: 0,
      cookiesApplied: 0,
      originsRequested: 0,
      originsApplied: 0,
      originsSkipped: []
    };
  }

  const version = await requestCdpVersionInfo(cdpPort, options.homeDir);
  if (!version.webSocketDebuggerUrl) {
    throw new ProfileManagerError(
      `无法获取目标浏览器 CDP 端口 ${cdpPort} 的 WebSocket 地址。`,
      "CDP_WEBSOCKET_MISSING"
    );
  }

  const client = await CdpBrowserClient.connect(version.webSocketDebuggerUrl, 5_000);
  try {
    let cookiesApplied = 0;
    if (replace) {
      await client.send("Storage.clearCookies", {}, 10_000);
    }
    if (cookies.length > 0) {
      await client.send("Storage.setCookies", { cookies }, 15_000);
      cookiesApplied = cookies.length;
    }

    let originsRequested = 0;
    let originsApplied = 0;
    const originsSkipped: string[] = [];
    const validOrigins: Array<{ origin: string; items: Array<{ name: string; value: string }> }> = [];

    for (const entry of origins) {
      if (!entry || typeof entry.origin !== "string" || !extractOriginHost(entry.origin)) {
        originsRequested += 1;
        originsSkipped.push(entry && typeof entry.origin === "string" ? entry.origin : "<invalid-origin>");
        continue;
      }
      if (!Array.isArray(entry.localStorage)) {
        originsRequested += 1;
        originsSkipped.push(entry.origin);
        continue;
      }
      const hasInvalidItem = entry.localStorage.some(
        (item) => !item || typeof item.name !== "string" || typeof item.value !== "string"
      );
      if (hasInvalidItem) {
        originsRequested += 1;
        originsSkipped.push(entry.origin);
        continue;
      }
      const items = entry.localStorage.map((item) => ({ name: item.name, value: item.value }));
      if (items.length > 0 || replace) {
        originsRequested += 1;
        validOrigins.push({ origin: entry.origin, items });
      }
    }

    if (validOrigins.length > 0) {
      let currentIndex = 0;
      try {
        await withSyntheticOriginSession(client, async (visitOrigin, sessionId) => {
          for (; currentIndex < validOrigins.length; currentIndex += 1) {
            const entry = validOrigins[currentIndex];
            try {
              const ok = await visitOrigin(entry.origin);
              if (!ok) {
                originsSkipped.push(entry.origin);
                continue;
              }
              const serializedItems = JSON.stringify(entry.items);
              const clearFlag = replace ? "true" : "false";
              const evalRes = await client.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
                "Runtime.evaluate",
                {
                  expression: `(() => {
                    const pairs = ${serializedItems};
                    if (${clearFlag}) window.localStorage.clear();
                    for (const pair of pairs) {
                      window.localStorage.setItem(pair.name, pair.value);
                    }
                    return pairs.length;
                  })()`,
                  returnByValue: true
                },
                5_000,
                sessionId
              );
              if (evalRes?.exceptionDetails || evalRes?.result?.value !== entry.items.length) {
                originsSkipped.push(entry.origin);
              } else {
                originsApplied += 1;
              }
            } catch {
              originsSkipped.push(entry.origin);
            }
          }
        });
      } catch {
        for (; currentIndex < validOrigins.length; currentIndex += 1) {
          originsSkipped.push(validOrigins[currentIndex].origin);
        }
      }
    }

    const result: InjectCdpLoginStateResult = {
      cookiesRequested: cookies.length,
      cookiesApplied,
      originsRequested,
      originsApplied,
      originsSkipped
    };

    if (!options.allowPartial) {
      assertCompleteCdpLoginStateInjection(result);
    }

    return result;
  } finally {
    client.close();
  }
}
