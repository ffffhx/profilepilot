import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertValidOnePasswordRef,
  assertValidVaultAlias,
  redactSecretText,
  VaultError,
  wipeBuffer,
  type VaultMetadataEntry,
  type VaultProviderKind,
  type VaultProviderStatus
} from "./types";

export interface VaultCommandRequest {
  command: string;
  args: string[];
  stdin?: Buffer | string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface VaultCommandResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
}

export type VaultCommandRunner = (request: VaultCommandRequest) => Promise<VaultCommandResult>;

export interface VaultSecretBackend {
  readonly provider: VaultProviderKind;
  isAvailable(): Promise<VaultProviderStatus>;
  set?(alias: string, secret: Buffer): Promise<void>;
  get(alias: string, entry?: VaultMetadataEntry): Promise<Buffer | null>;
  delete?(alias: string): Promise<boolean>;
}

const MAX_CHILD_STDOUT_BYTES = 256 * 1024;
const MAX_CHILD_STDERR_BYTES = 64 * 1024;
export const DEFAULT_KEYCHAIN_SERVICE = "com.profilepilot.vault";
const PAYLOAD_PREFIX = "ppv1:";

/**
 * Execute an OS helper binary directly (shell: false) with optional stdin payload.
 * Never logs stdin/stdout and enforces bounded output buffers + timeout.
 */
