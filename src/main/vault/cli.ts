import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { splitLongFlag } from "../cli-flag-parser";
import { VaultStore, type VaultStoreOptions } from "./store";
import {
  assertValidOnePasswordRef,
  assertValidVaultAlias,
  MAX_VAULT_SECRET_BYTES,
  parseTotpConfig,
  redactSecretText,
  VAULT_SECRET_KINDS,
  VaultError,
  wipeBuffer,
  type TotpConfig,
  type VaultMetadataEntry,
  type VaultSecretKind
} from "./types";

export interface VaultCliRuntime {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: Readable;
  store?: VaultStore;
  storeOptions?: VaultStoreOptions;
  platform?: NodeJS.Platform;
  hostPlatform?: NodeJS.Platform;
  lstatFn?: typeof lstat;
}

const USAGE_EXIT_CODE = 64;
const FORBIDDEN_PLAINTEXT_FLAGS = new Set(["--value", "-v", "--secret", "--password", "--token", "--plaintext"]);

export const vaultCliHelpText = `ppilot vault · Local Zero-Plaintext Credential Vault

Secrets are stored exclusively in OS native secure storage (macOS Keychain / Windows DPAPI)
or resolved on demand via 1Password CLI (\`op\`). Plaintext secrets NEVER appear in CLI argv,
stdout/stderr, JSON receipts, error stacks, diagnostic logs, or on-disk index files.

Usage:
  ppilot vault set <alias> [--kind password|token|totp] (--stdin | --value-file <path>)
                   [--totp-algo sha1|sha256|sha512] [--totp-digits 6|8] [--totp-period 30]
                   [--description TEXT] [--json]
  ppilot vault list [--json]
  ppilot vault delete <alias> [--dry-run] --yes [--json]
  ppilot vault providers [--json]
  ppilot vault bind-1password <alias> --ref <op://vault/item/field>
                              [--kind password|token|totp] [--totp-algo ...] [--totp-digits ...] [--totp-period ...]
                              [--description TEXT] [--json]
  ppilot vault check <alias> [--json]

Security rules:
  - Raw CLI --value / --secret / --password flags are strictly refused so secrets never enter process argv.
  - --value-file must be a regular non-symlink file with mode 0600 (or 0400) on POSIX.
  - All subcommands return metadata only (alias, provider, kind, timestamps) — zero plaintext values.
  - Inject secrets into browser inputs without exposing them to the LLM:
      ppilot browser --session TASK fill-secret <ref> --secret <alias> [--totp] [--clear] [--submit]
      ppilot browser --session TASK --cdp PORT fill-secret <ref> --secret <alias> [--totp] [--clear] [--submit]
  - Use {{secret:vault/<alias>}} or {{totp:vault/<alias>}} inside ppilot flow steps.
`;

function stripSingleTrailingNewline(buf: Buffer): Buffer {
  if (buf.length >= 2 && buf[buf.length - 2] === 0x0d && buf[buf.length - 1] === 0x0a) {
    return buf.subarray(0, buf.length - 2);
  }
  if (buf.length >= 1 && buf[buf.length - 1] === 0x0a) {
    return buf.subarray(0, buf.length - 1);
  }
  return buf;
}

async function readSecretFromStdin(stdin: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.byteLength;
    if (total > MAX_VAULT_SECRET_BYTES + 2) {
      chunks.forEach(wipeBuffer);
      throw new VaultError("VAULT_SECRET_TOO_LARGE", `Secret from stdin exceeds ${MAX_VAULT_SECRET_BYTES} bytes.`, USAGE_EXIT_CODE);
    }
    chunks.push(buf);
  }
  const combined = Buffer.concat(chunks);
  chunks.forEach(wipeBuffer);
  const trimmed = Buffer.from(stripSingleTrailingNewline(combined));
  wipeBuffer(combined);
  if (trimmed.byteLength === 0) {
    wipeBuffer(trimmed);
    throw new VaultError("VAULT_EMPTY_SECRET", "No secret data received from stdin.", USAGE_EXIT_CODE);
  }
  return trimmed;
}

