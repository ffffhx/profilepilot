import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import {
  electronConfigurationSchema,
  electronRegistrationSchema,
  electronUpdateSchema,
  normalizeElectronRegistrationInput,
  type LocalAppManagementCommand
} from "./local-apps/management";
import type { ProfilePilotManagementResponse } from "./profilepilot-management-protocol";
import { commandGuidance, type ControlCliCommands } from "./control-cli-contract";
import { electronRouting } from "./control-routing";
import { controlRecovery } from "../shared/control-recovery";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";

export const ELECTRON_MANAGEMENT_VERBS = new Set([
  "inspect", "doctor", "connect", "configure", "register", "update",
  "start", "stop", "restart", "remove", "delete", "logs", "preview", "show"
]);

export const electronCommands: ControlCliCommands = {
  list: {
    summary: "列出已接入应用；--all 查询全部登记及实际状态",
    options: ["--json", "--all"],
    example: ["list", "--all"]
  },
  inspect: {
    summary: "只读检查实际应用身份、连接和占用",
    options: ["--json", "--session"],
    example: ["inspect", "NAME_OR_ID_FROM_LIST"],
    notes: ["名称不唯一时使用 list --all 的真实 ID；--session 只用于判断本任务的控制权。"]
  },
  doctor: {
    summary: "inspect 的只读诊断别名",
    options: ["--json", "--session"],
    example: ["doctor", "NAME_OR_ID_FROM_LIST"]
  },
  logs: {
    summary: "只读查看本地应用托管进程的输出日志",
    options: ["--json", "--tail", "--grep"],
    example: ["logs", "NAME_OR_ID_FROM_LIST", "--tail", "100"],
    notes: ["仅对 launch / service 托管进程返回最近日志；--tail 范围 1–5000。"]
  },
  start: {
    summary: "按已登记配置启动已停止的 launch / service 本地应用",
    options: ["--json"],
    example: ["start", "NAME_OR_ID_FROM_LIST"],
    notes: ["仅启动由 ProfilePilot 托管的 launch / service 目标；attach 应用由外部启动。"]
  },
  stop: {
    summary: "停止由 ProfilePilot 托管运行中的 launch / service 本地应用",
    options: ["--json"],
    example: ["stop", "NAME_OR_ID_FROM_LIST"],
    notes: ["若应用存在活动 Agent 会话则拒绝停止；外部进程需从应用自身入口退出。"]
  },
  restart: {
    summary: "重启由 ProfilePilot 托管运行中的 launch / service 本地应用",
    options: ["--json"],
    example: ["restart", "NAME_OR_ID_FROM_LIST"],
    notes: ["若应用存在活动 Agent 会话则拒绝重启。"]
  },
  connect: {
    summary: "准备已登记应用连接，不取得其他任务的控制权",
    options: ["--json", "--confirmation-token"],
    example: ["connect", "NAME_OR_ID_FROM_LIST"],
    notes: ["重启仅接受上次返回且获用户授权的确认令牌；结果未知时先 inspect。"]
  },
  configure: {
    summary: "通过受支持入口修正已登记应用启动路径",
    options: ["--json", "--params", "--params-file", "--params-stdin"],
    example: ["configure", "NAME_OR_ID_FROM_LIST", "--params-file", "./connection.json"],
    input: { ...z.toJSONSchema(electronConfigurationSchema, { io: "input" }), minProperties: 1 },
    notes: ["使用本机实际路径；原生端口和 Agent 逻辑端口不能混用。"]
  },
  update: {
    summary: "更新已停止应用的完整登记配置（名称、模式、端口、命令、环境变量、服务配置）",
    options: ["--json", "--params", "--params-file", "--params-stdin", "--dry-run"],
    example: ["update", "NAME_OR_ID_FROM_LIST", "--params-file", "./update.json"],
    input: { ...z.toJSONSchema(electronUpdateSchema, { io: "input" }), minProperties: 1 },
    notes: ["需在应用停止且无活动 Agent 会话时修改；未传入字段保持原值，--dry-run 仅校验不落盘。"]
  },
  register: {
    summary: "登记此前未接入的本地 Electron 应用或后台服务；不启动、不连接、不控制",
    options: ["--json", "--params", "--params-file", "--params-stdin", "--dry-run"],
    example: ["register", "--params-file", "./electron.json"],
    input: z.toJSONSchema(electronRegistrationSchema, { io: "input" }),
    notes: [
      "支持 launch、attach 与 service 三种模式；launch/attach 留空 agentPort 将自动分配，端口必须互不冲突。",
      "名称已存在时拒绝新增；使用 inspect/configure/update 保留已有登记和会话，--dry-run 仅校验不落盘。"
    ]
  },
  remove: {
    summary: "移除已停止应用的登记记录（保留项目文件与应用数据）",
    options: ["--json", "--yes", "--dry-run"],
    example: ["remove", "NAME_OR_ID_FROM_LIST", "--yes"],
    notes: ["破坏性操作：需显式传入 --yes 确认，或先使用 --dry-run 预检；运行中或被 Agent 占用时拒绝移除。"]
  },
  delete: {
    summary: "remove 的别名：移除已停止应用的登记记录",
    options: ["--json", "--yes", "--dry-run"],
    example: ["delete", "NAME_OR_ID_FROM_LIST", "--yes"],
    notes: ["需显式传入 --yes 确认，或先使用 --dry-run 预检；不会删除项目目录文件。"]
  },
  preview: {
    summary: "通过已认证 Gateway 捕获应用窗口的非激活预览画面",
    options: ["--json", "--out"],
    example: ["preview", "NAME_OR_ID_FROM_LIST", "--out", "./preview.jpg"],
    notes: ["只读预览，不激活窗口、不抢占控制权；指定 --out 时保存 JPEG 文件并返回元数据。"]
  },
  show: {
    summary: "通过已认证 Gateway 显示已连接应用窗口，不接管控制权",
    options: ["--json"],
    example: ["show", "NAME_OR_ID_FROM_LIST"],
    notes: ["需要应用已连接 Gateway；不会接管或中断当前 Agent 会话。"]
  }
};