export const defaultVaultCommandRunner: VaultCommandRunner = async (request) => {
  const timeoutMs = request.timeoutMs ?? 15_000;
  return new Promise<VaultCommandResult>((resolve, reject) => {
    const child = spawn(request.command, request.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(request.env ? { env: request.env } : {})
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new VaultError("VAULT_BACKEND_TIMEOUT", `Vault helper timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err?: Error, res?: VaultCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_CHILD_STDOUT_BYTES) {
        child.kill("SIGKILL");
        finish(new VaultError("VAULT_BACKEND_ERROR", "Vault helper output exceeded size limit."));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < MAX_CHILD_STDERR_BYTES) {
        stderrBytes += chunk.length;
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (error) => {
      finish(error);
    });

    child.on("close", (code) => {
      finish(undefined, {
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8")
      });
    });

    if (request.stdin !== undefined) {
      child.stdin.on("error", () => { /* Ignore EPIPE if helper exits early */ });
      child.stdin.end(request.stdin);
    } else {
      child.stdin.end();
    }
  });
};

function encodeKeychainPayload(secret: Buffer): Buffer {
  return Buffer.from(`${PAYLOAD_PREFIX}${secret.toString("base64")}`, "utf8");
}

function decodeKeychainPayload(raw: Buffer): Buffer {
  const trimmed = raw.toString("utf8").replace(/\r?\n$/, "");
  if (trimmed.startsWith(PAYLOAD_PREFIX)) {
    return Buffer.from(trimmed.slice(PAYLOAD_PREFIX.length), "base64");
  }
  return Buffer.from(trimmed, "utf8");
}

/**
 * macOS Keychain backend using `/usr/bin/security -i` (stdin-only for writes).
 * Secrets NEVER appear on process argv or in environment variables.
 */
export class MacOsKeychainBackend implements VaultSecretBackend {
  readonly provider: VaultProviderKind = "keychain";
  private readonly service: string;
  private readonly securityBin: string;
  private readonly platform: NodeJS.Platform;
  private readonly runCommand: VaultCommandRunner;
  private readonly fileExists: (filePath: string) => boolean;

  constructor(options: {
    service?: string;
    securityBin?: string;
    platform?: NodeJS.Platform;
    runCommand?: VaultCommandRunner;
    fileExists?: (filePath: string) => boolean;
  } = {}) {
    this.service = options.service || DEFAULT_KEYCHAIN_SERVICE;
    if (!/^[A-Za-z0-9._-]+$/.test(this.service)) {
      throw new VaultError("VAULT_INVALID_ARGUMENT", "Invalid Keychain service identifier.", 64);
    }
    this.securityBin = options.securityBin || "/usr/bin/security";
    this.platform = options.platform ?? process.platform;
    this.runCommand = options.runCommand ?? defaultVaultCommandRunner;
    this.fileExists = options.fileExists ?? existsSync;
  }

  async isAvailable(): Promise<VaultProviderStatus> {
    if (this.platform !== "darwin") {
      return { provider: "keychain", available: false, reason: "macOS Keychain is only available on darwin." };
    }
    if (!this.fileExists(this.securityBin)) {
      return { provider: "keychain", available: false, reason: "macOS security CLI binary not found." };
    }
    return { provider: "keychain", available: true, detail: `macOS Keychain (${this.service})` };
  }

  async set(alias: string, secret: Buffer): Promise<void> {
    const safeAlias = assertValidVaultAlias(alias);
    const avail = await this.isAvailable();
    if (!avail.available) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", avail.reason || "macOS Keychain is unavailable.");
    }
    const payload = encodeKeychainPayload(secret);
    const stdinBuf = Buffer.concat([
      Buffer.from(`add-generic-password -U -a ${safeAlias} -s ${this.service} -w `, "utf8"),
      payload,
      Buffer.from("\n", "utf8")
    ]);
    try {
      // CRITICAL: argv is strictly ["-i"]; secret is passed ONLY through stdin pipe.
      const res = await this.runCommand({
        command: this.securityBin,
        args: ["-i"],
        stdin: stdinBuf
      });
      const stderr = redactSecretText(res.stderr.trim(), [secret.toString("utf8"), payload.toString("utf8")]);
      if (res.exitCode !== 0 || /(?:^security:|SecKeychain|error:|failed)/im.test(stderr)) {
        throw new VaultError(
          "VAULT_BACKEND_ERROR",
          `macOS Keychain write failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
        );
      }
    } finally {
      wipeBuffer(payload);
      wipeBuffer(stdinBuf);
    }
  }

  async get(alias: string): Promise<Buffer | null> {
    const safeAlias = assertValidVaultAlias(alias);
    const avail = await this.isAvailable();
    if (!avail.available) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", avail.reason || "macOS Keychain is unavailable.");
    }
    const res = await this.runCommand({
      command: this.securityBin,
      args: ["find-generic-password", "-a", safeAlias, "-s", this.service, "-w"]
    });
    try {
      if (res.exitCode === 44 || /SecKeychainSearchCopyNext|could not be found/i.test(res.stderr)) {
        return null;
      }
      if (res.exitCode !== 0) {
        const stderr = redactSecretText(res.stderr.trim());
        throw new VaultError(
          "VAULT_BACKEND_ERROR",
          `macOS Keychain read failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
        );
      }
      return decodeKeychainPayload(res.stdout);
    } finally {
      wipeBuffer(res.stdout);
    }
  }

  async delete(alias: string): Promise<boolean> {
    const safeAlias = assertValidVaultAlias(alias);
    const avail = await this.isAvailable();
    if (!avail.available) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", avail.reason || "macOS Keychain is unavailable.");
    }
    const res = await this.runCommand({
      command: this.securityBin,
      args: ["delete-generic-password", "-a", safeAlias, "-s", this.service]
    });
    if (res.exitCode === 44 || /SecKeychainSearchCopyNext|could not be found/i.test(res.stderr)) {
      return false;
    }
    if (res.exitCode !== 0) {
      const stderr = redactSecretText(res.stderr.trim());
      throw new VaultError(
        "VAULT_BACKEND_ERROR",
        `macOS Keychain delete failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
      );
    }
    return true;
  }
}

// Static PowerShell scripts with ZERO secret data in argv / EncodedCommand.
// Secrets and ciphertexts flow strictly via stdin/stdout pipes.
export const DPAPI_PROTECT_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$plain = [Console]::In.ReadToEnd()",
  "$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain)",
  "try {",
  "  $enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "  [Console]::Out.Write([Convert]::ToBase64String($enc))",
  "} finally {",
  "  [Array]::Clear($bytes, 0, $bytes.Length)",
  "}"
].join("\n");

