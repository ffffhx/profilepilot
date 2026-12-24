import { promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { controlRecovery } from "../shared/control-recovery";
import {
  createSandboxSocketEpermError,
  isSandboxSocketPermissionError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE,
  SANDBOX_SOCKET_EPERM_NEXT_STEP
} from "./native-control/errors";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "./profilepilot-management-protocol";

export const CLI_USAGE_EXIT_CODE = 2;
export const CLI_SERVER_UNAVAILABLE_EXIT_CODE = 69;
export const CLI_COMMAND_FAILED_EXIT_CODE = 1;

export type CliIo = Pick<NodeJS.Process, "stdout" | "stderr">;
export type ManagementRequester = (
  command: ProfilePilotManagementCommand,
  signal?: AbortSignal
) => Promise<ProfilePilotManagementResponse>;

export function writeCliError(io: CliIo, json: boolean, code: string, message: string, extra?: Record<string, unknown>): void {
  if (json) {
    io.stderr.write(`${JSON.stringify({ ok: false, ...(extra || {}), error: { code, message } }, null, 2)}\n`);
    return;
  }
  io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
}

export async function dispatchManagementRequest(
  request: ManagementRequester,
  command: ProfilePilotManagementCommand,
  io: CliIo,
  json: boolean
): Promise<{ exitCode: number; response?: Extract<ProfilePilotManagementResponse, { ok: true }> }> {
  let response: ProfilePilotManagementResponse;
  try {
    response = await request(command);
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) {
      const wrapped = createSandboxSocketEpermError(error);
      const recovery = controlRecovery(SANDBOX_SOCKET_EPERM_CODE);
      const payload = {
        ok: false,
        code: SANDBOX_SOCKET_EPERM_CODE,
        retryable: false,
        actionOutcome: "not-executed" as const,
        nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
        recovery,
        error: {
          code: SANDBOX_SOCKET_EPERM_CODE,
          message: wrapped.message,
          retryable: false,
          actionOutcome: "not-executed" as const,
          nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
          recovery
        }
      };
      if (json) io.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
      else io.stderr.write(`[ProfilePilot] ${wrapped.message} (${SANDBOX_SOCKET_EPERM_CODE})\n`);
      return { exitCode: SANDBOX_SOCKET_EPERM_EXIT_CODE };
    }
    const candidate = error as NodeJS.ErrnoException;
    const unavailable = candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
    writeCliError(
      io,
      json,
      unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : "PROFILEPILOT_CLI_CONNECTION_ERROR",
      unavailable ? "无法连接 ProfilePilot。请先启动桌面应用后重试。" : candidate?.message || String(error)
    );
    return { exitCode: unavailable ? CLI_SERVER_UNAVAILABLE_EXIT_CODE : CLI_COMMAND_FAILED_EXIT_CODE };
  }

  if (!response.ok) {
    if (json) io.stderr.write(`${JSON.stringify(response, null, 2)}\n`);
    else io.stderr.write(`[ProfilePilot] ${response.error.message} (${response.error.code})\n`);
    return { exitCode: CLI_COMMAND_FAILED_EXIT_CODE };
  }
  return { exitCode: 0, response };
}

export async function readPromptInput(promptFile: string, stdin?: Readable): Promise<string> {
  if (promptFile === "-") {
    const stream = stdin || process.stdin;
    const text = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const cleanup = () => {
        stream.off("data", onData);
        stream.off("end", onEnd);
        stream.off("error", onError);
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        bytes += buf.length;
        if (bytes > 512 * 1024) {
          cleanup();
          reject(new Error("任务提示词超过 512 KiB 限制。"));
          return;
        }
        chunks.push(buf);
      };
      const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks).toString("utf8")); };
      if (stream.readableEnded) { resolve(""); return; }
      stream.on("data", onData);
      stream.once("end", onEnd);
      stream.once("error", onError);
      stream.resume();
    });
    return cleanPromptText(text);
  }
  const text = await fs.readFile(promptFile, "utf8");
  return cleanPromptText(text);
}

function cleanPromptText(raw: string): string {
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) throw new Error("任务提示词不能为空。");
  if (cleaned.length > 30000) throw new Error("任务提示词不能超过 30000 个字符。");
  return cleaned;
}

export async function writeSecureOutputFile(filePath: string, content: string): Promise<string> {
  const resolved = path.resolve(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  try {
    const stat = await fs.lstat(resolved);
    if (stat.isSymbolicLink()) throw new Error(`拒绝写入符号链接目标：${resolved}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await fs.writeFile(resolved, content, { encoding: "utf8", mode: 0o600 });
  return resolved;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
