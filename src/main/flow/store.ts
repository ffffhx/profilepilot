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
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import {
  type CanaryPatch,
  type CanaryPatchStatus,
  type FlowHealHistoryEntry,
  type FlowHealTier,
  type FlowRunReceipt,
  type FlowStepReceipt,
  type FlowSummary,
  type FlowVersionSnapshotInfo
} from "../../shared/flows";
import { resolveProfilePilotHomeDir } from "../profilepilot-home";
import {
  collectFlowRoutes,
  computeFlowRevision,
  detectSensitiveValue,
  isValidFlowName,
  validateFlow,
  type FlowIRv1,
  type FlowLocator,
  type FlowStep
} from "./schema";

export {
  type CanaryPatch,
  type CanaryPatchStatus,
  type FlowHealHistoryEntry,
  type FlowRunReceipt,
  type FlowStepReceipt,
  type FlowSummary,
  type FlowVersionSnapshotInfo
};

export const FLOW_FILE_MAX_BYTES = 512 * 1024;
export const FLOW_PATCH_REQUIRED_PASSES = 2;
const MAX_HEAL_HISTORY_ENTRIES = 200;

export interface FlowPatchStoreFile {
  version: 1;
  flowName: string;
  consecutiveHealFailures: number;
  patches: CanaryPatch[];
  healHistory?: FlowHealHistoryEntry[];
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

export function assertSafeDir(dirPath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(dirPath);
  if (!existsSync(resolved)) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  const info = lstatSync(resolved);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw Object.assign(new Error(`Flow 目录不能是软链接或非目录：${resolved}`), { code: "FLOW_STORAGE_UNSAFE" });
  }
  if (platform !== "win32") {
    try {
      chmodSync(resolved, 0o700);
    } catch {
      /* best effort on non-owner FS */
    }
  }
  return realpathSync(resolved);
}

export function assertSafeExistingFile(filePath: string): void {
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

export function atomicWritePrivateText(filePath: string, content: string, platform: NodeJS.Platform): void {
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
      try {
        chmodSync(tempPath, 0o600);
      } catch {
        /* ignore */
      }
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
      try {
        chmodSync(filePath, 0o600);
      } catch {
        /* ignore */
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        /* ignore */
      }
    }
  }
}

function updateStepLocatorRecursive(
  steps: FlowStep[],
  stepId: string,
  proposedLocator: FlowLocator
): { updated: FlowStep[]; found: FlowStep | null } {
  let found: FlowStep | null = null;
  const updated = steps.map(step => {
    if (step.id === stepId) {
      found = step;
      return { ...step, locator: proposedLocator };
    }
    if (step.op.kind === "branch") {
      const thenRes = updateStepLocatorRecursive(step.op.thenSteps, stepId, proposedLocator);
      if (thenRes.found) found = thenRes.found;
      let elseSteps = step.op.elseSteps;
      if (step.op.elseSteps) {
        const elseRes = updateStepLocatorRecursive(step.op.elseSteps, stepId, proposedLocator);
        if (elseRes.found) found = elseRes.found;
        elseSteps = elseRes.updated;
      }
      if (thenRes.found || (elseSteps && elseSteps !== step.op.elseSteps)) {
        return {
          ...step,
          op: {
            ...step.op,
            thenSteps: thenRes.updated,
            ...(elseSteps ? { elseSteps } : {})
          }
        };
      }
    }
    return step;
  });
  return { updated, found };
}

function mergeHealHistory(
  primary: FlowHealHistoryEntry[] = [],
  secondary: FlowHealHistoryEntry[] = []
): FlowHealHistoryEntry[] {
  const byId = new Map<string, FlowHealHistoryEntry>();
  for (const entry of secondary) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  for (const entry of primary) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  return Array.from(byId.values())
    .sort((a, b) => (b.timestamp || "").localeCompare(a.timestamp || ""))
    .slice(0, MAX_HEAL_HISTORY_ENTRIES);
}

export class FlowStore {
  public readonly rootDir: string;
  public readonly platform: NodeJS.Platform;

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

