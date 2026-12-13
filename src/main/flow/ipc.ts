import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, dialog, ipcMain } from "electron";
import {
  FLOWS_CHANGED,
  FLOWS_CHANNEL,
  FLOWS_RECORD_EVENT,
  FLOWS_RUN_EVENT,
  FLOW_IR_VERSION,
  FLOW_ROUTES,
  FLOW_SCHEMA_VERSION_V1,
  type CanaryPatch,
  type FlowDetailPayload,
  type FlowHealHistoryEntry,
  type FlowIRv1,
  type FlowListSnapshot,
  type FlowLocator,
  type FlowRecordEventPreview,
  type FlowRecordStatus,
  type FlowRoute,
  type FlowRunReceipt,
  type FlowRunRequest,
  type FlowRunResultPayload,
  type FlowRunStreamEvent,
  type FlowStep,
  type FlowSummary,
  type FlowValidationResult,
  type FlowVersionSnapshotInfo
} from "../../shared/flows";
import type {
  ProfilePilotManagementCommand,
  ProfilePilotManagementResponse
} from "../profilepilot-management-protocol";
import { isWorkspaceShell } from "../workspace-shell";
import * as flowEngine from "./index";

const FLOW_IMPORT_MAX_BYTES = 512 * 1024;
const SAFE_FLOW_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export interface RegisterFlowsOptions {
  flowsDir?: string;
  request?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;
}

export interface FlowsIpcService {
  store: flowEngine.FlowStore;
  close(): void;
}

type ExtendedFlowStore = flowEngine.FlowStore & {
  importFlow?: (
    input: string | Record<string, unknown>,
    options?: { nameOverride?: string; overwrite?: boolean }
  ) => FlowIRv1;
  listRuns?: (name?: string, limit?: number) => FlowRunReceipt[];
  listReceipts?: (name?: string, limit?: number) => FlowRunReceipt[];
  exportFlow?: (name: string, version?: number) => { flow: FlowIRv1; json: string };
  exportFlowJson?: (name: string, version?: number) => string;
  getHealHistory?: (name: string) => FlowHealHistoryEntry[];
};

interface FlowRecorderLike {
  start?(input?: { name?: string; route?: FlowRoute; goal?: string }): FlowRecordStatus;
  startRecord?(input?: { name?: string; route?: FlowRoute; goal?: string }): FlowRecordStatus;
  append?(input: {
    route?: FlowRoute;
    kind: string;
    intent?: string;
    url?: string;
    value?: string;
    locator?: FlowLocator;
  }): FlowRecordStatus;
  appendEvent?(input: {
    route?: FlowRoute;
    kind: string;
    intent?: string;
    url?: string;
    value?: string;
    locator?: FlowLocator;
  }): FlowRecordStatus;
  recordEvent?(input: {
    route?: FlowRoute;
    kind: string;
    intent?: string;
    url?: string;
    value?: string;
    locator?: FlowLocator;
  }): FlowRecordStatus;
  stop?(input?: { name?: string; goal?: string; compile?: boolean; save?: boolean }): {
    recording?: FlowRecordStatus;
    status?: FlowRecordStatus;
    flow?: FlowIRv1;
    stats?: Record<string, unknown>;
  };
  stopRecord?(input?: { name?: string; goal?: string; compile?: boolean; save?: boolean }): {
    recording?: FlowRecordStatus;
    status?: FlowRecordStatus;
    flow?: FlowIRv1;
    stats?: Record<string, unknown>;
  };
  status?(): FlowRecordStatus;
  getStatus?(): FlowRecordStatus;
}

interface FlowEngineCompat {
  FlowStore: typeof flowEngine.FlowStore;
  FlowRecorder?: new (store: flowEngine.FlowStore) => FlowRecorderLike;
  runFlow: (flow: unknown, options?: Record<string, unknown>) => Promise<unknown>;
  createProfilePilotFlowAdapter: (options?: Record<string, unknown>) => unknown;
  validateFlow: (candidate: unknown) => FlowValidationResult;
  collectFlowRoutes?: (stepsOrFlow: FlowStep[] | FlowIRv1) => FlowRoute[];
}

const engine = flowEngine as unknown as FlowEngineCompat;

function extractOriginFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Ignore non-URL or templated strings
  }
  return null;
}

