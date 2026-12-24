import { randomUUID } from "node:crypto";
import { controlRecovery, type ControlRecovery } from "../../shared/control-recovery";
import type {
  DryRunPlannedStep,
  FlowCondition,
  FlowHealHistoryEntry,
  FlowHealTier,
  FlowRunStreamEvent,
  FlowStepExtract
} from "../../shared/flows";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import type { BrowserFlowExecutor } from "./browser-adapter";
import { attemptBoundedStepHeal, createCanaryPatchFromHeal, type FlowHealMode, type HealResolver } from "./healer";
import { locateElementInObservation, type FlowObservation, type ObservationElement } from "./locator";
import { createRouteAdapters, type RouteAdaptersOptions } from "./route-adapters";
import {
  extractTemplateReferences,
  isOriginAllowed,
  parsePureVaultTemplate,
  renderFlowTemplate,
  resolveJsonPath,
  validateFlow,
  validateFlowRuntimeParams,
  type FlowIRv1,
  type FlowLocator,
  type FlowPostcondition,
  type FlowRoute,
  type FlowStep,
  type FlowWhenPresent
} from "./schema";
import { VaultStore } from "../vault/store";
import { wipeBuffer } from "../vault/types";
import { FlowStore, type CanaryPatch, type FlowRunReceipt, type FlowStepReceipt } from "./store";

export type { DryRunPlannedStep, FlowRunStreamEvent };

export interface FlowObserveContext {
  session?: string;
  profile?: string;
  cdpPort?: number;
  device?: string;
  windowId?: string;
  electronTarget?: string;
  gpuiTarget?: string;
  remoteSession?: string;
  remoteBrowserId?: string;
}

export interface FlowAdapterActionRequest {
  stepId: string;
  route: FlowRoute;
  opKind: string;
  version?: string;
  ref?: string;
  locator?: FlowLocator;
  url?: string;
  value?: string;
  maskedValue?: string;
  containsSecret?: boolean;
  vaultSecret?: { alias: string; totp: boolean };
  vaultTemplate?: string;
  key?: string;
  keys?: string[];
  direction?: string;
  amount?: number;
  button?: "left" | "right" | "middle";
  double?: boolean;
  clearFirst?: boolean;
  extractMode?: "text" | "value" | "attribute" | "url" | "json" | "regex";
  extractAttribute?: string;
  timeoutMs?: number;
  session?: string;
  profile?: string;
  device?: string;
  windowId?: string;
  electronTarget?: string;
  gpuiTarget?: string;
  remoteSession?: string;
  remoteBrowserId?: string;
}

export interface FlowAdapterActionResult {
  ok: boolean;
  actionOutcome: "completed" | "not-executed" | "unknown" | "not-applicable";
  code?: string;
  message?: string;
  recovery?: ControlRecovery;
  observation?: FlowObservation;
  extractedValue?: unknown;
  downloadRegistered?: boolean;
}

export interface FlowSmsWaitRequest {
  device?: string;
  senderPattern?: string;
  query?: string;
  timeoutSec: number;
  codePattern?: string;
  since: number;
}

export interface FlowSmsWaitResult {
  ok: boolean;
  code?: string;
  sender?: string;
  messageId?: string;
  timedOut?: boolean;
  errorCode?: string;
  message?: string;
}

export interface FlowSiteRequest {
  operation: string;
  preset?: string;
  params?: Record<string, unknown>;
}

export interface FlowSiteResult {
  ok: boolean;
  items?: unknown[];
  data?: unknown;
  errorCode?: string;
  message?: string;
}

export interface FlowExecutionAdapter {
  supportsVaultFillSecret?: boolean;
  observe(route: FlowRoute, context: FlowObserveContext): Promise<FlowObservation>;
  execute(request: FlowAdapterActionRequest): Promise<FlowAdapterActionResult>;
  waitSmsCode(request: FlowSmsWaitRequest): Promise<FlowSmsWaitResult>;
  runSite?(request: FlowSiteRequest): Promise<FlowSiteResult>;
  cleanup?(): Promise<void>;
}

export interface RunFlowOptions {
  params?: Record<string, unknown>;
  healMode?: FlowHealMode;
  autoHealWriteBack?: boolean;
  dryRun?: boolean;
  approveWrites?: boolean;
  session?: string;
  profile?: string;
  cdpPort?: number;
  device?: string;
  windowId?: string;
  electronTarget?: string;
  gpuiTarget?: string;
  remoteSession?: string;
  remoteBrowserId?: string;
  store?: FlowStore;
  vaultStore?: VaultStore;
  adapter?: FlowExecutionAdapter;
  healResolver?: HealResolver;
  saveReceipt?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: FlowRunStreamEvent) => void;
}

export interface RunFlowResult {
  ok: boolean;
  exitCode: number;
  status: FlowRunReceipt["status"];
  runId: string;
  flowName: string;
  flowRevision: string;
  receiptPath?: string;
  receipt: FlowRunReceipt;
  plan?: DryRunPlannedStep[];
  extracted?: Record<string, unknown>;
  canaryPatches?: CanaryPatch[];
  healHistory?: FlowHealHistoryEntry[];
  pausedStep?: FlowRunReceipt["pausedStep"];
  approvalHint?: string;
  code?: string;
  message?: string;
  recovery?: ControlRecovery;
}

const USER_TAKEOVER_CODE_RE = /USER_IN_CONTROL|USER_TAKEOVER|CONTROL_PAUSED|USER_STOPPED|GPUI_PAUSED/;
const UNKNOWN_OUTCOME_CODE_RE = /NATIVE_COMMAND_TIMEOUT|ETIMEDOUT|ECONNRESET|DISCONNECTED|DEBUGGER_DETACHED|OUTCOME_UNKNOWN/;
const AUTO_WRITEBACK_MIN_CONFIDENCE = 0.85;

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function summarizeOpForHuman(
  step: FlowStep,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  vars: Record<string, unknown>
): string {
  const op = step.op;
  const opts = { allowUnresolvedSecrets: true, allowUnresolvedVars: true, vars };
  if (op.kind === "open") {
    const rendered = renderFlowTemplate(op.url, publicParams, secretSlots, opts);
    return `open ${rendered.masked}`;
  }
  if (op.kind === "fill" || op.kind === "type" || op.kind === "select") {
    const rendered = renderFlowTemplate(op.value, publicParams, secretSlots, opts);
    return `${op.kind} ${rendered.containsSecret ? rendered.masked : JSON.stringify(rendered.masked)}`;
  }
  if (op.kind === "sms.wait_code") {
    const target = op.bindSecretSlot || op.bindVar || "otp_code";
    return `sms.wait_code -> {{secret:${target}}}${op.senderPattern ? ` (sender~=${op.senderPattern})` : ""}`;
  }
  if (op.kind === "extract") {
    return `extract(${op.mode || "text"}) -> ${op.as}`;
  }
  if (op.kind === "wait_for") {
    const parts = [
      op.textAppears ? `text~="${op.textAppears}"` : "",
      op.textMatches ? `text~=/${op.textMatches}/` : "",
      op.urlMatches ? `url~=/${op.urlMatches}/` : "",
      op.varName ? `var:${op.varName}` : "",
      op.elementExists !== undefined ? `elementExists=${op.elementExists}` : ""
    ].filter(Boolean);
    return `wait_for(${parts.join(", ") || "ready"})`;
  }
  if (op.kind === "branch") {
    const c = op.condition;
    const condDesc =
      c.varName
        ? `var:${c.varName} ${c.operator || "eq"} ${c.value ?? ""}`
        : c.textAppears
          ? `text:"${c.textAppears}"`
          : c.urlMatches
            ? `url:/${c.urlMatches}/`
            : "elementExists";
    return `branch(${c.not ? "NOT " : ""}${condDesc}) -> then:${op.thenSteps.length}${op.elseSteps?.length ? ` / else:${op.elseSteps.length}` : ""}`;
  }
  if (op.kind === "site") {
    return `site ${op.operation}`;
  }
  return op.kind;
}

function summarizeLocator(route: FlowRoute, locator?: FlowLocator): string | undefined {
  if (!locator?.[route]) return undefined;
  if (route === "browser" && locator.browser) {
    const b = locator.browser;
    return [b.role, b.name, b.testid || b.attributes?.["data-testid"]].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "electron" && locator.electron) {
    const e = locator.electron;
    return [e.appId, e.role, e.name, e.testid || e.attributes?.["data-testid"]].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "desktop" && locator.desktop) {
    const d = locator.desktop;
    return [d.role, d.title || d.name, d.automationId].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "phone" && locator.phone) {
    const p = locator.phone;
    return [p.resourceId, p.text || p.label || p.description].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "gpui" && locator.gpui) {
    const g = locator.gpui;
    return [g.elementId, g.role, g.name || g.text || g.label].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "remote" && locator.remote) {
    const r = locator.remote;
    return [r.targetKind, r.role || r.browser?.role || r.desktop?.role, r.name || r.title || r.text || r.browser?.name || r.desktop?.title]
      .filter(Boolean)
      .join(" / ") || undefined;
  }
  return undefined;
}

