import {
  computeFlowRevision,
  detectSensitiveValue,
  isValidFlowName,
  validateFlow,
  type BrowserLocator,
  type DesktopLocator,
  type FlowEffect,
  type FlowIRv1,
  type FlowLocator,
  type FlowParameterDef,
  type FlowPostcondition,
  type FlowRoute,
  type FlowStep,
  type FlowStepOp,
  type PhoneLocator
} from "./schema";

export interface RawTraceElement {
  role?: string;
  name?: string;
  title?: string;
  text?: string;
  label?: string;
  description?: string;
  subrole?: string;
  automationId?: string;
  processName?: string;
  windowTitle?: string;
  resourceId?: string;
  className?: string;
  packageName?: string;
  frameOrigin?: string;
  nearText?: string;
  pathHints?: string[];
  attributes?: Record<string, string>;
  semantics?: Record<string, string | number | boolean>;
  state?: Record<string, boolean>;
}

export interface RawTraceEvent {
  id?: string;
  operationId?: string;
  recoveryOf?: string;
  retryOf?: string;
  route?: string;
  method?: string;
  actionKind?: string;
  kind?: string;
  ok?: boolean;
  actionOutcome?: "completed" | "not-executed" | "unknown" | "not-applicable";
  url?: string;
  afterUrl?: string;
  tabId?: string;
  value?: string;
  key?: string;
  keys?: string[];
  direction?: "up" | "down" | "left" | "right" | "forward" | "backward";
  intent?: string;
  effect?: FlowEffect;
  optional?: boolean;
  keep?: boolean;
  extractAs?: string;
  extractMode?: "text" | "value" | "attribute" | "url";
  extractAttribute?: string;
  senderPattern?: string;
  query?: string;
  timeoutSec?: number;
  bindSecretSlot?: string;
  device?: string;
  locator?: FlowLocator;
  element?: RawTraceElement;
  postcondition?: FlowPostcondition;
  afterTextAppears?: string;
  downloadRegistered?: boolean;
  whenPresent?: FlowStep["whenPresent"];
  siteOperation?: string;
  siteParams?: Record<string, unknown>;
}

export interface CompileTraceInput {
  name?: string;
  goal?: string;
  description?: string;
  allowedOrigins?: string[];
  events?: RawTraceEvent[];
  steps?: RawTraceEvent[];
  records?: RawTraceEvent[];
}

export interface CompileTraceOptions {
  name: string;
  goal?: string;
  description?: string;
  params?: Record<string, string>;
  allowedOrigins?: string[];
  secretMode?: "sanitize" | "reject";
  healBudget?: { maxStepsPerRun?: number; maxRetriesPerStep?: number };
}

export interface CompileTraceStats {
  rawEvents: number;
  keptSteps: number;
  prunedFailed: number;
  prunedRetries: number;
  prunedNoise: number;
  prunedDeadEnds: number;
  mergedFills: number;
  sanitizedSecrets: Array<{ stepId: string; code: string; slot: string; redactedPreview: string }>;
  inferredParams: string[];
}

export interface CompileTraceResult {
  flow: FlowIRv1;
  stats: CompileTraceStats;
}

const NOISE_METHODS = new Set([
  "observe",
  "status",
  "tabs",
  "snapshot",
  "screenshot",
  "readiness",
  "doctor",
  "ping",
  "windows",
  "list",
  "receipt",
  "logs",
  "console",
  "network",
  "errors"
]);

const IRREVERSIBLE_KEYWORDS_RE =
  /(?:pay|checkout|purchase|place\s+order|delete|remove|destroy|transfer|wire|approve|reject|submit|send|publish|confirm\s+order|付款|立即支付|确认支付|下单|删除|永久删除|销毁|转账|审批|同意|驳回|最终提交|提交订单|发送|发布)/i;

const REVERSIBLE_WRITE_KEYWORDS_RE =
  /(?:export|download|save\s+draft|create\s+draft|导出|下载|保存草稿|生成报表)/i;

