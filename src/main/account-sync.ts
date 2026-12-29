import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import type {
  AccountSyncDiffItem,
  AccountSyncDiffResult,
  AccountSyncRecord,
  OperationPauseSignal
} from "../shared/types";
import { collectCopyStats, copyPathWithProgress, formatByteSize, formatCopyRemainingTime, formatDuration, preserveTimestamps, throwIfAborted, waitIfPaused } from "./fs-copy";
import { assertPathContainedNoSymlink, cloneJsonValue, exists, getAvailableDiskBytes, isRecord, moveStringToFront, normalizeSafeRelativePath, readJsonFile, sleep, stableJsonStringify, stringArrayValue, uniqueStrings, writeJsonFileAtomic } from "./fs-util";
import { ACCOUNT_SYNC_DISK_SPACE_BUFFER_RATIO, ACCOUNT_SYNC_DISK_SPACE_MAX_BUFFER_BYTES, ACCOUNT_SYNC_DISK_SPACE_MIN_BUFFER_BYTES, ACCOUNT_SYNC_PARTIAL_SUFFIX, ACCOUNT_SYNC_PREFERENCE_FILES, ACCOUNT_SYNC_PREVIOUS_SUFFIX, ACCOUNT_SYNC_WORK_PREFIX, AccountSyncCopyPlan, AccountSyncDataLocation, AccountSyncExtensionPreferencesSnapshot, AccountSyncPathSpec, ChromeLocalState, CopyStats, JsonPropertySnapshot } from "./internal-types";
import { ProfileManagerError } from "./profile-manager-error";

export async function inspectAccountSyncPathDiff(
  sourceLocation: AccountSyncDataLocation,
  targetLocation: AccountSyncDataLocation,
  spec: AccountSyncPathSpec
): Promise<AccountSyncDiffItem> {
  const sourcePath = path.join(sourceLocation.profilePath, spec.relativePath);
  const targetPath = path.join(targetLocation.profilePath, normalizeSafeRelativePath(spec.relativePath));
  const [sourceFingerprint, targetFingerprint] = await Promise.all([
    pathMetadataFingerprint(sourcePath, (candidatePath) => shouldCopyAccountSyncPathEntry(sourcePath, candidatePath)),
    pathMetadataFingerprint(targetPath, (candidatePath) => shouldCopyAccountSyncPathEntry(targetPath, candidatePath))
  ]);

  if (!sourceFingerprint) {
    return accountSyncDiffItem(spec.label, spec.relativePath, "source_missing");
  }
  if (!targetFingerprint) {
    return accountSyncDiffItem(spec.label, spec.relativePath, "target_missing");
  }

  return accountSyncDiffItem(spec.label, spec.relativePath, sourceFingerprint === targetFingerprint ? "same" : "changed");
}

export async function inspectAccountLocalStateDiff(
  sourceLocation: AccountSyncDataLocation,
  targetLocation: AccountSyncDataLocation
): Promise<AccountSyncDiffItem> {
  const sourceLocalStatePath = path.join(sourceLocation.userDataPath, "Local State");
  const targetLocalStatePath = path.join(targetLocation.userDataPath, "Local State");
  const sourceLocalState = await readJsonFile<ChromeLocalState>(sourceLocalStatePath);
  if (!sourceLocalState) {
    return accountSyncDiffItem("浏览器账号状态", "Local State", "source_missing");
  }

  const sourceInfo = localStateProfileInfo(sourceLocalState, sourceLocation.profileDirName);
  if (!sourceInfo) {
    return accountSyncDiffItem("浏览器账号状态", "Local State", "source_missing");
  }

  const targetExists = await exists(targetLocalStatePath);
  const targetLocalState = (await readJsonFile<ChromeLocalState>(targetLocalStatePath)) || {};
  const targetProfile = targetLocalState.profile;
  const targetInfoCache = isRecord(targetProfile?.info_cache) ? targetProfile.info_cache : {};
  const targetInfo = isRecord(targetInfoCache[targetLocation.profileDirName])
    ? (targetInfoCache[targetLocation.profileDirName] as Record<string, unknown>)
    : {};
  if (!hasAccountLocalStateValues(sourceInfo) && !hasAccountLocalStateValues(targetInfo)) {
    return accountSyncDiffItem("浏览器账号状态", "Local State", "source_missing");
  }

  const simulatedTarget = cloneJsonValue(targetLocalState) as ChromeLocalState;
  const simulatedProfile = ensureLocalStateProfile(simulatedTarget);
  const simulatedInfoCache = ensureLocalStateInfoCache(simulatedProfile);
  const existingTargetInfo = isRecord(simulatedInfoCache[targetLocation.profileDirName])
    ? simulatedInfoCache[targetLocation.profileDirName]
    : {};
  simulatedInfoCache[targetLocation.profileDirName] = mergeLocalStateProfileAccountInfo(sourceInfo, existingTargetInfo);
  simulatedProfile.last_used = targetLocation.profileDirName;
  simulatedProfile.last_active_profiles = moveStringToFront(
    stringArrayValue(simulatedProfile.last_active_profiles),
    targetLocation.profileDirName
  );
  simulatedProfile.profiles_order = moveStringToFront(
    uniqueStrings([...stringArrayValue(simulatedProfile.profiles_order), ...Object.keys(simulatedInfoCache)]),
    targetLocation.profileDirName
  );

  if (stableJsonStringify(simulatedTarget) === stableJsonStringify(targetLocalState)) {
    return accountSyncDiffItem("浏览器账号状态", "Local State", "same");
  }

  return accountSyncDiffItem("浏览器账号状态", "Local State", targetExists ? "changed" : "target_missing");
}

export function accountSyncDiffItem(
  label: string,
  relativePath: string,
  status: AccountSyncDiffItem["status"]
): AccountSyncDiffItem {
  return {
    label,
    relativePath,
    status,
    reason: accountSyncDiffReason(status)
  };
}

export function accountSyncDiffReason(status: AccountSyncDiffItem["status"]): string {
  switch (status) {
    case "changed":
      return "源和目标不同，本次会同步";
    case "same":
      return "已一致，本次无需同步";
    case "target_missing":
      return "目标缺少，本次会同步";
    case "source_missing":
    default:
      return "源 Profile 中没有生成，本次无需同步";
  }
}

export function summarizeAccountSyncDiff(items: AccountSyncDiffItem[]): AccountSyncDiffResult["summary"] {
  const changedCount = items.filter((item) => item.status === "changed").length;
  const targetMissingCount = items.filter((item) => item.status === "target_missing").length;
  return {
    changedCount,
    sameCount: items.filter((item) => item.status === "same").length,
    sourceMissingCount: items.filter((item) => item.status === "source_missing").length,
    targetMissingCount,
    syncableCount: changedCount + targetMissingCount
  };
}

export async function applyAccountSyncRecordBaseline(
  items: AccountSyncDiffItem[],
  sourceLocation: AccountSyncDataLocation,
  record: AccountSyncRecord
): Promise<AccountSyncDiffItem[]> {
  return Promise.all(
    items.map(async (item) => {
      if (item.status !== "changed") {
        return item;
      }

      const currentFingerprint = await accountSyncSourceFingerprint(sourceLocation, item.relativePath);
      const recordedFingerprint = record.sourceFingerprints?.[item.relativePath];
      if (recordedFingerprint !== undefined) {
        if (currentFingerprint === recordedFingerprint) {
          return accountSyncBaselineSameItem(item);
        }
        return item;
      }

      if (!(await accountSyncSourcePathChangedAfterRecord(sourceLocation, item.relativePath, record))) {
        return accountSyncBaselineSameItem(item);
      }

      return item;
    })
  );
}

export function accountSyncBaselineSameItem(item: AccountSyncDiffItem): AccountSyncDiffItem {
  return {
    ...item,
    status: "same",
    reason: "上次同步后源 Profile 没有新变化，本次无需同步"
  };
}

export function shouldApplyAccountDiffItem(item: AccountSyncDiffItem | null, onlyChanged: boolean): boolean {
  if (!item || item.status === "source_missing") {
    return false;
  }

  return !onlyChanged || item.status !== "same";
}

export function hasAccountLocalStateValues(info: Record<string, unknown>): boolean {
  return Object.keys(info).some(isAccountLocalStateProfileInfoKey);
}

