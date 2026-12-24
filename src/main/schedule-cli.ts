import type { Readable } from "node:stream";
import type { ScheduleCatchUpPolicy, ScheduleRepeat, TaskPermissionMode } from "../shared/tasks";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import { formatScheduleSuccess, scheduleCliHelpText } from "./schedule-cli-format";
import { isValidIanaTimezone } from "./schedules-review-hints";
import {
  CLI_USAGE_EXIT_CODE,
  dispatchManagementRequest,
  isUuid,
  readPromptInput,
  writeCliError,
  type CliIo,
  type ManagementRequester
} from "./schedules-review-cli-io";

export { scheduleCliHelpText } from "./schedule-cli-format";

export interface ParsedScheduleCliCommand {
  json: boolean;
  help?: boolean;
  promptFile?: string;
  command?: ProfilePilotManagementCommand;
}

const REPEAT_VALUES = new Set<ScheduleRepeat>(["once", "daily", "weekdays", "weekly"]);
const CATCH_UP_VALUES = new Set<ScheduleCatchUpPolicy>(["skip", "run_within_window"]);
const MODE_VALUES = new Set<TaskPermissionMode>(["manual", "plan", "acceptEdits"]);

export function parseScheduleCliArgs(args: string[]): ParsedScheduleCliCommand {
  const json = args.includes("--json");
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    return { json, help: true };
  }
  const verb = args[0];
  const rest = args.slice(1);

  if (verb === "list") return parseScheduleListArgs(rest, json);
  if (verb === "get" || verb === "show") return parseScheduleIdCommand(rest, "schedule.get", verb, json, false, false);
  if (verb === "enable") return parseScheduleEnableArgs(rest, true, json);
  if (verb === "disable" || verb === "pause") return parseScheduleEnableArgs(rest, false, json);
  if (verb === "run" || verb === "trigger") return parseScheduleIdCommand(rest, "schedule.run", verb, json, true, false);
  if (verb === "delete" || verb === "remove") return parseScheduleIdCommand(rest, "schedule.delete", verb, json, true, true);
  if (verb === "save" || verb === "create" || verb === "update") return parseScheduleSaveArgs(verb, rest, json);

  throw new Error(`不支持的 schedule 命令：${verb}。运行 ppilot schedule --help 查看用法。`);
}

function parseScheduleListArgs(rest: string[], json: boolean): ParsedScheduleCliCommand {
  let enabled: boolean | undefined;
  let missed: boolean | undefined;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--enabled") {
      if (enabled === false) throw new Error("--enabled 与 --disabled 不能同时使用。");
      enabled = true;
    } else if (token === "--disabled") {
      if (enabled === true) throw new Error("--enabled 与 --disabled 不能同时使用。");
      enabled = false;
    } else if (token === "--missed") {
      missed = true;
    } else {
      throw new Error(`schedule list 不支持参数：${token}`);
    }
  }
  return {
    json,
    command: {
      action: "schedule.list",
      ...(enabled !== undefined ? { enabled } : {}),
      ...(missed !== undefined ? { missed } : {})
    }
  };
}

function parseScheduleEnableArgs(rest: string[], enabled: boolean, json: boolean): ParsedScheduleCliCommand {
  let id: string | undefined;
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("-") && !id) { id = token.trim(); continue; }
    throw new Error(`schedule ${enabled ? "enable" : "disable"} 不支持参数：${token}`);
  }
  if (!id || !isUuid(id)) throw new Error(`schedule ${enabled ? "enable" : "disable"} 需要有效的计划 UUID。`);
  return { json, command: { action: "schedule.set_enabled", id, enabled, ...(dryRun ? { dryRun: true } : {}) } };
}

function parseScheduleIdCommand(
  rest: string[],
  action: "schedule.get" | "schedule.run" | "schedule.delete",
  label: string,
  json: boolean,
  allowDryRun: boolean,
  requireYes: boolean
): ParsedScheduleCliCommand {
  let id: string | undefined;
  let dryRun = false;
  let yes = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run" && allowDryRun) { dryRun = true; continue; }
    if (token === "--yes" && requireYes) { yes = true; continue; }
    if (!token.startsWith("-") && !id) { id = token.trim(); continue; }
    throw new Error(`schedule ${label} 不支持参数：${token}`);
  }
  if (!id || !isUuid(id)) throw new Error(`schedule ${label} 需要有效的计划 UUID。`);
  if (requireYes && !dryRun && !yes) throw new Error("schedule delete 需要显式传入 --yes（或使用 --dry-run 预览）。");
  if (action === "schedule.get") return { json, command: { action, id } };
  return { json, command: { action, id, ...(dryRun ? { dryRun: true } : {}) } };
}

