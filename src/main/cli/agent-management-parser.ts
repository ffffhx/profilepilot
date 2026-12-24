import type { CreateTaskInput, TaskPermissionMode, TaskStatus } from "../../shared/tasks";
import type { ProfilePilotTaskCommand } from "../profilepilot-management-protocol";
import {
  parseArtifactArgs,
  parseAttachmentArgs,
  parseJevArgs,
  parseMaterialArgs,
  parseMemoryArgs,
  parseSettingsArgs,
  parseTemplateArgs
} from "./agent-resource-parser";

export type ExtendedAgentVerb =
  | "search" | "status" | "queue" | "rename" | "pin" | "unpin" | "archive" | "unarchive"
  | "delete" | "fork" | "rewind" | "compact" | "retry-items" | "mode" | "model" | "limits"
  | "permissions" | "focus" | "usage" | "export" | "settings" | "models" | "test-connection"
  | "jev" | "memory" | "material" | "template" | "skills" | "attachment" | "artifact";

export const EXTENDED_AGENT_VERBS = new Set<ExtendedAgentVerb>([
  "search", "status", "queue", "rename", "pin", "unpin", "archive", "unarchive",
  "delete", "fork", "rewind", "compact", "retry-items", "mode", "model", "limits",
  "permissions", "focus", "usage", "export", "settings", "models", "test-connection",
  "jev", "memory", "material", "template", "skills", "attachment", "artifact"
]);

export interface ParsedExtendedAgentCommand {
  local: "agent";
  verb: ExtendedAgentVerb | "help";
  json: boolean;
  topic?: ExtendedAgentVerb;
  id?: string;
  follow?: boolean;
  command?: ProfilePilotTaskCommand;
  /** Deferred file/stdin/env inputs resolved at execution time. */
  deferred?: {
    contentFile?: string;
    promptFile?: string;
    apiKeyEnv?: string;
    apiKeyStdin?: boolean;
    attachmentPaths?: string[];
    outPath?: string;
  };
}

export interface FlagBag {
  single: Map<string, string>;
  multi: Map<string, string[]>;
  bools: Set<string>;
  positionals: string[];
  help: boolean;
}

const TASK_STATUSES = new Set<TaskStatus>(["queued", "running", "waiting_user", "paused", "completed", "partial", "failed", "cancelled"]);
export const TASK_MODES = new Set<TaskPermissionMode>(["manual", "plan", "acceptEdits"]);
const TOKEN_SOURCES = new Set(["all", "model", "jev", "helper", "review"]);
const GRANT_EFFECTS = new Set(["submit", "send", "delete"]);

export function scanFlags(args: string[], spec: { value?: string[]; multi?: string[]; bool?: string[]; shortFollow?: boolean }): FlagBag {
  const valueSet = new Set(spec.value || []);
  const multiSet = new Set(spec.multi || []);
  const boolSet = new Set([...(spec.bool || []), "json"]);
  const single = new Map<string, string>();
  const multi = new Map<string, string[]>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (literal) { positionals.push(arg); continue; }
    if (arg === "--") { literal = true; continue; }
    if (arg === "--help" || arg === "-h") return { single, multi, bools, positionals, help: true };
    if (!arg.startsWith("-") || arg === "-") { positionals.push(arg); continue; }
    const key = arg === "-f" && spec.shortFollow ? "follow" : arg.startsWith("--") ? arg.slice(2) : "";
    if (!key || (!valueSet.has(key) && !multiSet.has(key) && !boolSet.has(key))) throw new Error(`不支持参数：${arg}`);
    if (boolSet.has(key)) {
      if (bools.has(key)) throw new Error(`参数重复：--${key}`);
      bools.add(key);
      continue;
    }
    const next = args[++i];
    if (next === undefined || next.startsWith("--") || next === "-h") throw new Error(`--${key} 需要一个值。`);
    if (!next.trim()) throw new Error(`--${key} 不能为空。`);
    if (multiSet.has(key)) {
      const list = multi.get(key) || [];
      list.push(next);
      multi.set(key, list);
    } else {
      if (single.has(key)) throw new Error(`参数重复：--${key}`);
      single.set(key, next);
    }
  }
  return { single, multi, bools, positionals, help: false };
}

