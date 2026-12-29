import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { StagedCookieCipher } from "./account-sync";
import { ProfileManagerError } from "./profile-manager-error";
import { resolveProfilePilotDataDir } from "./profilepilot-home";

const MAGIC_HEADER = Buffer.from("PPSC\x01", "ascii"); // 5 bytes: ProfilePilot Staged Cookie v1
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MIN_CIPHERTEXT_BYTES = MAGIC_HEADER.length + IV_BYTES + AUTH_TAG_BYTES;

export interface LinuxStagedCookieCipherOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  keyPath?: string;
  platform?: NodeJS.Platform;
}

export function linuxStagedCookieKeyPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return path.join(resolveProfilePilotDataDir(homeDir, env), "staged-cookie.key");
}

function assertKeyFileSafe(keyPath: string, platform: NodeJS.Platform): void {
  const stat = lstatSync(keyPath);
  if (stat.isSymbolicLink()) {
    throw new ProfileManagerError(
      `拒绝使用符号链接作为暂存 Cookie 密钥文件：${keyPath}`,
      "STAGED_COOKIE_KEY_INSECURE"
    );
  }
  if (!stat.isFile()) {
    throw new ProfileManagerError(
      `暂存 Cookie 密钥路径不是普通文件：${keyPath}`,
      "STAGED_COOKIE_KEY_INSECURE"
    );
  }
  if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
    const octal = (stat.mode & 0o777).toString(8).padStart(4, "0");
    throw new ProfileManagerError(
      `暂存 Cookie 密钥文件权限过宽（${octal}），要求 0600 或 0400：${keyPath}`,
      "STAGED_COOKIE_KEY_INSECURE"
    );
  }
  if (stat.size !== KEY_BYTES) {
    throw new ProfileManagerError(
      `暂存 Cookie 密钥文件长度无效（期望 ${KEY_BYTES} 字节，实际 ${stat.size} 字节）：${keyPath}`,
      "STAGED_COOKIE_KEY_INVALID"
    );
  }
}

function loadOrCreateKey(keyPath: string, platform: NodeJS.Platform): Buffer {
  try {
    assertKeyFileSafe(keyPath, platform);
    const existing = readFileSync(keyPath);
    if (existing.byteLength !== KEY_BYTES) {
      existing.fill(0);
      throw new ProfileManagerError(
        `暂存 Cookie 密钥文件长度无效（期望 ${KEY_BYTES} 字节）：${keyPath}`,
        "STAGED_COOKIE_KEY_INVALID"
      );
    }
    return existing;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const parentDir = path.dirname(keyPath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    try {
      chmodSync(parentDir, 0o700);
    } catch {
      // Best-effort harden parent directory mode.
    }
  }

  const freshKey = randomBytes(KEY_BYTES);
  let fd: number | null = null;
  try {
    // Atomic exclusive creation with 0o600 avoids TOCTOU races between concurrent processes.
    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
    fd = openSync(keyPath, flags, 0o600);
    let offset = 0;
    while (offset < freshKey.byteLength) {
      offset += writeSync(fd, freshKey, offset, freshKey.byteLength - offset);
    }
    closeSync(fd);
    fd = null;
    if (platform !== "win32") {
      chmodSync(keyPath, 0o600);
    }
    return freshKey;
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    freshKey.fill(0);
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
      assertKeyFileSafe(keyPath, platform);
      const winner = readFileSync(keyPath);
      if (winner.byteLength !== KEY_BYTES) {
        winner.fill(0);
        throw new ProfileManagerError(
          `暂存 Cookie 密钥文件长度无效（期望 ${KEY_BYTES} 字节）：${keyPath}`,
          "STAGED_COOKIE_KEY_INVALID"
        );
      }
      return winner;
    }
    throw error;
  }
}

export function createLinuxStagedCookieCipher(
  options: LinuxStagedCookieCipherOptions = {}
): StagedCookieCipher & { keyPath: string } {
  const keyPath = options.keyPath
    ? path.resolve(options.keyPath)
    : linuxStagedCookieKeyPath(options.homeDir, options.env);
  const platform = options.platform ?? process.platform;

  return {
    keyPath,
    isEncryptionAvailable(): boolean {
      try {
        assertKeyFileSafe(keyPath, platform);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          return true;
        }
        return false;
      }
    },
    encryptString(plainText: string): Buffer {
      const key = loadOrCreateKey(keyPath, platform);
      try {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_BYTES });
        cipher.setAAD(MAGIC_HEADER);
        const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
        const authTag = cipher.getAuthTag();
        return Buffer.concat([MAGIC_HEADER, iv, authTag, ciphertext]);
      } finally {
        key.fill(0);
      }
    },
    decryptString(encrypted: Buffer): string {
      if (!Buffer.isBuffer(encrypted) || encrypted.byteLength < MIN_CIPHERTEXT_BYTES) {
        throw new ProfileManagerError("暂存 Cookie 密文损坏或长度无效。", "STAGED_COOKIES_DECRYPT_FAILED");
      }
      const header = encrypted.subarray(0, MAGIC_HEADER.length);
      if (!header.equals(MAGIC_HEADER)) {
        throw new ProfileManagerError("暂存 Cookie 密文格式头无效。", "STAGED_COOKIES_DECRYPT_FAILED");
      }
      const iv = encrypted.subarray(MAGIC_HEADER.length, MAGIC_HEADER.length + IV_BYTES);
      const authTag = encrypted.subarray(
        MAGIC_HEADER.length + IV_BYTES,
        MAGIC_HEADER.length + IV_BYTES + AUTH_TAG_BYTES
      );
      const ciphertext = encrypted.subarray(MAGIC_HEADER.length + IV_BYTES + AUTH_TAG_BYTES);

      // Must exist and pass strict mode/integrity verification; never create a new key during decrypt.
      try {
        assertKeyFileSafe(keyPath, platform);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new ProfileManagerError(
            `暂存 Cookie 密钥文件不存在，无法解密：${keyPath}`,
            "STAGED_COOKIES_DECRYPT_FAILED"
          );
        }
        throw error;
      }
      const key = readFileSync(keyPath);
      try {
        if (key.byteLength !== KEY_BYTES) {
          throw new ProfileManagerError("暂存 Cookie 密钥长度无效。", "STAGED_COOKIE_KEY_INVALID");
        }
        const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: AUTH_TAG_BYTES });
        decipher.setAAD(MAGIC_HEADER);
        decipher.setAuthTag(authTag);
        const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const text = plain.toString("utf8");
        plain.fill(0);
        return text;
      } catch (error) {
        if (error instanceof ProfileManagerError) throw error;
        throw new ProfileManagerError(
          "暂存 Cookie 解密失败（密钥不匹配或密文已被篡改）。",
          "STAGED_COOKIES_DECRYPT_FAILED"
        );
      } finally {
        key.fill(0);
      }
    }
  };
}
