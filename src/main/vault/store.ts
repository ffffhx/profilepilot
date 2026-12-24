import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveProfilePilotHomeDir } from "../profilepilot-home";
import {
  MacOsKeychainBackend,
  OnePasswordBackend,
  WindowsDpapiBackend,
  type VaultCommandRunner,
  type VaultSecretBackend
} from "./backends";
import { generateTotp, parseTotpSecretInput } from "./totp";
import {
  assertValidOnePasswordRef,
  assertValidVaultAlias,
  classifySecretLength,
  DEFAULT_TOTP_CONFIG,
  isValidOnePasswordRef,
  isValidVaultAlias,
  MAX_VAULT_SECRET_BYTES,
  parseTotpConfig,
  toPublicVaultMetadata,
  VaultError,
  wipeBuffer,
  type ResolvedVaultSecret,
  type TotpConfig,
  type VaultCheckResult,
  type VaultDeleteResult,
  type VaultMetadataEntry,
  type VaultProviderKind,
  type VaultProvidersReport,
  type VaultSecretKind
} from "./types";

const totpConfigSchema = z.object({
  algorithm: z.enum(["sha1", "sha256", "sha512"]),
  digits: z.union([z.literal(6), z.literal(8)]),
  period: z.number().int().min(10).max(300)
}).strict();

// Strict schema forbids storing any plaintext secret/value/password fields in index.json!
const metadataEntrySchema = z.object({
  alias: z.string().refine(isValidVaultAlias, "Invalid alias"),
  provider: z.enum(["keychain", "dpapi", "1password"]),
  kind: z.enum(["password", "token", "totp"]),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  totp: totpConfigSchema.optional(),
  opRef: z.string().refine(isValidOnePasswordRef, "Invalid 1Password ref").optional(),
  description: z.string().max(240).optional()
}).strict();

const vaultIndexSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), metadataEntrySchema)
}).strict();

type VaultIndexFile = z.infer<typeof vaultIndexSchema>;

export interface VaultStoreOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  vaultDir?: string;
  platform?: NodeJS.Platform;
  now?: () => Date;
  runCommand?: VaultCommandRunner;
  fileExists?: (filePath: string) => boolean;
  backends?: Partial<Record<VaultProviderKind, VaultSecretBackend>>;
}

export function resolveVaultDir(options: { homeDir?: string; env?: NodeJS.ProcessEnv; vaultDir?: string } = {}): string {
  if (options.vaultDir) return path.resolve(options.vaultDir);
  const env = options.env || process.env;
  if (env.PROFILEPILOT_VAULT_DIR?.trim()) return path.resolve(env.PROFILEPILOT_VAULT_DIR.trim());
  return path.join(resolveProfilePilotHomeDir(options.homeDir, env), "vault");
}

export class VaultStore {
  readonly vaultDir: string;
  readonly indexPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;
  private readonly backends: Record<VaultProviderKind, VaultSecretBackend>;

