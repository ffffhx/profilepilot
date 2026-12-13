import { randomUUID } from "node:crypto";
import { controlRecovery, type ControlRecovery } from "../../shared/control-recovery";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { createProfilePilotBrowserExecutor, type BrowserFlowExecutor } from "./browser-adapter";
import { attemptBoundedStepHeal, createCanaryPatchFromHeal, type FlowHealMode, type HealResolver } from "./healer";
import { locateElementInObservation, type FlowObservation, type ObservationElement } from "./locator";
import {
  isOriginAllowed,
  renderFlowTemplate,
  validateFlow,
  validateFlowRuntimeParams,
  type FlowIRv1,
  type FlowLocator,
  type FlowPostcondition,
  type FlowRoute,
  type FlowStep,
  type FlowWhenPresent
} from "./schema";
import { FlowStore, type CanaryPatch, type FlowRunReceipt, type FlowStepReceipt } from "./store";

export interface FlowAdapterActionRequest {
  stepId: string;
  route: FlowRoute;
  opKind: string;
  version?: string;
  ref?: string;
  url?: string;
  value?: string;
  maskedValue?: string;
  containsSecret?: boolean;
  key?: string;
  keys?: string[];
  direction?: string;
  amount?: number;
  button?: "left" | "right" | "middle";
  double?: boolean;
  clearFirst?: boolean;
  extractMode?: "text" | "value" | "attribute" | "url";
  extractAttribute?: string;
  timeoutMs?: number;
  session?: string;
  profile?: string;
  device?: string;
  windowId?: string;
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
  observe(route: FlowRoute, context: { session?: string; profile?: string; device?: string; windowId?: string }): Promise<FlowObservation>;
  execute(request: FlowAdapterActionRequest): Promise<FlowAdapterActionResult>;
  waitSmsCode(request: FlowSmsWaitRequest): Promise<FlowSmsWaitResult>;
  runSite?(request: FlowSiteRequest): Promise<FlowSiteResult>;
  cleanup?(): Promise<void>;
}

export interface RunFlowOptions {
  params?: Record<string, unknown>;
  healMode?: FlowHealMode;
  dryRun?: boolean;
  approveWrites?: boolean;
  session?: string;
  profile?: string;
  device?: string;
  windowId?: string;
  store?: FlowStore;
  adapter?: FlowExecutionAdapter;
  healResolver?: HealResolver;
  saveReceipt?: boolean;
  now?: () => number;
}

export interface DryRunPlannedStep {
  id: string;
  route: FlowRoute;
  effect: FlowStep["effect"];
  healPolicy: FlowStep["healPolicy"];
  optional: boolean;
  intent: string;
  opKind: string;
  opSummary: string;
  requiresApproval: boolean;
  originAllowed?: boolean;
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
  pausedStep?: FlowRunReceipt["pausedStep"];
  approvalHint?: string;
  code?: string;
  message?: string;
  recovery?: ControlRecovery;
}

const USER_TAKEOVER_CODE_RE = /USER_IN_CONTROL|USER_TAKEOVER|CONTROL_PAUSED|USER_STOPPED|GPUI_PAUSED/;
const UNKNOWN_OUTCOME_CODE_RE = /NATIVE_COMMAND_TIMEOUT|ETIMEDOUT|ECONNRESET|DISCONNECTED|DEBUGGER_DETACHED/;

