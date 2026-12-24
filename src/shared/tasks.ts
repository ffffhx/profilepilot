import type { TaskSkillDefinition, TaskSkillRun, TaskSkillSelection } from "./task-skills";
export type TaskStatus = "queued" | "running" | "waiting_user" | "paused" | "completed" | "partial" | "failed" | "cancelled";
export type ItemStatus = "pending" | "running" | "waiting_user" | "completed" | "skipped" | "failed" | "uncertain";
export type Effect = "read" | "edit" | "submit" | "send" | "purchase" | "delete";
export interface ExecutionGrant { origin: string; effects: Array<"submit" | "send" | "delete">; maxActions: number; used: number; }
export interface TaskAttachment { id: string; name: string; path: string; size: number; }
export interface PersonalMaterial { id: string; name: string; scope: string; content: string; version: number; updatedAt: string; }
export interface TaskItem { id: string; label: string; status: ItemStatus; result?: string; evidence?: string; }
export interface TaskEvent { id: string; at: string; kind: "user" | "assistant" | "action" | "system" | "error"; text: string; streamId?: string; }
export type TaskPermissionMode = "manual" | "plan" | "acceptEdits";
export interface NativeAccessPolicy { allowedOrigins?: string[]; blockedOrigins?: string[]; confirmActions?: boolean; }
export interface NativeTaskTarget { tabId?: number; newTab?: boolean; }
export interface TaskPermissionRule { id: string; kind: "browser" | "terminal" | "device"; scope: string; label: string; createdAt: string; }
export interface TaskStream { id: string; text: string; updatedAt: string; }
export interface TaskStreamUpdate { taskId: string; stream: TaskStream; }
export interface TaskMessageOptions { requestId?: string; attachmentIds?: string[]; }
export interface TaskReplyOptions extends TaskMessageOptions { scope?: "once" | "session"; }
export interface TaskQueuedMessage { id: string; message: string; attachmentIds: string[]; createdAt: string; }
export interface TaskArtifactPreview { name: string; mime: string; text?: string; dataUrl?: string; truncated?: boolean; }
export interface TaskContext { summary: string; throughEventId: string; compactedAt: string; }
export interface TaskAgentActivity { id: string; name?: string; role?: string; description: string; status: string; summary?: string; updatedAt: string; }
export interface ProfileMemoryFile { name: string; content: string; revision: string; updatedAt: string; }
export interface ProfileMemorySnapshot { profileId: string; enabled: boolean; busy: boolean; files: ProfileMemoryFile[]; }
export interface JevAssessment {
  status: "ready" | "uncertain" | "unavailable"; model: string; version: string; elapsedMs: number; inputTokens: number; note: string;
  answers?: { page: { type: "choice"; choice: string; probabilities?: Record<string, number> };
    next: { type: "choice"; choice: string; probabilities?: Record<string, number> };
    humanRequired: { type: "boolean"; probability: number }; consequence: { type: "score"; score: number; probabilities?: Record<string, number> } };
  confidence?: Record<string, number>;
}
export interface BrowserObservation {
  availability?: {
    dom: { status: "available"; observedAt: string };
    screenshot: { status: "available" | "unavailable" | "not-requested"; capturedAt?: string; code?: string; reason?: string };
    coordinates: { status: "available" | "unavailable"; reason?: string };
  };
  page?: { frameId?: string; nextCursor?: string; totalControls: number; totalText: number; offset: number; textOffset: number; query?: string };
  frames?: Array<{ id: string; parentId?: string; url: string; name?: string; oopif: boolean }>;
  version: string; fingerprint: string; at: string; url: string; title: string;
  root?: string;
  snapshot: string; screenshotPath?: string; screenshotDataUrl?: string; account: string;
  jev?: JevAssessment;
  viewport?: { width: number; height: number; x: number; y: number; scrollWidth: number; scrollHeight: number };
  fast?: { document: string; guard: string; candidates: BrowserCandidate[] };
}
export interface BrowserCandidate {
  ref: string; role: string; label: string; kind: "click" | "fill" | "select";
  value?: string; checked?: boolean; multiple?: boolean; selectedValues?: string[];
  inputType?: string;
  options?: Array<{ value: string; label: string; selected?: boolean }>;
  submit?: boolean;
  href?: string;
  offscreen?: boolean;
  hint?: string;
}
export interface BrowserAction {
  kind: "open" | "click" | "hover" | "fill" | "select" | "check" | "uncheck" | "press" | "scroll" | "upload" | "download" | "back" | "switch_tab" | "close_tab";
  version?: string; ref?: string; value?: string; attachmentId?: string;
  effect: Effect; summary: string;
}
export interface TaskDecision {
  id: string; kind: "question" | "confirmation" | "handoff"; title: string;
  details: string; action?: BrowserAction; observationVersion?: string; createdAt: string;
  terminal?: { command: string; summary: string; runtime: "shell" | "node"; cwd: string; background: boolean; timeout_ms: number; yield_ms: number };
  deviceTool?: { name: "phone_control" | "desktop_control" | "electron_control" | "skydive_overlay"; args: Record<string, unknown>; summary: string };
  exportResult?: { name: string; format: "csv" | "json" | "markdown" | "html"; columns: string[]; rows: Array<Array<string | number | boolean | null>>; text: string };
  permissionScope?: { kind: "browser" | "terminal" | "device"; scope: string; label: string };
}
export interface TaskReceipt {
  id: string; at: string; action: BrowserAction; status: "started" | "executed" | "uncertain";
  result?: string; observationVersion?: string;
  // Covered by a verified completion, so later conversation turns do not
  // reinterpret a successfully executed historical action as interrupted.
  verifiedAt?: string;
  reconciliation?: { outcome: "completed" | "not_completed" | "uncertain"; evidence: string; at: string };
}
export interface TaskResult { kind?: "answer" | "verified"; summary: string; evidence: string[]; remaining: string[]; }
export interface JevDecisionRecord {
  at: string; mode: "driver" | "advisory"; status: "running" | "completed" | "interrupted";
  operation?: string; target?: string; probability?: number; confidence?: number;
  elapsedMs: number; inputTokens: number; note?: string; outcome?: string;
}
export interface BrowserTask {
  skill?: TaskSkillRun;
  historyRevision?: number;
  messageQueue?: TaskQueuedMessage[];
  messageReceipts?: Array<{ id: string; fingerprint: string; at: string }>;
  nativeUiRequests?: Array<{ id: string; method: string; fingerprint: string; error?: string }>;
  nativeTarget?: NativeTaskTarget; nativeAccess?: NativeAccessPolicy;
  mode?: TaskPermissionMode; model?: string;
  permissionRules?: TaskPermissionRule[];
  context?: TaskContext;
  agentActivities?: TaskAgentActivity[];
  sdkTokenBaseline?: { inputTokens: number; outputTokens: number };
  costAccounting?: { version: string; sessionId: string; sdkUsd: number; originalUsd?: number; correctedAt?: string };
  cachedInputTokens?: number;
  costRecords?: TaskCostRecord[];
  modelTokenUsage?: ModelTokenUsage[];
  browserConnection?: "gateway" | "extension";
  // Set before browser I/O: even a failed request may have acquired a lease.
  browserLeaseAttempted?: boolean;
  browserReleasePending?: boolean;
  modelRuns?: TaskModelRun[];
  id: string; title: string; prompt: string; profileId: string; profileName: string;
  pinnedAt?: string; archivedAt?: string; metadataUpdatedAt?: string;
  status: TaskStatus; createdAt: string; updatedAt: string; sessionId: string; sdkSessionId?: string;
  runningSince?: string;
  sourceTaskId?: string;
  port?: number; authorization: string; attachments: TaskAttachment[]; materials: PersonalMaterial[];
  events: TaskEvent[]; items: TaskItem[]; plan: string[]; receipts: TaskReceipt[];
  pending?: TaskDecision; observation?: BrowserObservation; result?: TaskResult;
  evidencePages?: Array<Pick<BrowserObservation, "version" | "at" | "url" | "title" | "snapshot">>;
  execution?: { engine: "preparing" | "jev" | "model"; activity: string; at: string; reason?: string };
  jevDecisions?: JevDecisionRecord[];
  resumeContext?: { reason: string; url?: string; userResponse?: string; returnedAt?: string; observed?: boolean; remaining?: string[] };
  usage: { inputTokens: number; outputTokens: number; costUsd: number; elapsedMs: number; actions: number; jev?: { calls: number; completedCalls?: number; inputTokens: number; elapsedMs: number }; helper?: { calls: number; inputTokens: number; outputTokens: number; elapsedMs: number }; jevActions?: number };
  limits: { minutes: number; actions: number; budgetUsd: number };
  needsReconciliation: boolean; scheduledBy?: string;
  grant?: ExecutionGrant;
  outputs?: TaskAttachment[];
}
export const DEVICE_ONLY_PROFILE_ID = "__device__";
export const DEVICE_ONLY_PROFILE_NAME = "不绑定浏览器";
export function isDeviceOnlyProfile(profileId?: string | null): boolean {
  const normalized = typeof profileId === "string" ? profileId.trim() : "";
  return !normalized || normalized === DEVICE_ONLY_PROFILE_ID || normalized === "none";
}
export interface CreateTaskInput {
  skill?: TaskSkillSelection;
  nativeTarget?: NativeTaskTarget; nativeAccess?: NativeTaskAccessPolicyAlias;
  mode?: TaskPermissionMode; model?: string;
  prompt: string; profileId?: string; authorization?: string; materialIds?: string[];
  attachmentIds?: string[]; items?: string[]; limits?: Partial<BrowserTask["limits"]>;
  grant?: Omit<ExecutionGrant, "used">;
}
type NativeTaskAccessPolicyAlias = NativeAccessPolicy;
export interface TaskMetadataInput { title?: string; pinned?: boolean; archived?: boolean; }
export type ScheduleRepeat = "once" | "daily" | "weekdays" | "weekly";
export type ScheduleCatchUpPolicy = "skip" | "run_within_window";
export interface TaskSchedule {
  id: string; name: string; task: CreateTaskInput; at: string; timezone: string;
  repeat: ScheduleRepeat; catchUpPolicy?: ScheduleCatchUpPolicy; enabled: boolean; lastRunAt?: string; lastTaskId?: string; missedAt?: string;
}
export interface TaskTemplate { id: string; name: string; task: CreateTaskInput; updatedAt: string; }
export type JevProvider = "typesafe" | "vercel";
export interface TaskSettings {
  authMode?: "apiKey" | "bearer";
  model: string; baseUrl: string; maxConcurrent: number; retentionDays: number;
  saveScreenshots: boolean; notifications: boolean; hasApiKey: boolean;
  jevEnabled?: boolean; hasJevApiKey?: boolean; jevProvider?: JevProvider;
  jevMode?: "driver" | "advisory";
  customInputUsdPerMillion?: number;
  customOutputUsdPerMillion?: number;
}
export function jevProviderFor(settings: TaskSettings): JevProvider {
  return settings.jevProvider || (settings.hasJevApiKey ? "vercel" : "typesafe");
}
export interface TaskSnapshot {
  memoryPolicies?: Record<string, { enabled: boolean }>;
  skills?: TaskSkillDefinition[];
  skillIssues?: string[];
  streams?: Record<string, TaskStream>;
  nativeAccessPolicies?: Record<string, NativeAccessPolicy>;
  tokenRecords?: TaskTokenRecord[];
  tasks: BrowserTask[]; materials: PersonalMaterial[]; attachments: TaskAttachment[];
  schedules: TaskSchedule[]; templates: TaskTemplate[]; settings: TaskSettings;
}
/** The desktop list never contains conversation or browser observation history. */
export type TaskSummary = Pick<BrowserTask, "id" | "title" | "profileId" | "profileName" | "status" | "createdAt" | "updatedAt" | "pinnedAt" | "archivedAt" | "metadataUpdatedAt" | "port" | "browserConnection"> & { pending?: Pick<TaskDecision, "kind"> };
export type TaskListMetadata = Omit<TaskSnapshot, "tasks" | "streams">;
export type TaskListSnapshot = TaskListMetadata & { tasks: TaskSummary[]; revision: number };
export interface TaskListUpdate {
  revision: number;
  tasks: TaskSummary[];
  removed: string[];
  metadata: Partial<TaskListMetadata>;
  tokenRecords?: { updated: TaskTokenRecord[]; removed: string[] };
}
export interface TaskSearchHit { id: string; text: string; label: string; }
export interface TaskSearchResult { taskId: string; hit: TaskSearchHit; }
export interface TaskDetailUpdate {
  id: string; version: number; baseVersion?: number;
  task?: BrowserTask;
  fields?: Partial<BrowserTask>;
  removed?: Array<keyof BrowserTask>;
  arrays?: Partial<Record<keyof BrowserTask, { from: number; values: unknown[] }>>;
  stream?: TaskStream;
}
/** Cumulative counters per task, retained independently of task history. No prompts or credentials. */
export interface TaskTokenRecord {
  costRecords?: TaskCostRecord[];
  sdkCostUsd?: number;
  models?: ModelTokenUsage[];
  modelNames?: string[];
  label?: string;
  taskId: string; createdAt: string; updatedAt: string;
  inputTokens: number; outputTokens: number;
  jevInputTokens: number; helperInputTokens: number; helperOutputTokens: number;
  reviewInputTokens?: number; reviewOutputTokens?: number;
}
export interface ModelTokenUsage { model: string; inputTokens: number; outputTokens: number; }
export interface TaskCostRecord {
  id: string; source: "model" | "helper" | "review"; model: string; at: string;
  inputTokens: number; outputTokens: number;
  estimate?: { currency: "CNY" | "USD"; min: number; max: number; basis: string; priceDate: string };
}
export interface TaskApi {
  reviewSnapshot(): Promise<import("./review").ReviewSnapshot>;
  reviewConfigure(input: Partial<Omit<import("./review").ReviewSettings, "enabledAt">>): Promise<import("./review").ReviewSnapshot>;
  reviewRun(kind: import("./review").ReviewKind): Promise<import("./review").ReviewReport>;
  reviewReport(id: string): Promise<import("./review").ReviewReport>;
  reviewFeedback(reportId: string, findingId: string, value: import("./review").ReviewFeedback, note?: string): Promise<import("./review").ReviewSnapshot>;
  reviewExportWorkflow(reportId: string, findingId: string): Promise<{ path: string; content: string }>;
  reviewSaveAsTemplate?(reportId: string, findingId: string): Promise<TaskTemplate>;
  reviewSaveWorkflowTemplate?(reportId: string, findingId: string): Promise<TaskTemplate>;
  getMemory(profileId: string): Promise<ProfileMemorySnapshot>;
  setMemoryEnabled(profileId: string, enabled: boolean): Promise<ProfileMemorySnapshot>;
  writeMemory(profileId: string, name: string, content: string, revision: string | null): Promise<ProfileMemorySnapshot>;
  deleteMemory(profileId: string, name: string, revision: string): Promise<ProfileMemorySnapshot>;
  openLink(url: string): Promise<void>;
  listModels(): Promise<string[]>;
  focusTaskBrowser(id: string): Promise<void>;
  watchPreview(id: string | null): Promise<void>;
  ackPreview(id: string, frameId: number): Promise<void>;
  onPreview(listener: (update: TaskPreviewUpdate) => void): () => void;
  snapshot(): Promise<TaskSnapshot>;
  list(): Promise<TaskListSnapshot>;
  detail(id: string, version?: number): Promise<TaskDetailUpdate>;
  search(query: string): Promise<TaskSearchResult[]>;
  create(input: CreateTaskInput): Promise<BrowserTask>;
  retryItems(id: string, itemIds: string[]): Promise<BrowserTask>;
  control(id: string, action: "pause" | "resume" | "takeover" | "cancel" | "rerun" | "steer" | "queue", message?: string, options?: TaskMessageOptions): Promise<void>;
  reply(id: string, decisionId: string, answer: string, approved: boolean, options?: TaskReplyOptions): Promise<void>;
  queue(id: string, removeId?: string): Promise<TaskQueuedMessage[]>;
  permissions(id: string, revokeId?: string): Promise<TaskPermissionRule[]>;
  setLimits(id: string, limits: Partial<BrowserTask["limits"]>): Promise<void>;
  setModel(id: string, model: string): Promise<void>;
  setMode?(id: string, mode: TaskPermissionMode, model?: string): Promise<void>;
  compact?(id: string, instructions?: string): Promise<{ beforeCharacters: number; afterCharacters: number }>;
  fork?(id: string, title?: string, eventId?: string): Promise<BrowserTask>;
  rewind?(id: string, eventId: string): Promise<string>;
  previewArtifact(id: string, taskId?: string): Promise<TaskArtifactPreview>;
  saveMaterial(input: Partial<PersonalMaterial>): Promise<PersonalMaterial>;
  deleteMaterial(id: string): Promise<void>;
  importAttachments(): Promise<TaskAttachment[]>;
  deleteAttachment(id: string): Promise<void>;
  saveSettings(input: Partial<TaskSettings> & { apiKey?: string }): Promise<void>;
  testConnection(): Promise<string>;
  saveJevSettings(input: { enabled: boolean; apiKey?: string; provider?: JevProvider; mode?: "driver" | "advisory" }): Promise<void>;
  testJevConnection(): Promise<string>;
  openJevConsole(page: "keys" | "billing"): Promise<void>;
  saveSchedule(input: Partial<TaskSchedule>): Promise<TaskSchedule>;
  deleteSchedule(id: string): Promise<void>;
  saveTemplate(input: Partial<TaskTemplate>): Promise<TaskTemplate>;
  deleteTemplate(id: string): Promise<void>;
  deleteTask(id: string): Promise<void>;
  updateTaskMetadata(id: string, input: TaskMetadataInput): Promise<void>;
  exportData(kind: "task" | "task-markdown" | "materials" | "diagnostics", id?: string): Promise<string | null>;
  openArtifact(id: string, taskId?: string): Promise<void>;
  onChanged(listener: (update: TaskListUpdate) => void): () => void;
  onStream?(listener: (update: TaskStreamUpdate) => void): () => void;
}
export const TASK_CHANNEL = "tasks:request";
export const TASK_CHANGED = "tasks:changed";
export const TASK_STREAM = "tasks:stream";
export const TASK_PREVIEW = "tasks:preview";
export interface TaskModelRun { id: string; endpoint: string; at: string; }
export interface TaskPreviewUpdate {
  taskId: string; state: "connecting" | "live" | "unavailable" | "ended";
  message: string; url?: string; frame?: string; frameId?: number;
}
export const TERMINAL_TASKS = new Set<TaskStatus>(["completed", "partial", "failed", "cancelled"]);
export type { NativeBrowserState } from "./browser-connection";
export function hasTaskBrowser(task: Pick<BrowserTask, "port" | "browserConnection">): boolean { return Boolean(task.port || task.browserConnection === "extension"); }