export function isElectronManagementCommand(input: readonly string[]): boolean {
  return Boolean(
    input[0] &&
    !input.includes("--help") &&
    !input.includes("-h") &&
    (ELECTRON_MANAGEMENT_VERBS.has(input[0]) || (input[0] === "list" && input.includes("--all")))
  );
}

export function normalizeElectronManagementInput(input: string[]): string[] {
  const leading: string[] = [];
  let i = 0;
  while (i < input.length && input[i].startsWith("--") && input[i] !== "--help") {
    const arg = input[i];
    const parsed = splitLongFlag(arg);
    if (!parsed) break;
    if (parsed.flag === "--json" && !parsed.hasInlineValue) { leading.push(arg); i++; continue; }
    if (parsed.flag === "--session") {
      if (parsed.hasInlineValue) { leading.push(arg); i++; continue; }
      if (i + 1 < input.length && !input[i + 1].startsWith("-")) {
        leading.push(arg, input[++i]); i++; continue;
      }
    }
    break;
  }
  const verb = input[i];
  if (leading.length && verb && (ELECTRON_MANAGEMENT_VERBS.has(verb) || (verb === "list" && input.includes("--all")))) {
    return [verb, ...input.slice(i + 1), ...leading];
  }
  return input;
}

export function extractSessionArg(input: readonly string[]): string | undefined {
  for (let i = 0; i < input.length; i++) {
    const parsed = splitLongFlag(input[i]);
    if (!parsed || parsed.flag !== "--session") continue;
    return parsed.hasInlineValue ? parsed.inlineValue : input[i + 1];
  }
  return undefined;
}

export interface ParsedElectronManagementCli {
  command: LocalAppManagementCommand;
  outPath?: string;
}

