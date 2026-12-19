import { globToRegExp } from "../browser-debug/records";
import { NativeControlError } from "./errors";

export interface AssertParams {
  noConsoleErrors?: boolean;
  noPageErrors?: boolean;
  noNetworkErrors?: boolean;
  noHorizontalOverflow?: boolean;
  overflowTolerance?: number;
  text?: string | string[];
  notText?: string | string[];
  selector?: string | string[];
  visible?: boolean;
  url?: string;
  title?: string;
  sinceCursor?: number;
}

export interface AssertCheckResult {
  name: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  reason?: string;
}

export interface AssertEvaluationResult {
  passed: boolean;
  checks: AssertCheckResult[];
  failures: AssertCheckResult[];
  debugCaptureActive: boolean;
}

export interface AssertDebugSummary {
  tracking: boolean;
  console: { errors: number; recentErrors: Array<{ text: string; url?: string; line?: number }> };
  pageErrors: { total: number; items: Array<{ text: string; url?: string; line?: number; column?: number }> };
  network: { failed: number; failedRequests: Array<{ url: string; method: string; status?: number; failure?: string }> };
}

function asStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;
  throw new NativeControlError("NATIVE_INVALID_REQUEST", `assert 的 ${field} 必须是字符串或字符串数组。`);
}

export function validateAssertParams(raw: Record<string, unknown>): AssertParams {
  const params: AssertParams = {};
  for (const key of ["noConsoleErrors", "noPageErrors", "noNetworkErrors", "noHorizontalOverflow", "visible"] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== "boolean") {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", `assert 的 ${key} 必须是布尔值。`);
      }
      params[key] = raw[key] as boolean;
    }
  }
  if (raw.overflowTolerance !== undefined) {
    const tol = Number(raw.overflowTolerance);
    if (!Number.isFinite(tol) || tol < 0 || tol > 500) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "assert 的 overflowTolerance 必须是 0–500 之间的数字。");
    }
    params.overflowTolerance = tol;
  }
  if (raw.text !== undefined) params.text = asStringList(raw.text, "text");
  if (raw.notText !== undefined) params.notText = asStringList(raw.notText, "notText");
  if (raw.selector !== undefined) params.selector = asStringList(raw.selector, "selector");
  if (raw.url !== undefined) {
    if (typeof raw.url !== "string" || !raw.url) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "assert 的 url 必须是非空字符串。");
    }
    params.url = raw.url;
  }
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string") {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "assert 的 title 必须是字符串。");
    }
    params.title = raw.title;
  }
  if (raw.sinceCursor !== undefined) {
    const c = Number(raw.sinceCursor);
    if (!Number.isSafeInteger(c) || c < 0) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "assert 的 sinceCursor 必须是非负整数。");
    }
    params.sinceCursor = c;
  }
  const hasAny =
    params.noConsoleErrors ||
    params.noPageErrors ||
    params.noNetworkErrors ||
    params.noHorizontalOverflow ||
    (Array.isArray(params.text) && params.text.length > 0) ||
    (Array.isArray(params.notText) && params.notText.length > 0) ||
    (Array.isArray(params.selector) && params.selector.length > 0) ||
    params.url !== undefined ||
    params.title !== undefined;
  if (!hasAny) {
    throw new NativeControlError(
      "NATIVE_INVALID_REQUEST",
      "assert 至少需要指定一个断言条件（如 --no-console-errors、--no-page-errors、--no-horizontal-overflow、--text、--not-text、--selector、--url 或 --title）。"
    );
  }
  return params;
}