function collectRoutesRecursive(steps: FlowStep[] | undefined, found = new Set<FlowRoute>()): FlowRoute[] {
  if (!Array.isArray(steps)) return [];
  for (const step of steps) {
    if (step && typeof step.route === "string" && (FLOW_ROUTES as readonly string[]).includes(step.route)) {
      found.add(step.route as FlowRoute);
    }
    if (step?.op && step.op.kind === "branch") {
      if (step.op.condition?.route && (FLOW_ROUTES as readonly string[]).includes(step.op.condition.route)) {
        found.add(step.op.condition.route);
      }
      collectRoutesRecursive(step.op.thenSteps, found);
      collectRoutesRecursive(step.op.elseSteps, found);
    }
  }
  return FLOW_ROUTES.filter(route => found.has(route));
}

function getFlowRoutes(flow: FlowIRv1): FlowRoute[] {
  if (typeof engine.collectFlowRoutes === "function") {
    try {
      const routes = engine.collectFlowRoutes(flow);
      if (Array.isArray(routes) && routes.length > 0) {
        return routes.filter((r): r is FlowRoute => (FLOW_ROUTES as readonly string[]).includes(r));
      }
    } catch {
      try {
        const routes = engine.collectFlowRoutes(flow.steps);
        if (Array.isArray(routes) && routes.length > 0) {
          return routes.filter((r): r is FlowRoute => (FLOW_ROUTES as readonly string[]).includes(r));
        }
      } catch {
        // Fall back to local recursive traversal
      }
    }
  }
  return collectRoutesRecursive(flow.steps);
}

function countStepsRecursive(steps: FlowStep[] | undefined): number {
  if (!Array.isArray(steps)) return 0;
  let total = 0;
  for (const step of steps) {
    total += 1;
    if (step?.op?.kind === "branch") {
      total += countStepsRecursive(step.op.thenSteps);
      total += countStepsRecursive(step.op.elseSteps);
    }
  }
  return total;
}

function atomicWriteUtf8(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best-effort permissions on non-POSIX filesystems
      }
    }
    try {
      renameSync(tmpPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "EEXIST")) {
        if (existsSync(filePath)) unlinkSync(filePath);
        renameSync(tmpPath, filePath);
      } else {
        throw error;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function listReceiptsFallback(store: ExtendedFlowStore, flowName?: string, limit = 25): FlowRunReceipt[] {
  if (typeof store.listRuns === "function") {
    try {
      return store.listRuns(flowName, limit);
    } catch {
      // Fall back to scanning runs directory
    }
  }
  if (typeof store.listReceipts === "function") {
    try {
      return store.listReceipts(flowName, limit);
    } catch {
      // Fall back to scanning runs directory
    }
  }
  const runsDir = path.join(store.rootDir, "runs");
  if (!existsSync(runsDir)) return [];
  const receipts: FlowRunReceipt[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(runsDir).filter(file => file.endsWith(".receipt.json"));
  } catch {
    return [];
  }
  for (const file of entries) {
    const fullPath = path.join(runsDir, file);
    try {
      const info = lstatSync(fullPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > FLOW_IMPORT_MAX_BYTES) continue;
      const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as FlowRunReceipt;
      if (!parsed || typeof parsed.flowName !== "string") continue;
      if (flowName && parsed.flowName !== flowName) continue;
      receipts.push(parsed);
    } catch {
      // Skip malformed receipt
    }
  }
  receipts.sort((a, b) => String(b.finishedAt || b.startedAt || "").localeCompare(String(a.finishedAt || a.startedAt || "")));
  return receipts.slice(0, limit);
}

function collectHealHistory(flow: FlowIRv1 | null, runs: FlowRunReceipt[]): FlowHealHistoryEntry[] {
  const byId = new Map<string, FlowHealHistoryEntry>();
  if (flow && Array.isArray(flow.healHistory)) {
    for (const item of flow.healHistory) {
      if (item && typeof item.id === "string") {
        byId.set(item.id, item);
      }
    }
  }
  for (const run of runs) {
    if (Array.isArray(run.healEvents)) {
      for (const item of run.healEvents) {
        if (item && typeof item.id === "string" && !byId.has(item.id)) {
          byId.set(item.id, item);
        }
      }
    }
  }
  return [...byId.values()].sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
}

function deleteFlowSafe(store: ExtendedFlowStore, name: string): { deleted: boolean; name: string } {
  if (!SAFE_FLOW_NAME_RE.test(name)) {
    throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
  }
  const deleteFn = (store as unknown as { deleteFlow?: (n: string) => boolean | { deleted: boolean; name?: string } }).deleteFlow;
  if (typeof deleteFn === "function") {
    const result = deleteFn.call(store, name);
    if (typeof result === "boolean") {
      return { deleted: result, name };
    }
    return { deleted: Boolean(result?.deleted), name: result?.name || name };
  }
  const filePath = path.join(store.rootDir, `${name}.flow.json`);
  if (!existsSync(filePath)) {
    return { deleted: false, name };
  }
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw Object.assign(new Error(`拒绝删除非普通文件：${filePath}`), { code: "FLOW_STORAGE_UNSAFE" });
  }
  unlinkSync(filePath);
  return { deleted: true, name };
}

