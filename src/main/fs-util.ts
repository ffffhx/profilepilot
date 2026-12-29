import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AccountSyncRecord,
  NativeProfileMetadata,
  StoredMigratedExtension,
  StoredProfile
} from "../shared/types";
import { ProfileManagerError } from "./profile-manager-error";
import { normalizeStoredBifrostProxy, normalizeStoredUpstreamProxy } from "./bifrost-proxy";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";

export const execFileAsync = promisify(execFile);

// ps 的 lstart 等列会跟随系统语言输出（中文环境下是“四  6/11 17:13:50 2026”），
// 而解析逻辑依赖英文格式，所以调用 ps 时统一强制 POSIX locale。
export const POSIX_LOCALE_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
export const APP_DATA_DIR_NAME = "ProfilePilot";
export const LEGACY_APP_DATA_DIR_NAME = "Codex Chrome Profile Manager";

export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const preferred = appDataDir(APP_DATA_DIR_NAME, env);
  const legacy = appDataDir(LEGACY_APP_DATA_DIR_NAME, env);
  if (existsSync(path.join(legacy, "profiles.json"))) {
    return legacy;
  }

  return preferred;
}

export function appDataDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const homeDir = resolveProfilePilotHomeDir(undefined, env);
  if (process.platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", name);
  }

  if (process.platform === "win32") {
    return path.join(env.APPDATA || homeDir, name);
  }

  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), makeSlug(name));
}

export function makeSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);

  return slug || "profile";
}

export function normalizeProfileName(nameInput: string): string {
  const name = String(nameInput || "").trim();
  if (!name || name.length > 80) {
    throw new ProfileManagerError("Profile 名称长度必须是 1-80 个字符。", "INVALID_PROFILE_NAME");
  }

  return name;
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isProcessGoneError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH";
}

export function normalizeProfile(profile: unknown): StoredProfile | null {
  if (!profile || typeof profile !== "object") {
    return null;
  }

  const candidate = profile as Partial<StoredProfile>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.dirName !== "string" ||
    !isSafePathSegment(candidate.dirName) ||
    typeof candidate.createdAt !== "string"
  ) {
    return null;
  }

  return {
    id: candidate.id,
    name: candidate.name,
    dirName: candidate.dirName,
    createdAt: candidate.createdAt,
    lastLaunchedAt: typeof candidate.lastLaunchedAt === "string" ? candidate.lastLaunchedAt : null,
    lastCdpPort:
      typeof candidate.lastCdpPort === "number" && Number.isInteger(candidate.lastCdpPort)
        ? candidate.lastCdpPort
        : null,
    fixedCdpPort:
      typeof candidate.fixedCdpPort === "number" && Number.isInteger(candidate.fixedCdpPort)
        ? candidate.fixedCdpPort
        : null,
    bifrostProxy: normalizeStoredBifrostProxy(candidate.bifrostProxy),
    upstreamProxy: normalizeStoredUpstreamProxy(candidate.upstreamProxy),
    directConnection: candidate.directConnection === true,
    clonedFromProfileId:
      typeof candidate.clonedFromProfileId === "string" && candidate.clonedFromProfileId
        ? candidate.clonedFromProfileId
        : null,
    projectTag:
      typeof candidate.projectTag === "string" && candidate.projectTag.trim() ? candidate.projectTag.trim() : null,
    agentAccessDisabled: candidate.agentAccessDisabled === true,
    ...(candidate.hideAutomation === true ? { hideAutomation: true } : {}),
    migratedExtensions: Array.isArray(candidate.migratedExtensions)
      ? candidate.migratedExtensions
          .map(normalizeStoredMigratedExtension)
          .filter((item): item is StoredMigratedExtension => Boolean(item))
      : []
  };
}

export function normalizeStoredMigratedExtension(extension: unknown): StoredMigratedExtension | null {
  if (!extension || typeof extension !== "object") {
    return null;
  }

  const candidate = extension as Partial<StoredMigratedExtension>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.sourceProfileId !== "string" ||
    typeof candidate.sourceExtensionId !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.version !== "string" ||
    typeof candidate.path !== "string" ||
    typeof candidate.migratedAt !== "string"
  ) {
    return null;
  }

  return {
    id: candidate.id,
    sourceProfileId: candidate.sourceProfileId,
    sourceExtensionId: candidate.sourceExtensionId,
    name: candidate.name,
    version: candidate.version,
    path: candidate.path,
    migratedAt: candidate.migratedAt,
    includeData: Boolean(candidate.includeData)
  };
}

