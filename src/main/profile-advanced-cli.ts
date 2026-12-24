import type { ProfileProxyConfig, ProfileReadinessExpectation } from "../shared/types";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import type { ParsedProfileCliCommand } from "./profile-cli";
import { parseProfileFleetCliArgs } from "./profile-fleet-cli";

export function parseProfileAdvancedCliArgs(
  positionals: string[],
  json: boolean,
  yes: boolean
): ParsedProfileCliCommand | null {
  const verb = positionals[1];
  const rest = positionals.slice(2);
  if (verb === "proxy") return parseProxyArgs(rest, json);
  if (verb === "bifrost") return parseBifrostArgs(rest, json);
  if (verb === "agent-access" || verb === "agent-settings") return parseAgentAccessArgs(rest, json);
  if (verb === "tag") return parseTagArgs(rest, json);
  if (verb === "pin" || verb === "unpin") return parsePinArgs(verb, rest, json);
  if (verb === "order") return parseOrderArgs(rest, json);
  if (verb === "shortcut") return parseShortcutArgs(rest, json);
  if (verb === "readiness") return parseReadinessArgs(rest, json);
  if (verb === "suggest-port") return parseSuggestPortArgs(rest, json);
  if (verb === "focus") return parseSingleSelector("profile.focus", "focus", rest, json);
  if (verb === "frontmost") return parseSingleSelector("profile.frontmost", "frontmost", rest, json);
  if (verb === "connect-system" || verb === "connect-running-system-chrome" || verb === "connect-chrome") {
    return parseSingleSelector("profile.connect_system_chrome", verb, rest, json);
  }
  return parseProfileFleetCliArgs(verb, rest, json, yes);
}

function parseProxyArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  const sub = rest[0];
  if (sub === "get") return parseSingleSelector("profile.proxy.get", "proxy get", rest.slice(1), json);
  if (sub === "clear") {
    let selector: string | undefined;
    let dryRun = false;
    for (const token of rest.slice(1)) {
      if (token === "--dry-run") { dryRun = true; continue; }
      if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
      throw new Error("用法：profile proxy clear <名称|ID> [--dry-run] [--json]");
    }
    return {
      json,
      command: {
        action: "profile.proxy.set",
        selector: requiredValue(selector, "proxy clear 需要 Profile 名称或 ID"),
        config: null,
        ...(dryRun ? { dryRun: true } : {})
      }
    };
  }
  if (sub !== "set") throw new Error("用法：profile proxy <get|set|clear> <名称|ID> ...");
  return parseProxySetArgs(rest.slice(1), json);
}

function parseProxySetArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let mode: "system" | "direct" | "upstream" | "bifrost" | undefined;
  let server: string | undefined;
  let bypassList: string | undefined;
  let listenerPort: number | undefined;
  const rules: string[] = [];
  const groupRules: string[] = [];
  const disabledRules: string[] = [];
  const disabledGroupRules: string[] = [];
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };
  const setMode = (next: "system" | "direct" | "upstream" | "bifrost"): void => {
    if (mode && mode !== next) throw new Error("proxy set 不能同时指定多个不同的代理模式。");
    mode = next;
  };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token === "--clear" || token === "--system") { setMode("system"); continue; }
    if (token === "--direct") { setMode("direct"); continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--mode") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--mode 只支持 system、direct、upstream 或 bifrost。" });
      if (!["system", "direct", "upstream", "bifrost"].includes(resolved.value)) {
        throw new Error("--mode 只支持 system、direct、upstream 或 bifrost。");
      }
      setMode(resolved.value as "system" | "direct" | "upstream" | "bifrost");
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--server") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--server 需要上游代理地址（如 http://127.0.0.1:7897）。" });
      server = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--bypass" || parsed?.flag === "--bypass-list") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要逗号分隔的绕过列表。` });
      bypassList = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--port" || parsed?.flag === "--listener-port") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要 1024-65535 之间的端口。` });
      listenerPort = parsePort(resolved.value, parsed.flag);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--rule") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--rule 需要 Bifrost 本地规则名。" });
      pushCsv(rules, resolved.value);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--group-rule") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--group-rule 需要 group/rule 名称。" });
      pushCsv(groupRules, resolved.value);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--disable-rule") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--disable-rule 需要本地规则名。" });
      pushCsv(disabledRules, resolved.value);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--disable-group-rule") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--disable-group-rule 需要 group/rule 名称。" });
      pushCsv(disabledGroupRules, resolved.value);
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else {
      throw new Error("用法：profile proxy set <名称|ID> --mode <system|direct|upstream|bifrost> [--server <URL> [--bypass <LIST>]] [--port <PORT> --rule <NAME> ...] [--dry-run] [--json]");
    }
  }

  const hasUpstreamFlags = server !== undefined || bypassList !== undefined;
  const hasBifrostFlags = listenerPort !== undefined || rules.length > 0 || groupRules.length > 0 || disabledRules.length > 0 || disabledGroupRules.length > 0;
  if (!mode) {
    if (hasUpstreamFlags && hasBifrostFlags) throw new Error("请使用 --mode 明确指定 upstream 或 bifrost。");
    if (hasUpstreamFlags) mode = "upstream";
    else if (hasBifrostFlags) mode = "bifrost";
    else throw new Error("proxy set 需要指定 --mode <system|direct|upstream|bifrost>（或 --clear / --direct / --server / --port）。");
  }

  let config: ProfileProxyConfig | null;
  if (mode === "system") {
    if (hasUpstreamFlags || hasBifrostFlags) throw new Error("--mode system / --clear 不能与 upstream 或 bifrost 参数同时使用。");
    config = null;
  } else if (mode === "direct") {
    if (hasUpstreamFlags || hasBifrostFlags) throw new Error("--mode direct 不能与 upstream 或 bifrost 参数同时使用。");
    config = { kind: "direct" };
  } else if (mode === "upstream") {
    if (hasBifrostFlags) throw new Error("--mode upstream 不能与 Bifrost 参数同时使用。");
    config = {
      kind: "upstream",
      server: requiredValue(server, "--mode upstream 需要 --server <URL>"),
      ...(bypassList !== undefined ? { bypassList } : {})
    };
  } else {
    if (hasUpstreamFlags) throw new Error("--mode bifrost 不能与 --server 或 --bypass 同时使用。");
    if (listenerPort === undefined) throw new Error("--mode bifrost 需要 --port <1024-65535>。");
    if (!rules.length && !groupRules.length) throw new Error("--mode bifrost 至少需要一条 --rule 或 --group-rule。");
    config = {
      kind: "bifrost",
      listenerPort,
      rules,
      groupRules,
      ...(disabledRules.length ? { disabledRules } : {}),
      ...(disabledGroupRules.length ? { disabledGroupRules } : {})
    };
  }

  return {
    json,
    command: {
      action: "profile.proxy.set",
      selector: requiredValue(selector, "proxy set 需要 Profile 名称或 ID"),
      config,
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseBifrostArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  const sub = rest[0] || "status";
  if (sub === "status" || sub === "snapshot") {
    if (rest.length > 1) throw new Error("用法：profile bifrost status [--json]");
    return { json, command: { action: "profile.bifrost.snapshot" } };
  }
  if (sub === "disable-rule") {
    let ruleName: string | undefined;
    let dryRun = false;
    for (const token of rest.slice(1)) {
      if (token === "--dry-run") { dryRun = true; continue; }
      if (!token.startsWith("--") && ruleName === undefined) { ruleName = token; continue; }
      throw new Error("用法：profile bifrost disable-rule <规则名> [--dry-run] [--json]");
    }
    return {
      json,
      command: {
        action: "profile.bifrost.disable_rule",
        ruleName: requiredValue(ruleName, "disable-rule 需要 Bifrost 规则名"),
        ...(dryRun ? { dryRun: true } : {})
      }
    };
  }
  throw new Error("用法：profile bifrost <status|snapshot|disable-rule> ...");
}

function parseAgentAccessArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let disabled: boolean | undefined;
  const setDisabled = (next: boolean): void => {
    if (disabled !== undefined) throw new Error("agent-access 不能重复指定允许/禁止状态。");
    disabled = next;
  };
  for (const token of rest) {
    if (token === "--allow" || token === "allow" || token === "on") { setDisabled(false); continue; }
    if (token === "--block" || token === "--disable" || token === "block" || token === "off") { setDisabled(true); continue; }
    if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
    throw new Error("用法：profile agent-access <名称|ID> [allow|block|--allow|--block] [--json]");
  }
  return {
    json,
    command: {
      action: "profile.agent_settings",
      selector: requiredValue(selector, "agent-access 需要 Profile 名称或 ID"),
      ...(disabled !== undefined ? { agentAccessDisabled: disabled } : {})
    }
  };
}

function parseTagArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let tag: string | null | undefined;
  let clear = false;
  for (const token of rest) {
    if (token === "--clear") { clear = true; continue; }
    if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
    if (!token.startsWith("--") && tag === undefined) { tag = token; continue; }
    throw new Error("用法：profile tag <名称|ID> [<标签>|--clear] [--json]");
  }
  if (clear && tag !== undefined) throw new Error("tag 不能同时指定标签内容和 --clear。");
  return {
    json,
    command: {
      action: "profile.tag",
      selector: requiredValue(selector, "tag 需要 Profile 名称或 ID"),
      ...(clear ? { tag: null } : tag !== undefined ? { tag } : {})
    }
  };
}

function parsePinArgs(verb: "pin" | "unpin", rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let pinned = verb === "pin";
  for (const token of rest) {
    if (verb === "pin" && (token === "--off" || token === "--unpin")) { pinned = false; continue; }
    if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
    throw new Error(`用法：profile ${verb} <名称|ID>${verb === "pin" ? " [--off|--unpin]" : ""} [--json]`);
  }
  return {
    json,
    command: {
      action: "profile.mini_pin",
      selector: requiredValue(selector, `${verb} 需要 Profile 名称或 ID`),
      pinned
    }
  };
}

function parseOrderArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let scope: "main" | "mini" | undefined;
  let isSet = false;
  let clear = false;
  const selectors: string[] = [];
  const fail = (message: string): never => { throw new Error(message); };
  let startIndex = 0;

  if (rest[0] === "get") startIndex = 1;
  else if (rest[0] === "set") { isSet = true; startIndex = 1; }
  else if (rest[0] === "main" || rest[0] === "mini") { scope = rest[0]; startIndex = 1; }

  for (let i = startIndex; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--clear") { clear = true; isSet = true; continue; }
    if (token === "--main") { scope = "main"; continue; }
    if (token === "--mini") { scope = "mini"; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--scope") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--scope 只支持 main 或 mini。" });
      if (resolved.value !== "main" && resolved.value !== "mini") throw new Error("--scope 只支持 main 或 mini。");
      scope = resolved.value;
      i = resolved.nextIndex;
    } else if (!token.startsWith("--")) {
      selectors.push(token);
    } else {
      throw new Error("用法：profile order [main|mini|get|set] [--scope main|mini] [<名称|ID>...|--clear] [--json]");
    }
  }

  if (isSet || selectors.length > 0 || clear) {
    if (!scope) throw new Error("设置排序需要指定 --scope main|mini（或 profile order main|mini <名称|ID>...）。");
    if (clear && selectors.length > 0) throw new Error("order 不能同时指定 Profile 列表和 --clear。");
    if (!clear && selectors.length === 0) throw new Error("order set 需要至少一个 Profile 名称/ID，或传入 --clear。");
    return { json, command: { action: "profile.order.set", scope, selectors, ...(clear ? { clear: true } : {}) } };
  }
  return { json, command: { action: "profile.order.get", scope: scope || "all" } };
}

function parseShortcutArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let shortcut: string | null | undefined;
  let clear = false;
  for (const token of rest) {
    if (token === "--clear") { clear = true; continue; }
    if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
    if (!token.startsWith("--") && shortcut === undefined) { shortcut = token; continue; }
    throw new Error("用法：profile shortcut <名称|ID> [<快捷键>|--clear] [--json]");
  }
  if (clear && shortcut !== undefined) throw new Error("shortcut 不能同时指定快捷键和 --clear。");
  return {
    json,
    command: {
      action: "profile.shortcut",
      selector: requiredValue(selector, "shortcut 需要 Profile 名称或 ID"),
      ...(clear ? { shortcut: null } : shortcut !== undefined ? { shortcut } : {})
    }
  };
}

function parseReadinessArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  const expectation: ProfileReadinessExpectation = {};
  const requiredBifrostRules: string[] = [];
  const fail = (message: string): never => { throw new Error(message); };

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--require-running") { expectation.requireRunning = true; continue; }
    if (token === "--no-require-running") { expectation.requireRunning = false; continue; }
    if (token === "--require-cdp") { expectation.requireCdp = true; continue; }
    if (token === "--no-require-cdp") { expectation.requireCdp = false; continue; }
    if (token === "--require-agent-control") { expectation.requireAgentControl = true; continue; }
    if (token === "--require-foreground") { expectation.requireForeground = true; continue; }
    if (token === "--require-browser-account") { expectation.requireBrowserAccount = true; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--port" || parsed?.flag === "--expected-port") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要 1024-65535 之间的端口。` });
      expectation.expectedLogicalPort = parsePort(resolved.value, parsed.flag);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--proxy-kind") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--proxy-kind 只支持 system、bifrost、upstream 或 direct。" });
      if (!["system", "bifrost", "upstream", "direct"].includes(resolved.value)) {
        throw new Error("--proxy-kind 只支持 system、bifrost、upstream 或 direct。");
      }
      expectation.expectedProxyKind = resolved.value as ProfileReadinessExpectation["expectedProxyKind"];
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--require-bifrost-rule") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--require-bifrost-rule 需要规则名称。" });
      pushCsv(requiredBifrostRules, resolved.value);
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--target-url") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--target-url 需要目标 URL 片段。" });
      expectation.expectedTargetUrlIncludes = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--login-label") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--login-label 需要登录态标签。" });
      expectation.expectedLoginLabel = resolved.value;
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else {
      throw new Error("用法：profile readiness <名称|ID> [--require-running|--no-require-running] [--require-cdp|--no-require-cdp] [--require-agent-control] [--require-foreground] [--require-browser-account] [--port <PORT>] [--proxy-kind <KIND>] [--require-bifrost-rule <RULE>] [--target-url <SUBSTR>] [--login-label <LABEL>] [--json]");
    }
  }
  if (requiredBifrostRules.length) expectation.requiredBifrostRules = requiredBifrostRules;
  return {
    json,
    command: {
      action: "profile.readiness",
      selector: requiredValue(selector, "readiness 需要 Profile 名称或 ID"),
      ...(Object.keys(expectation).length ? { expectation } : {})
    }
  };
}

function parseSuggestPortArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let preferredPort: number | undefined;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--preferred" || parsed?.flag === "--port") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: `${parsed.flag} 需要 1024-65535 之间的端口。` });
      preferredPort = parsePort(resolved.value, parsed.flag);
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && preferredPort === undefined) {
      preferredPort = parsePort(token, "端口");
    } else {
      throw new Error("用法：profile suggest-port [期望端口] [--preferred <端口>] [--json]");
    }
  }
  return {
    json,
    command: {
      action: "profile.suggest_port",
      ...(preferredPort !== undefined ? { preferredPort } : {})
    }
  };
}

function parseSingleSelector(
  action: "profile.proxy.get" | "profile.focus" | "profile.frontmost" | "profile.connect_system_chrome",
  label: string,
  rest: string[],
  json: boolean
): ParsedProfileCliCommand {
  if (rest.length !== 1 || rest[0].startsWith("--")) throw new Error(`用法：profile ${label} <名称|ID> [--json]`);
  return { json, command: { action, selector: requiredValue(rest[0], `${label} 需要 Profile 名称或 ID`) } };
}

function pushCsv(target: string[], raw: string): void {
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !target.includes(trimmed)) target.push(trimmed);
  }
}

function parsePort(raw: string, label: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是 1024-65535 之间的整数。`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${label} 必须是 1024-65535 之间的整数。`);
  return port;
}

function requiredValue(value: string | undefined, message: string): string {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(message);
  return normalized;
}