interface RecordedRawEvent {
  id: string;
  route: FlowRoute;
  kind: string;
  intent: string;
  at: string;
  url?: string;
  value?: string;
  locator?: FlowLocator;
}

class FallbackFlowRecorder implements FlowRecorderLike {
  private active = false;
  private sessionId?: string;
  private flowName?: string;
  private route: FlowRoute = "browser";
  private goal?: string;
  private startedAt?: string;
  private events: RecordedRawEvent[] = [];

  constructor(private readonly store: ExtendedFlowStore) {}

  status(): FlowRecordStatus {
    const eventsPreview: FlowRecordEventPreview[] = this.events.slice(-24).map(ev => ({
      id: ev.id,
      route: ev.route,
      kind: ev.kind,
      intent: ev.intent,
      at: ev.at,
      ...(ev.url ? { url: ev.url } : {})
    }));
    return {
      active: this.active,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(this.flowName ? { flowName: this.flowName } : {}),
      ...(this.route ? { route: this.route } : {}),
      ...(this.goal ? { goal: this.goal } : {}),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      eventCount: this.events.length,
      eventsPreview
    };
  }

  start(input: { name?: string; route?: FlowRoute; goal?: string } = {}): FlowRecordStatus {
    const now = new Date().toISOString();
    const safeName = input.name && SAFE_FLOW_NAME_RE.test(input.name)
      ? input.name
      : `recorded-flow-${now.slice(11, 19).replace(/:/g, "")}`;
    this.active = true;
    this.sessionId = `rec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.flowName = safeName;
    this.route = input.route && (FLOW_ROUTES as readonly string[]).includes(input.route) ? input.route : "browser";
    this.goal = input.goal?.trim() || undefined;
    this.startedAt = now;
    this.events = [];
    return this.status();
  }

  append(input: {
    route?: FlowRoute;
    kind: string;
    intent?: string;
    url?: string;
    value?: string;
    locator?: FlowLocator;
  }): FlowRecordStatus {
    if (!this.active) {
      throw Object.assign(new Error("当前没有进行中的录制会话，请先点击开始录制。"), {
        code: "FLOW_RECORD_NOT_ACTIVE"
      });
    }
    const route = input.route && (FLOW_ROUTES as readonly string[]).includes(input.route) ? input.route : this.route;
    const kind = String(input.kind || "click").trim() || "click";
    const event: RecordedRawEvent = {
      id: `step_${this.events.length + 1}`,
      route,
      kind,
      intent: input.intent?.trim() || `${route} ${kind}`,
      at: new Date().toISOString(),
      ...(input.url ? { url: input.url.trim() } : {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.locator ? { locator: input.locator } : {})
    };
    this.events.push(event);
    return this.status();
  }

  stop(input: { name?: string; goal?: string; compile?: boolean; save?: boolean } = {}): {
    recording: FlowRecordStatus;
    flow?: FlowIRv1;
    stats?: Record<string, unknown>;
  } {
    const captured = [...this.events];
    const targetName =
      input.name && SAFE_FLOW_NAME_RE.test(input.name)
        ? input.name
        : this.flowName || `recorded-flow-${Date.now().toString(36)}`;
    const goal = input.goal?.trim() || this.goal || "由桌面录制器编译生成的跨端工作流";
    const shouldCompile = input.compile !== false;
    const shouldSave = input.save !== false;

    this.active = false;
    const recording = this.status();

    if (!shouldCompile || captured.length === 0) {
      return {
        recording,
        stats: { rawEventCount: captured.length, compiledStepCount: 0 }
      };
    }

    const origins = new Set<string>();
    const steps: FlowStep[] = captured.map((ev, index) => {
      const stepId = `step_${index + 1}_${ev.kind.replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 64);
      const origin = extractOriginFromUrl(ev.url);
      if (origin) origins.add(origin);

      let op: FlowStep["op"];
      let effect: FlowStep["effect"] = "read";
      if (ev.kind === "open") {
        op = { kind: "open", url: ev.url || "https://example.com" };
        if (!origin) origins.add("https://example.com");
      } else if (ev.kind === "fill" || ev.kind === "type" || ev.kind === "select") {
        op = { kind: ev.kind, value: ev.value ?? "" };
        effect = "idempotent_write";
      } else if (ev.kind === "sms.wait_code") {
        op = { kind: "sms.wait_code", bindSecretSlot: "sms_code", timeoutSec: 60 };
      } else if (ev.kind === "extract") {
        op = { kind: "extract", as: `value_${index + 1}`, mode: "text" };
      } else if (ev.kind === "wait" || ev.kind === "wait_for") {
        op = { kind: "wait", timeoutMs: 2000 };
      } else if (ev.kind === "press") {
        op = { kind: "press", key: ev.value || "Enter" };
      } else if (ev.kind === "scroll") {
        op = { kind: "scroll", direction: "down", amount: 300 };
      } else {
        op = { kind: "click" };
      }

      const defaultLocator: FlowLocator | undefined =
        ev.locator ||
        (op.kind === "open" || op.kind === "wait" || op.kind === "sms.wait_code"
          ? undefined
          : ev.route === "desktop"
            ? { desktop: { title: ev.intent } }
            : ev.route === "phone"
              ? { phone: { text: ev.intent } }
              : { browser: { role: "button", name: ev.intent } });

      return {
        id: stepId,
        route: ev.route,
        effect,
        healPolicy: effect === "read" ? "read-only" : "never",
        intent: ev.intent,
        ...(defaultLocator ? { locator: defaultLocator } : {}),
        op
      };
    });

    const draft: Omit<FlowIRv1, "revision"> & { revision: string } = {
      version: FLOW_IR_VERSION,
      schemaVersion: FLOW_SCHEMA_VERSION_V1,
      name: targetName,
      description: goal,
      revision: "sha256:pending",
      status: "draft",
      allowedOrigins: [...origins],
      parameters: {},
      healBudget: { maxStepsPerRun: 3, maxRetriesPerStep: 2 },
      steps
    };

    const flow = shouldSave
      ? (this.store.saveFlow(draft as Parameters<flowEngine.FlowStore["saveFlow"]>[0]) as unknown as FlowIRv1)
      : (draft as FlowIRv1);

    return {
      recording,
      flow,
      stats: { rawEventCount: captured.length, compiledStepCount: steps.length }
    };
  }
}

