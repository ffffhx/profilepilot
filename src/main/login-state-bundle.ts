import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCallback } from "node:crypto";
import { constants as fsConstants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { isGoogleLoginCookie } from "../shared/login-notice";
import type { CdpCookieParam, LoginStateOriginEntry } from "./account-sync";
import { extractCookieHost } from "./account-sync";
import { isRecord, stableJsonStringify } from "./fs-util";
import { ProfileManagerError } from "./profile-manager-error";

export const LOGIN_STATE_BUNDLE_FORMAT = "profilepilot.login-state.v1" as const;
export const LOGIN_STATE_BUNDLE_VERSION = 1 as const;
export const LOGIN_STATE_SCRYPT_N = 32768; // 2^15 (32 MiB work memory at r=8)
export const LOGIN_STATE_SCRYPT_R = 8;
export const LOGIN_STATE_SCRYPT_P = 1;
export const LOGIN_STATE_SCRYPT_MAXMEM = 64 * 1024 * 1024;
const LOGIN_STATE_KEY_BYTES = 32;
const LOGIN_STATE_SALT_BYTES = 32;
const LOGIN_STATE_IV_BYTES = 12;
const LOGIN_STATE_TAG_BYTES = 16;
const MAX_BUNDLE_FILE_BYTES = 64 * 1024 * 1024;

export interface LoginStatePayload {
  version: 1;
  exportedAt: string;
  cookies: CdpCookieParam[];
  origins: LoginStateOriginEntry[];
}

export interface LoginStateBundleMetadata {
  cookieCount: number;
  originCount: number;
  domainFilter: string[] | null;
  includeGoogle: boolean;
  sourceKind: "isolated" | "native" | "cdp";
  sourcePlatform: NodeJS.Platform;
}

export interface EncryptedLoginStateEnvelope {
  format: typeof LOGIN_STATE_BUNDLE_FORMAT;
  version: typeof LOGIN_STATE_BUNDLE_VERSION;
  exportedAt: string;
  kdf: {
    algorithm: "scrypt";
    N: number;
    r: number;
    p: number;
    keylen: 32;
    salt: string;
  };
  cipher: {
    algorithm: "aes-256-gcm";
    iv: string;
    authTag: string;
  };
  metadata: LoginStateBundleMetadata;
  ciphertext: string;
}

export interface FilterLoginStateOptions {
  domains?: readonly string[] | null;
  includeGoogle?: boolean;
}

export interface FilteredLoginStateResult {
  cookies: CdpCookieParam[];
  origins: LoginStateOriginEntry[];
  domains: string[];
  normalizedDomainFilter: string[] | null;
  excludedGoogleCount: number;
  excludedGoogleOriginCount: number;
}

export function normalizeDomainFilters(domains?: readonly string[] | null): string[] {
  if (!Array.isArray(domains) || domains.length === 0) return [];
  const seen = new Set<string>();
  for (const raw of domains) {
    for (const part of String(raw || "").split(",")) {
      const cleaned = part.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
      if (cleaned) seen.add(cleaned);
    }
  }
  return [...seen].sort();
}

export function hostMatchesDomainFilters(host: string, normalizedFilters: readonly string[]): boolean {
  if (!normalizedFilters.length) return true;
  const clean = String(host || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!clean) return false;
  return normalizedFilters.some((filter) => clean === filter || clean.endsWith(`.${filter}`));
}

export function extractOriginHost(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function filterLoginState(
  cookies: readonly CdpCookieParam[],
  origins: readonly LoginStateOriginEntry[],
  options: FilterLoginStateOptions = {}
): FilteredLoginStateResult {
  const hasExplicitDomainFilter = options.domains !== undefined && options.domains !== null;
  const normalizedFilters = hasExplicitDomainFilter ? normalizeDomainFilters(options.domains) : [];
  if (hasExplicitDomainFilter && normalizedFilters.length === 0) {
    throw new ProfileManagerError(
      "域名白名单（--domains）无效：规范化后为空，已拒绝回退为全量导出。",
      "INVALID_ARGUMENTS"
    );
  }
  const includeGoogle = options.includeGoogle === true;

  const domainMatchedCookies = hasExplicitDomainFilter
    ? cookies.filter((cookie) => hostMatchesDomainFilters(extractCookieHost(cookie), normalizedFilters))
    : [...cookies];

  let excludedGoogleCount = 0;
  const finalCookies: CdpCookieParam[] = [];
  for (const cookie of domainMatchedCookies) {
    if (!includeGoogle && isGoogleLoginCookie(cookie)) {
      excludedGoogleCount += 1;
      continue;
    }
    finalCookies.push(cookie);
  }

  const domainMatchedOrigins = origins.filter((entry) => {
    if (!entry || typeof entry.origin !== "string" || !/^https?:\/\//.test(entry.origin)) {
      return false;
    }
    if (!Array.isArray(entry.localStorage) || entry.localStorage.length === 0) {
      return false;
    }
    const host = extractOriginHost(entry.origin);
    if (!host) return false;
    return !hasExplicitDomainFilter || hostMatchesDomainFilters(host, normalizedFilters);
  });

  let excludedGoogleOriginCount = 0;
  const finalOrigins: LoginStateOriginEntry[] = [];
  for (const entry of domainMatchedOrigins) {
    if (!includeGoogle && isGoogleLoginCookie({ url: entry.origin })) {
      excludedGoogleOriginCount += 1;
      continue;
    }
    const items = entry.localStorage.filter(
      (item) => item && typeof item.name === "string" && typeof item.value === "string"
    );
    if (items.length > 0) {
      finalOrigins.push({ origin: entry.origin, localStorage: items });
    }
  }

  const domainSet = new Set<string>();
  for (const cookie of finalCookies) {
    const host = extractCookieHost(cookie);
    if (host) domainSet.add(host);
  }
  for (const entry of finalOrigins) {
    const host = extractOriginHost(entry.origin);
    if (host) domainSet.add(host);
  }

  return {
    cookies: finalCookies,
    origins: finalOrigins,
    domains: [...domainSet].sort(),
    normalizedDomainFilter: normalizedFilters.length ? normalizedFilters : null,
    excludedGoogleCount,
    excludedGoogleOriginCount
  };
}

function buildBundleAad(envelope: {
  format: string;
  version: number;
  exportedAt: string;
  kdf: EncryptedLoginStateEnvelope["kdf"];
  cipher: { algorithm: string; iv: string };
  metadata: LoginStateBundleMetadata;
}): Buffer {
  return Buffer.from(
    stableJsonStringify({
      format: envelope.format,
      version: envelope.version,
      exportedAt: envelope.exportedAt,
      kdf: envelope.kdf,
      cipher: {
        algorithm: envelope.cipher.algorithm,
        iv: envelope.cipher.iv
      },
      metadata: envelope.metadata
    }),
    "utf8"
  );
}

function deriveScryptKey(
  passphrase: Buffer,
  salt: Buffer,
  params: { N: number; r: number; p: number; keylen: number; maxmem: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      passphrase,
      salt,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: params.maxmem },
      (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      }
    );
  });
}