  constructor(options: VaultStoreOptions = {}) {
    this.vaultDir = resolveVaultDir(options);
    this.indexPath = path.join(this.vaultDir, "index.json");
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => new Date());
    this.backends = {
      keychain: options.backends?.keychain ?? new MacOsKeychainBackend({
        platform: this.platform,
        runCommand: options.runCommand,
        fileExists: options.fileExists
      }),
      dpapi: options.backends?.dpapi ?? new WindowsDpapiBackend({
        vaultDir: this.vaultDir,
        platform: this.platform,
        runCommand: options.runCommand,
        fileExists: options.fileExists,
        env: options.env
      }),
      "1password": options.backends?.["1password"] ?? new OnePasswordBackend({
        runCommand: options.runCommand
      })
    };
  }

  defaultNativeProvider(): "keychain" | "dpapi" | null {
    if (this.platform === "darwin") return "keychain";
    if (this.platform === "win32") return "dpapi";
    return null;
  }

  private async loadIndex(): Promise<VaultIndexFile> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      return vaultIndexSchema.parse(JSON.parse(raw));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { version: 1, entries: {} };
      }
      throw new VaultError("VAULT_INDEX_CORRUPTED", "Local vault metadata index is invalid or corrupted.");
    }
  }

  private async saveIndex(index: VaultIndexFile): Promise<void> {
    const validated = vaultIndexSchema.parse(index);
    await mkdir(this.vaultDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.indexPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600, encoding: "utf8" });
    await rename(tmp, this.indexPath);
  }

  async providers(): Promise<VaultProvidersReport> {
    const [keychain, dpapi, onepassword] = await Promise.all([
      this.backends.keychain.isAvailable(),
      this.backends.dpapi.isAvailable(),
      this.backends["1password"].isAvailable()
    ]);
    return {
      platform: this.platform,
      defaultNativeProvider: this.defaultNativeProvider(),
      providers: {
        keychain,
        dpapi,
        "1password": onepassword
      }
    };
  }

  async list(): Promise<VaultMetadataEntry[]> {
    const index = await this.loadIndex();
    return Object.values(index.entries)
      .sort((a, b) => a.alias.localeCompare(b.alias))
      .map(toPublicVaultMetadata);
  }

  async getMetadata(alias: string): Promise<VaultMetadataEntry | null> {
    const safeAlias = assertValidVaultAlias(alias);
    const index = await this.loadIndex();
    const entry = index.entries[safeAlias];
    return entry ? toPublicVaultMetadata(entry) : null;
  }

  async set(
    alias: string,
    secretBuffer: Buffer,
    options: {
      kind?: VaultSecretKind;
      totp?: Partial<TotpConfig>;
      description?: string;
    } = {}
  ): Promise<VaultMetadataEntry> {
    const safeAlias = assertValidVaultAlias(alias);
    if (!Buffer.isBuffer(secretBuffer) || secretBuffer.byteLength === 0) {
      throw new VaultError("VAULT_EMPTY_SECRET", "Secret value cannot be empty.", 64);
    }
    if (secretBuffer.byteLength > MAX_VAULT_SECRET_BYTES) {
      throw new VaultError("VAULT_SECRET_TOO_LARGE", `Secret value exceeds maximum limit (${MAX_VAULT_SECRET_BYTES} bytes).`, 64);
    }
    const kind: VaultSecretKind = options.kind ?? "password";
    let totp: TotpConfig | undefined;
    if (kind === "totp") {
      // Validate Base32 / otpauth:// format before persisting, preserving URI params when CLI overrides were not passed.
      const parsed = parseTotpSecretInput(secretBuffer.toString("utf8"), options.totp ?? {});
      wipeBuffer(parsed.key);
      totp = parsed.config;
    } else if (options.totp) {
      throw new VaultError("VAULT_INVALID_ARGUMENT", "TOTP options (--totp-algo/--totp-digits/--totp-period) are only valid with --kind totp.", 64);
    }

    const nativeProvider = this.defaultNativeProvider();
    if (!nativeProvider) {
      throw new VaultError(
        "VAULT_PROVIDER_UNAVAILABLE",
        `No OS native secret storage backend is supported on platform '${this.platform}'. Use macOS Keychain, Windows DPAPI, or bind-1password.`
      );
    }
    const backend = this.backends[nativeProvider];
    if (!backend.set) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", `Vault provider '${nativeProvider}' does not support storing local secrets.`);
    }

    const index = await this.loadIndex();
    const existing = index.entries[safeAlias];
    const nowIso = this.now().toISOString();

    await backend.set(safeAlias, secretBuffer);

    const entry: VaultMetadataEntry = {
      alias: safeAlias,
      provider: nativeProvider,
      kind,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(totp ? { totp } : {}),
      ...(options.description?.trim() ? { description: options.description.trim().slice(0, 240) } : {})
    };
    index.entries[safeAlias] = entry;
    await this.saveIndex(index);
    return toPublicVaultMetadata(entry);
  }

  async bindOnePassword(
    alias: string,
    opRef: string,
    options: {
      kind?: VaultSecretKind;
      totp?: Partial<TotpConfig>;
      description?: string;
    } = {}
  ): Promise<VaultMetadataEntry> {
    const safeAlias = assertValidVaultAlias(alias);
    const safeRef = assertValidOnePasswordRef(opRef);
    const kind: VaultSecretKind = options.kind ?? "password";
    let totp: TotpConfig | undefined;
    if (kind === "totp") {
      totp = parseTotpConfig(options.totp ?? DEFAULT_TOTP_CONFIG);
    } else if (options.totp) {
      throw new VaultError("VAULT_INVALID_ARGUMENT", "TOTP options are only valid with --kind totp.", 64);
    }

    const index = await this.loadIndex();
    const existing = index.entries[safeAlias];
    const nowIso = this.now().toISOString();

    // If rebinding an alias that previously held a local native secret, clean up old local secret best-effort.
    if (existing && existing.provider !== "1password") {
      await this.backends[existing.provider]?.delete?.(safeAlias).catch(() => {});
    }

    const entry: VaultMetadataEntry = {
      alias: safeAlias,
      provider: "1password",
      kind,
      opRef: safeRef,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(totp ? { totp } : {}),
      ...(options.description?.trim() ? { description: options.description.trim().slice(0, 240) } : {})
    };
    index.entries[safeAlias] = entry;
    await this.saveIndex(index);
    return toPublicVaultMetadata(entry);
  }

  async delete(alias: string, options: { dryRun?: boolean } = {}): Promise<VaultDeleteResult> {
    const safeAlias = assertValidVaultAlias(alias);
    const index = await this.loadIndex();
    const existing = index.entries[safeAlias];
    if (!existing) {
      return {
        alias: safeAlias,
        exists: false,
        deleted: false,
        dryRun: Boolean(options.dryRun)
      };
    }
    if (options.dryRun) {
      return {
        alias: safeAlias,
        provider: existing.provider,
        kind: existing.kind,
        exists: true,
        deleted: false,
        dryRun: true
      };
    }
    // For 1Password bindings, only remove local metadata binding — NEVER mutate remote 1Password vault!
    if (existing.provider !== "1password") {
      await this.backends[existing.provider].delete?.(safeAlias);
    }
    delete index.entries[safeAlias];
    await this.saveIndex(index);
    return {
      alias: safeAlias,
      provider: existing.provider,
      kind: existing.kind,
      exists: true,
      deleted: true,
      dryRun: false
    };
  }

  /**
   * Verify existence and resolvability without returning ANY plaintext secret or TOTP code.
   */
  async check(alias: string): Promise<VaultCheckResult> {
    const resolved = await this.resolveSecretForExecution(alias, { totp: false });
    try {
      return {
        ok: true,
        ...toPublicVaultMetadata(resolved.metadata),
        resolvable: true
      };
    } finally {
      wipeBuffer(resolved.valueBuffer);
    }
  }

  /**
   * Internal local-service-only secret resolution.
   * Callers MUST wipe `valueBuffer` in a `finally` block and NEVER log or emit it.
   */
  async resolveSecretForExecution(
    alias: string,
    options: { totp?: boolean; nowMs?: number } = {}
  ): Promise<ResolvedVaultSecret> {
    const safeAlias = assertValidVaultAlias(alias);
    const index = await this.loadIndex();
    const entry = index.entries[safeAlias];
    if (!entry) {
      throw new VaultError("VAULT_SECRET_NOT_FOUND", `Vault secret alias '${safeAlias}' does not exist.`, 1);
    }
    const backend = this.backends[entry.provider];
    const rawBuffer = await backend.get(safeAlias, entry);
    if (!rawBuffer || rawBuffer.byteLength === 0) {
      wipeBuffer(rawBuffer);
      throw new VaultError(
        "VAULT_SECRET_NOT_FOUND",
        `Vault secret '${safeAlias}' was not found in provider '${entry.provider}'.`,
        1
      );
    }
    const useTotp = Boolean(options.totp) || entry.kind === "totp";
    if (!useTotp) {
      return {
        valueBuffer: rawBuffer,
        metadata: toPublicVaultMetadata(entry),
        mode: "raw",
        lengthClass: classifySecretLength(rawBuffer.toString("utf8").length)
      };
    }
    try {
      const cfg = entry.totp ?? DEFAULT_TOTP_CONFIG;
      const totpResult = generateTotp(rawBuffer, {
        algorithm: cfg.algorithm,
        digits: cfg.digits,
        period: cfg.period,
        timestampMs: options.nowMs
      });
      const codeBuffer = Buffer.from(totpResult.code, "utf8");
      return {
        valueBuffer: codeBuffer,
        metadata: toPublicVaultMetadata(entry),
        mode: "totp",
        lengthClass: classifySecretLength(totpResult.code.length)
      };
    } finally {
      wipeBuffer(rawBuffer);
    }
  }
}
