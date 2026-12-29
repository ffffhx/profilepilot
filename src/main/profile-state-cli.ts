import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { chromeCookieToCdpCookieParam, extractCookieHost, type CdpCookieParam, type ChromeCookieRecord, type LoginStateOriginEntry } from "./account-sync";
import { normalizeCdpPortInput } from "./cdp-client";
import { exportLoginStateOverCdp, type ExportCdpLoginStateOptions } from "./cdp-login-state";
import { extractFlagName, resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import { defaultDataDir } from "./fs-util";
import { HeadlessProfileService, isHeadlessLinuxCliMode } from "./headless-profile-service";
import { linuxStagedCookieKeyPath } from "./linux-staged-cookie-cipher";
import {
  decryptLoginStateBundle,
  encryptLoginStateBundle,
  extractOriginHost,
  filterLoginState,
  normalizeDomainFilters,
  readEncryptedLoginStateBundleWithIdentity,
  shredLoginStateBundle,
  writeEncryptedLoginStateBundle
} from "./login-state-bundle";
import { nativeControlRoot, requestNativeControl } from "./native-control/cli";
import { buildDbscAbeGuidance } from "./profile-clone-sync-commands";
import { ProfileManagerError } from "./profile-manager-error";
import { resolveProfilePilotDataDir, resolveProfilePilotHomeDir } from "./profilepilot-home";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "./profilepilot-management-protocol";

const USAGE_EXIT_CODE = 2;
const COMMAND_FAILED_EXIT_CODE = 1;
const MAX_PASSPHRASE_BYTES = 4096;

const FORBIDDEN_PLAINTEXT_PASSPHRASE_FLAGS = new Set([
  "--passphrase",
  "-p",
  "--password",
  "--pass",
  "--secret",
  "--key",
  "--token"
]);

export const STATE_TRANSFER_LIMITATIONS = [
  "Encrypted bundles carry cookies and per-origin localStorage only (SessionStorage and IndexedDB are excluded; native:* extension exports carry cookies only).",
  "Hardware-bound DBSC / Chrome ABE / device-bound SSO sessions (e.g. Google / TPM / Secure Enclave) cannot be migrated across machines or profiles.",
  "live_web_auth_verified is always false; open target websites after import to confirm active authentication."
] as const;

export const profileStateCliHelpText = `ppilot browser profile state · 跨机加密登录态包导入导出（零明文落盘）

用法：
  ppilot browser profile state export [<源名称|ID>] --out <文件路径>
                                      [--domains <d1,d2,...>] [--include-google]
                                      [--passphrase-stdin | --passphrase-env <环境变量名>]
                                      [--cdp <端口>] [--json]

  ppilot browser profile state import <目标名称|ID> --in <文件路径>
                                      [--replace] [--launch] [--shred-input]
                                      [--passphrase-stdin | --passphrase-env <环境变量名>] [--json]

安全约束：
  - 严禁通过命令行参数传口令（--passphrase / --password / --secret 一律拒绝），防止泄露到 argv / ps / shell 历史。
  - 口令仅支持：--passphrase-stdin、--passphrase-env <VAR>，或交互式隐藏 TTY 输入。
  - 导出仅走官方协议（native:* 走已连接扩展 cookies.export；isolated:* / --cdp 走官方 CDP Storage.getCookies + 按 origin 抓取 localStorage），不破解 macOS Keychain / Windows DPAPI。
  - 加密格式：scrypt (N=32768, r=8, p=1, 随机 32B salt) + AES-256-GCM (随机 12B IV, 16B authTag, AAD 绑定版本与元数据)；原子写入 0600，导入全程内存解密零明文落盘。
  - 默认过滤 Google/YouTube 登录态（除非显式 --include-google），推荐配合 --domains 缩小导出范围。
  - 目标运行中时经 CDP 热注入 Cookies + localStorage（默认合并，--replace 先清空再写入）；目标停止时加密暂存（0600），下次 profile start 时自动注入并删除暂存文件（或加 --launch 立即启动应用）。
  - --shred-input 仅在导入/暂存验证成功后覆写并删除输入加密包。
`;

export interface ParsedProfileStateExportCommand {
  subcommand: "export";
  source?: string;
  outPath: string;
  domains: string[];
  includeGoogle: boolean;
  cdpPort?: number;
  passphraseStdin: boolean;
  passphraseEnv?: string;
  json: boolean;
}

export interface ParsedProfileStateImportCommand {
  subcommand: "import";
  target: string;
  inPath: string;
  replace: boolean;
  launch: boolean;
  shredInput: boolean;
  passphraseStdin: boolean;
  passphraseEnv?: string;
  json: boolean;
}

export type ParsedProfileStateCommand =
  | ParsedProfileStateExportCommand
  | ParsedProfileStateImportCommand;

export interface ProfileStateCliRuntime {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: Readable;
  platform?: NodeJS.Platform;
  requestManagement?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;
  exportExtensionCookies?: (profileId: string, domains?: string[]) => Promise<ChromeCookieRecord[]>;
  exportCdpLoginState?: (cdpPort: number, options?: ExportCdpLoginStateOptions) => ReturnType<typeof exportLoginStateOverCdp>;
}

function assertNoPlaintextPassphraseFlag(arg: string): void {
  const flag = extractFlagName(arg);
  if (FORBIDDEN_PLAINTEXT_PASSPHRASE_FLAGS.has(flag.toLowerCase())) {
    throw new ProfileManagerError(
      `已拒绝参数 '${flag}'：禁止在命令行参数中传递明文口令（会暴露在 argv / ps / 历史记录中）。请改用 --passphrase-stdin、--passphrase-env <环境变量名> 或交互式隐藏 TTY 输入。`,
      "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN"
    );
  }
}

function formatSafeArgForError(token: string): string {
  return token.startsWith("-") ? extractFlagName(token) : token;
}

const EXPORT_BOOLEAN_FLAGS = new Set(["--json", "--include-google", "--passphrase-stdin"]);
const IMPORT_BOOLEAN_FLAGS = new Set(["--json", "--replace", "--launch", "--shred-input", "--passphrase-stdin"]);

function rejectInlineValueOnBooleanFlag(
  token: string,
  booleanFlags: ReadonlySet<string>,
  fail: (message: string) => never
): void {
  const parsed = splitLongFlag(token);
  if (parsed?.hasInlineValue && booleanFlags.has(parsed.flag)) {
    fail(`${parsed.flag} 是布尔开关，不接受值。`);
  }
}

function parseDomainsCsv(raw: string, into: string[]): number {
  const normalized = normalizeDomainFilters([raw]);
  for (const domain of normalized) {
    into.push(domain);
  }
  return normalized.length;
}

function validateEnvVarName(name: string): string {
  const trimmed = String(name || "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new ProfileManagerError(
      "--passphrase-env 需要合法的环境变量名（如 PPILOT_STATE_PASSPHRASE），而不是口令本身。",
      "LOGIN_STATE_INVALID_ENV_NAME"
    );
  }
  return trimmed;
}