  private latestRunByFlowMap(): Map<string, FlowSummary["lastRun"]> {
    const map = new Map<string, NonNullable<FlowSummary["lastRun"]>>();
    const dir = path.join(this.rootDir, "runs");
    if (!existsSync(dir)) return map;
    try {
      const safeDir = assertSafeDir(dir, this.platform);
      const files = readdirSync(safeDir).filter(f => f.endsWith(".receipt.json"));
      for (const fileName of files) {
        const fullPath = path.join(safeDir, fileName);
        try {
          assertSafeExistingFile(fullPath);
          const rec = JSON.parse(readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "")) as FlowRunReceipt;
          if (!rec?.flowName || !rec.runId) continue;
          const finishedAt = rec.finishedAt || rec.startedAt || "";
          const prev = map.get(rec.flowName);
          if (!prev || finishedAt > prev.finishedAt) {
            map.set(rec.flowName, {
              runId: rec.runId,
              status: rec.status,
              finishedAt,
              durationMs: typeof rec.durationMs === "number" ? rec.durationMs : 0
            });
          }
        } catch {
          // ignore unreadable receipt
        }
      }
    } catch {
      // ignore runs dir read error
    }
    return map;
  }

  listFlows(): FlowSummary[] {
    if (!existsSync(this.rootDir)) return [];
    const root = this.ensureRoot();
    const entries = readdirSync(root)
      .filter(f => f.endsWith(".flow.json"))
      .sort();
    const latestRuns = this.latestRunByFlowMap();
    const result: FlowSummary[] = [];
    for (const fileName of entries) {
      const name = fileName.slice(0, -".flow.json".length);
      if (!isValidFlowName(name)) continue;
      const fullPath = path.join(root, fileName);
      try {
        assertSafeExistingFile(fullPath);
        const parsed = JSON.parse(readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "")) as FlowIRv1;
        const flowName = parsed.name || name;
        const patchFile = path.join(root, "patches", `${flowName}.patches.json`);
        let pendingPatchesCount = 0;
        let patchHistory: FlowHealHistoryEntry[] = [];
        if (existsSync(patchFile)) {
          try {
            assertSafeExistingFile(patchFile);
            const ps = JSON.parse(readFileSync(patchFile, "utf8").replace(/^\uFEFF/, "")) as Partial<FlowPatchStoreFile>;
            if (Array.isArray(ps.patches)) {
              pendingPatchesCount = ps.patches.filter(p => p.status === "canary").length;
            }
            if (Array.isArray(ps.healHistory)) {
              patchHistory = ps.healHistory;
            }
          } catch {
            // ignore corrupt patch file during listing
          }
        }
        const mergedHistory = mergeHealHistory(patchHistory, Array.isArray(parsed.healHistory) ? parsed.healHistory : []);
        const lastRun = latestRuns.get(flowName);
        result.push({
          name: flowName,
          ...(parsed.description ? { description: parsed.description } : {}),
          status: parsed.status || "stable",
          revision: parsed.revision,
          flowVersion: parsed.flowVersion ?? 1,
          stepsCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
          routes: collectFlowRoutes(parsed),
          allowedOrigins: Array.isArray(parsed.allowedOrigins) ? parsed.allowedOrigins : [],
          updatedAt: parsed.updatedAt,
          ...(lastRun ? { lastRun } : {}),
          healCount: mergedHistory.length,
          pendingPatchesCount,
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
    const nextVersion = existing ? (existing.flowVersion ?? 1) + 1 : validated.flow.flowVersion ?? 1;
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

  deleteFlow(name: string): boolean {
    if (!isValidFlowName(name)) {
      throw Object.assign(new Error(`无效的 Flow 名称：${name}`), { code: "FLOW_INVALID_NAME" });
    }
    if (!existsSync(this.rootDir)) return false;
    const root = this.ensureRoot();
    const filePath = path.join(root, `${name}.flow.json`);
    if (!existsSync(filePath)) return false;
    assertSafeExistingFile(filePath);
    unlinkSync(filePath);

    const patchFile = path.join(root, "patches", `${name}.patches.json`);
    if (existsSync(patchFile)) {
      assertSafeExistingFile(patchFile);
      unlinkSync(patchFile);
    }

    const histDir = path.join(root, "history", name);
    if (existsSync(histDir)) {
      const info = lstatSync(histDir);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        rmSync(histDir, { recursive: true, force: true });
      }
    }

    return true;
  }

  exportFlow(name: string, version?: number): { flow: FlowIRv1; json: string } {
    const flow = version !== undefined ? this.getFlowVersion(name, version) : this.getFlow(name);
    if (!flow) {
      if (version !== undefined) {
        throw Object.assign(new Error(`未找到 Flow "${name}" 的历史版本 v${version}。`), { code: "FLOW_VERSION_NOT_FOUND" });
      }
      throw Object.assign(new Error(`未找到 Flow "${name}"。`), { code: "FLOW_NOT_FOUND" });
    }
    return {
      flow,
      json: `${JSON.stringify(flow, null, 2)}\n`
    };
  }

  importFlow(
    rawJsonOrObj: string | unknown,
    options: { nameOverride?: string; overwrite?: boolean } = {}
  ): FlowIRv1 {
    let parsed: unknown;
    if (typeof rawJsonOrObj === "string") {
      try {
        parsed = JSON.parse(rawJsonOrObj.replace(/^\uFEFF/, ""));
      } catch (err) {
        throw Object.assign(new Error(`导入的 JSON 格式无效：${err instanceof Error ? err.message : String(err)}`), {
          code: "FLOW_SCHEMA_INVALID"
        });
      }
    } else {
      parsed = rawJsonOrObj;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Object.assign(new Error("导入内容必须是 Flow JSON 对象。"), { code: "FLOW_SCHEMA_INVALID" });
    }

    const candidate: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
    if (options.nameOverride && options.nameOverride.trim()) {
      candidate.name = options.nameOverride.trim();
    }

    const validated = validateFlow({ ...candidate, revision: (candidate.revision as string) || "sha256:pending" });
    if (!validated.ok || !validated.flow) {
      const msg = validated.errors.map(e => `${e.path}: ${e.message}`).join("; ");
      throw Object.assign(new Error(`导入 Flow 校验失败：${msg}`), {
        code: validated.errors[0]?.code || "FLOW_SCHEMA_INVALID",
        errors: validated.errors
      });
    }

    const filePath = this.flowFilePath(validated.flow.name);
    if (existsSync(filePath) && !options.overwrite) {
      throw Object.assign(new Error(`Flow "${validated.flow.name}" 已存在，如需覆盖请指定 overwrite / --overwrite。`), {
        code: "FLOW_ALREADY_EXISTS"
      });
    }

    return this.saveFlow(validated.flow);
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
        const doc = JSON.parse(readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "")) as FlowIRv1;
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
    const parsed = JSON.parse(readFileSync(match.filePath, "utf8").replace(/^\uFEFF/, "")) as FlowIRv1;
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
      return { version: 1, flowName: name, consecutiveHealFailures: 0, patches: [], healHistory: [] };
    }
    assertSafeExistingFile(filePath);
    const parsed = JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as Partial<FlowPatchStoreFile>;
    return {
      version: 1,
      flowName: name,
      consecutiveHealFailures: typeof parsed.consecutiveHealFailures === "number" ? parsed.consecutiveHealFailures : 0,
      patches: Array.isArray(parsed.patches) ? parsed.patches : [],
      healHistory: Array.isArray(parsed.healHistory) ? parsed.healHistory : []
    };
  }

  writePatchStore(data: FlowPatchStoreFile): void {
    const filePath = this.patchesFilePath(data.flowName);
    atomicWritePrivateText(filePath, `${JSON.stringify(data, null, 2)}\n`, this.platform);
  }

  listPatches(name: string): CanaryPatch[] {
    return this.readPatchStore(name).patches;
  }

  getHealHistory(name: string): FlowHealHistoryEntry[] {
    const patchHistory = this.readPatchStore(name).healHistory || [];
    let flowHistory: FlowHealHistoryEntry[] = [];
    try {
      const flow = this.getFlow(name);
      if (flow?.healHistory) flowHistory = flow.healHistory;
    } catch {
      // ignore if flow absent
    }
    return mergeHealHistory(patchHistory, flowHistory);
  }

  appendHealHistory(name: string, entry: FlowHealHistoryEntry): void {
    const patchStore = this.readPatchStore(name);
    patchStore.healHistory = mergeHealHistory([entry], patchStore.healHistory || []);
    this.writePatchStore(patchStore);
  }

  addCanaryPatch(input: {
    flowName: string;
    baseRevision: string;
    stepId: string;
    originalLocator?: FlowLocator;
    proposedLocator: FlowLocator;
    reason: string;
    tier?: FlowHealTier;
    confidence?: number;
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
      ...(input.tier ? { tier: input.tier } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      passCount: 1,
      requiredPasses: input.requiredPasses ?? FLOW_PATCH_REQUIRED_PASSES,
      createdAt: now,
      updatedAt: now
    };
    store.patches.push(patch);
    this.writePatchStore(store);
    return patch;
  }

  writeBackHealedLocator(
    flowName: string,
    stepId: string,
    proposedLocator: FlowLocator,
    entry: FlowHealHistoryEntry
  ): FlowIRv1 {
    const flow = this.getFlow(flowName);
    if (!flow) {
      throw Object.assign(new Error(`未找到 Flow "${flowName}"。`), { code: "FLOW_NOT_FOUND" });
    }
    const { updated, found } = updateStepLocatorRecursive(flow.steps, stepId, proposedLocator);
    if (!found) {
      throw Object.assign(new Error(`Flow "${flowName}" 中已不存在步骤 "${stepId}"。`), {
        code: "FLOW_STEP_NOT_FOUND"
      });
    }
    if (found.effect === "irreversible_critical") {
      throw Object.assign(new Error(`不可逆步骤 "${stepId}" 禁止通过自愈修改定位器。`), {
        code: "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN"
      });
    }

    const writtenEntry: FlowHealHistoryEntry = { ...entry, writtenBack: true };
    const nextHealHistory = mergeHealHistory([writtenEntry], flow.healHistory || []);
    const updatedFlow = this.saveFlow(
      { ...flow, status: "stable", steps: updated, healHistory: nextHealHistory },
      { expectedRevision: flow.revision, createSnapshot: true }
    );

    this.appendHealHistory(flowName, writtenEntry);
    return updatedFlow;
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

    const { updated: updatedSteps, found } = updateStepLocatorRecursive(flow.steps, patch.stepId, patch.proposedLocator);
    if (!found) {
      throw Object.assign(new Error(`Flow "${flowName}" 中已不存在步骤 "${patch.stepId}"。`), {
        code: "FLOW_STEP_NOT_FOUND"
      });
    }
    if (found.effect === "irreversible_critical") {
      throw Object.assign(new Error(`不可逆步骤 "${patch.stepId}" 禁止通过自愈补丁修改定位器。`), {
        code: "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN"
      });
    }

    const now = new Date().toISOString();
    const healEntry: FlowHealHistoryEntry = {
      id: `heal_approve_${patch.patchId}`,
      timestamp: now,
      runId: "approval",
      stepId: patch.stepId,
      route: found.route,
      tier: patch.tier || "resolver",
      confidence: patch.confidence ?? 0.9,
      ...(patch.originalLocator ? { previousLocator: patch.originalLocator } : {}),
      healedLocator: patch.proposedLocator,
      reason: patch.reason,
      writtenBack: true,
      patchId: patch.patchId
    };

    const nextHealHistory = mergeHealHistory([healEntry], flow.healHistory || []);
    const updatedFlow = this.saveFlow(
      { ...flow, status: "stable", steps: updatedSteps, healHistory: nextHealHistory },
      { expectedRevision: flow.revision, createSnapshot: true }
    );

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
    patchStore.healHistory = mergeHealHistory([healEntry], patchStore.healHistory || []);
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
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, "")) as FlowRunReceipt;
  }

  listReceipts(flowName?: string, limit = 20): FlowRunReceipt[] {
    const dir = path.join(this.rootDir, "runs");
    if (!existsSync(dir)) return [];
    const safeDir = assertSafeDir(dir, this.platform);
    const files = readdirSync(safeDir).filter(f => f.endsWith(".receipt.json"));
    const receipts: FlowRunReceipt[] = [];
    for (const fileName of files) {
      const fullPath = path.join(safeDir, fileName);
      try {
        assertSafeExistingFile(fullPath);
        const rec = JSON.parse(readFileSync(fullPath, "utf8").replace(/^\uFEFF/, "")) as FlowRunReceipt;
        if (flowName && rec.flowName !== flowName) continue;
        receipts.push(rec);
      } catch {
        // skip corrupt receipt
      }
    }
    receipts.sort((a, b) => (b.finishedAt || b.startedAt || "").localeCompare(a.finishedAt || a.startedAt || ""));
    return receipts.slice(0, Math.max(1, limit));
  }
}