export async function parseElectronManagementArgs(args: string[], stdin: Readable): Promise<ParsedElectronManagementCli> {
  const [verb, ...rest] = args;
  const method = verb === "doctor" ? "inspect" : verb === "delete" ? "remove" : verb;
  const values: string[] = [];
  let confirmationToken: string | undefined;
  let paramsInline: string | undefined;
  let paramsFile: string | undefined;
  let paramsStdin = false;
  let tailLines: number | undefined;
  let grep: string | undefined;
  let outPath: string | undefined;
  let json = false;
  let all = false;
  let dryRun = false;
  let yes = false;
  let session: string | undefined;
  const fail = (message: string): never => { throw new Error(message); };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const parsed = splitLongFlag(arg);
    if (!parsed) {
      if (arg.startsWith("--")) throw new Error(`本地应用管理不支持参数 ${arg}。`);
      values.push(arg);
      continue;
    }
    const key = parsed.flag;
    if (key === "--json" && !json) {
      if (parsed.hasInlineValue) throw new Error("--json 是布尔开关，不接受值。");
      json = true; continue;
    }
    if (key === "--all" && method === "list" && !all) {
      if (parsed.hasInlineValue) throw new Error("--all 是布尔开关，不接受值。");
      all = true; continue;
    }
    if (key === "--dry-run" && ["register", "update", "remove"].includes(method) && !dryRun) {
      if (parsed.hasInlineValue) throw new Error("--dry-run 是布尔开关，不接受值。");
      dryRun = true; continue;
    }
    if (key === "--yes" && method === "remove" && !yes) {
      if (parsed.hasInlineValue) throw new Error("--yes 是布尔开关，不接受值。");
      yes = true; continue;
    }
    if (key === "--session" && method === "inspect" && !session) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--session 需要有效的任务名称。", allowLeadingDash: true });
      session = resolved.value; i = resolved.nextIndex;
      if (!/^[A-Za-z0-9._:-]{1,100}$/.test(session)) throw new Error("--session 需要有效的任务名称。");
      continue;
    }
    if (key === "--tail" && method === "logs" && tailLines === undefined) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--tail 需要 1–5000 的整数。", allowLeadingDash: true });
      const val = resolved.value; i = resolved.nextIndex;
      if (!/^\d+$/.test(val) || Number(val) < 1 || Number(val) > 5000) throw new Error("--tail 需要 1–5000 的整数。");
      tailLines = Number(val);
      continue;
    }
    if (key === "--grep" && method === "logs" && grep === undefined) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--grep 需要检索词。" });
      grep = resolved.value; i = resolved.nextIndex;
      continue;
    }
    if ((key === "--out" || key === "--output") && method === "preview" && !outPath) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: `${key} 需要输出文件路径。` });
      outPath = resolved.value; i = resolved.nextIndex;
      continue;
    }
    if (key === "--params" && ["configure", "register", "update"].includes(method) && paramsInline === undefined) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--params 需要 UTF-8 JSON 字符串。", allowLeadingDash: true });
      paramsInline = resolved.value; i = resolved.nextIndex;
      continue;
    }
    if (key === "--params-file" && ["configure", "register", "update"].includes(method) && !paramsFile) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--params-file 需要 UTF-8 JSON 文件路径。" });
      paramsFile = resolved.value; i = resolved.nextIndex;
      continue;
    }
    if (key === "--params-stdin" && ["configure", "register", "update"].includes(method) && !paramsStdin) {
      if (parsed.hasInlineValue) throw new Error("--params-stdin 是布尔开关，不接受值。");
      paramsStdin = true;
      continue;
    }
    if (key === "--confirmation-token" && method === "connect" && !confirmationToken) {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--confirmation-token 需要 connect 返回的有效确认令牌。", allowLeadingDash: true });
      confirmationToken = resolved.value; i = resolved.nextIndex;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(confirmationToken)) {
        throw new Error("--confirmation-token 需要 connect 返回的有效确认令牌。");
      }
      continue;
    }
    throw new Error(`本地应用管理不支持参数 ${arg}。`);
  }

  if (method === "list" && all && !values.length) {
    return { command: { action: "local-app", method: "list" } };
  }
  if (method === "logs" && values.length === 1 && values[0].trim()) {
    return { command: { action: "local-app", method: "logs", selector: values[0], ...(tailLines ? { tailLines } : {}), ...(grep ? { grep } : {}) } };
  }
  if (method === "preview" && values.length === 1 && values[0].trim()) {
    return { command: { action: "local-app", method: "preview", selector: values[0] }, ...(outPath ? { outPath } : {}) };
  }
  if ((method === "start" || method === "stop" || method === "restart" || method === "show") && values.length === 1 && values[0].trim()) {
    return { command: { action: "local-app", method, selector: values[0] } };
  }
  if (method === "remove" && values.length === 1 && values[0].trim()) {
    if (yes && dryRun) throw new Error("remove 不能同时指定 --yes 和 --dry-run。");
    return {
      command: {
        action: "local-app",
        method: "remove",
        selector: values[0],
        ...(dryRun ? { dryRun: true } : { confirmed: yes })
      }
    };
  }
  if (["configure", "register", "update"].includes(method)) {
    const sources = Number(paramsInline !== undefined) + Number(Boolean(paramsFile)) + Number(paramsStdin);
    if (sources !== 1) throw new Error("请选择且仅选择一种参数来源：--params、--params-file 或 --params-stdin。");
    let rawJson = "";
    if (paramsInline !== undefined) {
      rawJson = paramsInline;
    } else if (paramsFile) {
      rawJson = readFileSync(paramsFile, "utf8");
    } else {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stdin) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 65536) throw new Error("参数超过 64 KiB。");
        chunks.push(bytes);
      }
      rawJson = Buffer.concat(chunks).toString("utf8");
    }
    const parsedJson: unknown = JSON.parse(rawJson.replace(/^\uFEFF/, ""));
    if (method === "register" && !values.length) {
      return {
        command: {
          action: "local-app",
          method: "register",
          input: electronRegistrationSchema.parse(normalizeElectronRegistrationInput(parsedJson)),
          ...(dryRun ? { dryRun: true } : {})
        }
      };
    }
    if (method === "configure" && values.length === 1 && values[0].trim()) {
      return { command: { action: "local-app", method: "configure", selector: values[0], input: electronConfigurationSchema.parse(parsedJson) } };
    }
    if (method === "update" && values.length === 1 && values[0].trim()) {
      return {
        command: {
          action: "local-app",
          method: "update",
          selector: values[0],
          input: electronUpdateSchema.parse(parsedJson),
          ...(dryRun ? { dryRun: true } : {})
        }
      };
    }
  }
  if ((method === "connect" || method === "inspect") && values.length === 1 && values[0].trim()) {
    return { command: { action: "local-app", method, selector: values[0], ...(confirmationToken ? { confirmationToken } : {}) } };
  }
  throw new Error("用法：ppilot electron list --all | inspect|start|stop|restart|connect|logs|preview|show NAME_OR_ID | register|configure|update|remove");
}

