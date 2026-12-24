import type { TaskPermissionMode } from "../../shared/tasks";
import {
  TASK_MODES,
  parseGrantOption,
  parseNumberOption,
  parseOnOff,
  parseSkillSelection,
  requireCount,
  requireDestructiveGuard,
  requirePositional,
  scanFlags,
  type FlagBag,
  type ParsedExtendedAgentCommand
} from "./agent-management-parser";

function resolveProfileFlag(bag: FlagBag): string {
  const hasProfile = bag.single.has("profile");
  const deviceOnly = bag.bools.has("device-only");
  if (hasProfile && deviceOnly) throw new Error("--profile 与 --device-only 不能同时使用。");
  if (!hasProfile && !deviceOnly) throw new Error("需要 --profile <名称|ID> 或 --device-only。");
  return deviceOnly ? "__device__" : bag.single.get("profile")!;
}

export function parseSettingsArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "get") {
    const bag = scanFlags(rest.slice(1), {});
    if (bag.help) return help();
    requireCount("settings get", bag.positionals, 0);
    return { local: "agent", verb: "settings", json: bag.bools.has("json"), command: { action: "task.settings.get" } };
  }
  if (sub !== "update") throw new Error("用法：ppilot agent settings <get|update> [...] [--json]");
  const bag = scanFlags(rest.slice(1), {
    value: ["model", "base-url", "auth-mode", "max-concurrent", "retention-days", "save-screenshots", "notifications", "input-price", "output-price", "api-key-env"],
    bool: ["api-key-stdin", "clear-api-key", "yes"]
  });
  if (bag.help) return help();
  requireCount("settings update", bag.positionals, 0);
  const keySources = [bag.single.has("api-key-env"), bag.bools.has("api-key-stdin"), bag.bools.has("clear-api-key")].filter(Boolean).length;
  if (keySources > 1) throw new Error("--api-key-env、--api-key-stdin 与 --clear-api-key 不能同时使用。");
  if (bag.bools.has("clear-api-key") && !bag.bools.has("yes")) throw new Error("清除 API 密钥需要显式传入 --yes。");
  const authMode = bag.single.get("auth-mode");
  if (authMode !== undefined && authMode !== "apiKey" && authMode !== "bearer") throw new Error("--auth-mode 只支持 apiKey 或 bearer。");
  const input: Record<string, unknown> = {
    ...(bag.single.has("model") ? { model: bag.single.get("model") } : {}),
    ...(bag.single.has("base-url") ? { baseUrl: bag.single.get("base-url") } : {}),
    ...(authMode ? { authMode } : {}),
    ...(bag.single.has("max-concurrent") ? { maxConcurrent: parseNumberOption(bag.single, "max-concurrent", 1, 6, true) } : {}),
    ...(bag.single.has("retention-days") ? { retentionDays: parseNumberOption(bag.single, "retention-days", 1, 3650, true) } : {}),
    ...(bag.single.has("save-screenshots") ? { saveScreenshots: parseOnOff(bag.single.get("save-screenshots")!, "save-screenshots") } : {}),
    ...(bag.single.has("notifications") ? { notifications: parseOnOff(bag.single.get("notifications")!, "notifications") } : {}),
    ...(bag.single.has("input-price") ? { customInputUsdPerMillion: parseNumberOption(bag.single, "input-price", 0, 10000) } : {}),
    ...(bag.single.has("output-price") ? { customOutputUsdPerMillion: parseNumberOption(bag.single, "output-price", 0, 10000) } : {}),
    ...(bag.bools.has("clear-api-key") ? { apiKey: "" } : {})
  };
  const deferred = {
    ...(bag.single.has("api-key-env") ? { apiKeyEnv: bag.single.get("api-key-env") } : {}),
    ...(bag.bools.has("api-key-stdin") ? { apiKeyStdin: true } : {})
  };
  if (!Object.keys(input).length && !Object.keys(deferred).length) throw new Error("settings update 至少需要指定一个要修改的设置项。");
  return {
    local: "agent", verb: "settings", json: bag.bools.has("json"),
    command: { action: "task.settings.update", input },
    ...(Object.keys(deferred).length ? { deferred } : {})
  };
}