export function parseNumberOption(bag: Map<string, string>, key: string, min: number, max: number, integer = false): number | undefined {
  if (!bag.has(key)) return undefined;
  const value = Number(bag.get(key));
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`--${key} 需要 ${min} 到 ${max} 之间的${integer ? "整数" : "数值"}。`);
  }
  return value;
}

export function parseOnOff(raw: string, flag: string): boolean {
  if (raw === "on" || raw === "true") return true;
  if (raw === "off" || raw === "false") return false;
  throw new Error(`--${flag} 只支持 on 或 off。`);
}

export function requireCount(verb: string, positionals: string[], min: number, max = min): void {
  if (positionals.length < min || positionals.length > max) {
    throw new Error(`${verb} 的位置参数数量不正确。运行 ppilot agent ${verb} --help 查看用法。`);
  }
}

export function requirePositional(positionals: string[], index: number, label: string): string {
  const value = String(positionals[index] || "").trim();
  if (!value) throw new Error(`缺少${label}。`);
  return value;
}

export function requireDestructiveGuard(verb: string, bag: FlagBag): { dryRun: boolean } {
  const dryRun = bag.bools.has("dry-run");
  const yes = bag.bools.has("yes");
  if (dryRun && yes) throw new Error(`${verb} 不能同时指定 --dry-run 和 --yes。`);
  if (!dryRun && !yes) throw new Error(`${verb} 属于破坏性操作，请传入 --yes 确认，或使用 --dry-run 预览。`);
  return { dryRun };
}

export function parseSkillSelection(skillId: string | undefined, rawParams: string[] | undefined): CreateTaskInput["skill"] {
  if (!skillId) {
    if (rawParams?.length) throw new Error("--skill-param 需要与 --skill 配合使用。");
    return undefined;
  }
  const parameters: Record<string, string> = {};
  for (const entry of rawParams || []) {
    const eq = entry.indexOf("=");
    if (eq <= 0) throw new Error(`--skill-param 格式必须为 key=value：${entry}`);
    const key = entry.slice(0, eq).trim();
    const val = entry.slice(eq + 1);
    if (!key) throw new Error(`--skill-param 参数名不能为空：${entry}`);
    parameters[key] = val;
  }
  return { id: skillId, parameters };
}

export function parseGrantOption(origin?: string, effectsRaw?: string, maxActions?: number): CreateTaskInput["grant"] {
  if (!origin && !effectsRaw && maxActions === undefined) return undefined;
  if (!origin || !effectsRaw || maxActions === undefined) {
    throw new Error("执行授权需要同时指定 --grant-origin、--grant-effects 和 --grant-max-actions。");
  }
  const effects = [...new Set(effectsRaw.split(",").map(item => item.trim()).filter(Boolean))];
  if (!effects.length || effects.some(effect => !GRANT_EFFECTS.has(effect))) {
    throw new Error("--grant-effects 仅支持 submit,send,delete（逗号分隔）。");
  }
  return { origin, effects: effects as Array<"submit" | "send" | "delete">, maxActions };
}

export function parseListFilterOptions(values: Map<string, string>, bools: Set<string>): {
  status?: TaskStatus; profile?: string; pinned?: boolean; archived?: boolean;
} {
  if (bools.has("pinned") && bools.has("unpinned")) throw new Error("--pinned 与 --unpinned 不能同时使用。");
  if (bools.has("archived") && bools.has("active")) throw new Error("--archived 与 --active 不能同时使用。");
  const statusRaw = values.get("status");
  if (statusRaw !== undefined && !TASK_STATUSES.has(statusRaw as TaskStatus)) {
    throw new Error(`--status 无效：${statusRaw}。可选：${[...TASK_STATUSES].join(", ")}`);
  }
  return {
    ...(statusRaw ? { status: statusRaw as TaskStatus } : {}),
    ...(values.has("profile") ? { profile: values.get("profile") } : {}),
    ...(bools.has("pinned") ? { pinned: true } : bools.has("unpinned") ? { pinned: false } : {}),
    ...(bools.has("archived") ? { archived: true } : bools.has("active") ? { archived: false } : {})
  };
}

