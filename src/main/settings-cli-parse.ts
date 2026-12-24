import type { AgentSkillKey, BrowserDriverKind, GlobalInstructionFileId } from "../shared/types";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import {
  MAX_GLOBAL_INSTRUCTION_BYTES,
  SUPPORTED_SKILL_TOOLS,
  SUPPORTED_WRAPPER_TOOLS,
  type ProfilePilotSettingsCommand
} from "./settings-management";

export interface ParsedSettingsCliCommand {
  json: boolean;
  help?: boolean;
  view?: "list" | "read";
  contentFile?: string;
  command?: ProfilePilotSettingsCommand;
}

export function normalizeInstructionTarget(raw: string): GlobalInstructionFileId {
  const normalized = String(raw || "").trim().toLowerCase();
  if (normalized === "codex-agents" || normalized === "agents" || normalized === "agents.md") {
    return "codex-agents";
  }
  if (normalized === "claude-memory" || normalized === "claude" || normalized === "claude.md") {
    return "claude-memory";
  }
  throw new Error(`不支持的全局指令目标：${raw}。可选值：codex-agents、claude-memory。`);
}

export function parseSettingsCliArgs(args: string[]): ParsedSettingsCliCommand {
  const json = args.includes("--json");
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    return { json, help: true };
  }
  const group = args[0];
  const rest = args.slice(1);

  if (group === "status") {
    assertOnlyFlags(rest, ["--json"], "settings status");
    return { json, command: { action: "settings.status" } };
  }
  if (group === "startup") return parseToggleGroup(rest, "startup", "settings.startup.get", "settings.startup.set", json);
  if (group === "overlay") return parseToggleGroup(rest, "overlay", "settings.overlay.get", "settings.overlay.set", json);
  if (group === "shell-integration") {
    return parseToggleGroup(rest, "shell-integration", "settings.shell_integration.get", "settings.shell_integration.set", json);
  }
  if (group === "integrations") return parseIntegrationsArgs(rest, json);
  if (group === "wrapper") return parseWrapperArgs(rest, json);
  if (group === "skill") return parseSkillArgs(rest, json);
  if (group === "cli") return parseCliToggleArgs(rest, "cli", "settings.cli.set", json);
  if (group === "cli-skill") return parseCliToggleArgs(rest, "cli-skill", "settings.cli_skill.set", json);
  if (group === "input-guard") return parseInputGuardArgs(rest, json);
  if (group === "instructions") return parseInstructionsArgs(rest, json);
  if (group === "update-status") {
    assertOnlyFlags(rest, ["--json"], "settings update-status");
    return { json, command: { action: "settings.update_status" } };
  }

  throw new Error(`不支持的 settings 子命令：${group}。运行 ppilot settings --help 查看用法。`);
}

function assertOnlyFlags(rest: string[], allowed: string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const token of rest) {
    if (!allowedSet.has(token)) throw new Error(`${label} 不支持参数：${token}`);
  }
}

function parseToggleGroup(
  rest: string[],
  label: string,
  getAction: "settings.startup.get" | "settings.overlay.get" | "settings.shell_integration.get",
  setAction: "settings.startup.set" | "settings.overlay.set" | "settings.shell_integration.set",
  json: boolean
): ParsedSettingsCliCommand {
  let sub: string | undefined;
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("-") && !sub) { sub = token; continue; }
    throw new Error(`settings ${label} 不支持参数：${token}`);
  }
  const verb = sub || "get";
  if (verb === "get" || verb === "status") {
    if (dryRun) throw new Error(`settings ${label} ${verb} 为只读命令，不支持 --dry-run。`);
    return { json, command: { action: getAction } };
  }
  if (verb === "enable" || verb === "disable") {
    return {
      json,
      command: { action: setAction, enabled: verb === "enable", ...(dryRun ? { dryRun: true } : {}) }
    };
  }
  throw new Error(`用法：ppilot settings ${label} [get|enable|disable] [--dry-run] [--json]。`);
}

function parseIntegrationsArgs(rest: string[], json: boolean): ParsedSettingsCliCommand {
  let sub: string | undefined;
  for (const token of rest) {
    if (token === "--json") continue;
    if (!token.startsWith("-") && !sub) { sub = token; continue; }
    throw new Error(`settings integrations 不支持参数：${token}`);
  }
  const verb = sub || "status";
  if (verb !== "status" && verb !== "inspect") {
    throw new Error("用法：ppilot settings integrations [status|inspect] [--json]。");
  }
  return { json, command: { action: "settings.integrations.inspect" } };
}