function summarizeOpForHuman(
  step: FlowStep,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>
): string {
  const op = step.op;
  if (op.kind === "open") {
    const rendered = renderFlowTemplate(op.url, publicParams, secretSlots, { allowUnresolvedSecrets: true });
    return `open ${rendered.masked}`;
  }
  if (op.kind === "fill" || op.kind === "type" || op.kind === "select") {
    const rendered = renderFlowTemplate(op.value, publicParams, secretSlots, { allowUnresolvedSecrets: true });
    return `${op.kind} ${rendered.containsSecret ? rendered.masked : JSON.stringify(rendered.masked)}`;
  }
  if (op.kind === "sms.wait_code") {
    return `sms.wait_code -> {{secret:${op.bindSecretSlot}}}${op.senderPattern ? ` (sender~=${op.senderPattern})` : ""}`;
  }
  if (op.kind === "extract") {
    return `extract(${op.mode || "text"}) -> ${op.as}`;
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
    return [b.role, b.name, b.attributes?.["data-testid"]].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "desktop" && locator.desktop) {
    const d = locator.desktop;
    return [d.role, d.title || d.name, d.automationId].filter(Boolean).join(" / ") || undefined;
  }
  if (route === "phone" && locator.phone) {
    const p = locator.phone;
    return [p.resourceId, p.text || p.label || p.description].filter(Boolean).join(" / ") || undefined;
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

function checkWhenPresent(
  whenPresent: FlowWhenPresent,
  route: FlowRoute,
  obs: FlowObservation,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>
): boolean {
  if (whenPresent.urlMatches) {
    const pattern = renderFlowTemplate(whenPresent.urlMatches, publicParams, secretSlots).rendered;
    if (!obs.url || !new RegExp(pattern).test(obs.url)) return false;
  }
  if (whenPresent.textAppears) {
    const needle = renderFlowTemplate(whenPresent.textAppears, publicParams, secretSlots).rendered;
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
  matchedRef?: string
): { ok: true } | { ok: false; message: string } {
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
    const pattern = renderFlowTemplate(post.urlMatches, publicParams, secretSlots).rendered;
    if (!obs.url || !new RegExp(pattern).test(obs.url)) {
      return { ok: false, message: `后置断言失败：当前 URL "${obs.url || ""}" 不匹配 ${pattern}。` };
    }
  }

  const corpus = observationTextCorpus(obs);
  if (post.textAppears) {
    const needle = renderFlowTemplate(post.textAppears, publicParams, secretSlots).rendered;
    if (!corpus.includes(needle)) {
      return { ok: false, message: `后置断言失败：页面未出现预期文本 "${needle}"。` };
    }
  }

  if (post.textDisappears) {
    const needle = renderFlowTemplate(post.textDisappears, publicParams, secretSlots).rendered;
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
    const expected = renderFlowTemplate(post.fieldValueEquals, publicParams, secretSlots);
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

function extractSmsCodeFromMessage(message: string, customPattern?: string): string | undefined {
  if (customPattern) {
    const match = new RegExp(customPattern).exec(message);
    if (match) return match[1] || match[0];
  }
  const labeled = /(?:验证码|校验码|动态码|code|otp|passcode)[^\dA-Za-z]{0,12}(\d{4,8})/i.exec(message);
  if (labeled?.[1]) return labeled[1];
  const digits = /\b(\d{6})\b/.exec(message) || /\b(\d{4,8})\b/.exec(message);
  return digits?.[1];
}

/**
 * Real ProfilePilot execution adapter bridging `ppilot flow` onto ProfilePilot's
 * native browser (Extension / Gateway), desktop, phone, and SMS routes.
 */
export function createProfilePilotFlowAdapter(options: {
  request?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;
  env?: NodeJS.ProcessEnv;
  cdpPort?: number;
  profile?: string;
  session?: string;
  flowName?: string;
  browserExecutor?: BrowserFlowExecutor;
} = {}): FlowExecutionAdapter {
  const requireRequest = () => {
    if (!options.request) {
      throw Object.assign(new Error("未提供 ProfilePilot 管理连接，请先启动 ProfilePilot 应用。"), {
        code: "PROFILEPILOT_APP_NOT_RUNNING"
      });
    }
    return options.request;
  };

  let lazyBrowserExecutor: BrowserFlowExecutor | undefined = options.browserExecutor;
  const getBrowserExecutor = (): BrowserFlowExecutor => {
    if (!lazyBrowserExecutor) {
      lazyBrowserExecutor = createProfilePilotBrowserExecutor({
        env: options.env,
        cdpPort: options.cdpPort,
        profile: options.profile,
        session: options.session,
        flowName: options.flowName
      });
    }
    return lazyBrowserExecutor;
  };

  return {
    async observe(route, ctx): Promise<FlowObservation> {
      if (route === "browser") {
        return getBrowserExecutor().observe(ctx);
      }

      const request = requireRequest();
      if (route === "desktop") {
        if (!ctx.session) {
          throw Object.assign(new Error("desktop 路由需要 --session 任务名。"), { code: "FLOW_SESSION_REQUIRED" });
        }
        const res = await request({ action: "desktop", method: "observe", params: undefined, session: ctx.session } as unknown as ProfilePilotManagementCommand);
        if (!res.ok) {
          throw Object.assign(new Error(res.error.message), { code: res.error.code });
        }
        const data = (res.data || {}) as Record<string, unknown>;
        const obs = (data.observation || data) as Record<string, unknown>;
        const rawElements = Array.isArray(obs.elements) ? (obs.elements as ObservationElement[]) : [];
        return {
          route: "desktop",
          version: String(obs.version || ""),
          at: typeof obs.at === "string" ? obs.at : new Date().toISOString(),
          processName: typeof obs.processName === "string" ? obs.processName : undefined,
          windowTitle: typeof obs.windowTitle === "string" ? obs.windowTitle : typeof obs.title === "string" ? obs.title : undefined,
          elements: rawElements
        };
      }

      // phone route
      if (!ctx.device) {
        throw Object.assign(new Error("phone 路由需要 --device 设备 ID。"), { code: "FLOW_DEVICE_REQUIRED" });
      }
      const res = await request({
        action: "phone",
        method: "action",
        params: { id: ctx.device, action: { kind: "snapshot" } }
      });
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { code: res.error.code });
      }
      const data = (res.data || {}) as Record<string, unknown>;
      const rawElements = Array.isArray(data.elements) ? (data.elements as ObservationElement[]) : [];
      return {
        route: "phone",
        version: String(data.generation ?? data.version ?? ""),
        at: new Date().toISOString(),
        elements: rawElements
      };
    },

    async execute(req): Promise<FlowAdapterActionResult> {
      if (req.route === "browser") {
        return getBrowserExecutor().execute(req);
      }

      const request = requireRequest();
      if (req.route === "desktop") {
        if (!req.session || !req.version) {
          return {
            ok: false,
            actionOutcome: "not-executed",
            code: "FLOW_INVALID_DESKTOP_ACTION",
            message: "desktop 动作缺少 session 或 observation.version。"
          };
        }
        const desktopKind =
          req.opKind === "click" ? "invoke" :
          req.opKind === "fill" ? "set_value" :
          req.opKind === "type" ? "type_text" :
          req.opKind === "press" ? "press_key" :
          req.opKind;
        const params: Record<string, unknown> = {
          version: req.version,
          kind: desktopKind,
          ...(req.ref ? { ref: req.ref } : {}),
          ...(req.value !== undefined ? { value: req.value } : {}),
          ...(req.keys ? { keys: req.keys } : req.key ? { keys: [req.key] } : {})
        };
        const res = await request({
          action: "desktop",
          method: "action",
          session: req.session,
          requestId: randomUUID(),
          params,
          observeAfter: true
        } as unknown as ProfilePilotManagementCommand);
        if (!res.ok) {
          const rec = controlRecovery(res.error.code);
          return {
            ok: false,
            actionOutcome: rec.actionOutcome,
            code: res.error.code,
            message: res.error.message,
            recovery: rec
          };
        }
        const data = (res.data || {}) as Record<string, unknown>;
        const obs = data.observation as Record<string, unknown> | undefined;
        return {
          ok: true,
          actionOutcome: "completed",
          observation: obs
            ? {
                route: "desktop",
                version: String(obs.version || ""),
                elements: Array.isArray(obs.elements) ? (obs.elements as ObservationElement[]) : []
              }
            : undefined
        };
      }

      return {
        ok: false,
        actionOutcome: "not-executed",
        code: "FLOW_PHONE_EXECUTION_UNSUPPORTED",
        message: `phone 路由当前实时适配器仅内置 sms.wait_code 与 snapshot，其余交互请传入自定义 adapter。`
      };
    },

    async waitSmsCode(req): Promise<FlowSmsWaitResult> {
      const request = requireRequest();
      let device = req.device;
      if (device === "default") {
        const defRes = await request({ action: "phone", method: "default" });
        if (!defRes.ok) {
          return { ok: false, errorCode: defRes.error.code, message: defRes.error.message };
        }
        const target = defRes.data as { available?: boolean; deviceId?: string } | undefined;
        if (!target?.available || !target.deviceId) {
          return { ok: false, errorCode: "PHONE_CONNECTION_REQUIRED", message: "默认手机设备未连接，无法读取短信验证码。" };
        }
        device = target.deviceId;
      }

      const timeoutMs = Math.max(100, Math.min(300_000, Math.round(req.timeoutSec * 1000)));
      const response = await request({
        action: "phone",
        method: "sms-wait",
        params: {
          ...(device ? { device } : {}),
          ...(req.senderPattern ? { sender: req.senderPattern } : {}),
          ...(req.query ? { query: req.query } : {}),
          codeOnly: true,
          since: req.since,
          timeoutMs
        }
      });
      if (!response.ok) {
        return { ok: false, errorCode: response.error.code, message: response.error.message };
      }
      const data = (response.data || {}) as {
        matched?: boolean;
        timedOut?: boolean;
        message?: { messageId?: string; sender?: string; message?: string; code?: string };
        code?: string;
      };
      if (data.timedOut || !data.matched) {
        return { ok: false, timedOut: true, errorCode: "FLOW_SMS_TIMEOUT", message: "等待短信验证码超时。" };
      }
      const rawCode =
        data.code ||
        data.message?.code ||
        (data.message?.message ? extractSmsCodeFromMessage(data.message.message, req.codePattern) : undefined);
      if (!rawCode) {
        return { ok: false, errorCode: "FLOW_SMS_CODE_NOT_FOUND", message: "收到短信但未能提取有效验证码。" };
      }
      return {
        ok: true,
        code: rawCode,
        sender: data.message?.sender,
        messageId: data.message?.messageId
      };
    },

    async runSite(req): Promise<FlowSiteResult> {
      const browser = getBrowserExecutor();
      if (!browser.runSite) {
        return { ok: false, errorCode: "FLOW_SITE_ADAPTER_UNAVAILABLE", message: "当前浏览器执行器未提供 site 适配器能力。" };
      }
      return browser.runSite(req);
    },

    async cleanup(): Promise<void> {
      if (lazyBrowserExecutor?.cleanup) {
        await lazyBrowserExecutor.cleanup();
      }
    }
  };
}

export async function runFlow(flowInput: FlowIRv1, options: RunFlowOptions = {}): Promise<RunFlowResult> {
  const nowFn = options.now ?? Date.now;
  const startedAtMs = nowFn();
  const startedAt = new Date(startedAtMs).toISOString();
  const runId = `run_${startedAtMs}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const healMode: FlowHealMode = options.healMode ?? "off";
  const dryRun = Boolean(options.dryRun);
  const approveWrites = Boolean(options.approveWrites);

  // Ephemeral in-memory secret slots: ALWAYS cleared in finally, NEVER persisted to disk
  const secretSlots = new Map<string, string>();
  const allObservedSecretValues = new Set<string>();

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
      pausedStep?: FlowRunReceipt["pausedStep"];
      approvalHint?: string;
    } = {}
  ): RunFlowResult => {
    const finishedAtMs = nowFn();
    const receipt: FlowRunReceipt = {
      version: 1,
      runId,
      flowName: flowInput.name,
      flowRevision: flowInput.revision,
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
      ...(extras.pausedStep ? { pausedStep: extras.pausedStep } : {}),
      ...(extras.code ? { errorCode: extras.code } : {}),
      ...(extras.message ? { errorMessage: extras.message } : {}),
      ...(extras.recovery ? { recovery: extras.recovery as unknown as Record<string, unknown> } : {})
    };

    let receiptPath: string | undefined;
    if (options.store && options.saveReceipt !== false) {
      receiptPath = options.store.saveReceipt(receipt, Array.from(allObservedSecretValues));
    }

    return {
      ok: status === "completed" || status === "dry_run",
      exitCode,
      status,
      runId,
      flowName: flowInput.name,
      flowRevision: flowInput.revision,
      receiptPath,
      receipt,
      ...extras
    };
  };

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
    const flow = validated.flow;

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

    // 3. Dry-run mode: validate origins, templates, risk levels without executing any real action
    if (dryRun) {
      const plan: DryRunPlannedStep[] = [];
      const drySteps: FlowStepReceipt[] = [];
      for (const step of flow.steps) {
        let originAllowed: boolean | undefined;
        if (step.op.kind === "open") {
          const renderedUrl = renderFlowTemplate(step.op.url, publicParams, secretSlots, { allowUnresolvedSecrets: true });
          if (flow.allowedOrigins.length > 0) {
            originAllowed = isOriginAllowed(renderedUrl.rendered, flow.allowedOrigins);
            if (!originAllowed) {
              return buildResult("failed", 1, drySteps, {
                code: "FLOW_ORIGIN_NOT_ALLOWED",
                message: `步骤 "${step.id}" 的 URL (${renderedUrl.masked}) 不在 allowedOrigins 白名单内。`
              });
            }
          }
        }
        const opSummary = summarizeOpForHuman(step, publicParams, secretSlots);
        const requiresApproval = step.effect === "irreversible_critical" && !approveWrites;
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
          ...(originAllowed !== undefined ? { originAllowed } : {})
        });
        drySteps.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "dry_run",
          durationMs: 0
        });
      }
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
    const canaryPatches: CanaryPatch[] = [];
    let healedStepsCount = 0;

    const getObservation = async (route: FlowRoute, forceRefresh = false): Promise<FlowObservation> => {
      if (!forceRefresh && latestObsByRoute.has(route)) {
        return latestObsByRoute.get(route)!;
      }
      const obs = await adapter.observe(route, {
        session: options.session,
        profile: options.profile,
        device: options.device,
        windowId: options.windowId
      });
      latestObsByRoute.set(route, obs);
      return obs;
    };

    for (const step of flow.steps) {
      const stepStartMs = nowFn();

      // A. Evaluate whenPresent guard condition if configured
      if (step.whenPresent) {
        const guardRoute = step.whenPresent.route || step.route;
        const guardObs = await getObservation(guardRoute, !latestObsByRoute.has(guardRoute));
        const present = checkWhenPresent(step.whenPresent, guardRoute, guardObs, publicParams, secretSlots);
        if (!present) {
          if (step.optional) {
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "skipped",
              skipReason: "when_present_not_matched",
              durationMs: Math.max(0, nowFn() - stepStartMs)
            });
            continue;
          }
          return buildResult("failed", 1, stepReceipts, {
            code: "FLOW_PRECONDITION_NOT_MET",
            message: `必需步骤 "${step.id}" 的 whenPresent 前置条件未满足。`,
            extracted,
            canaryPatches
          });
        }
      }

      // B. Side-Effect Hard Gate: irreversible_critical ALWAYS pauses unless --approve-writes
      if (step.effect === "irreversible_critical" && !approveWrites) {
        const pausedStep = {
          id: step.id,
          route: step.route,
          effect: step.effect,
          intent: step.intent,
          opSummary: summarizeOpForHuman(step, publicParams, secretSlots),
          locatorSummary: summarizeLocator(step.route, step.locator)
        };
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "paused_for_approval",
          actionOutcome: "not-executed",
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        return buildResult("paused_for_approval", 75, stepReceipts, {
          code: "FLOW_APPROVAL_REQUIRED",
          message: `步骤 "${step.id}" 属于不可逆高危写操作（${step.intent}），默认已硬刹停，未执行任何写操作。`,
          pausedStep,
          approvalHint: `核对以上摘要无误后，附加 --approve-writes 重新运行 ppilot flow run ${flow.name}。`,
          extracted,
          canaryPatches
        });
      }

      // C. Handle sms.wait_code (cross-device OTP bound strictly to in-memory secretSlots)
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
          if (step.optional) {
            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "skipped",
              skipReason: smsRes.timedOut ? "sms_timeout_optional" : "sms_unavailable_optional",
              durationMs: Math.max(0, nowFn() - stepStartMs)
            });
            continue;
          }
          const code = smsRes.errorCode || (smsRes.timedOut ? "FLOW_SMS_TIMEOUT" : "FLOW_SMS_FAILED");
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "failed",
            errorCode: code,
            errorMessage: smsRes.message || "获取短信验证码失败。",
            actionOutcome: "not-executed",
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          return buildResult("failed", smsRes.timedOut ? 75 : 1, stepReceipts, {
            code,
            message: smsRes.message || "获取短信验证码失败。",
            extracted,
            canaryPatches
          });
        }

        // Bind strictly in memory — NEVER echo or store in receipt
        secretSlots.set(step.op.bindSecretSlot, smsRes.code);
        allObservedSecretValues.add(smsRes.code);
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "completed",
          actionOutcome: "completed",
          usedSecretSlot: true,
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        continue;
      }

      // D. Handle site adapter step
      if (step.op.kind === "site") {
        if (!adapter.runSite) {
          return buildResult("failed", 1, stepReceipts, {
            code: "FLOW_SITE_ADAPTER_UNAVAILABLE",
            message: `步骤 "${step.id}" 需要 site 适配器能力，当前执行器未提供。`,
            extracted,
            canaryPatches
          });
        }
        const siteRes = await adapter.runSite({
          operation: step.op.operation,
          preset: step.op.preset,
          params: step.op.params
        });
        if (!siteRes.ok) {
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "failed",
            errorCode: siteRes.errorCode || "FLOW_SITE_FAILED",
            errorMessage: siteRes.message,
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          return buildResult("failed", 1, stepReceipts, {
            code: siteRes.errorCode || "FLOW_SITE_FAILED",
            message: siteRes.message || `站点适配器 ${step.op.operation} 执行失败。`,
            extracted,
            canaryPatches
          });
        }
        if (step.op.as) {
          extracted[step.op.as] = siteRes.items ?? siteRes.data;
        }
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "completed",
          actionOutcome: "completed",
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        continue;
      }

      // E. Enforce allowedOrigins before browser navigation or interaction
      let renderedUrl: string | undefined;
      if (step.op.kind === "open") {
        const tmpl = renderFlowTemplate(step.op.url, publicParams, secretSlots);
        renderedUrl = tmpl.rendered;
        if (flow.allowedOrigins.length > 0 && !isOriginAllowed(renderedUrl, flow.allowedOrigins)) {
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "failed",
            errorCode: "FLOW_ORIGIN_NOT_ALLOWED",
            errorMessage: `目标 URL (${tmpl.masked}) 不在 allowedOrigins 白名单内。`,
            actionOutcome: "not-executed",
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          return buildResult("failed", 1, stepReceipts, {
            code: "FLOW_ORIGIN_NOT_ALLOWED",
            message: `目标 URL (${tmpl.masked}) 不在 allowedOrigins 白名单内，已拒绝打开。`,
            extracted,
            canaryPatches
          });
        }
      }

      // F. Obtain fresh observation & locate target element (MALB + optional bounded self-healing)
      let matchedRef: string | undefined;
      let matchedVersion: string | undefined;
      let healed = false;
      let healedProposedLocator: FlowLocator | undefined;
      let healedReason = "";

      const needsLocator = Boolean(step.locator);
      if (needsLocator) {
        const obs = await getObservation(step.route, !latestObsByRoute.has(step.route));

        // Guard browser current origin against cross-origin drift before acting
        if (step.route === "browser" && flow.allowedOrigins.length > 0 && obs.url && !isOriginAllowed(obs.url, flow.allowedOrigins)) {
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "failed",
            errorCode: "FLOW_ORIGIN_NOT_ALLOWED",
            errorMessage: `当前页面 origin (${obs.url}) 已偏离 allowedOrigins 白名单。`,
            actionOutcome: "not-executed",
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          return buildResult("failed", 1, stepReceipts, {
            code: "FLOW_ORIGIN_NOT_ALLOWED",
            message: `当前页面 URL (${obs.url}) 不在 allowedOrigins 白名单内，已拦截操作。`,
            extracted,
            canaryPatches
          });
        }

        const located = locateElementInObservation(step.route, step.locator!, obs);
        if (located.ok) {
          matchedRef = located.ref;
          matchedVersion = located.version;
        } else if (step.optional && located.code === "FLOW_LOCATOR_NOT_FOUND") {
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "skipped",
            skipReason: "optional_not_found",
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          continue;
        } else {
          // Attempt bounded local read-only self-healing if eligible
          const healRes = await attemptBoundedStepHeal({
            flow,
            step,
            observation: obs,
            healMode,
            healedStepsSoFar: healedStepsCount,
            stepRetryCount: 0,
            failureCode: located.code,
            resolver: options.healResolver
          });

          if (healRes.healed) {
            matchedRef = healRes.ref;
            matchedVersion = healRes.version;
            healed = true;
            healedStepsCount += 1;
            healedProposedLocator = healRes.proposedLocator;
            healedReason = healRes.reason;
          } else {
            // If heal was attempted and failed because of business error or no candidate, surface the most informative code
            const effectiveCode =
              healRes.code === "FLOW_BUSINESS_ERROR_NO_HEAL" ||
              healRes.code === "FLOW_HEAL_UNSAFE_TARGET" ||
              healRes.code === "FLOW_HEAL_BUDGET_EXCEEDED"
                ? healRes.code
                : located.code;
            const effectiveMessage =
              healRes.code === "FLOW_HEAL_DISABLED" || healRes.code === "FLOW_HEAL_NOT_ELIGIBLE"
                ? located.message
                : `${located.message}；${healRes.message}`;

            if (options.store && healMode === "read-only" && step.healPolicy === "read-only") {
              options.store.recordHealFailure(flow.name);
            }

            stepReceipts.push({
              id: step.id,
              route: step.route,
              effect: step.effect,
              opKind: step.op.kind,
              status: "failed",
              errorCode: effectiveCode,
              errorMessage: effectiveMessage,
              actionOutcome: "not-executed",
              durationMs: Math.max(0, nowFn() - stepStartMs)
            });
            return buildResult("failed", 1, stepReceipts, {
              code: effectiveCode,
              message: effectiveMessage,
              extracted,
              canaryPatches
            });
          }
        }
      } else if (step.route === "browser" && step.op.kind !== "open") {
        const obs = await getObservation(step.route, !latestObsByRoute.has(step.route));
        matchedVersion = obs.version;
      }

      // G. Build and execute the action request
      let actionValue: string | undefined;
      let maskedValue: string | undefined;
      let containsSecret = false;
      if (step.op.kind === "fill" || step.op.kind === "type" || step.op.kind === "select") {
        const tmpl = renderFlowTemplate(step.op.value, publicParams, secretSlots);
        actionValue = tmpl.rendered;
        maskedValue = tmpl.masked;
        containsSecret = tmpl.containsSecret;
      }

      const actionRequest: FlowAdapterActionRequest = {
        stepId: step.id,
        route: step.route,
        opKind: step.op.kind,
        version: matchedVersion,
        ref: matchedRef,
        url: renderedUrl,
        value: actionValue,
        maskedValue,
        containsSecret,
        ...(step.op.kind === "click" ? { button: step.op.button, double: step.op.double } : {}),
        ...(step.op.kind === "fill" || step.op.kind === "type" ? { clearFirst: step.op.clearFirst } : {}),
        ...(step.op.kind === "press" ? { key: step.op.key, keys: step.op.keys } : {}),
        ...(step.op.kind === "scroll" ? { direction: step.op.direction, amount: step.op.amount } : {}),
        ...(step.op.kind === "extract" ? { extractMode: step.op.mode || "text", extractAttribute: step.op.attribute } : {}),
        ...(step.op.kind === "wait" ? { timeoutMs: step.op.timeoutMs } : {}),
        session: options.session,
        profile: options.profile,
        device: options.device,
        windowId: options.windowId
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
      }

      // H. Enforce ControlRecovery / automaticReplay: false iron law!
      const effectiveCode = actionResult.code || actionResult.recovery?.cause || "FLOW_ACTION_FAILED";
      const rec = actionResult.recovery || (!actionResult.ok ? controlRecovery(effectiveCode, { actionOutcome: actionResult.actionOutcome }) : undefined);

      if (rec?.requiresUser || USER_TAKEOVER_CODE_RE.test(effectiveCode)) {
        const safeRec: ControlRecovery = {
          ...(rec || controlRecovery(effectiveCode)),
          requiresUser: true,
          automaticReplay: false
        };
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "paused_user_takeover",
          matchedRef,
          matchedVersion,
          actionOutcome: safeRec.actionOutcome,
          errorCode: effectiveCode,
          errorMessage: actionResult.message || safeRec.instruction,
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        return buildResult("paused_user_takeover", 75, stepReceipts, {
          code: effectiveCode,
          message: actionResult.message || safeRec.instruction,
          recovery: safeRec,
          extracted,
          canaryPatches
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
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "reconcile_required",
          matchedRef,
          matchedVersion,
          actionOutcome: "unknown",
          errorCode: effectiveCode,
          errorMessage: actionResult.message || "动作执行结果未知，已严禁自动重试或自愈，请人工核查结果。",
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        return buildResult("reconcile_required", 75, stepReceipts, {
          code: effectiveCode,
          message: actionResult.message || "执行结果处于 unknown 状态，严格遵循 automaticReplay: false 已立即中止并禁止自愈重放。",
          recovery: safeRec,
          extracted,
          canaryPatches
        });
      }

      if (!actionResult.ok) {
        stepReceipts.push({
          id: step.id,
          route: step.route,
          effect: step.effect,
          opKind: step.op.kind,
          status: "failed",
          matchedRef,
          matchedVersion,
          actionOutcome: actionResult.actionOutcome,
          errorCode: effectiveCode,
          errorMessage: actionResult.message || "步骤执行失败。",
          durationMs: Math.max(0, nowFn() - stepStartMs)
        });
        return buildResult("failed", 1, stepReceipts, {
          code: effectiveCode,
          message: actionResult.message || "步骤执行失败。",
          recovery: rec,
          extracted,
          canaryPatches
        });
      }

      // I. Update observation cache with post-action observation
      let postObs = actionResult.observation;
      if (postObs) {
        latestObsByRoute.set(step.route, postObs);
      } else {
        // Consume/invalidate stale observation version after any mutating/navigating action
        if (step.op.kind !== "extract") {
          latestObsByRoute.delete(step.route);
        }
        if (step.postcondition) {
          postObs = await getObservation(step.route, true);
        }
      }

      // J. Record extracted value (for extract steps)
      if (step.op.kind === "extract") {
        let extractedVal = actionResult.extractedValue;
        if (extractedVal === undefined && postObs) {
          if (step.op.mode === "url") {
            extractedVal = postObs.url;
          } else if (matchedRef) {
            const el = postObs.elements.find(e => e.ref === matchedRef);
            if (el) {
              extractedVal =
                step.op.mode === "value" ? el.value :
                step.op.mode === "attribute" && step.op.attribute ? el.attributes?.[step.op.attribute] :
                el.text || el.name || el.value;
            }
          }
        }
        extracted[step.op.as] = extractedVal;
      }

      // K. Verify postcondition (anti-silent-drift)
      let postconditionPassed: boolean | undefined;
      if (step.postcondition) {
        const postCheck = verifyPostcondition(
          step.postcondition,
          step,
          postObs,
          actionResult,
          publicParams,
          secretSlots,
          matchedRef
        );
        if (!postCheck.ok) {
          stepReceipts.push({
            id: step.id,
            route: step.route,
            effect: step.effect,
            opKind: step.op.kind,
            status: "failed",
            matchedRef,
            matchedVersion,
            healed,
            postconditionPassed: false,
            actionOutcome: "completed",
            errorCode: "FLOW_POSTCONDITION_FAILED",
            errorMessage: postCheck.message,
            durationMs: Math.max(0, nowFn() - stepStartMs)
          });
          return buildResult("failed", 1, stepReceipts, {
            code: "FLOW_POSTCONDITION_FAILED",
            message: `步骤 "${step.id}" ${postCheck.message}`,
            extracted,
            canaryPatches
          });
        }
        postconditionPassed = true;
      }

      // L. If step was healed and succeeded + passed postcondition, create a Canary Patch (never overwrite stable flow!)
      let patchId: string | undefined;
      if (healed && healedProposedLocator && options.store) {
        const patch = createCanaryPatchFromHeal(options.store, flow, step, healedProposedLocator, healedReason);
        canaryPatches.push(patch);
        patchId = patch.patchId;
      }

      stepReceipts.push({
        id: step.id,
        route: step.route,
        effect: step.effect,
        opKind: step.op.kind,
        status: "completed",
        matchedRef,
        matchedVersion,
        healed: healed || undefined,
        patchId,
        postconditionPassed,
        actionOutcome: "completed",
        usedSecretSlot: containsSecret || undefined,
        durationMs: Math.max(0, nowFn() - stepStartMs)
      });
    }

    if (options.store) {
      options.store.resetHealFailures(flow.name);
    }

    return buildResult("completed", 0, stepReceipts, {
      extracted,
      canaryPatches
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