function observationTextCorpus(obs: FlowObservation): string {
  const chunks: string[] = [];
  if (obs.text) chunks.push(obs.text);
  if (obs.title) chunks.push(obs.title);
  for (const el of obs.elements || []) {
    if (el.text) chunks.push(el.text);
    if (el.name) chunks.push(el.name);
    if (el.title) chunks.push(el.title);
    if (el.label) chunks.push(el.label);
  }
  return chunks.join("\n");
}

function isSideEffectGateActive(step: FlowStep): { gated: boolean; reason?: string } {
  if (step.effect === "irreversible_critical") {
    return {
      gated: true,
      reason: step.sideEffectGate?.reason || `步骤 "${step.id}" 属于不可逆高危写操作（${step.intent}）`
    };
  }
  if (step.sideEffectGate?.enabled === true) {
    return {
      gated: true,
      reason:
        step.sideEffectGate.reason ||
        `步骤 "${step.id}" 已启用副作用硬闸门（${step.sideEffectGate.category || "custom"}）`
    };
  }
  return { gated: false };
}

export function extractValueFromResult(
  spec: FlowStepExtract,
  obs: FlowObservation | undefined,
  actionResult: FlowAdapterActionResult | undefined,
  matchedRef?: string
): unknown {
  const mode = spec.mode || "text";
  if (mode === "url") {
    return actionResult?.extractedValue !== undefined ? actionResult.extractedValue : obs?.url;
  }

  let el: ObservationElement | undefined;
  if (obs && matchedRef) {
    el = obs.elements.find(e => e.ref === matchedRef);
  }

  let raw: unknown = actionResult?.extractedValue;
  if (raw === undefined) {
    if (mode === "value") {
      raw = el ? el.value ?? el.text : undefined;
    } else if (mode === "attribute" && spec.attribute) {
      raw = el?.attributes?.[spec.attribute];
    } else if (el) {
      raw = el.text ?? el.name ?? el.label ?? el.value;
    } else if (obs) {
      raw = obs.text;
    }
  }

  if (mode === "json") {
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        // leave as undefined if invalid JSON
        return undefined;
      }
    }
    return spec.jsonPath ? resolveJsonPath(parsed, spec.jsonPath) : parsed;
  }

  if (mode === "regex") {
    const str = raw !== undefined && raw !== null ? String(raw) : obs ? observationTextCorpus(obs) : "";
    if (!spec.regex) return str;
    const match = new RegExp(spec.regex).exec(str);
    if (!match) return undefined;
    return match[1] !== undefined ? match[1] : match[0];
  }

  return raw;
}

function lookupRuntimeVar(
  varName: string,
  publicParams: Record<string, string | number | boolean>,
  vars: Record<string, unknown>,
  secretSlots: Map<string, string>
): unknown {
  const segments = varName.split(".");
  const root = segments[0];
  const rest = segments.slice(1);
  if (Object.prototype.hasOwnProperty.call(vars, root)) {
    return rest.length > 0 ? resolveJsonPath(vars[root], rest) : vars[root];
  }
  if (Object.prototype.hasOwnProperty.call(publicParams, root)) {
    return rest.length > 0 ? undefined : publicParams[root];
  }
  if (secretSlots.has(root)) {
    const val = secretSlots.get(root)!;
    return rest.length > 0 ? resolveJsonPath(val, rest) : val;
  }
  return undefined;
}

function evaluateVarComparison(
  actual: unknown,
  operator: NonNullable<FlowCondition["operator"]>,
  expected: string | number | boolean | undefined
): boolean {
  switch (operator) {
    case "exists":
      return actual !== undefined && actual !== null && actual !== "";
    case "eq":
      if (typeof expected === "number") return Number(actual) === expected;
      if (typeof expected === "boolean") return actual === expected || String(actual).toLowerCase() === String(expected);
      return String(actual ?? "") === String(expected ?? "");
    case "neq":
      return !evaluateVarComparison(actual, "eq", expected);
    case "contains":
      return String(actual ?? "").includes(String(expected ?? ""));
    case "matches":
      try {
        return new RegExp(String(expected ?? "")).test(String(actual ?? ""));
      } catch {
        return false;
      }
    case "gt": {
      const a = Number(actual);
      const b = Number(expected);
      return Number.isFinite(a) && Number.isFinite(b) && a > b;
    }
    case "lt": {
      const a = Number(actual);
      const b = Number(expected);
      return Number.isFinite(a) && Number.isFinite(b) && a < b;
    }
  }
}

function conditionNeedsObservation(cond: FlowCondition): boolean {
  return Boolean(
    cond.elementExists !== undefined ||
      cond.locator ||
      cond.textAppears ||
      cond.textMatches ||
      cond.urlMatches
  );
}