export async function pathMetadataFingerprint(
  filePath: string,
  shouldInclude: (candidatePath: string) => boolean = () => true
): Promise<string | null> {
  if (!(await exists(filePath)) || !shouldInclude(filePath)) {
    return null;
  }

  const hash = createHash("sha256");
  await appendPathMetadataFingerprint(hash, filePath, filePath, shouldInclude);
  return hash.digest("hex");
}

export async function appendPathMetadataFingerprint(
  hash: ReturnType<typeof createHash>,
  rootPath: string,
  filePath: string,
  shouldInclude: (candidatePath: string) => boolean
): Promise<void> {
  if (!shouldInclude(filePath)) {
    return;
  }

  const stat = await fs.lstat(filePath);
  const relativePath = path.relative(rootPath, filePath) || ".";
  if (stat.isDirectory()) {
    hash.update(`dir:${relativePath}\n`);
    const children = (await fs.readdir(filePath)).sort((a, b) => a.localeCompare(b));
    for (const child of children) {
      await appendPathMetadataFingerprint(hash, rootPath, path.join(filePath, child), shouldInclude);
    }
    return;
  }

  if (stat.isSymbolicLink()) {
    const linkTarget = await fs.readlink(filePath);
    hash.update(`symlink:${relativePath}:${linkTarget}\n`);
    return;
  }

  hash.update(`file:${relativePath}:${stat.size}:${Math.trunc(stat.mtimeMs)}\n`);
}

export async function snapshotAccountSyncSourceFingerprints(
  sourceLocation: AccountSyncDataLocation
): Promise<Record<string, string | null>> {
  const relativePaths = uniqueStrings([...accountSyncCopySpecs().map((spec) => spec.relativePath), "Local State"]);
  const entries = await Promise.all(
    relativePaths.map(async (relativePath) => [relativePath, await accountSyncSourceFingerprint(sourceLocation, relativePath)] as const)
  );

  return Object.fromEntries(entries);
}

export async function accountSyncSourceFingerprint(
  sourceLocation: AccountSyncDataLocation,
  relativePath: string
): Promise<string | null> {
  const sourcePath = accountSyncSourcePath(sourceLocation, relativePath);
  return pathMetadataFingerprint(sourcePath, (candidatePath) => shouldCopyAccountSyncPathEntry(sourcePath, candidatePath));
}

export async function accountSyncSourcePathChangedAfterRecord(
  sourceLocation: AccountSyncDataLocation,
  relativePath: string,
  record: AccountSyncRecord
): Promise<boolean> {
  const recordTime = Date.parse(record.syncedAt);
  if (!Number.isFinite(recordTime)) {
    return true;
  }

  const sourcePath = accountSyncSourcePath(sourceLocation, relativePath);
  const latestMtime = await latestPathMtimeMs(
    sourcePath,
    (candidatePath) => shouldCopyAccountSyncPathEntry(sourcePath, candidatePath)
  );
  return latestMtime === null || latestMtime > recordTime + 1000;
}

export function accountSyncSourcePath(sourceLocation: AccountSyncDataLocation, relativePath: string): string {
  if (relativePath === "Local State") {
    return path.join(sourceLocation.userDataPath, "Local State");
  }

  return path.join(sourceLocation.profilePath, normalizeSafeRelativePath(relativePath));
}

export async function latestPathMtimeMs(
  filePath: string,
  shouldInclude: (candidatePath: string) => boolean = () => true
): Promise<number | null> {
  if (!(await exists(filePath)) || !shouldInclude(filePath)) {
    return null;
  }

  const stat = await fs.lstat(filePath);
  let latest = stat.mtimeMs;
  if (!stat.isDirectory()) {
    return latest;
  }

  const children = await fs.readdir(filePath);
  for (const child of children) {
    const childMtime = await latestPathMtimeMs(path.join(filePath, child), shouldInclude);
    if (childMtime !== null && childMtime > latest) {
      latest = childMtime;
    }
  }

  return latest;
}

export function isAccountSyncComparablePath(candidatePath: string): boolean {
  const name = path.basename(candidatePath);
  return name !== "LOCK" && !isSqliteSharedMemoryArtifactName(name) && !isAccountSyncWorkArtifactName(name);
}

export function isSqliteSharedMemoryArtifactName(name: string): boolean {
  return name.toLowerCase().endsWith("-shm");
}

export function accountSyncCopySpecs(): AccountSyncPathSpec[] {
  return [
    { label: "Google Profile Picture", relativePath: "Google Profile Picture.png" },
    { label: "书签", relativePath: "Bookmarks" },
    { label: "书签备份", relativePath: "Bookmarks.bak" },
    { label: "历史记录和下载记录", relativePath: "History" },
    { label: "历史记录和下载记录 journal", relativePath: "History-journal" },
    { label: "历史记录和下载记录 WAL", relativePath: "History-wal" },
    { label: "下载服务数据", relativePath: "Download Service" },
    { label: "浏览器设置和主题", relativePath: "Preferences" },
    { label: "受保护浏览器设置", relativePath: "Secure Preferences" },
    { label: "快捷方式", relativePath: "Shortcuts" },
    { label: "快捷方式 journal", relativePath: "Shortcuts-journal" },
    { label: "快捷方式 WAL", relativePath: "Shortcuts-wal" },
    { label: "常用网站", relativePath: "Top Sites" },
    { label: "常用网站 journal", relativePath: "Top Sites-journal" },
    { label: "常用网站 WAL", relativePath: "Top Sites-wal" },
    { label: "网站图标", relativePath: "Favicons" },
    { label: "网站图标 journal", relativePath: "Favicons-journal" },
    { label: "网站图标 WAL", relativePath: "Favicons-wal" },
    { label: "Cookies", relativePath: "Cookies" },
    { label: "Cookies journal", relativePath: "Cookies-journal" },
    { label: "Cookies WAL", relativePath: "Cookies-wal" },
    { label: "Network Cookies", relativePath: path.join("Network", "Cookies") },
    { label: "Network Cookies journal", relativePath: path.join("Network", "Cookies-journal") },
    { label: "Network Cookies WAL", relativePath: path.join("Network", "Cookies-wal") },
    { label: "Local Storage", relativePath: "Local Storage" },
    { label: "Session Storage", relativePath: "Session Storage" },
    { label: "IndexedDB", relativePath: "IndexedDB" },
    { label: "Storage", relativePath: "Storage" },
    { label: "File System", relativePath: "File System" },
    { label: "Service Worker", relativePath: "Service Worker" },
    { label: "WebStorage", relativePath: "WebStorage" },
    { label: "Databases", relativePath: "databases" },
    { label: "Web Data", relativePath: "Web Data" },
    { label: "Web Data journal", relativePath: "Web Data-journal" },
    { label: "Web Data WAL", relativePath: "Web Data-wal" },
    { label: "Account Web Data", relativePath: "Account Web Data" },
    { label: "Account Web Data journal", relativePath: "Account Web Data-journal" },
    { label: "Account Web Data WAL", relativePath: "Account Web Data-wal" },
    { label: "Accounts", relativePath: "Accounts" },
    { label: "Sync Data", relativePath: "Sync Data" },
    { label: "Sync App Settings", relativePath: "Sync App Settings" },
    { label: "Trusted Vault", relativePath: "trusted_vault.pb" },
    { label: "Trust Tokens", relativePath: "Trust Tokens" },
    { label: "Trust Tokens journal", relativePath: "Trust Tokens-journal" },
    { label: "DIPS", relativePath: "DIPS" },
    { label: "DIPS WAL", relativePath: "DIPS-wal" },
    { label: "SharedStorage", relativePath: "SharedStorage" },
    { label: "SharedStorage WAL", relativePath: "SharedStorage-wal" },
    { label: "GCM Store", relativePath: "GCM Store" },
    { label: "Network Persistent State", relativePath: "Network Persistent State" },
    { label: "Transport Security", relativePath: "TransportSecurity" }
  ];
}

export async function existingAccountSyncSpecs(profilePath: string): Promise<AccountSyncPathSpec[]> {
  const specs = accountSyncCopySpecs();
  const existing = await Promise.all(
    specs.map(async (spec): Promise<AccountSyncPathSpec | null> => ((await exists(path.join(profilePath, spec.relativePath))) ? spec : null))
  );

  return existing.filter((spec): spec is AccountSyncPathSpec => Boolean(spec));
}