const DYNAMIC_CLASS_RE = /^(?:css-[a-z0-9]+|sc-[a-z0-9]+|_[a-z0-9]{6,}|[a-z]+_[a-z0-9]{5,}|tw-.*|w-\[.*\]|h-\[.*\])$/i;
const STABLE_ATTR_KEYS = new Set(["data-testid", "data-test", "data-qa", "aria-label", "name", "type", "role", "placeholder", "id", "href"]);

const EFFECT_RANK: Record<FlowEffect, number> = {
  read: 0,
  idempotent_write: 1,
  reversible_write: 2,
  irreversible_critical: 3
};

function normalizeRoute(raw?: string): FlowRoute {
  const lower = String(raw || "browser").toLowerCase();
  if (lower === "phone" || lower === "android" || lower === "iphone" || lower === "sms") return "phone";
  if (lower === "desktop" || lower === "macos" || lower === "windows") return "desktop";
  return "browser";
}

function normalizeActionKind(event: RawTraceEvent): string {
  const raw = String(event.actionKind || event.kind || event.method || "").trim().toLowerCase();
  if (raw === "navigate" || raw === "goto") return "open";
  if (raw === "dblclick" || raw === "double_click") return "click";
  if (raw === "set_value" || raw === "set_text") return "fill";
  if (raw === "type_text" || raw === "text") return "type";
  if (raw === "press_key" || raw === "key") return "press";
  if (raw === "tap") return "click";
  if (raw === "sms_wait" || raw === "sms-wait" || raw === "sms.wait" || raw === "sms.wait_code") return "sms.wait_code";
  return raw;
}