export function parseProfileStateCliArgs(rest: string[]): ParsedProfileStateCommand {
  const sub = rest[0];
  if (sub !== "export" && sub !== "import") {
    throw new ProfileManagerError(
      "用法：ppilot browser profile state <export|import> ...（运行 ppilot browser profile state --help 查看详情）。",
      "INVALID_ARGUMENTS"
    );
  }
  const tokens = rest.slice(1);
  const fail = (message: string): never => {
    throw new ProfileManagerError(message, "INVALID_ARGUMENTS");
  };

  if (sub === "export") {
    let source: string | undefined;
    let outPath: string | undefined;
    const domains: string[] = [];
    let domainsFlagProvided = false;
    let includeGoogle = false;
    let cdpPort: number | undefined;
    let passphraseStdin = false;
    let passphraseEnv: string | undefined;
    let json = false;

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      assertNoPlaintextPassphraseFlag(token);
      rejectInlineValueOnBooleanFlag(token, EXPORT_BOOLEAN_FLAGS, fail);
      if (token === "--json") { json = true; continue; }
      if (token === "--include-google") { includeGoogle = true; continue; }
      if (token === "--passphrase-stdin") { passphraseStdin = true; continue; }

      const parsed = splitLongFlag(token);
      if (parsed?.flag === "--out" || parsed?.flag === "--output") {
        const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: "--out 需要输出文件路径。" });
        outPath = resolved.value;
        i = resolved.nextIndex;
      } else if (parsed?.flag === "--domains" || parsed?.flag === "--domain") {
        domainsFlagProvided = true;
        const resolved = resolveLongFlagValue(tokens, i, parsed, {
          onError: fail,
          missingMessage: `${parsed.flag} 需要逗号分隔的域名白名单。`
        });
        const added = parseDomainsCsv(resolved.value, domains);
        if (added === 0) {
          fail(`${parsed.flag} 需要至少一个有效域名（不能仅包含空白、逗号或点号），已拒绝回退为全量导出。`);
        }
        i = resolved.nextIndex;
      } else if (parsed?.flag === "--passphrase-env") {
        const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: "--passphrase-env 需要环境变量名。" });
        passphraseEnv = validateEnvVarName(resolved.value);
        i = resolved.nextIndex;
      } else if (parsed?.flag === "--cdp") {
        const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: "--cdp 需要 1024-65535 之间的端口。" });
        if (!/^\d+$/.test(resolved.value.trim())) {
          fail("--cdp 需要 1024-65535 之间的整数端口。");
        }
        const normalizedPort = normalizeCdpPortInput(Number(resolved.value.trim()));
        if (normalizedPort === null) fail("--cdp 需要 1024-65535 之间的整数端口。");
        cdpPort = normalizedPort ?? undefined;
        i = resolved.nextIndex;
      } else if (parsed?.flag === "--source" || parsed?.flag === "--from") {
        const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要源 Profile 名称或 ID。` });
        source = resolved.value;
        i = resolved.nextIndex;
      } else if (!token.startsWith("-") && source === undefined) {
        source = token;
      } else {
        fail(`未知参数：${formatSafeArgForError(token)}。运行 ppilot browser profile state --help 查看用法。`);
      }
    }

    const normalizedDomains = normalizeDomainFilters(domains);
    if (domainsFlagProvided && normalizedDomains.length === 0) {
      fail("--domains 规范化后为空，已拒绝回退为全量导出。");
    }
    if (passphraseStdin && passphraseEnv) {
      fail("不能同时指定 --passphrase-stdin 和 --passphrase-env。");
    }
    if (!outPath || !outPath.trim()) {
      return fail("state export 需要 --out <输出文件路径>。");
    }
    if (!source && cdpPort === undefined) {
      return fail("state export 需要指定源 Profile 名称/ID，或传入 --cdp <端口>。");
    }

    return {
      subcommand: "export",
      ...(source ? { source: source.trim() } : {}),
      outPath: outPath.trim(),
      domains: normalizedDomains,
      includeGoogle,
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      passphraseStdin,
      ...(passphraseEnv ? { passphraseEnv } : {}),
      json
    };
  }

  // sub === "import"
  let target: string | undefined;
  let inPath: string | undefined;
  let replace = false;
  let launch = false;
  let shredInput = false;
  let passphraseStdin = false;
  let passphraseEnv: string | undefined;
  let json = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    assertNoPlaintextPassphraseFlag(token);
    rejectInlineValueOnBooleanFlag(token, IMPORT_BOOLEAN_FLAGS, fail);
    if (token === "--json") { json = true; continue; }
    if (token === "--replace") { replace = true; continue; }
    if (token === "--launch") { launch = true; continue; }
    if (token === "--shred-input") { shredInput = true; continue; }
    if (token === "--passphrase-stdin") { passphraseStdin = true; continue; }

    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--in" || parsed?.flag === "--input") {
      const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: "--in 需要加密包文件路径。" });
      inPath = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--passphrase-env") {
      const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: "--passphrase-env 需要环境变量名。" });
      passphraseEnv = validateEnvVarName(resolved.value);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--target" || parsed?.flag === "--to") {
      const resolved = resolveLongFlagValue(tokens, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要目标 Profile 名称或 ID。` });
      target = resolved.value;
      i = resolved.nextIndex;
    } else if (!token.startsWith("-") && target === undefined) {
      target = token;
    } else {
      fail(`未知参数：${formatSafeArgForError(token)}。运行 ppilot browser profile state --help 查看用法。`);
    }
  }

  if (passphraseStdin && passphraseEnv) {
    fail("不能同时指定 --passphrase-stdin 和 --passphrase-env。");
  }
  if (!target || !target.trim()) {
    return fail("state import 需要目标 Profile 名称或 ID。");
  }
  if (!inPath || !inPath.trim()) {
    return fail("state import 需要 --in <加密包文件路径>。");
  }

  return {
    subcommand: "import",
    target: target.trim(),
    inPath: inPath.trim(),
    replace,
    launch,
    shredInput,
    passphraseStdin,
    ...(passphraseEnv ? { passphraseEnv } : {}),
    json
  };
}