export async function accountSyncDataScore(profilePath: string): Promise<number> {
  const markers = [
    "Preferences",
    "Cookies",
    path.join("Network", "Cookies"),
    "Local Storage",
    "Account Web Data",
    "Accounts",
    "Sync Data"
  ];
  const existing = await Promise.all(markers.map((marker) => exists(path.join(profilePath, marker))));
  return existing.filter(Boolean).length;
}

export async function mergeAccountLocalStateValues(
  sourceLocation: AccountSyncDataLocation,
  targetLocation: AccountSyncDataLocation
): Promise<boolean> {
  const sourceLocalStatePath = path.join(sourceLocation.userDataPath, "Local State");
  const targetLocalStatePath = path.join(targetLocation.userDataPath, "Local State");
  await assertPathContainedNoSymlink(targetLocation.userDataPath, targetLocalStatePath, { allowMissingTail: true });
  const sourceLocalState = await readJsonFile<ChromeLocalState>(sourceLocalStatePath);
  if (!sourceLocalState) {
    return false;
  }

  const sourceInfo = localStateProfileInfo(sourceLocalState, sourceLocation.profileDirName);
  if (!sourceInfo) {
    return false;
  }

  const targetLocalState = (await readJsonFile<ChromeLocalState>(targetLocalStatePath)) || {};
  const before = JSON.stringify(targetLocalState);
  const targetProfile = ensureLocalStateProfile(targetLocalState);
  const targetInfoCache = ensureLocalStateInfoCache(targetProfile);
  const targetDirName = targetLocation.profileDirName;
  const existingTargetInfo = isRecord(targetInfoCache[targetDirName]) ? targetInfoCache[targetDirName] : {};

  targetInfoCache[targetDirName] = mergeLocalStateProfileAccountInfo(sourceInfo, existingTargetInfo);
  targetProfile.last_used = targetDirName;
  targetProfile.last_active_profiles = moveStringToFront(stringArrayValue(targetProfile.last_active_profiles), targetDirName);
  targetProfile.profiles_order = moveStringToFront(
    uniqueStrings([...stringArrayValue(targetProfile.profiles_order), ...Object.keys(targetInfoCache)]),
    targetDirName
  );

  if (JSON.stringify(targetLocalState) === before) {
    return false;
  }

  await writeJsonFileAtomic(targetLocalStatePath, targetLocalState);
  return true;
}

// Windows 下只有 ProfilePilot 隔离 Profile 之间才复用这个旧版 DPAPI 密钥。
// 原生 Chrome 的 app_bound_encrypted_key 与默认 user-data-dir 绑定，不能复制到自定义目录。
export async function copyWindowsLegacyOsCryptKey(
  sourceLocation: AccountSyncDataLocation,
  targetLocation: AccountSyncDataLocation
): Promise<boolean> {
  const sourceLocalStatePath = path.join(sourceLocation.userDataPath, "Local State");
  const targetLocalStatePath = path.join(targetLocation.userDataPath, "Local State");
  const sourceLocalState = await readJsonFile<ChromeLocalState>(sourceLocalStatePath);
  const encryptedKey = sourceLocalState?.os_crypt?.encrypted_key;
  if (typeof encryptedKey !== "string" || !encryptedKey) {
    return false;
  }

  const targetLocalState = (await readJsonFile<ChromeLocalState>(targetLocalStatePath)) || {};
  const targetOsCrypt = isRecord(targetLocalState.os_crypt) ? targetLocalState.os_crypt : {};
  if (targetOsCrypt.encrypted_key === encryptedKey) {
    return false;
  }

  targetOsCrypt.encrypted_key = encryptedKey;
  targetLocalState.os_crypt = targetOsCrypt;
  await writeJsonFileAtomic(targetLocalStatePath, targetLocalState);
  return true;
}

export function localStateProfileInfo(localState: ChromeLocalState, dirName: string): Record<string, unknown> | null {
  const infoCache = localState.profile?.info_cache;
  if (!isRecord(infoCache)) {
    return null;
  }

  const directInfo = infoCache[dirName];
  if (isRecord(directInfo)) {
    return directInfo;
  }

  const defaultInfo = infoCache.Default;
  return isRecord(defaultInfo) ? defaultInfo : null;
}

export function ensureLocalStateProfile(localState: ChromeLocalState): NonNullable<ChromeLocalState["profile"]> {
  if (!isRecord(localState.profile)) {
    localState.profile = {};
  }

  return localState.profile;
}

export function ensureLocalStateInfoCache(
  profile: NonNullable<ChromeLocalState["profile"]>
): NonNullable<NonNullable<ChromeLocalState["profile"]>["info_cache"]> {
  if (!isRecord(profile.info_cache)) {
    profile.info_cache = {};
  }

  return profile.info_cache;
}

export function mergeLocalStateProfileAccountInfo(
  sourceInfo: Record<string, unknown>,
  targetInfo: Record<string, unknown>
): Record<string, unknown> {
  const next = cloneJsonValue(targetInfo) as Record<string, unknown>;

  for (const key of Object.keys(next)) {
    if (isAccountLocalStateProfileInfoKey(key) && !Object.prototype.hasOwnProperty.call(sourceInfo, key)) {
      delete next[key];
    }
  }

  for (const [key, value] of Object.entries(sourceInfo)) {
    if (isAccountLocalStateProfileInfoKey(key)) {
      next[key] = cloneJsonValue(value);
    }
  }

  return next;
}

export function isAccountLocalStateProfileInfoKey(key: string): boolean {
  return (
    [
      "account_id",
      "account_name",
      "avatar_icon",
      "enterprise_label",
      "force_signin_profile_locked",
      "hosted_domain",
      "is_consented_primary_account",
      "is_managed",
      "is_using_default_avatar",
      "is_using_default_name",
      "managed_user_id",
      "name",
      "user_accepted_account_management",
      "user_name"
    ].includes(key) ||
    key.startsWith("gaia_") ||
    key.startsWith("signin.") ||
    key.startsWith("last_downloaded_gaia_picture_url")
  );
}

export async function snapshotAccountSyncExtensionPreferences(
  profilePath: string
): Promise<AccountSyncExtensionPreferencesSnapshot> {
  const entries = await Promise.all(
    ACCOUNT_SYNC_PREFERENCE_FILES.map(async (fileName) => {
      const preferences = (await readJsonFile<Record<string, unknown>>(path.join(profilePath, fileName))) || {};
      return [
        fileName,
        {
          extensions: snapshotJsonProperty(preferences, ["extensions"]),
          protectedExtensions: snapshotJsonProperty(preferences, ["protection", "macs", "extensions"])
        }
      ] as const;
    })
  );

  return Object.fromEntries(entries) as AccountSyncExtensionPreferencesSnapshot;
}

export async function restoreAccountSyncExtensionPreferences(
  profilePath: string,
  snapshot: AccountSyncExtensionPreferencesSnapshot
): Promise<boolean> {
  let changedAny = false;

  for (const fileName of ACCOUNT_SYNC_PREFERENCE_FILES) {
    const filePath = path.join(profilePath, fileName);
    const preferences = await readJsonFile<Record<string, unknown>>(filePath);
    if (!preferences) {
      continue;
    }

    const before = JSON.stringify(preferences);
    restoreJsonProperty(preferences, ["extensions"], snapshot[fileName].extensions);
    restoreJsonProperty(preferences, ["protection", "macs", "extensions"], snapshot[fileName].protectedExtensions);

    if (JSON.stringify(preferences) !== before) {
      await writeJsonFileAtomic(filePath, preferences);
      changedAny = true;
    }
  }

  return changedAny;
}

// Prepare each Preferences file before it can become the live target. A crash
// or cancellation between files then leaves target extension settings intact;
// correctness no longer depends on a final in-memory rollback step.
export async function prepareAccountSyncPreferences(
  stagingPath: string,
  relativePath: string,
  snapshot: AccountSyncExtensionPreferencesSnapshot
): Promise<void> {
  if (relativePath !== "Preferences" && relativePath !== "Secure Preferences") return;
  const preferences: unknown = JSON.parse(await fs.readFile(stagingPath, "utf8"));
  if (!isRecord(preferences)) {
    throw new ProfileManagerError(`源 ${relativePath} 不是有效的浏览器设置，目标文件保持不变。`, "INVALID_ACCOUNT_SYNC_PREFERENCES");
  }
  const saved = snapshot[relativePath];
  restoreJsonProperty(preferences, ["extensions"], saved.extensions);
  restoreJsonProperty(preferences, ["protection", "macs", "extensions"], saved.protectedExtensions);
  await fs.writeFile(stagingPath, `${JSON.stringify(preferences, null, 2)}\n`, "utf8");
}

