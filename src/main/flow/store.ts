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
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { resolveProfilePilotHomeDir } from "../profilepilot-home";
import {
  computeFlowRevision,
  detectSensitiveValue,
  isValidFlowName,
  validateFlow,
  type FlowIRv1,
  type FlowLocator
} from "./schema";

export const FLOW_FILE_MAX_BYTES = 512 * 1024;
export const FLOW_PATCH_REQUIRED_PASSES = 2;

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
  passCount: number;
  requiredPasses: number;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
}

export interface FlowPatchStoreFile {
  version: 1;
  flowName: string;
  consecutiveHealFailures: number;
  patches: CanaryPatch[];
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
  matchedRef?: string;
  matchedVersion?: string;
  healed?: boolean;
  patchId?: string;
  postconditionPassed?: boolean;
  skipReason?: string;
  errorCode?: string;
  errorMessage?: string;
  actionOutcome?: "completed" | "not-executed" | "unknown" | "not-applicable";
  usedSecretSlot?: boolean;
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
  pausedStep?: {
    id: string;
    route: string;
    effect: string;
    intent: string;
    opSummary: string;
    locatorSummary?: string;
  };
  errorCode?: string;
  errorMessage?: string;
  recovery?: Record<string, unknown>;
}

export interface FlowStoreOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  flowsDir?: string;
  platform?: NodeJS.Platform;
}

export function resolveFlowsDir(options: FlowStoreOptions = {}): string {
  if (options.flowsDir && options.flowsDir.trim()) {
    return path.resolve(options.flowsDir.trim());
  }
  const env = options.env ?? process.env;
  const envOverride = String(env.PROFILEPILOT_FLOWS_DIR || "").trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }
  const home = resolveProfilePilotHomeDir(options.homeDir, env);
  return path.join(home, ".profilepilot", "flows");
}

function assertSafeDir(dirPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(dirPath);
  if (!existsSync(resolved)) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  const info = lstatSync(resolved);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw Object.assign(new Error(`Flow 目录不能是软链接或非目录：${resolved}`), { code: "FLOW_STORAGE_UNSAFE" });
  }
  if (platform !== "win32") {
    try { chmodSync(resolved, 0o700); } catch { /* best effort on non-owner FS */ }
  }
  return realpathSync(resolved);
}

function assertSafeExistingFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) {
    throw Object.assign(new Error(`Flow 存储文件不能是软链接、硬链接或特殊文件：${filePath}`), {
      code: "FLOW_STORAGE_UNSAFE"
    });
  }
  if (info.size > FLOW_FILE_MAX_BYTES) {
    throw Object.assign(new Error(`Flow 文件超过大小上限（${FLOW_FILE_MAX_BYTES} 字节）。`), {
      code: "FLOW_FILE_TOO_LARGE"
    });
  }
}

function redactSecretsDeep(value: unknown, secretValues: string[], keyHint = ""): unknown {
  if (typeof value === "string") {
    let out = value;
    for (const secret of secretValues) {
      if (secret && secret.length >= 4 && out.includes(secret)) {
        out = out.split(secret).join("<REDACTED_SECRET>");
      }
    }
    const detected = detectSensitiveValue(out, keyHint, /secret|password|token|otp/i.test(keyHint));
    if (detected && out !== "<REDACTED_SECRET>") {
      return "<REDACTED_SECRET>";
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSecretsDeep(item, secretValues, keyHint));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      if (/^secretSlots$/i.test(k)) continue;
      copy[k] = redactSecretsDeep(v, secretValues, k);
    }
    return copy;
  }
  return value;
}

