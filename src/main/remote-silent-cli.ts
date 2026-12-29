import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import { RemoteControlConnection, RemoteSessionStore, remoteError, type RemoteSession } from "./remote-control-client";
import { commandGuidance, type ControlCliCommands } from "./control-cli-contract";
import { controlRecovery } from "../shared/control-recovery";
import { extractFlagName, resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";

export const silentRemoteCommands: ControlCliCommands = {
  "silent-status": {
    summary: "只读探测目标主机后台静默通道能力与开关状态（不抢焦点、无需接管租约）",
    options: ["--json", "--device", "--session"],
    example: ["silent-status", "--device", "paired:HOST_ID", "--json"]
  },
  exec: {
    summary: "在目标主机后台无窗口执行命令（支持 argv 或受控 shell，不抢焦点）",
    options: ["--json", "--device", "--session", "--cwd", "--env", "--stdin-text", "--stdin-file", "--timeout-ms", "--max-output-bytes", "--encoding", "--shell", "--command", "--request-id"],
    example: ["exec", "--device", "paired:HOST_ID", "--json", "--", "cmd", "/c", "echo", "hello"]
  },
  file: {
    summary: "通过后台静默通道读写远端文件（read/write/stat/list/hash，原子写 + baseSha256 乐观锁）",
    options: ["--json", "--device", "--session", "--path", "--offset", "--max-bytes", "--encoding", "--follow-symlinks", "--output", "--input", "--text", "--stdin", "--base-sha256", "--create-only", "--create-parents", "--mode", "--cursor", "--limit", "--include-hidden", "--algorithm", "--request-id"],
    example: ["file", "stat", "--device", "paired:HOST_ID", "--path", "C:\\Users\\demo\\file.txt", "--json"]
  }
};

export const silentRemoteHelpLines = () => `  silent-status (--device <ID> | --session <ID>)  探测后台静默通道能力（无需桌面接管租约）
  exec (--device <ID> | --session <ID>) [--cwd DIR] [--env K=V]... [--timeout-ms 100..120000]
      (--shell <powershell|cmd|bash|zsh|sh> --command <SCRIPT> | -- <argv0> [argv...])
  file read (--device <ID> | --session <ID>) --path <远端路径> [--offset N] [--max-bytes N] [--encoding utf8|base64] [--output <本机路径>]
  file write (--device <ID> | --session <ID>) --path <远端路径> (--input <本机路径> | --text <文本> | --stdin) [--base-sha256 <64hex> | --create-only] [--create-parents]
  file <stat|list|hash> (--device <ID> | --session <ID>) --path <远端路径> [--cursor C] [--limit 1..500] [--include-hidden]`;

export function isSilentSubcommand(word?: string): boolean {
  return word === "silent-status" || word === "exec" || word === "file";
}

type Io = { stdout: { write(value: string): unknown }; stderr: { write(value: string): unknown } };
export interface RemoteSilentRuntime { homeDir?: string; env?: NodeJS.ProcessEnv; stdin?: Readable; }

export interface RemoteSilentCommand {
  op: "capabilities" | "exec" | "file.read" | "file.write" | "file.stat" | "file.list" | "file.hash";
  json: boolean;
  deviceId?: string;
  session?: string;
  requestId?: string;
  params: Record<string, unknown>;
  stdinFile?: string;
  inputFile?: string;
  inputStdin?: boolean;
  inputText?: string;
  outputFile?: string;
  explicitEncoding?: "utf8" | "base64";
  timeoutMs?: number;
}

const HEX32 = /^[a-f0-9]{32}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SHELLS = new Set(["powershell", "cmd", "bash", "zsh", "sh"]);
const MAX_STDIN_BYTES = 262144;
const MAX_FILE_WRITE_BYTES = 2097152;
const MAX_FILE_READ_BYTES = 2097152;

const EXIT_69_CODES = new Set([
  "REMOTE_APP_NOT_RUNNING",
  "REMOTE_UPDATE_REQUIRED",
  "REMOTE_PLATFORM_UNAVAILABLE",
  "SANDBOX_SOCKET_EPERM",
  "SILENT_HOST_UPDATE_REQUIRED",
  "SILENT_DISABLED",
  "SILENT_ELEVATED_USER_BLOCKED",
  "SILENT_SYSTEM_FORBIDDEN",
  "SILENT_UNAVAILABLE"
]);

const EXIT_75_CODES = new Set([
  "SILENT_EXEC_TIMEOUT",
  "SILENT_OUTCOME_UNKNOWN",
  "REMOTE_OUTCOME_UNKNOWN",
  "SILENT_UNPAIRED",
  "SILENT_BUSY",
  "SILENT_CAPACITY",
  "AUTOMATION_ROUTE_CHANGED",
  "AUTOMATION_CLI_SESSION_ENDED",
  "AUTOMATION_SESSION_NOT_FOUND"
]);

function parseStrictInt(raw: string, name: string, min: number, max: number, bad: (msg: string) => never): number {
  if (!/^-?\d+$/.test(raw)) bad(`--${name} 需要整数。`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) bad(`--${name} 需要 ${min} 到 ${max} 之间的整数。`);
  return n;
}

export function parseRemoteSilentArgs(args: string[]): RemoteSilentCommand {
  const bad = (message: string): never => { throw remoteError("REMOTE_INVALID_ARGUMENTS", message); };
  if (!args.length || !isSilentSubcommand(args[0])) bad("不支持的静默通道子命令。");

  const booleans = new Set(["json", "follow-symlinks", "create-only", "create-parents", "stdin", "include-hidden"]);
  const repeatable = new Set(["env"]);
  const known = new Set([
    ...booleans,
    "device", "session", "request-id",
    "cwd", "env", "stdin-text", "stdin-file", "timeout-ms", "max-output-bytes", "encoding", "shell", "command",
    "path", "offset", "max-bytes", "output", "input", "text", "base-sha256", "mode", "cursor", "limit", "algorithm"
  ]);

  const words: string[] = [];
  const options = new Map<string, string | true>();
  const envEntries: string[] = [];
  let argvAfterDash: string[] | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      argvAfterDash = args.slice(i + 1);
      break;
    }
    const parsedFlag = splitLongFlag(arg);
    if (!parsedFlag) {
      words.push(arg);
      continue;
    }
    const key = parsedFlag.flag.slice(2);
    if (!known.has(key)) bad(`未知参数：${extractFlagName(arg)}`);
    if (!repeatable.has(key) && options.has(key)) bad(`重复参数：${extractFlagName(arg)}`);
    if (booleans.has(key)) {
      if (parsedFlag.hasInlineValue) bad(`${parsedFlag.flag} 是布尔开关，不接受值。`);
      options.set(key, true);
    } else {
      const resolved = resolveLongFlagValue(args, i, parsedFlag, {
        onError: bad,
        missingMessage: `${parsedFlag.flag} 需要值。`,
        allowEmpty: key === "text" || key === "stdin-text" || key === "cursor",
        allowLeadingDash: key === "command" || key === "text" || key === "stdin-text" || key === "env"
      });
      if (key === "env") {
        envEntries.push(resolved.value);
      } else {
        options.set(key, resolved.value);
      }
      i = resolved.nextIndex;
    }
  }

  const get = (key: string) => options.get(key) as string | undefined;
  const requireOption = (key: string) => {
    const v = get(key);
    if (v === undefined) bad(`需要 --${key}。`);
    return v;
  };
  const deviceId = get("device");
  const session = get("session");
  if ((deviceId ? 1 : 0) + (session ? 1 : 0) !== 1) {
    bad("请指定且仅指定一个目标：--device <paired:ID> 或 --session <会话ID>。");
  }
  if (deviceId && (!deviceId.startsWith("paired:") || deviceId.length <= 7)) {
    bad("--device 必须使用 devices 返回的 paired:<ID>。");
  }
  if (session && !HEX32.test(session)) {
    bad("--session 必须是 32 位十六进制会话 ID。");
  }

  const requestId = get("request-id");
  if (requestId !== undefined && !HEX32.test(requestId)) {
    bad("--request-id 需要 32 位十六进制值。");
  }

  const allowed = new Set<string>(["json", "device", "session"]);
  const parsed: RemoteSilentCommand = {
    op: "capabilities",
    json: options.has("json"),
    deviceId,
    session,
    requestId,
    params: {}
  };

  if (words[0] === "silent-status") {
    if (words.length !== 1 || argvAfterDash !== undefined || envEntries.length > 0) {
      bad("silent-status 不接受位置参数或 --env。");
    }
    parsed.op = "capabilities";
  } else if (words[0] === "exec") {
    if (words.length !== 1) bad("exec 请使用 -- <argv...> 或 --shell/--command。");
    parsed.op = "exec";
    for (const k of ["request-id", "cwd", "stdin-text", "stdin-file", "timeout-ms", "max-output-bytes", "encoding", "shell", "command"]) {
      allowed.add(k);
    }

    const hasArgv = argvAfterDash !== undefined;
    const shell = get("shell");
    const command = get("command");
    const hasCommand = command !== undefined;
    if (hasArgv === hasCommand) bad("exec 需要且仅需要一种命令模式：-- <argv...> 或 --shell <shell> --command <script>。");
    if (hasArgv) {
      if (shell !== undefined) bad("使用 -- <argv...> 时不能同时指定 --shell。");
      if (!argvAfterDash!.length || argvAfterDash!.length > 128) bad("-- 后至少需要 1 个参数（最多 128 个）。");
      parsed.params.argv = argvAfterDash;
    } else {
      if (!shell || !SHELLS.has(shell)) bad("--shell 必须是 powershell、cmd、bash、zsh 或 sh。");
      if (!command) bad("--command 不能为空。");
      parsed.params.shell = shell;
      parsed.params.command = command;
    }

    const cwd = get("cwd");
    if (cwd !== undefined) parsed.params.cwd = cwd;

    if (envEntries.length > 0) {
      if (envEntries.length > 64) bad("--env 最多允许 64 个变量。");
      const envMap: Record<string, string> = {};
      for (const entry of envEntries) {
        const eq = entry.indexOf("=");
        if (eq <= 0) bad("--env 必须使用 KEY=VALUE 格式。");
        const k = entry.slice(0, eq);
        const v = entry.slice(eq + 1);
        if (!ENV_KEY.test(k)) bad("--env 变量名不合法。");
        envMap[k] = v;
      }
      parsed.params.env = envMap;
    }

    const stdinText = get("stdin-text");
    const stdinFile = get("stdin-file");
    if (stdinText !== undefined && stdinFile !== undefined) bad("--stdin-text 和 --stdin-file 只能选一个。");
    if (stdinText !== undefined) {
      if (Buffer.byteLength(stdinText, "utf8") > MAX_STDIN_BYTES) bad("--stdin-text 不能超过 256 KiB。");
      parsed.params.stdin = stdinText;
    }
    if (stdinFile !== undefined) parsed.stdinFile = stdinFile;

    const timeoutRaw = get("timeout-ms");
    if (timeoutRaw !== undefined) {
      const timeoutMs = parseStrictInt(timeoutRaw, "timeout-ms", 100, 120000, bad);
      parsed.params.timeoutMs = timeoutMs;
      parsed.timeoutMs = timeoutMs;
    }

    const maxOutRaw = get("max-output-bytes");
    if (maxOutRaw !== undefined) {
      parsed.params.maxOutputBytes = parseStrictInt(maxOutRaw, "max-output-bytes", 1024, 1048576, bad);
    }

    const encoding = get("encoding");
    if (encoding !== undefined) {
      if (encoding !== "utf8" && encoding !== "base64") bad("--encoding 仅支持 utf8 或 base64。");
      const validEncoding = encoding as "utf8" | "base64";
      parsed.params.encoding = validEncoding;
      parsed.explicitEncoding = validEncoding;
    }
  } else if (words[0] === "file") {
    if (words.length !== 2 || argvAfterDash !== undefined || envEntries.length > 0) {
      bad("file 子命令用法：ppilot remote file <read|write|stat|list|hash> ...");
    }
    const verb = words[1];
    if (!["read", "write", "stat", "list", "hash"].includes(verb)) {
      bad(`不支持的 file 子命令：${verb}`);
    }
    parsed.op = `file.${verb}` as RemoteSilentCommand["op"];
    allowed.add("request-id");
    allowed.add("path");
    parsed.params.path = requireOption("path");

    if (verb === "read") {
      for (const k of ["offset", "max-bytes", "encoding", "follow-symlinks", "output"]) allowed.add(k);
      const offsetRaw = get("offset");
      if (offsetRaw !== undefined) parsed.params.offset = parseStrictInt(offsetRaw, "offset", 0, Number.MAX_SAFE_INTEGER, bad);
      const maxBytesRaw = get("max-bytes");
      if (maxBytesRaw !== undefined) parsed.params.maxBytes = parseStrictInt(maxBytesRaw, "max-bytes", 1, MAX_FILE_READ_BYTES, bad);
      const encoding = get("encoding");
      if (encoding !== undefined) {
        if (encoding !== "utf8" && encoding !== "base64") bad("--encoding 仅支持 utf8 或 base64。");
        const validEncoding = encoding as "utf8" | "base64";
        parsed.params.encoding = validEncoding;
        parsed.explicitEncoding = validEncoding;
      }
      if (options.has("follow-symlinks")) parsed.params.followSymlinks = true;
      const outputFile = get("output");
      if (outputFile !== undefined) {
        parsed.outputFile = outputFile;
        // Default to base64 when saving to local file so binary files round-trip losslessly.
        if (!parsed.explicitEncoding) parsed.params.encoding = "base64";
      }
    } else if (verb === "write") {
      for (const k of ["input", "text", "stdin", "encoding", "base-sha256", "create-only", "create-parents", "mode"]) allowed.add(k);
      const inputFile = get("input");
      const inputText = get("text");
      const inputStdin = options.has("stdin");
      if (Number(inputFile !== undefined) + Number(inputText !== undefined) + Number(inputStdin) !== 1) {
        bad("file write 需要且仅需要一种内容来源：--input <文件>、--text <文本> 或 --stdin。");
      }
      parsed.inputFile = inputFile;
      parsed.inputText = inputText;
      parsed.inputStdin = inputStdin;

      const encoding = get("encoding");
      if (encoding !== undefined) {
        if (encoding !== "utf8" && encoding !== "base64") bad("--encoding 仅支持 utf8 或 base64。");
        parsed.explicitEncoding = encoding as "utf8" | "base64";
      }
      const baseSha256 = get("base-sha256");
      const createOnly = options.has("create-only");
      if (baseSha256 !== undefined && createOnly) bad("--base-sha256 和 --create-only 不能同时使用。");
      if (baseSha256 !== undefined) {
        if (!HEX64.test(baseSha256)) bad("--base-sha256 需要 64 位小写十六进制 SHA-256。");
        parsed.params.baseSha256 = baseSha256;
      }
      if (createOnly) parsed.params.createOnly = true;
      if (options.has("create-parents")) parsed.params.createParents = true;

      const modeRaw = get("mode");
      if (modeRaw !== undefined) {
        if (!/^[0-7]{3,4}$/.test(modeRaw)) bad("--mode 需要八进制权限（如 0644）。");
        const modeVal = parseInt(modeRaw, 8);
        if (modeVal < 0 || modeVal > 0o777) bad("--mode 超出 0..0777 范围。");
        parsed.params.mode = modeVal;
      }
    } else if (verb === "stat") {
      allowed.add("follow-symlinks");
      if (options.has("follow-symlinks")) parsed.params.followSymlinks = true;
    } else if (verb === "list") {
      for (const k of ["cursor", "limit", "include-hidden"]) allowed.add(k);
      const cursor = get("cursor");
      if (cursor !== undefined) {
        if (cursor.length > 1024) bad("--cursor 长度不能超过 1024。");
        parsed.params.cursor = cursor;
      }
      const limitRaw = get("limit");
      if (limitRaw !== undefined) parsed.params.limit = parseStrictInt(limitRaw, "limit", 1, 500, bad);
      if (options.has("include-hidden")) parsed.params.includeHidden = true;
    } else if (verb === "hash") {
      for (const k of ["algorithm", "follow-symlinks"]) allowed.add(k);
      const alg = get("algorithm");
      if (alg !== undefined) {
        if (alg !== "sha256") bad("--algorithm 仅支持 sha256。");
        parsed.params.algorithm = alg;
      }
      if (options.has("follow-symlinks")) parsed.params.followSymlinks = true;
    }
  }

  for (const key of options.keys()) {
    if (!allowed.has(key)) bad(`当前命令不支持 --${key}。`);
  }
  return parsed;
}

