import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { FlowIRv1, FlowRecordEventPreview, FlowRecordStatus, FlowRoute } from "../../shared/flows";
import {
  compileTraceToFlow,
  normalizeTraceRoute,
  parseRawTracePayload,
  type CompileTraceStats,
  type RawTraceEvent
} from "./compiler";
import { isValidFlowName } from "./schema";
import { assertSafeDir, assertSafeExistingFile, atomicWritePrivateText, FlowStore } from "./store";

export const RECORDING_STATE_FILENAME = "_active_recording.json";
const MAX_RECORDED_EVENTS = 500;
const PREVIEW_LIMIT = 20;

interface ActiveRecordingState {
  version: 1;
  active: true;
  sessionId: string;
  flowName?: string;
  route?: FlowRoute;
  goal?: string;
  startedAt: string;
  updatedAt: string;
  events: RawTraceEvent[];
}

export interface FlowRecorderStartInput {
  name?: string;
  route?: FlowRoute;
  goal?: string;
}

export interface FlowRecorderStopOptions {
  name?: string;
  goal?: string;
  compile?: boolean;
  save?: boolean;
  store?: FlowStore;
  fromTracePath?: string;
  params?: Record<string, string>;
  allowedOrigins?: string[];
  secretMode?: "sanitize" | "reject";
}

export interface FlowRecorderStopResult {
  recording: FlowRecordStatus;
  events: RawTraceEvent[];
  flow?: FlowIRv1;
  stats?: CompileTraceStats;
}

function toEventPreview(ev: RawTraceEvent, fallbackRoute: FlowRoute = "browser"): FlowRecordEventPreview {
  const route = normalizeTraceRoute(ev.route || fallbackRoute);
  const kind = String(ev.actionKind || ev.kind || ev.method || "action");
  const intent =
    ev.intent?.trim() ||
    `${kind} ${
      ev.url ||
      ev.locator?.browser?.name ||
      ev.locator?.electron?.name ||
      ev.locator?.desktop?.title ||
      ev.locator?.desktop?.name ||
      ev.locator?.phone?.text ||
      ev.locator?.gpui?.name ||
      ev.locator?.remote?.name ||
      ev.element?.name ||
      ev.element?.text ||
      ""
    }`.trim();
  return {
    ...(ev.id ? { id: ev.id } : {}),
    route,
    kind,
    intent,
    at: ev.at || new Date().toISOString(),
    ...(ev.url ? { url: ev.url } : {})
  };
}

function stateToStatus(state: ActiveRecordingState | null): FlowRecordStatus {
  if (!state || !state.active) {
    return { active: false, eventCount: 0, eventsPreview: [] };
  }
  const fallbackRoute = state.route || "browser";
  return {
    active: true,
    sessionId: state.sessionId,
    ...(state.flowName ? { flowName: state.flowName } : {}),
    ...(state.route ? { route: state.route } : {}),
    ...(state.goal ? { goal: state.goal } : {}),
    startedAt: state.startedAt,
    eventCount: state.events.length,
    eventsPreview: state.events.slice(-PREVIEW_LIMIT).map(ev => toEventPreview(ev, fallbackRoute))
  };
}

export class FlowRecorder {
  private readonly store: FlowStore;

  constructor(store: FlowStore) {
    this.store = store;
  }

  private stateFilePath(): string {
    const root = assertSafeDir(this.store.rootDir, this.store.platform);
    return path.join(root, RECORDING_STATE_FILENAME);
  }

  private readState(): ActiveRecordingState | null {
    if (!existsSync(this.store.rootDir)) return null;
    const filePath = path.join(this.store.rootDir, RECORDING_STATE_FILENAME);
    if (!existsSync(filePath)) return null;
    assertSafeExistingFile(filePath);
    const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as Partial<ActiveRecordingState>;
    if (!parsed || parsed.active !== true || typeof parsed.sessionId !== "string") {
      return null;
    }
    return {
      version: 1,
      active: true,
      sessionId: parsed.sessionId,
      ...(typeof parsed.flowName === "string" ? { flowName: parsed.flowName } : {}),
      ...(typeof parsed.route === "string" ? { route: normalizeTraceRoute(parsed.route) } : {}),
      ...(typeof parsed.goal === "string" ? { goal: parsed.goal } : {}),
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      events: Array.isArray(parsed.events) ? parsed.events : []
    };
  }

  private writeState(state: ActiveRecordingState): void {
    const filePath = this.stateFilePath();
    atomicWritePrivateText(filePath, `${JSON.stringify(state, null, 2)}\n`, this.store.platform);
  }