function sanitizeBrowserAttributes(attrs?: Record<string, string>): Record<string, string> | undefined {
  if (!attrs) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(attrs)) {
    if (typeof val !== "string" || !val.trim()) continue;
    const lowerKey = key.toLowerCase();
    if (lowerKey === "class" || lowerKey === "classname") {
      const stableTokens = val
        .split(/\s+/)
        .map(t => t.trim())
        .filter(t => t && !DYNAMIC_CLASS_RE.test(t) && !/^[a-f0-9]{6,}$/i.test(t));
      if (stableTokens.length > 0 && stableTokens.length <= 3) {
        out.class = stableTokens.join(" ");
      }
      continue;
    }
    if (STABLE_ATTR_KEYS.has(lowerKey) || lowerKey.startsWith("data-")) {
      // Skip obvious random UUID/hash IDs
      if (lowerKey === "id" && /^[a-f0-9-]{16,}$/i.test(val)) continue;
      out[key] = val.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractLocator(route: FlowRoute, event: RawTraceEvent): FlowLocator | undefined {
  if (event.locator) {
    // Strip any accidental coordinates from raw trace locators
    const clean: FlowLocator = {};
    if (event.locator.browser) {
      const b = event.locator.browser;
      clean.browser = {
        ...(b.role ? { role: b.role } : {}),
        ...(b.name ? { name: b.name } : {}),
        ...(b.namePattern ? { namePattern: b.namePattern } : {}),
        ...(b.attributes ? { attributes: sanitizeBrowserAttributes(b.attributes) } : {}),
        ...(b.semantics ? { semantics: { ...b.semantics } } : {}),
        ...(b.frameOrigin ? { frameOrigin: b.frameOrigin } : {}),
        ...(b.nearText ? { nearText: b.nearText } : {}),
        ...(b.pathHints?.length ? { pathHints: [...b.pathHints] } : {}),
        ...(b.cssHint ? { cssHint: b.cssHint } : {})
      };
    }
    if (event.locator.desktop) {
      const d = event.locator.desktop;
      clean.desktop = {
        ...(d.processName ? { processName: d.processName } : {}),
        ...(d.windowTitleRegex ? { windowTitleRegex: d.windowTitleRegex } : {}),
        ...(d.automationId ? { automationId: d.automationId } : {}),
        ...(d.role ? { role: d.role } : {}),
        ...(d.subrole ? { subrole: d.subrole } : {}),
        ...(d.title ? { title: d.title } : {}),
        ...(d.name ? { name: d.name } : {}),
        ...(d.text ? { text: d.text } : {}),
        ...(d.pathHints?.length ? { pathHints: [...d.pathHints] } : {})
      };
    }
    if (event.locator.phone) {
      const p = event.locator.phone;
      clean.phone = {
        ...(p.resourceId ? { resourceId: p.resourceId } : {}),
        ...(p.text ? { text: p.text } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.label ? { label: p.label } : {}),
        ...(p.className ? { className: p.className } : {}),
        ...(p.packageName ? { packageName: p.packageName } : {}),
        ...(p.nearText ? { nearText: p.nearText } : {}),
        ...(p.state ? { state: { ...p.state } } : {})
      };
    }
    if (clean.browser || clean.desktop || clean.phone) return clean;
  }

  const el = event.element;
  if (!el) return undefined;

  if (route === "browser") {
    const attrs = sanitizeBrowserAttributes(el.attributes);
    const browser: BrowserLocator = {
      ...(el.role ? { role: el.role } : {}),
      ...(el.name || el.label || el.text ? { name: (el.name || el.label || el.text)!.trim() } : {}),
      ...(attrs ? { attributes: attrs } : {}),
      ...(el.semantics && Object.keys(el.semantics).length ? { semantics: { ...el.semantics } } : {}),
      ...(el.frameOrigin ? { frameOrigin: el.frameOrigin } : {}),
      ...(el.nearText ? { nearText: el.nearText } : {}),
      ...(el.pathHints?.length ? { pathHints: [...el.pathHints] } : {})
    };
    return Object.keys(browser).length ? { browser } : undefined;
  }

  if (route === "desktop") {
    const desktop: DesktopLocator = {
      ...(el.processName ? { processName: el.processName } : {}),
      ...(el.windowTitle ? { windowTitleRegex: escapeRegex(el.windowTitle) } : {}),
      ...(el.automationId ? { automationId: el.automationId } : {}),
      ...(el.role ? { role: el.role } : {}),
      ...(el.subrole ? { subrole: el.subrole } : {}),
      ...(el.title ? { title: el.title } : {}),
      ...(el.name ? { name: el.name } : {}),
      ...(el.text ? { text: el.text } : {}),
      ...(el.pathHints?.length ? { pathHints: [...el.pathHints] } : {})
    };
    return Object.keys(desktop).length ? { desktop } : undefined;
  }

  const phone: PhoneLocator = {
    ...(el.resourceId ? { resourceId: el.resourceId } : {}),
    ...(el.text ? { text: el.text } : {}),
    ...(el.description ? { description: el.description } : {}),
    ...(el.label ? { label: el.label } : {}),
    ...(el.className ? { className: el.className } : {}),
    ...(el.packageName ? { packageName: el.packageName } : {}),
    ...(el.nearText ? { nearText: el.nearText } : {}),
    ...(el.state && Object.keys(el.state).length ? { state: { ...el.state } } : {})
  };
  return Object.keys(phone).length ? { phone } : undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function locatorTargetSignature(route: FlowRoute, locator?: FlowLocator): string | null {
  if (!locator) return null;
  const sub = locator[route];
  if (!sub) return null;
  return `${route}:${JSON.stringify(sub)}`;
}

function classifyEffect(kind: string, event: RawTraceEvent, locator?: FlowLocator): FlowEffect {
  let inferred: FlowEffect = "read";
  if (["open", "scroll", "wait", "extract", "site", "sms.wait_code", "hover", "focus"].includes(kind)) {
    inferred = "read";
  } else if (["fill", "type", "select", "check", "uncheck", "press"].includes(kind)) {
    inferred = "idempotent_write";
  } else if (kind === "click" || kind === "invoke") {
    const semantics = locator?.browser?.semantics || event.element?.semantics || {};
    const labelText = [
      event.intent,
      locator?.browser?.name,
      locator?.browser?.attributes?.["aria-label"],
      locator?.browser?.attributes?.["data-testid"],
      locator?.desktop?.title,
      locator?.desktop?.name,
      locator?.phone?.text,
      locator?.phone?.description,
      locator?.phone?.label
    ]
      .filter(Boolean)
      .join(" ");

    if (
      semantics.isDestructive === true ||
      semantics.isPayment === true ||
      semantics.isSubmit === true ||
      IRREVERSIBLE_KEYWORDS_RE.test(labelText)
    ) {
      inferred = "irreversible_critical";
    } else if (semantics.isDownload === true || REVERSIBLE_WRITE_KEYWORDS_RE.test(labelText)) {
      inferred = "reversible_write";
    } else {
      inferred = "read";
    }
  }

  // Never downgrade an explicitly annotated higher-risk effect
  if (event.effect && EFFECT_RANK[event.effect] > EFFECT_RANK[inferred]) {
    return event.effect;
  }
  return inferred;
}

function inferParamDefinition(value: string): FlowParameterDef {
  if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(value)) {
    return { type: "string", pattern: "^20\\d{2}-(0[1-9]|1[0-2])$", required: true };
  }
  if (/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)) {
    return { type: "string", pattern: "^20\\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$", required: true };
  }
  if (/^https?:\/\/\S+$/i.test(value)) {
    return { type: "url", required: true };
  }
  if (/^-?\d+$/.test(value)) {
    return { type: "integer", required: true };
  }
  return { type: "string", required: true };
}

function isWriteOrExtract(event: RawTraceEvent): boolean {
  const kind = normalizeActionKind(event);
  return ["fill", "type", "select", "extract", "site", "sms.wait_code"].includes(kind) || event.downloadRegistered === true;
}

/** Parse JSON or JSONL trace payload into RawTraceEvent list. */
export function parseRawTracePayload(rawText: string): { events: RawTraceEvent[]; meta: Partial<CompileTraceInput> } {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw Object.assign(new Error("Trace 内容为空。"), { code: "FLOW_TRACE_EMPTY" });
  }
  // Try standard JSON first
  try {
    const parsed = JSON.parse(trimmed) as RawTraceEvent[] | CompileTraceInput;
    if (Array.isArray(parsed)) {
      return { events: parsed, meta: {} };
    }
    if (parsed && typeof parsed === "object") {
      const events = Array.isArray(parsed.events)
        ? parsed.events
        : Array.isArray(parsed.steps)
          ? parsed.steps
          : Array.isArray(parsed.records)
            ? parsed.records
            : [];
      return { events, meta: parsed };
    }
  } catch {
    // Fallback to JSONL (control-trace style)
    const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const events: RawTraceEvent[] = [];
    for (const line of lines) {
      events.push(JSON.parse(line) as RawTraceEvent);
    }
    return { events, meta: {} };
  }
  throw Object.assign(new Error("无法解析 Trace 内容，请提供 JSON 数组、Trace 对象或 JSONL。"), {
    code: "FLOW_TRACE_INVALID"
  });
}