export function parseJevArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "status" || sub === "get" || sub === "test") {
    const bag = scanFlags(rest.slice(1), {});
    if (bag.help) return help();
    requireCount(`jev ${sub}`, bag.positionals, 0);
    return { local: "agent", verb: "jev", json: bag.bools.has("json"), command: { action: sub === "test" ? "task.jev.test" : "task.jev.get" } };
  }
  if (sub !== "update") throw new Error("用法：ppilot agent jev <status|update|test> [...] [--json]");
  const bag = scanFlags(rest.slice(1), {
    value: ["enabled", "provider", "mode", "api-key-env"],
    bool: ["api-key-stdin", "clear-api-key", "yes"]
  });
  if (bag.help) return help();
  requireCount("jev update", bag.positionals, 0);
  if (!bag.single.has("enabled")) throw new Error("jev update 需要 --enabled <on|off>。");
  const enabled = parseOnOff(bag.single.get("enabled")!, "enabled");
  const provider = bag.single.get("provider");
  if (provider !== undefined && provider !== "typesafe" && provider !== "vercel") throw new Error("--provider 只支持 typesafe 或 vercel。");
  const mode = bag.single.get("mode");
  if (mode !== undefined && mode !== "driver" && mode !== "advisory") throw new Error("--mode 只支持 driver 或 advisory。");
  const keySources = [bag.single.has("api-key-env"), bag.bools.has("api-key-stdin"), bag.bools.has("clear-api-key")].filter(Boolean).length;
  if (keySources > 1) throw new Error("--api-key-env、--api-key-stdin 与 --clear-api-key 不能同时使用。");
  if (bag.bools.has("clear-api-key") && !bag.bools.has("yes")) throw new Error("清除 Jev 密钥需要显式传入 --yes。");
  const deferred = {
    ...(bag.single.has("api-key-env") ? { apiKeyEnv: bag.single.get("api-key-env") } : {}),
    ...(bag.bools.has("api-key-stdin") ? { apiKeyStdin: true } : {})
  };
  return {
    local: "agent", verb: "jev", json: bag.bools.has("json"),
    command: {
      action: "task.jev.update",
      input: {
        enabled,
        ...(provider ? { provider } : {}),
        ...(mode ? { mode } : {}),
        ...(bag.bools.has("clear-api-key") ? { apiKey: "" } : {})
      }
    },
    ...(Object.keys(deferred).length ? { deferred } : {})
  };
}

export function parseMemoryArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "list" || sub === "get") {
    const bag = scanFlags(rest.slice(1), { value: ["profile"], bool: ["device-only"] });
    if (bag.help) return help();
    requireCount(`memory ${sub}`, bag.positionals, 0);
    return { local: "agent", verb: "memory", json: bag.bools.has("json"), command: { action: "task.memory.get", profile: resolveProfileFlag(bag) } };
  }
  if (sub === "enable" || sub === "disable") {
    const bag = scanFlags(rest.slice(1), { value: ["profile"], bool: ["device-only"] });
    if (bag.help) return help();
    requireCount(`memory ${sub}`, bag.positionals, 0);
    return { local: "agent", verb: "memory", json: bag.bools.has("json"), command: { action: "task.memory.toggle", profile: resolveProfileFlag(bag), enabled: sub === "enable" } };
  }
  if (sub === "write") {
    const bag = scanFlags(rest.slice(1), { value: ["profile", "content", "file", "revision"], bool: ["device-only"] });
    if (bag.help) return help();
    requireCount("memory write", bag.positionals, 1);
    const profile = resolveProfileFlag(bag);
    const name = requirePositional(bag.positionals, 0, "记忆文件名（如 MEMORY.md）");
    const hasContent = bag.single.has("content");
    const hasFile = bag.single.has("file");
    if (hasContent === hasFile) throw new Error("memory write 需要 --content 或 --file <路径|-> 之一。");
    const revRaw = bag.single.get("revision");
    const revision = revRaw === undefined ? undefined : revRaw === "new" ? null : revRaw;
    return {
      local: "agent", verb: "memory", json: bag.bools.has("json"),
      command: { action: "task.memory.write", profile, name, content: hasContent ? bag.single.get("content")! : "", ...(revision !== undefined ? { revision } : {}) },
      ...(hasFile ? { deferred: { contentFile: bag.single.get("file") } } : {})
    };
  }
  if (sub === "delete") {
    const bag = scanFlags(rest.slice(1), { value: ["profile", "revision"], bool: ["device-only", "dry-run", "yes"] });
    if (bag.help) return help();
    requireCount("memory delete", bag.positionals, 1);
    const profile = resolveProfileFlag(bag);
    const { dryRun } = requireDestructiveGuard("agent memory delete", bag);
    const name = requirePositional(bag.positionals, 0, "记忆文件名");
    return {
      local: "agent", verb: "memory", json: bag.bools.has("json"),
      command: { action: "task.memory.delete", profile, name, ...(bag.single.has("revision") ? { revision: bag.single.get("revision") } : {}), ...(dryRun ? { dryRun: true } : {}) }
    };
  }
  throw new Error("用法：ppilot agent memory <list|get|enable|disable|write|delete> --profile <名称|ID> [...] [--json]");
}