export function snapshotJsonProperty(root: Record<string, unknown>, pathParts: string[]): JsonPropertySnapshot {
  const parent = getJsonPropertyParent(root, pathParts, false);
  const key = pathParts[pathParts.length - 1];
  if (!parent || !(key in parent)) {
    return { exists: false, value: null };
  }

  return { exists: true, value: cloneJsonValue(parent[key]) };
}

export function restoreJsonProperty(
  root: Record<string, unknown>,
  pathParts: string[],
  snapshot: JsonPropertySnapshot
): void {
  const key = pathParts[pathParts.length - 1];
  if (snapshot.exists) {
    const parent = getJsonPropertyParent(root, pathParts, true);
    if (parent) {
      parent[key] = cloneJsonValue(snapshot.value);
    }
    return;
  }

  const parent = getJsonPropertyParent(root, pathParts, false);
  if (parent && key in parent) {
    delete parent[key];
  }
}

export function getJsonPropertyParent(
  root: Record<string, unknown>,
  pathParts: string[],
  create: boolean
): Record<string, unknown> | null {
  let current: Record<string, unknown> = root;

  for (const pathPart of pathParts.slice(0, -1)) {
    const next = current[pathPart];
    if (isRecord(next)) {
      current = next;
      continue;
    }

    if (!create) {
      return null;
    }

    const created: Record<string, unknown> = {};
    current[pathPart] = created;
    current = created;
  }

  return current;
}

export function shouldCopyAccountSyncPathEntry(sourceRootPath: string, candidatePath: string): boolean {
  const name = path.basename(candidatePath);
  if (name === "LOCK" || isSqliteSharedMemoryArtifactName(name) || isAccountSyncWorkArtifactName(name)) {
    return false;
  }
  if (isAccountSyncServiceWorkerCachePath(sourceRootPath, candidatePath)) {
    return false;
  }

  const rootName = path.basename(sourceRootPath);
  const relativePath = path.relative(sourceRootPath, candidatePath);
  const firstPart = relativePath.split(path.sep).find(Boolean) || "";
  return !isAccountSyncExtensionStoreEntry(rootName, firstPart);
}

// CacheStorage 是站点静态资源缓存，不是登录态。源 Profile 里经常有数 GB / 上万文件，
// 复制进去会让 Windows 上每次启动 Chrome 都卡在扫盘。保留 Database / ScriptCache 即可。
export function isAccountSyncServiceWorkerCachePath(sourceRootPath: string, candidatePath: string): boolean {
  const relativePath = path.relative(sourceRootPath, candidatePath);
  if (!relativePath || relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return false;
  }
  const parts = relativePath.split(path.sep).filter(Boolean);
  if (path.basename(sourceRootPath) === "Service Worker") {
    return parts[0] === "CacheStorage";
  }
  if (path.basename(sourceRootPath) === "WebStorage") {
    return parts.length >= 2 && parts[1] === "CacheStorage";
  }
  const workerIndex = parts.indexOf("Service Worker");
  if (workerIndex >= 0 && parts[workerIndex + 1] === "CacheStorage") {
    return true;
  }
  const webStorageIndex = parts.indexOf("WebStorage");
  return webStorageIndex >= 0 && parts.length > webStorageIndex + 2 && parts[webStorageIndex + 2] === "CacheStorage";
}

export async function pruneServiceWorkerCacheStorage(profileDataPath: string): Promise<boolean> {
  const cacheStoragePath = path.join(profileDataPath, "Service Worker", "CacheStorage");
  if (!(await exists(cacheStoragePath))) {
    return false;
  }
  await fs.rm(cacheStoragePath, { recursive: true, force: true });
  return true;
}

export function isAccountSyncExtensionStoreEntry(rootName: string, firstPart: string): boolean {
  return (
    Boolean(firstPart) &&
    ["IndexedDB", "File System", "databases"].includes(rootName) &&
    firstPart.startsWith("chrome-extension_")
  );
}

export async function collectAccountSyncPathStats(
  sourcePath: string,
  abortSignal?: AbortSignal,
  pauseSignal?: OperationPauseSignal
): Promise<CopyStats> {
  const shouldCopy = (source: string): boolean => shouldCopyAccountSyncPathEntry(sourcePath, source);
  return collectCopyStats(sourcePath, shouldCopy, abortSignal, pauseSignal);
}

export async function assertAccountSyncDiskSpace(
  targetProfilePath: string,
  copyPlans: AccountSyncCopyPlan[],
  abortSignal?: AbortSignal,
  pauseSignal?: OperationPauseSignal
): Promise<void> {
  throwIfAborted(abortSignal);
  await waitIfPaused(pauseSignal, abortSignal);
  const plannedStats = sumAccountSyncCopyPlanStats(copyPlans);
  if (plannedStats.bytes <= 0) {
    return;
  }

  const safetyBytes = accountSyncDiskSpaceBufferBytes(plannedStats.bytes);
  const requiredBytes = plannedStats.bytes + safetyBytes;
  const availableBytes = await getAvailableDiskBytes(targetProfilePath);
  if (availableBytes >= requiredBytes) {
    return;
  }

  const largestItems = copyPlans
    .filter((plan) => plan.stats.bytes > 0)
    .sort((a, b) => b.stats.bytes - a.stats.bytes)
    .slice(0, 3)
    .map((plan) => `${plan.spec.label} ${formatByteSize(plan.stats.bytes)}`)
    .join("、");
  const largestDetail = largestItems ? `最大项目：${largestItems}。` : "";
  throw new ProfileManagerError(
    `磁盘空间不足，已停止账号同步，尚未开始复制数据。预计至少需要 ${formatByteSize(requiredBytes)}（待复制 ${formatByteSize(plannedStats.bytes)} + 安全余量 ${formatByteSize(safetyBytes)}），当前可用 ${formatByteSize(availableBytes)}。${largestDetail}请先释放空间，或清理源 Profile 的缓存/Service Worker 后重试。`,
    "INSUFFICIENT_DISK_SPACE"
  );
}

export function sumAccountSyncCopyPlanStats(copyPlans: AccountSyncCopyPlan[]): CopyStats {
  return copyPlans.reduce(
    (total, plan) => ({
      files: total.files + plan.stats.files,
      bytes: total.bytes + plan.stats.bytes
    }),
    { files: 0, bytes: 0 }
  );
}

export function accountSyncDiskSpaceBufferBytes(plannedBytes: number): number {
  if (!Number.isFinite(plannedBytes) || plannedBytes <= 0) {
    return 0;
  }

  const proportionalBuffer = Math.ceil(plannedBytes * ACCOUNT_SYNC_DISK_SPACE_BUFFER_RATIO);
  const minimumBuffer = Math.min(ACCOUNT_SYNC_DISK_SPACE_MIN_BUFFER_BYTES, plannedBytes);
  return Math.min(
    ACCOUNT_SYNC_DISK_SPACE_MAX_BUFFER_BYTES,
    Math.max(minimumBuffer, proportionalBuffer)
  );
}