export async function executeElectronManagementCli(
  input: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  stdin: Readable,
  request?: (command: LocalAppManagementCommand) => Promise<ProfilePilotManagementResponse>
): Promise<number> {
  const session = extractSessionArg(input);
  const { command, outPath } = await parseElectronManagementArgs(input, stdin);
  if (!request) throw new Error("本地应用管理入口不可用，请通过 ppilot electron 运行。");
  try {
    const response = await request(command);
    if (!response.ok) {
      io.stderr.write(JSON.stringify({
        ok: false,
        ...response.error,
        recovery: controlRecovery(response.error.code),
        ...(response.error.code === "LOCAL_APP_NOT_FOUND" ? { routing: electronRouting() } : {}),
        guidance: commandGuidance("electron", input[0], electronCommands)
      }) + "\n");
      return 1;
    }
    const result = response.data as {
      status?: string;
      id?: string;
      app?: unknown;
      apps?: unknown[];
      preview?: { screenshot?: string | null; title?: string; capturedAt?: string; error?: string };
    };
    if (command.method === "preview" && outPath) {
      const dataUrl = result.preview?.screenshot || "";
      const match = /^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
      if (!match) {
        io.stderr.write(JSON.stringify({
          ok: false,
          code: "LOCAL_APP_PREVIEW_UNAVAILABLE",
          error: result.preview?.error || "暂时无法获取应用画面，请确认应用已连接且窗口已打开。",
          recovery: controlRecovery("LOCAL_APP_PREVIEW_UNAVAILABLE"),
          guidance: commandGuidance("electron", "preview", electronCommands)
        }) + "\n");
        return 1;
      }
      const resolved = path.resolve(outPath);
      const bytes = Buffer.from(match[1], "base64");
      mkdirSync(path.dirname(resolved), { recursive: true });
      writeFileSync(resolved, bytes);
      io.stdout.write(JSON.stringify({
        ok: true,
        result: {
          id: result.id,
          title: result.preview?.title || "",
          capturedAt: result.preview?.capturedAt || "",
          outputPath: resolved,
          bytes: bytes.length,
          hasScreenshot: true
        }
      }, null, 2) + "\n");
      return 0;
    }
    io.stdout.write(JSON.stringify({
      ok: true,
      result,
      ...(result.app && result.status !== "removed" ? { routing: electronRouting(result.app, session) } : {}),
      ...(result.apps ? { targets: result.apps.map(app => ({ app, routing: electronRouting(app, session) })) } : {})
    }, null, 2) + "\n");
    return result.status === "restart-required" ? 75 : 0;
  } catch (error) {
    io.stderr.write(JSON.stringify({
      ok: false,
      code: "LOCAL_APP_MANAGEMENT_UNAVAILABLE",
      error: error instanceof Error ? error.message : String(error),
      recovery: controlRecovery("LOCAL_APP_MANAGEMENT_UNAVAILABLE")
    }) + "\n");
    return 69;
  }
}
