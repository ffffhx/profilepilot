import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import { parseProfileAdvancedCliArgs } from "./profile-advanced-cli";

export { formatProfileCliSuccess, formatProfileLine, profileCliHelpText, topLevelCliHelpText } from "./profile-cli-format";

export interface ParsedProfileCliCommand {
  command: ProfilePilotManagementCommand;
  json: boolean;
}

export function isProfileHelpInvocation(args: string[]): boolean {
  const first = args[0];
  return (first === "profile" || first === "profiles") && (args.includes("--help") || args.includes("-h"));
}

export function parseProfileCliArgs(positionals: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  const verb = positionals[1];
  if (!verb) {
    throw new Error("用法错误：请使用 profile <list|default|get|create|clone|import|sync|rename|configure|start|stop|delete>。");
  }
  if (verb === "list" && positionals.length === 2) {
    return { json, command: { action: "profile.list" } };
  }
  if (verb === "default") {
    if (positionals.length > 3) throw new Error("用法：profile default [名称|ID|--clear]。");
    return {
      json,
      command: {
        action: "profile.default",
        ...(positionals[2] !== undefined
          ? { selector: positionals[2] === "--clear" ? null : requiredValue(positionals[2], "需要 Profile 名称或 ID") }
          : {})
      }
    };
  }
  if (verb === "get" || verb === "stop" || verb === "delete") {
    const selector = requiredValue(positionals[2], `${verb} 需要 Profile 名称或 ID`);
    if (positionals.length !== 3) throw new Error(`${verb} 只接受一个 Profile 名称或 ID。`);
    const action = `profile.${verb}` as "profile.get" | "profile.stop" | "profile.delete";
    return {
      json,
      command: action === "profile.delete"
        ? { action, selector, confirmed: yes }
        : { action, selector }
    };
  }
  if (verb === "start") return parseProfileStartArgs(positionals.slice(2), json);
  if (verb === "configure") {
    let hideValue: string | undefined;
    if (positionals.length === 5 && positionals[3] === "--hide-automation") {
      hideValue = positionals[4];
    } else if (positionals.length === 4 && positionals[3].startsWith("--hide-automation=")) {
      hideValue = positionals[3].slice("--hide-automation=".length);
    }
    if (!hideValue || !["on", "off"].includes(hideValue)) {
      throw new Error("configure 需要 <名称|ID> --hide-automation <on|off>；保存后下次启动生效。");
    }
    return {
      json,
      command: {
        action: "profile.configure",
        selector: requiredValue(positionals[2], "configure 需要 Profile 名称或 ID"),
        hideAutomation: hideValue === "on"
      }
    };
  }
  if (verb === "create") return parseProfileCreateArgs(positionals.slice(2), json);
  if (verb === "rename") {
    if (positionals.length !== 4) throw new Error("rename 需要 Profile 名称或 ID，以及新名称。");
    return {
      json,
      command: {
        action: "profile.rename",
        selector: requiredValue(positionals[2], "rename 需要 Profile 名称或 ID"),
        name: requiredValue(positionals[3], "rename 需要新名称")
      }
    };
  }
  if (verb === "clone") return parseProfileCloneArgs(positionals.slice(2), json);
  if (verb === "import") return parseProfileImportArgs(positionals.slice(2), json);
  if (verb === "sync" || verb === "account-sync") return parseProfileSyncArgs(positionals.slice(2), json);
  const advanced = parseProfileAdvancedCliArgs(positionals, json, yes);
  if (advanced) return advanced;
  throw new Error(`不支持的 profile 命令：${verb}`);
}

function parseProfileStartArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let cdp = false;
  let cdpPort: number | undefined;
  let background = false;
  let headless = false;
  let headed = false;
  let xvfb = false;
  let noSandbox = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--cdp") {
      if (cdp) throw new Error("start 不能重复指定 --cdp。");
      cdp = true;
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        if (selector !== undefined) {
          cdpPort = parseCliPort(next, "--cdp 端口");
          i += 1;
        } else if (/^\d+$/.test(next) && rest.slice(i + 2).some((token) => !token.startsWith("--"))) {
          cdpPort = parseCliPort(next, "--cdp 端口");
          i += 1;
        }
      }
    } else if (arg.startsWith("--cdp=")) {
      if (cdp) throw new Error("start 不能重复指定 --cdp。");
      cdp = true;
      cdpPort = parseCliPort(arg.slice("--cdp=".length), "--cdp 端口");
    } else if (arg === "--background") {
      if (background) throw new Error("start 不能重复指定 --background。");
      background = true;
    } else if (arg === "--headless") {
      if (headless) throw new Error("start 不能重复指定 --headless。");
      headless = true;
    } else if (arg === "--headed") {
      if (headed) throw new Error("start 不能重复指定 --headed。");
      headed = true;
    } else if (arg === "--xvfb") {
      if (xvfb) throw new Error("start 不能重复指定 --xvfb。");
      xvfb = true;
    } else if (arg === "--no-sandbox") {
      if (noSandbox) throw new Error("start 不能重复指定 --no-sandbox。");
      noSandbox = true;
    } else if (!arg.startsWith("--") && selector === undefined) {
      selector = arg;
    } else {
      throw new Error("start 用法：profile start <名称|ID> [--cdp [端口]] [--background] [--headless|--headed] [--xvfb] [--no-sandbox] [--json]");
    }
  }
  if (headless && (headed || xvfb)) {
    throw new Error("--headless 不能与 --headed 或 --xvfb 同时指定。");
  }
  return {
    json,
    command: {
      action: "profile.start",
      selector: requiredValue(selector, "start 需要 Profile 名称或 ID"),
      ...(cdp ? { cdp: true } : {}),
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      ...(background ? { background: true } : {}),
      ...(headless ? { headless: true } : {}),
      ...(headed ? { headed: true } : {}),
      ...(xvfb ? { xvfb: true } : {}),
      ...(noSandbox ? { noSandbox: true } : {})
    }
  };
}

function parseProfileCreateArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let name: string | undefined;
  let browserKind: import("../shared/types").BrowserKind | undefined;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const parsedFlag = splitLongFlag(rest[i]);
    if (parsedFlag?.flag === "--name") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "create 需要名称" });
      name = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--browser") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--browser 只支持 chrome、edge、brave 或 chromium。" });
      const candidate = resolved.value;
      i = resolved.nextIndex;
      if (!["chrome", "edge", "brave", "chromium"].includes(String(candidate))) {
        throw new Error("--browser 只支持 chrome、edge、brave 或 chromium。");
      }
      browserKind = candidate as import("../shared/types").BrowserKind;
    } else if (!rest[i].startsWith("--") && name === undefined) {
      name = rest[i];
    } else {
      throw new Error("create 用法：profile create --name <名称> [--browser chrome|edge|brave|chromium]");
    }
  }
  return {
    json,
    command: {
      action: "profile.create",
      name: requiredValue(name, "create 需要 --name <名称>"),
      ...(browserKind ? { browserKind } : {})
    }
  };
}

function parseProfileCloneArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let source: string | undefined;
  let namePrefix: string | undefined;
  let count: number | undefined;
  let basePort: number | undefined;
  let includeExtensions = false;
  let launchAfter = false;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--include-extensions") { includeExtensions = true; continue; }
    if (token === "--launch" || token === "--launch-after") { launchAfter = true; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--source" || parsedFlag?.flag === "--from") {
      if (source !== undefined) throw new Error("clone 不能重复指定源 Profile。");
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "clone 需要源 Profile 名称或 ID。" });
      source = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--name" || parsedFlag?.flag === "--name-prefix") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: `${parsedFlag.flag} 需要名称前缀。` });
      namePrefix = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--count") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--count 需要 1-20 之间的整数。" });
      count = parseCloneCount(resolved.value);
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--base-port") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--base-port 需要 1024-65535 之间的端口。" });
      basePort = parseCliPort(resolved.value, "--base-port");
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && source === undefined) {
      source = token;
    } else {
      throw new Error("clone 用法：profile clone <源名称|ID> [--name <前缀>] [--count <1-20>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]");
    }
  }

  return {
    json,
    command: {
      action: "profile.clone",
      source: requiredValue(source, "clone 需要源 Profile 名称或 ID"),
      ...(namePrefix !== undefined ? { namePrefix } : {}),
      ...(count !== undefined ? { count } : {}),
      ...(basePort !== undefined ? { basePort } : {}),
      ...(includeExtensions ? { includeExtensions: true } : {}),
      ...(launchAfter ? { launchAfter: true } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseProfileImportArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let source: string | undefined;
  let allNative = false;
  let namePrefix: string | undefined;
  let basePort: number | undefined;
  let includeExtensions = false;
  let launchAfter = false;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--all" || token === "--all-native") { allNative = true; continue; }
    if (token === "--include-extensions") { includeExtensions = true; continue; }
    if (token === "--launch" || token === "--launch-after") { launchAfter = true; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--source" || parsedFlag?.flag === "--from") {
      if (source !== undefined) throw new Error("import 不能重复指定源 Profile。");
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "import 需要原生 Profile 名称或 ID。" });
      source = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--name" || parsedFlag?.flag === "--name-prefix") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: `${parsedFlag.flag} 需要名称前缀。` });
      namePrefix = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--base-port") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--base-port 需要 1024-65535 之间的端口。" });
      basePort = parseCliPort(resolved.value, "--base-port");
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && source === undefined) {
      source = token;
    } else {
      throw new Error("import 用法：profile import <原生名称|ID>|--all [--name <前缀>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]");
    }
  }
  if (allNative && source !== undefined) {
    throw new Error("import 不能同时指定具体源 Profile 和 --all。");
  }
  if (!allNative && source === undefined) {
    throw new Error("import 需要系统原生 Profile 名称/ID（如 native:Default），或传入 --all。");
  }

  return {
    json,
    command: {
      action: "profile.import",
      ...(source !== undefined ? { source: requiredValue(source, "import 需要原生 Profile 名称或 ID") } : {}),
      ...(allNative ? { allNative: true } : {}),
      ...(namePrefix !== undefined ? { namePrefix } : {}),
      ...(basePort !== undefined ? { basePort } : {}),
      ...(includeExtensions ? { includeExtensions: true } : {}),
      ...(launchAfter ? { launchAfter: true } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseProfileSyncArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let source: string | undefined;
  let target: string | undefined;
  let onlyChanged = true;
  let includeExtensions = false;
  let onlyExtensions = false;
  let includeGoogleLogin = false;
  let launchTarget = false;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--all" || token === "--full") { onlyChanged = false; continue; }
    if (token === "--include-extensions") { includeExtensions = true; continue; }
    if (token === "--only-extensions") { onlyExtensions = true; continue; }
    if (token === "--include-google") { includeGoogleLogin = true; continue; }
    if (token === "--launch" || token === "--launch-target") { launchTarget = true; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--source" || parsedFlag?.flag === "--from") {
      if (source !== undefined) throw new Error("sync 不能重复指定源 Profile。");
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "sync 需要源 Profile 名称或 ID。" });
      source = resolved.value;
      i = resolved.nextIndex;
    } else if (parsedFlag?.flag === "--target" || parsedFlag?.flag === "--to") {
      if (target !== undefined) throw new Error("sync 不能重复指定目标 Profile。");
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "sync 需要目标 Profile 名称或 ID。" });
      target = resolved.value;
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && source === undefined) {
      source = token;
    } else if (!token.startsWith("--") && target === undefined) {
      target = token;
    } else {
      throw new Error("sync 用法：profile sync <源名称|ID> <目标名称|ID> [--all] [--include-extensions] [--only-extensions] [--include-google] [--launch] [--dry-run] [--json]");
    }
  }
  if (includeGoogleLogin && onlyExtensions) {
    throw new Error("--include-google 只对账号数据同步有效，不能和 --only-extensions 一起用。");
  }

  return {
    json,
    command: {
      action: "profile.sync",
      source: requiredValue(source, "sync 需要源 Profile 名称或 ID"),
      target: requiredValue(target, "sync 需要目标 Profile 名称或 ID"),
      ...(onlyChanged ? {} : { onlyChanged: false }),
      ...(includeExtensions ? { includeExtensions: true } : {}),
      ...(onlyExtensions ? { onlyExtensions: true } : {}),
      ...(includeGoogleLogin ? { includeGoogleLogin: true } : {}),
      ...(launchTarget ? { launchTarget: true } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseCloneCount(raw: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error("--count 必须是 1-20 之间的整数。");
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 20) {
    throw new Error("--count 必须是 1-20 之间的整数。");
  }
  return count;
}

function parseCliPort(raw: string, label: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error(`${label}必须是 1024-65535 之间的整数。`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`${label}必须是 1024-65535 之间的整数。`);
  }
  return port;
}

function requiredValue(value: string | undefined, message: string): string {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(message);
  return normalized;
}