async function assertSafeSyncTargetPath(targetPath: string, allowedRoot?: string): Promise<void> {
  if (allowedRoot) {
    await assertPathContainedNoSymlink(allowedRoot, targetPath, { allowMissingTail: true });
    return;
  }
  const parentPath = path.dirname(targetPath);
  for (const candidate of [parentPath, targetPath]) {
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new ProfileManagerError("目标同步路径或其父目录为符号链接，已拒绝操作。", "UNSAFE_PATH");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

export async function copyAccountSyncPath(
  sourcePath: string,
  targetPath: string,
  onProgress?: (detail: string) => void,
  abortSignal?: AbortSignal,
  pauseSignal?: OperationPauseSignal,
  precomputedStats?: CopyStats,
  prepareStaging?: (stagingPath: string) => Promise<void>,
  allowedRoot?: string
): Promise<void> {
  throwIfAborted(abortSignal);
  await waitIfPaused(pauseSignal, abortSignal);
  await assertSafeSyncTargetPath(targetPath, allowedRoot);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await assertSafeSyncTargetPath(targetPath, allowedRoot);
  await recoverInterruptedAccountSyncPath(targetPath, allowedRoot);
  const shouldCopy = (source: string): boolean => shouldCopyAccountSyncPathEntry(sourcePath, source);
  onProgress?.(precomputedStats ? "正在准备复制" : "正在统计文件");
  const stats = precomputedStats || (await collectCopyStats(sourcePath, shouldCopy, abortSignal, pauseSignal));
  const stagingPath = makeAccountSyncWorkPath(targetPath, ACCOUNT_SYNC_PARTIAL_SUFFIX);
  if (!stats.files) {
    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);
    const sourceStat = await fs.lstat(sourcePath);
    if (sourceStat.isDirectory()) {
      await fs.rm(stagingPath, { recursive: true, force: true });
      await fs.mkdir(stagingPath, { recursive: true });
      await preserveTimestamps(stagingPath, sourceStat);
      await prepareStaging?.(stagingPath);
      throwIfAborted(abortSignal);
      await replacePathWithStagedCopy(stagingPath, targetPath, allowedRoot);
    }
    onProgress?.("没有需要复制的文件");
    return;
  }

  let copiedFiles = 0;
  let copiedBytes = 0;
  let lastReportAt = 0;
  const copyStartedAt = Date.now();
  const reportCopied = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastReportAt < 250 && copiedFiles < stats.files) {
      return;
    }
    lastReportAt = now;
    onProgress?.(
      `已复制 ${copiedFiles}/${stats.files} 个文件，${formatByteSize(copiedBytes)}/${formatByteSize(stats.bytes)} · 已用 ${formatDuration(now - copyStartedAt)} · 本项预计剩余 ${formatCopyRemainingTime({
        copiedFiles,
        totalFiles: stats.files,
        copiedBytes,
        totalBytes: stats.bytes,
        elapsedMs: now - copyStartedAt
      })}`
    );
  };

  reportCopied(true);
  try {
    await fs.rm(stagingPath, { recursive: true, force: true });
    await copyPathWithProgress(
      sourcePath,
      stagingPath,
      shouldCopy,
      (bytes) => {
        copiedFiles += 1;
        copiedBytes += bytes;
        reportCopied();
      },
      abortSignal,
      pauseSignal
    );
    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);
    await prepareStaging?.(stagingPath);
    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);
    onProgress?.("正在替换目标数据");
    await replacePathWithStagedCopy(stagingPath, targetPath, allowedRoot);
  } catch (error) {
    await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  reportCopied(true);
}

export async function recoverInterruptedAccountSyncArtifactsForProfile(profilePath: string): Promise<void> {
  for (const spec of accountSyncCopySpecs()) {
    await recoverInterruptedAccountSyncPath(
      path.join(profilePath, normalizeSafeRelativePath(spec.relativePath)),
      profilePath
    );
  }
}

export async function recoverInterruptedAccountSyncPath(
  targetPath: string,
  allowedRoot?: string
): Promise<void> {
  await assertSafeSyncTargetPath(targetPath, allowedRoot);
  const parentPath = path.dirname(targetPath);
  const entries = await fs.readdir(parentPath).catch(() => []);
  if (!entries.length) {
    return;
  }

  const prefix = accountSyncWorkPrefixForTarget(targetPath);
  const partialPaths = entries
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(ACCOUNT_SYNC_PARTIAL_SUFFIX))
    .map((entry) => path.join(parentPath, entry));
  const previousPaths = entries
    .filter((entry) => entry.startsWith(prefix) && entry.endsWith(ACCOUNT_SYNC_PREVIOUS_SUFFIX))
    .sort()
    .map((entry) => path.join(parentPath, entry));

  await Promise.all(partialPaths.map((partialPath) => fs.rm(partialPath, { recursive: true, force: true })));

  if (!previousPaths.length) {
    return;
  }

  if (!(await exists(targetPath)) && previousPaths.length) {
    // 取出最新一份备份用于恢复；无论成功失败，它都不再进入下面的“清理更旧备份”列表。
    const latestPreviousPath = previousPaths.pop() as string;
    try {
      const prevStat = await fs.lstat(latestPreviousPath);
      if (prevStat.isSymbolicLink()) {
        throw new ProfileManagerError("检测到符号链接备份，拒绝恢复。", "UNSAFE_PATH");
      }
      await assertSafeSyncTargetPath(targetPath, allowedRoot);
      await fs.rename(latestPreviousPath, targetPath);
    } catch (error) {
      if (error instanceof ProfileManagerError) throw error;
      // 恢复失败：保留这份最新备份（不删，下次启动再试），但仍继续清理更旧的备份，避免无限堆积。
      console.warn(
        `[profilepilot] 恢复备份 ${latestPreviousPath} 到 ${targetPath} 失败，已保留待下次重试。`
      );
    }
  }

  // 清理剩余（更旧的）备份，避免 .previous 文件随多次中断无限堆积。
  await Promise.all(previousPaths.map((previousPath) => fs.rm(previousPath, { recursive: true, force: true })));
}

export async function replacePathWithStagedCopy(
  stagingPath: string,
  targetPath: string,
  allowedRoot?: string
): Promise<void> {
  await assertSafeSyncTargetPath(targetPath, allowedRoot);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await assertSafeSyncTargetPath(targetPath, allowedRoot);

  const previousPath = makeAccountSyncWorkPath(targetPath, ACCOUNT_SYNC_PREVIOUS_SUFFIX);
  const targetExists = await exists(targetPath);
  if (targetExists) {
    const targetLstat = await fs.lstat(targetPath);
    if (targetLstat.isSymbolicLink()) {
      throw new ProfileManagerError("目标文件为符号链接，已拒绝替换。", "UNSAFE_PATH");
    }
    await fs.rm(previousPath, { recursive: true, force: true });
    await fs.rename(targetPath, previousPath);
  }

  try {
    await fs.rename(stagingPath, targetPath);
  } catch (error) {
    // staging→target 失败：尽力把刚移走的旧数据从 previous 恢复回 target。
    if (targetExists && !(await exists(targetPath)) && (await exists(previousPath))) {
      try {
        await fs.rename(previousPath, targetPath);
      } catch (restoreError) {
        // 恢复也失败：旧数据仍完整保存在 previousPath，抛出带真实原因的明确错误，便于排查，
        // 不静默吞掉，也不删除 previousPath。
        const reason = restoreError instanceof Error ? restoreError.message : String(restoreError);
        throw new ProfileManagerError(
          `替换数据失败且未能自动恢复（${reason}）。原数据已备份在 ${previousPath}（可手动改名回 ${path.basename(targetPath)} 恢复）。`,
          "STAGED_REPLACE_RECOVERY_FAILED"
        );
      }
    }
    throw error;
  }

  if (targetExists) {
    await fs.rm(previousPath, { recursive: true, force: true });
  }
}

export function makeAccountSyncWorkPath(targetPath: string, suffix: string): string {
  return path.join(path.dirname(targetPath), `${accountSyncWorkPrefixForTarget(targetPath)}${Date.now()}-${randomUUID()}${suffix}`);
}

export function accountSyncWorkPrefixForTarget(targetPath: string): string {
  return `${ACCOUNT_SYNC_WORK_PREFIX}${path.basename(targetPath)}-`;
}

export function isAccountSyncWorkArtifactName(name: string): boolean {
  return name.startsWith(ACCOUNT_SYNC_WORK_PREFIX);
}

export function accountSyncRecordKey(sourceProfileId: string, targetProfileId: string): string {
  return `${sourceProfileId}::${targetProfileId}`;
}

export interface ChromeCookieRecord {
  name: string;
  value: string;
  domain: string;
  hostOnly?: boolean;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  session?: boolean;
  expirationDate?: number;
  expires?: number;
  storeId?: string;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestors?: boolean } | string | null;
}

export interface CdpCookiePartitionKey {
  topLevelSite: string;
  hasCrossSiteAncestors: boolean;
}

export interface CdpCookieParam {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
  partitionKey?: CdpCookiePartitionKey | string;
}

export interface CdpCookieRecord {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  session?: boolean;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None" | string;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestors?: boolean } | string;
  partitionKeyOpaque?: boolean;
}

export interface ChromeCookieSetDetails {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "no_restriction" | "lax" | "strict" | "unspecified";
  expirationDate?: number;
  storeId?: string;
  partitionKey?: { topLevelSite: string; hasCrossSiteAncestors?: boolean };
}

export interface StagedCookieCipher {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string, aad?: Buffer): Buffer;
  decryptString(encrypted: Buffer, aad?: Buffer): string;
}