async function readSecretFromValueFile(
  filePath: string,
  hostPlatform: NodeJS.Platform,
  lstatImpl: typeof lstat = lstat
): Promise<Buffer> {
  const resolved = path.resolve(filePath);
  let st;
  try {
    st = await lstatImpl(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    throw new VaultError(
      "VAULT_VALUE_FILE_UNREADABLE",
      `Cannot access --value-file '${resolved}'${code ? ` (${code})` : ""}.`,
      USAGE_EXIT_CODE
    );
  }
  if (st.isSymbolicLink()) {
    throw new VaultError("VAULT_INSECURE_FILE_PERMISSIONS", "Refusing --value-file: symlinks are not allowed.", USAGE_EXIT_CODE);
  }
  if (!st.isFile()) {
    throw new VaultError("VAULT_VALUE_FILE_UNREADABLE", "Refusing --value-file: target must be a regular file.", USAGE_EXIT_CODE);
  }
  if (hostPlatform !== "win32" && (st.mode & 0o077) !== 0) {
    const octal = (st.mode & 0o777).toString(8).padStart(4, "0");
    throw new VaultError(
      "VAULT_INSECURE_FILE_PERMISSIONS",
      `Refusing --value-file with permissions ${octal}: must be 0600 or 0400 (no group/other access). Run chmod 600 on the file.`,
      USAGE_EXIT_CODE
    );
  }
  if (st.size > MAX_VAULT_SECRET_BYTES + 2) {
    throw new VaultError("VAULT_SECRET_TOO_LARGE", `Secret file exceeds ${MAX_VAULT_SECRET_BYTES} bytes.`, USAGE_EXIT_CODE);
  }
  const raw = await readFile(resolved);
  const trimmed = Buffer.from(stripSingleTrailingNewline(raw));
  wipeBuffer(raw);
  if (trimmed.byteLength === 0) {
    wipeBuffer(trimmed);
    throw new VaultError("VAULT_EMPTY_SECRET", "Secret file is empty.", USAGE_EXIT_CODE);
  }
  return trimmed;
}

function formatEntryLine(entry: VaultMetadataEntry): string {
  const extra = entry.provider === "1password" && entry.opRef
    ? `  ref=${entry.opRef}`
    : entry.totp
      ? `  totp=${entry.totp.algorithm}/${entry.totp.digits}d/${entry.totp.period}s`
      : "";
  return `${entry.alias.padEnd(24)}  ${entry.provider.padEnd(10)}  ${entry.kind.padEnd(8)}  updated=${entry.updatedAt}${extra}`;
}

function assertNoPlaintextFlag(arg: string): void {
  const split = splitLongFlag(arg);
  const flag = split ? split.flag : arg;
  if (FORBIDDEN_PLAINTEXT_FLAGS.has(flag)) {
    throw new VaultError(
      "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
      `Refused '${flag}': passing plaintext secrets in CLI arguments is forbidden (exposes secrets in argv/ps/history). Use --stdin or --value-file <0600-path>.`,
      USAGE_EXIT_CODE
    );
  }
}

export async function runVaultCli(
  argv: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  runtime: VaultCliRuntime = {}
): Promise<number> {
  const json = argv.includes("--json");
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    io.stdout.write(vaultCliHelpText);
    return 0;
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    io.stdout.write(vaultCliHelpText);
    return 0;
  }

  const store = runtime.store ?? new VaultStore({
    homeDir: runtime.homeDir,
    env: runtime.env,
    platform: runtime.platform,
    ...runtime.storeOptions
  });
  const hostPlatform = runtime.hostPlatform ?? process.platform;
  const lstatImpl = runtime.lstatFn ?? lstat;

  const writeOk = (payload: Record<string, unknown>, text: string): number => {
    if (json) io.stdout.write(`${JSON.stringify({ ok: true, ...payload })}\n`);
    else io.stdout.write(text);
    return 0;
  };

  try {
    if (subcommand === "providers") {
      const unknown = rest.filter((a) => a !== "--json");
      if (unknown.length) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", `Unexpected arguments for 'vault providers': ${unknown.join(" ")}`, USAGE_EXIT_CODE);
      }
      const report = await store.providers();
      const lines = [
        `Platform: ${report.platform} (default native provider: ${report.defaultNativeProvider ?? "none"})`,
        ...Object.values(report.providers).map(
          (p) => `  - ${p.provider.padEnd(10)}  ${p.available ? "available" : "unavailable"}${p.detail ? ` (${p.detail})` : p.reason ? ` (${p.reason})` : ""}`
        )
      ];
      return writeOk({ ...report }, `${lines.join("\n")}\n`);
    }

    if (subcommand === "list") {
      const unknown = rest.filter((a) => a !== "--json");
      if (unknown.length) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", `Unexpected arguments for 'vault list': ${unknown.join(" ")}`, USAGE_EXIT_CODE);
      }
      const items = await store.list();
      const text = items.length
        ? `${items.map(formatEntryLine).join("\n")}\n`
        : "No credentials stored in local vault.\n";
      return writeOk({ count: items.length, items }, text);
    }

    if (subcommand === "check") {
      const positionals: string[] = [];
      for (const arg of rest) {
        if (arg === "--json") continue;
        assertNoPlaintextFlag(arg);
        if (arg.startsWith("-")) {
          throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option for 'vault check': ${arg}`, USAGE_EXIT_CODE);
        }
        positionals.push(arg);
      }
      if (positionals.length !== 1) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Usage: ppilot vault check <alias> [--json]", USAGE_EXIT_CODE);
      }
      const alias = assertValidVaultAlias(positionals[0]);
      const checked = await store.check(alias);
      return writeOk(
        checked as unknown as Record<string, unknown>,
        `OK  ${checked.alias}  provider=${checked.provider}  kind=${checked.kind}  resolvable=true\n`
      );
    }

    if (subcommand === "delete") {
      let yes = false;
      let dryRun = false;
      const positionals: string[] = [];
      for (const arg of rest) {
        if (arg === "--json") continue;
        if (arg === "--yes") { yes = true; continue; }
        if (arg === "--dry-run") { dryRun = true; continue; }
        assertNoPlaintextFlag(arg);
        if (arg.startsWith("-")) {
          throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option for 'vault delete': ${arg}`, USAGE_EXIT_CODE);
        }
        positionals.push(arg);
      }
      if (positionals.length !== 1) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Usage: ppilot vault delete <alias> [--dry-run] --yes [--json]", USAGE_EXIT_CODE);
      }
      const alias = assertValidVaultAlias(positionals[0]);
      if (!dryRun && !yes) {
        throw new VaultError(
          "VAULT_CONFIRMATION_REQUIRED",
          `Deleting vault alias '${alias}' requires --yes (or preview with --dry-run).`,
          USAGE_EXIT_CODE
        );
      }
      const result = await store.delete(alias, { dryRun });
      const text = dryRun
        ? result.exists
          ? `[Dry Run] Would delete '${result.alias}' (provider=${result.provider}, kind=${result.kind}).\n`
          : `[Dry Run] Alias '${result.alias}' does not exist.\n`
        : result.deleted
          ? `Deleted '${result.alias}' (provider=${result.provider}, kind=${result.kind}).\n`
          : `Alias '${result.alias}' does not exist.\n`;
      return writeOk(result as unknown as Record<string, unknown>, text);
    }

    if (subcommand === "bind-1password") {
      let opRef: string | undefined;
      let kind: VaultSecretKind = "password";
      let totpAlgo: string | undefined;
      let totpDigits: string | undefined;
      let totpPeriod: string | undefined;
      let description: string | undefined;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--json") continue;
        assertNoPlaintextFlag(arg);
        const split = splitLongFlag(arg);
        if (!split) {
          if (arg.startsWith("-")) throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option: ${arg}`, USAGE_EXIT_CODE);
          positionals.push(arg);
          continue;
        }
        const takeVal = () => {
          const v = split.hasInlineValue ? split.inlineValue : rest[++i];
          if (v === undefined || !v.length) throw new VaultError("VAULT_INVALID_ARGUMENT", `${split.flag} requires a value.`, USAGE_EXIT_CODE);
          return v;
        };
        if (split.flag === "--ref") opRef = takeVal();
        else if (split.flag === "--kind") {
          const val = takeVal();
          if (!(VAULT_SECRET_KINDS as readonly string[]).includes(val)) {
            throw new VaultError("VAULT_INVALID_ARGUMENT", `Invalid --kind '${val}': must be password, token, or totp.`, USAGE_EXIT_CODE);
          }
          kind = val as VaultSecretKind;
        } else if (split.flag === "--totp-algo") totpAlgo = takeVal();
        else if (split.flag === "--totp-digits") totpDigits = takeVal();
        else if (split.flag === "--totp-period") totpPeriod = takeVal();
        else if (split.flag === "--description") description = takeVal();
        else throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option for 'vault bind-1password': ${split.flag}`, USAGE_EXIT_CODE);
      }

      if (positionals.length !== 1 || !opRef) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Usage: ppilot vault bind-1password <alias> --ref <op://vault/item/field> [--kind password|token|totp] [--json]", USAGE_EXIT_CODE);
      }
      const alias = assertValidVaultAlias(positionals[0]);
      const validRef = assertValidOnePasswordRef(opRef);
      const hasTotpOpts = totpAlgo !== undefined || totpDigits !== undefined || totpPeriod !== undefined;
      const totp: Partial<TotpConfig> | undefined = kind === "totp" || hasTotpOpts
        ? parseTotpConfig({ algorithm: totpAlgo, digits: totpDigits, period: totpPeriod })
        : undefined;
      const entry = await store.bindOnePassword(alias, validRef, { kind, totp, description });
      return writeOk(
        { entry },
        `Bound '${entry.alias}' -> ${entry.opRef} (provider=${entry.provider}, kind=${entry.kind})\n`
      );
    }

    if (subcommand === "set") {
      let kind: VaultSecretKind = "password";
      let useStdin = false;
      let valueFile: string | undefined;
      let totpAlgo: string | undefined;
      let totpDigits: string | undefined;
      let totpPeriod: string | undefined;
      let description: string | undefined;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--json") continue;
        assertNoPlaintextFlag(arg);
        const split = splitLongFlag(arg);
        if (!split) {
          if (arg.startsWith("-")) throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option: ${arg}`, USAGE_EXIT_CODE);
          positionals.push(arg);
          continue;
        }
        const takeVal = () => {
          const v = split.hasInlineValue ? split.inlineValue : rest[++i];
          if (v === undefined || !v.length) throw new VaultError("VAULT_INVALID_ARGUMENT", `${split.flag} requires a value.`, USAGE_EXIT_CODE);
          return v;
        };
        if (split.flag === "--stdin") {
          if (split.hasInlineValue) throw new VaultError("VAULT_INVALID_ARGUMENT", "--stdin does not take a value.", USAGE_EXIT_CODE);
          useStdin = true;
        } else if (split.flag === "--value-file") valueFile = takeVal();
        else if (split.flag === "--kind") {
          const val = takeVal();
          if (!(VAULT_SECRET_KINDS as readonly string[]).includes(val)) {
            throw new VaultError("VAULT_INVALID_ARGUMENT", `Invalid --kind '${val}': must be password, token, or totp.`, USAGE_EXIT_CODE);
          }
          kind = val as VaultSecretKind;
        } else if (split.flag === "--totp-algo") totpAlgo = takeVal();
        else if (split.flag === "--totp-digits") totpDigits = takeVal();
        else if (split.flag === "--totp-period") totpPeriod = takeVal();
        else if (split.flag === "--description") description = takeVal();
        else throw new VaultError("VAULT_INVALID_ARGUMENT", `Unknown option for 'vault set': ${split.flag}`, USAGE_EXIT_CODE);
      }

      if (positionals.length > 1) {
        throw new VaultError(
          "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
          "Refused extra positional argument on 'vault set': never pass plaintext secrets on CLI argv. Use --stdin or --value-file <0600-path>.",
          USAGE_EXIT_CODE
        );
      }
      if (positionals.length !== 1) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Usage: ppilot vault set <alias> [--kind password|token|totp] (--stdin | --value-file <path>) [--json]", USAGE_EXIT_CODE);
      }
      if (useStdin && valueFile !== undefined) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Specify either --stdin or --value-file, not both.", USAGE_EXIT_CODE);
      }
      if (!useStdin && valueFile === undefined) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", "Specify --stdin or --value-file <0600-path> to supply the secret securely.", USAGE_EXIT_CODE);
      }

      const alias = assertValidVaultAlias(positionals[0]);
      const hasTotpOpts = totpAlgo !== undefined || totpDigits !== undefined || totpPeriod !== undefined;
      let totp: Partial<TotpConfig> | undefined;
      if (hasTotpOpts) {
        const validated = parseTotpConfig({ algorithm: totpAlgo, digits: totpDigits, period: totpPeriod });
        totp = {
          ...(totpAlgo !== undefined ? { algorithm: validated.algorithm } : {}),
          ...(totpDigits !== undefined ? { digits: validated.digits } : {}),
          ...(totpPeriod !== undefined ? { period: validated.period } : {})
        };
      }

      const secretBuf = useStdin
        ? await readSecretFromStdin(runtime.stdin || process.stdin)
        : await readSecretFromValueFile(valueFile!, hostPlatform, lstatImpl);
      try {
        const entry = await store.set(alias, secretBuf, { kind, totp, description });
        return writeOk(
          { entry },
          `Stored '${entry.alias}' in ${entry.provider} (kind=${entry.kind}, updated=${entry.updatedAt})\n`
        );
      } finally {
        wipeBuffer(secretBuf);
      }
    }

    throw new VaultError(
      "VAULT_UNKNOWN_SUBCOMMAND",
      `Unknown vault subcommand '${subcommand}'. Use: set, list, delete, providers, bind-1password, check.`,
      USAGE_EXIT_CODE
    );
  } catch (error) {
    const code = error instanceof VaultError ? error.code : "VAULT_ERROR";
    const exitCode = error instanceof VaultError ? error.exitCode : 1;
    const message = redactSecretText(error instanceof Error ? error.message : String(error));
    if (json) {
      io.stderr.write(`${JSON.stringify({ ok: false, code, error: message })}\n`);
    } else {
      io.stderr.write(`[ppilot vault] (${code}) ${message}\n`);
    }
    return exitCode;
  }
}