export function stableJsonStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(",")}]`;
  }
  if (isRecord(value)) {
    const body = Object.keys(value)
      .sort((a, b) => a.localeCompare(b))
      .map((key) => `${JSON.stringify(key)}:${stableJsonStringify(value[key])}`)
      .join(",");
    return `{${body}}`;
  }
  if (value === undefined) {
    return "undefined";
  }

  return JSON.stringify(value) ?? "null";
}

export function getNestedValue(value: Record<string, unknown>, pathParts: string[]): unknown {
  let current: unknown = value;
  for (const pathPart of pathParts) {
    if (!isRecord(current) || !Object.prototype.hasOwnProperty.call(current, pathPart)) {
      return undefined;
    }
    current = current[pathPart];
  }

  return current;
}

export function stringArrayValue(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

export function moveStringToFront(values: string[], item: string): string[] {
  return uniqueStrings([item, ...values.filter((value) => value !== item)]);
}

export function cloneJsonValue(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

export function makePathSegment(value: string): string {
  return (
    value
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "item"
  );
}

export function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

const RETRYABLE_RENAME_ERROR_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_BACKOFF_MS = [15, 30, 45, 60] as const;

function isRetryableRenameError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return RETRYABLE_RENAME_ERROR_CODES.has(code);
}

export async function renameWithWindowsRetry(
  fromPath: string,
  toPath: string,
  backoffMs: readonly number[] = RENAME_RETRY_BACKOFF_MS
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(fromPath, toPath);
      return;
    } catch (error) {
      if (attempt >= backoffMs.length || !isRetryableRenameError(error)) {
        throw error;
      }
      await sleep(backoffMs[attempt]);
    }
  }
}

export async function writeTextFileAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let handle: fs.FileHandle | undefined;
  let renamed = false;
  try {
    handle = await fs.open(tmpPath, "w");
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithWindowsRetry(tmpPath, filePath);
    renamed = true;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (!renamed) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function writeJsonFileAtomic(filePath: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await writeTextFileAtomic(filePath, serialized);
}

export async function isSameFilesystemPath(pathA: string, pathB: string): Promise<boolean> {
  const [resolvedA, resolvedB] = await Promise.all([
    resolveComparablePath(pathA),
    resolveComparablePath(pathB)
  ]);
  return resolvedA === resolvedB;
}

export async function resolveComparablePath(filePath: string): Promise<string> {
  try {
    return await fs.realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function shouldCopyLocalExtensionPackagePath(sourceRootPath: string, candidatePath: string): boolean {
  const relativePath = path.relative(sourceRootPath, candidatePath);
  return !relativePath.split(path.sep).includes(".git");
}

export async function getAvailableDiskBytes(targetPath: string): Promise<number> {
  const probePath = await nearestExistingPath(targetPath);
  try {
    const stats = (await fs.statfs(probePath)) as { bavail: number | bigint; bsize: number | bigint };
    return Number(stats.bavail) * Number(stats.bsize);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProfileManagerError(`无法读取目标磁盘可用空间：${reason}`, "DISK_SPACE_CHECK_FAILED");
  }
}

export async function nearestExistingPath(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  while (!(await exists(current))) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

export function normalizeSafeRelativePath(relativePath: string): string {
  const normalized = path.normalize(relativePath);
  if (
    !normalized ||
    normalized === "." ||
    path.isAbsolute(normalized) ||
    normalized === ".." ||
    normalized.startsWith(`..${path.sep}`)
  ) {
    throw new ProfileManagerError("路径不安全，已停止操作。", "UNSAFE_PATH");
  }

  return normalized;
}

export function chromeProfileDirName(userDataPath: string, profilePath: string): string {
  const relativePath = path.relative(userDataPath, profilePath);
  if (!relativePath || relativePath === "." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return "Default";
  }

  return relativePath.split(path.sep).filter(Boolean)[0] || "Default";
}

export function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))];
}

export function normalizeNativeProfileMetadata(input: Record<string, unknown>): Record<string, NativeProfileMetadata> {
  return Object.fromEntries(
    Object.entries(input).map(([dirName, value]) => {
      const metadata = value && typeof value === "object" ? (value as Partial<NativeProfileMetadata>) : {};
      return [
        dirName,
        {
          lastLaunchedAt: typeof metadata.lastLaunchedAt === "string" ? metadata.lastLaunchedAt : null,
          name: typeof metadata.name === "string" && metadata.name.trim() ? metadata.name.trim() : null
        }
      ];
    })
  );
}

export function normalizeAccountSyncRecords(input: Record<string, unknown>): Record<string, AccountSyncRecord> {
  return Object.fromEntries(
    Object.entries(input)
      .map(([targetProfileId, value]) => {
        const record = value && typeof value === "object" ? (value as Partial<AccountSyncRecord>) : null;
        if (
          !record ||
          typeof record.sourceProfileId !== "string" ||
          typeof record.targetProfileId !== "string" ||
          typeof record.syncedAt !== "string"
        ) {
          return null;
        }

        const sourceFingerprints = normalizeAccountSyncSourceFingerprints(record.sourceFingerprints);
        return [
          targetProfileId,
          {
            sourceProfileId: record.sourceProfileId,
            targetProfileId: record.targetProfileId,
            syncedAt: record.syncedAt,
            copiedCount: typeof record.copiedCount === "number" ? record.copiedCount : 0,
            skippedCount: typeof record.skippedCount === "number" ? record.skippedCount : 0,
            launchedTarget: Boolean(record.launchedTarget),
            ...(sourceFingerprints ? { sourceFingerprints } : {})
          }
        ] as const;
      })
      .filter((entry): entry is readonly [string, AccountSyncRecord] => Boolean(entry))
  );
}

export function normalizeAccountSyncSourceFingerprints(input: unknown): Record<string, string | null> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }

  const entries = Object.entries(input as Record<string, unknown>)
    .map(([relativePath, fingerprint]) => {
      if (typeof fingerprint === "string" || fingerprint === null) {
        return [relativePath, fingerprint] as const;
      }
      return null;
    })
    .filter((entry): entry is readonly [string, string | null] => Boolean(entry));

  return entries.length ? Object.fromEntries(entries) : undefined;
}

// ---- 从 Chrome 数据（Local State / Preferences）读入的路径片段是不可信的，
// 必须防 ../、绝对路径等导致读/写/删到 Chrome 数据目录之外。 ----

export function isSafePathSegment(value: string): boolean {
  return (
    Boolean(value) &&
    !value.includes("\0") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    value !== "." &&
    value !== ".."
  );
}

export function assertSafePathSegment(value: string, label = "目录名"): string {
  if (typeof value !== "string" || !isSafePathSegment(value)) {
    throw new ProfileManagerError(`${label}包含非法路径片段，已拒绝操作。`, "UNSAFE_PATH");
  }
  return value;
}

// 把一个相对路径解析到 base 内；若是绝对路径或会逃出 base，返回 null。
export function resolveWithinBase(base: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative)) {
    return null;
  }
  const baseResolved = path.resolve(base);
  const resolved = path.resolve(baseResolved, relative);
  if (resolved !== baseResolved && !resolved.startsWith(baseResolved + path.sep)) {
    return null;
  }
  return resolved;
}

function isRealPathWithin(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

/**
 * Verifies that `targetPath` is lexically and physically contained within `rootDir`,
 * checking every path segment under `rootDir` with `lstat` + `realpath` so a symlink
 * (e.g. a symlinked `Default` or parent directory) can never escape `rootDir`.
 */
export async function assertPathContainedNoSymlink(
  rootDir: string,
  targetPath: string,
  options: { allowMissingTail?: boolean } = {}
): Promise<string> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep))
  ) {
    throw new ProfileManagerError("目标路径超出允许的 Profile 根目录，已拒绝操作。", "UNSAFE_PATH");
  }

  let rootReal: string;
  try {
    const rootLstat = await fs.lstat(resolvedRoot);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new ProfileManagerError("Profile 根目录是符号链接或非目录，已拒绝操作。", "UNSAFE_PATH");
    }
    rootReal = await fs.realpath(resolvedRoot);
  } catch (error) {
    if (error instanceof ProfileManagerError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && options.allowMissingTail) {
      return resolvedTarget;
    }
    throw new ProfileManagerError("无法验证 Profile 根目录安全性，已拒绝操作。", "UNSAFE_PATH");
  }

  const segments = relative ? relative.split(path.sep).filter(Boolean) : [];
  let current = resolvedRoot;
  for (const segment of segments) {
    if (!isSafePathSegment(segment)) {
      throw new ProfileManagerError("路径包含非法片段，已拒绝操作。", "UNSAFE_PATH");
    }
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && options.allowMissingTail) {
        return resolvedTarget;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new ProfileManagerError("检测到符号链接逃逸风险，已拒绝操作。", "UNSAFE_PATH");
    }
    const real = await fs.realpath(current);
    if (!isRealPathWithin(rootReal, real)) {
      throw new ProfileManagerError("检测到路径真实目标逃出 Profile 根目录，已拒绝操作。", "UNSAFE_PATH");
    }
  }

  return resolvedTarget;
}

export function compareNumbers(a: number, b: number): number {
  return a - b;
}

export function uniqueNumbers(values: number[]): number[] {
  return [...new Set(values)];
}

export function earlierIsoDate(current: string | null, next: string | null): string | null {
  if (!current) {
    return next;
  }
  if (!next) {
    return current;
  }

  return Date.parse(next) < Date.parse(current) ? next : current;
}