function atomicWritePrivateText(filePath: string, content: string, platform: NodeJS.Platform): void {
  if (Buffer.byteLength(content, "utf8") > FLOW_FILE_MAX_BYTES) {
    throw Object.assign(new Error(`写入内容超过大小上限（${FLOW_FILE_MAX_BYTES} 字节）。`), {
      code: "FLOW_FILE_TOO_LARGE"
    });
  }
  assertSafeDir(path.dirname(filePath), platform);
  assertSafeExistingFile(filePath);

  const tmpName = `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`;
  const tempPath = path.join(path.dirname(filePath), tmpName);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    if (platform !== "win32") {
      try { chmodSync(tempPath, 0o600); } catch { /* ignore */ }
    }

    try {
      renameSync(tempPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Windows rename over an existing file can transiently fail with EPERM/EBUSY
      if (platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "EEXIST")) {
        if (existsSync(filePath)) unlinkSync(filePath);
        renameSync(tempPath, filePath);
      } else {
        throw error;
      }
    }

    if (platform !== "win32") {
      try { chmodSync(filePath, 0o600); } catch { /* ignore */ }
    }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (existsSync(tempPath)) {
      try { unlinkSync(tempPath); } catch { /* ignore */ }
    }
  }
}

export class FlowStore {
  public readonly rootDir: string;
  private readonly platform: NodeJS.Platform;

  constructor(options: FlowStoreOptions = {}) {
    this.rootDir = resolveFlowsDir(options);
    this.platform = options.platform ?? process.platform;
  }

  private ensureRoot(): string {
    return assertSafeDir(this.rootDir, this.platform);
  }