function normalizePassphraseBuffer(passphrase: string | Buffer): Buffer {
  const buf = Buffer.isBuffer(passphrase) ? Buffer.from(passphrase) : Buffer.from(String(passphrase ?? ""), "utf8");
  if (buf.byteLength === 0 || buf.toString("utf8").trim().length === 0) {
    buf.fill(0);
    throw new ProfileManagerError("口令不能为空或仅包含空白字符。", "LOGIN_STATE_EMPTY_PASSPHRASE");
  }
  return buf;
}

export async function encryptLoginStateBundle(
  payload: Omit<LoginStatePayload, "version"> & { version?: 1 },
  passphrase: string | Buffer,
  metadataInput: Omit<LoginStateBundleMetadata, "cookieCount" | "originCount">
): Promise<EncryptedLoginStateEnvelope> {
  const passphraseBuf = normalizePassphraseBuffer(passphrase);
  const exportedAt = payload.exportedAt || new Date().toISOString();
  const normalizedPayload: LoginStatePayload = {
    version: LOGIN_STATE_BUNDLE_VERSION,
    exportedAt,
    cookies: [...payload.cookies],
    origins: payload.origins.map((entry) => ({
      origin: entry.origin,
      localStorage: entry.localStorage.map((item) => ({ name: item.name, value: item.value }))
    }))
  };

  const salt = randomBytes(LOGIN_STATE_SALT_BYTES);
  const iv = randomBytes(LOGIN_STATE_IV_BYTES);
  const kdf = {
    algorithm: "scrypt" as const,
    N: LOGIN_STATE_SCRYPT_N,
    r: LOGIN_STATE_SCRYPT_R,
    p: LOGIN_STATE_SCRYPT_P,
    keylen: 32 as const,
    salt: salt.toString("base64")
  };
  const metadata: LoginStateBundleMetadata = {
    cookieCount: normalizedPayload.cookies.length,
    originCount: normalizedPayload.origins.length,
    domainFilter: metadataInput.domainFilter ? [...metadataInput.domainFilter] : null,
    includeGoogle: metadataInput.includeGoogle === true,
    sourceKind: metadataInput.sourceKind,
    sourcePlatform: metadataInput.sourcePlatform
  };
  const aad = buildBundleAad({
    format: LOGIN_STATE_BUNDLE_FORMAT,
    version: LOGIN_STATE_BUNDLE_VERSION,
    exportedAt,
    kdf,
    cipher: {
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64")
    },
    metadata
  });

  let derivedKey: Buffer | null = null;
  let plainBuf: Buffer | null = null;
  try {
    derivedKey = await deriveScryptKey(passphraseBuf, salt, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      keylen: LOGIN_STATE_KEY_BYTES,
      maxmem: LOGIN_STATE_SCRYPT_MAXMEM
    });
    plainBuf = Buffer.from(JSON.stringify(normalizedPayload), "utf8");
    const cipher = createCipheriv("aes-256-gcm", derivedKey, iv, { authTagLength: LOGIN_STATE_TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      format: LOGIN_STATE_BUNDLE_FORMAT,
      version: LOGIN_STATE_BUNDLE_VERSION,
      exportedAt,
      kdf,
      cipher: {
        algorithm: "aes-256-gcm",
        iv: iv.toString("base64"),
        authTag: authTag.toString("base64")
      },
      metadata,
      ciphertext: ciphertext.toString("base64")
    };
  } finally {
    passphraseBuf.fill(0);
    derivedKey?.fill(0);
    plainBuf?.fill(0);
  }
}

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