async function readStreamBounded(stream: Readable, maxBytes: number, errorCode: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw remoteError(errorCode, `输入超过大小上限（${maxBytes} 字节）。`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function hydrateLocalInputs(command: RemoteSilentCommand, stdin: Readable): Promise<void> {
  if (command.stdinFile) {
    let stat;
    try { stat = await fs.stat(command.stdinFile); } catch {
      throw remoteError("REMOTE_INVALID_ARGUMENTS", "找不到 --stdin-file 指定的本机文件。");
    }
    if (!stat.isFile() || stat.size > MAX_STDIN_BYTES) {
      throw remoteError("REMOTE_INVALID_ARGUMENTS", "--stdin-file 必须是普通文件且不超过 256 KiB。");
    }
    const raw = await fs.readFile(command.stdinFile);
    command.params.stdinBase64 = raw.toString("base64");
  }

  if (command.op === "file.write") {
    if (command.inputText !== undefined) {
      const encoding = command.explicitEncoding || "utf8";
      const decodedSize = encoding === "base64"
        ? Buffer.from(command.inputText, "base64").length
        : Buffer.byteLength(command.inputText, "utf8");
      if (decodedSize > MAX_FILE_WRITE_BYTES) {
        throw remoteError("SILENT_FILE_TOO_LARGE", "写入内容超过 2 MiB 上限。");
      }
      command.params.encoding = encoding;
      command.params.content = command.inputText;
    } else if (command.inputFile !== undefined) {
      let stat;
      try { stat = await fs.stat(command.inputFile); } catch {
        throw remoteError("REMOTE_INVALID_ARGUMENTS", "找不到 --input 指定的本机文件。");
      }
      if (!stat.isFile()) throw remoteError("REMOTE_INVALID_ARGUMENTS", "--input 必须是普通文件。");
      if (stat.size > MAX_FILE_WRITE_BYTES) throw remoteError("SILENT_FILE_TOO_LARGE", "--input 文件超过 2 MiB 单次写入上限。");
      const raw = await fs.readFile(command.inputFile);
      const encoding = command.explicitEncoding || "base64";
      command.params.encoding = encoding;
      command.params.content = encoding === "base64" ? raw.toString("base64") : raw.toString("utf8");
    } else if (command.inputStdin) {
      const raw = await readStreamBounded(stdin, MAX_FILE_WRITE_BYTES, "SILENT_FILE_TOO_LARGE");
      const encoding = command.explicitEncoding || "base64";
      command.params.encoding = encoding;
      command.params.content = encoding === "base64" ? raw.toString("base64") : raw.toString("utf8");
    }
  }
}

function exitCodeForSilentError(code: string): number {
  if (code === "REMOTE_INVALID_ARGUMENTS") return 2;
  if (EXIT_69_CODES.has(code)) return 69;
  if (EXIT_75_CODES.has(code)) return 75;
  return 1;
}

export async function runRemoteSilentCli(args: string[], io: Io = process, runtime: RemoteSilentRuntime = {}): Promise<number> {
  const home = runtime.homeDir || resolveProfilePilotHomeDir(undefined, runtime.env);
  const store = new RemoteSessionStore(home, runtime.env);
  const connection = new RemoteControlConnection(runtime.env);
  let command: RemoteSilentCommand | undefined;
  const write = (value: unknown) => io.stdout.write(JSON.stringify(value, null, command?.json ? undefined : 2) + "\n");

  try {
    command = parseRemoteSilentArgs(args);
    await hydrateLocalInputs(command, runtime.stdin || process.stdin);
    if (command.op !== "capabilities") {
      command.requestId ||= randomUUID().replaceAll("-", "");
    }

    if (command.outputFile) {
      const target = path.resolve(command.outputFile);
      try {
        await fs.lstat(target);
        throw remoteError("REMOTE_INVALID_ARGUMENTS", `--output 目标文件已存在，不覆盖已有文件：${target}`);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
    }

    let saved: RemoteSession | undefined;
    if (command.session) {
      saved = await store.read(command.session);
    }

    await connection.start(saved);
    if (connection.silentProtocol !== 1) {
      throw remoteError("REMOTE_UPDATE_REQUIRED", "当前本机 ClipRelay 应用版本不支持后台静默通道（缺少 silentProtocol: 1），请更新本机 ClipRelay。");
    }

    const callTimeoutMs = Math.min((command.timeoutMs ?? 30000) + 20000, 140000);
    const response = await connection.call({
      method: "silent",
      params: {
        ...(command.deviceId ? { deviceId: command.deviceId } : { session: command.session }),
        op: command.op,
        params: command.params,
        ...(command.requestId ? { requestId: command.requestId } : {}),
        ...(command.timeoutMs ? { timeoutMs: command.timeoutMs } : {})
      }
    }, callTimeoutMs);

    if (command.op === "exec") {
      const result = response?.result || {};
      if (result.timedOut === true) {
        write({
          ok: false,
          code: "SILENT_EXEC_TIMEOUT",
          requestId: response.requestId || command.requestId,
          protocol: response.protocol,
          instance: response.instance,
          result,
          recovery: controlRecovery("SILENT_EXEC_TIMEOUT")
        });
        return 75;
      }
      if (result.exitCode !== 0) {
        write({
          ok: false,
          code: "SILENT_EXEC_NONZERO",
          requestId: response.requestId || command.requestId,
          protocol: response.protocol,
          instance: response.instance,
          result,
          recovery: controlRecovery("SILENT_EXEC_NONZERO", { stage: "execution", actionOutcome: "completed" })
        });
        return 1;
      }
      write({ ok: true, ...response });
      return 0;
    }

    if (command.op === "file.read" && command.outputFile) {
      const res = response?.result || {};
      const resolvedOut = path.resolve(command.outputFile);
      const rawBytes = res.encoding === "base64"
        ? Buffer.from(String(res.content || ""), "base64")
        : Buffer.from(String(res.content || ""), "utf8");
      await fs.writeFile(resolvedOut, rawBytes, { mode: 0o600, flag: "wx" });
      const { content: _omitted, ...metadata } = res;
      write({
        ok: true,
        ...response,
        result: { ...metadata, outputPath: resolvedOut }
      });
      return 0;
    }

    write({ ok: true, ...response });
    return 0;
  } catch (cause) {
    const error = cause as Error & { code?: string; requestId?: string; result?: unknown };
    if (command?.session && error.code === "AUTOMATION_CLI_SESSION_ENDED") {
      await store.remove(command.session).catch(() => {});
    }
    const code = error.code || "REMOTE_FAILED";
    write({
      ok: false,
      code,
      message: error.message,
      requestId: error.requestId || command?.requestId,
      ...(error.result !== undefined ? { result: error.result } : {}),
      recovery: controlRecovery(code),
      ...(code === "REMOTE_INVALID_ARGUMENTS" ? { guidance: commandGuidance("remote", args[0], silentRemoteCommands) } : {})
    });
    if (error instanceof SyntaxError) return 2;
    return exitCodeForSilentError(code);
  } finally {
    connection.close();
  }
}