function stripSingleTrailingNewline(buf: Buffer): Buffer {
  if (buf.length >= 2 && buf[buf.length - 2] === 0x0d && buf[buf.length - 1] === 0x0a) {
    return buf.subarray(0, buf.length - 2);
  }
  if (buf.length >= 1 && buf[buf.length - 1] === 0x0a) {
    return buf.subarray(0, buf.length - 1);
  }
  return buf;
}

function assertNonEmptyPassphraseBuffer(buf: Buffer, emptyMessage: string): Buffer {
  if (buf.byteLength > MAX_PASSPHRASE_BYTES) {
    buf.fill(0);
    throw new ProfileManagerError(
      `口令长度超过上限（${MAX_PASSPHRASE_BYTES} 字节）。`,
      "LOGIN_STATE_PASSPHRASE_TOO_LONG"
    );
  }
  if (buf.byteLength === 0 || buf.toString("utf8").trim().length === 0) {
    buf.fill(0);
    throw new ProfileManagerError(emptyMessage, "LOGIN_STATE_EMPTY_PASSPHRASE");
  }
  return buf;
}

async function readPassphraseFromStream(stdin: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.byteLength;
    if (total > MAX_PASSPHRASE_BYTES + 2) {
      chunks.forEach((c) => c.fill(0));
      throw new ProfileManagerError(
        `口令长度超过上限（${MAX_PASSPHRASE_BYTES} 字节）。`,
        "LOGIN_STATE_PASSPHRASE_TOO_LONG"
      );
    }
    chunks.push(buf);
  }
  const combined = Buffer.concat(chunks);
  chunks.forEach((c) => c.fill(0));
  const trimmed = Buffer.from(stripSingleTrailingNewline(combined));
  combined.fill(0);
  return assertNonEmptyPassphraseBuffer(trimmed, "未从 stdin 读取到有效口令（口令不能为空或仅包含空白字符）。");
}