function validateEnvelopeStructure(raw: unknown): EncryptedLoginStateEnvelope {
  if (!isRecord(raw)) {
    throw new ProfileManagerError("登录态加密包格式无效。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  if (raw.format !== LOGIN_STATE_BUNDLE_FORMAT || raw.version !== LOGIN_STATE_BUNDLE_VERSION) {
    throw new ProfileManagerError("不支持的登录态加密包版本或格式。", "LOGIN_STATE_BUNDLE_UNSUPPORTED");
  }
  if (typeof raw.exportedAt !== "string" || !raw.exportedAt.trim()) {
    throw new ProfileManagerError("登录态加密包缺少 exportedAt 字段。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  const kdf = raw.kdf;
  if (
    !isRecord(kdf) ||
    kdf.algorithm !== "scrypt" ||
    typeof kdf.N !== "number" ||
    !isPowerOfTwo(kdf.N) ||
    kdf.N < 16384 ||
    kdf.N > 262144 ||
    typeof kdf.r !== "number" ||
    !Number.isInteger(kdf.r) ||
    kdf.r < 8 ||
    kdf.r > 16 ||
    typeof kdf.p !== "number" ||
    !Number.isInteger(kdf.p) ||
    kdf.p < 1 ||
    kdf.p > 4 ||
    kdf.keylen !== 32 ||
    typeof kdf.salt !== "string" ||
    !kdf.salt
  ) {
    throw new ProfileManagerError("登录态加密包 KDF 参数无效。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  const cipher = raw.cipher;
  if (
    !isRecord(cipher) ||
    cipher.algorithm !== "aes-256-gcm" ||
    typeof cipher.iv !== "string" ||
    typeof cipher.authTag !== "string"
  ) {
    throw new ProfileManagerError("登录态加密包算法头无效。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  const metadata = raw.metadata;
  if (
    !isRecord(metadata) ||
    typeof metadata.cookieCount !== "number" ||
    typeof metadata.originCount !== "number" ||
    typeof metadata.includeGoogle !== "boolean" ||
    (metadata.domainFilter !== null && !Array.isArray(metadata.domainFilter)) ||
    typeof metadata.sourceKind !== "string" ||
    typeof metadata.sourcePlatform !== "string"
  ) {
    throw new ProfileManagerError("登录态加密包元数据无效。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  if (typeof raw.ciphertext !== "string") {
    throw new ProfileManagerError("登录态加密包缺少密文。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  return raw as unknown as EncryptedLoginStateEnvelope;
}

export async function decryptLoginStateBundle(
  rawEnvelope: unknown,
  passphrase: string | Buffer
): Promise<{ payload: LoginStatePayload; envelope: EncryptedLoginStateEnvelope }> {
  const envelope = validateEnvelopeStructure(rawEnvelope);
  const passphraseBuf = normalizePassphraseBuffer(passphrase);

  const salt = Buffer.from(envelope.kdf.salt, "base64");
  const iv = Buffer.from(envelope.cipher.iv, "base64");
  const authTag = Buffer.from(envelope.cipher.authTag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");

  if (salt.byteLength < 16 || iv.byteLength !== LOGIN_STATE_IV_BYTES || authTag.byteLength !== LOGIN_STATE_TAG_BYTES) {
    passphraseBuf.fill(0);
    throw new ProfileManagerError("登录态加密包加密参数长度无效。", "LOGIN_STATE_BUNDLE_INVALID");
  }

  const aad = buildBundleAad({
    format: envelope.format,
    version: envelope.version,
    exportedAt: envelope.exportedAt,
    kdf: envelope.kdf,
    cipher: {
      algorithm: envelope.cipher.algorithm,
      iv: envelope.cipher.iv
    },
    metadata: envelope.metadata
  });

  const requiredMem = 128 * envelope.kdf.N * envelope.kdf.r * 2;
  const maxmem = Math.max(LOGIN_STATE_SCRYPT_MAXMEM, requiredMem);
  let derivedKey: Buffer | null = null;
  let plainBuf: Buffer | null = null;
  try {
    derivedKey = await deriveScryptKey(passphraseBuf, salt, {
      N: envelope.kdf.N,
      r: envelope.kdf.r,
      p: envelope.kdf.p,
      keylen: LOGIN_STATE_KEY_BYTES,
      maxmem
    });
    const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv, { authTagLength: LOGIN_STATE_TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plainBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(plainBuf.toString("utf8")) as unknown;
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
      throw new ProfileManagerError("解密后的登录态数据结构无效。", "LOGIN_STATE_BUNDLE_INVALID");
    }
    return {
      payload: {
        version: 1,
        exportedAt: typeof parsed.exportedAt === "string" ? parsed.exportedAt : envelope.exportedAt,
        cookies: parsed.cookies as CdpCookieParam[],
        origins: parsed.origins as LoginStateOriginEntry[]
      },
      envelope
    };
  } catch (error) {
    if (error instanceof ProfileManagerError) throw error;
    throw new ProfileManagerError(
      "无法解密登录态包：口令错误，或文件内容/元数据已被篡改。",
      "LOGIN_STATE_BUNDLE_DECRYPT_FAILED"
    );
  } finally {
    passphraseBuf.fill(0);
    derivedKey?.fill(0);
    plainBuf?.fill(0);
  }
}

export async function writeEncryptedLoginStateBundle(
  filePath: string,
  envelope: EncryptedLoginStateEnvelope
): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    const existingStat = await fs.lstat(resolved);
    if (existingStat.isSymbolicLink()) {
      throw new ProfileManagerError("拒绝写入符号链接目标路径。", "LOGIN_STATE_UNSAFE_PATH");
    }
    if (existingStat.isDirectory()) {
      throw new ProfileManagerError("输出路径不能是目录。", "LOGIN_STATE_UNSAFE_PATH");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }

  const parentDir = path.dirname(resolved);
  await fs.mkdir(parentDir, { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
  try {
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tempPath, 0o600).catch(() => undefined);
    await fs.rename(tempPath, resolved);
    await fs.chmod(resolved, 0o600).catch(() => undefined);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
  return resolved;
}

export interface LoginStateBundleFileIdentity {
  path: string;
  dev: number | bigint;
  ino: number | bigint;
  size: number;
}

function noFollowFlags(baseFlags: number): number {
  if (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number") {
    return baseFlags | fsConstants.O_NOFOLLOW;
  }
  return baseFlags;
}

async function openBundleHandleNoFollow(
  resolvedPath: string,
  baseFlags: number
): Promise<{ handle: fs.FileHandle; stat: Stats }> {
  // Always pre-check lstat before open so platforms without O_NOFOLLOW (e.g. Windows)
  // reject symlinks BEFORE opening or modifying the link target, then verify fd identity.
  const preStat = await fs.lstat(resolvedPath);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ProfileManagerError("拒绝操作符号链接或非普通文件目标路径。", "LOGIN_STATE_UNSAFE_PATH");
  }
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(resolvedPath, noFollowFlags(baseFlags));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new ProfileManagerError("拒绝操作符号链接目标路径。", "LOGIN_STATE_UNSAFE_PATH");
    }
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== preStat.dev || stat.ino !== preStat.ino) {
      throw new ProfileManagerError(
        "打开文件期间目标路径身份发生变更或指向符号链接，已拒绝操作。",
        "LOGIN_STATE_UNSAFE_PATH"
      );
    }
    return { handle, stat };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function readAndValidateEnvelopeFromHandle(
  handle: fs.FileHandle,
  fileSize: number
): Promise<EncryptedLoginStateEnvelope> {
  if (fileSize > MAX_BUNDLE_FILE_BYTES) {
    throw new ProfileManagerError("登录态包文件超过大小限制（64 MiB）。", "LOGIN_STATE_BUNDLE_TOO_LARGE");
  }
  const buf = Buffer.alloc(fileSize);
  let offset = 0;
  while (offset < fileSize) {
    const { bytesRead } = await handle.read(buf, offset, fileSize - offset, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  const rawText = buf.subarray(0, offset).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ProfileManagerError("登录态包不是有效的 JSON 文件。", "LOGIN_STATE_BUNDLE_INVALID");
  }
  return validateEnvelopeStructure(parsed);
}

export async function readEncryptedLoginStateBundleWithIdentity(
  filePath: string
): Promise<{ envelope: EncryptedLoginStateEnvelope; identity: LoginStateBundleFileIdentity }> {
  const resolved = path.resolve(filePath);
  let opened: { handle: fs.FileHandle; stat: Stats };
  try {
    opened = await openBundleHandleNoFollow(resolved, fsConstants.O_RDONLY);
  } catch (error) {
    if (error instanceof ProfileManagerError) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new ProfileManagerError(
      `无法读取登录态包文件：${resolved}${code ? ` (${code})` : ""}`,
      "LOGIN_STATE_BUNDLE_UNREADABLE"
    );
  }
  const { handle, stat } = opened;
  try {
    const envelope = await readAndValidateEnvelopeFromHandle(handle, stat.size);
    return {
      envelope,
      identity: {
        path: resolved,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size
      }
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readEncryptedLoginStateBundle(filePath: string): Promise<EncryptedLoginStateEnvelope> {
  const { envelope } = await readEncryptedLoginStateBundleWithIdentity(filePath);
  return envelope;
}

export async function shredLoginStateBundle(
  filePath: string,
  expectedIdentity?: Pick<LoginStateBundleFileIdentity, "dev" | "ino">
): Promise<void> {
  const resolved = path.resolve(filePath);
  let handle: fs.FileHandle | null = null;
  try {
    let stat: Stats;
    try {
      const opened = await openBundleHandleNoFollow(resolved, fsConstants.O_RDWR);
      handle = opened.handle;
      stat = opened.stat;
    } catch (error) {
      if (error instanceof ProfileManagerError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (expectedIdentity) {
          throw new ProfileManagerError(
            "待粉碎文件在导入期间消失或身份不匹配，已拒绝粉碎。",
            "LOGIN_STATE_SHRED_IDENTITY_MISMATCH"
          );
        }
        return;
      }
      throw error;
    }

    if (stat.nlink > 1) {
      throw new ProfileManagerError(
        "拒绝粉碎存在硬链接（nlink > 1）的登录态包文件。",
        "LOGIN_STATE_UNSAFE_PATH"
      );
    }
    if (expectedIdentity && (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)) {
      throw new ProfileManagerError(
        "待粉碎文件身份已变更（dev/ino 不匹配），已拒绝粉碎。",
        "LOGIN_STATE_SHRED_IDENTITY_MISMATCH"
      );
    }

    // Validate the exact open descriptor is a genuine ProfilePilot login-state bundle before zeroing.
    await readAndValidateEnvelopeFromHandle(handle, stat.size);

    if (stat.size > 0) {
      const chunkSize = Math.min(stat.size, 64 * 1024);
      const zeros = Buffer.alloc(chunkSize, 0);
      let offset = 0;
      while (offset < stat.size) {
        const toWrite = Math.min(chunkSize, stat.size - offset);
        await handle.write(zeros, 0, toWrite, offset);
        offset += toWrite;
      }
      await handle.datasync().catch(() => undefined);
    }

    const verifyUnlinkTarget = async (): Promise<void> => {
      const current = await fs.lstat(resolved);
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.nlink > 1 ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino
      ) {
        throw new ProfileManagerError(
          "待粉碎路径身份在删除前发生变更（dev/ino 或链接不匹配），已拒绝删除。",
          "LOGIN_STATE_SHRED_IDENTITY_MISMATCH"
        );
      }
    };

    if (process.platform === "win32") {
      await verifyUnlinkTarget();
      await handle.close();
      handle = null;
      await verifyUnlinkTarget();
      await fs.unlink(resolved);
    } else {
      await verifyUnlinkTarget();
      await fs.unlink(resolved);
    }
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}
