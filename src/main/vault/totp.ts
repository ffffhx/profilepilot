import { createHmac } from "node:crypto";
import {
  DEFAULT_TOTP_CONFIG,
  parseTotpConfig,
  VaultError,
  wipeBuffer,
  type TotpAlgorithm,
  type TotpConfig
} from "./types";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface TotpGenerationResult {
  code: string;
  algorithm: TotpAlgorithm;
  digits: 6 | 8;
  period: number;
  remainingSeconds: number;
  counter: bigint;
}

/**
 * Decode RFC 4648 Base32 secret (case-insensitive, ignores spaces/hyphens, optional '=' padding).
 * Throws VaultError without ever echoing the raw secret string.
 */
export function decodeBase32(input: string): Buffer {
  const normalized = input.replace(/[\s-]+/g, "").toUpperCase();
  if (!normalized) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret is empty.", 64);
  }
  const withoutPadding = normalized.replace(/=+$/, "");
  if (!withoutPadding) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret contains only padding characters.", 64);
  }
  const trailingPads = normalized.length - withoutPadding.length;
  const validPadCounts = new Set([0, 1, 3, 4, 6]);
  const invalidUnpaddedRemainders = new Set([1, 3, 6]);
  if (
    !validPadCounts.has(trailingPads) ||
    (trailingPads > 0 && normalized.length % 8 !== 0) ||
    invalidUnpaddedRemainders.has(withoutPadding.length % 8)
  ) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret has invalid Base32 padding.", 64);
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < withoutPadding.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(withoutPadding[i]);
    if (idx < 0) {
      throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret contains invalid Base32 characters.", 64);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  if (bytes.length === 0) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret decoded to zero bytes.", 64);
  }
  return Buffer.from(bytes);
}

/**
 * Extract raw Base32 secret and optional algorithm/digits/period from an otpauth://totp/... URI
 * or plain Base32 string.
 */
export function parseTotpSecretInput(
  rawSecret: string,
  overrides: Partial<TotpConfig> = {}
): { key: Buffer; config: TotpConfig } {
  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP secret is empty.", 64);
  }
  if (/^otpauth:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new VaultError("VAULT_INVALID_TOTP_SECRET", "Invalid otpauth:// TOTP URI.", 64);
    }
    if (parsed.hostname.toLowerCase() !== "totp") {
      throw new VaultError("VAULT_INVALID_TOTP_SECRET", "Only otpauth://totp/ URIs are supported.", 64);
    }
    const secretParam = parsed.searchParams.get("secret");
    if (!secretParam) {
      throw new VaultError("VAULT_INVALID_TOTP_SECRET", "otpauth://totp URI is missing the secret parameter.", 64);
    }
    const algoParam = overrides.algorithm ?? parsed.searchParams.get("algorithm") ?? DEFAULT_TOTP_CONFIG.algorithm;
    const digitsParam = overrides.digits ?? (parsed.searchParams.get("digits") ? Number(parsed.searchParams.get("digits")) : DEFAULT_TOTP_CONFIG.digits);
    const periodParam = overrides.period ?? (parsed.searchParams.get("period") ? Number(parsed.searchParams.get("period")) : DEFAULT_TOTP_CONFIG.period);
    const config = parseTotpConfig({ algorithm: algoParam, digits: digitsParam, period: periodParam });
    return { key: decodeBase32(secretParam), config };
  }
  const config = parseTotpConfig({
    algorithm: overrides.algorithm ?? DEFAULT_TOTP_CONFIG.algorithm,
    digits: overrides.digits ?? DEFAULT_TOTP_CONFIG.digits,
    period: overrides.period ?? DEFAULT_TOTP_CONFIG.period
  });
  return { key: decodeBase32(trimmed), config };
}

/**
 * RFC 6238 / RFC 4226 TOTP generator operating directly on raw key bytes.
 * Supports SHA-1, SHA-256, SHA-512, 6 or 8 digits, and configurable time step (period).
 */
export function generateTotpFromKeyBuffer(
  key: Buffer,
  options: {
    algorithm?: TotpAlgorithm;
    digits?: 6 | 8;
    period?: number;
    timestampMs?: number;
    t0Seconds?: number;
  } = {}
): TotpGenerationResult {
  if (!Buffer.isBuffer(key) || key.length === 0) {
    throw new VaultError("VAULT_INVALID_TOTP_SECRET", "TOTP key buffer must be non-empty.", 64);
  }
  const config = parseTotpConfig({
    algorithm: options.algorithm ?? DEFAULT_TOTP_CONFIG.algorithm,
    digits: options.digits ?? DEFAULT_TOTP_CONFIG.digits,
    period: options.period ?? DEFAULT_TOTP_CONFIG.period
  });
  const nowMs = options.timestampMs ?? Date.now();
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "Invalid TOTP timestamp.", 64);
  }
  const t0 = options.t0Seconds ?? 0;
  const nowSec = Math.floor(nowMs / 1000);
  const elapsed = nowSec - t0;
  if (elapsed < 0) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "TOTP timestamp precedes T0 epoch.", 64);
  }
  const counter = BigInt(Math.floor(elapsed / config.period));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  let digest: Buffer | undefined;
  try {
    digest = createHmac(config.algorithm, key).update(counterBuf).digest();
    const offset = digest[digest.length - 1] & 0x0f;
    const binary =
      ((digest[offset] & 0x7f) << 24) |
      ((digest[offset + 1] & 0xff) << 16) |
      ((digest[offset + 2] & 0xff) << 8) |
      (digest[offset + 3] & 0xff);
    const modulus = config.digits === 8 ? 100_000_000 : 1_000_000;
    const code = String(binary % modulus).padStart(config.digits, "0");
    const elapsedInPeriod = elapsed % config.period;
    const remainingSeconds = config.period - elapsedInPeriod;
    return {
      code,
      algorithm: config.algorithm,
      digits: config.digits,
      period: config.period,
      remainingSeconds,
      counter
    };
  } finally {
    wipeBuffer(counterBuf);
    wipeBuffer(digest);
  }
}

/**
 * Generate RFC 6238 TOTP code from a Base32 string or otpauth://totp/... URI.
 * Automatically wipes the decoded key buffer before returning.
 */
export function generateTotp(
  secret: string | Buffer,
  options: {
    algorithm?: TotpAlgorithm;
    digits?: 6 | 8;
    period?: number;
    timestampMs?: number;
    t0Seconds?: number;
  } = {}
): TotpGenerationResult {
  const raw = Buffer.isBuffer(secret) ? secret.toString("utf8") : secret;
  const { key, config } = parseTotpSecretInput(raw, {
    algorithm: options.algorithm,
    digits: options.digits,
    period: options.period
  });
  try {
    return generateTotpFromKeyBuffer(key, {
      ...config,
      timestampMs: options.timestampMs,
      t0Seconds: options.t0Seconds
    });
  } finally {
    wipeBuffer(key);
  }
}
