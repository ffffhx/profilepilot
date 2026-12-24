import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { controlRecovery, type ControlRecovery } from "../../shared/control-recovery";
import { runBrowserCli } from "../browser-cli";
import { ensureBrowserService } from "../browser-service/launcher";
import { nativeControlRoot, requestNativeControl } from "../native-control/cli";
import type { FlowRoute } from "./schema";
import type { FlowObservation, ObservationElement } from "./locator";
import type { FlowAdapterActionRequest, FlowAdapterActionResult, FlowSiteRequest, FlowSiteResult } from "./runner";

export interface BrowserFlowExecutor {
  observe(ctx: { session?: string; profile?: string }): Promise<FlowObservation>;
  execute(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult>;
  runSite?(req: FlowSiteRequest): Promise<FlowSiteResult>;
  cleanup?(): Promise<void>;
}

export interface ProfilePilotBrowserExecutorOptions {
  env?: NodeJS.ProcessEnv;
  cdpPort?: number;
  profile?: string;
  session?: string;
  flowName?: string;
  nativeRoot?: string;
  ensureBrowserServiceFn?: typeof ensureBrowserService;
  requestNativeControlFn?: typeof requestNativeControl;
  runBrowserCliFn?: typeof runBrowserCli;
}

function parseSnapshotValuesByRef(snapshot?: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!snapshot) return map;
  for (const line of snapshot.split(/\r?\n/)) {
    const refMatch = /\[ref=(@?(?:e\d+|f\d+e\d+))\]/.exec(line);
    if (!refMatch) continue;
    const ref = refMatch[1].replace(/^@/, "");
    const valueAttr = /\bvalue="([^"]*)"/.exec(line);
    if (valueAttr) {
      map.set(ref, valueAttr[1]);
      continue;
    }
    const colonVal = /\[ref=@?(?:e\d+|f\d+e\d+)\]:\s*(.+)$/.exec(line);
    if (colonVal) {
      const cleaned = colonVal[1].trim().replace(/^"(.*)"$/, "$1");
      map.set(ref, cleaned);
    }
  }
  return map;
}