  private flowFilePath(name: string): string {
    if (!isValidFlowName(name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
    }
    return path.join(this.ensureRoot(), `${name}.flow.json`);
  }

  private historyDir(name: string): string {
    if (!isValidFlowName(name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
    }
    const base = assertSafeDir(path.join(this.ensureRoot(), "history"), this.platform);
    return assertSafeDir(path.join(base, name), this.platform);
  }

  private patchesFilePath(name: string): string {
    if (!isValidFlowName(name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
    }
    const dir = assertSafeDir(path.join(this.ensureRoot(), "patches"), this.platform);
    return path.join(dir, `${name}.patches.json`);
  }

  private runsDir(): string {
    return assertSafeDir(path.join(this.ensureRoot(), "runs"), this.platform);
  }

  listFlows(): Array<{
    name: string;
    status: FlowIRv1["status"];
    revision: string;
    flowVersion: number;
    stepsCount: number;
    allowedOrigins: string[];
    updatedAt?: string;
    filePath: string;
  }> {
    if (!existsSync(this.rootDir)) return [];
    const root = this.ensureRoot();
    const entries = readdirSync(root).filter(f => f.endsWith(".flow.json")).sort();
    const result = [];
    for (const fileName of entries) {
      const name = fileName.slice(0, -".flow.json".length);
      if (!isValidFlowName(name)) continue;
      const fullPath = path.join(root, fileName);
      try {
        assertSafeExistingFile(fullPath);
        const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as FlowIRv1;
        result.push({
          name: parsed.name || name,
          status: parsed.status || "stable",
          revision: parsed.revision,
          flowVersion: parsed.flowVersion ?? 1,
          stepsCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
          allowedOrigins: Array.isArray(parsed.allowedOrigins) ? parsed.allowedOrigins : [],
          updatedAt: parsed.updatedAt,
          filePath: fullPath
        });
      } catch {
        // Skip unreadable or corrupted entries during listing
      }
    }
    return result;
  }

  getFlow(name: string): FlowIRv1 | null {
    const filePath = this.flowFilePath(name);
    if (!existsSync(filePath)) return null;
    assertSafeExistingFile(filePath);
    const raw = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
    const validated = validateFlow(raw);
    if (!validated.ok || !validated.flow) {
      const msg = validated.errors.map(e => `${e.path}: ${e.message}`).join("; ");
      throw Object.assign(new Error(`Flow "${name}" 校验失败：${msg}`), { code: "FLOW_SCHEMA_INVALID", errors: validated.errors });
    }
    return validated.flow;
  }

  saveFlow(
    candidate: Omit<FlowIRv1, "revision"> & { revision?: string },
    options: { expectedRevision?: string; createSnapshot?: boolean } = {}
  ): FlowIRv1 {
    const validated = validateFlow({ ...candidate, revision: candidate.revision || "sha256:pending" });
    if (!validated.ok || !validated.flow) {
      const msg = validated.errors.map(e => `${e.path}: ${e.message}`).join("; ");
      throw Object.assign(new Error(`拒绝保存无效 Flow：${msg}`), {
        code: validated.errors[0]?.code || "FLOW_SCHEMA_INVALID",
        errors: validated.errors
      });
    }

    const filePath = this.flowFilePath(validated.flow.name);
    const existing = existsSync(filePath) ? this.getFlow(validated.flow.name) : null;

    if (options.expectedRevision !== undefined) {
      const actualRevision = existing?.revision ?? null;
      if (actualRevision !== options.expectedRevision) {
        throw Object.assign(new Error(`Flow "${validated.flow.name}" 乐观锁版本不匹配，已被其他任务修改。`), {
          code: "FLOW_REVISION_CONFLICT"
        });
      }
    }

    const now = new Date().toISOString();
    const nextVersion = existing ? (existing.flowVersion ?? 1) + 1 : (validated.flow.flowVersion ?? 1);
    const prepared: FlowIRv1 = {
      ...validated.flow,
      flowVersion: nextVersion,
      createdAt: existing?.createdAt || validated.flow.createdAt || now,
      updatedAt: now,
      revision: "sha256:pending"
    };
    prepared.revision = computeFlowRevision(prepared);

    if (existing && options.createSnapshot !== false) {
      this.writeVersionSnapshot(existing);
    }

    atomicWritePrivateText(filePath, `${JSON.stringify(prepared, null, 2)}\n`, this.platform);
    // Always ensure the newly written version is also snapshotted so rollback to any version works
    this.writeVersionSnapshot(prepared);
    return prepared;
  }

  private writeVersionSnapshot(flow: FlowIRv1): string {
    const version = flow.flowVersion ?? 1;
    const shortHash = flow.revision.replace(/^sha256:/, "").slice(0, 12);
    const dir = this.historyDir(flow.name);
    const snapshotPath = path.join(dir, `v${version}-${shortHash}.flow.json`);
    if (!existsSync(snapshotPath)) {
      atomicWritePrivateText(snapshotPath, `${JSON.stringify(flow, null, 2)}\n`, this.platform);
    }
    return snapshotPath;
  }

  listVersions(name: string): FlowVersionSnapshotInfo[] {
    if (!isValidFlowName(name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
    }
    const dir = path.join(this.rootDir, "history", name);
    if (!existsSync(dir)) return [];
    const safeDir = assertSafeDir(dir, this.platform);
    const files = readdirSync(safeDir).filter(f => /^v\d+-[a-f0-9]+\.flow\.json$/i.test(f));
    const versions: FlowVersionSnapshotInfo[] = [];
    for (const fileName of files) {
      const fullPath = path.join(safeDir, fileName);
      try {
        assertSafeExistingFile(fullPath);
        const doc = JSON.parse(readFileSync(fullPath, "utf8")) as FlowIRv1;
        const match = /^v(\d+)-/.exec(fileName);
        versions.push({
          flowVersion: doc.flowVersion ?? (match ? Number(match[1]) : 1),
          revision: doc.revision,
          fileName,
          filePath: fullPath,
          savedAt: doc.updatedAt || doc.createdAt
        });
      } catch {
        // skip corrupt snapshot
      }
    }
    return versions.sort((a, b) => a.flowVersion - b.flowVersion);
  }

  getFlowVersion(name: string, targetVersion: number): FlowIRv1 | null {
    const match = this.listVersions(name).find(v => v.flowVersion === targetVersion);
    if (!match) return null;
    assertSafeExistingFile(match.filePath);
    const parsed = JSON.parse(readFileSync(match.filePath, "utf8")) as FlowIRv1;
    const validated = validateFlow(parsed);
    return validated.ok && validated.flow ? validated.flow : null;
  }

  rollbackFlow(name: string, toVersion: number): { flow: FlowIRv1; rolledBackFromVersion: number; restoredTargetVersion: number } {
    const current = this.getFlow(name);
    if (!current) {
      throw Object.assign(new Error(`未找到 Flow "${name}"。`), { code: "FLOW_NOT_FOUND" });
    }
    const snapshot = this.getFlowVersion(name, toVersion);
    if (!snapshot) {
      throw Object.assign(new Error(`未找到 Flow "${name}" 的历史版本 v${toVersion}。`), {
        code: "FLOW_VERSION_NOT_FOUND"
      });
    }
    const restored = this.saveFlow(
      {
        ...snapshot,
        status: "stable",
        metadata: {
          ...(snapshot.metadata || {}),
          rolledBackFromVersion: current.flowVersion ?? 1,
          restoredSourceVersion: toVersion
        }
      },
      { expectedRevision: current.revision, createSnapshot: true }
    );

    // Mark active canary patches against older revisions as superseded
    const patchStore = this.readPatchStore(name);
    let changed = false;
    for (const patch of patchStore.patches) {
      if (patch.status === "canary") {
        patch.status = "superseded";
        patch.updatedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed || patchStore.consecutiveHealFailures > 0) {
      patchStore.consecutiveHealFailures = 0;
      this.writePatchStore(patchStore);
    }

    return {
      flow: restored,
      rolledBackFromVersion: current.flowVersion ?? 1,
      restoredTargetVersion: toVersion
    };
  }

  readPatchStore(name: string): FlowPatchStoreFile {
    const filePath = this.patchesFilePath(name);
    if (!existsSync(filePath)) {
      return { version: 1, flowName: name, consecutiveHealFailures: 0, patches: [] };
    }
    assertSafeExistingFile(filePath);
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<FlowPatchStoreFile>;
    return {
      version: 1,
      flowName: name,
      consecutiveHealFailures: typeof parsed.consecutiveHealFailures === "number" ? parsed.consecutiveHealFailures : 0,
      patches: Array.isArray(parsed.patches) ? parsed.patches : []
    };
  }

  writePatchStore(data: FlowPatchStoreFile): void {
    const filePath = this.patchesFilePath(data.flowName);
    atomicWritePrivateText(filePath, `${JSON.stringify(data, null, 2)}\n`, this.platform);
  }

  listPatches(name: string): CanaryPatch[] {
    return this.readPatchStore(name).patches;
  }

  addCanaryPatch(input: {
    flowName: string;
    baseRevision: string;
    stepId: string;
    originalLocator?: FlowLocator;
    proposedLocator: FlowLocator;
    reason: string;
    requiredPasses?: number;
  }): CanaryPatch {
    const store = this.readPatchStore(input.flowName);
    const now = new Date().toISOString();
    const patch: CanaryPatch = {
      patchId: `patch_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      flowName: input.flowName,
      baseRevision: input.baseRevision,
      stepId: input.stepId,
      status: "canary",
      originalLocator: input.originalLocator,
      proposedLocator: input.proposedLocator,
      reason: input.reason,
      passCount: 1,
      requiredPasses: input.requiredPasses ?? FLOW_PATCH_REQUIRED_PASSES,
      createdAt: now,
      updatedAt: now
    };
    store.patches.push(patch);
    this.writePatchStore(store);
    return patch;
  }

  recordHealFailure(flowName: string): { consecutiveHealFailures: number; degraded: boolean } {
    const patchStore = this.readPatchStore(flowName);
    patchStore.consecutiveHealFailures += 1;
    this.writePatchStore(patchStore);
    if (patchStore.consecutiveHealFailures >= 3) {
      const flow = this.getFlow(flowName);
      if (flow && flow.status !== "degraded") {
        this.saveFlow({ ...flow, status: "degraded" }, { expectedRevision: flow.revision });
      }
      return { consecutiveHealFailures: patchStore.consecutiveHealFailures, degraded: true };
    }
    return { consecutiveHealFailures: patchStore.consecutiveHealFailures, degraded: false };
  }

  resetHealFailures(flowName: string): void {
    const patchStore = this.readPatchStore(flowName);
    if (patchStore.consecutiveHealFailures !== 0) {
      patchStore.consecutiveHealFailures = 0;
      this.writePatchStore(patchStore);
    }
  }

  approvePatch(flowName: string, patchId: string): { flow: FlowIRv1; patch: CanaryPatch } {
    const flow = this.getFlow(flowName);
    if (!flow) {
      throw Object.assign(new Error(`未找到 Flow "${flowName}"。`), { code: "FLOW_NOT_FOUND" });
    }
    const patchStore = this.readPatchStore(flowName);
    const patch = patchStore.patches.find(p => p.patchId === patchId);
    if (!patch) {
      throw Object.assign(new Error(`未找到补丁 "${patchId}"。`), { code: "FLOW_PATCH_NOT_FOUND" });
    }
    if (patch.status !== "canary") {
      throw Object.assign(new Error(`补丁 "${patchId}" 当前状态为 "${patch.status}"，无法审批合并。`), {
        code: "FLOW_PATCH_INVALID_STATE"
      });
    }

    const stepIndex = flow.steps.findIndex(s => s.id === patch.stepId);
    if (stepIndex < 0) {
      throw Object.assign(new Error(`Flow "${flowName}" 中已不存在步骤 "${patch.stepId}"。`), {
        code: "FLOW_STEP_NOT_FOUND"
      });
    }
    if (flow.steps[stepIndex].effect === "irreversible_critical") {
      throw Object.assign(new Error(`不可逆步骤 "${patch.stepId}" 禁止通过自愈补丁修改定位器。`), {
        code: "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN"
      });
    }

    const updatedSteps = flow.steps.map((step, idx) =>
      idx === stepIndex ? { ...step, locator: patch.proposedLocator } : step
    );
    const updatedFlow = this.saveFlow(
      { ...flow, status: "stable", steps: updatedSteps },
      { expectedRevision: flow.revision, createSnapshot: true }
    );

    const now = new Date().toISOString();
    patch.status = "approved";
    patch.approvedAt = now;
    patch.updatedAt = now;
    for (const other of patchStore.patches) {
      if (other.patchId !== patchId && other.stepId === patch.stepId && other.status === "canary") {
        other.status = "superseded";
        other.updatedAt = now;
      }
    }
    patchStore.consecutiveHealFailures = 0;
    this.writePatchStore(patchStore);
    return { flow: updatedFlow, patch };
  }

  saveReceipt(receipt: FlowRunReceipt, secretValuesToScrub: string[] = []): string {
    const safeRunId = receipt.runId.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safeRunId) {
      throw Object.assign(new Error("无效的 runId。"), { code: "FLOW_INVALID_RUN_ID" });
    }
    const scrubbed = redactSecretsDeep(receipt, secretValuesToScrub) as FlowRunReceipt;
    const serialized = `${JSON.stringify(scrubbed, null, 2)}\n`;

    // Final defense-in-depth check: never allow any known runtime secret value to reach disk
    for (const secret of secretValuesToScrub) {
      if (secret && secret.length >= 4 && serialized.includes(secret)) {
        throw Object.assign(new Error("安全拦截：回执内容中检测到未脱敏的运行时密钥，已中止落盘。"), {
          code: "FLOW_RECEIPT_SECRET_LEAK_BLOCKED"
        });
      }
    }

    const filePath = path.join(this.runsDir(), `${safeRunId}.receipt.json`);
    atomicWritePrivateText(filePath, serialized, this.platform);
    return filePath;
  }

  getReceipt(runId: string): FlowRunReceipt | null {
    const safeRunId = runId.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safeRunId) return null;
    const filePath = path.join(this.rootDir, "runs", `${safeRunId}.receipt.json`);
    if (!existsSync(filePath)) return null;
    assertSafeExistingFile(filePath);
    return JSON.parse(readFileSync(filePath, "utf8")) as FlowRunReceipt;
  }
}
