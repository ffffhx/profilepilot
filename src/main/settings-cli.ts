import { promises as fs } from "node:fs";
import type { Readable } from "node:stream";
import {
  CLI_USAGE_EXIT_CODE,
  dispatchManagementRequest,
  writeCliError,
  type CliIo,
  type ManagementRequester
} from "./schedules-review-cli-io";
import { formatSettingsOutput, settingsCliHelpText } from "./settings-cli-format";
import { parseSettingsCliArgs, type ParsedSettingsCliCommand } from "./settings-cli-parse";
import { MAX_GLOBAL_INSTRUCTION_BYTES } from "./settings-management";

export { normalizeInstructionTarget, parseSettingsCliArgs, type ParsedSettingsCliCommand } from "./settings-cli-parse";
export { settingsCliHelpText } from "./settings-cli-format";

async function readInstructionContentFile(filePath: string, stdin?: Readable): Promise<string> {
  if (filePath === "-") {
    const stream = stdin || process.stdin;
    return new Promise<string>((resolve, reject) => {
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
        if (bytes > MAX_GLOBAL_INSTRUCTION_BYTES) {
          cleanup();
          reject(new Error("全局指令内容超过 1MB，请拆分后再保存。"));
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
  }
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error(`--file 目标不是普通文件：${filePath}`);
  if (stat.size > MAX_GLOBAL_INSTRUCTION_BYTES) {
    throw new Error("全局指令内容超过 1MB，请拆分后再保存。");
  }
  const text = await fs.readFile(filePath, "utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_GLOBAL_INSTRUCTION_BYTES) {
    throw new Error("全局指令内容超过 1MB，请拆分后再保存。");
  }
  return text;
}

export async function runSettingsCli(
  args: string[],
  io: CliIo,
  runtime: { request: ManagementRequester; stdin?: Readable }
): Promise<number> {
  const wantsJson = args.includes("--json");
  let parsed: ParsedSettingsCliCommand;
  try {
    parsed = parseSettingsCliArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeCliError(io, wantsJson, "INVALID_ARGUMENTS", message);
    return CLI_USAGE_EXIT_CODE;
  }
  if (parsed.help || !parsed.command) {
    io.stdout.write(settingsCliHelpText());
    return 0;
  }

  let command = parsed.command;
  if (parsed.contentFile !== undefined && command.action === "settings.instructions.write") {
    try {
      const content = await readInstructionContentFile(parsed.contentFile, runtime.stdin);
      command = { ...command, content };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeCliError(io, parsed.json, "INVALID_INSTRUCTION_FILE", message);
      return CLI_USAGE_EXIT_CODE;
    }
  }

  const dispatched = await dispatchManagementRequest(runtime.request, command, io, parsed.json);
  if (!dispatched.response) return dispatched.exitCode;
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify(dispatched.response, null, 2)}\n`);
  } else {
    io.stdout.write(formatSettingsOutput(command, dispatched.response.data as Record<string, unknown>, parsed.view));
  }
  return 0;
}