export function parseExtendedAgentCliArgs(verb: ExtendedAgentVerb, rest: string[]): ParsedExtendedAgentCommand {
  const help = (): ParsedExtendedAgentCommand => ({ local: "agent", verb: "help", topic: verb, json: false });
  if (rest[0] === "--help" || rest[0] === "-h") return help();

  if (verb === "search") {
    const bag = scanFlags(rest, { value: ["limit"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const limit = parseNumberOption(bag.single, "limit", 1, 100, true);
    return { local: "agent", verb, json: bag.bools.has("json"), command: { action: "task.search", query: requirePositional(bag.positionals, 0, "检索关键词"), ...(limit === undefined ? {} : { limit }) } };
  }
  if (verb === "status" || verb === "focus") {
    const bag = scanFlags(rest, {});
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: verb === "status" ? "task.status" : "task.focus", id } };
  }
  if (verb === "queue") {
    const bag = scanFlags(rest, { value: ["remove"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.queue", id, ...(bag.single.has("remove") ? { removeId: bag.single.get("remove") } : {}) } };
  }
  if (verb === "rename") {
    const bag = scanFlags(rest, {});
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 2);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const title = requirePositional(bag.positionals, 1, "新标题");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.metadata", id, title } };
  }
  if (verb === "pin" || verb === "unpin") {
    const bag = scanFlags(rest, { bool: verb === "pin" ? ["off"] : [] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const pinned = verb === "pin" ? !bag.bools.has("off") : false;
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.pin", id, pinned } };
  }
  if (verb === "archive" || verb === "unarchive") {
    const bag = scanFlags(rest, { bool: verb === "archive" ? ["off"] : [] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const archived = verb === "archive" ? !bag.bools.has("off") : false;
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.archive", id, archived } };
  }
  if (verb === "delete") {
    const bag = scanFlags(rest, { bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const { dryRun } = requireDestructiveGuard("agent delete", bag);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.delete", id, ...(dryRun ? { dryRun: true } : {}) } };
  }
  if (verb === "fork") {
    const bag = scanFlags(rest, { value: ["title", "event"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return {
      local: "agent", verb, id, json: bag.bools.has("json"),
      command: { action: "task.fork", id, ...(bag.single.has("title") ? { title: bag.single.get("title") } : {}), ...(bag.single.has("event") ? { eventId: bag.single.get("event") } : {}) }
    };
  }
  if (verb === "rewind") {
    const bag = scanFlags(rest, { value: ["event"], bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const eventId = bag.single.get("event");
    if (!eventId) throw new Error("rewind 需要 --event <事件ID>。");
    const { dryRun } = requireDestructiveGuard("agent rewind", bag);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.rewind", id, eventId, ...(dryRun ? { dryRun: true } : {}) } };
  }
  if (verb === "compact") {
    const bag = scanFlags(rest, { value: ["instructions"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.compact", id, ...(bag.single.has("instructions") ? { instructions: bag.single.get("instructions") } : {}) } };
  }
  if (verb === "retry-items") {
    const bag = scanFlags(rest, { multi: ["item"], bool: ["all-unfinished", "dry-run", "follow"], shortFollow: true });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const itemIds = bag.multi.get("item");
    const allUnfinished = bag.bools.has("all-unfinished");
    if (!itemIds?.length && !allUnfinished) throw new Error("retry-items 需要至少一个 --item <项目ID> 或指定 --all-unfinished。");
    if (itemIds?.length && allUnfinished) throw new Error("retry-items 不能同时指定 --item 和 --all-unfinished。");
    const dryRun = bag.bools.has("dry-run");
    return {
      local: "agent", verb, id, json: bag.bools.has("json"), ...(bag.bools.has("follow") && !dryRun ? { follow: true } : {}),
      command: { action: "task.retry_items", id, ...(itemIds?.length ? { itemIds } : {}), ...(allUnfinished ? { allUnfinished: true } : {}), ...(dryRun ? { dryRun: true } : {}) }
    };
  }
  if (verb === "mode") {
    const bag = scanFlags(rest, { value: ["model"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 2);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const mode = requirePositional(bag.positionals, 1, "执行模式") as TaskPermissionMode;
    if (!TASK_MODES.has(mode)) throw new Error(`执行模式只支持 manual、plan 或 acceptEdits。`);
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.mode", id, mode, ...(bag.single.has("model") ? { model: bag.single.get("model") } : {}) } };
  }
  if (verb === "model") {
    const bag = scanFlags(rest, {});
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 2);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const model = requirePositional(bag.positionals, 1, "模型名称");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.model", id, model } };
  }
  if (verb === "limits") {
    const bag = scanFlags(rest, { value: ["minutes", "actions", "budget"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const minutes = parseNumberOption(bag.single, "minutes", 1, 1440, true);
    const actions = parseNumberOption(bag.single, "actions", 1, 10000, true);
    const budgetUsd = parseNumberOption(bag.single, "budget", Number.MIN_VALUE, 1000);
    const limits = { ...(minutes === undefined ? {} : { minutes }), ...(actions === undefined ? {} : { actions }), ...(budgetUsd === undefined ? {} : { budgetUsd }) };
    if (!Object.keys(limits).length) throw new Error("limits 至少需要指定 --minutes、--actions 或 --budget 之一。");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.limits", id, limits } };
  }
  if (verb === "permissions") {
    const bag = scanFlags(rest, { value: ["revoke"], bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 1);
    const id = requirePositional(bag.positionals, 0, "任务 ID");
    const revokeId = bag.single.get("revoke");
    const dryRun = bag.bools.has("dry-run");
    const yes = bag.bools.has("yes");
    if (dryRun && !revokeId) throw new Error("--dry-run 需要配合 --revoke 使用。");
    if (revokeId === "all" && !dryRun && !yes) throw new Error("撤销全部会话授权需要 --yes 确认，或使用 --dry-run 预览。");
    if (dryRun && yes) throw new Error("permissions 不能同时指定 --dry-run 和 --yes。");
    return { local: "agent", verb, id, json: bag.bools.has("json"), command: { action: "task.permissions", id, ...(revokeId ? { revokeId } : {}), ...(dryRun ? { dryRun: true } : {}) } };
  }
  if (verb === "usage") {
    const bag = scanFlags(rest, { value: ["source", "task"] });
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 0);
    const source = bag.single.get("source") || "all";
    if (!TOKEN_SOURCES.has(source)) throw new Error(`--source 无效：${source}。可选：all, model, jev, helper, review`);
    return { local: "agent", verb, json: bag.bools.has("json"), command: { action: "task.usage", source: source as "all" | "model" | "jev" | "helper" | "review", ...(bag.single.has("task") ? { taskId: bag.single.get("task") } : {}) } };
  }
  if (verb === "export") {
    const bag = scanFlags(rest, { value: ["out"] });
    if (bag.help) return help();
    const kind = requirePositional(bag.positionals, 0, "导出类型（task|task-markdown|diagnostics）");
    if (!["task", "task-markdown", "diagnostics"].includes(kind)) throw new Error("export 类型只支持 task、task-markdown 或 diagnostics。");
    if (kind === "diagnostics") requireCount(verb, bag.positionals, 1);
    else requireCount(verb, bag.positionals, 2);
    const id = kind === "diagnostics" ? undefined : requirePositional(bag.positionals, 1, "任务 ID");
    return {
      local: "agent", verb, ...(id ? { id } : {}), json: bag.bools.has("json"),
      command: { action: "task.export", kind: kind as "task" | "task-markdown" | "diagnostics", ...(id ? { id } : {}) },
      ...(bag.single.has("out") ? { deferred: { outPath: bag.single.get("out") } } : {})
    };
  }
  if (verb === "models" || verb === "test-connection" || verb === "skills") {
    const bag = scanFlags(rest, {});
    if (bag.help) return help();
    requireCount(verb, bag.positionals, 0);
    const action = verb === "models" ? "task.models" : verb === "skills" ? "task.skills" : "task.connection.test";
    return { local: "agent", verb, json: bag.bools.has("json"), command: { action } };
  }
  if (verb === "settings") return parseSettingsArgs(rest, help);
  if (verb === "jev") return parseJevArgs(rest, help);
  if (verb === "memory") return parseMemoryArgs(rest, help);
  if (verb === "material") return parseMaterialArgs(rest, help);
  if (verb === "template") return parseTemplateArgs(rest, help);
  if (verb === "attachment") return parseAttachmentArgs(rest, help);
  if (verb === "artifact") return parseArtifactArgs(rest, help);
  throw new Error(`不支持的 Agent 命令：${verb}`);
}