async function readHiddenTtyPassphrase(
  stdin: NodeJS.ReadStream,
  stderr: Pick<NodeJS.WriteStream, "write">,
  promptText: string
): Promise<Buffer> {
  if (typeof stdin.setRawMode !== "function") {
    throw new ProfileManagerError(
      "当前终端不支持无回显输入（setRawMode 不可用），已拒绝读取口令。请改用 --passphrase-stdin 或 --passphrase-env <环境变量名>。",
      "LOGIN_STATE_TTY_RAW_MODE_UNAVAILABLE"
    );
  }
  const wasRaw = Boolean(stdin.isRaw);
  try {
    stdin.setRawMode(true);
  } catch {
    throw new ProfileManagerError(
      "无法切换终端到无回显模式（setRawMode 失败），已拒绝读取口令。请改用 --passphrase-stdin 或 --passphrase-env <环境变量名>。",
      "LOGIN_STATE_TTY_RAW_MODE_UNAVAILABLE"
    );
  }

  return new Promise<Buffer>((resolve, reject) => {
    stderr.write(promptText);
    const bytes: number[] = [];
    const cleanup = (): void => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Ignore raw mode restore errors.
      }
      stdin.pause();
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      for (const byte of buf) {
        if (byte === 0x03) {
          // Ctrl+C
          bytes.fill(0);
          cleanup();
          stderr.write("\n");
          reject(new ProfileManagerError("已取消口令输入。", "LOGIN_STATE_PASSPHRASE_ABORTED"));
          return;
        }
        if (byte === 0x0d || byte === 0x0a) {
          cleanup();
          stderr.write("\n");
          const result = Buffer.from(bytes);
          bytes.fill(0);
          resolve(result);
          return;
        }
        if (byte === 0x7f || byte === 0x08) {
          bytes.pop();
          continue;
        }
        if (bytes.length >= MAX_PASSPHRASE_BYTES) {
          bytes.fill(0);
          cleanup();
          stderr.write("\n");
          reject(
            new ProfileManagerError(
              `口令长度超过上限（${MAX_PASSPHRASE_BYTES} 字节），已拒绝截断。`,
              "LOGIN_STATE_PASSPHRASE_TOO_LONG"
            )
          );
          return;
        }
        bytes.push(byte);
      }
    };
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function resolvePassphrase(
  parsed: ParsedProfileStateCommand,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  runtime: ProfileStateCliRuntime
): Promise<Buffer> {
  const env = runtime.env || process.env;
  if (parsed.passphraseEnv) {
    const raw = env[parsed.passphraseEnv];
    if (typeof raw !== "string") {
      throw new ProfileManagerError(
        `环境变量 ${parsed.passphraseEnv} 未设置或为空，无法读取加密口令。`,
        "LOGIN_STATE_EMPTY_PASSPHRASE"
      );
    }
    return assertNonEmptyPassphraseBuffer(
      Buffer.from(raw, "utf8"),
      `环境变量 ${parsed.passphraseEnv} 为空或仅包含空白字符，无法读取加密口令。`
    );
  }

  const stdin = runtime.stdin || process.stdin;
  if (parsed.passphraseStdin) {
    return readPassphraseFromStream(stdin);
  }

  const ttyStdin = stdin as NodeJS.ReadStream;
  if (!ttyStdin.isTTY) {
    throw new ProfileManagerError(
      "非交互终端必须通过 --passphrase-stdin 或 --passphrase-env <环境变量名> 提供口令（禁止在命令行参数中传明文口令）。",
      "LOGIN_STATE_PASSPHRASE_REQUIRED"
    );
  }

  const first = assertNonEmptyPassphraseBuffer(
    await readHiddenTtyPassphrase(ttyStdin, io.stderr, "Enter passphrase for login-state bundle: "),
    "口令不能为空或仅包含空白字符。"
  );
  if (parsed.subcommand === "export") {
    const second = await readHiddenTtyPassphrase(ttyStdin, io.stderr, "Confirm passphrase: ");
    const matches = first.equals(second);
    second.fill(0);
    if (!matches) {
      first.fill(0);
      throw new ProfileManagerError("两次输入的口令不一致。", "LOGIN_STATE_PASSPHRASE_MISMATCH");
    }
  }
  return first;
}

async function resolveCanonicalPathForOverlapCheck(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    try {
      const parentReal = await fs.realpath(path.dirname(resolved));
      return path.join(parentReal, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

function pathsOverlap(candidate: string, protectedPath: string): boolean {
  if (candidate === protectedPath) return true;
  const prefix = protectedPath.endsWith(path.sep) ? protectedPath : `${protectedPath}${path.sep}`;
  return candidate.startsWith(prefix);
}

async function assertNotInternalStagedStatePath(
  filePath: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  flagName: "--in" | "--out"
): Promise<void> {
  const dataDir = env.CPM_DATA_DIR?.trim() ? path.resolve(env.CPM_DATA_DIR.trim()) : defaultDataDir(env);
  const ppDataDir = resolveProfilePilotDataDir(homeDir, env);
  const protectedPaths = [
    path.join(dataDir, "staged-cookies"),
    path.join(ppDataDir, "staged-cookies"),
    linuxStagedCookieKeyPath(homeDir, env)
  ];
  const resolvedCandidate = path.resolve(filePath);
  const canonicalCandidate = await resolveCanonicalPathForOverlapCheck(filePath);

  for (const rawProtected of protectedPaths) {
    const resolvedProtected = path.resolve(rawProtected);
    const canonicalProtected = await resolveCanonicalPathForOverlapCheck(rawProtected);
    if (
      pathsOverlap(resolvedCandidate, resolvedProtected) ||
      pathsOverlap(canonicalCandidate, canonicalProtected)
    ) {
      throw new ProfileManagerError(
        `拒绝使用 ProfilePilot 内部暂存/密钥路径作为 ${flagName} 参数。`,
        "LOGIN_STATE_UNSAFE_PATH"
      );
    }
  }
}

async function sendManagementCommand(
  command: ProfilePilotManagementCommand,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  requestManagement?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>
): Promise<ProfilePilotManagementResponse> {
  if (requestManagement) {
    try {
      return await requestManagement(command);
    } catch (error) {
      const candidate = error as NodeJS.ErrnoException;
      const unavailable =
        candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
      if (unavailable) {
        if (isHeadlessLinuxCliMode(env, platform)) {
          return new HeadlessProfileService({ homeDir, env, platform }).execute(command);
        }
        throw new ProfileManagerError("无法连接 ProfilePilot。请先启动桌面应用后重试。", "PROFILEPILOT_APP_NOT_RUNNING");
      }
      throw error;
    }
  }
  return new HeadlessProfileService({ homeDir, env, platform }).execute(command);
}

function collectSafeDomains(
  cookies: readonly CdpCookieParam[],
  origins: readonly LoginStateOriginEntry[]
): string[] {
  const domains = new Set<string>();
  for (const cookie of cookies) {
    const host = extractCookieHost(cookie);
    if (host) domains.add(host);
  }
  for (const entry of origins) {
    const host = extractOriginHost(entry.origin);
    if (host) domains.add(host);
  }
  return [...domains].sort();
}

export async function runProfileStateCli(
  rest: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  runtime: ProfileStateCliRuntime = {}
): Promise<number> {
  const jsonFlag = rest.includes("--json");
  if (
    !rest.length ||
    rest[0] === "--help" ||
    rest[0] === "-h" ||
    rest[0] === "help" ||
    rest.includes("--help") ||
    rest.includes("-h")
  ) {
    io.stdout.write(profileStateCliHelpText);
    return 0;
  }

  let parsed: ParsedProfileStateCommand;
  try {
    parsed = parseProfileStateCliArgs(rest);
  } catch (error) {
    const candidate = error as { code?: string; message?: string };
    const code = typeof candidate?.code === "string" ? candidate.code : "INVALID_ARGUMENTS";
    const message = typeof candidate?.message === "string" ? candidate.message : String(error);
    if (jsonFlag) {
      io.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } }, null, 2)}\n`);
    } else {
      io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
    }
    return USAGE_EXIT_CODE;
  }

  const env = runtime.env || process.env;
  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (parsed.passphraseEnv) {
    delete childEnv[parsed.passphraseEnv];
  }
  const platform = runtime.platform ?? (isHeadlessLinuxCliMode(env) ? "linux" : process.platform);
  const homeDir = runtime.homeDir || resolveProfilePilotHomeDir(undefined, env);

  const writeError = (error: unknown): number => {
    const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
    const code = typeof candidate?.code === "string" ? candidate.code : "LOGIN_STATE_TRANSFER_FAILED";
    const message = typeof candidate?.message === "string" ? candidate.message : String(error);
    if (parsed.json) {
      io.stderr.write(
        `${JSON.stringify(
          {
            ok: false,
            error: {
              code,
              message,
              ...(candidate?.details === undefined ? {} : { details: candidate.details })
            }
          },
          null,
          2
        )}\n`
      );
    } else {
      io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
    }
    const usageError =
      code === "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN" ||
      code === "LOGIN_STATE_EMPTY_PASSPHRASE" ||
      code === "LOGIN_STATE_PASSPHRASE_REQUIRED" ||
      code === "LOGIN_STATE_PASSPHRASE_TOO_LONG" ||
      code === "LOGIN_STATE_TTY_RAW_MODE_UNAVAILABLE" ||
      code === "LOGIN_STATE_INVALID_ENV_NAME" ||
      code === "INVALID_ARGUMENTS";
    return usageError ? USAGE_EXIT_CODE : COMMAND_FAILED_EXIT_CODE;
  };

  let passphraseBuf: Buffer | null = null;
  try {
    const guidance = buildDbscAbeGuidance(platform, { operation: "account-sync" });
    const exportCdp = runtime.exportCdpLoginState ?? exportLoginStateOverCdp;

    if (parsed.subcommand === "export") {
      await assertNotInternalStagedStatePath(parsed.outPath, homeDir, env, "--out");
      passphraseBuf = await resolvePassphrase(parsed, io, runtime);

      let sourceKind: "isolated" | "native" | "cdp";
      let sourceMeta: Record<string, unknown>;
      let cookies: CdpCookieParam[];
      let origins: LoginStateOriginEntry[];
      let domains: string[];
      let excludedGoogleCount: number;
      let excludedGoogleOriginCount: number;

      if (parsed.cdpPort !== undefined) {
        const exported = await exportCdp(parsed.cdpPort, {
          homeDir,
          domains: parsed.domains.length ? parsed.domains : null,
          includeGoogle: parsed.includeGoogle
        });
        sourceKind = "cdp";
        sourceMeta = {
          ...(parsed.source ? { selector: parsed.source } : {}),
          cdp_port: parsed.cdpPort
        };
        cookies = exported.cookies;
        origins = exported.origins;
        domains = exported.domains;
        excludedGoogleCount = exported.excludedGoogleCount;
        excludedGoogleOriginCount = exported.excludedGoogleOriginCount;
      } else {
        const getRes = await sendManagementCommand(
          { action: "profile.get", selector: parsed.source as string },
          homeDir,
          childEnv,
          platform,
          runtime.requestManagement
        );
        if (!getRes.ok) {
          throw new ProfileManagerError(getRes.error.message, getRes.error.code);
        }
        const profile = (getRes.data as { profile?: Record<string, unknown> })?.profile;
        if (!profile || typeof profile.id !== "string") {
          throw new ProfileManagerError(`没有找到 Profile“${parsed.source}”。`, "PROFILE_NOT_FOUND");
        }

        sourceMeta = {
          id: profile.id,
          name: profile.name,
          source: profile.source,
          ...(typeof profile.cdp_port === "number" ? { cdp_port: profile.cdp_port } : {})
        };

        if (profile.source === "native") {
          sourceKind = "native";
          let rawCookies: ChromeCookieRecord[];
          if (runtime.exportExtensionCookies) {
            rawCookies = await runtime.exportExtensionCookies(
              profile.id,
              parsed.domains.length ? parsed.domains : undefined
            );
          } else {
            const extResponse = await requestNativeControl(
              {
                requestId: `state-export-${randomUUID()}`,
                profileId: profile.id,
                method: "cookies.export",
                params: parsed.domains.length ? { domains: parsed.domains } : {}
              },
              nativeControlRoot(),
              15_000
            );
            const candidate = Array.isArray(extResponse?.cookies)
              ? extResponse.cookies
              : Array.isArray(extResponse)
                ? extResponse
                : null;
            if (!candidate) {
              throw new ProfileManagerError(
                `无法通过 ProfilePilot 扩展从 ${profile.id} 导出 Cookies（扩展未连接或返回空）。ProfilePilot 不会破解系统 Keychain/DPAPI；请先确认原生 Chrome 扩展已连接。`,
                "LOGIN_STATE_EXTENSION_EXPORT_UNAVAILABLE"
              );
            }
            rawCookies = candidate as ChromeCookieRecord[];
          }
          const converted = rawCookies
            .map((cookie) => chromeCookieToCdpCookieParam(cookie))
            .filter((cookie): cookie is CdpCookieParam => cookie !== null);
          const filtered = filterLoginState(converted, [], {
            domains: parsed.domains.length ? parsed.domains : null,
            includeGoogle: parsed.includeGoogle
          });
          cookies = filtered.cookies;
          origins = filtered.origins;
          domains = filtered.domains;
          excludedGoogleCount = filtered.excludedGoogleCount;
          excludedGoogleOriginCount = filtered.excludedGoogleOriginCount;
        } else {
          sourceKind = "isolated";
          if (profile.running !== true || typeof profile.cdp_port !== "number") {
            throw new ProfileManagerError(
              `独立 Profile“${String(profile.name || profile.id)}”当前未通过 CDP 运行。加密登录态导出仅走官方 CDP 协议（不破解系统密钥库/原始 SQLite）；请先执行 ppilot browser profile start "${profile.id}" --cdp，或传入 --cdp <端口>。`,
              "LOGIN_STATE_SOURCE_CDP_REQUIRED"
            );
          }
          const exported = await exportCdp(profile.cdp_port, {
            homeDir,
            domains: parsed.domains.length ? parsed.domains : null,
            includeGoogle: parsed.includeGoogle
          });
          cookies = exported.cookies;
          origins = exported.origins;
          domains = exported.domains;
          excludedGoogleCount = exported.excludedGoogleCount;
          excludedGoogleOriginCount = exported.excludedGoogleOriginCount;
        }
      }

      const exportedAt = new Date().toISOString();
      const envelope = await encryptLoginStateBundle(
        { exportedAt, cookies, origins },
        passphraseBuf,
        {
          domainFilter: parsed.domains.length ? parsed.domains : null,
          includeGoogle: parsed.includeGoogle,
          sourceKind,
          sourcePlatform: platform
        }
      );
      const writtenPath = await writeEncryptedLoginStateBundle(parsed.outPath, envelope);

      const summary = {
        ok: true,
        operation: "state.export",
        outPath: writtenPath,
        exportedAt,
        source: sourceMeta,
        sourceKind,
        cookieCount: cookies.length,
        originCount: origins.length,
        domains,
        domainFilter: parsed.domains.length ? parsed.domains : null,
        includeGoogle: parsed.includeGoogle,
        excludedGoogleCount,
        excludedGoogleOriginCount,
        live_web_auth_verified: false,
        verification_required: true,
        abeLimited: guidance.abeLimited,
        dbscWarning: guidance.dbscWarning,
        oauthRoutingHint: guidance.oauthRoutingHint,
        limitations: [...STATE_TRANSFER_LIMITATIONS]
      };

      if (parsed.json) {
        io.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        io.stdout.write(
          `已导出加密登录态包：${writtenPath}（Cookies ${cookies.length} 条，localStorage 站点 ${origins.length} 个` +
            `${excludedGoogleCount > 0 ? `，已默认排除 Google Cookie ${excludedGoogleCount} 条` : ""}，权限 0600）。\n` +
            `提示：${guidance.dbscWarning}\n`
        );
      }
      return 0;
    }

    // subcommand === "import"
    await assertNotInternalStagedStatePath(parsed.inPath, homeDir, env, "--in");
    const { envelope, identity: bundleIdentity } = await readEncryptedLoginStateBundleWithIdentity(parsed.inPath);
    passphraseBuf = await resolvePassphrase(parsed, io, runtime);
    const { payload } = await decryptLoginStateBundle(envelope, passphraseBuf);
    passphraseBuf.fill(0);
    passphraseBuf = null;

    const expectedOriginsCount = payload.origins.filter(
      (entry) =>
        !entry ||
        typeof entry.origin !== "string" ||
        !extractOriginHost(entry.origin) ||
        !Array.isArray(entry.localStorage) ||
        entry.localStorage.length > 0 ||
        parsed.replace
    ).length;

    const stageRes = await sendManagementCommand(
      {
        action: "profile.state.stage",
        selector: parsed.target,
        cookies: payload.cookies,
        origins: payload.origins,
        ...(parsed.replace ? { replace: true } : {})
      },
      homeDir,
      childEnv,
      platform,
      runtime.requestManagement
    );
    if (!stageRes.ok) {
      throw new ProfileManagerError(stageRes.error.message, stageRes.error.code, stageRes.error.details);
    }

    const stageData = stageRes.data as {
      profile?: Record<string, unknown>;
      deliveryMode?: "live_cdp" | "staged_encrypted";
      cookiesApplied?: number;
      originsApplied?: number;
      originsSkipped?: string[];
    };

    let targetProfile = stageData.profile || null;
    let deliveryMode: "live_cdp" | "staged_encrypted" | "launched_and_applied" =
      stageData.deliveryMode === "live_cdp" ? "live_cdp" : "staged_encrypted";
    let cookiesApplied = typeof stageData.cookiesApplied === "number" ? stageData.cookiesApplied : 0;
    let originsApplied = typeof stageData.originsApplied === "number" ? stageData.originsApplied : 0;
    let originsSkipped = Array.isArray(stageData.originsSkipped) ? stageData.originsSkipped : [];

    if (deliveryMode === "live_cdp") {
      if (
        originsSkipped.length > 0 ||
        cookiesApplied < payload.cookies.length ||
        originsApplied < expectedOriginsCount
      ) {
        throw new ProfileManagerError(
          `登录态注入未全部成功（Cookies ${cookiesApplied}/${payload.cookies.length}，localStorage 站点 ${originsApplied}/${expectedOriginsCount}，跳过/失败 ${originsSkipped.length} 个），已中止并保留输入文件。`,
          "CDP_LOGIN_STATE_PARTIAL_FAILURE",
          {
            cookiesRequested: payload.cookies.length,
            cookiesApplied,
            originsRequested: expectedOriginsCount,
            originsApplied,
            originsSkipped
          }
        );
      }
    }

    if (parsed.launch && deliveryMode === "staged_encrypted" && targetProfile && typeof targetProfile.id === "string") {
      const startRes = await sendManagementCommand(
        { action: "profile.start", selector: targetProfile.id, cdp: true },
        homeDir,
        childEnv,
        platform,
        runtime.requestManagement
      );
      if (!startRes.ok) {
        throw new ProfileManagerError(startRes.error.message, startRes.error.code, startRes.error.details);
      }
      const startData = startRes.data as {
        profile?: Record<string, unknown>;
        staged_state_applied?: {
          cookiesApplied?: number;
          originsApplied?: number;
          originsSkipped?: string[];
        };
      };
      targetProfile = startData?.profile || targetProfile;
      const applied = startData?.staged_state_applied;
      if (
        !applied ||
        typeof applied.cookiesApplied !== "number" ||
        typeof applied.originsApplied !== "number"
      ) {
        throw new ProfileManagerError(
          "目标 Profile 已启动，但未确认加密暂存登录态的应用计数；已保留输入加密包，请检查并重试。",
          "CDP_LOGIN_STATE_PARTIAL_FAILURE",
          {
            cookiesRequested: payload.cookies.length,
            cookiesApplied: 0,
            originsRequested: expectedOriginsCount,
            originsApplied: 0,
            originsSkipped: []
          }
        );
      }
      cookiesApplied = applied.cookiesApplied;
      originsApplied = applied.originsApplied;
      originsSkipped = Array.isArray(applied.originsSkipped) ? applied.originsSkipped : [];
      if (
        originsSkipped.length > 0 ||
        cookiesApplied < payload.cookies.length ||
        originsApplied < expectedOriginsCount
      ) {
        throw new ProfileManagerError(
          `目标 Profile 启动后登录态注入未全部成功（Cookies ${cookiesApplied}/${payload.cookies.length}，localStorage 站点 ${originsApplied}/${expectedOriginsCount}，跳过/失败 ${originsSkipped.length} 个），已保留暂存与输入加密包。`,
          "CDP_LOGIN_STATE_PARTIAL_FAILURE",
          {
            cookiesRequested: payload.cookies.length,
            cookiesApplied,
            originsRequested: expectedOriginsCount,
            originsApplied,
            originsSkipped
          }
        );
      }
      deliveryMode = "launched_and_applied";
    }

    let shreddedInput = false;
    if (parsed.shredInput) {
      await shredLoginStateBundle(parsed.inPath, bundleIdentity);
      shreddedInput = true;
    }

    const domains = collectSafeDomains(payload.cookies, payload.origins);
    const note =
      deliveryMode === "live_cdp"
        ? `已通过 CDP 实时注入 ${cookiesApplied} 条 Cookies 与 ${originsApplied} 个站点的 localStorage（模式：${parsed.replace ? "replace" : "merge"}）。`
        : deliveryMode === "launched_and_applied"
          ? `已启动目标 Profile 并通过 CDP 注入加密暂存的 ${cookiesApplied} 条 Cookies 与 ${originsApplied} 个站点的 localStorage，暂存文件已删除。`
          : `目标 Profile 当前未运行：已将 ${payload.cookies.length} 条 Cookies 与 ${payload.origins.length} 个站点的 localStorage 加密暂存（0600）；下次执行 ppilot browser profile start 时将自动经 CDP 注入并立即删除暂存文件。`;

    const summary = {
      ok: true,
      operation: "state.import",
      inPath: parsed.inPath,
      exportedAt: payload.exportedAt,
      target: targetProfile
        ? {
            id: targetProfile.id,
            name: targetProfile.name,
            running: Boolean(targetProfile.running),
            cdp_port: typeof targetProfile.cdp_port === "number" ? targetProfile.cdp_port : null
          }
        : { selector: parsed.target },
      deliveryMode,
      replace: parsed.replace,
      cookieCount: payload.cookies.length,
      originCount: payload.origins.length,
      cookiesApplied,
      originsApplied,
      originsSkipped,
      domains,
      shreddedInput,
      live_web_auth_verified: false,
      verification_required: true,
      abeLimited: guidance.abeLimited,
      dbscWarning: guidance.dbscWarning,
      oauthRoutingHint: guidance.oauthRoutingHint,
      note,
      limitations: [...STATE_TRANSFER_LIMITATIONS]
    };

    if (parsed.json) {
      io.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      io.stdout.write(
        `${note}${shreddedInput ? " 输入加密包已覆写并粉碎。" : ""}\n提示：${guidance.dbscWarning}\n`
      );
    }
    return 0;
  } catch (error) {
    return writeError(error);
  } finally {
    passphraseBuf?.fill(0);
  }
}