export function buildCookieUrl(domain: string, cookiePath = "/", secure = false): string {
  const host = String(domain || "").trim().replace(/^\.+/, "");
  const normalizedPath = cookiePath && cookiePath.startsWith("/") ? cookiePath : `/${cookiePath || ""}`;
  return `${secure ? "https" : "http"}://${host}${normalizedPath}`;
}

export function normalizeCdpSameSite(value: unknown): "Strict" | "Lax" | "None" | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "no_restriction" || normalized === "none") return "None";
  if (normalized === "lax") return "Lax";
  if (normalized === "strict") return "Strict";
  return undefined;
}

export function normalizeChromeSameSite(
  value: unknown
): "no_restriction" | "lax" | "strict" | "unspecified" | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "none" || normalized === "no_restriction") return "no_restriction";
  if (normalized === "lax") return "lax";
  if (normalized === "strict") return "strict";
  if (normalized === "unspecified") return "unspecified";
  return undefined;
}

function normalizePartitionKeyToCdp(
  partitionKey: unknown
): CdpCookiePartitionKey | undefined {
  if (typeof partitionKey === "string") {
    const topLevelSite = partitionKey.trim();
    return topLevelSite ? { topLevelSite, hasCrossSiteAncestors: false } : undefined;
  }
  if (isRecord(partitionKey) && typeof partitionKey.topLevelSite === "string") {
    const topLevelSite = partitionKey.topLevelSite.trim();
    if (!topLevelSite) return undefined;
    return {
      topLevelSite,
      hasCrossSiteAncestors: Boolean(partitionKey.hasCrossSiteAncestors)
    };
  }
  return undefined;
}

export function chromeCookieToCdpCookieParam(cookie: ChromeCookieRecord): CdpCookieParam | null {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") {
    return null;
  }
  const rawDomain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  const cleanHost = rawDomain.replace(/^\.+/, "");
  if (!cleanHost) {
    return null;
  }

  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const secure = Boolean(cookie.secure) || isHostPrefix || isSecurePrefix;
  const cookiePath = isHostPrefix ? "/" : cookie.path && cookie.path.startsWith("/") ? cookie.path : `/${cookie.path || ""}`;
  const isHostOnly = isHostPrefix || cookie.hostOnly === true || (!rawDomain.startsWith(".") && cookie.hostOnly !== false);

  const param: CdpCookieParam = {
    name: cookie.name,
    value: cookie.value,
    url: buildCookieUrl(cleanHost, cookiePath, secure),
    path: cookiePath,
    secure,
    httpOnly: Boolean(cookie.httpOnly)
  };

  if (!isHostOnly) {
    param.domain = rawDomain.startsWith(".") ? rawDomain : `.${cleanHost}`;
  }

  const sameSite = normalizeCdpSameSite(cookie.sameSite);
  if (sameSite) {
    param.sameSite = sameSite;
  }

  const rawExpires =
    typeof cookie.expirationDate === "number" && Number.isFinite(cookie.expirationDate)
      ? cookie.expirationDate
      : typeof cookie.expires === "number" && Number.isFinite(cookie.expires)
        ? cookie.expires
        : undefined;
  if (!cookie.session && rawExpires !== undefined && rawExpires > 0) {
    param.expires = rawExpires;
  }

  const partitionKey = normalizePartitionKeyToCdp(cookie.partitionKey);
  if (partitionKey) {
    param.partitionKey = partitionKey;
  }

  return param;
}

export function cdpCookieToChromeCookieDetails(cookie: CdpCookieRecord): ChromeCookieSetDetails | null {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") {
    return null;
  }
  if (cookie.partitionKeyOpaque === true) {
    return null;
  }
  const rawDomain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  const cleanHost = rawDomain.replace(/^\.+/, "");
  if (!cleanHost) {
    return null;
  }

  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const secure = Boolean(cookie.secure) || isHostPrefix || isSecurePrefix;
  const cookiePath = isHostPrefix ? "/" : cookie.path && cookie.path.startsWith("/") ? cookie.path : `/${cookie.path || ""}`;
  const details: ChromeCookieSetDetails = {
    url: buildCookieUrl(cleanHost, cookiePath, secure),
    name: cookie.name,
    value: cookie.value,
    path: cookiePath,
    secure,
    httpOnly: Boolean(cookie.httpOnly)
  };

  if (!isHostPrefix && rawDomain.startsWith(".")) {
    details.domain = rawDomain;
  }

  const sameSite = normalizeChromeSameSite(cookie.sameSite);
  if (sameSite) {
    details.sameSite = sameSite;
  }

  if (!cookie.session && typeof cookie.expires === "number" && Number.isFinite(cookie.expires) && cookie.expires > 0) {
    details.expirationDate = cookie.expires;
  }

  const partitionKey = normalizePartitionKeyToCdp(cookie.partitionKey);
  if (partitionKey) {
    details.partitionKey = partitionKey;
  }

  return details;
}

export interface LoginStateOriginEntry {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface StagedLoginState {
  cookies: CdpCookieParam[];
  origins: LoginStateOriginEntry[];
  replace?: boolean;
}

export interface StagedCookieIoOptions {
  requireEncryption?: boolean;
  mergeExisting?: boolean;
}

export function extractCookieHost(cookie: { domain?: string; url?: string }): string {
  const rawDomain = typeof cookie.domain === "string" ? cookie.domain.trim() : "";
  if (rawDomain) {
    return rawDomain.toLowerCase().replace(/^\.+/, "");
  }
  if (typeof cookie.url === "string" && cookie.url.trim()) {
    try {
      return new URL(cookie.url).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  return "";
}

export function filterCookiesByDomains<T extends { domain?: string; url?: string }>(
  cookies: readonly T[],
  domains?: readonly string[] | null
): T[] {
  if (!Array.isArray(domains) || domains.length === 0) {
    return [...cookies];
  }
  const normalizedFilters = domains
    .map((domain) => String(domain || "").trim().toLowerCase().replace(/^\.+/, ""))
    .filter(Boolean);
  if (normalizedFilters.length === 0) {
    return [...cookies];
  }
  return cookies.filter((cookie) => {
    const cookieHost = extractCookieHost(cookie);
    if (!cookieHost) return false;
    return normalizedFilters.some(
      (filterHost) => cookieHost === filterHost || cookieHost.endsWith(`.${filterHost}`)
    );
  });
}

// Lives in shared/ so the control service can use it without loading this module.
export { isGoogleLoginCookie } from "../shared/login-notice";

export function normalizeStagedCookieProfileKey(profileId: string): string {
  const stripped = String(profileId || "").trim().replace(/^isolated:/, "");
  const safe = stripped.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!safe) {
    throw new ProfileManagerError("无效的 Staged Cookies Profile ID。", "INVALID_PROFILE_ID");
  }
  return safe;
}

export function stagedCookiesFilePath(dataDir: string, profileId: string): string {
  return path.join(dataDir, "staged-cookies", `${normalizeStagedCookieProfileKey(profileId)}.json`);
}

interface StagedCookieEnvelope {
  version: 1 | 2;
  encrypted: boolean;
  profileKey?: string;
  generation?: string;
  createdAt: string;
  payload?: string;
  cookies?: CdpCookieParam[];
  origins?: LoginStateOriginEntry[];
  replace?: boolean;
}

const stagedProfileInProcessLocks = new Map<string, Promise<unknown>>();
const STAGED_LOCK_TIMEOUT_MS = 10_000;
const STAGED_LOCK_STALE_MS = 30_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function withStagedProfileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const normalizedPath = path.resolve(filePath);
  const previous = stagedProfileInProcessLocks.get(normalizedPath) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous.then(() => gate);
  stagedProfileInProcessLocks.set(normalizedPath, chained);

  await previous;

  const dirPath = path.dirname(normalizedPath);
  const lockPath = `${normalizedPath}.lock`;
  let lockAcquired = false;
  try {
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
    await fs.chmod(dirPath, 0o700).catch(() => undefined);

    const deadline = Date.now() + STAGED_LOCK_TIMEOUT_MS;
    while (!lockAcquired) {
      try {
        const flags =
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          fsConstants.O_WRONLY |
          (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
        const handle = await fs.open(lockPath, flags, 0o600);
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
        } finally {
          await handle.close().catch(() => undefined);
        }
        lockAcquired = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") {
          throw error;
        }
        try {
          const lockStat = await fs.lstat(lockPath);
          const ageMs = Date.now() - lockStat.mtimeMs;
          let ownerDead = false;
          if (lockStat.isFile()) {
            const raw = await fs.readFile(lockPath, "utf8").catch(() => "");
            try {
              const info = JSON.parse(raw) as { pid?: unknown };
              if (typeof info.pid === "number" && !isPidAlive(info.pid)) {
                ownerDead = true;
              }
            } catch {
              // Ignore partial lockfile write during startup.
            }
          }
          if (ageMs > STAGED_LOCK_STALE_MS || (ownerDead && ageMs > 1_000)) {
            await fs.rm(lockPath, { force: true }).catch(() => undefined);
            continue;
          }
        } catch {
          // Lockfile removed concurrently; retry.
          continue;
        }
        if (Date.now() >= deadline) {
          throw new ProfileManagerError("等待 Profile 暂存登录态锁超时，请稍后重试。", "STAGED_COOKIES_LOCK_TIMEOUT");
        }
        await sleep(25);
      }
    }

    return await fn();
  } finally {
    if (lockAcquired) {
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
    }
    releaseInProcess();
    if (stagedProfileInProcessLocks.get(normalizedPath) === chained) {
      stagedProfileInProcessLocks.delete(normalizedPath);
    }
  }
}

