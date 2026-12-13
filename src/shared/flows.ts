export const FLOWS_CHANNEL = "profilepilot:flows";
export const FLOWS_CHANGED = "profilepilot:flows-changed";
export const FLOWS_RUN_EVENT = "profilepilot:flows-run-event";
export const FLOWS_RECORD_EVENT = "profilepilot:flows-record-event";

export const FLOW_IR_VERSION = 1 as const;
export const FLOW_SCHEMA_VERSION_V1 = "1.0" as const;

export const FLOW_STATUSES = ["stable", "draft", "degraded", "archived"] as const;
export type FlowStatus = typeof FLOW_STATUSES[number];

export const FLOW_ROUTES = ["browser", "electron", "desktop", "phone", "gpui", "remote"] as const;
export type FlowRoute = typeof FLOW_ROUTES[number];

export const FLOW_EFFECTS = [
  "read",
  "idempotent_write",
  "reversible_write",
  "irreversible_critical"
] as const;
export type FlowEffect = typeof FLOW_EFFECTS[number];

export const FLOW_HEAL_POLICIES = ["never", "read-only"] as const;
export type FlowHealPolicy = typeof FLOW_HEAL_POLICIES[number];

export const FLOW_ON_ERROR_POLICIES = ["abort", "skip", "heal"] as const;
export type FlowOnErrorPolicy = typeof FLOW_ON_ERROR_POLICIES[number];

export const FLOW_HEAL_TIERS = [
  "role_name",
  "aria_text",
  "testid_css",
  "relative_anchor",
  "resolver"
] as const;
export type FlowHealTier = typeof FLOW_HEAL_TIERS[number];

export const FLOW_PARAM_TYPES = [
  "string",
  "integer",
  "number",
  "boolean",
  "enum",
  "url",
  "path"
] as const;
export type FlowParameterType = typeof FLOW_PARAM_TYPES[number];

export interface FlowParameterDef {
  type: FlowParameterType;
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
  pattern?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  values?: string[];
  secret?: boolean;
}

export interface FlowHealBudget {
  maxStepsPerRun: number;
  maxRetriesPerStep: number;
}

export interface BrowserLocator {
  role?: string;
  name?: string;
  namePattern?: string;
  attributes?: Record<string, string>;
  semantics?: Record<string, string | number | boolean>;
  frameOrigin?: string;
  nearText?: string;
  anchorText?: string;
  pathHints?: string[];
  cssHint?: string;
  testid?: string;
}

export interface ElectronLocator extends BrowserLocator {
  appId?: string;
  cdpPort?: number;
}

export interface DesktopLocator {
  processName?: string;
  windowTitleRegex?: string;
  automationId?: string;
  role?: string;
  subrole?: string;
  title?: string;
  name?: string;
  text?: string;
  nearText?: string;
  pathHints?: string[];
}

export interface PhoneLocator {
  resourceId?: string;
  text?: string;
  description?: string;
  label?: string;
  className?: string;
  packageName?: string;
  nearText?: string;
  state?: Record<string, boolean>;
}

export interface GpuiLocator {
  targetId?: string;
  elementId?: string;
  role?: string;
  name?: string;
  text?: string;
  label?: string;
  nearText?: string;
  pathHints?: string[];
}

export interface RemoteLocator {
  targetKind?: "browser" | "window";
  browserId?: string;
  windowId?: string;
  role?: string;
  name?: string;
  text?: string;
  title?: string;
  automationId?: string;
  attributes?: Record<string, string>;
  nearText?: string;
  cssHint?: string;
  browser?: BrowserLocator;
  desktop?: DesktopLocator;
}

export interface FlowLocator {
  browser?: BrowserLocator;
  electron?: ElectronLocator;
  desktop?: DesktopLocator;
  phone?: PhoneLocator;
  gpui?: GpuiLocator;
  remote?: RemoteLocator;
}

export interface FlowStepExtract {
  as: string;
  mode?: "text" | "value" | "attribute" | "url" | "json" | "regex";
  attribute?: string;
  regex?: string;
  jsonPath?: string;
  secret?: boolean;
}