export function evaluateCondition(
  cond: FlowCondition,
  defaultRoute: FlowRoute,
  obs: FlowObservation | undefined,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  vars: Record<string, unknown>,
  fallbackLocator?: FlowLocator
): boolean {
  const tmplOpts = { vars };
  let matched = true;

  if (cond.varName) {
    const actual = lookupRuntimeVar(cond.varName, publicParams, vars, secretSlots);
    const op = cond.operator || (cond.value !== undefined ? "eq" : "exists");
    let expectedVal = cond.value;
    if (typeof expectedVal === "string" && /\{\{/.test(expectedVal)) {
      expectedVal = renderFlowTemplate(expectedVal, publicParams, secretSlots, tmplOpts).rendered;
    }
    if (!evaluateVarComparison(actual, op, expectedVal)) {
      matched = false;
    }
  }

  if (matched && cond.urlMatches) {
    const pattern = renderFlowTemplate(cond.urlMatches, publicParams, secretSlots, tmplOpts).rendered;
    if (!obs?.url || !new RegExp(pattern).test(obs.url)) matched = false;
  }

  if (matched && (cond.textAppears || cond.textMatches)) {
    const corpus = obs ? observationTextCorpus(obs) : "";
    if (cond.textAppears) {
      const needle = renderFlowTemplate(cond.textAppears, publicParams, secretSlots, tmplOpts).rendered;
      if (!corpus.includes(needle)) matched = false;
    }
    if (matched && cond.textMatches) {
      const pattern = renderFlowTemplate(cond.textMatches, publicParams, secretSlots, tmplOpts).rendered;
      if (!new RegExp(pattern).test(corpus)) matched = false;
    }
  }

  if (matched && (cond.elementExists !== undefined || cond.locator)) {
    const checkRoute = cond.route || defaultRoute;
    const targetLocator =
      typeof cond.elementExists === "object" ? cond.elementExists : cond.locator || fallbackLocator;
    if (!obs || !targetLocator) {
      matched = false;
    } else {
      const located = locateElementInObservation(checkRoute, targetLocator, obs);
      if (cond.elementExists === false) {
        if (located.ok) matched = false;
      } else if (!located.ok) {
        matched = false;
      }
    }
  }

  return cond.not ? !matched : matched;
}

function checkWhenPresent(
  whenPresent: FlowWhenPresent,
  route: FlowRoute,
  obs: FlowObservation,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  vars: Record<string, unknown>
): boolean {
  const tmplOpts = { vars };
  if (whenPresent.urlMatches) {
    const pattern = renderFlowTemplate(whenPresent.urlMatches, publicParams, secretSlots, tmplOpts).rendered;
    if (!obs.url || !new RegExp(pattern).test(obs.url)) return false;
  }
  if (whenPresent.textAppears) {
    const needle = renderFlowTemplate(whenPresent.textAppears, publicParams, secretSlots, tmplOpts).rendered;
    if (!observationTextCorpus(obs).includes(needle)) return false;
  }
  if (whenPresent.locator) {
    const checkRoute = whenPresent.route || route;
    const located = locateElementInObservation(checkRoute, whenPresent.locator, obs);
    if (whenPresent.elementExists === false) {
      if (located.ok) return false;
    } else if (!located.ok) {
      return false;
    }
  }
  return true;
}

function verifyPostcondition(
  post: FlowPostcondition,
  step: FlowStep,
  obs: FlowObservation | undefined,
  actionResult: FlowAdapterActionResult,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  vars: Record<string, unknown>,
  matchedRef?: string
): { ok: true } | { ok: false; message: string } {
  const tmplOpts = { vars };

  if (post.downloadRegistered === true) {
    const downloaded = actionResult.downloadRegistered === true || Boolean(obs?.downloads && obs.downloads.length > 0);
    if (!downloaded) {
      return { ok: false, message: "后置断言失败：未检测到 downloadRegistered 下载事件。" };
    }
  }

  if (!obs) {
    const needsObs = Boolean(
      post.urlMatches ||
        post.textAppears ||
        post.textDisappears ||
        post.elementExists !== undefined ||
        post.elementDisappears !== undefined ||
        post.fieldValueEquals !== undefined
    );
    if (needsObs) {
      return { ok: false, message: "后置断言失败：动作后未返回新鲜 observation。" };
    }
    return { ok: true };
  }

  if (post.urlMatches) {
    const pattern = renderFlowTemplate(post.urlMatches, publicParams, secretSlots, tmplOpts).rendered;
    if (!obs.url || !new RegExp(pattern).test(obs.url)) {
      return { ok: false, message: `后置断言失败：当前 URL "${obs.url || ""}" 不匹配 ${pattern}。` };
    }
  }

  const corpus = observationTextCorpus(obs);
  if (post.textAppears) {
    const needle = renderFlowTemplate(post.textAppears, publicParams, secretSlots, tmplOpts).rendered;
    if (!corpus.includes(needle)) {
      return { ok: false, message: `后置断言失败：页面未出现预期文本 "${needle}"。` };
    }
  }

  if (post.textDisappears) {
    const needle = renderFlowTemplate(post.textDisappears, publicParams, secretSlots, tmplOpts).rendered;
    if (corpus.includes(needle)) {
      return { ok: false, message: `后置断言失败：文本 "${needle}" 仍然存在。` };
    }
  }

  if (post.elementExists !== undefined) {
    const targetLocator = typeof post.elementExists === "object" ? post.elementExists : step.locator;
    if (post.elementExists === true || typeof post.elementExists === "object") {
      if (!targetLocator) {
        return { ok: false, message: "后置断言失败：elementExists 缺少 locator。" };
      }
      const res = locateElementInObservation(step.route, targetLocator, obs);
      if (!res.ok) {
        return { ok: false, message: `后置断言失败：预期元素未出现 (${res.code})。` };
      }
    }
  }

  if (post.elementDisappears !== undefined) {
    const targetLocator = typeof post.elementDisappears === "object" ? post.elementDisappears : step.locator;
    if (post.elementDisappears === true || typeof post.elementDisappears === "object") {
      if (targetLocator) {
        const res = locateElementInObservation(step.route, targetLocator, obs);
        if (res.ok) {
          return { ok: false, message: `后置断言失败：预期消失的元素 ${res.ref} 依然存在。` };
        }
      }
    }
  }

  if (post.fieldValueEquals !== undefined) {
    const expected = renderFlowTemplate(post.fieldValueEquals, publicParams, secretSlots, tmplOpts);
    let targetEl: ObservationElement | undefined;
    if (step.locator) {
      const located = locateElementInObservation(step.route, step.locator, obs);
      if (located.ok) targetEl = located.element;
    }
    if (!targetEl && matchedRef) {
      targetEl = obs.elements.find(el => el.ref === matchedRef);
    }
    if (!targetEl || String(targetEl.value ?? "") !== expected.rendered) {
      return {
        ok: false,
        message: `后置断言失败：字段值与预期不符（预期 ${expected.containsSecret ? "<REDACTED_SECRET>" : expected.masked}）。`
      };
    }
  }

  return { ok: true };
}

/**
 * Real ProfilePilot execution adapter bridging `ppilot flow` onto all 6 routes:
 * browser (Extension / Gateway), electron, desktop, phone (+ SMS), gpui, and remote.
 */
export function createProfilePilotFlowAdapter(
  options: RouteAdaptersOptions & {
    request?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;
    browserExecutor?: BrowserFlowExecutor;
  } = {}
): FlowExecutionAdapter {
  const routes = createRouteAdapters(options);

  return {
    supportsVaultFillSecret: true,
    async observe(route, ctx): Promise<FlowObservation> {
      switch (route) {
        case "browser":
          return routes.getBrowserExecutor().observe(ctx);
        case "electron":
          return routes.observeElectron(ctx);
        case "desktop":
          return routes.observeDesktop(ctx);
        case "phone":
          return routes.observePhone(ctx);
        case "gpui":
          return routes.observeGpui(ctx);
        case "remote":
          return routes.observeRemote(ctx);
      }
    },

    async execute(req): Promise<FlowAdapterActionResult> {
      switch (req.route) {
        case "browser":
          return routes.getBrowserExecutor().execute(req);
        case "electron":
          return routes.executeElectron(req);
        case "desktop":
          return routes.executeDesktop(req);
        case "phone":
          return routes.executePhone(req);
        case "gpui":
          return routes.executeGpui(req);
        case "remote":
          return routes.executeRemote(req);
      }
    },

    async waitSmsCode(req): Promise<FlowSmsWaitResult> {
      return routes.waitSmsCode(req);
    },

    async runSite(req): Promise<FlowSiteResult> {
      const browser = routes.getBrowserExecutor();
      if (!browser.runSite) {
        return { ok: false, errorCode: "FLOW_SITE_ADAPTER_UNAVAILABLE", message: "当前浏览器执行器未提供 site 适配器能力。" };
      }
      return browser.runSite(req);
    },

    async cleanup(): Promise<void> {
      await routes.cleanup();
    }
  };
}

export async function runFlow(flowInput: FlowIRv1, options: RunFlowOptions = {}): Promise<RunFlowResult> {
  const nowFn = options.now ?? Date.now;
  const sleepFn = options.sleep ?? defaultSleep;
  const startedAtMs = nowFn();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = `run_${startedAtMs}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const healMode: FlowHealMode = options.healMode ?? "off";
  const autoHealWriteBack = Boolean(options.autoHealWriteBack);
  const dryRun = Boolean(options.dryRun);
  const approveWrites = Boolean(options.approveWrites);

  const emitEvent = (partial: Omit<FlowRunStreamEvent, "runId" | "flowName" | "timestamp">): void => {
    if (!options.onEvent) return;
    try {
      options.onEvent({
        runId,
        flowName: flowInput.name,
        timestamp: new Date(nowFn()).toISOString(),
        ...partial
      });
    } catch {
      // Never let stream observer errors break flow execution
    }
  };

  // Ephemeral in-memory secret slots: ALWAYS cleared in finally, NEVER persisted to disk
  const secretSlots = new Map<string, string>();
  const allObservedSecretValues = new Set<string>();
  let currentFlowRevision = flowInput.revision;

  const buildResult = (
    status: FlowRunReceipt["status"],
    exitCode: number,
    steps: FlowStepReceipt[],
    extras: {
      code?: string;
      message?: string;
      recovery?: ControlRecovery;
      plan?: DryRunPlannedStep[];
      extracted?: Record<string, unknown>;
      canaryPatches?: CanaryPatch[];
      healHistory?: FlowHealHistoryEntry[];
      pausedStep?: FlowRunReceipt["pausedStep"];
      approvalHint?: string;
    } = {}
  ): RunFlowResult => {
    const finishedAtMs = nowFn();
    const receipt: FlowRunReceipt = {
      version: 1,
      runId,
      flowName: flowInput.name,
      flowRevision: currentFlowRevision,
      flowVersion: flowInput.flowVersion,
      status,
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      healMode,
      dryRun,
      approveWrites,
      steps,
      ...(extras.extracted && Object.keys(extras.extracted).length ? { extracted: extras.extracted } : {}),
      ...(extras.canaryPatches?.length ? { canaryPatches: extras.canaryPatches.map(p => p.patchId) } : {}),
      ...(extras.healHistory?.length ? { healEvents: extras.healHistory } : {}),
      ...(extras.pausedStep ? { pausedStep: extras.pausedStep } : {}),
      ...(extras.code ? { errorCode: extras.code } : {}),
      ...(extras.message ? { errorMessage: extras.message } : {}),
      ...(extras.recovery ? { recovery: extras.recovery as unknown as Record<string, unknown> } : {})
    };

    let receiptPath: string | undefined;
    if (options.store && options.saveReceipt !== false) {
      receiptPath = options.store.saveReceipt(receipt, Array.from(allObservedSecretValues));
    }

    emitEvent({
      type: "run_finished",
      dryRun,
      status,
      durationMs: receipt.durationMs,
      extracted: receipt.extracted,
      receipt,
      errorCode: extras.code,
      errorMessage: extras.message
    });

    return {
      ok: status === "completed" || status === "dry_run",
      exitCode,
      status,
      runId,
      flowName: flowInput.name,
      flowRevision: currentFlowRevision,
      receiptPath,
      receipt,
      ...extras
    };
  };

  emitEvent({ type: "run_started", dryRun });

  try {
    // 1. Validate flow definition
    const validated = validateFlow(flowInput);
    if (!validated.ok || !validated.flow) {
      const msg = validated.errors.map(e => `${e.path}: ${e.message}`).join("; ");
      return buildResult("failed", 2, [], {
        code: validated.errors[0]?.code || "FLOW_SCHEMA_INVALID",
        message: `Flow 定义校验失败：${msg}`
      });
    }
    let flow = validated.flow;
    currentFlowRevision = flow.revision;

    // 2. Validate runtime parameters
    const paramsResult = validateFlowRuntimeParams(flow, options.params || {});
    if (!paramsResult.ok) {
      const msg = paramsResult.errors.map(e => `${e.path}: ${e.message}`).join("; ");
      return buildResult("failed", 2, [], {
        code: paramsResult.errors[0]?.code || "FLOW_PARAM_INVALID",
        message: `参数校验失败：${msg}`
      });
    }
    const { publicParams, secretParams } = paramsResult.value;
    for (const [k, v] of secretParams.entries()) {
      secretSlots.set(k, v);
      allObservedSecretValues.add(v);
    }

    // 3. Dry-run mode: flatten branches, validate origins & templates, expose gate info
    if (dryRun) {
      const plan: DryRunPlannedStep[] = [];
      const drySteps: FlowStepReceipt[] = [];

      const planStepList = (
        steps: FlowStep[],
        branchDepth: number,
        branchLabel?: "then" | "else"
      ): RunFlowResult | null => {
        for (const step of steps) {
          let originAllowed: boolean | undefined;
          if (step.op.kind === "open") {
            const renderedUrl = renderFlowTemplate(step.op.url, publicParams, secretSlots, {
              allowUnresolvedSecrets: true,
              allowUnresolvedVars: true
            });
            if (flow.allowedOrigins.length > 0 && !/<(?:VAR|SECRET_SLOT):/.test(renderedUrl.rendered.split("/").slice(0, 3).join("/"))) {
              originAllowed = isOriginAllowed(renderedUrl.rendered, flow.allowedOrigins);
              if (!originAllowed) {
                return buildResult("failed", 1, drySteps, {
                  code: "FLOW_ORIGIN_NOT_ALLOWED",
                  message: `步骤 "${step.id}" 的 URL (${renderedUrl.masked}) 不在 allowedOrigins 白名单内。`
                });
              }
            }
          }
          const opSummary = summarizeOpForHuman(step, publicParams, secretSlots, {});
          const gate = isSideEffectGateActive(step);
          const requiresApproval = gate.gated && !approveWrites;
          plan.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            healPolicy: step.healPolicy,
            optional: Boolean(step.optional),
            intent: step.intent,
            opKind: step.op.kind,
            opSummary,
            requiresApproval,
            ...(gate.gated ? { sideEffectGateEnabled: true, gateReason: gate.reason } : {}),
            ...(originAllowed !== undefined ? { originAllowed } : {}),
            ...(branchDepth > 0 ? { branchDepth } : {}),
            ...(branchLabel ? { branchLabel } : {})
          });
          drySteps.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "dry_run",
            durationMs: 0
          });
          if (step.op.kind === "branch") {
            const thenErr = planStepList(step.op.thenSteps, branchDepth + 1, "then");
            if (thenErr) return thenErr;
            if (step.op.elseSteps?.length) {
              const elseErr = planStepList(step.op.elseSteps, branchDepth + 1, "else");
              if (elseErr) return elseErr;
            }
          }
        }
        return null;
      };

      const dryErr = planStepList(flow.steps, 0);
      if (dryErr) return dryErr;
      return buildResult("dry_run", 0, drySteps, { plan });
    }

    const adapter = options.adapter;
    if (!adapter) {
      return buildResult("failed", 1, [], {
        code: "FLOW_ADAPTER_REQUIRED",
        message: "非 dry-run 执行需要提供 ExecutionAdapter。"
      });
    }

    const latestObsByRoute = new Map<FlowRoute, FlowObservation>();
    const stepReceipts: FlowStepReceipt[] = [];
    const extracted: Record<string, unknown> = {};
    const vars: Record<string, unknown> = {};
    const canaryPatches: CanaryPatch[] = [];
    const healHistory: FlowHealHistoryEntry[] = [];
    let healedStepsCount = 0;

    const getObservation = async (
      route: FlowRoute,
      forceRefresh = false,
      locator?: FlowLocator
    ): Promise<FlowObservation> => {
      if (!forceRefresh && latestObsByRoute.has(route)) {
        return latestObsByRoute.get(route)!;
      }
      const obs = await adapter.observe(route, {
        session: options.session,
        profile: options.profile,
        cdpPort: locator?.electron?.cdpPort ?? options.cdpPort,
        device: options.device,
        windowId: locator?.remote?.windowId ?? options.windowId,
        electronTarget: locator?.electron?.appId ?? options.electronTarget,
        gpuiTarget: locator?.gpui?.targetId ?? options.gpuiTarget,
        remoteSession: options.remoteSession,
        remoteBrowserId: locator?.remote?.browserId ?? options.remoteBrowserId
      });
      latestObsByRoute.set(route, obs);
      return obs;
    };

    const recordExtractedVar = (spec: FlowStepExtract, val: unknown): string[] => {
      if (spec.secret) {
        if (val !== undefined && val !== null) {
          const strVal = String(val);
          secretSlots.set(spec.as, strVal);
          allObservedSecretValues.add(strVal);
        }
        return [];
      }
      vars[spec.as] = val;
      extracted[spec.as] = val;
      return [spec.as];
    };

    const executeStepList = async (steps: FlowStep[]): Promise<RunFlowResult | null> => {
      for (const step of steps) {
        const stepStartMs = nowFn();
        emitEvent({
          type: "step_started",
          stepId: step.id,
          route: step.route,
          opKind: step.op.kind,
          intent: step.intent
        });

        // A. Evaluate whenPresent guard condition if configured
        if (step.whenPresent) {
          const guardRoute = step.whenPresent.route || step.route;
          const guardObs = await getObservation(guardRoute, !latestObsByRoute.has(guardRoute), step.whenPresent.locator || step.locator);
          const present = checkWhenPresent(step.whenPresent, guardRoute, guardObs, publicParams, secretSlots, vars);
          if (!present) {
            if (step.optional || step.onError === "skip") {
              const receiptEntry: FlowStepReceipt = {
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "skipped",
                skipReason: "when_present_not_matched",
                durationMs: Math.max(0, nowFn() - stepStartMs)
              };
              stepReceipts.push(receiptEntry);
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs: receiptEntry.durationMs });
              continue;
            }
            const errMsg = `必需步骤 "${step.id}" 的 whenPresent 前置条件未满足。`;
            emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", errorCode: "FLOW_PRECONDITION_NOT_MET", errorMessage: errMsg });
            return buildResult("failed", 1, stepReceipts, {
              code: "FLOW_PRECONDITION_NOT_MET",
              message: errMsg,
              extracted,
              canaryPatches,
              healHistory
            });
          }
        }

        // B. Side-Effect Hard Gate: irreversible_critical OR sideEffectGate.enabled ALWAYS pauses unless --approve-writes
        const gate = isSideEffectGateActive(step);
        if (gate.gated && !approveWrites) {
          const pausedStep = {
            id: step.id,
            route: step.route,
            effect: step.effect,
            intent: step.intent,
            opSummary: summarizeOpForHuman(step, publicParams, secretSlots, vars),
            locatorSummary: summarizeLocator(step.route, step.locator),
            gateReason: gate.reason
          };
          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "paused_for_approval",
            actionOutcome: "not-executed",
            sideEffectGateTriggered: true,
            durationMs
          });
          emitEvent({
            type: "step_paused",
            stepId: step.id,
            route: step.route,
            opKind: step.op.kind,
            status: "paused_for_approval",
            durationMs,
            errorCode: "FLOW_APPROVAL_REQUIRED",
            errorMessage: gate.reason
          });
          return buildResult("paused_for_approval", 75, stepReceipts, {
            code: "FLOW_APPROVAL_REQUIRED",
            message: `${gate.reason || `步骤 "${step.id}" 属于高危写操作（${step.intent}）`}，默认已硬刹停，未执行任何写操作。`,
            pausedStep,
            approvalHint: `核对以上摘要无误后，附加 --approve-writes 重新运行 ppilot flow run ${flow.name}。`,
            extracted,
            canaryPatches,
            healHistory
          });
        }

        // C. Handle branch (if / else) op
        if (step.op.kind === "branch") {
          const cond = step.op.condition;
          let condObs: FlowObservation | undefined;
          if (conditionNeedsObservation(cond)) {
            const condRoute = cond.route || step.route;
            condObs = await getObservation(condRoute, !latestObsByRoute.has(condRoute), cond.locator || (typeof cond.elementExists === "object" ? cond.elementExists : undefined));
          }
          const matched = evaluateCondition(cond, step.route, condObs, publicParams, secretSlots, vars, step.locator);
          const branchTaken: "then" | "else" | "none" = matched
            ? "then"
            : step.op.elseSteps && step.op.elseSteps.length > 0
              ? "else"
              : "none";
          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "completed",
            branchTaken,
            actionOutcome: "completed",
            durationMs
          });
          emitEvent({
            type: "step_completed",
            stepId: step.id,
            route: step.route,
            opKind: step.op.kind,
            status: "completed",
            durationMs
          });
          const nestedSteps = branchTaken === "then" ? step.op.thenSteps : branchTaken === "else" ? step.op.elseSteps! : [];
          if (nestedSteps.length > 0) {
            const nestedHalt = await executeStepList(nestedSteps);
            if (nestedHalt) return nestedHalt;
          }
          continue;
        }

        // D. Handle wait_for polling op
        if (step.op.kind === "wait_for") {
          const timeoutMs = step.op.timeoutMs ?? 10_000;
          const pollIntervalMs = step.op.pollIntervalMs ?? 250;
          const deadline = nowFn() + timeoutMs;
          const cond: FlowCondition = {
            route: step.route,
            textAppears: step.op.textAppears,
            textMatches: step.op.textMatches,
            urlMatches: step.op.urlMatches,
            elementExists: step.op.elementExists,
            locator: step.op.locator || step.locator,
            varName: step.op.varName,
            ...(step.op.value !== undefined ? { operator: "eq", value: step.op.value } : {})
          };
          const needsObs = conditionNeedsObservation(cond);
          let satisfied = false;
          let waitAttempts = 0;
          let lastObs: FlowObservation | undefined;

          while (true) {
            waitAttempts += 1;
            if (needsObs) {
              try {
                lastObs = await getObservation(step.route, true, cond.locator);
              } catch (err) {
                const errCode = (err as { code?: string })?.code || "FLOW_OBSERVE_ERROR";
                if (USER_TAKEOVER_CODE_RE.test(errCode)) {
                  const safeRec: ControlRecovery = { ...controlRecovery(errCode), requiresUser: true, automaticReplay: false };
                  stepReceipts.push({
                    id: step.id,
                    route: step.route,
                    effect: step.effect,
                    opKind: step.op.kind,
                    status: "paused_user_takeover",
                    attempts: waitAttempts,
                    actionOutcome: safeRec.actionOutcome,
                    errorCode: errCode,
                    errorMessage: err instanceof Error ? err.message : String(err),
                    durationMs: Math.max(0, nowFn() - stepStartMs)
                  });
                  return buildResult("paused_user_takeover", 75, stepReceipts, {
                    code: errCode,
                    message: err instanceof Error ? err.message : String(err),
                    recovery: safeRec,
                    extracted,
                    canaryPatches,
                    healHistory
                  });
                }
                throw err;
              }
            }
            if (evaluateCondition(cond, step.route, lastObs, publicParams, secretSlots, vars, step.locator)) {
              satisfied = true;
              break;
            }
            const remaining = deadline - nowFn();
            if (remaining <= 0) break;
            await sleepFn(Math.min(pollIntervalMs, remaining));
          }

          if (!satisfied) {
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            if (step.optional || step.onError === "skip") {
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "skipped",
                attempts: waitAttempts,
                skipReason: step.optional ? "wait_for_timeout_optional" : "on_error_skip",
                errorCode: "FLOW_WAIT_TIMEOUT",
                durationMs
              });
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs });
              continue;
            }
            const errMsg = `步骤 "${step.id}" wait_for 在 ${timeoutMs}ms 内未满足等待条件。`;
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "failed",
              attempts: waitAttempts,
              actionOutcome: "not-executed",
              errorCode: "FLOW_WAIT_TIMEOUT",
              errorMessage: errMsg,
              durationMs
            });
            emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: "FLOW_WAIT_TIMEOUT", errorMessage: errMsg });
            return buildResult("failed", 75, stepReceipts, {
              code: "FLOW_WAIT_TIMEOUT",
              message: errMsg,
              extracted,
              canaryPatches,
              healHistory
            });
          }

          const extractedKeys: string[] = [];
          if (step.extract) {
            const val = extractValueFromResult(step.extract, lastObs, undefined);
            extractedKeys.push(...recordExtractedVar(step.extract, val));
          }
          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "completed",
            attempts: waitAttempts,
            ...(extractedKeys.length ? { extractedKeys } : {}),
            actionOutcome: "completed",
            durationMs
          });
          emitEvent({ type: "step_completed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "completed", durationMs, attempts: waitAttempts });
          continue;
        }

        // E. Handle sms.wait_code (cross-device OTP bound strictly to in-memory secretSlots)
        if (step.op.kind === "sms.wait_code") {
          const smsRes = await adapter.waitSmsCode({
            device: step.op.device || options.device,
            senderPattern: step.op.senderPattern,
            query: step.op.query,
            timeoutSec: step.op.timeoutSec ?? 45,
            codePattern: step.op.codePattern,
            since: nowFn()
          });
          if (!smsRes.ok || !smsRes.code) {
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            if (step.optional || step.onError === "skip") {
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "skipped",
                skipReason: smsRes.timedOut ? "sms_timeout_optional" : "sms_unavailable_optional",
                durationMs
              });
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs });
              continue;
            }
            const code = smsRes.errorCode || (smsRes.timedOut ? "FLOW_SMS_TIMEOUT" : "FLOW_SMS_FAILED");
            const msg = smsRes.message || "获取短信验证码失败。";
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "failed",
              errorCode: code,
              errorMessage: msg,
              actionOutcome: "not-executed",
              durationMs
            });
            emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: code, errorMessage: msg });
            return buildResult("failed", smsRes.timedOut ? 75 : 1, stepReceipts, {
              code,
              message: msg,
              extracted,
              canaryPatches,
              healHistory
            });
          }

          // Bind strictly in memory — NEVER echo or store in receipt
          if (step.op.bindSecretSlot) secretSlots.set(step.op.bindSecretSlot, smsRes.code);
          if (step.op.bindVar) secretSlots.set(step.op.bindVar, smsRes.code);
          allObservedSecretValues.add(smsRes.code);
          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "completed",
            actionOutcome: "completed",
            usedSecretSlot: true,
            durationMs
          });
          emitEvent({ type: "step_completed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "completed", durationMs });
          continue;
        }

        // F. Handle site adapter step
        if (step.op.kind === "site") {
          if (!adapter.runSite) {
            const msg = `步骤 "${step.id}" 需要 site 适配器能力，当前执行器未提供。`;
            if (step.onError === "skip" || step.optional) {
              stepReceipts.push({ id: step.id, route: step.route, effect: step.effect, opKind: step.op.kind, status: "skipped", skipReason: "on_error_skip", errorCode: "FLOW_SITE_ADAPTER_UNAVAILABLE", durationMs: Math.max(0, nowFn() - stepStartMs) });
              continue;
            }
            return buildResult("failed", 1, stepReceipts, {
              code: "FLOW_SITE_ADAPTER_UNAVAILABLE",
              message: msg,
              extracted,
              canaryPatches,
              healHistory
            });
          }
          const siteRes = await adapter.runSite({
            operation: step.op.operation,
            preset: step.op.preset,
            params: step.op.params
          });
          if (!siteRes.ok) {
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            const errCode = siteRes.errorCode || "FLOW_SITE_FAILED";
            const errMsg = siteRes.message || `站点适配器 ${step.op.operation} 执行失败。`;
            if (step.onError === "skip" || step.optional) {
              stepReceipts.push({ id: step.id, route: step.route, effect: step.effect, opKind: step.op.kind, status: "skipped", skipReason: "on_error_skip", errorCode: errCode, errorMessage: errMsg, durationMs });
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs });
              continue;
            }
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "failed",
              errorCode: errCode,
              errorMessage: errMsg,
              durationMs
            });
            emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: errCode, errorMessage: errMsg });
            return buildResult("failed", 1, stepReceipts, {
              code: errCode,
              message: errMsg,
              extracted,
              canaryPatches,
              healHistory
            });
          }
          const extractedKeys: string[] = [];
          const siteVal = siteRes.items ?? siteRes.data;
          if (step.op.as) {
            vars[step.op.as] = siteVal;
            extracted[step.op.as] = siteVal;
            extractedKeys.push(step.op.as);
          }
          if (step.extract) {
            const val = extractValueFromResult(step.extract, undefined, { ok: true, actionOutcome: "completed", extractedValue: siteVal });
            extractedKeys.push(...recordExtractedVar(step.extract, val));
          }
          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "completed",
            ...(extractedKeys.length ? { extractedKeys } : {}),
            actionOutcome: "completed",
            durationMs
          });
          emitEvent({ type: "step_completed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "completed", durationMs });
          continue;
        }

        // G. Execute standard action step with bounded retry & onError support
        const maxAttempts = step.retry?.maxAttempts ?? 1;
        const backoffMs = step.retry?.backoffMs ?? 250;
        const maxBackoffMs = step.retry?.maxBackoffMs ?? 10_000;
        const backoffMultiplier = step.retry?.backoffMultiplier ?? 2;
        const effectiveHealMode: FlowHealMode =
          healMode === "read-only" || step.onError === "heal" ? "read-only" : "off";

        let attempt = 0;
        let stepCompleted = false;
        let stepSkipped = false;

        while (attempt < maxAttempts && !stepCompleted && !stepSkipped) {
          attempt += 1;
          const isLastAttempt = attempt >= maxAttempts;
          const forceFreshObs = attempt > 1;

          // Enforce allowedOrigins before navigation
          let renderedUrl: string | undefined;
          if (step.op.kind === "open") {
            const tmpl = renderFlowTemplate(step.op.url, publicParams, secretSlots, { vars });
            renderedUrl = tmpl.rendered;
            if (flow.allowedOrigins.length > 0 && !isOriginAllowed(renderedUrl, flow.allowedOrigins)) {
              const durationMs = Math.max(0, nowFn() - stepStartMs);
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "failed",
                attempts: attempt,
                errorCode: "FLOW_ORIGIN_NOT_ALLOWED",
                errorMessage: `目标 URL (${tmpl.masked}) 不在 allowedOrigins 白名单内。`,
                actionOutcome: "not-executed",
                durationMs
              });
              emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: "FLOW_ORIGIN_NOT_ALLOWED" });
              return buildResult("failed", 1, stepReceipts, {
                code: "FLOW_ORIGIN_NOT_ALLOWED",
                message: `目标 URL (${tmpl.masked}) 不在 allowedOrigins 白名单内，已拒绝打开。`,
                extracted,
                canaryPatches,
                healHistory
              });
            }
          }

          // Obtain fresh observation & locate target element (MALB + optional 4-tier self-healing)
          let matchedRef: string | undefined;
          let matchedVersion: string | undefined;
          let healed = false;
          let healedTier: FlowHealTier | undefined;
          let healedConfidence: number | undefined;
          let healedProposedLocator: FlowLocator | undefined;
          let healedReason = "";

          const needsLocator = Boolean(step.locator);
          if (needsLocator) {
            const obs = await getObservation(step.route, forceFreshObs || !latestObsByRoute.has(step.route), step.locator);

            // Guard browser current origin against cross-origin drift before acting
            if (step.route === "browser" && flow.allowedOrigins.length > 0 && obs.url && !isOriginAllowed(obs.url, flow.allowedOrigins)) {
              const durationMs = Math.max(0, nowFn() - stepStartMs);
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "failed",
                attempts: attempt,
                errorCode: "FLOW_ORIGIN_NOT_ALLOWED",
                errorMessage: `当前页面 origin (${obs.url}) 已偏离 allowedOrigins 白名单。`,
                actionOutcome: "not-executed",
                durationMs
              });
              return buildResult("failed", 1, stepReceipts, {
                code: "FLOW_ORIGIN_NOT_ALLOWED",
                message: `当前页面 URL (${obs.url}) 不在 allowedOrigins 白名单内，已拦截操作。`,
                extracted,
                canaryPatches,
                healHistory
              });
            }

            const located = locateElementInObservation(step.route, step.locator!, obs);
            if (located.ok) {
              matchedRef = located.ref;
              matchedVersion = located.version;
            } else if (step.optional && located.code === "FLOW_LOCATOR_NOT_FOUND") {
              const durationMs = Math.max(0, nowFn() - stepStartMs);
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "skipped",
                attempts: attempt,
                skipReason: "optional_not_found",
                durationMs
              });
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs });
              stepSkipped = true;
              break;
            } else {
              const healRes = await attemptBoundedStepHeal({
                flow,
                step,
                observation: obs,
                healMode: effectiveHealMode,
                healedStepsSoFar: healedStepsCount,
                stepRetryCount: 0,
                failureCode: located.code,
                resolver: options.healResolver
              });

              if (healRes.healed) {
                matchedRef = healRes.ref;
                matchedVersion = healRes.version;
                healed = true;
                healedTier = healRes.tier;
                healedConfidence = healRes.confidence;
                healedStepsCount += 1;
                healedProposedLocator = healRes.proposedLocator;
                healedReason = healRes.reason;
              } else {
                const effCode =
                  healRes.code === "FLOW_BUSINESS_ERROR_NO_HEAL" ||
                  healRes.code === "FLOW_HEAL_UNSAFE_TARGET" ||
                  healRes.code === "FLOW_HEAL_BUDGET_EXCEEDED"
                    ? healRes.code
                    : located.code;
                const effMessage =
                  healRes.code === "FLOW_HEAL_DISABLED" || healRes.code === "FLOW_HEAL_NOT_ELIGIBLE"
                    ? located.message
                    : `${located.message}；${healRes.message}`;

                const nonRetryableHealBlock =
                  effCode === "FLOW_BUSINESS_ERROR_NO_HEAL" || effCode === "FLOW_HEAL_UNSAFE_TARGET";

                if (!isLastAttempt && !nonRetryableHealBlock) {
                  const delay = Math.min(maxBackoffMs, Math.round(backoffMs * Math.pow(backoffMultiplier, attempt - 1)));
                  if (delay > 0) await sleepFn(delay);
                  continue;
                }

                if (options.store && effectiveHealMode === "read-only" && step.healPolicy === "read-only") {
                  options.store.recordHealFailure(flow.name);
                }

                const durationMs = Math.max(0, nowFn() - stepStartMs);
                if (step.onError === "skip" && !nonRetryableHealBlock) {
                  stepReceipts.push({
                    id: step.id,
                    route: step.route,
                    effect: step.effect,
                    opKind: step.op.kind,
                    status: "skipped",
                    attempts: attempt,
                    skipReason: "on_error_skip",
                    errorCode: effCode,
                    errorMessage: effMessage,
                    actionOutcome: "not-executed",
                    durationMs
                  });
                  emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs, errorCode: effCode, errorMessage: effMessage });
                  stepSkipped = true;
                  break;
                }

                stepReceipts.push({
                  id: step.id,
                  route: step.route,
                  effect: step.effect,
                  opKind: step.op.kind,
                  status: "failed",
                  attempts: attempt,
                  errorCode: effCode,
                  errorMessage: effMessage,
                  actionOutcome: "not-executed",
                  durationMs
                });
                emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: effCode, errorMessage: effMessage });
                return buildResult("failed", 1, stepReceipts, {
                  code: effCode,
                  message: effMessage,
                  extracted,
                  canaryPatches,
                  healHistory
                });
              }
            }
          } else if ((step.route === "browser" || step.route === "electron" || step.route === "gpui") && step.op.kind !== "open") {
            const obs = await getObservation(step.route, forceFreshObs || !latestObsByRoute.has(step.route));
            matchedVersion = obs.version;
          }

          // Build and execute the action request
          let actionValue: string | undefined;
          let maskedValue: string | undefined;
          let containsSecret = false;
          let vaultSecret: { alias: string; totp: boolean } | undefined;
          let vaultTemplate: string | undefined;
          const ephemeralVaultKeys: string[] = [];
          if (step.op.kind === "fill" || step.op.kind === "type" || step.op.kind === "select") {
            const pureVault = (step.op.kind === "fill" || step.op.kind === "type")
              ? parsePureVaultTemplate(step.op.value)
              : null;
            const allRefs = extractTemplateReferences(step.op.value);
            const vaultRefs = allRefs.filter(
              r => (r.scope === "vault_secret" || r.scope === "vault_totp") && r.vaultAlias
            );
            const canDelegateToBrowserService =
              (step.op.kind === "fill" || step.op.kind === "type") &&
              step.route === "browser" &&
              adapter.supportsVaultFillSecret &&
              !options.vaultStore;
            if (pureVault && canDelegateToBrowserService) {
              // Zero-plaintext fast path: let the local Browser Service resolve and type the secret directly.
              vaultSecret = pureVault;
              containsSecret = true;
              maskedValue = pureVault.totp
                ? `<REDACTED_VAULT_TOTP:${pureVault.alias}>`
                : `<REDACTED_VAULT_SECRET:${pureVault.alias}>`;
            } else if (vaultRefs.length > 0 && canDelegateToBrowserService) {
              // P1-3: Mixed vault templates (e.g. `prefix-{{secret:vault/sample}}`) MUST NEVER be expanded
              // into plaintext in the runner and passed via subprocess argv; render only public params/vars
              // and pass the unexpanded vault template to the local Browser Service for in-service resolution.
              const hasNonVaultSecret = allRefs.some(
                r =>
                  r.scope === "secret" ||
                  (r.scope === "inputs" && secretSlots.has(r.rootName)) ||
                  (r.scope === "vars" && secretSlots.has(r.rootName)) ||
                  (r.scope === "param" && secretSlots.has(r.rootName))
              );
              if (hasNonVaultSecret) {
                const durationMs = Math.max(0, nowFn() - stepStartMs);
                const errMsg = `步骤 "${step.id}" 将本地保险箱引用与内存密钥槽混用，无法通过安全零明文通道注入，已拒绝执行。`;
                stepReceipts.push({
                  id: step.id,
                  route: step.route,
                  effect: step.effect,
                  opKind: step.op.kind,
                  status: "failed",
                  errorCode: "FLOW_VAULT_UNSAFE_TRANSPORT",
                  errorMessage: errMsg,
                  actionOutcome: "not-executed",
                  usedSecretSlot: true,
                  durationMs
                });
                emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: "FLOW_VAULT_UNSAFE_TRANSPORT", errorMessage: errMsg });
                return buildResult("failed", 1, stepReceipts, {
                  code: "FLOW_VAULT_UNSAFE_TRANSPORT",
                  message: errMsg,
                  extracted,
                  canaryPatches,
                  healHistory
                });
              }
              // Replace only non-vault placeholders while preserving {{secret:vault/...}} / {{totp:vault/...}}
              const emptySecrets = new Map<string, string>();
              const preservedTemplate = step.op.value.replace(
                /\{\{\s*(?:(secret|totp):vault\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})|(inputs)\.([a-zA-Z_][a-zA-Z0-9_-]{0,63})|(vars)\.([a-zA-Z_][a-zA-Z0-9_-]{0,63}(?:\.[a-zA-Z0-9_-]{1,64})*)|([a-zA-Z_][a-zA-Z0-9_-]{0,63}))\s*\}\}/g,
                (full, vaultKind) => {
                  if (vaultKind) return full;
                  return renderFlowTemplate(full, publicParams, emptySecrets, { vars }).rendered;
                }
              );
              vaultTemplate = preservedTemplate;
              containsSecret = true;
              maskedValue = renderFlowTemplate(preservedTemplate, publicParams, emptySecrets, {
                allowUnresolvedSecrets: true,
                vars
              }).masked;
            } else {
              if (vaultRefs.length > 0) {
                const vStore = options.vaultStore ?? new VaultStore();
                for (const ref of vaultRefs) {
                  const isTotp = ref.scope === "vault_totp";
                  const slotKey = isTotp ? `totp:vault/${ref.vaultAlias!}` : `vault/${ref.vaultAlias!}`;
                  const resolved = await vStore.resolveSecretForExecution(ref.vaultAlias!, { totp: isTotp });
                  try {
                    const textVal = resolved.valueBuffer.toString("utf8");
                    secretSlots.set(slotKey, textVal);
                    allObservedSecretValues.add(textVal);
                    ephemeralVaultKeys.push(slotKey);
                  } finally {
                    wipeBuffer(resolved.valueBuffer);
                  }
                }
              }
              const tmpl = renderFlowTemplate(step.op.value, publicParams, secretSlots, { vars });
              actionValue = tmpl.rendered;
              maskedValue = tmpl.masked;
              containsSecret = tmpl.containsSecret;
            }
          }

          const actionRequest: FlowAdapterActionRequest = {
            stepId: step.id,
            route: step.route,
            opKind: step.op.kind,
            version: matchedVersion,
            ref: matchedRef,
            locator: step.locator,
            url: renderedUrl,
            value: actionValue,
            maskedValue,
            containsSecret,
            ...(vaultSecret ? { vaultSecret } : {}),
            ...(vaultTemplate ? { vaultTemplate } : {}),
            ...(step.op.kind === "click" ? { button: step.op.button, double: step.op.double } : {}),
            ...(step.op.kind === "fill" || step.op.kind === "type" ? { clearFirst: step.op.clearFirst } : {}),
            ...(step.op.kind === "press" ? { key: step.op.key, keys: step.op.keys } : {}),
            ...(step.op.kind === "scroll" ? { direction: step.op.direction, amount: step.op.amount } : {}),
            ...(step.op.kind === "extract" ? { extractMode: step.op.mode || "text", extractAttribute: step.op.attribute } : {}),
            ...(step.op.kind === "wait" ? { timeoutMs: step.op.timeoutMs } : {}),
            session: options.session,
            profile: options.profile,
            device: options.device,
            windowId: options.windowId,
            electronTarget: options.electronTarget,
            gpuiTarget: options.gpuiTarget,
            remoteSession: options.remoteSession,
            remoteBrowserId: options.remoteBrowserId
          };

          let actionResult: FlowAdapterActionResult;
          try {
            actionResult = await adapter.execute(actionRequest);
          } catch (error) {
            const errCode = (error as { code?: string })?.code || "FLOW_EXECUTION_ERROR";
            const errMessage = error instanceof Error ? error.message : String(error);
            const rec = controlRecovery(errCode);
            actionResult = {
              ok: false,
              actionOutcome: UNKNOWN_OUTCOME_CODE_RE.test(errCode) ? "unknown" : rec.actionOutcome,
              code: errCode,
              message: errMessage,
              recovery: rec
            };
          } finally {
            for (const key of ephemeralVaultKeys) {
              secretSlots.delete(key);
            }
          }

          // Enforce ControlRecovery / automaticReplay: false iron law!
          const effectiveCode = actionResult.code || actionResult.recovery?.cause || "FLOW_ACTION_FAILED";
          const rec =
            actionResult.recovery ||
            (!actionResult.ok ? controlRecovery(effectiveCode, { actionOutcome: actionResult.actionOutcome }) : undefined);

          if (rec?.requiresUser || USER_TAKEOVER_CODE_RE.test(effectiveCode)) {
            const safeRec: ControlRecovery = {
              ...(rec || controlRecovery(effectiveCode)),
              requiresUser: true,
              automaticReplay: false
            };
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "paused_user_takeover",
              attempts: attempt,
              matchedRef,
              matchedVersion,
              actionOutcome: safeRec.actionOutcome,
              errorCode: effectiveCode,
              errorMessage: actionResult.message || safeRec.instruction,
              durationMs
            });
            emitEvent({ type: "step_paused", stepId: step.id, route: step.route, opKind: step.op.kind, status: "paused_user_takeover", durationMs, errorCode: effectiveCode, errorMessage: actionResult.message || safeRec.instruction });
            return buildResult("paused_user_takeover", 75, stepReceipts, {
              code: effectiveCode,
              message: actionResult.message || safeRec.instruction,
              recovery: safeRec,
              extracted,
              canaryPatches,
              healHistory
            });
          }

          if (
            actionResult.actionOutcome === "unknown" ||
            rec?.actionOutcome === "unknown" ||
            (!actionResult.ok && UNKNOWN_OUTCOME_CODE_RE.test(effectiveCode))
          ) {
            const safeRec: ControlRecovery = {
              ...(rec || controlRecovery(effectiveCode, { actionOutcome: "unknown" })),
              actionOutcome: "unknown",
              automaticReplay: false
            };
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "reconcile_required",
              attempts: attempt,
              matchedRef,
              matchedVersion,
              actionOutcome: "unknown",
              errorCode: effectiveCode,
              errorMessage: actionResult.message || "动作执行结果未知，已严禁自动重试或自愈，请人工核查结果。",
              durationMs
            });
            emitEvent({ type: "step_paused", stepId: step.id, route: step.route, opKind: step.op.kind, status: "reconcile_required", durationMs, errorCode: effectiveCode });
            return buildResult("reconcile_required", 75, stepReceipts, {
              code: effectiveCode,
              message: actionResult.message || "执行结果处于 unknown 状态，严格遵循 automaticReplay: false 已立即中止并禁止自愈重放。",
              recovery: safeRec,
              extracted,
              canaryPatches,
              healHistory
            });
          }

          if (!actionResult.ok) {
            const canRetry = !isLastAttempt && (actionResult.actionOutcome === "not-executed" || step.effect !== "irreversible_critical");
            if (canRetry) {
              latestObsByRoute.delete(step.route);
              const delay = Math.min(maxBackoffMs, Math.round(backoffMs * Math.pow(backoffMultiplier, attempt - 1)));
              if (delay > 0) await sleepFn(delay);
              continue;
            }
            const durationMs = Math.max(0, nowFn() - stepStartMs);
            const errMsg = actionResult.message || "步骤执行失败。";
            if (step.onError === "skip") {
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "skipped",
                attempts: attempt,
                matchedRef,
                matchedVersion,
                skipReason: "on_error_skip",
                actionOutcome: actionResult.actionOutcome,
                errorCode: effectiveCode,
                errorMessage: errMsg,
                durationMs
              });
              emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs, errorCode: effectiveCode, errorMessage: errMsg });
              stepSkipped = true;
              break;
            }
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "failed",
              attempts: attempt,
              matchedRef,
              matchedVersion,
              actionOutcome: actionResult.actionOutcome,
              errorCode: effectiveCode,
              errorMessage: errMsg,
              durationMs
            });
            emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: effectiveCode, errorMessage: errMsg });
            return buildResult("failed", 1, stepReceipts, {
              code: effectiveCode,
              message: errMsg,
              recovery: rec,
              extracted,
              canaryPatches,
              healHistory
            });
          }

          // Update observation cache with post-action observation
          let postObs = actionResult.observation;
          if (postObs) {
            latestObsByRoute.set(step.route, postObs);
          } else {
            if (step.op.kind !== "extract") {
              latestObsByRoute.delete(step.route);
            }
            if (step.postcondition || step.extract || step.op.kind === "extract") {
              postObs = await getObservation(step.route, true, step.locator);
            }
          }

          // Verify postcondition (anti-silent-drift)
          let postconditionPassed: boolean | undefined;
          if (step.postcondition) {
            const postCheck = verifyPostcondition(
              step.postcondition,
              step,
              postObs,
              actionResult,
              publicParams,
              secretSlots,
              vars,
              matchedRef
            );
            if (!postCheck.ok) {
              const canRetryPost = !isLastAttempt && step.effect !== "irreversible_critical";
              if (canRetryPost) {
                latestObsByRoute.delete(step.route);
                const delay = Math.min(maxBackoffMs, Math.round(backoffMs * Math.pow(backoffMultiplier, attempt - 1)));
                if (delay > 0) await sleepFn(delay);
                continue;
              }
              const durationMs = Math.max(0, nowFn() - stepStartMs);
              if (step.onError === "skip") {
                stepReceipts.push({
                  id: step.id,
                  route: step.route,
                  effect: step.effect,
                  opKind: step.op.kind,
                  status: "skipped",
                  attempts: attempt,
                  matchedRef,
                  matchedVersion,
                  healed: healed || undefined,
                  postconditionPassed: false,
                  skipReason: "on_error_skip",
                  errorCode: "FLOW_POSTCONDITION_FAILED",
                  errorMessage: postCheck.message,
                  durationMs
                });
                emitEvent({ type: "step_skipped", stepId: step.id, route: step.route, opKind: step.op.kind, status: "skipped", durationMs });
                stepSkipped = true;
                break;
              }
              stepReceipts.push({
                id: step.id,
                route: step.route,
                effect: step.effect,
                opKind: step.op.kind,
                status: "failed",
                attempts: attempt,
                matchedRef,
                matchedVersion,
                healed: healed || undefined,
                postconditionPassed: false,
                actionOutcome: "completed",
                errorCode: "FLOW_POSTCONDITION_FAILED",
                errorMessage: postCheck.message,
                durationMs
              });
              emitEvent({ type: "step_failed", stepId: step.id, route: step.route, opKind: step.op.kind, status: "failed", durationMs, errorCode: "FLOW_POSTCONDITION_FAILED", errorMessage: postCheck.message });
              return buildResult("failed", 1, stepReceipts, {
                code: "FLOW_POSTCONDITION_FAILED",
                message: `步骤 "${step.id}" ${postCheck.message}`,
                extracted,
                canaryPatches,
                healHistory
              });
            }
            postconditionPassed = true;
          }

          // Record extracted values (for extract op and/or step-level extract)
          const extractedKeys: string[] = [];
          if (step.op.kind === "extract") {
            const val = extractValueFromResult(step.op, postObs, actionResult, matchedRef);
            extractedKeys.push(...recordExtractedVar(step.op, val));
          }
          if (step.extract) {
            const val = extractValueFromResult(step.extract, postObs, actionResult, matchedRef);
            // P1-2: Any step that injected a secret/vault value MUST NEVER emit its extracted value
            // into public `extracted`, stream events, CLI JSON, or disk receipt.
            const effectiveExtract = containsSecret ? { ...step.extract, secret: true } : step.extract;
            extractedKeys.push(...recordExtractedVar(effectiveExtract, val));
          }

          // If step was healed and succeeded + passed postcondition, persist heal history & Canary Patch or auto write-back
          let patchId: string | undefined;
          let healWrittenBack: boolean | undefined;
          if (healed && healedProposedLocator) {
            const tier: FlowHealTier = healedTier || "resolver";
            const confidence = healedConfidence ?? 0.85;
            const healEntry: FlowHealHistoryEntry = {
              id: `heal_${runId}_${step.id}_${healedStepsCount}`,
              timestamp: new Date(nowFn()).toISOString(),
              runId,
              stepId: step.id,
              route: step.route,
              tier,
              confidence,
              ...(step.locator ? { previousLocator: step.locator } : {}),
              healedLocator: healedProposedLocator,
              reason: healedReason,
              writtenBack: false
            };

            if (options.store) {
              if (autoHealWriteBack && confidence >= AUTO_WRITEBACK_MIN_CONFIDENCE && step.effect !== "irreversible_critical") {
                const updatedFlow = options.store.writeBackHealedLocator(flow.name, step.id, healedProposedLocator, healEntry);
                flow = updatedFlow;
                currentFlowRevision = updatedFlow.revision;
                healEntry.writtenBack = true;
                healWrittenBack = true;
              } else {
                const patch = createCanaryPatchFromHeal(options.store, flow, step, healedProposedLocator, healedReason, {
                  tier,
                  confidence
                });
                canaryPatches.push(patch);
                patchId = patch.patchId;
                healEntry.patchId = patch.patchId;
                healWrittenBack = false;
                options.store.appendHealHistory(flow.name, healEntry);
              }
            }

            healHistory.push(healEntry);
            emitEvent({
              type: "step_healed",
              stepId: step.id,
              route: step.route,
              opKind: step.op.kind,
              healEntry
            });
          }

          const durationMs = Math.max(0, nowFn() - stepStartMs);
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "completed",
            ...(attempt > 1 ? { attempts: attempt } : {}),
            matchedRef,
            matchedVersion,
            healed: healed || undefined,
            ...(healedTier ? { healTier: healedTier } : {}),
            ...(healedConfidence !== undefined ? { healConfidence: healedConfidence } : {}),
            ...(healWrittenBack !== undefined ? { healWrittenBack } : {}),
            patchId,
            ...(extractedKeys.length ? { extractedKeys } : {}),
            postconditionPassed,
            actionOutcome: "completed",
            usedSecretSlot: containsSecret || undefined,
            durationMs
          });
          emitEvent({
            type: "step_completed",
            stepId: step.id,
            route: step.route,
            opKind: step.op.kind,
            status: "completed",
            durationMs,
            attempts: attempt
          });
          stepCompleted = true;
        }
      }
      return null;
    };

    const halted = await executeStepList(flow.steps);
    if (halted) return halted;

    if (options.store) {
      options.store.resetHealFailures(flow.name);
    }

    return buildResult("completed", 0, stepReceipts, {
      extracted,
      canaryPatches,
      healHistory
    });
  } finally {
    // Scrub in-memory secret slots immediately upon completion
    secretSlots.clear();
    if (options.adapter?.cleanup) {
      try {
        await options.adapter.cleanup();
      } catch {
        // Never mask flow outcome with cleanup errors
      }
    }
  }
}