function parseWrapperArgs(rest: string[], json: boolean): ParsedSettingsCliCommand {
  const positionals: string[] = [];
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("-")) { positionals.push(token); continue; }
    throw new Error(`settings wrapper 不支持参数：${token}`);
  }
  if (positionals.length !== 2) {
    throw new Error("用法：ppilot settings wrapper <agent-browser> <enable|disable> [--dry-run] [--json]。");
  }
  const [tool, verb] = positionals;
  if (!(SUPPORTED_WRAPPER_TOOLS as readonly string[]).includes(tool)) {
    throw new Error(`不支持的 Wrapper 工具：${tool}。可选值：${SUPPORTED_WRAPPER_TOOLS.join("、")}。`);
  }
  if (verb !== "enable" && verb !== "disable") {
    throw new Error("用法：ppilot settings wrapper <agent-browser> <enable|disable> [--dry-run] [--json]。");
  }
  return {
    json,
    command: {
      action: "settings.wrapper.set",
      tool: tool as BrowserDriverKind,
      enabled: verb === "enable",
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseSkillArgs(rest: string[], json: boolean): ParsedSettingsCliCommand {
  const positionals: string[] = [];
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("-")) { positionals.push(token); continue; }
    throw new Error(`settings skill 不支持参数：${token}`);
  }
  if (positionals.length !== 2) {
    throw new Error("用法：ppilot settings skill <profilepilot|agent-browser|profilepilot-cli> <enable|disable> [--dry-run] [--json]。");
  }
  const [tool, verb] = positionals;
  if (!(SUPPORTED_SKILL_TOOLS as readonly string[]).includes(tool)) {
    throw new Error(`不支持的 Skill 工具：${tool}。可选值：${SUPPORTED_SKILL_TOOLS.join("、")}。`);
  }
  if (verb !== "enable" && verb !== "disable") {
    throw new Error("用法：ppilot settings skill <profilepilot|agent-browser|profilepilot-cli> <enable|disable> [--dry-run] [--json]。");
  }
  return {
    json,
    command: {
      action: "settings.skill.set",
      tool: tool as AgentSkillKey,
      enabled: verb === "enable",
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseCliToggleArgs(
  rest: string[],
  label: "cli" | "cli-skill",
  action: "settings.cli.set" | "settings.cli_skill.set",
  json: boolean
): ParsedSettingsCliCommand {
  let verb: string | undefined;
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("-") && !verb) { verb = token; continue; }
    throw new Error(`settings ${label} 不支持参数：${token}`);
  }
  if (verb !== "enable" && verb !== "disable") {
    throw new Error(`用法：ppilot settings ${label} <enable|disable> [--dry-run] [--json]。`);
  }
  return {
    json,
    command: { action, enabled: verb === "enable", ...(dryRun ? { dryRun: true } : {}) }
  };
}

function parseInputGuardArgs(rest: string[], json: boolean): ParsedSettingsCliCommand {
  let sub: string | undefined;
  for (const token of rest) {
    if (token === "--json") continue;
    if (!token.startsWith("-") && !sub) { sub = token; continue; }
    throw new Error(`settings input-guard 不支持参数：${token}`);
  }
  const verb = sub || "status";
  if (verb === "status") return { json, command: { action: "settings.input_guard.status" } };
  if (verb === "request-permission") return { json, command: { action: "settings.input_guard.request_permission" } };
  throw new Error("用法：ppilot settings input-guard [status|request-permission] [--json]。");
}

function parseInstructionsArgs(rest: string[], json: boolean): ParsedSettingsCliCommand {
  const nonJson = rest.filter((token) => token !== "--json");
  if (!nonJson.length) {
    return { json, view: "list", command: { action: "settings.instructions.read" } };
  }
  const verb = nonJson[0];
  const tail = nonJson.slice(1);

  if (verb === "list" || verb === "read") {
    let target: GlobalInstructionFileId | undefined;
    for (const token of tail) {
      if (token.startsWith("-")) throw new Error(`settings instructions ${verb} 不支持参数：${token}`);
      if (target) throw new Error(`settings instructions ${verb} 最多接受一个目标名称。`);
      target = normalizeInstructionTarget(token);
    }
    return {
      json,
      view: verb,
      command: { action: "settings.instructions.read", ...(target ? { target } : {}) }
    };
  }
  if (verb === "write") return parseInstructionsWriteArgs(tail, json);
  if (verb === "undo") return parseInstructionsUndoArgs(tail, json);
  if (verb === "ensure-claude-shell") {
    let dryRun = false;
    for (const token of tail) {
      if (token === "--dry-run") { dryRun = true; continue; }
      throw new Error(`settings instructions ensure-claude-shell 不支持参数：${token}`);
    }
    return {
      json,
      command: { action: "settings.instructions.ensure_claude_shell", ...(dryRun ? { dryRun: true } : {}) }
    };
  }
  throw new Error(`不支持的 settings instructions 子命令：${verb}。可选值：list、read、write、undo、ensure-claude-shell。`);
}

function parseInstructionsWriteArgs(tail: string[], json: boolean): ParsedSettingsCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let rawTarget: string | undefined;
  let content: string | undefined;
  let contentFile: string | undefined;
  let expectedRevision: string | undefined;
  let dryRun = false;

  for (let i = 0; i < tail.length; i += 1) {
    const token = tail[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (!parsedFlag) {
      if (!token.startsWith("-") && rawTarget === undefined) { rawTarget = token; continue; }
      throw new Error(`settings instructions write 不支持参数：${token}`);
    }
    if (parsedFlag.flag === "--content") {
      if (content !== undefined) throw new Error("--content 不能重复指定。");
      const resolved = resolveLongFlagValue(tail, i, parsedFlag, {
        onError: fail, allowEmpty: true, allowLeadingDash: true, missingMessage: "--content 需要指令正文。"
      });
      content = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag.flag === "--file") {
      if (contentFile !== undefined) throw new Error("--file 不能重复指定。");
      const resolved = resolveLongFlagValue(tail, i, parsedFlag, {
        onError: fail, allowLeadingDash: true, missingMessage: "--file 需要文件路径或 -（stdin）。"
      });
      contentFile = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag.flag === "--expected-revision" || parsedFlag.flag === "--revision") {
      const resolved = resolveLongFlagValue(tail, i, parsedFlag, {
        onError: fail, missingMessage: `${parsedFlag.flag} 需要版本哈希。`
      });
      expectedRevision = resolved.value.trim();
      i = resolved.nextIndex;
    } else {
      throw new Error(`settings instructions write 不支持参数：${parsedFlag.flag}`);
    }
  }

  if (!rawTarget) {
    throw new Error("用法：ppilot settings instructions write <TARGET> (--content <TEXT> | --file <PATH|->) [--expected-revision <SHA256>] [--dry-run] [--json]。");
  }
  const target = normalizeInstructionTarget(rawTarget);
  if (content !== undefined && contentFile !== undefined) throw new Error("--content 与 --file 不能同时使用。");
  if (content === undefined && contentFile === undefined) throw new Error("settings instructions write 需要 --content <TEXT> 或 --file <PATH|->。");
  if (content !== undefined && Buffer.byteLength(content, "utf8") > MAX_GLOBAL_INSTRUCTION_BYTES) {
    throw new Error("全局指令内容超过 1MB，请拆分后再保存。");
  }
  return {
    json,
    ...(contentFile !== undefined ? { contentFile } : {}),
    command: {
      action: "settings.instructions.write",
      target,
      content: content ?? "",
      ...(expectedRevision ? { expectedRevision } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseInstructionsUndoArgs(tail: string[], json: boolean): ParsedSettingsCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let rawTarget: string | undefined;
  let expectedRevision: string | undefined;
  let dryRun = false;

  for (let i = 0; i < tail.length; i += 1) {
    const token = tail[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (!parsedFlag) {
      if (!token.startsWith("-") && rawTarget === undefined) { rawTarget = token; continue; }
      throw new Error(`settings instructions undo 不支持参数：${token}`);
    }
    if (parsedFlag.flag === "--expected-revision" || parsedFlag.flag === "--revision") {
      const resolved = resolveLongFlagValue(tail, i, parsedFlag, {
        onError: fail, missingMessage: `${parsedFlag.flag} 需要版本哈希。`
      });
      expectedRevision = resolved.value.trim();
      i = resolved.nextIndex;
    } else {
      throw new Error(`settings instructions undo 不支持参数：${parsedFlag.flag}`);
    }
  }

  if (!rawTarget) {
    throw new Error("用法：ppilot settings instructions undo <TARGET> [--expected-revision <SHA256>] [--dry-run] [--json]。");
  }
  return {
    json,
    command: {
      action: "settings.instructions.undo",
      target: normalizeInstructionTarget(rawTarget),
      ...(expectedRevision ? { expectedRevision } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}