export interface FlowRetryPolicy {
  maxAttempts: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  backoffMultiplier?: number;
}

export interface FlowSideEffectGate {
  enabled: boolean;
  category?: "submit" | "payment" | "send" | "delete" | "custom";
  reason?: string;
}

export interface FlowCondition {
  route?: FlowRoute;
  elementExists?: boolean | FlowLocator;
  locator?: FlowLocator;
  textAppears?: string;
  textMatches?: string;
  urlMatches?: string;
  varName?: string;
  operator?: "eq" | "neq" | "contains" | "matches" | "exists" | "gt" | "lt";
  value?: string | number | boolean;
  not?: boolean;
}

export type FlowStepOp =
  | { kind: "open"; url: string }
  | { kind: "click"; button?: "left" | "right" | "middle"; double?: boolean }
  | { kind: "fill"; value: string; clearFirst?: boolean }
  | { kind: "type"; value: string; clearFirst?: boolean }
  | { kind: "select"; value: string }
  | { kind: "check" }
  | { kind: "uncheck" }
  | { kind: "hover" }
  | { kind: "focus" }
  | { kind: "invoke" }
  | { kind: "press"; key?: string; keys?: string[] }
  | { kind: "scroll"; direction?: "up" | "down" | "left" | "right" | "forward" | "backward"; amount?: number }
  | { kind: "wait"; timeoutMs?: number; textAppears?: string; urlMatches?: string; elementExists?: boolean }
  | {
      kind: "wait_for";
      timeoutMs?: number;
      pollIntervalMs?: number;
      textAppears?: string;
      textMatches?: string;
      urlMatches?: string;
      elementExists?: boolean;
      locator?: FlowLocator;
      varName?: string;
      value?: string | number | boolean;
    }
  | {
      kind: "extract";
      as: string;
      mode?: "text" | "value" | "attribute" | "url" | "json" | "regex";
      attribute?: string;
      regex?: string;
      jsonPath?: string;
      secret?: boolean;
    }
  | { kind: "site"; operation: string; preset?: string; params?: Record<string, unknown>; as?: string }
  | {
      kind: "sms.wait_code";
      device?: string;
      senderPattern?: string;
      query?: string;
      timeoutSec?: number;
      codePattern?: string;
      bindSecretSlot?: string;
      bindVar?: string;
    }
  | {
      kind: "branch";
      condition: FlowCondition;
      thenSteps: FlowStep[];
      elseSteps?: FlowStep[];
    };

export interface FlowWhenPresent {
  route?: FlowRoute;
  textAppears?: string;
  urlMatches?: string;
  elementExists?: boolean;
  locator?: FlowLocator;
}

export interface FlowPostcondition {
  urlMatches?: string;
  textAppears?: string;
  textDisappears?: string;
  elementExists?: boolean | FlowLocator;
  elementDisappears?: boolean | FlowLocator;
  fieldValueEquals?: string;
  downloadRegistered?: boolean;
  timeoutMs?: number;
}

export interface FlowStep {
  id: string;
  route: FlowRoute;
  effect: FlowEffect;
  healPolicy: FlowHealPolicy;
  optional?: boolean;
  whenPresent?: FlowWhenPresent;
  intent: string;
  locator?: FlowLocator;
  op: FlowStepOp;
  extract?: FlowStepExtract;
  retry?: FlowRetryPolicy;
  onError?: FlowOnErrorPolicy;
  sideEffectGate?: FlowSideEffectGate;
  postcondition?: FlowPostcondition;
}

export interface FlowHealHistoryEntry {
  id: string;
  timestamp: string;
  runId: string;
  stepId: string;
  route: FlowRoute;
  tier: FlowHealTier;
  confidence: number;
  previousLocator?: FlowLocator;
  healedLocator: FlowLocator;
  reason: string;
  writtenBack: boolean;
  patchId?: string;
}