function buildStagedCookieAad(version: 1 | 2, profileKey: string): Buffer {
  return Buffer.from(
    stableJsonStringify({
      schema: "profilepilot.staged-cookies",
      version,
      profileKey
    }),
    "utf8"
  );
}

function assertValidCdpCookiesArray(value: unknown): CdpCookieParam[] {
  if (!Array.isArray(value)) {
    throw new ProfileManagerError("暂存的 Cookies 数据结构无效。", "INVALID_STAGED_COOKIES");
  }
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== "string" || typeof item.value !== "string") {
      throw new ProfileManagerError("暂存的 Cookies 包含无效条目。", "INVALID_STAGED_COOKIES");
    }
  }
  return value as CdpCookieParam[];
}

function assertValidLoginStateOriginsArray(value: unknown): LoginStateOriginEntry[] {
  if (!Array.isArray(value)) {
    throw new ProfileManagerError("暂存的 localStorage 站点列表结构无效。", "INVALID_STAGED_COOKIES");
  }
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.origin !== "string" || !Array.isArray(entry.localStorage)) {
      throw new ProfileManagerError("暂存的 localStorage 站点条目无效。", "INVALID_STAGED_COOKIES");
    }
    for (const pair of entry.localStorage) {
      if (!isRecord(pair) || typeof pair.name !== "string" || typeof pair.value !== "string") {
        throw new ProfileManagerError("暂存的 localStorage 键值条目无效。", "INVALID_STAGED_COOKIES");
      }
    }
  }
  return value as LoginStateOriginEntry[];
}

function cookieMergeIdentityKey(cookie: CdpCookieParam): string {
  const domainKey =
    typeof cookie.domain === "string" && cookie.domain.trim()
      ? `d:${cookie.domain.trim().toLowerCase()}`
      : `h:${extractCookieHost(cookie)}`;
  const pathKey = typeof cookie.path === "string" && cookie.path ? cookie.path : "/";
  const partitionKey =
    typeof cookie.partitionKey === "string"
      ? cookie.partitionKey
      : isRecord(cookie.partitionKey)
        ? `${String(cookie.partitionKey.topLevelSite || "")}:${Boolean(cookie.partitionKey.hasCrossSiteAncestors)}`
        : "";
  return `${cookie.name}\0${domainKey}\0${pathKey}\0${partitionKey}`;
}

function canonicalOriginKey(rawOrigin: string): string {
  try {
    return new URL(rawOrigin).origin.toLowerCase();
  } catch {
    return rawOrigin.trim().toLowerCase();
  }
}

export function mergeStagedLoginStates(
  existing: StagedLoginState,
  incoming: StagedLoginState
): StagedLoginState {
  if (incoming.replace === true) {
    return {
      cookies: [...incoming.cookies],
      origins: incoming.origins.map((entry) => ({
        origin: entry.origin,
        localStorage: entry.localStorage.map((pair) => ({ name: pair.name, value: pair.value }))
      })),
      replace: true
    };
  }

  const cookieOrder: string[] = [];
  const cookieMap = new Map<string, CdpCookieParam>();
  for (const cookie of [...existing.cookies, ...incoming.cookies]) {
    const key = cookieMergeIdentityKey(cookie);
    if (!cookieMap.has(key)) {
      cookieOrder.push(key);
    }
    cookieMap.set(key, cookie);
  }

  const originOrder: string[] = [];
  const originMap = new Map<string, { origin: string; itemsOrder: string[]; items: Map<string, string> }>();
  const addOrigin = (entry: LoginStateOriginEntry): void => {
    const key = canonicalOriginKey(entry.origin);
    let bucket = originMap.get(key);
    if (!bucket) {
      bucket = { origin: entry.origin, itemsOrder: [], items: new Map() };
      originMap.set(key, bucket);
      originOrder.push(key);
    }
    for (const pair of entry.localStorage) {
      if (!bucket.items.has(pair.name)) {
        bucket.itemsOrder.push(pair.name);
      }
      bucket.items.set(pair.name, pair.value);
    }
  };
  for (const entry of existing.origins) addOrigin(entry);
  for (const entry of incoming.origins) addOrigin(entry);

  const mergedOrigins: LoginStateOriginEntry[] = originOrder.map((key) => {
    const bucket = originMap.get(key)!;
    return {
      origin: bucket.origin,
      localStorage: bucket.itemsOrder.map((name) => ({ name, value: bucket.items.get(name)! }))
    };
  });

  return {
    cookies: cookieOrder.map((key) => cookieMap.get(key)!),
    origins: mergedOrigins,
    ...(existing.replace === true ? { replace: true } : {})
  };
}

async function writeStagedEnvelopeAtomicUnlocked(
  filePath: string,
  envelope: StagedCookieEnvelope
): Promise<string> {
  const dirPath = path.dirname(filePath);
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  await fs.chmod(dirPath, 0o700).catch(() => undefined);

  try {
    const existingStat = await fs.lstat(filePath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new ProfileManagerError("拒绝覆盖非普通文件或符号链接暂存文件。", "UNSAFE_PATH");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
  try {
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tempPath, 0o600).catch(() => undefined);
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, 0o600).catch(() => undefined);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
  return filePath;
}

interface ParsedStagedRecord {
  state: StagedLoginState;
  generation: string | null;
  version: 1 | 2;
}

async function readStagedRecordUnlocked(
  dataDir: string,
  profileId: string,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<ParsedStagedRecord | null> {
  const profileKey = normalizeStagedCookieProfileKey(profileId);
  const filePath = stagedCookiesFilePath(dataDir, profileId);
  let raw: string;
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ProfileManagerError("拒绝读取符号链接或非普通文件的暂存登录态。", "UNSAFE_PATH");
    }
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch {
    throw new ProfileManagerError("暂存的 Cookies JSON 已损坏。", "INVALID_STAGED_COOKIES");
  }

  const parsed = parsedUnknown as Partial<StagedCookieEnvelope>;
  if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== 2) || typeof parsed.encrypted !== "boolean") {
    throw new ProfileManagerError("暂存的 Cookies 格式无效。", "INVALID_STAGED_COOKIES");
  }

  if (parsed.profileKey !== undefined && parsed.profileKey !== profileKey) {
    throw new ProfileManagerError(
      "暂存登录态的目标 Profile 身份不匹配，已拒绝读取。",
      "INVALID_STAGED_COOKIES"
    );
  }

  if ((options.requireEncryption || parsed.version === 2) && parsed.encrypted !== true) {
    throw new ProfileManagerError(
      "拒绝读取明文暂存的 Cookies（当前模式要求加密存储）。",
      "STAGED_COOKIES_PLAINTEXT_FORBIDDEN"
    );
  }

  const generation = typeof parsed.generation === "string" && parsed.generation ? parsed.generation : null;

  if (parsed.encrypted === true) {
    if (!cipher || !cipher.isEncryptionAvailable() || typeof parsed.payload !== "string" || !parsed.payload) {
      throw new ProfileManagerError("无法解密暂存的 Cookies（加密器不可用或负载缺失）。", "STAGED_COOKIES_DECRYPT_UNAVAILABLE");
    }
    const aad = buildStagedCookieAad(parsed.version, profileKey);
    const decrypted = cipher.decryptString(Buffer.from(parsed.payload, "base64"), aad);
    let payload: unknown;
    try {
      payload = JSON.parse(decrypted);
    } catch {
      throw new ProfileManagerError("解密后的暂存登录态 JSON 无效。", "INVALID_STAGED_COOKIES");
    }

    if (parsed.version === 1) {
      if (isRecord(payload)) {
        if (payload.version !== 1 || payload.profileKey !== profileKey) {
          throw new ProfileManagerError(
            "暂存的 Cookies 载荷版本或目标 Profile 与声明不一致。",
            "INVALID_STAGED_COOKIES"
          );
        }
        return {
          state: {
            cookies: assertValidCdpCookiesArray(payload.cookies),
            origins: []
          },
          generation,
          version: 1
        };
      }
      if (Array.isArray(payload) && parsed.profileKey === undefined) {
        return {
          state: {
            cookies: assertValidCdpCookiesArray(payload),
            origins: []
          },
          generation,
          version: 1
        };
      }
      throw new ProfileManagerError("暂存的 v1 Cookies 载荷结构与声明版本不匹配。", "INVALID_STAGED_COOKIES");
    }

    // parsed.version === 2
    if (!isRecord(payload) || payload.version !== 2 || payload.profileKey !== profileKey) {
      throw new ProfileManagerError(
        "暂存的 v2 登录态载荷版本或目标 Profile 与声明不一致。",
        "INVALID_STAGED_COOKIES"
      );
    }
    if (payload.replace !== undefined && typeof payload.replace !== "boolean") {
      throw new ProfileManagerError("暂存的 v2 登录态 replace 字段无效。", "INVALID_STAGED_COOKIES");
    }
    return {
      state: {
        cookies: assertValidCdpCookiesArray(payload.cookies),
        origins: assertValidLoginStateOriginsArray(payload.origins),
        ...(payload.replace === true ? { replace: true } : {})
      },
      generation,
      version: 2
    };
  }

  // Plaintext legacy v1 only (requireEncryption is false and version === 1).
  return {
    state: {
      cookies: assertValidCdpCookiesArray(parsed.cookies),
      origins: []
    },
    generation,
    version: 1
  };
}