function parseNumberFlag(raw: string, flag: string, min: number, max: number, integer: boolean): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max || (integer && !Number.isSafeInteger(num))) {
    throw new Error(`${flag} 需要 ${min} 到 ${max} 之间的${integer ? "整数" : "数值"}。`);
  }
  return num;
}

function parseScheduleSaveArgs(verb: "save" | "create" | "update", rest: string[], json: boolean): ParsedScheduleCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let id: string | undefined;
  let name: string | undefined;
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let profile: string | undefined;
  let at: string | undefined;
  let timezone: string | undefined;
  let repeat: ScheduleRepeat | undefined;
  let catchUpPolicy: ScheduleCatchUpPolicy | undefined;
  let enabled: boolean | undefined;
  let authorization: string | undefined;
  let mode: TaskPermissionMode | undefined;
  let model: string | undefined;
  let minutes: number | undefined;
  let actions: number | undefined;
  let budgetUsd: number | undefined;
  let dryRun = false;
  const materialIds: string[] = [];
  const attachmentIds: string[] = [];
  const items: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token === "--enabled") {
      if (enabled === false) throw new Error("--enabled 与 --disabled 不能同时使用。");
      enabled = true; continue;
    }
    if (token === "--disabled") {
      if (enabled === true) throw new Error("--enabled 与 --disabled 不能同时使用。");
      enabled = false; continue;
    }
    const parsedFlag = splitLongFlag(token);
    if (!parsedFlag) {
      if (!token.startsWith("-") && verb === "update" && !id) { id = token.trim(); continue; }
      throw new Error(`schedule ${verb} 不支持位置参数或选项：${token}`);
    }
    const readVal = (msg?: string, allowLeadingDash = false) => {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: msg, allowLeadingDash });
      i = resolved.nextIndex;
      return resolved.value;
    };
    switch (parsedFlag.flag) {
      case "--id": id = readVal("--id 需要计划 UUID。").trim(); break;
      case "--name": name = readVal("--name 需要计划名称。").trim(); break;
      case "--prompt": prompt = readVal("--prompt 需要任务提示词。", true); break;
      case "--prompt-file": promptFile = readVal("--prompt-file 需要文件路径或 -。", true); break;
      case "--profile": profile = readVal("--profile 需要 Profile 名称、ID 或 __device__。").trim(); break;
      case "--at": at = readVal("--at 需要执行时间（ISO 8601 或 YYYY-MM-DDTHH:MM）。").trim(); break;
      case "--timezone": timezone = readVal("--timezone 需要有效的 IANA 时区名称。").trim(); break;
      case "--repeat": {
        const value = readVal("--repeat 只支持 once、daily、weekdays 或 weekly。").trim() as ScheduleRepeat;
        if (!REPEAT_VALUES.has(value)) throw new Error("--repeat 只支持 once、daily、weekdays 或 weekly。");
        repeat = value; break;
      }
      case "--catch-up":
      case "--catch-up-policy": {
        const value = readVal("--catch-up 只支持 skip 或 run_within_window。").trim() as ScheduleCatchUpPolicy;
        if (!CATCH_UP_VALUES.has(value)) throw new Error("--catch-up 只支持 skip 或 run_within_window。");
        catchUpPolicy = value; break;
      }
      case "--authorization": authorization = readVal("--authorization 需要授权说明。", true); break;
      case "--mode": {
        const value = readVal("--mode 只支持 manual、plan 或 acceptEdits。").trim() as TaskPermissionMode;
        if (!MODE_VALUES.has(value)) throw new Error("--mode 只支持 manual、plan 或 acceptEdits。");
        mode = value; break;
      }
      case "--model": model = readVal("--model 需要模型名称。").trim(); break;
      case "--minutes": minutes = parseNumberFlag(readVal(), "--minutes", 1, 1440, true); break;
      case "--actions": actions = parseNumberFlag(readVal(), "--actions", 1, 10000, true); break;
      case "--budget": budgetUsd = parseNumberFlag(readVal(), "--budget", Number.MIN_VALUE, 1000, false); break;
      case "--material-id": materialIds.push(readVal("--material-id 需要资料 ID。").trim()); break;
      case "--attachment-id": attachmentIds.push(readVal("--attachment-id 需要附件 ID。").trim()); break;
      case "--item": items.push(readVal("--item 需要检查项文本。", true).trim()); break;
      default: throw new Error(`schedule ${verb} 不支持参数：${parsedFlag.flag}`);
    }
  }

  if (prompt !== undefined && promptFile !== undefined) throw new Error("--prompt 与 --prompt-file 不能同时使用。");
  if (id !== undefined && !isUuid(id)) throw new Error("--id 必须是有效的 UUID。");
  if (verb === "create" && id !== undefined) throw new Error("schedule create 用于新建计划，不能传入 --id；更新已有计划请使用 schedule update 或 schedule save --id。");
  if (verb === "update" && !id) throw new Error("schedule update 需要计划 UUID（位置参数或 --id）。");
  if (timezone !== undefined && !isValidIanaTimezone(timezone)) throw new Error(`无效的 IANA 时区：${timezone}`);

  const isCreate = !id;
  if (isCreate) {
    if (!name) throw new Error("新建定时任务需要 --name <名称>。");
    if (prompt === undefined && promptFile === undefined) throw new Error("新建定时任务需要 --prompt 或 --prompt-file。");
    if (!at) throw new Error("新建定时任务需要 --at <ISO时间|YYYY-MM-DDTHH:MM>。");
    timezone = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }

  const limits = {
    ...(minutes !== undefined ? { minutes } : {}),
    ...(actions !== undefined ? { actions } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {})
  };
  const task: Record<string, unknown> = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(authorization !== undefined ? { authorization } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(materialIds.length ? { materialIds } : {}),
    ...(attachmentIds.length ? { attachmentIds } : {}),
    ...(items.length ? { items } : {}),
    ...(Object.keys(limits).length ? { limits } : {})
  };
  const payload: Record<string, unknown> = {
    ...(id ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(Object.keys(task).length ? { task } : {}),
    ...(at !== undefined ? { at } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(catchUpPolicy !== undefined ? { catchUpPolicy } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(dryRun ? { dryRun: true } : {})
  };

  if (!isCreate && Object.keys(payload).filter((key) => key !== "id" && key !== "dryRun").length === 0 && !promptFile) {
    throw new Error("更新定时任务至少需要指定一个待修改字段。");
  }
  return {
    json,
    ...(promptFile !== undefined ? { promptFile } : {}),
    command: { action: "schedule.save", input: payload, ...(dryRun ? { dryRun: true } : {}) }
  };
}

export async function runScheduleCli(
  args: string[],
  io: CliIo,
  runtime: { request: ManagementRequester; stdin?: Readable }
): Promise<number> {
  const wantsJson = args.includes("--json");
  let parsed: ParsedScheduleCliCommand;
  try {
    parsed = parseScheduleCliArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeCliError(io, wantsJson, "INVALID_ARGUMENTS", message);
    return CLI_USAGE_EXIT_CODE;
  }
  if (parsed.help || !parsed.command) {
    io.stdout.write(scheduleCliHelpText());
    return 0;
  }

  let command = parsed.command;
  if (parsed.promptFile !== undefined && command.action === "schedule.save" && command.input) {
    try {
      const prompt = await readPromptInput(parsed.promptFile, runtime.stdin);
      const input = command.input as Record<string, unknown>;
      const existingTask = (input.task && typeof input.task === "object" ? input.task : {}) as Record<string, unknown>;
      command = { ...command, input: { ...input, task: { ...existingTask, prompt } } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeCliError(io, parsed.json, "INVALID_PROMPT_FILE", message);
      return CLI_USAGE_EXIT_CODE;
    }
  }

  const dispatched = await dispatchManagementRequest(runtime.request, command, io, parsed.json);
  if (!dispatched.response) return dispatched.exitCode;
  if (parsed.json) io.stdout.write(`${JSON.stringify(dispatched.response, null, 2)}\n`);
  else io.stdout.write(formatScheduleSuccess(command.action, dispatched.response.data as Record<string, unknown>));
  return 0;
}