export interface FlowIRv1 {
  version: 1;
  schemaVersion?: "0.1" | "1.0";
  name: string;
  description?: string;
  revision: string;
  flowVersion?: number;
  status: FlowStatus;
  allowedOrigins: string[];
  parameters: Record<string, FlowParameterDef>;
  healBudget: FlowHealBudget;
  steps: FlowStep[];
  healHistory?: FlowHealHistoryEntry[];
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface FlowValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface FlowValidationResult {
  ok: boolean;
  errors: FlowValidationIssue[];
  warnings: FlowValidationIssue[];
  flow?: FlowIRv1;
}

export type CanaryPatchStatus = "canary" | "approved" | "rejected" | "superseded";

export interface CanaryPatch {
  patchId: string;
  flowName: string;
  baseRevision: string;
  stepId: string;
  status: CanaryPatchStatus;
  originalLocator?: FlowLocator;
  proposedLocator: FlowLocator;
  reason: string;
  tier?: FlowHealTier;
  confidence?: number;
  passCount: number;
  requiredPasses: number;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
}

export interface FlowVersionSnapshotInfo {
  flowVersion: number;
  revision: string;
  fileName: string;
  filePath: string;
  savedAt?: string;
}

export interface FlowStepReceipt {
  id: string;
  route: string;
  effect: string;
  opKind: string;
  status: "completed" | "skipped" | "paused_for_approval" | "reconcile_required" | "paused_user_takeover" | "failed" | "dry_run";
  durationMs: number;
  attempts?: number;
  matchedRef?: string;
  matchedVersion?: string;
  healed?: boolean;
  healTier?: FlowHealTier;
  healConfidence?: number;
  healWrittenBack?: boolean;
  patchId?: string;
  branchTaken?: "then" | "else" | "none";
  extractedKeys?: string[];
  postconditionPassed?: boolean;
  skipReason?: string;
  errorCode?: string;
  errorMessage?: string;
  actionOutcome?: "completed" | "not-executed" | "unknown" | "not-applicable";
  usedSecretSlot?: boolean;
  sideEffectGateTriggered?: boolean;
}

export interface FlowRunReceipt {
  version: 1;
  runId: string;
  flowName: string;
  flowRevision: string;
  flowVersion?: number;
  status: "completed" | "dry_run" | "paused_for_approval" | "reconcile_required" | "paused_user_takeover" | "failed";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  healMode: "off" | "read-only";
  dryRun: boolean;
  approveWrites: boolean;
  steps: FlowStepReceipt[];
  extracted?: Record<string, unknown>;
  canaryPatches?: string[];
  healEvents?: FlowHealHistoryEntry[];
  pausedStep?: {
    id: string;
    route: string;
    effect: string;
    intent: string;
    opSummary: string;
    locatorSummary?: string;
    gateReason?: string;
  };
  errorCode?: string;
  errorMessage?: string;
  recovery?: Record<string, unknown>;
}

export interface DryRunPlannedStep {
  id: string;
  route: FlowRoute;
  effect: FlowEffect;
  healPolicy: FlowHealPolicy;
  optional: boolean;
  intent: string;
  opKind: string;
  opSummary: string;
  requiresApproval: boolean;
  sideEffectGateEnabled?: boolean;
  gateReason?: string;
  originAllowed?: boolean;
  branchDepth?: number;
  branchLabel?: "then" | "else";
}

export interface FlowRunResultPayload {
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
  recovery?: Record<string, unknown>;
}

export interface FlowSummary {
  name: string;
  description?: string;
  status: FlowStatus;
  revision: string;
  flowVersion: number;
  stepsCount: number;
  routes: FlowRoute[];
  allowedOrigins: string[];
  updatedAt?: string;
  lastRun?: {
    runId: string;
    status: FlowRunReceipt["status"];
    finishedAt: string;
    durationMs: number;
  };
  healCount: number;
  pendingPatchesCount: number;
  filePath: string;
}

export interface FlowDetailPayload {
  flow: FlowIRv1;
  versions: FlowVersionSnapshotInfo[];
  patches: CanaryPatch[];
  recentRuns: FlowRunReceipt[];
  healHistory: FlowHealHistoryEntry[];
}

export interface FlowRecordEventPreview {
  id?: string;
  route: FlowRoute;
  kind: string;
  intent: string;
  at: string;
  url?: string;
}

export interface FlowRecordStatus {
  active: boolean;
  sessionId?: string;
  flowName?: string;
  route?: FlowRoute;
  goal?: string;
  startedAt?: string;
  eventCount: number;
  eventsPreview: FlowRecordEventPreview[];
}

export interface FlowRunStreamEvent {
  runId: string;
  flowName: string;
  type:
    | "run_started"
    | "step_started"
    | "step_completed"
    | "step_skipped"
    | "step_healed"
    | "step_failed"
    | "step_paused"
    | "run_finished";
  timestamp: string;
  dryRun?: boolean;
  stepId?: string;
  route?: FlowRoute;
  opKind?: string;
  intent?: string;
  status?: FlowStepReceipt["status"] | FlowRunReceipt["status"];
  durationMs?: number;
  attempts?: number;
  extracted?: Record<string, unknown>;
  healEntry?: FlowHealHistoryEntry;
  receipt?: FlowRunReceipt;
  errorCode?: string;
  errorMessage?: string;
}

export interface FlowListSnapshot {
  flowsDir: string;
  flows: FlowSummary[];
  recording: FlowRecordStatus;
}

export interface FlowRunRequest {
  name: string;
  params?: Record<string, unknown>;
  healMode?: "off" | "read-only";
  autoHealWriteBack?: boolean;
  dryRun?: boolean;
  approveWrites?: boolean;
  session?: string;
  profile?: string;
  cdpPort?: number;
  device?: string;
  windowId?: string;
  gpuiTarget?: string;
  remoteSession?: string;
  remoteBrowserId?: string;
}

export interface FlowsApi {
  list: () => Promise<FlowListSnapshot>;
  get: (name: string, version?: number) => Promise<FlowDetailPayload>;
  save: (flow: unknown, options?: { expectedRevision?: string }) => Promise<{ flow: FlowIRv1; detail: FlowDetailPayload }>;
  validate: (flowOrName: unknown) => Promise<FlowValidationResult>;
  delete: (name: string) => Promise<{ deleted: boolean; name: string }>;
  exportJson: (name: string, options?: { saveDialog?: boolean; version?: number }) => Promise<{ name: string; json: string; savedPath?: string; canceled?: boolean }>;
  importJson: (input: { json?: string; fromDialog?: boolean; nameOverride?: string; overwrite?: boolean }) => Promise<{ flow?: FlowIRv1; detail?: FlowDetailPayload; canceled?: boolean }>;
  startRecord: (input: { name?: string; route?: FlowRoute; goal?: string }) => Promise<FlowRecordStatus>;
  appendRecordEvent: (input: { route?: FlowRoute; kind: string; intent?: string; url?: string; value?: string; locator?: FlowLocator }) => Promise<FlowRecordStatus>;
  stopRecord: (input?: { name?: string; goal?: string; compile?: boolean; save?: boolean }) => Promise<{ recording: FlowRecordStatus; flow?: FlowIRv1; detail?: FlowDetailPayload; stats?: Record<string, unknown> }>;
  recordStatus: () => Promise<FlowRecordStatus>;
  dryRun: (input: Omit<FlowRunRequest, "dryRun">) => Promise<FlowRunResultPayload>;
  run: (input: FlowRunRequest) => Promise<FlowRunResultPayload>;
  listPatches: (name: string) => Promise<{ patches: CanaryPatch[]; versions: FlowVersionSnapshotInfo[]; healHistory: FlowHealHistoryEntry[] }>;
  approvePatch: (name: string, patchId: string) => Promise<{ flow: FlowIRv1; patch: CanaryPatch; detail: FlowDetailPayload }>;
  rollback: (name: string, toVersion: number) => Promise<{ flow: FlowIRv1; rolledBackFromVersion: number; restoredTargetVersion: number; detail: FlowDetailPayload }>;
  onChanged: (listener: (snapshot: FlowListSnapshot) => void) => () => void;
  onRunEvent: (listener: (event: FlowRunStreamEvent) => void) => () => void;
  onRecordEvent: (listener: (status: FlowRecordStatus) => void) => () => void;
}

declare global {
  interface Window {
    flows: FlowsApi;
  }
}