export function parseMaterialArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "list") {
    const bag = scanFlags(rest.slice(1), {});
    if (bag.help) return help();
    requireCount("material list", bag.positionals, 0);
    return { local: "agent", verb: "material", json: bag.bools.has("json"), command: { action: "material.list" } };
  }
  if (sub === "save") {
    const bag = scanFlags(rest.slice(1), { value: ["id", "name", "scope", "content", "file"] });
    if (bag.help) return help();
    requireCount("material save", bag.positionals, 0);
    const name = bag.single.get("name");
    if (!name) throw new Error("material save 需要 --name <名称>。");
    const hasContent = bag.single.has("content");
    const hasFile = bag.single.has("file");
    if (hasContent === hasFile) throw new Error("material save 需要 --content 或 --file <路径|-> 之一。");
    return {
      local: "agent", verb: "material", json: bag.bools.has("json"),
      command: {
        action: "material.save",
        ...(bag.single.has("id") ? { id: bag.single.get("id") } : {}),
        name,
        ...(bag.single.has("scope") ? { scope: bag.single.get("scope") } : {}),
        content: hasContent ? bag.single.get("content")! : ""
      },
      ...(hasFile ? { deferred: { contentFile: bag.single.get("file") } } : {})
    };
  }
  if (sub === "delete") {
    const bag = scanFlags(rest.slice(1), { bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount("material delete", bag.positionals, 1);
    const { dryRun } = requireDestructiveGuard("agent material delete", bag);
    const id = requirePositional(bag.positionals, 0, "资料 ID");
    return { local: "agent", verb: "material", id, json: bag.bools.has("json"), command: { action: "material.delete", id, ...(dryRun ? { dryRun: true } : {}) } };
  }
  throw new Error("用法：ppilot agent material <list|save|delete> [...] [--json]");
}

export function parseTemplateArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "list") {
    const bag = scanFlags(rest.slice(1), {});
    if (bag.help) return help();
    requireCount("template list", bag.positionals, 0);
    return { local: "agent", verb: "template", json: bag.bools.has("json"), command: { action: "template.list" } };
  }
  if (sub === "delete") {
    const bag = scanFlags(rest.slice(1), { bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount("template delete", bag.positionals, 1);
    const { dryRun } = requireDestructiveGuard("agent template delete", bag);
    const id = requirePositional(bag.positionals, 0, "模板 ID");
    return { local: "agent", verb: "template", id, json: bag.bools.has("json"), command: { action: "template.delete", id, ...(dryRun ? { dryRun: true } : {}) } };
  }
  if (sub !== "save") throw new Error("用法：ppilot agent template <list|save|delete> [...] [--json]");
  const bag = scanFlags(rest.slice(1), {
    value: ["id", "name", "from-task", "profile", "prompt", "prompt-file", "authorization", "mode", "model", "minutes", "actions", "budget", "skill", "grant-origin", "grant-effects", "grant-max-actions"],
    multi: ["item", "material", "attachment", "skill-param"],
    bool: ["device-only"]
  });
  if (bag.help) return help();
  requireCount("template save", bag.positionals, 0);
  const fromTaskId = bag.single.get("from-task");
  if (fromTaskId) {
    return {
      local: "agent", verb: "template", json: bag.bools.has("json"),
      command: {
        action: "template.save",
        ...(bag.single.has("id") ? { id: bag.single.get("id") } : {}),
        ...(bag.single.has("name") ? { name: bag.single.get("name") } : {}),
        fromTaskId
      }
    };
  }
  const name = bag.single.get("name");
  if (!name) throw new Error("template save 需要 --name <名称>（或使用 --from-task <任务ID>）。");
  const hasPrompt = bag.single.has("prompt");
  const hasPromptFile = bag.single.has("prompt-file");
  if (hasPrompt === hasPromptFile) throw new Error("template save 需要 --prompt 或 --prompt-file <路径|-> 之一。");
  if (bag.single.has("profile") && bag.bools.has("device-only")) throw new Error("--profile 与 --device-only 不能同时使用。");
  const mode = bag.single.get("mode");
  if (mode !== undefined && !TASK_MODES.has(mode as TaskPermissionMode)) throw new Error("--mode 只支持 manual、plan 或 acceptEdits。");
  const minutes = parseNumberOption(bag.single, "minutes", 1, 1440, true);
  const actions = parseNumberOption(bag.single, "actions", 1, 10000, true);
  const budgetUsd = parseNumberOption(bag.single, "budget", Number.MIN_VALUE, 1000);
  const limits = { ...(minutes === undefined ? {} : { minutes }), ...(actions === undefined ? {} : { actions }), ...(budgetUsd === undefined ? {} : { budgetUsd }) };
  const skill = parseSkillSelection(bag.single.get("skill"), bag.multi.get("skill-param"));
  const grant = parseGrantOption(bag.single.get("grant-origin"), bag.single.get("grant-effects"), parseNumberOption(bag.single, "grant-max-actions", 1, 500, true));
  const profile = bag.bools.has("device-only") ? "__device__" : bag.single.get("profile");
  return {
    local: "agent", verb: "template", json: bag.bools.has("json"),
    command: {
      action: "template.save",
      ...(bag.single.has("id") ? { id: bag.single.get("id") } : {}),
      name,
      ...(profile ? { profile } : {}),
      task: {
        prompt: hasPrompt ? bag.single.get("prompt")! : "",
        ...(bag.single.has("authorization") ? { authorization: bag.single.get("authorization") } : {}),
        ...(mode ? { mode: mode as TaskPermissionMode } : {}),
        ...(bag.single.has("model") ? { model: bag.single.get("model") } : {}),
        ...(bag.multi.has("item") ? { items: bag.multi.get("item") } : {}),
        ...(bag.multi.has("material") ? { materialIds: bag.multi.get("material") } : {}),
        ...(bag.multi.has("attachment") ? { attachmentIds: bag.multi.get("attachment") } : {}),
        ...(skill ? { skill } : {}),
        ...(grant ? { grant } : {}),
        ...(Object.keys(limits).length ? { limits } : {})
      }
    },
    ...(hasPromptFile ? { deferred: { promptFile: bag.single.get("prompt-file") } } : {})
  };
}

export function parseAttachmentArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub === "list") {
    const bag = scanFlags(rest.slice(1), { value: ["task"] });
    if (bag.help) return help();
    requireCount("attachment list", bag.positionals, 0);
    return { local: "agent", verb: "attachment", json: bag.bools.has("json"), command: { action: "task.attachments.list", ...(bag.single.has("task") ? { id: bag.single.get("task") } : {}) } };
  }
  if (sub === "import") {
    const bag = scanFlags(rest.slice(1), { value: ["task"] });
    if (bag.help) return help();
    if (!bag.positionals.length || bag.positionals.length > 50) throw new Error("attachment import 需要 1 到 50 个文件路径。");
    return {
      local: "agent", verb: "attachment", json: bag.bools.has("json"),
      command: { action: "task.attachments.import", paths: bag.positionals, ...(bag.single.has("task") ? { id: bag.single.get("task") } : {}) },
      deferred: { attachmentPaths: bag.positionals }
    };
  }
  if (sub === "delete") {
    const bag = scanFlags(rest.slice(1), { bool: ["dry-run", "yes"] });
    if (bag.help) return help();
    requireCount("attachment delete", bag.positionals, 1);
    const { dryRun } = requireDestructiveGuard("agent attachment delete", bag);
    const id = requirePositional(bag.positionals, 0, "附件 ID");
    return { local: "agent", verb: "attachment", id, json: bag.bools.has("json"), command: { action: "task.attachments.delete", id, ...(dryRun ? { dryRun: true } : {}) } };
  }
  throw new Error("用法：ppilot agent attachment <list|import|delete> [...] [--json]");
}

export function parseArtifactArgs(rest: string[], help: () => ParsedExtendedAgentCommand): ParsedExtendedAgentCommand {
  const sub = rest[0];
  if (!sub || sub === "--help" || sub === "-h") return help();
  if (sub !== "preview") throw new Error("用法：ppilot agent artifact preview <附件或输出ID> [--task <任务ID>] [--json]");
  const bag = scanFlags(rest.slice(1), { value: ["task"] });
  if (bag.help) return help();
  requireCount("artifact preview", bag.positionals, 1);
  const id = requirePositional(bag.positionals, 0, "附件或输出 ID");
  return { local: "agent", verb: "artifact", id, json: bag.bools.has("json"), command: { action: "task.artifact.preview", id, ...(bag.single.has("task") ? { taskId: bag.single.get("task") } : {}) } };
}