export const DPAPI_UNPROTECT_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b64 = ([Console]::In.ReadToEnd()).Trim()",
  "$enc = [Convert]::FromBase64String($b64)",
  "$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "try {",
  "  [Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($bytes))",
  "} finally {",
  "  [Array]::Clear($bytes, 0, $bytes.Length)",
  "}"
].join("\n");

const DPAPI_PROTECT_ENCODED = Buffer.from(DPAPI_PROTECT_PS_SCRIPT, "utf16le").toString("base64");
const DPAPI_UNPROTECT_ENCODED = Buffer.from(DPAPI_UNPROTECT_PS_SCRIPT, "utf16le").toString("base64");

/**
 * Windows DPAPI backend using CurrentUser ProtectedData via PowerShell stdin-only script.
 * Only encrypted DPAPI blobs are persisted to disk (0600); plaintext never touches argv or disk.
 */
export class WindowsDpapiBackend implements VaultSecretBackend {
  readonly provider: VaultProviderKind = "dpapi";
  private readonly blobDir: string;
  private readonly powershellBin: string;
  private readonly platform: NodeJS.Platform;
  private readonly runCommand: VaultCommandRunner;
  private readonly fileExists: (filePath: string) => boolean;

  constructor(options: {
    vaultDir: string;
    powershellBin?: string;
    platform?: NodeJS.Platform;
    runCommand?: VaultCommandRunner;
    fileExists?: (filePath: string) => boolean;
    env?: NodeJS.ProcessEnv;
  }) {
    this.blobDir = path.resolve(path.join(options.vaultDir, "dpapi"));
    const systemRoot = options.env?.SystemRoot || process.env.SystemRoot || "C:\\Windows";
    this.powershellBin = options.powershellBin || path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    this.platform = options.platform ?? process.platform;
    this.runCommand = options.runCommand ?? defaultVaultCommandRunner;
    this.fileExists = options.fileExists ?? existsSync;
  }

  private blobPath(alias: string): string {
    const safeAlias = assertValidVaultAlias(alias);
    const resolved = path.resolve(this.blobDir, `${safeAlias}.dpapi.bin`);
    if (path.dirname(resolved) !== this.blobDir) {
      throw new VaultError("VAULT_INVALID_ALIAS", "Invalid vault alias path resolution.", 64);
    }
    return resolved;
  }

  async isAvailable(): Promise<VaultProviderStatus> {
    if (this.platform !== "win32") {
      return { provider: "dpapi", available: false, reason: "Windows DPAPI is only available on win32." };
    }
    if (!this.fileExists(this.powershellBin)) {
      return { provider: "dpapi", available: false, reason: "Windows PowerShell binary not found." };
    }
    return { provider: "dpapi", available: true, detail: "Windows DPAPI (CurrentUser)" };
  }