  private clearStateFile(): void {
    const filePath = path.join(this.store.rootDir, RECORDING_STATE_FILENAME);
    if (existsSync(filePath)) {
      assertSafeExistingFile(filePath);
      unlinkSync(filePath);
    }
  }

  status(): FlowRecordStatus {
    return stateToStatus(this.readState());
  }

  start(input: FlowRecorderStartInput = {}): FlowRecordStatus {
    const existing = this.readState();
    if (existing?.active) {
      throw Object.assign(
        new Error(`已有进行中的录制会话 (${existing.sessionId})，请先 stop 或 cancel 后再开始新录制。`),
        { code: "FLOW_RECORDING_ALREADY_ACTIVE" }
      );
    }
    if (input.name && !isValidFlowName(input.name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${input.name}`), { code: "FLOW_INVALID_NAME" });
    }
    const now = new Date().toISOString();
    const state: ActiveRecordingState = {
      version: 1,
      active: true,
      sessionId: `rec_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      ...(input.name ? { flowName: input.name } : {}),
      route: input.route ? normalizeTraceRoute(input.route) : "browser",
      ...(input.goal ? { goal: input.goal } : {}),
      startedAt: now,
      updatedAt: now,
      events: []
    };
    this.writeState(state);
    return stateToStatus(state);
  }

  appendEvent(event: RawTraceEvent): FlowRecordStatus {
    const state = this.readState();
    if (!state || !state.active) {
      throw Object.assign(new Error("当前没有进行中的录制会话，请先运行 record start。"), {
        code: "FLOW_RECORDING_NOT_ACTIVE"
      });
    }
    if (state.events.length >= MAX_RECORDED_EVENTS) {
      throw Object.assign(new Error(`单次录制事件已达到上限（${MAX_RECORDED_EVENTS} 条）。`), {
        code: "FLOW_RECORDING_LIMIT_EXCEEDED"
      });
    }
    const now = new Date().toISOString();
    const enriched: RawTraceEvent = {
      ...event,
      route: event.route ? normalizeTraceRoute(event.route) : state.route || "browser",
      ok: event.ok !== undefined ? event.ok : true,
      at: event.at || now
    };
    state.events.push(enriched);
    state.updatedAt = now;
    this.writeState(state);
    return stateToStatus(state);
  }

  stop(options: FlowRecorderStopOptions = {}): FlowRecorderStopResult {
    const state = this.readState();
    if (!state && !options.fromTracePath) {
      throw Object.assign(new Error("当前没有进行中的录制会话。"), {
        code: "FLOW_RECORDING_NOT_ACTIVE"
      });
    }

    let events: RawTraceEvent[] = state ? [...state.events] : [];
    let metaName = state?.flowName;
    let metaGoal = state?.goal;
    let metaAllowedOrigins: string[] | undefined;

    if (options.fromTracePath) {
      const resolved = path.resolve(options.fromTracePath);
      if (!existsSync(resolved)) {
        throw Object.assign(new Error(`未找到 Trace 文件：${resolved}`), { code: "FLOW_TRACE_NOT_FOUND" });
      }
      const parsed = parseRawTracePayload(readFileSync(resolved, "utf8"));
      events = [...events, ...parsed.events];
      if (!metaName && parsed.meta.name) metaName = parsed.meta.name;
      if (!metaGoal && parsed.meta.goal) metaGoal = parsed.meta.goal;
      if (parsed.meta.allowedOrigins) metaAllowedOrigins = parsed.meta.allowedOrigins;
    }

    const shouldCompile = options.compile !== false;
    const flowName = options.name || metaName || `recorded-flow-${Date.now().toString(36)}`;
    const goal = options.goal || metaGoal;

    let compiledFlow: FlowIRv1 | undefined;
    let stats: CompileTraceStats | undefined;

    if (shouldCompile && events.length > 0) {
      const compiled = compileTraceToFlow(events, {
        name: flowName,
        goal,
        params: options.params,
        allowedOrigins: [...(metaAllowedOrigins || []), ...(options.allowedOrigins || [])],
        secretMode: options.secretMode ?? "sanitize"
      });
      compiledFlow = compiled.flow;
      stats = compiled.stats;
      if (options.save !== false) {
        const targetStore = options.store || this.store;
        compiledFlow = targetStore.saveFlow(compiled.flow);
      }
    }

    this.clearStateFile();
    return {
      recording: { active: false, eventCount: 0, eventsPreview: [] },
      events,
      ...(compiledFlow ? { flow: compiledFlow } : {}),
      ...(stats ? { stats } : {})
    };
  }

  cancel(): FlowRecordStatus {
    this.clearStateFile();
    return { active: false, eventCount: 0, eventsPreview: [] };
  }
}
