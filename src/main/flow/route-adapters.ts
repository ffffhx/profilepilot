import { randomUUID } from "node:crypto";
import { controlRecovery, type ControlRecovery } from "../../shared/control-recovery";
import type { PhoneDevice, PhoneKeyName, PhoneSelector } from "../../shared/phones";
import { listElectronTargets } from "../electron-cli";
import { PHONE_KEYS } from "../phones/actions";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { RemoteControlConnection, RemoteSessionStore, type RemoteSession } from "../remote-control-client";
import {
  createProfilePilotBrowserExecutor,
  mapFlowOpToCommonBrowserAction,
  normalizeBrowserObservation,
  type BrowserFlowExecutor
} from "./browser-adapter";
import type { FlowObservation, ObservationElement } from "./locator";
import type {
  FlowAdapterActionRequest,
  FlowAdapterActionResult,
  FlowObserveContext,
  FlowSmsWaitRequest,
  FlowSmsWaitResult
} from "./runner";
import type { PhoneLocator } from "./schema";

export type ManagementRequestFn = (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;

export interface RouteAdaptersOptions {
  request?: ManagementRequestFn;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cdpPort?: number;
  profile?: string;
  session?: string;
  device?: string;
  windowId?: string;
  electronTarget?: string;
  gpuiTarget?: string;
  remoteSession?: string;
  remoteBrowserId?: string;
  flowName?: string;
  browserExecutor?: BrowserFlowExecutor;
  electronExecutor?: BrowserFlowExecutor;
  listElectronTargetsFn?: typeof listElectronTargets;
  remoteSessionStore?: RemoteSessionStore;
  remoteConnectionFactory?: () => RemoteControlConnection;
}

const PHONE_KEY_SET = new Set<string>(PHONE_KEYS);

function failureFromManagementError(error: { code: string; message: string }): FlowAdapterActionResult {
  const rec = controlRecovery(error.code);
  return {
    ok: false,
    actionOutcome: rec.actionOutcome,
    code: error.code,
    message: error.message,
    recovery: rec
  };
}

function failureFromThrown(error: unknown, fallbackCode: string): FlowAdapterActionResult {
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

function mapOpKindToDesktopKind(req: FlowAdapterActionRequest): string {
  switch (req.opKind) {
    case "click":
      return req.double ? "double_click" : "invoke";
    case "invoke":
      return "invoke";
    case "fill":
      return "set_value";
    case "type":
      return "type_text";
    case "press":
      return "press_key";
    case "hover":
      return "move";
    case "focus":
      return "focus";
    case "select":
      return "select";
    case "check":
    case "uncheck":
      return "toggle";
    case "scroll":
      return "scroll";
    default:
      return req.opKind;
  }
}

export function normalizeDesktopObservation(raw: unknown, route: "desktop" | "remote" = "desktop"): FlowObservation {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const obs = (obj.observation && typeof obj.observation === "object" ? obj.observation : obj) as Record<string, unknown>;
  const rawElements = Array.isArray(obs.elements) ? (obs.elements as ObservationElement[]) : [];
  return {
    route,
    version: String(obs.version || ""),
    at: typeof obs.at === "string" ? obs.at : new Date().toISOString(),
    processName: typeof obs.processName === "string" ? obs.processName : undefined,
    windowTitle: typeof obs.windowTitle === "string" ? obs.windowTitle : typeof obs.title === "string" ? obs.title : undefined,
    text: typeof obs.text === "string" ? obs.text : undefined,
    elements: rawElements
  };
}

export function normalizeGpuiObservation(raw: unknown): FlowObservation {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const nestedObs = obj.observation && typeof obj.observation === "object" ? (obj.observation as Record<string, unknown>) : undefined;
  const version =
    typeof obj.observation === "string"
      ? obj.observation
      : typeof nestedObs?.version === "string"
        ? nestedObs.version
        : typeof obj.version === "string"
          ? obj.version
          : "";
  const targetId =
    typeof obj.target === "string"
      ? obj.target
      : typeof nestedObs?.target === "string"
        ? nestedObs.target
        : undefined;
  const tree = (nestedObs?.tree ?? obj.tree ?? {}) as Record<string, unknown>;
  const nodes = (tree.nodes && typeof tree.nodes === "object" && !Array.isArray(tree.nodes)
    ? tree.nodes
    : {}) as Record<string, Record<string, unknown>>;

  const elements: ObservationElement[] = [];
  for (const [nodeId, node] of Object.entries(nodes)) {
    if (!node || typeof node !== "object") continue;
    const stateObj = (node.state && typeof node.state === "object" ? node.state : {}) as Record<string, unknown>;
    const role = typeof node.role === "string" ? node.role : typeof node.kind === "string" ? node.kind : undefined;
    const name = typeof node.name === "string" ? node.name : undefined;
    const label = typeof node.label === "string" ? node.label : typeof node.aria_label === "string" ? node.aria_label : undefined;
    const text = typeof node.text === "string" ? node.text : typeof node.title === "string" ? node.title : undefined;
    const value =
      node.value !== undefined && node.value !== null ? String(node.value) : undefined;
    const disabled = node.disabled === true || node.enabled === false || stateObj.disabled === true || stateObj.enabled === false;
    const visible = node.visible === false || stateObj.visible === false ? false : true;
    const nearText = typeof node.nearText === "string" ? node.nearText : undefined;
    const pathHints = Array.isArray(node.pathHints) ? node.pathHints.filter((v): v is string => typeof v === "string") : undefined;

    elements.push({
      ref: nodeId,
      elementId: nodeId,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      ...(label ? { label } : {}),
      ...(text ? { text } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(nearText ? { nearText } : {}),
      ...(pathHints?.length ? { pathHints } : {}),
      visible,
      ...(disabled ? { disabled: true } : {})
    });
  }

  return {
    route: "gpui",
    version,
    at: new Date().toISOString(),
    ...(targetId ? { targetId } : {}),
    elements
  };
}

export function normalizePhoneObservation(raw: unknown): FlowObservation {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const nested =
    obj.observation && typeof obj.observation === "object"
      ? (obj.observation as Record<string, unknown>)
      : obj.result && typeof obj.result === "object"
        ? (obj.result as Record<string, unknown>)
        : obj;
  const state = (obj.state && typeof obj.state === "object" ? obj.state : undefined) as { generation?: number } | undefined;

  const rawNodes = Array.isArray(nested.elements)
    ? nested.elements
    : Array.isArray(nested.nodes)
      ? nested.nodes
      : Array.isArray(obj.elements)
        ? obj.elements
        : [];

  const elements: ObservationElement[] = (rawNodes as Array<Record<string, unknown>>)
    .filter(n => n && typeof n === "object")
    .map((n, idx) => {
      const ref = typeof n.ref === "string" && n.ref.trim() ? n.ref : `e${idx + 1}`;
      const stateFlags: Record<string, boolean> = {};
      for (const k of ["enabled", "checked", "editable", "clickable", "scrollable"]) {
        if (typeof n[k] === "boolean") stateFlags[k] = n[k] as boolean;
      }
      if (n.state && typeof n.state === "object") {
        for (const [k, v] of Object.entries(n.state as Record<string, unknown>)) {
          if (typeof v === "boolean") stateFlags[k] = v;
        }
      }
      return {
        ref,
        ...(typeof n.resourceId === "string" ? { resourceId: n.resourceId } : {}),
        ...(typeof n.text === "string" ? { text: n.text } : {}),
        ...(typeof n.description === "string" ? { description: n.description } : {}),
        ...(typeof n.label === "string" ? { label: n.label } : {}),
        ...(typeof n.name === "string" ? { name: n.name } : {}),
        ...(typeof n.value === "string" ? { value: n.value } : {}),
        ...(typeof n.className === "string" ? { className: n.className } : {}),
        ...(typeof n.packageName === "string" ? { packageName: n.packageName } : {}),
        ...(typeof n.nearText === "string" ? { nearText: n.nearText } : {}),
        ...(Object.keys(stateFlags).length ? { state: stateFlags } : {}),
        visible: n.visible === false ? false : true,
        ...(n.enabled === false || n.disabled === true ? { disabled: true } : {})
      };
    });

  const versionVal =
    nested.version ?? obj.version ?? nested.generation ?? obj.generation ?? state?.generation ?? "";
  return {
    route: "phone",
    version: String(versionVal),
    at: new Date().toISOString(),
    text: typeof nested.text === "string" ? nested.text : undefined,
    elements
  };
}

function buildPhoneSelector(req: FlowAdapterActionRequest): PhoneSelector {
  const selector: PhoneSelector = {};
  if (req.ref && /^@?e[1-9]\d{0,6}$/.test(req.ref)) {
    selector.ref = req.ref;
    return selector;
  }
  const loc: PhoneLocator | undefined = req.locator?.phone;
  if (loc) {
    if (loc.resourceId) selector.resourceId = loc.resourceId;
    if (loc.text !== undefined) selector.text = loc.text;
    if (loc.description) selector.description = loc.description;
    if (loc.className) selector.className = loc.className;
    if (loc.packageName) selector.packageName = loc.packageName;
    if (loc.state) {
      if (typeof loc.state.enabled === "boolean") selector.enabled = loc.state.enabled;
      if (typeof loc.state.checked === "boolean") selector.checked = loc.state.checked;
      if (typeof loc.state.editable === "boolean") selector.editable = loc.state.editable;
      if (typeof loc.state.clickable === "boolean") selector.clickable = loc.state.clickable;
      if (typeof loc.state.scrollable === "boolean") selector.scrollable = loc.state.scrollable;
    }
  }
  if (Object.keys(selector).length === 0 && req.ref) {
    selector.text = req.ref;
  }
  return selector;
}

function mapPhoneKey(rawKey?: string): PhoneKeyName {
  const norm = String(rawKey || "enter").trim().toLowerCase();
  if (norm === "esc") return "escape";
  if (norm === "return") return "enter";
  if (norm === "del") return "delete";
  if (PHONE_KEY_SET.has(norm)) return norm as PhoneKeyName;
  return "enter";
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

function unwrapRemotePayload(value: unknown): Record<string, unknown> {
  let cur = value as Record<string, unknown> | undefined;
  for (let i = 0; i < 8 && cur && typeof cur === "object"; i++) {
    if (
      cur.actionOutcome ||
      cur.observationStatus ||
      cur.observation ||
      cur.version ||
      cur.snapshot ||
      cur.elements ||
      cur.nodes
    ) {
      return cur;
    }
    const next = (cur.data ?? cur.result) as Record<string, unknown> | undefined;
    if (!next || typeof next !== "object") break;
    cur = next;
  }
  return (cur && typeof cur === "object" ? cur : {}) as Record<string, unknown>;
}

/**
 * Unified 6-route adapter coordinator wiring browser, electron, desktop, phone, gpui, and remote
 * to real ProfilePilot executors.
 */
export function createRouteAdapters(options: RouteAdaptersOptions = {}) {
  const env = options.env || process.env;
  const listElectron = options.listElectronTargetsFn || listElectronTargets;

  const requireRequest = (): ManagementRequestFn => {
    if (!options.request) {
      throw Object.assign(new Error("未提供 ProfilePilot 管理连接，请先启动 ProfilePilot 应用。"), {
        code: "PROFILEPILOT_APP_NOT_RUNNING"
      });
    }
    return options.request;
  };

  // 1. Browser executor (Extension or Gateway --cdp)
  let lazyBrowserExecutor: BrowserFlowExecutor | undefined = options.browserExecutor;
  const getBrowserExecutor = (): BrowserFlowExecutor => {
    if (!lazyBrowserExecutor) {
      lazyBrowserExecutor = createProfilePilotBrowserExecutor({
        env,
        cdpPort: options.cdpPort,
        profile: options.profile,
        session: options.session,
        flowName: options.flowName
      });
    }
    return lazyBrowserExecutor;
  };

  // 2. Electron executor (Gateway --cdp resolved via listElectronTargets or explicit cdpPort)
  let lazyElectronExecutor: BrowserFlowExecutor | undefined = options.electronExecutor;
  let resolvedElectronAppId: string | undefined = options.electronTarget;
  const getElectronExecutor = (locatorAppId?: string, locatorCdpPort?: number): BrowserFlowExecutor => {
    if (lazyElectronExecutor) return lazyElectronExecutor;
    let port = locatorCdpPort ?? options.cdpPort;
    const selector = locatorAppId || options.electronTarget;
    if (port === undefined) {
      const targets = listElectron(options.homeDir, env);
      if (selector) {
        const lowerSel = selector.toLowerCase();
        const match = targets.find(
          t =>
            t.id.toLowerCase() === lowerSel ||
            t.name.toLowerCase() === lowerSel ||
            t.id.toLowerCase() === `local-app:${lowerSel}`
        );
        if (!match) {
          throw Object.assign(new Error(`未找到已接入 Gateway 的 Electron 应用 "${selector}"，请先运行 ppilot electron list。`), {
            code: "FLOW_ELECTRON_TARGET_NOT_FOUND"
          });
        }
        port = match.port;
        resolvedElectronAppId = match.id;
      } else if (targets.length === 1) {
        port = targets[0].port;
        resolvedElectronAppId = targets[0].id;
      } else if (targets.length === 0) {
        throw Object.assign(new Error("当前没有已接入 Gateway 的 Electron 应用，请先运行 ppilot electron connect 或指定 --cdp PORT。"), {
          code: "FLOW_ELECTRON_TARGET_REQUIRED"
        });
      } else {
        throw Object.assign(
          new Error(`发现多个 Electron 应用（${targets.map(t => `${t.name}:${t.port}`).join(", ")}），请通过 --cdp 或 locator.electron.appId 指定目标。`),
          { code: "FLOW_ELECTRON_TARGET_AMBIGUOUS" }
        );
      }
    }
    lazyElectronExecutor = createProfilePilotBrowserExecutor({
      env,
      cdpPort: port,
      session: options.session,
      flowName: options.flowName
    });
    return lazyElectronExecutor;
  };

  // 3. Phone session cache
  const phoneSessions = new Map<string, { sessionId: string; generation: number }>();

  const resolvePhoneDeviceId = async (rawDevice?: string): Promise<string> => {
    const dev = rawDevice || options.device;
    if (!dev) {
      throw Object.assign(new Error("phone 路由需要 --device 设备 ID（或 --device default）。"), {
        code: "FLOW_DEVICE_REQUIRED"
      });
    }
    if (dev !== "default") return dev;
    const request = requireRequest();
    const defRes = await request({ action: "phone", method: "default" });
    if (!defRes.ok) {
      throw Object.assign(new Error(defRes.error.message), { code: defRes.error.code });
    }
    const target = defRes.data as { available?: boolean; deviceId?: string } | undefined;
    if (!target?.available || !target.deviceId) {
      throw Object.assign(new Error("默认手机设备未连接或不可用。"), { code: "PHONE_CONNECTION_REQUIRED" });
    }
    return target.deviceId;
  };

  const resolvePhoneSession = async (deviceId: string): Promise<{ sessionId: string; generation: number } | null> => {
    const cached = phoneSessions.get(deviceId);
    if (cached) return cached;
    const request = requireRequest();
    const listRes = await request({ action: "phone", method: "list" });
    if (!listRes.ok) return null;
    const snap = listRes.data as { devices?: PhoneDevice[] } | undefined;
    const dev = snap?.devices?.find(d => d.id === deviceId);
    if (dev?.state?.sessionId) {
      const info = { sessionId: dev.state.sessionId, generation: dev.state.generation ?? 0 };
      phoneSessions.set(deviceId, info);
      return info;
    }
    return null;
  };

  // 4. Remote connection (lazy initialized and torn down on cleanup)
  let remoteConn: RemoteControlConnection | undefined;
  let remoteSavedSession: RemoteSession | undefined;
  const ensureRemoteConnection = async (sessionId?: string): Promise<{ conn: RemoteControlConnection; sessionId: string }> => {
    const sid = sessionId || options.remoteSession;
    if (!sid) {
      throw Object.assign(new Error("remote 路由需要 --remote-session 会话 ID（来自 ppilot remote connect）。"), {
        code: "FLOW_REMOTE_SESSION_REQUIRED"
      });
    }
    if (remoteConn && remoteSavedSession?.session === sid) {
      return { conn: remoteConn, sessionId: sid };
    }
    const store = options.remoteSessionStore || new RemoteSessionStore(options.homeDir, env);
    remoteSavedSession = await store.read(sid);
    remoteConn = options.remoteConnectionFactory ? options.remoteConnectionFactory() : new RemoteControlConnection(env);
    await remoteConn.start(remoteSavedSession);
    return { conn: remoteConn, sessionId: sid };
  };

  return {
    getBrowserExecutor,

    async observeElectron(ctx: FlowObserveContext): Promise<FlowObservation> {
      const exec = getElectronExecutor(ctx.electronTarget, ctx.cdpPort);
      const obs = await exec.observe({ session: ctx.session, profile: ctx.profile });
      return {
        ...obs,
        route: "electron",
        ...(resolvedElectronAppId ? { appId: resolvedElectronAppId } : {})
      };
    },

    async executeElectron(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      const exec = getElectronExecutor(req.locator?.electron?.appId, req.locator?.electron?.cdpPort);
      const res = await exec.execute(req);
      if (res.observation) {
        res.observation = {
          ...res.observation,
          route: "electron",
          ...(resolvedElectronAppId ? { appId: resolvedElectronAppId } : {})
        };
      }
      return res;
    },

    async observeDesktop(ctx: FlowObserveContext): Promise<FlowObservation> {
      const request = requireRequest();
      const session = ctx.session || options.session;
      if (!session) {
        throw Object.assign(new Error("desktop 路由需要 --session 任务名。"), { code: "FLOW_SESSION_REQUIRED" });
      }
      const res = await request({
        action: "desktop",
        method: "observe",
        session
      } as unknown as ProfilePilotManagementCommand);
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { code: res.error.code });
      }
      return normalizeDesktopObservation(res.data, "desktop");
    },

    async executeDesktop(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      const request = requireRequest();
      const session = req.session || options.session;
      if (!session || !req.version) {
        return {
          ok: false,
          actionOutcome: "not-executed",
          code: "FLOW_INVALID_DESKTOP_ACTION",
          message: "desktop 动作缺少 session 或 observation.version。"
        };
      }
      const desktopKind = mapOpKindToDesktopKind(req);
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
        session,
        requestId: randomUUID(),
        params,
        observeAfter: true
      } as unknown as ProfilePilotManagementCommand);
      if (!res.ok) {
        return failureFromManagementError(res.error);
      }
      const data = (res.data || {}) as Record<string, unknown>;
      return {
        ok: true,
        actionOutcome: "completed",
        observation: data.observation ? normalizeDesktopObservation(data.observation, "desktop") : undefined
      };
    },

    async observePhone(ctx: FlowObserveContext): Promise<FlowObservation> {
      const request = requireRequest();
      const deviceId = await resolvePhoneDeviceId(ctx.device);
      const sessionInfo = await resolvePhoneSession(deviceId);
      const actionParams = sessionInfo
        ? {
            id: deviceId,
            sessionId: sessionInfo.sessionId,
            generation: sessionInfo.generation,
            requestId: randomUUID(),
            action: { kind: "snapshot" }
          }
        : { id: deviceId, action: { kind: "snapshot" } };
      const res = await request({
        action: "phone",
        method: "action",
        params: actionParams
      });
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { code: res.error.code });
      }
      const data = (res.data || {}) as { state?: { sessionId?: string; generation?: number } };
      if (data.state?.sessionId) {
        phoneSessions.set(deviceId, { sessionId: data.state.sessionId, generation: data.state.generation ?? 0 });
      }
      return normalizePhoneObservation(res.data);
    },

    async executePhone(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      try {
        const request = requireRequest();
        const deviceId = await resolvePhoneDeviceId(req.device);
        const sessionInfo = await resolvePhoneSession(deviceId);
        if (!sessionInfo) {
          return {
            ok: false,
            actionOutcome: "not-executed",
            code: "PHONE_SESSION_REQUIRED",
            message: `手机设备 "${deviceId}" 尚无活动控制会话，请先运行 ppilot phone start --device ${deviceId}。`
          };
        }

        if (req.opKind === "extract" || req.opKind === "wait") {
          const obs = await this.observePhone({ device: deviceId });
          return { ok: true, actionOutcome: "completed", observation: obs };
        }

        let phoneAction: Record<string, unknown>;
        switch (req.opKind) {
          case "click":
          case "invoke":
            phoneAction = { kind: "click", selector: buildPhoneSelector(req) };
            break;
          case "fill":
            phoneAction = { kind: "fill", selector: buildPhoneSelector(req), text: req.value ?? "" };
            break;
          case "type":
            phoneAction = { kind: "text", text: req.value ?? "" };
            break;
          case "scroll":
            phoneAction = {
              kind: "scroll",
              selector: buildPhoneSelector(req),
              direction: req.direction === "up" || req.direction === "backward" ? "backward" : "forward"
            };
            break;
          case "press":
            phoneAction = { kind: "key", key: mapPhoneKey(req.key || req.keys?.[0]) };
            break;
          default:
            return {
              ok: false,
              actionOutcome: "not-executed",
              code: "FLOW_UNSUPPORTED_PHONE_OP",
              message: `phone 路由不支持动作类型 "${req.opKind}"。`
            };
        }

        const res = await request({
          action: "phone",
          method: "action",
          params: {
            id: deviceId,
            sessionId: sessionInfo.sessionId,
            generation: sessionInfo.generation,
            requestId: randomUUID(),
            action: phoneAction,
            observeAfter: true
          }
        });
        if (!res.ok) {
          return failureFromManagementError(res.error);
        }
        const data = (res.data || {}) as { state?: { sessionId?: string; generation?: number }; observation?: unknown };
        if (data.state?.sessionId) {
          phoneSessions.set(deviceId, { sessionId: data.state.sessionId, generation: data.state.generation ?? sessionInfo.generation });
        }
        return {
          ok: true,
          actionOutcome: "completed",
          observation: data.observation ? normalizePhoneObservation(res.data) : undefined
        };
      } catch (error) {
        return failureFromThrown(error, "PHONE_ACTION_FAILED");
      }
    },

    async waitSmsCode(req: FlowSmsWaitRequest): Promise<FlowSmsWaitResult> {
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

      const timeoutMs = Math.max(100, Math.min(115_000, Math.round(req.timeoutSec * 1000)));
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

    async observeGpui(ctx: FlowObserveContext): Promise<FlowObservation> {
      const request = requireRequest();
      const session = ctx.session || options.session;
      if (!session) {
        throw Object.assign(new Error("gpui 路由需要 --session 任务名。"), { code: "FLOW_SESSION_REQUIRED" });
      }
      const res = await request({
        action: "gpui",
        method: "snapshot",
        session
      });
      if (!res.ok) {
        throw Object.assign(new Error(res.error.message), { code: res.error.code });
      }
      return normalizeGpuiObservation(res.data);
    },

    async executeGpui(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      try {
        const request = requireRequest();
        const session = req.session || options.session;
        if (!session) {
          return {
            ok: false,
            actionOutcome: "not-executed",
            code: "FLOW_SESSION_REQUIRED",
            message: "gpui 路由需要 --session 任务名。"
          };
        }
        if (req.opKind === "extract" || req.opKind === "wait") {
          const obs = await this.observeGpui({ session });
          return { ok: true, actionOutcome: "completed", observation: obs };
        }
        if (!req.version) {
          return {
            ok: false,
            actionOutcome: "not-executed",
            code: "GPUI_STALE_OBSERVATION",
            message: "gpui 输入动作必须提供最新 observation 版本。"
          };
        }

        let tool: string;
        let params: Record<string, unknown>;
        switch (req.opKind) {
          case "click":
          case "invoke":
            tool = req.double ? "double_click_element" : "click_element";
            params = { id: req.ref };
            break;
          case "fill":
            tool = "set_value";
            params = { id: req.ref, value: req.value ?? "" };
            break;
          case "type":
            tool = "type_text";
            params = { ...(req.ref ? { id: req.ref } : {}), text: req.value ?? "" };
            break;
          case "hover":
            tool = "hover_element";
            params = { id: req.ref };
            break;
          case "focus":
            tool = "focus_element";
            params = { id: req.ref };
            break;
          case "press":
            tool = "keyboard";
            params = { keystroke: (req.keys?.join("-") || req.key || "enter").toLowerCase() };
            break;
          case "scroll":
            tool = "scroll";
            params = {
              id: req.ref,
              direction: req.direction || "down",
              ...(req.amount !== undefined ? { amount: req.amount } : {})
            };
            break;
          default:
            return {
              ok: false,
              actionOutcome: "not-executed",
              code: "FLOW_UNSUPPORTED_GPUI_OP",
              message: `gpui 路由不支持动作类型 "${req.opKind}"。`
            };
        }

        const res = await request({
          action: "gpui",
          method: "call",
          session,
          tool,
          observation: req.version,
          params,
          observeAfter: true
        });
        if (!res.ok) {
          return failureFromManagementError(res.error);
        }
        const data = (res.data || {}) as Record<string, unknown>;
        return {
          ok: true,
          actionOutcome: "completed",
          observation: data.observation ? normalizeGpuiObservation(data) : undefined
        };
      } catch (error) {
        return failureFromThrown(error, "GPUI_ACTION_FAILED");
      }
    },

    async observeRemote(ctx: FlowObserveContext): Promise<FlowObservation> {
      const { conn, sessionId } = await ensureRemoteConnection(ctx.remoteSession);
      const browserId = ctx.remoteBrowserId || options.remoteBrowserId;
      const windowId = ctx.windowId || options.windowId;
      const requestId = randomUUID().replaceAll("-", "");

      if (browserId) {
        const res = await conn.call({
          method: "execute",
          params: {
            session: sessionId,
            operation: "browser.observe",
            params: { browserId },
            requestId
          }
        });
        return normalizeBrowserObservation(unwrapRemotePayload(res), "remote");
      }
      if (windowId) {
        const res = await conn.call({
          method: "execute",
          params: {
            session: sessionId,
            operation: "window.observe",
            params: { windowId },
            requestId
          }
        });
        return normalizeDesktopObservation(unwrapRemotePayload(res), "remote");
      }
      throw Object.assign(new Error("remote 路由需要 --remote-browser <ID> 或 --window <ID>。"), {
        code: "FLOW_REMOTE_TARGET_REQUIRED"
      });
    },

    async executeRemote(req: FlowAdapterActionRequest): Promise<FlowAdapterActionResult> {
      try {
        const { conn, sessionId } = await ensureRemoteConnection(req.remoteSession);
        const browserId = req.locator?.remote?.browserId || req.remoteBrowserId || options.remoteBrowserId;
        const windowId = req.locator?.remote?.windowId || req.windowId || options.windowId;
        const targetKind = req.locator?.remote?.targetKind || (browserId ? "browser" : windowId ? "window" : undefined);
        const requestId = randomUUID().replaceAll("-", "");

        if (req.opKind === "extract" || req.opKind === "wait") {
          const obs = await this.observeRemote({
            remoteSession: sessionId,
            remoteBrowserId: browserId,
            windowId
          });
          return { ok: true, actionOutcome: "completed", observation: obs };
        }

        if (targetKind === "browser" || req.opKind === "open") {
          if (!browserId) {
            return {
              ok: false,
              actionOutcome: "not-executed",
              code: "FLOW_REMOTE_TARGET_REQUIRED",
              message: "remote 浏览器操作需要 --remote-browser <ID> 或 locator.remote.browserId。"
            };
          }
          if (req.opKind === "open") {
            if (!req.url) {
              return { ok: false, actionOutcome: "not-executed", code: "FLOW_OPEN_URL_REQUIRED", message: "open 步骤缺少目标 URL。" };
            }
            const res = await conn.call({
              method: "execute",
              params: {
                session: sessionId,
                operation: "browser.navigate",
                params: { browserId, url: req.url },
                requestId
              }
            });
            const payload = unwrapRemotePayload(res);
            const obs = payload.observation ? normalizeBrowserObservation(payload.observation, "remote") : undefined;
            return { ok: true, actionOutcome: "completed", observation: obs };
          }
          const actionParams = mapFlowOpToCommonBrowserAction(req);
          const res = await conn.call({
            method: "execute",
            params: {
              session: sessionId,
              operation: "browser.action",
              params: { browserId, action: actionParams },
              requestId
            }
          });
          const payload = unwrapRemotePayload(res);
          const obs = payload.observation ? normalizeBrowserObservation(payload.observation, "remote") : undefined;
          return {
            ok: true,
            actionOutcome: (payload.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed",
            observation: obs,
            downloadRegistered: Boolean(payload.isDownload || payload.downloadRegistered)
          };
        }

        if (!windowId) {
          return {
            ok: false,
            actionOutcome: "not-executed",
            code: "FLOW_REMOTE_TARGET_REQUIRED",
            message: "remote 窗口操作需要 --window <ID> 或 locator.remote.windowId。"
          };
        }
        const desktopKind = mapOpKindToDesktopKind(req);
        const res = await conn.call({
          method: "execute",
          params: {
            session: sessionId,
            operation: "window.action",
            params: {
              windowId,
              version: req.version,
              kind: desktopKind,
              ...(req.ref ? { ref: req.ref } : {}),
              ...(req.value !== undefined ? { value: req.value } : {}),
              ...(req.keys ? { keys: req.keys } : req.key ? { keys: [req.key] } : {})
            },
            requestId
          }
        });
        const payload = unwrapRemotePayload(res);
        const obs = payload.observation ? normalizeDesktopObservation(payload.observation, "remote") : undefined;
        return {
          ok: true,
          actionOutcome: (payload.actionOutcome as FlowAdapterActionResult["actionOutcome"]) || "completed",
          observation: obs
        };
      } catch (error) {
        return failureFromThrown(error, "REMOTE_ACTION_FAILED");
      }
    },

    async cleanup(): Promise<void> {
      if (lazyBrowserExecutor?.cleanup) {
        await lazyBrowserExecutor.cleanup();
      }
      if (lazyElectronExecutor?.cleanup) {
        await lazyElectronExecutor.cleanup();
      }
      if (remoteConn) {
        try {
          remoteConn.close();
        } catch {
          // ignore
        }
        remoteConn = undefined;
      }
    }
  };
}
