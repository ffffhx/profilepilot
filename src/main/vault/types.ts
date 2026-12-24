export type VaultSecretKind = "password" | "token" | "totp";
export type VaultProviderKind = "keychain" | "dpapi" | "1password";
export type TotpAlgorithm = "sha1" | "sha256" | "sha512";
export type SecretLengthClass = "empty" | "short" | "medium" | "long" | "very_long";

export interface TotpConfig {
  algorithm: TotpAlgorithm;
  digits: 6 | 8;
  period: number;
}

export interface VaultMetadataEntry {
  alias: string;
  provider: VaultProviderKind;
  kind: VaultSecretKind;
  createdAt: string;
  updatedAt: string;
  totp?: TotpConfig;
  opRef?: string;
  description?: string;
}

export interface VaultProviderStatus {
  provider: VaultProviderKind;
  available: boolean;
  reason?: string;
  detail?: string;
}

export interface VaultProvidersReport {
  platform: NodeJS.Platform;
  defaultNativeProvider: "keychain" | "dpapi" | null;
  providers: {
    keychain: VaultProviderStatus;
    dpapi: VaultProviderStatus;
    "1password": VaultProviderStatus;
  };
}

export interface VaultCheckResult {
  ok: true;
  alias: string;
  provider: VaultProviderKind;
  kind: VaultSecretKind;
  resolvable: true;
  createdAt: string;
  updatedAt: string;
  totp?: TotpConfig;
  opRef?: string;
  description?: string;
}

export interface VaultDeleteResult {
  alias: string;
  provider?: VaultProviderKind;
  kind?: VaultSecretKind;
  exists: boolean;
  deleted: boolean;
  dryRun: boolean;
}

export interface ResolvedVaultSecret {
  valueBuffer: Buffer;
  metadata: VaultMetadataEntry;
  mode: "raw" | "totp";
  lengthClass: SecretLengthClass;
}

export const DEFAULT_TOTP_CONFIG: Readonly<TotpConfig> = Object.freeze({
  algorithm: "sha1",
  digits: 6,
  period: 30
});

export const VAULT_SECRET_KINDS: readonly VaultSecretKind[] = ["password", "token", "totp"] as const;
export const TOTP_ALGORITHMS: readonly TotpAlgorithm[] = ["sha1", "sha256", "sha512"] as const;
export const MAX_VAULT_SECRET_BYTES = 64 * 1024;

export const SAFE_VAULT_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const OP_SEGMENT_RE = /^[A-Za-z0-9._ -]{1,128}$/;

export class VaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1
  ) {
    super(message);
    this.name = "VaultError";
  }
}

export function isValidVaultAlias(alias: unknown): alias is string {
  if (typeof alias !== "string" || !SAFE_VAULT_ALIAS_RE.test(alias)) return false;
  if (alias === "." || alias === ".." || alias.includes("..")) return false;
  if (WINDOWS_RESERVED_NAME_RE.test(alias)) return false;
  return true;
}

export function assertValidVaultAlias(alias: unknown): string {
  if (!isValidVaultAlias(alias)) {
    throw new VaultError(
      "VAULT_INVALID_ALIAS",
      "Invalid vault alias: must be 1–64 chars of [a-zA-Z0-9._-], starting with alphanumeric, with no '..' or reserved device names.",
      64
    );
  }
  return alias;
}

export function isValidOnePasswordRef(ref: unknown): ref is string {
  if (typeof ref !== "string") return false;
  if (!ref.startsWith("op://")) return false;
  if (/[\x00-\x1f\x7f`$;&|<>\\\r\n]/.test(ref)) return false;
  const rest = ref.slice("op://".length);
  const segments = rest.split("/");
  if (segments.length < 3 || segments.length > 4) return false;
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) return false;
    if (!OP_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

export function assertValidOnePasswordRef(ref: unknown): string {
  if (!isValidOnePasswordRef(ref)) {
    throw new VaultError(
      "VAULT_OP_REF_INVALID",
      "Invalid 1Password reference: must match op://<vault>/<item>/<field> (or op://<vault>/<item>/<section>/<field>) without shell metacharacters or path traversal.",
      64
    );
  }
  return ref;
}

export function parseTotpConfig(input: {
  algorithm?: unknown;
  digits?: unknown;
  period?: unknown;
}): TotpConfig {
  const rawAlgo = input.algorithm === undefined ? DEFAULT_TOTP_CONFIG.algorithm : String(input.algorithm).trim().toLowerCase();
  if (!(TOTP_ALGORITHMS as readonly string[]).includes(rawAlgo)) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "Invalid --totp-algo: must be sha1, sha256, or sha512.", 64);
  }
  const rawDigits = input.digits === undefined ? DEFAULT_TOTP_CONFIG.digits : Number(input.digits);
  if (rawDigits !== 6 && rawDigits !== 8) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "Invalid --totp-digits: must be 6 or 8.", 64);
  }
  const rawPeriod = input.period === undefined ? DEFAULT_TOTP_CONFIG.period : Number(input.period);
  if (!Number.isSafeInteger(rawPeriod) || rawPeriod < 10 || rawPeriod > 300) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "Invalid --totp-period: must be an integer between 10 and 300 seconds.", 64);
  }
  return {
    algorithm: rawAlgo as TotpAlgorithm,
    digits: rawDigits as 6 | 8,
    period: rawPeriod
  };
}

/** Coarse secret length bucket — never exposes exact length or prefix. */
export function classifySecretLength(length: number): SecretLengthClass {
  if (length <= 0) return "empty";
  if (length <= 8) return "short";
  if (length <= 16) return "medium";
  if (length <= 64) return "long";
  return "very_long";
}

export function wipeBuffer(buf: Buffer | Uint8Array | null | undefined): void {
  if (buf && buf.byteLength > 0) {
    buf.fill(0);
  }
}

export function redactSecretText(text: string, secrets: readonly string[] = []): string {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (!secret || secret.length < 3) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
    const encoded = Buffer.from(secret, "utf8").toString("base64");
    if (encoded.length >= 4 && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out
    .replace(/(ppv1:)[A-Za-z0-9+/=]+/g, "$1[REDACTED]")
    .replace(/((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)[^\s,;'"`]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]");
}

/** Pick strictly public metadata fields for CLI / JSON output. */
export function toPublicVaultMetadata(entry: VaultMetadataEntry): VaultMetadataEntry {
  return {
    alias: entry.alias,
    provider: entry.provider,
    kind: entry.kind,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.totp ? { totp: { ...entry.totp } } : {}),
    ...(entry.opRef ? { opRef: entry.opRef } : {}),
    ...(entry.description ? { description: entry.description } : {})
  };
}