  async set(alias: string, secret: Buffer): Promise<void> {
    const target = this.blobPath(alias);
    const avail = await this.isAvailable();
    if (!avail.available) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", avail.reason || "Windows DPAPI is unavailable.");
    }
    const stdinCopy = Buffer.from(secret);
    try {
      const res = await this.runCommand({
        command: this.powershellBin,
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", DPAPI_PROTECT_ENCODED],
        stdin: stdinCopy
      });
      const stderr = redactSecretText(res.stderr.trim(), [secret.toString("utf8")]);
      const ciphertext = res.stdout.toString("utf8").trim();
      if (res.exitCode !== 0 || !ciphertext || !/^[A-Za-z0-9+/=]+$/.test(ciphertext)) {
        throw new VaultError(
          "VAULT_BACKEND_ERROR",
          `Windows DPAPI encryption failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
        );
      }
      await mkdir(this.blobDir, { recursive: true, mode: 0o700 });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, ciphertext, { mode: 0o600, encoding: "utf8" });
      await rename(tmp, target);
    } finally {
      wipeBuffer(stdinCopy);
    }
  }

  async get(alias: string): Promise<Buffer | null> {
    const target = this.blobPath(alias);
    const avail = await this.isAvailable();
    if (!avail.available) {
      throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", avail.reason || "Windows DPAPI is unavailable.");
    }
    let ciphertext: string;
    try {
      ciphertext = (await readFile(target, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw new VaultError("VAULT_BACKEND_ERROR", "Failed to read DPAPI encrypted blob.");
    }
    if (!ciphertext) return null;
    const res = await this.runCommand({
      command: this.powershellBin,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", DPAPI_UNPROTECT_ENCODED],
      stdin: Buffer.from(ciphertext, "utf8")
    });
    if (res.exitCode !== 0) {
      wipeBuffer(res.stdout);
      const stderr = redactSecretText(res.stderr.trim());
      throw new VaultError(
        "VAULT_BACKEND_ERROR",
        `Windows DPAPI decryption failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
      );
    }
    return res.stdout;
  }

  async delete(alias: string): Promise<boolean> {
    const target = this.blobPath(alias);
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw new VaultError("VAULT_BACKEND_ERROR", "Failed to delete DPAPI encrypted blob.");
    }
  }
}

/**
 * Optional 1Password CLI (`op`) backend.
 * `isAvailable()` checks `op --version` ONLY without querying any private vaults.
 * `get()` resolves `op://vault/item/field` dynamically on demand inside the local service.
 */
export class OnePasswordBackend implements VaultSecretBackend {
  readonly provider: VaultProviderKind = "1password";
  private readonly opBin: string;
  private readonly runCommand: VaultCommandRunner;

  constructor(options: {
    opBin?: string;
    runCommand?: VaultCommandRunner;
  } = {}) {
    this.opBin = options.opBin || "op";
    this.runCommand = options.runCommand ?? defaultVaultCommandRunner;
  }

  async isAvailable(): Promise<VaultProviderStatus> {
    try {
      // Strictly check CLI presence via `--version` — NEVER query private vaults or accounts.
      const res = await this.runCommand({
        command: this.opBin,
        args: ["--version"],
        timeoutMs: 5_000
      });
      if (res.exitCode === 0) {
        const version = res.stdout.toString("utf8").trim().split(/\r?\n/, 1)[0];
        return {
          provider: "1password",
          available: true,
          detail: version ? `1Password CLI ${version}` : "1Password CLI available"
        };
      }
      return { provider: "1password", available: false, reason: "1Password CLI returned non-zero exit code for --version." };
    } catch {
      return { provider: "1password", available: false, reason: "1Password CLI (`op`) not found on PATH." };
    }
  }

  async get(_alias: string, entry?: VaultMetadataEntry): Promise<Buffer | null> {
    if (!entry?.opRef) {
      throw new VaultError("VAULT_OP_REF_INVALID", "1Password binding is missing op:// reference metadata.");
    }
    const safeRef = assertValidOnePasswordRef(entry.opRef);
    let res: VaultCommandResult;
    try {
      res = await this.runCommand({
        command: this.opBin,
        args: ["read", "--no-newline", safeRef],
        timeoutMs: 15_000
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new VaultError("VAULT_PROVIDER_UNAVAILABLE", "1Password CLI (`op`) is not installed.");
      }
      throw new VaultError("VAULT_BACKEND_ERROR", "Failed to execute 1Password CLI.");
    }
    if (res.exitCode !== 0) {
      wipeBuffer(res.stdout);
      const stderr = redactSecretText(res.stderr.trim());
      throw new VaultError(
        "VAULT_BACKEND_ERROR",
        `1Password reference resolution failed${stderr ? `: ${stderr.slice(0, 300)}` : "."}`
      );
    }
    return res.stdout;
  }
}