export async function writeStagedCookies(
  dataDir: string,
  profileId: string,
  cookies: readonly CdpCookieParam[],
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<string> {
  const profileKey = normalizeStagedCookieProfileKey(profileId);
  const filePath = stagedCookiesFilePath(dataDir, profileId);
  return withStagedProfileLock(filePath, async () => {
    const canEncrypt = Boolean(cipher && cipher.isEncryptionAvailable());
    if (options.requireEncryption && !canEncrypt) {
      throw new ProfileManagerError(
        "禁止以明文暂存 Cookies：加密器不可用。",
        "STAGED_COOKIES_ENCRYPTION_REQUIRED"
      );
    }
    const aad = buildStagedCookieAad(1, profileKey);
    const generation = randomUUID();
    const envelope: StagedCookieEnvelope = canEncrypt
      ? {
          version: 1,
          encrypted: true,
          profileKey,
          generation,
          createdAt: new Date().toISOString(),
          payload: cipher!
            .encryptString(JSON.stringify({ version: 1, profileKey, cookies: [...cookies] }), aad)
            .toString("base64")
        }
      : {
          version: 1,
          encrypted: false,
          profileKey,
          generation,
          createdAt: new Date().toISOString(),
          cookies: [...cookies]
        };

    return writeStagedEnvelopeAtomicUnlocked(filePath, envelope);
  });
}

export async function writeStagedLoginState(
  dataDir: string,
  profileId: string,
  state: StagedLoginState,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<string> {
  const profileKey = normalizeStagedCookieProfileKey(profileId);
  const filePath = stagedCookiesFilePath(dataDir, profileId);
  const incoming: StagedLoginState = {
    cookies: [...state.cookies],
    origins: Array.isArray(state.origins) ? state.origins : [],
    ...(state.replace ? { replace: true } : {})
  };
  return withStagedProfileLock(filePath, async () => {
    // v2 login-state staging ALWAYS enforces encryption across ALL platforms (fail closed).
    const canEncrypt = Boolean(cipher && cipher.isEncryptionAvailable());
    if (!canEncrypt) {
      throw new ProfileManagerError(
        "禁止以明文暂存登录态数据：加密器不可用（所有平台均强制加密暂存）。",
        "STAGED_COOKIES_ENCRYPTION_REQUIRED"
      );
    }

    let finalState = incoming;
    if (options.mergeExisting && incoming.replace !== true) {
      const existing = await readStagedRecordUnlocked(dataDir, profileId, cipher, {
        requireEncryption: true
      });
      if (existing !== null) {
        finalState = mergeStagedLoginStates(existing.state, incoming);
      }
    }

    const aad = buildStagedCookieAad(2, profileKey);
    const generation = randomUUID();
    const innerPayload = {
      version: 2 as const,
      profileKey,
      cookies: finalState.cookies,
      origins: finalState.origins,
      ...(finalState.replace ? { replace: true } : {})
    };
    const envelope: StagedCookieEnvelope = {
      version: 2,
      encrypted: true,
      profileKey,
      generation,
      createdAt: new Date().toISOString(),
      payload: cipher!.encryptString(JSON.stringify(innerPayload), aad).toString("base64")
    };

    return writeStagedEnvelopeAtomicUnlocked(filePath, envelope);
  });
}

export async function clearStagedLoginState(dataDir: string, profileId: string): Promise<void> {
  const filePath = stagedCookiesFilePath(dataDir, profileId);
  await withStagedProfileLock(filePath, async () => {
    await fs.rm(filePath, { force: true }).catch(() => undefined);
  });
}

export async function readStagedLoginState(
  dataDir: string,
  profileId: string,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<StagedLoginState | null> {
  const record = await readStagedRecordUnlocked(dataDir, profileId, cipher, options);
  return record ? record.state : null;
}

export async function readStagedCookies(
  dataDir: string,
  profileId: string,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<CdpCookieParam[] | null> {
  const state = await readStagedLoginState(dataDir, profileId, cipher, options);
  return state ? state.cookies : null;
}

export async function consumeStagedLoginState(
  dataDir: string,
  profileId: string,
  apply: (state: StagedLoginState) => Promise<void>,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<{ cookies: number; origins: number }> {
  const filePath = stagedCookiesFilePath(dataDir, profileId);
  const record = await withStagedProfileLock(filePath, async () => {
    const stat = await fs.lstat(filePath).catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) return null;
    const parsed = await readStagedRecordUnlocked(dataDir, profileId, cipher, options);
    if (!parsed) return null;
    return { ...parsed, dev: stat.dev, ino: stat.ino };
  });

  if (record === null) {
    return { cookies: 0, origins: 0 };
  }

  const { state } = record;
  if (state.cookies.length > 0 || state.origins.length > 0 || state.replace === true) {
    await apply(state);
  }

  // Only delete if the exact staged generation / inode confirmed applied is still on disk.
  await withStagedProfileLock(filePath, async () => {
    let currentStat;
    try {
      currentStat = await fs.lstat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
    if (currentStat.isSymbolicLink() || !currentStat.isFile()) return;
    if (record.generation !== null) {
      const raw = await fs.readFile(filePath, "utf8").catch(() => null);
      if (raw === null) return;
      try {
        const currentEnv = JSON.parse(raw) as Partial<StagedCookieEnvelope>;
        if (currentEnv.generation !== record.generation) {
          return;
        }
      } catch {
        return;
      }
    } else if (currentStat.dev !== record.dev || currentStat.ino !== record.ino) {
      return;
    }
    await fs.rm(filePath, { force: true });
  });

  return { cookies: state.cookies.length, origins: state.origins.length };
}

export async function consumeStagedCookies(
  dataDir: string,
  profileId: string,
  inject: (cookies: CdpCookieParam[]) => Promise<void>,
  cipher?: StagedCookieCipher | null,
  options: StagedCookieIoOptions = {}
): Promise<number> {
  const result = await consumeStagedLoginState(
    dataDir,
    profileId,
    async (state) => {
      if (state.cookies.length > 0) {
        await inject(state.cookies);
      }
    },
    cipher,
    options
  );
  return result.cookies;
}