export function compileTraceToFlow(
  input: RawTraceEvent[] | CompileTraceInput,
  options: CompileTraceOptions
): CompileTraceResult {
  if (!isValidFlowName(options.name)) {
    throw Object.assign(new Error(`无效的 Flow 名称：${options.name}`), { code: "FLOW_INVALID_NAME" });
  }

  const rawEvents = Array.isArray(input)
    ? input
    : Array.isArray(input.events)
      ? input.events
      : Array.isArray(input.steps)
        ? input.steps
        : Array.isArray(input.records)
          ? input.records
          : [];

  const stats: CompileTraceStats = {
    rawEvents: rawEvents.length,
    keptSteps: 0,
    prunedFailed: 0,
    prunedRetries: 0,
    prunedNoise: 0,
    prunedDeadEnds: 0,
    mergedFills: 0,
    sanitizedSecrets: [],
    inferredParams: []
  };

  // Pass 1: Identify superseded operationIds referenced by recoveryOf / retryOf
  const supersededOpIds = new Set<string>();
  for (const ev of rawEvents) {
    if (ev.recoveryOf) supersededOpIds.add(ev.recoveryOf);
    if (ev.retryOf) supersededOpIds.add(ev.retryOf);
  }

  // Pass 2: Filter failed, not-executed, superseded retries, and pure read-only noise
  const filtered: RawTraceEvent[] = [];
  for (const ev of rawEvents) {
    const kind = normalizeActionKind(ev);
    if (ev.ok === false || ev.actionOutcome === "not-executed" || ev.actionOutcome === "unknown") {
      stats.prunedFailed += 1;
      continue;
    }
    if (ev.operationId && supersededOpIds.has(ev.operationId)) {
      stats.prunedRetries += 1;
      continue;
    }
    if (NOISE_METHODS.has(kind) && !ev.keep) {
      stats.prunedNoise += 1;
      continue;
    }
    filtered.push(ev);
  }

  // Pass 3: Prune abandoned temporary tab branches (newTab -> ... -> closeTab with no extract/download)
  const afterTabPrune: RawTraceEvent[] = [];
  const openTabStart = new Map<string, number>();
  for (const ev of filtered) {
    const kind = normalizeActionKind(ev);
    if (kind === "newtab" && ev.tabId) {
      openTabStart.set(ev.tabId, afterTabPrune.length);
      afterTabPrune.push(ev);
      continue;
    }
    if (kind === "closetab" && ev.tabId && openTabStart.has(ev.tabId)) {
      const startIdx = openTabStart.get(ev.tabId)!;
      const tabSlice = afterTabPrune.slice(startIdx);
      const hasValuableOutput = tabSlice.some(item => item.tabId === ev.tabId && (item.extractAs || item.downloadRegistered));
      if (!hasValuableOutput) {
        let removed = 1; // this closeTab
        for (let idx = afterTabPrune.length - 1; idx >= startIdx; idx--) {
          if (afterTabPrune[idx].tabId === ev.tabId) {
            afterTabPrune.splice(idx, 1);
            removed += 1;
          }
        }
        stats.prunedDeadEnds += removed;
        openTabStart.delete(ev.tabId);
        continue;
      }
      openTabStart.delete(ev.tabId);
    }
    afterTabPrune.push(ev);
  }

  // Pass 4: Prune URL backtrack detours (URL_A -> ... -> back/open(URL_A) with no valuable writes/extracts)
  const prunedEvents: RawTraceEvent[] = [];
  for (const ev of afterTabPrune) {
    const kind = normalizeActionKind(ev);
    const targetUrl = kind === "back" ? ev.afterUrl || ev.url : kind === "open" ? ev.url : undefined;
    if (targetUrl) {
      // Look backward for an earlier event that already landed on targetUrl
      let prevIdx = -1;
      for (let i = prunedEvents.length - 1; i >= 0; i--) {
        const landed = prunedEvents[i].afterUrl || (normalizeActionKind(prunedEvents[i]) === "open" ? prunedEvents[i].url : undefined);
        if (landed === targetUrl) {
          prevIdx = i;
          break;
        }
      }
      if (prevIdx >= 0 && prevIdx < prunedEvents.length - 1) {
        const detour = prunedEvents.slice(prevIdx + 1);
        const hasValuable = detour.some(d => isWriteOrExtract(d));
        if (!hasValuable) {
          const removed = prunedEvents.length - (prevIdx + 1) + 1;
          prunedEvents.splice(prevIdx + 1);
          stats.prunedDeadEnds += removed;
          continue;
        }
      }
    }
    if (kind === "back" || kind === "newtab" || kind === "closetab") {
      stats.prunedDeadEnds += 1;
      continue;
    }
    prunedEvents.push(ev);
  }

  // Pass 5: Merge consecutive fill/type events on the exact same target locator
  const mergedEvents: RawTraceEvent[] = [];
  for (const ev of prunedEvents) {
    const kind = normalizeActionKind(ev);
    const route = normalizeRoute(ev.route);
    const locator = extractLocator(route, ev);
    if ((kind === "fill" || kind === "type") && mergedEvents.length > 0) {
      const prev = mergedEvents[mergedEvents.length - 1];
      const prevKind = normalizeActionKind(prev);
      const prevRoute = normalizeRoute(prev.route);
      const prevSig = locatorTargetSignature(prevRoute, extractLocator(prevRoute, prev));
      const curSig = locatorTargetSignature(route, locator);
      if ((prevKind === "fill" || prevKind === "type") && prevSig && prevSig === curSig) {
        mergedEvents[mergedEvents.length - 1] = {
          ...prev,
          ...ev,
          actionKind: "fill",
          locator: locator || prev.locator,
          element: ev.element || prev.element
        };
        stats.mergedFills += 1;
        continue;
      }
    }
    mergedEvents.push(ev);
  }

  // Pass 6: Build FlowIRv1 steps, parameterize values, and sanitize secrets
  const parameters: Record<string, FlowParameterDef> = {};
  const paramEntries = Object.entries(options.params || {})
    .filter(([k, v]) => Boolean(k) && Boolean(v))
    .sort((a, b) => b[1].length - a[1].length); // longest value first to avoid partial shadowing

  for (const [paramName, paramValue] of paramEntries) {
    parameters[paramName] = inferParamDefinition(paramValue);
    stats.inferredParams.push(paramName);
  }

  const replaceParams = (text: string): string => {
    let out = text;
    for (const [paramName, paramValue] of paramEntries) {
      if (out.includes(paramValue)) {
        out = out.split(paramValue).join(`{{${paramName}}}`);
      }
    }
    return out;
  };

  const allowedOriginSet = new Set<string>(options.allowedOrigins || []);
  if (!Array.isArray(input) && Array.isArray(input.allowedOrigins)) {
    for (const o of input.allowedOrigins) allowedOriginSet.add(o);
  }

  const secretMode = options.secretMode ?? "sanitize";
  const boundSecretSlots = new Set<string>();
  const steps: FlowStep[] = [];
  const usedStepIds = new Set<string>();

  const nextStepId = (preferred: string | undefined, index: number, kind: string): string => {
    const base = (preferred || `step-${index + 1}-${kind.replace(/[^a-zA-Z0-9]+/g, "-")}`)
      .replace(/[^a-zA-Z0-9._-]/g, "-")
      .replace(/^[^a-zA-Z0-9]+/, "s")
      .slice(0, 70);
    let candidate = base || `step-${index + 1}`;
    let suffix = 2;
    while (usedStepIds.has(candidate)) {
      candidate = `${base}-${suffix++}`;
    }
    usedStepIds.add(candidate);
    return candidate;
  };

  for (let i = 0; i < mergedEvents.length; i++) {
    const ev = mergedEvents[i];
    const route = normalizeRoute(ev.route);
    const kind = normalizeActionKind(ev);
    const locator = extractLocator(route, ev);
    const stepId = nextStepId(ev.id, i, kind);
    const effect = classifyEffect(kind, ev, locator);
    const healPolicy = effect === "irreversible_critical" ? "never" : kind === "sms.wait_code" ? "never" : "read-only";

    let op: FlowStepOp;
    if (kind === "open") {
      const rawUrl = String(ev.url || "").trim();
      if (!rawUrl) continue;
      let parsedUrl: URL | undefined;
      try {
        parsedUrl = new URL(rawUrl);
        if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
          allowedOriginSet.add(parsedUrl.origin);
        }
      } catch {
        // leave URL validation to validateFlow
      }
      // Never corrupt URL origin (e.g. "127.0.0.1" when a short param value like "0" is passed),
      // unless a parameter value explicitly matches the full URL.
      const exactFullUrlParam = paramEntries.find(([, v]) => v === rawUrl);
      let url: string;
      if (exactFullUrlParam) {
        url = `{{${exactFullUrlParam[0]}}}`;
      } else if (parsedUrl && (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:")) {
        const suffix = `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
        url = `${parsedUrl.origin}${replaceParams(suffix)}`;
      } else {
        url = replaceParams(rawUrl);
      }
      const secretHit = detectSensitiveValue(url, `${stepId} url`, false);
      if (secretHit) {
        if (secretMode === "reject") {
          throw Object.assign(new Error(`编译拒绝：步骤 "${stepId}" 的 URL 含敏感凭据 (${secretHit.redactedPreview})。`), {
            code: "FLOW_COMPILE_SECRET_DETECTED",
            finding: secretHit
          });
        }
        // Redact sensitive query param value to a runtime secret slot
        const slot = secretHit.suggestedSlot;
        url = url.replace(
          /([?&](?:token|access_token|id_token|api_key|apikey|password|passwd|secret|auth|session_token|otp)=)([^&#]+)/i,
          `$1{{secret:${slot}}}`
        );
        if (!boundSecretSlots.has(slot)) {
          parameters[slot] = { type: "string", required: true, secret: true };
          boundSecretSlots.add(slot);
        }
        stats.sanitizedSecrets.push({ stepId, code: secretHit.code, slot, redactedPreview: secretHit.redactedPreview });
      }
      op = { kind: "open", url };
    } else if (kind === "click") {
      if (!locator?.[route]) continue;
      op = { kind: "click" };
    } else if (kind === "invoke") {
      if (!locator?.[route]) continue;
      op = { kind: "invoke" };
    } else if (kind === "fill" || kind === "type" || kind === "select") {
      if (!locator?.[route]) continue;
      const rawVal = String(ev.value ?? "");
      let val = replaceParams(rawVal);
      const contextHint = [
        stepId,
        ev.intent,
        locator.browser?.name,
        locator.browser?.attributes?.name,
        locator.browser?.attributes?.["aria-label"],
        locator.browser?.attributes?.type,
        locator.desktop?.name,
        locator.phone?.text,
        locator.phone?.resourceId
      ].filter(Boolean).join(" ");
      const isPassword = locator.browser?.attributes?.type?.toLowerCase() === "password";
      const secretHit = detectSensitiveValue(val, contextHint, isPassword);
      if (secretHit) {
        if (secretMode === "reject") {
          throw Object.assign(new Error(`编译拒绝：步骤 "${stepId}" 含明文敏感凭据 (${secretHit.redactedPreview})。`), {
            code: "FLOW_COMPILE_SECRET_DETECTED",
            finding: secretHit
          });
        }
        const slot = secretHit.suggestedSlot;
        val = `{{secret:${slot}}}`;
        if (!boundSecretSlots.has(slot)) {
          parameters[slot] = { type: "string", required: true, secret: true };
          boundSecretSlots.add(slot);
        }
        stats.sanitizedSecrets.push({ stepId, code: secretHit.code, slot, redactedPreview: secretHit.redactedPreview });
      }
      op = kind === "select" ? { kind: "select", value: val } : { kind, value: val };
    } else if (kind === "check" || kind === "uncheck" || kind === "hover" || kind === "focus") {
      if (!locator?.[route]) continue;
      op = { kind };
    } else if (kind === "press") {
      const keys = ev.keys?.length ? ev.keys : undefined;
      const key = ev.key || (!keys ? "Enter" : undefined);
      op = { kind: "press", ...(key ? { key } : {}), ...(keys ? { keys } : {}) };
    } else if (kind === "scroll") {
      op = { kind: "scroll", ...(ev.direction ? { direction: ev.direction } : { direction: "down" }) };
    } else if (kind === "wait") {
      op = {
        kind: "wait",
        ...(ev.timeoutSec ? { timeoutMs: ev.timeoutSec * 1000 } : {}),
        ...(ev.afterTextAppears ? { textAppears: replaceParams(ev.afterTextAppears) } : {})
      };
    } else if (kind === "extract") {
      op = {
        kind: "extract",
        as: ev.extractAs || `extracted_${i + 1}`,
        mode: ev.extractMode || "text",
        ...(ev.extractAttribute ? { attribute: ev.extractAttribute } : {})
      };
    } else if (kind === "site" && ev.siteOperation) {
      op = {
        kind: "site",
        operation: ev.siteOperation,
        ...(ev.siteParams ? { params: ev.siteParams } : {}),
        ...(ev.extractAs ? { as: ev.extractAs } : {})
      };
    } else if (kind === "sms.wait_code") {
      const slot = ev.bindSecretSlot || "otp_code";
      boundSecretSlots.add(slot);
      op = {
        kind: "sms.wait_code",
        ...(ev.device ? { device: ev.device } : {}),
        ...(ev.senderPattern ? { senderPattern: ev.senderPattern } : {}),
        ...(ev.query ? { query: ev.query } : {}),
        timeoutSec: ev.timeoutSec ?? 45,
        bindSecretSlot: slot
      };
    } else {
      stats.prunedNoise += 1;
      continue;
    }

    // Build postcondition from trace if available
    let postcondition: FlowPostcondition | undefined = ev.postcondition ? { ...ev.postcondition } : undefined;
    if (!postcondition) {
      const inferredPost: FlowPostcondition = {};
      if (ev.afterUrl) {
        try {
          const parsedAfter = new URL(ev.afterUrl);
          const pathWithQuery = `${parsedAfter.pathname}${parsedAfter.search}`;
          inferredPost.urlMatches = replaceParams(escapeRegex(pathWithQuery)).replace(/\\\{\\\{([^}]+)\\\}\\\}/g, "{{$1}}");
        } catch {
          // ignore invalid URL
        }
      }
      if (ev.afterTextAppears) {
        inferredPost.textAppears = replaceParams(ev.afterTextAppears);
      }
      if (ev.downloadRegistered) {
        inferredPost.downloadRegistered = true;
      }
      if (Object.keys(inferredPost).length > 0) {
        postcondition = inferredPost;
      }
    } else {
      if (postcondition.urlMatches) {
        postcondition.urlMatches = replaceParams(postcondition.urlMatches);
      }
      if (postcondition.textAppears) {
        postcondition.textAppears = replaceParams(postcondition.textAppears);
      }
      if (postcondition.textDisappears) {
        postcondition.textDisappears = replaceParams(postcondition.textDisappears);
      }
      if (postcondition.fieldValueEquals !== undefined) {
        postcondition.fieldValueEquals = replaceParams(postcondition.fieldValueEquals);
      }
    }

    const intent =
      ev.intent?.trim() ||
      `${kind} ${locator?.browser?.name || locator?.desktop?.title || locator?.desktop?.name || locator?.phone?.text || ev.url || stepId}`.trim();

    steps.push({
      id: stepId,
      route: op.kind === "sms.wait_code" ? "phone" : route,
      effect,
      healPolicy,
      ...(ev.optional ? { optional: true } : {}),
      ...(ev.whenPresent ? { whenPresent: ev.whenPresent } : {}),
      intent,
      ...(locator ? { locator } : {}),
      op,
      ...(postcondition ? { postcondition } : {})
    });
  }

  if (steps.length === 0) {
    throw Object.assign(new Error("提纯后没有剩余可执行步骤，请检查输入 Trace 是否包含有效动作。"), {
      code: "FLOW_COMPILE_NO_STEPS"
    });
  }

  stats.keptSteps = steps.length;

  const now = new Date().toISOString();
  const draftFlow: FlowIRv1 = {
    version: 1,
    name: options.name,
    ...(options.description || options.goal ? { description: options.description || options.goal } : {}),
    revision: "sha256:pending",
    flowVersion: 1,
    status: "stable",
    allowedOrigins: Array.from(allowedOriginSet),
    parameters,
    healBudget: {
      maxStepsPerRun: options.healBudget?.maxStepsPerRun ?? 2,
      maxRetriesPerStep: options.healBudget?.maxRetriesPerStep ?? 1
    },
    steps,
    createdAt: now,
    updatedAt: now
  };
  draftFlow.revision = computeFlowRevision(draftFlow);

  const validated = validateFlow(draftFlow);
  if (!validated.ok || !validated.flow) {
    const details = validated.errors.map(e => `${e.path}: ${e.message}`).join("; ");
    throw Object.assign(new Error(`编译后的 Flow 未通过校验：${details}`), {
      code: validated.errors[0]?.code || "FLOW_SCHEMA_INVALID",
      errors: validated.errors
    });
  }

  return { flow: validated.flow, stats };
}