function normalizeCandidateSemantics(
  rawSemantics: unknown,
  candidate: Record<string, unknown>
): Record<string, string | number | boolean> | undefined {
  const out: Record<string, string | number | boolean> = {};
  if (rawSemantics && typeof rawSemantics === "object" && !Array.isArray(rawSemantics)) {
    for (const [k, v] of Object.entries(rawSemantics as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        out[k] = v;
      }
    }
  }
  const effect = typeof out.effect === "string" ? out.effect.toLowerCase() : "";
  if (candidate.submit === true || effect === "submit") out.isSubmit = true;
  if (out.download === true) out.isDownload = true;
  if (effect === "delete") out.isDestructive = true;
  if (effect === "purchase") out.isPayment = true;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalize raw ProfilePilot Extension / Gateway browser observations
 * (`{ version, url, title, snapshot, fast: { candidates } }`) into FlowObservation.
 */
export function normalizeBrowserObservation(rawInput: unknown, routeOverride: FlowRoute = "browser"): FlowObservation {
  const rawObj = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  const obs = (
    rawObj.observation && typeof rawObj.observation === "object"
      ? rawObj.observation
      : rawObj.result && typeof rawObj.result === "object" && "version" in (rawObj.result as Record<string, unknown>)
        ? rawObj.result
        : rawObj
  ) as Record<string, unknown>;

  const snapshotText = typeof obs.snapshot === "string" ? obs.snapshot : undefined;
  const snapshotValues = parseSnapshotValuesByRef(snapshotText);
  const rawText = typeof obs.text === "string" && obs.text.trim() ? obs.text : snapshotText;

  let elements: ObservationElement[] = [];
  if (Array.isArray(obs.elements)) {
    elements = obs.elements as ObservationElement[];
  } else {
    const fast = obs.fast as { candidates?: Array<Record<string, unknown>> } | undefined;
    const candidates = Array.isArray(fast?.candidates) ? fast.candidates : [];
    elements = candidates
      .filter(c => c && typeof c.ref === "string" && c.ref.trim())
      .map(c => {
        const ref = String(c.ref);
        const normRef = ref.replace(/^@/, "");
        const role = typeof c.role === "string" ? c.role : undefined;
        const label = typeof c.label === "string" ? c.label : undefined;
        const name = typeof c.name === "string" ? c.name : label;
        const text = typeof c.text === "string" ? c.text : label || name;
        const value =
          c.value !== undefined && c.value !== null
            ? String(c.value)
            : snapshotValues.has(normRef)
              ? snapshotValues.get(normRef)
              : undefined;

        const attrs: Record<string, string> = {};
        if (c.attributes && typeof c.attributes === "object" && !Array.isArray(c.attributes)) {
          for (const [k, v] of Object.entries(c.attributes as Record<string, unknown>)) {
            if (typeof v === "string") attrs[k] = v;
          }
        }
        if (typeof c.href === "string" && c.href) attrs.href = c.href;
        if (typeof c.inputType === "string" && c.inputType) attrs.type = c.inputType;

        const state: Record<string, boolean> = {};
        if (c.state && typeof c.state === "object" && !Array.isArray(c.state)) {
          for (const [k, v] of Object.entries(c.state as Record<string, unknown>)) {
            if (typeof v === "boolean") state[k] = v;
          }
        }
        if (typeof c.checked === "boolean") state.checked = c.checked;
        if (typeof c.offscreen === "boolean") state.offscreen = c.offscreen;

        const semantics = normalizeCandidateSemantics(c.semantics, c);

        return {
          ref,
          ...(role ? { role } : {}),
          ...(name ? { name } : {}),
          ...(label ? { label } : {}),
          ...(text ? { text } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
          ...(semantics ? { semantics } : {}),
          ...(Object.keys(state).length > 0 ? { state } : {}),
          visible: c.visible === false ? false : true,
          ...(c.disabled === true ? { disabled: true } : {})
        };
      });
  }

  return {
    route: routeOverride,
    version: typeof obs.version === "string" ? obs.version : "",
    at: typeof obs.at === "string" ? obs.at : new Date().toISOString(),
    url: typeof obs.url === "string" ? obs.url : undefined,
    title: typeof obs.title === "string" ? obs.title : undefined,
    text: rawText,
    elements,
    ...(Array.isArray(obs.downloads) ? { downloads: obs.downloads as FlowObservation["downloads"] } : {}),
    ...(Array.isArray(obs.alerts) ? { alerts: obs.alerts as string[] } : {})
  };
}

export function mapFlowOpToCommonBrowserAction(req: FlowAdapterActionRequest): {
  kind: "click" | "hover" | "fill" | "select" | "check" | "uncheck" | "press" | "scroll";
  version: string;
  ref?: string;
  value?: string;
} {
  const ref = req.ref ? req.ref.replace(/^@/, "") : undefined;
  const version = req.version || "";
  switch (req.opKind) {
    case "click":
    case "invoke":
      return { kind: "click", version, ref };
    case "hover":
    case "focus":
      return { kind: "hover", version, ref };
    case "fill":
    case "type":
      return { kind: "fill", version, ref, value: req.value ?? "" };
    case "select":
      return { kind: "select", version, ref, value: req.value ?? "" };
    case "check":
      return { kind: "check", version, ref };
    case "uncheck":
      return { kind: "uncheck", version, ref };
    case "press":
      return { kind: "press", version, ...(ref ? { ref } : {}), value: req.key || req.keys?.join("+") || "Enter" };
    case "scroll": {
      const dir = req.direction && ["up", "down", "left", "right"].includes(req.direction) ? req.direction : "down";
      return { kind: "scroll", version, ...(ref ? { ref } : {}), value: dir };
    }
    default:
      throw Object.assign(new Error(`browser 路由暂不支持动作类型 "${req.opKind}"。`), {
        code: "FLOW_UNSUPPORTED_BROWSER_OP"
      });
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

function extractLastJsonLine(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Fall through to line-by-line scan (handles diagnostic prefix lines)
  }
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // continue
    }
  }
  return undefined;
}

function createMemoryStream(chunks: string[]): NodeJS.WriteStream {
  return new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      callback();
    }
  }) as unknown as NodeJS.WriteStream;
}

function failureFromError(error: unknown, fallbackCode = "NATIVE_BROWSER_ERROR"): FlowAdapterActionResult {
  const errObj = error as { code?: string; message?: string; recovery?: ControlRecovery };
  const code = typeof errObj?.code === "string" && errObj.code ? errObj.code : fallbackCode;
  const message = error instanceof Error ? error.message : String(error);
  const rec = errObj?.recovery || controlRecovery(code);
  return {
    ok: false,
    actionOutcome: rec.actionOutcome,
    code,
    message,
    recovery: rec
  };
}

/**
 * Create a real ProfilePilot browser executor for `ppilot flow`:
 * - Extension route (default): loopback HTTP via `requestNativeControl` (background `claim --new-tab` if ephemeral)
 * - Gateway route (when `cdpPort` is set): in-process `runBrowserCli --cdp PORT`
 */