export async function runBrowserAssertions(
  rawParams: Record<string, unknown>,
  deps: {
    evaluate: (expression: string) => Promise<any>;
    getDebugSummary: (sinceCursor?: number) => AssertDebugSummary | undefined;
  }
): Promise<AssertEvaluationResult> {
  const params = validateAssertParams(rawParams);
  const checks: AssertCheckResult[] = [];
  const summary = deps.getDebugSummary(params.sinceCursor);
  const debugCaptureActive = Boolean(summary?.tracking);

  if (params.noConsoleErrors) {
    const count = summary?.console.errors ?? 0;
    const passed = count === 0;
    checks.push({
      name: "no-console-errors",
      passed,
      expected: 0,
      actual: { count, errors: summary?.console.recentErrors ?? [], debugCaptureActive },
      ...(passed
        ? {}
        : { reason: `Detected ${count} console error(s): ${(summary?.console.recentErrors ?? []).map((e) => e.text).slice(0, 3).join(" | ")}` })
    });
  }

  if (params.noPageErrors) {
    const count = summary?.pageErrors.total ?? 0;
    const passed = count === 0;
    checks.push({
      name: "no-page-errors",
      passed,
      expected: 0,
      actual: { count, errors: summary?.pageErrors.items ?? [], debugCaptureActive },
      ...(passed
        ? {}
        : { reason: `Detected ${count} uncaught page error(s): ${(summary?.pageErrors.items ?? []).map((e) => e.text).slice(0, 3).join(" | ")}` })
    });
  }

  if (params.noNetworkErrors) {
    const count = summary?.network.failed ?? 0;
    const passed = count === 0;
    checks.push({
      name: "no-network-errors",
      passed,
      expected: 0,
      actual: { count, failedRequests: summary?.network.failedRequests ?? [], debugCaptureActive },
      ...(passed
        ? {}
        : {
            reason: `Detected ${count} failed network request(s): ${(summary?.network.failedRequests ?? [])
              .slice(0, 3)
              .map((r) => `${r.method} ${r.url} (${r.status ?? r.failure})`)
              .join(" | ")}`
          })
    });
  }

  const texts = Array.isArray(params.text) ? params.text : [];
  const notTexts = Array.isArray(params.notText) ? params.notText : [];
  const selectors = Array.isArray(params.selector) ? params.selector : [];
  const needsPageEval =
    params.noHorizontalOverflow ||
    texts.length > 0 ||
    notTexts.length > 0 ||
    selectors.length > 0 ||
    params.url !== undefined ||
    params.title !== undefined;

  if (needsPageEval) {
    const tolerance = params.overflowTolerance ?? 1;
    const checkVisible = params.visible === true;
    const payload = JSON.stringify({
      checkOverflow: Boolean(params.noHorizontalOverflow),
      tolerance,
      needText: texts.length > 0 || notTexts.length > 0,
      selectors,
      checkVisible
    });
    const pageInfo = await deps.evaluate(`(() => {
      const cfg = ${payload};
      const result = {
        url: location.href,
        title: document.title || "",
        text: cfg.needText ? String(document.body?.innerText || document.documentElement?.innerText || "") : undefined,
        overflow: undefined,
        selectors: {}
      };
      if (cfg.checkOverflow) {
        const innerWidth = window.innerWidth || document.documentElement.clientWidth || 0;
        const scrollWidth = Math.max(document.documentElement?.scrollWidth || 0, document.body?.scrollWidth || 0);
        const overflowPx = Math.max(0, scrollWidth - innerWidth);
        const offenders = [];
        if (overflowPx > cfg.tolerance) {
          for (const el of document.querySelectorAll("*")) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.right > innerWidth + cfg.tolerance) {
              const id = el.id ? "#" + el.id : "";
              const cls = typeof el.className === "string" && el.className.trim()
                ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
                : "";
              offenders.push({
                tag: el.tagName.toLowerCase() + id + cls,
                right: Math.round(rect.right),
                width: Math.round(rect.width),
                overflowPx: Math.round(rect.right - innerWidth)
              });
              if (offenders.length >= 20) break;
            }
          }
          offenders.sort((a, b) => b.overflowPx - a.overflowPx);
        }
        result.overflow = { scrollWidth, innerWidth, overflowPx, offenders: offenders.slice(0, 5) };
      }
      for (const sel of cfg.selectors) {
        let matched = [];
        try { matched = [...document.querySelectorAll(sel)]; } catch (e) { result.selectors[sel] = { error: String(e) }; continue; }
        let visibleCount = 0;
        if (cfg.checkVisible) {
          for (const el of matched) {
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            if (style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0) {
              visibleCount++;
            }
          }
        }
        result.selectors[sel] = { count: matched.length, ...(cfg.checkVisible ? { visibleCount } : {}) };
      }
      return result;
    })()`);

    if (params.noHorizontalOverflow) {
      const ov = pageInfo?.overflow || { scrollWidth: 0, innerWidth: 0, overflowPx: 0, offenders: [] };
      const passed = ov.overflowPx <= tolerance;
      checks.push({
        name: "no-horizontal-overflow",
        passed,
        expected: { maxOverflowPx: tolerance },
        actual: ov,
        ...(passed
          ? {}
          : {
              reason: `Horizontal overflow detected: scrollWidth (${ov.scrollWidth}) > innerWidth (${ov.innerWidth}) by ${ov.overflowPx}px (tolerance ${tolerance}px)`
            })
      });
    }

    if (params.url !== undefined) {
      const actualUrl = String(pageInfo?.url || "");
      const passed = /[*?]/.test(params.url) ? globToRegExp(params.url).test(actualUrl) : actualUrl.includes(params.url);
      checks.push({
        name: "url",
        passed,
        expected: params.url,
        actual: actualUrl,
        ...(passed ? {} : { reason: `Expected URL to match "${params.url}", got "${actualUrl}"` })
      });
    }

    if (params.title !== undefined) {
      const actualTitle = String(pageInfo?.title || "");
      const passed = actualTitle.includes(params.title);
      checks.push({
        name: "title",
        passed,
        expected: params.title,
        actual: actualTitle,
        ...(passed ? {} : { reason: `Expected title to contain "${params.title}", got "${actualTitle}"` })
      });
    }

    const pageText = String(pageInfo?.text || "");
    for (const needle of texts) {
      const passed = pageText.includes(needle);
      checks.push({
        name: "text",
        passed,
        expected: needle,
        actual: { found: passed, textLength: pageText.length },
        ...(passed ? {} : { reason: `Expected page text to contain "${needle}"` })
      });
    }
    for (const forbidden of notTexts) {
      const found = pageText.includes(forbidden);
      const passed = !found;
      checks.push({
        name: "not-text",
        passed,
        expected: { absent: forbidden },
        actual: { found },
        ...(passed ? {} : { reason: `Expected page text NOT to contain "${forbidden}"` })
      });
    }
    for (const sel of selectors) {
      const info = pageInfo?.selectors?.[sel];
      const passed = info && !info.error && (checkVisible ? (info.visibleCount ?? 0) > 0 : (info.count ?? 0) > 0);
      checks.push({
        name: "selector",
        passed: Boolean(passed),
        expected: { selector: sel, ...(checkVisible ? { visible: true } : {}) },
        actual: info,
        ...(passed
          ? {}
          : {
              reason: info?.error
                ? `Invalid selector "${sel}": ${info.error}`
                : checkVisible
                  ? `Selector "${sel}" matched ${info?.count ?? 0} element(s), 0 visible`
                  : `Selector "${sel}" matched 0 elements`
            })
      });
    }
  }

  const failures = checks.filter((c) => !c.passed);
  return {
    passed: failures.length === 0,
    checks,
    failures,
    debugCaptureActive
  };
}
