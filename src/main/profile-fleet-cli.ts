import type { AgentControlNoticeReason } from "../shared/types";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import type { ParsedProfileCliCommand } from "./profile-cli";

const TAKEOVER_REASONS = new Set<AgentControlNoticeReason>([
  "user_takeover",
  "user_stop",
  "user_disconnect",
  "agent_complete"
]);

export function parseProfileFleetCliArgs(
  verb: string,
  rest: string[],
  json: boolean,
  yes: boolean
): ParsedProfileCliCommand | null {
  if (verb === "external") return parseExternalArgs(rest, json, yes);
  if (verb === "cdp") return parseCdpArgs(rest, json, yes);
  if (verb === "disconnect-cdp") return parseCdpDisconnectArgs(rest, json, yes);
  if (verb === "takeover") return parseTakeoverArgs(rest, json);
  if (verb === "resume") return parseResumeArgs(rest, json);
  if (verb === "takeover-history") return parseTakeoverHistoryArgs(rest, json);
  if (verb === "sync-diff") return parseSyncDiffArgs(rest, json);
  if (verb === "clones") return parseClonesArgs(rest, json, yes);
  if (verb === "refresh-clones") return parseClonesRefreshOrLaunch("profile.clones.refresh", "refresh-clones", rest, json);
  if (verb === "reset-clone") return parseClonesResetArgs(rest, json, yes);
  if (verb === "recycle-clones") return parseClonesRecycleArgs(rest, json, yes);
  if (verb === "launch-clones") return parseClonesRefreshOrLaunch("profile.clones.launch", "launch-clones", rest, json);
  return null;
}

function parseExternalArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  const sub = rest[0] || "list";
  if (sub === "list") {
    if (rest.length > 1) throw new Error("用法：profile external list [--json]");
    return { json, command: { action: "profile.external.list" } };
  }
  if (sub === "focus") {
    if (rest.length !== 2 || rest[1].startsWith("--")) {
      throw new Error("用法：profile external focus <USER_DATA_DIR> [--json]");
    }
    return { json, command: { action: "profile.external.focus", userDataDir: requiredValue(rest[1], "external focus 需要 userDataDir") } };
  }
  if (sub === "close") {
    let userDataDir: string | undefined;
    let dryRun = false;
    for (const token of rest.slice(1)) {
      if (token === "--dry-run") { dryRun = true; continue; }
      if (!token.startsWith("--") && userDataDir === undefined) { userDataDir = token; continue; }
      throw new Error("用法：profile external close <USER_DATA_DIR> [--dry-run] [--yes] [--json]");
    }
    return {
      json,
      command: {
        action: "profile.external.close",
        userDataDir: requiredValue(userDataDir, "external close 需要 userDataDir"),
        confirmed: yes,
        ...(dryRun ? { dryRun: true } : {})
      }
    };
  }
  throw new Error("用法：profile external <list|focus|close> ...");
}

function parseCdpArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  const sub = rest[0];
  if (sub === "clients") {
    const tail = rest.slice(1);
    if (tail.length !== 1 || tail[0].startsWith("--")) throw new Error("用法：profile cdp clients <名称|ID> [--json]");
    return { json, command: { action: "profile.cdp.clients", selector: requiredValue(tail[0], "cdp clients 需要 Profile 名称或 ID") } };
  }
  if (sub === "disconnect") return parseCdpDisconnectArgs(rest.slice(1), json, yes);
  throw new Error("用法：profile cdp <clients|disconnect> <名称|ID> ...");
}

function parseCdpDisconnectArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let pid: number | undefined;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--pid") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--pid 需要正整数 PID。" });
      pid = parsePositiveInt(resolved.value, "--pid");
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else if (!token.startsWith("--") && pid === undefined) {
      pid = parsePositiveInt(token, "PID");
    } else {
      throw new Error("用法：profile cdp disconnect <名称|ID> <PID> [--dry-run] [--yes] [--json]");
    }
  }
  if (pid === undefined) throw new Error("cdp disconnect 需要客户端 PID。");
  return {
    json,
    command: {
      action: "profile.cdp.disconnect",
      selector: requiredValue(selector, "cdp disconnect 需要 Profile 名称或 ID"),
      pid,
      confirmed: yes,
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseTakeoverArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let session: string | undefined;
  const pids: number[] = [];
  let reason: AgentControlNoticeReason | undefined;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--session") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--session 需要会话名称。" });
      session = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--pid") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--pid 需要正整数 PID。" });
      pids.push(parsePositiveInt(resolved.value, "--pid"));
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--reason") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--reason 只支持 user_takeover、user_stop、user_disconnect 或 agent_complete。" });
      if (!TAKEOVER_REASONS.has(resolved.value as AgentControlNoticeReason)) {
        throw new Error("--reason 只支持 user_takeover、user_stop、user_disconnect 或 agent_complete。");
      }
      reason = resolved.value as AgentControlNoticeReason;
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else {
      throw new Error("用法：profile takeover <名称|ID> [--session <会话>] [--pid <PID>] [--reason <user_takeover|user_stop|user_disconnect|agent_complete>] [--dry-run] [--json]");
    }
  }
  return {
    json,
    command: {
      action: "profile.takeover",
      selector: requiredValue(selector, "takeover 需要 Profile 名称或 ID"),
      ...(session ? { session } : {}),
      ...(pids.length ? { pids } : {}),
      ...(reason ? { reason } : {}),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseResumeArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let session: string | undefined;
  const pids: number[] = [];
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--session") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--session 需要会话名称。" });
      session = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--pid") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--pid 需要正整数 PID。" });
      pids.push(parsePositiveInt(resolved.value, "--pid"));
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else {
      throw new Error("用法：profile resume <名称|ID> [--session <会话>] [--pid <PID>] [--json]");
    }
  }
  return {
    json,
    command: {
      action: "profile.resume",
      selector: requiredValue(selector, "resume 需要 Profile 名称或 ID"),
      ...(session ? { session } : {}),
      ...(pids.length ? { pids } : {})
    }
  };
}

function parseTakeoverHistoryArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let limit: number | undefined;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--profile") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--profile 需要 Profile 名称或 ID。" });
      selector = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--limit") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--limit 需要正整数。" });
      limit = parsePositiveInt(resolved.value, "--limit");
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && selector === undefined) {
      selector = token;
    } else {
      throw new Error("用法：profile takeover-history [--profile <名称|ID>] [--limit <数量>] [--json]");
    }
  }
  return {
    json,
    command: {
      action: "profile.takeover_history",
      ...(selector ? { selector } : {}),
      ...(limit !== undefined ? { limit } : {})
    }
  };
}

function parseSyncDiffArgs(rest: string[], json: boolean): ParsedProfileCliCommand {
  let source: string | undefined;
  let target: string | undefined;
  let onlyChanged = true;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--all" || token === "--full") { onlyChanged = false; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--source" || parsed?.flag === "--from") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "sync-diff 需要源 Profile 名称或 ID。" });
      source = resolved.value;
      i = resolved.nextIndex;
    } else if (parsed?.flag === "--target" || parsed?.flag === "--to") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "sync-diff 需要目标 Profile 名称或 ID。" });
      target = resolved.value;
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && source === undefined) {
      source = token;
    } else if (!token.startsWith("--") && target === undefined) {
      target = token;
    } else {
      throw new Error("用法：profile sync-diff <源名称|ID> <目标名称|ID> [--all] [--json]");
    }
  }
  return {
    json,
    command: {
      action: "profile.sync_diff",
      source: requiredValue(source, "sync-diff 需要源 Profile 名称或 ID"),
      target: requiredValue(target, "sync-diff 需要目标 Profile 名称或 ID"),
      ...(onlyChanged ? {} : { onlyChanged: false })
    }
  };
}

function parseClonesArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  const sub = rest[0] || "list";
  const tail = rest.slice(1);
  if (sub === "list") {
    let source: string | undefined;
    const fail = (message: string): never => { throw new Error(message); };
    for (let i = 0; i < tail.length; i += 1) {
      const token = tail[i];
      const parsed = splitLongFlag(token);
      if (parsed?.flag === "--source" || parsed?.flag === "--from") {
        const resolved = resolveLongFlagValue(tail, i, parsed, { onError: fail, missingMessage: "--source 需要源 Profile 名称或 ID。" });
        source = resolved.value;
        i = resolved.nextIndex;
      } else if (!token.startsWith("--") && source === undefined) {
        source = token;
      } else {
        throw new Error("用法：profile clones list [<源名称|ID>] [--json]");
      }
    }
    return { json, command: { action: "profile.clones.list", ...(source ? { source } : {}) } };
  }
  if (sub === "refresh") return parseClonesRefreshOrLaunch("profile.clones.refresh", "clones refresh", tail, json);
  if (sub === "reset") return parseClonesResetArgs(tail, json, yes);
  if (sub === "recycle") return parseClonesRecycleArgs(tail, json, yes);
  if (sub === "launch") return parseClonesRefreshOrLaunch("profile.clones.launch", "clones launch", tail, json);
  throw new Error("用法：profile clones <list|refresh|reset|recycle|launch> ...");
}

function parseClonesRefreshOrLaunch(
  action: "profile.clones.refresh" | "profile.clones.launch",
  label: string,
  rest: string[],
  json: boolean
): ParsedProfileCliCommand {
  let source: string | undefined;
  let dryRun = false;
  for (const token of rest) {
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("--") && source === undefined) { source = token; continue; }
    throw new Error(`用法：profile ${label} <源名称|ID> [--dry-run] [--json]`);
  }
  return {
    json,
    command: {
      action,
      source: requiredValue(source, `${label} 需要源 Profile 名称或 ID`),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseClonesResetArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  let selector: string | undefined;
  let dryRun = false;
  for (const token of rest) {
    if (token === "--dry-run") { dryRun = true; continue; }
    if (!token.startsWith("--") && selector === undefined) { selector = token; continue; }
    throw new Error("用法：profile clones reset <副本名称|ID> [--dry-run] [--yes] [--json]");
  }
  return {
    json,
    command: {
      action: "profile.clones.reset",
      selector: requiredValue(selector, "reset-clone 需要副本 Profile 名称或 ID"),
      confirmed: yes,
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parseClonesRecycleArgs(rest: string[], json: boolean, yes: boolean): ParsedProfileCliCommand {
  let days: number | undefined;
  let dryRun = false;
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--days") {
      const resolved = resolveLongFlagValue(rest, i, parsed, { onError: fail, missingMessage: "--days 需要大于等于 0 的整数天数。" });
      days = parseNonNegativeInt(resolved.value, "--days");
      i = resolved.nextIndex;
    } else if (!token.startsWith("--") && days === undefined) {
      days = parseNonNegativeInt(token, "天数");
    } else {
      throw new Error("用法：profile clones recycle --days <天数> [--dry-run] [--yes] [--json]");
    }
  }
  if (days === undefined) throw new Error("recycle 需要 --days <天数>（大于等于 0 的整数）。");
  return {
    json,
    command: {
      action: "profile.clones.recycle",
      days,
      confirmed: yes,
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}

function parsePositiveInt(raw: string, label: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是正整数。`);
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) throw new Error(`${label} 必须是正整数。`);
  return num;
}

function parseNonNegativeInt(raw: string, label: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是大于等于 0 的整数。`);
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) throw new Error(`${label} 必须是大于等于 0 的整数。`);
  return num;
}

function requiredValue(value: string | undefined, message: string): string {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(message);
  return normalized;
}