export function createProfilePilotBrowserExecutor(
  options: ProfilePilotBrowserExecutorOptions = {}
): BrowserFlowExecutor {
  const env = options.env || process.env;
  const ensureService = options.ensureBrowserServiceFn || ensureBrowserService;
  const requestNative = options.requestNativeControlFn || requestNativeControl;
  const runGatewayCli = options.runBrowserCliFn || runBrowserCli;

  // Gateway route (--cdp PORT)
  if (options.cdpPort !== undefined) {
    const cdpPort = options.cdpPort;
    const sessionId = options.session || `flow-${randomUUID().slice(0, 8)}`;

    const callGateway = async (cmdArgs: string[]): Promise<{ exitCode: number; payload?: Record<string, unknown>; rawOut: string; rawErr: string }> => {
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const io = {
        stdout: createMemoryStream(outChunks),
        stderr: createMemoryStream(errChunks)
      } as unknown as Pick<NodeJS.Process, "stdout" | "stderr">;
      const exitCode = await runGatewayCli(
        ["--session", sessionId, "--cdp", String(cdpPort), ...cmdArgs],
        io,
        env
      );
      const rawOut = outChunks.join("");
      const rawErr = errChunks.join("");
      const payload = extractLastJsonLine(rawOut) || extractLastJsonLine(rawErr);
      return { exitCode, payload, rawOut, rawErr };
    };

    const observeGateway = async (): Promise<FlowObservation> => {
      const res = await callGateway(["observe"]);
      const ok = res.exitCode === 0 && res.payload?.ok !== false && res.payload?.success !== false;
      if (!ok || !res.payload) {
        const code = String(res.payload?.code || "BROWSER_OBSERVE_FAILED");
        const msg = String(res.payload?.message || res.payload?.error || res.rawErr || res.rawOut || "Gateway observe 失败。");
        throw Object.assign(new Error(msg), { code, recovery: res.payload?.recovery });
      }
      return normalizeBrowserObservation(res.payload.result ?? res.payload.data ?? res.payload);
    };

    return {
      async observe(): Promise<FlowObservation> {
        return observeGateway();
      },

      async execute(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
        try {
          if (req.opKind === "wait") {
            const ms = Math.min(Math.max(0, req.timeoutMs ?? 500), 30_000);
            if (ms > 0) await sleepMs(ms);
            const obs = await observeGateway();
            return { ok: true, actionOutcome: "completed", observation: obs };
          }
          if (req.opKind === "extract") {
            const obs = await observeGateway();
            return { ok: true, actionOutcome: "completed", observation: obs };
          }
          if (req.opKind === "open") {
            if (!req.url) {
              return { ok: false, actionOutcome: "not-executed", code: "FLOW_OPEN_URL_REQUIRED", message: "open 步骤缺少目标 URL。" };
            }
            const res = await callGateway(["open", req.url, "--json"]);
            const ok = res.exitCode === 0 && res.payload?.ok !== false && res.payload?.success !== false;
            if (!ok) {
              const code = String(res.payload?.code || "BROWSER_OPEN_FAILED");
              const msg = String(res.payload?.message || res.payload?.error || res.rawErr || res.rawOut || "Gateway open 失败。");
              return failureFromError(Object.assign(new Error(msg), { code, recovery: res.payload?.recovery }), code);
            }
            const data = (res.payload?.data ?? res.payload?.result ?? {}) as Record<string, unknown>;
            const obs = data.observation ? normalizeBrowserObservation(data.observation) : await observeGateway();
            return {
              ok: true,
              actionOutcome: "completed",
              observation: obs,
              downloadRegistered: Boolean(data.isDownload || data.downloadRegistered)
            };
          }

          if ((req.vaultSecret || req.vaultTemplate) && (req.opKind === "fill" || req.opKind === "type")) {
            const targetRef = req.ref ? (req.ref.startsWith("@") ? req.ref : `@${req.ref}`) : "";
            const fillArgs = req.vaultTemplate
              ? [
                  "fill-secret",
                  targetRef,
                  "--template",
                  req.vaultTemplate,
                  ...(req.clearFirst ? ["--clear"] : [])
                ]
              : [
                  "fill-secret",
                  targetRef,
                  "--secret",
                  req.vaultSecret!.alias,
                  ...(req.vaultSecret!.totp ? ["--totp"] : []),
                  ...(req.clearFirst ? ["--clear"] : [])
                ];
            const res = await callGateway(fillArgs);
            const ok = res.exitCode === 0 && res.payload?.ok !== false && res.payload?.success !== false;
            if (!ok) {
              const code = String(res.payload?.code || "BROWSER_ACTION_FAILED");
              const msg = String(res.payload?.message || res.payload?.error || res.rawErr || res.rawOut || "Gateway fill-secret 失败。");
              return failureFromError(Object.assign(new Error(msg), { code, recovery: res.payload?.recovery }), code);
            }
            return {
              ok: true,
              actionOutcome: "completed"
            };
          }

          // P1-3 fail-closed guard: never serialize plaintext secrets into Gateway child process CLI argv!
          if (req.containsSecret && req.value !== undefined) {
            return {
              ok: false,
              actionOutcome: "not-executed",
              code: "FLOW_SECRET_ARGV_FORBIDDEN",
              message: "Gateway 浏览器路径禁止通过子进程命令行参数传递明文凭据；请改用 {{secret:vault/<alias>}} 或 {{totp:vault/<alias>}}。"
            };
          }

          const actionParams = mapFlowOpToCommonBrowserAction(req);
          const res = await callGateway(["action", "--params", JSON.stringify(actionParams)]);
          const ok = res.exitCode === 0 && res.payload?.ok !== false && res.payload?.success !== false;
          if (!ok) {
            const code = String(res.payload?.code || "BROWSER_ACTION_FAILED");
            const msg = String(res.payload?.message || res.payload?.error || res.rawErr || res.rawOut || "Gateway action 失败。");
            return failureFromError(Object.assign(new Error(msg), { code, recovery: res.payload?.recovery }), code);
          }
          const resultObj = (res.payload?.result ?? res.payload?.data ?? {}) as Record<string, unknown>;
          const obs = resultObj.observation ? normalizeBrowserObservation(resultObj.observation) : undefined;
          return {
            ok: true,
            actionOutcome: (resultObj.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed",
            observation: obs,
            downloadRegistered: Boolean(resultObj.isDownload || resultObj.downloadRegistered)
          };
        } catch (error) {
          return failureFromError(error, "BROWSER_ACTION_FAILED");
        }
      },

      async runSite(req: FlowSiteRequest): Promise<FlowSiteResult> {
        const res = await callGateway([
          "site",
          "--params",
          JSON.stringify({
            operation: req.operation,
            ...(req.preset ? { preset: req.preset } : {}),
            ...(req.params ? { params: req.params } : {})
          })
        ]);
        const ok = res.exitCode === 0 && res.payload?.ok !== false;
        if (!ok) {
          return {
            ok: false,
            errorCode: String(res.payload?.code || "FLOW_SITE_FAILED"),
            message: String(res.payload?.message || res.payload?.error || res.rawErr || "Gateway site 执行失败。")
          };
        }
        const data = res.payload?.result ?? res.payload?.data;
        const items = Array.isArray((data as { items?: unknown[] })?.items) ? (data as { items: unknown[] }).items : undefined;
        return { ok: true, items, data };
      }
    };
  }

  // Extension route (loopback HTTP via native-control)
  const root = options.nativeRoot || nativeControlRoot(env);
  let serviceReady = false;
  let activeSessionId: string | undefined = options.session;
  let activeProfileId: string | undefined = options.profile;
  let autoClaimedSession = false;

  const ensureSessionReady = async (ctx?: { session?: string; profile?: string }): Promise<{ sessionId: string; profileId?: string }> => {
    if (!serviceReady) {
      await ensureService(root);
      serviceReady = true;
    }
    if (ctx?.profile && !activeProfileId) activeProfileId = ctx.profile;
    if (ctx?.session && !activeSessionId) activeSessionId = ctx.session;

    if (activeSessionId) {
      return { sessionId: activeSessionId, profileId: activeProfileId };
    }

    // Auto-claim an ephemeral background tab (active: false) so we never hijack user's foreground tab
    const ephemeralSession = `flow-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const claimed = await requestNative(
      {
        requestId: randomUUID(),
        method: "claim",
        profileId: activeProfileId,
        sessionId: ephemeralSession,
        params: {
          newTab: true,
          controller: "ppilot-flow",
          task: options.flowName ? `flow:${options.flowName}` : "ppilot-flow"
        }
      },
      root
    );
    activeSessionId = ephemeralSession;
    if (!activeProfileId && typeof claimed?.profileId === "string") {
      activeProfileId = claimed.profileId;
    }
    autoClaimedSession = true;
    return { sessionId: activeSessionId, profileId: activeProfileId };
  };

  const observeExtension = async (ctx?: { session?: string; profile?: string }): Promise<FlowObservation> => {
    const { sessionId, profileId } = await ensureSessionReady(ctx);
    const result = await requestNative(
      {
        requestId: randomUUID(),
        method: "observe",
        profileId,
        sessionId,
        params: {}
      },
      root
    );
    return normalizeBrowserObservation(result);
  };

  return {
    async observe(ctx): Promise<FlowObservation> {
      return observeExtension(ctx);
    },

    async execute(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      try {
        const { sessionId, profileId } = await ensureSessionReady({ session: req.session, profile: req.profile });

        if (req.opKind === "wait") {
          const ms = Math.min(Math.max(0, req.timeoutMs ?? 500), 30_000);
          if (ms > 0) await sleepMs(ms);
          const obs = await observeExtension({ session: sessionId, profile: profileId });
          return { ok: true, actionOutcome: "completed", observation: obs };
        }

        if (req.opKind === "extract") {
          const obs = await observeExtension({ session: sessionId, profile: profileId });
          return { ok: true, actionOutcome: "completed", observation: obs };
        }

        if (req.opKind === "open") {
          if (!req.url) {
            return { ok: false, actionOutcome: "not-executed", code: "FLOW_OPEN_URL_REQUIRED", message: "open 步骤缺少目标 URL。" };
          }
          const result = await requestNative(
            {
              requestId: randomUUID(),
              method: "open",
              profileId,
              sessionId,
              params: { url: req.url }
            },
            root
          );
          const obs = result?.observation ? normalizeBrowserObservation(result.observation) : undefined;
          return {
            ok: true,
            actionOutcome: (result?.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed",
            observation: obs,
            downloadRegistered: Boolean(result?.isDownload || result?.downloadRegistered)
          };
        }

        if ((req.vaultSecret || req.vaultTemplate) && (req.opKind === "fill" || req.opKind === "type")) {
          const result = await requestNative(
            {
              requestId: randomUUID(),
              method: "fill-secret",
              profileId,
              sessionId,
              params: {
                ref: req.ref ? req.ref.replace(/^@/, "") : "",
                ...(req.version ? { version: req.version } : { useLatestVersion: true }),
                ...(req.vaultTemplate
                  ? { template: req.vaultTemplate }
                  : { secretAlias: req.vaultSecret!.alias, totp: req.vaultSecret!.totp }),
                clear: Boolean(req.clearFirst),
                submit: false
              }
            },
            root
          );
          return {
            ok: true,
            actionOutcome: (result?.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed"
          };
        }

        const actionParams = mapFlowOpToCommonBrowserAction(req);
        const result = await requestNative(
          {
            requestId: randomUUID(),
            method: "action",
            profileId,
            sessionId,
            params: actionParams
          },
          root
        );
        const obs = result?.observation ? normalizeBrowserObservation(result.observation) : undefined;
        return {
          ok: true,
          actionOutcome: (result?.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed",
          observation: obs,
          downloadRegistered: Boolean(result?.isDownload || result?.downloadRegistered)
        };
      } catch (error) {
        return failureFromError(error, "NATIVE_BROWSER_ERROR");
      }
    },

    async runSite(req: FlowSiteRequest): Promise<FlowSiteResult> {
      try {
        const { sessionId, profileId } = await ensureSessionReady();
        const data = await requestNative(
          {
            requestId: randomUUID(),
            method: "site",
            profileId,
            sessionId,
            params: {
              operation: req.operation,
              ...(req.preset ? { preset: req.preset } : {}),
              ...(req.params ? { params: req.params } : {})
            }
          },
          root
        );
        const items = Array.isArray((data as { items?: unknown[] })?.items) ? (data as { items: unknown[] }).items : undefined;
        return { ok: true, items, data };
      } catch (error) {
        const code = (error as { code?: string })?.code || "FLOW_SITE_FAILED";
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, errorCode: code, message };
      }
    },

    async cleanup(): Promise<void> {
      if (!autoClaimedSession || !activeSessionId) return;
      const sessionToClose = activeSessionId;
      autoClaimedSession = false;
      try {
        await requestNative(
          {
            requestId: randomUUID(),
            method: "control",
            profileId: activeProfileId,
            sessionId: sessionToClose,
            params: { action: "complete", closeCreatedTabs: true }
          },
          root
        );
      } catch {
        // Best-effort cleanup of ephemeral background flow tab
      }
    }
  };
}