function normalizeRecordStatus(raw: unknown): FlowRecordStatus {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Partial<FlowRecordStatus>;
  return {
    active: Boolean(obj.active),
    ...(obj.sessionId ? { sessionId: String(obj.sessionId) } : {}),
    ...(obj.flowName ? { flowName: String(obj.flowName) } : {}),
    ...(obj.route ? { route: obj.route } : {}),
    ...(obj.goal ? { goal: String(obj.goal) } : {}),
    ...(obj.startedAt ? { startedAt: String(obj.startedAt) } : {}),
    eventCount: typeof obj.eventCount === "number" ? obj.eventCount : Array.isArray(obj.eventsPreview) ? obj.eventsPreview.length : 0,
    eventsPreview: Array.isArray(obj.eventsPreview) ? obj.eventsPreview : []
  };
}

export function registerFlows(options: RegisterFlowsOptions = {}): FlowsIpcService {
  const root = path.resolve(__dirname, "../../../public");
  const store = new engine.FlowStore({ flowsDir: options.flowsDir }) as ExtendedFlowStore;
  const recorder: FlowRecorderLike =
    typeof engine.FlowRecorder === "function"
      ? new engine.FlowRecorder(store)
      : new FallbackFlowRecorder(store);

  const trusted = (url: string): boolean => {
    try {
      return path.resolve(fileURLToPath(url)) === path.join(root, "flows.html") || isWorkspaceShell(url, root);
    } catch {
      return false;
    }
  };

  const broadcast = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && trusted(win.webContents.getURL())) {
        win.webContents.send(channel, payload);
      }
    }
  };

  const getRecordingStatus = (): FlowRecordStatus => {
    if (typeof recorder.getStatus === "function") return normalizeRecordStatus(recorder.getStatus());
    if (typeof recorder.status === "function") return normalizeRecordStatus(recorder.status());
    return { active: false, eventCount: 0, eventsPreview: [] };
  };

  const buildDetail = (name: string, version?: number): FlowDetailPayload => {
    const flow = (
      version !== undefined && Number.isFinite(version)
        ? store.getFlowVersion(name, Math.floor(version))
        : store.getFlow(name)
    ) as FlowIRv1 | null;
    if (!flow) {
      throw Object.assign(
        new Error(version !== undefined ? `未找到工作流 "${name}" 的版本 v${version}。` : `未找到工作流 "${name}"。`),
        { code: version !== undefined ? "FLOW_VERSION_NOT_FOUND" : "FLOW_NOT_FOUND" }
      );
    }
    const versions = store.listVersions(name) as FlowVersionSnapshotInfo[];
    const patches = store.listPatches(name) as CanaryPatch[];
    const recentRuns = listReceiptsFallback(store, name, 20);
    const storeHealHistory = typeof store.getHealHistory === "function" ? store.getHealHistory(name) : [];
    const healHistory = collectHealHistory(
      { ...flow, healHistory: [...(flow.healHistory || []), ...storeHealHistory] },
      recentRuns
    );
    return { flow, versions, patches, recentRuns, healHistory };
  };

  const buildSnapshot = (): FlowListSnapshot => {
    const rawList = store.listFlows();
    const allRuns = listReceiptsFallback(store, undefined, 200);
    const latestRunByFlow = new Map<string, FlowRunReceipt>();
    const runsByFlow = new Map<string, FlowRunReceipt[]>();
    for (const run of allRuns) {
      if (!latestRunByFlow.has(run.flowName)) {
        latestRunByFlow.set(run.flowName, run);
      }
      const bucket = runsByFlow.get(run.flowName) || [];
      bucket.push(run);
      runsByFlow.set(run.flowName, bucket);
    }

    const flows: FlowSummary[] = rawList.map(item => {
      let fullFlow: FlowIRv1 | null = null;
      try {
        fullFlow = store.getFlow(item.name) as unknown as FlowIRv1 | null;
      } catch {
        fullFlow = null;
      }
      const patches = (() => {
        try {
          return store.listPatches(item.name) as CanaryPatch[];
        } catch {
          return [] as CanaryPatch[];
        }
      })();
      const pendingPatchesCount = patches.filter(p => p.status === "canary").length;
      const flowRuns = runsByFlow.get(item.name) || [];
      const healHistory = collectHealHistory(fullFlow, flowRuns);
      const healedInRuns = flowRuns.reduce(
        (acc, run) => acc + (Array.isArray(run.steps) ? run.steps.filter(s => s.healed).length : 0),
        0
      );
      const healCount = Math.max(healHistory.length, patches.filter(p => p.status === "approved").length, healedInRuns);
      const last = latestRunByFlow.get(item.name);

      return {
        name: item.name,
        ...(fullFlow?.description ? { description: fullFlow.description } : {}),
        status: (fullFlow?.status || item.status || "stable") as FlowSummary["status"],
        revision: fullFlow?.revision || item.revision,
        flowVersion: fullFlow?.flowVersion ?? item.flowVersion ?? 1,
        stepsCount: fullFlow ? countStepsRecursive(fullFlow.steps) : item.stepsCount,
        routes: fullFlow ? getFlowRoutes(fullFlow) : ["browser"],
        allowedOrigins: fullFlow?.allowedOrigins || item.allowedOrigins || [],
        updatedAt: fullFlow?.updatedAt || item.updatedAt,
        ...(last
          ? {
              lastRun: {
                runId: last.runId,
                status: last.status,
                finishedAt: last.finishedAt,
                durationMs: last.durationMs
              }
            }
          : {}),
        healCount,
        pendingPatchesCount,
        filePath: item.filePath
      };
    });

    return {
      flowsDir: store.rootDir,
      flows,
      recording: getRecordingStatus()
    };
  };

  const notifyChanged = (): FlowListSnapshot => {
    const snapshot = buildSnapshot();
    broadcast(FLOWS_CHANGED, snapshot);
    return snapshot;
  };

  const executeFlowRun = async (input: FlowRunRequest, forceDryRun: boolean): Promise<FlowRunResultPayload> => {
    const name = String(input?.name || "").trim();
    if (!name) {
      throw Object.assign(new Error("缺少工作流名称。"), { code: "FLOW_NAME_REQUIRED" });
    }
    const flow = store.getFlow(name) as unknown as FlowIRv1 | null;
    if (!flow) {
      throw Object.assign(new Error(`未找到工作流 "${name}"。`), { code: "FLOW_NOT_FOUND" });
    }
    const dryRun = forceDryRun || input.dryRun === true;
    const streamRunId = `run_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    let sawStarted = false;
    let sawFinished = false;

    const emitRunEvent = (ev: FlowRunStreamEvent): void => {
      if (ev.type === "run_started") sawStarted = true;
      if (ev.type === "run_finished") sawFinished = true;
      broadcast(FLOWS_RUN_EVENT, ev);
    };

    const adapter = dryRun
      ? undefined
      : engine.createProfilePilotFlowAdapter({
          request: options.request,
          cdpPort: input.cdpPort,
          profile: input.profile,
          session: input.session,
          flowName: flow.name,
          device: input.device,
          windowId: input.windowId,
          gpuiTarget: input.gpuiTarget,
          remoteSession: input.remoteSession,
          remoteBrowserId: input.remoteBrowserId
        });

    emitRunEvent({
      runId: streamRunId,
      flowName: flow.name,
      type: "run_started",
      timestamp: new Date().toISOString(),
      dryRun
    });

    const rawResult = (await engine.runFlow(flow, {
      dryRun,
      params: input.params,
      healMode: input.healMode ?? (dryRun ? "off" : "read-only"),
      autoHealWriteBack: input.autoHealWriteBack,
      approveWrites: Boolean(input.approveWrites),
      session: input.session,
      profile: input.profile,
      cdpPort: input.cdpPort,
      device: input.device,
      windowId: input.windowId,
      gpuiTarget: input.gpuiTarget,
      remoteSession: input.remoteSession,
      remoteBrowserId: input.remoteBrowserId,
      store,
      adapter,
      onEvent: (event: FlowRunStreamEvent) => {
        if (event.type === "run_started" && sawStarted) return;
        emitRunEvent(event);
      }
    })) as FlowRunResultPayload;

    if (!sawFinished && rawResult?.receipt) {
      for (const step of rawResult.receipt.steps || []) {
        const type: FlowRunStreamEvent["type"] = step.healed
          ? "step_healed"
          : step.status === "skipped"
            ? "step_skipped"
            : step.status === "paused_for_approval" || step.status === "paused_user_takeover"
              ? "step_paused"
              : step.status === "failed" || step.status === "reconcile_required"
                ? "step_failed"
                : "step_completed";
        emitRunEvent({
          runId: rawResult.runId || streamRunId,
          flowName: flow.name,
          type,
          timestamp: new Date().toISOString(),
          dryRun,
          stepId: step.id,
          route: step.route as FlowRoute,
          opKind: step.opKind,
          status: step.status,
          durationMs: step.durationMs,
          attempts: step.attempts,
          errorCode: step.errorCode,
          errorMessage: step.errorMessage
        });
      }
      emitRunEvent({
        runId: rawResult.runId || streamRunId,
        flowName: flow.name,
        type: "run_finished",
        timestamp: new Date().toISOString(),
        dryRun,
        status: rawResult.status,
        durationMs: rawResult.receipt.durationMs,
        extracted: rawResult.extracted,
        receipt: rawResult.receipt,
        errorCode: rawResult.code,
        errorMessage: rawResult.message
      });
    }

    notifyChanged();
    return rawResult;
  };

  ipcMain.handle(FLOWS_CHANNEL, async (event, method: string, input?: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame || !trusted(event.senderFrame?.url || "")) {
      throw new Error("工作流管理仅允许本地工作区调用。");
    }

    if (method === "list") {
      return buildSnapshot();
    }

    if (method === "get") {
      const req = (input && typeof input === "object" ? input : {}) as { name?: string; version?: number };
      const name = String(req.name || "").trim();
      if (!name) throw new Error("缺少工作流名称。");
      return buildDetail(name, req.version);
    }

    if (method === "save") {
      const req = (input && typeof input === "object" ? input : {}) as {
        flow?: unknown;
        options?: { expectedRevision?: string };
      };
      if (!req.flow || typeof req.flow !== "object") {
        throw new Error("保存失败：缺少有效的工作流对象。");
      }
      const saved = store.saveFlow(
        req.flow as Parameters<flowEngine.FlowStore["saveFlow"]>[0],
        req.options
      ) as unknown as FlowIRv1;
      notifyChanged();
      return { flow: saved, detail: buildDetail(saved.name) };
    }

    if (method === "validate") {
      if (typeof input === "string") {
        const flow = store.getFlow(input.trim());
        if (!flow) {
          return {
            ok: false,
            errors: [{ path: "name", code: "FLOW_NOT_FOUND", message: `未找到工作流 "${input.trim()}"。` }],
            warnings: []
          } satisfies FlowValidationResult;
        }
        return engine.validateFlow(flow);
      }
      return engine.validateFlow(input);
    }

    if (method === "delete") {
      const req = (input && typeof input === "object" ? input : {}) as { name?: string };
      const name = String(req.name || "").trim();
      if (!name) throw new Error("缺少工作流名称。");
      const result = deleteFlowSafe(store, name);
      notifyChanged();
      return result;
    }

    if (method === "exportJson") {
      const req = (input && typeof input === "object" ? input : {}) as {
        name?: string;
        saveDialog?: boolean;
        version?: number;
      };
      const name = String(req.name || "").trim();
      if (!name) throw new Error("缺少工作流名称。");
      const flow = (
        req.version !== undefined && Number.isFinite(req.version)
          ? store.getFlowVersion(name, Math.floor(req.version))
          : store.getFlow(name)
      ) as FlowIRv1 | null;
      if (!flow) {
        throw new Error(`未找到工作流 "${name}"。`);
      }
      const json =
        typeof store.exportFlow === "function"
          ? store.exportFlow(name, req.version).json
          : typeof store.exportFlowJson === "function"
            ? store.exportFlowJson(name, req.version)
            : `${JSON.stringify(flow, null, 2)}\n`;
      if (req.saveDialog) {
        const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const picked = parentWindow
          ? await dialog.showSaveDialog(parentWindow, {
              title: "导出工作流 JSON",
              defaultPath: `${name}.flow.json`,
              filters: [{ name: "ProfilePilot Flow", extensions: ["flow.json", "json"] }]
            })
          : await dialog.showSaveDialog({
              title: "导出工作流 JSON",
              defaultPath: `${name}.flow.json`,
              filters: [{ name: "ProfilePilot Flow", extensions: ["flow.json", "json"] }]
            });
        if (picked.canceled || !picked.filePath) {
          return { name, json, canceled: true };
        }
        atomicWriteUtf8(picked.filePath, json);
        return { name, json, savedPath: picked.filePath, canceled: false };
      }
      return { name, json };
    }

    if (method === "importJson") {
      const req = (input && typeof input === "object" ? input : {}) as {
        json?: string;
        fromDialog?: boolean;
        nameOverride?: string;
        overwrite?: boolean;
      };
      let rawJson = typeof req.json === "string" ? req.json : "";
      if (req.fromDialog || !rawJson.trim()) {
        const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const picked = parentWindow
          ? await dialog.showOpenDialog(parentWindow, {
              title: "导入工作流 JSON",
              properties: ["openFile"],
              filters: [{ name: "JSON", extensions: ["json"] }]
            })
          : await dialog.showOpenDialog({
              title: "导入工作流 JSON",
              properties: ["openFile"],
              filters: [{ name: "JSON", extensions: ["json"] }]
            });
        if (picked.canceled || !picked.filePaths[0]) {
          return { canceled: true };
        }
        const chosen = picked.filePaths[0];
        const info = lstatSync(chosen);
        if (!info.isFile() || info.size > FLOW_IMPORT_MAX_BYTES) {
          throw new Error(`导入文件无效或超过大小上限（${FLOW_IMPORT_MAX_BYTES} 字节）。`);
        }
        rawJson = readFileSync(chosen, "utf8");
      }

      const cleaned = rawJson.replace(/^\uFEFF/, "").trim();
      if (!cleaned) {
        throw new Error("导入失败：JSON 内容为空。");
      }

      let imported: FlowIRv1;
      if (typeof store.importFlow === "function") {
        imported = store.importFlow(cleaned, {
          nameOverride: req.nameOverride?.trim() || undefined,
          overwrite: req.overwrite !== false
        });
      } else {
        const parsed = JSON.parse(cleaned) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("导入失败：JSON 顶层必须是对象。");
        }
        if (req.nameOverride && req.nameOverride.trim()) {
          parsed.name = req.nameOverride.trim();
        }
        const targetName = String(parsed.name || "").trim();
        if (req.overwrite === false && targetName && store.getFlow(targetName)) {
          throw Object.assign(new Error(`工作流 "${targetName}" 已存在，请勾选覆盖或指定新名称。`), {
            code: "FLOW_ALREADY_EXISTS"
          });
        }
        imported = store.saveFlow(
          parsed as Parameters<flowEngine.FlowStore["saveFlow"]>[0]
        ) as unknown as FlowIRv1;
      }

      notifyChanged();
      return { flow: imported, detail: buildDetail(imported.name), canceled: false };
    }

    if (method === "startRecord") {
      const req = (input && typeof input === "object" ? input : {}) as {
        name?: string;
        route?: FlowRoute;
        goal?: string;
      };
      const rawStatus =
        typeof recorder.start === "function"
          ? recorder.start(req)
          : typeof recorder.startRecord === "function"
            ? recorder.startRecord(req)
            : getRecordingStatus();
      const status = normalizeRecordStatus(rawStatus);
      broadcast(FLOWS_RECORD_EVENT, status);
      notifyChanged();
      return status;
    }

    if (method === "appendRecordEvent") {
      const req = (input && typeof input === "object" ? input : {}) as {
        route?: FlowRoute;
        kind: string;
        intent?: string;
        url?: string;
        value?: string;
        locator?: FlowLocator;
      };
      const rawStatus =
        typeof recorder.appendEvent === "function"
          ? recorder.appendEvent(req)
          : typeof recorder.append === "function"
            ? recorder.append(req)
            : typeof recorder.recordEvent === "function"
              ? recorder.recordEvent(req)
              : getRecordingStatus();
      const status = normalizeRecordStatus(rawStatus);
      broadcast(FLOWS_RECORD_EVENT, status);
      notifyChanged();
      return status;
    }

    if (method === "stopRecord") {
      const req = (input && typeof input === "object" ? input : {}) as {
        name?: string;
        goal?: string;
        compile?: boolean;
        save?: boolean;
      };
      const stopped =
        typeof recorder.stop === "function"
          ? recorder.stop(req)
          : typeof recorder.stopRecord === "function"
            ? recorder.stopRecord(req)
            : { recording: getRecordingStatus() };
      const recording = normalizeRecordStatus(stopped.recording ?? stopped.status ?? getRecordingStatus());
      const flow = stopped.flow as FlowIRv1 | undefined;
      let detail: FlowDetailPayload | undefined;
      if (flow?.name && store.getFlow(flow.name)) {
        detail = buildDetail(flow.name);
      }
      broadcast(FLOWS_RECORD_EVENT, recording);
      notifyChanged();
      return {
        recording,
        ...(flow ? { flow } : {}),
        ...(detail ? { detail } : {}),
        ...(stopped.stats ? { stats: stopped.stats } : {})
      };
    }

    if (method === "recordStatus") {
      return getRecordingStatus();
    }

    if (method === "dryRun") {
      return executeFlowRun(input as FlowRunRequest, true);
    }

    if (method === "run") {
      return executeFlowRun(input as FlowRunRequest, false);
    }

    if (method === "listPatches") {
      const req = (input && typeof input === "object" ? input : {}) as { name?: string };
      const name = String(req.name || "").trim();
      if (!name) throw new Error("缺少工作流名称。");
      const detail = buildDetail(name);
      return {
        patches: detail.patches,
        versions: detail.versions,
        healHistory: detail.healHistory
      };
    }

    if (method === "approvePatch") {
      const req = (input && typeof input === "object" ? input : {}) as { name?: string; patchId?: string };
      const name = String(req.name || "").trim();
      const patchId = String(req.patchId || "").trim();
      if (!name || !patchId) throw new Error("缺少工作流名称或补丁 ID。");
      const approved = store.approvePatch(name, patchId);
      notifyChanged();
      return {
        flow: approved.flow as unknown as FlowIRv1,
        patch: approved.patch as CanaryPatch,
        detail: buildDetail(name)
      };
    }

    if (method === "rollback") {
      const req = (input && typeof input === "object" ? input : {}) as { name?: string; toVersion?: number };
      const name = String(req.name || "").trim();
      const toVersion = Number(req.toVersion);
      if (!name || !Number.isInteger(toVersion) || toVersion < 1) {
        throw new Error("回滚参数无效，请提供有效的工作流名称和目标版本号。");
      }
      const restored = store.rollbackFlow(name, toVersion);
      notifyChanged();
      return {
        flow: restored.flow as unknown as FlowIRv1,
        rolledBackFromVersion: restored.rolledBackFromVersion,
        restoredTargetVersion: restored.restoredTargetVersion,
        detail: buildDetail(name)
      };
    }

    throw new Error(`未知的工作流管理操作：${method}`);
  });

  return {
    store,
    close() {
      ipcMain.removeHandler(FLOWS_CHANNEL);
    }
  };
}
