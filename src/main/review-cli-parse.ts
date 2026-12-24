import type { ReviewFeedback, ReviewKind, ReviewSource } from "../shared/review";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import { isValidIanaTimezone } from "./schedules-review-hints";
import { isUuid } from "./schedules-review-cli-io";

export interface ParsedReviewCliCommand {
  json: boolean;
  help?: boolean;
  localView?: "feedback-list";
  wait?: boolean;
  timeoutSec?: number;
  outPath?: string;
  command?: ProfilePilotManagementCommand;
}

const FINDING_ID_RE = /^[a-f0-9]{24}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const REVIEW_SOURCES: readonly ReviewSource[] = ["trace", "profilepilot", "codex", "claude"];
const FEEDBACK_VALUES = new Set<ReviewFeedback>(["accepted", "dismissed", "existing", "pending"]);
const WEEKDAY_MAP: Record<string, number> = {
  "0": 0, sun: 0, sunday: 0, "1": 1, mon: 1, monday: 1, "2": 2, tue: 2, tuesday: 2,
  "3": 3, wed: 3, wednesday: 3, "4": 4, thu: 4, thursday: 4, "5": 5, fri: 5, friday: 5,
  "6": 6, sat: 6, saturday: 6
};

export function parseReviewCliArgs(args: string[]): ParsedReviewCliCommand {
  const json = args.includes("--json");
  if (!args.length || args.includes("--help") || args.includes("-h")) return { json, help: true };
  const verb = args[0];
  const rest = args.slice(1);

  if (verb === "status" || verb === "get") {
    if (rest.some((token) => token !== "--json")) throw new Error(`review ${verb} 不接受额外参数。`);
    return { json, command: { action: "task.review.status" } };
  }
  if (verb === "enable") return parseSimpleToggleArgs(rest, true, json);
  if (verb === "disable") return parseSimpleToggleArgs(rest, false, json);
  if (verb === "configure" || verb === "settings") return parseReviewConfigureArgs(rest, json);
  if (verb === "reset") return parseReviewResetArgs(rest, json);
  if (verb === "run" || verb === "trigger") return parseReviewRunArgs(rest, json);
  if (verb === "reports" || verb === "list") return parseReviewReportsArgs(rest, json);
  if (verb === "report" || verb === "show") return parseReviewReportArgs(rest, json);
  if (verb === "feedback") return parseReviewFeedbackArgs(rest, json);
  if (verb === "save-template" || verb === "to-template" || verb === "template") return parseReviewSaveTemplateArgs(rest, json);
  if (verb === "export-workflow") return parseReviewExportWorkflowArgs(rest, json);
  if (verb === "export") return parseReviewExportArgs(rest, json);
  throw new Error(`不支持的 review 命令：${verb}。运行 ppilot review --help 查看用法。`);
}

function parseSimpleToggleArgs(rest: string[], enabled: boolean, json: boolean): ParsedReviewCliCommand {
  let dryRun = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    throw new Error(`review ${enabled ? "enable" : "disable"} 不支持参数：${token}`);
  }
  return { json, command: { action: "task.review.configure", input: { enabled }, ...(dryRun ? { dryRun: true } : {}) } };
}

function parseReviewResetArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  let dryRun = false;
  let yes = false;
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token === "--yes") { yes = true; continue; }
    throw new Error(`review reset 不支持参数：${token}`);
  }
  if (!dryRun && !yes) throw new Error("review reset 需要显式传入 --yes（或使用 --dry-run 预览）。");
  return { json, command: { action: "task.review.reset", ...(dryRun ? { dryRun: true } : {}) } };
}

function parseReviewConfigureArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let enabled: boolean | undefined;
  let time: string | undefined;
  let timezone: string | undefined;
  let weeklyDay: number | undefined;
  let dryRun = false;
  let explicitSources: Record<ReviewSource, boolean> | undefined;
  const sourcePatches: Partial<Record<ReviewSource, boolean>> = {};

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token === "--enable" || token === "--enabled") {
      if (enabled === false) throw new Error("--enable 与 --disable 不能同时使用。");
      enabled = true; continue;
    }
    if (token === "--disable" || token === "--disabled") {
      if (enabled === true) throw new Error("--enable 与 --disable 不能同时使用。");
      enabled = false; continue;
    }
    const parsedFlag = splitLongFlag(token);
    if (!parsedFlag) throw new Error(`review configure 不支持参数：${token}`);
    const readVal = (msg?: string) => {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: msg });
      i = resolved.nextIndex;
      return resolved.value;
    };
    switch (parsedFlag.flag) {
      case "--time": {
        const value = readVal("--time 需要 HH:MM 格式时间。").trim();
        if (!TIME_RE.test(value)) throw new Error("--time 必须是 24 小时制 HH:MM（如 21:00）。");
        time = value; break;
      }
      case "--timezone": {
        const value = readVal("--timezone 需要 IANA 时区。").trim();
        if (!isValidIanaTimezone(value)) throw new Error(`无效的 IANA 时区：${value}`);
        timezone = value; break;
      }
      case "--weekly-day": {
        const raw = readVal("--weekly-day 需要 0-6 或 sun..sat。").trim().toLowerCase();
        if (!(raw in WEEKDAY_MAP)) throw new Error("--weekly-day 只支持 0-6 或 sun、mon、tue、wed、thu、fri、sat。");
        weeklyDay = WEEKDAY_MAP[raw]; break;
      }
      case "--source": {
        if (explicitSources) throw new Error("--source 与 --sources 不能同时使用。");
        const raw = readVal("--source 格式为 <trace|profilepilot|codex|claude>=<on|off>。").trim();
        const eq = raw.indexOf("=");
        if (eq <= 0) throw new Error("--source 格式为 <trace|profilepilot|codex|claude>=<on|off>。");
        const name = raw.slice(0, eq).toLowerCase() as ReviewSource;
        const flagVal = raw.slice(eq + 1).toLowerCase();
        if (!REVIEW_SOURCES.includes(name)) throw new Error(`未知的复盘来源：${name}（支持 ${REVIEW_SOURCES.join(", ")}）。`);
        if (!["on", "off", "true", "false"].includes(flagVal)) throw new Error(`--source 开关值只支持 on/off/true/false：${raw}`);
        sourcePatches[name] = flagVal === "on" || flagVal === "true"; break;
      }
      case "--sources": {
        if (Object.keys(sourcePatches).length) throw new Error("--source 与 --sources 不能同时使用。");
        const rawList = readVal("--sources 需要逗号分隔的来源列表。").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (!rawList.length) throw new Error("--sources 至少需要指定一个复盘来源。");
        const selected = new Set<ReviewSource>();
        for (const item of rawList) {
          if (!REVIEW_SOURCES.includes(item as ReviewSource)) throw new Error(`未知的复盘来源：${item}（支持 ${REVIEW_SOURCES.join(", ")}）。`);
          selected.add(item as ReviewSource);
        }
        explicitSources = { trace: selected.has("trace"), profilepilot: selected.has("profilepilot"), codex: selected.has("codex"), claude: selected.has("claude") };
        break;
      }
      default: throw new Error(`review configure 不支持参数：${parsedFlag.flag}`);
    }
  }

  const sources = explicitSources ?? (Object.keys(sourcePatches).length ? sourcePatches : undefined);
  const input = {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(weeklyDay !== undefined ? { weeklyDay } : {}),
    ...(sources ? { sources } : {})
  };
  if (!Object.keys(input).length) throw new Error("review configure 至少需要指定一个配置项（如 --enable、--time、--timezone、--weekly-day、--source）。");
  return { json, command: { action: "task.review.configure", input, ...(dryRun ? { dryRun: true } : {}) } };
}

function parseReviewRunArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let kind: ReviewKind | undefined;
  let wait = false;
  let timeoutSec = 180;
  let dryRun = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    if (token === "--wait") { wait = true; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--timeout") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--timeout 需要 5-900 之间的秒数。" });
      i = resolved.nextIndex;
      const num = Number(resolved.value);
      if (!Number.isSafeInteger(num) || num < 5 || num > 900) throw new Error("--timeout 需要 5 到 900 之间的整数秒。");
      timeoutSec = num; continue;
    }
    if (!token.startsWith("-") && !kind && (token === "daily" || token === "weekly")) { kind = token; continue; }
    throw new Error(`review run 不支持参数：${token}。用法：ppilot review run <daily|weekly> [--wait] [--timeout <秒>] [--dry-run] [--json]`);
  }
  if (!kind) throw new Error("review run 需要指定复盘类型：daily 或 weekly。");
  if (dryRun && wait) throw new Error("--dry-run 不能与 --wait 同时使用。");
  return { json, wait, timeoutSec, command: { action: "task.review.run", kind, ...(dryRun ? { dryRun: true } : {}) } };
}

function parseReviewReportsArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let kind: ReviewKind | undefined;
  let status: "complete" | "failed" | "running" | undefined;
  let limit: number | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    const parsedFlag = splitLongFlag(token);
    if (!parsedFlag) throw new Error(`review reports 不支持参数：${token}`);
    const readVal = (msg?: string) => {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: msg });
      i = resolved.nextIndex;
      return resolved.value;
    };
    if (parsedFlag.flag === "--kind") {
      const value = readVal("--kind 只支持 daily 或 weekly。").trim();
      if (value !== "daily" && value !== "weekly") throw new Error("--kind 只支持 daily 或 weekly。");
      kind = value;
    } else if (parsedFlag.flag === "--status") {
      const value = readVal("--status 只支持 complete、failed 或 running。").trim();
      if (!["complete", "failed", "running"].includes(value)) throw new Error("--status 只支持 complete、failed 或 running。");
      status = value as "complete" | "failed" | "running";
    } else if (parsedFlag.flag === "--limit") {
      const num = Number(readVal("--limit 需要 1-200 之间的整数。"));
      if (!Number.isSafeInteger(num) || num < 1 || num > 200) throw new Error("--limit 需要 1-200 之间的整数。");
      limit = num;
    } else throw new Error(`review reports 不支持参数：${parsedFlag.flag}`);
  }
  return { json, command: { action: "task.review.reports", ...(kind ? { kind } : {}), ...(status ? { status } : {}), ...(limit !== undefined ? { limit } : {}) } };
}

function parseReviewReportArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const positionals = rest.filter((token) => token !== "--json");
  if (positionals.length !== 1 || !isUuid(positionals[0])) throw new Error("review report 需要一个有效的报告 UUID。");
  return { json, command: { action: "task.review.report", id: positionals[0] } };
}

function parseReviewFeedbackArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  if (rest[0] === "list") {
    if (rest.slice(1).some((token) => token !== "--json")) throw new Error("review feedback list 不接受额外参数。");
    return { json, localView: "feedback-list", command: { action: "task.review.status" } };
  }
  const positionals: string[] = [];
  let note: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--note") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--note 需要反馈备注文本。", allowEmpty: true, allowLeadingDash: true });
      i = resolved.nextIndex;
      if (resolved.value.length > 1000) throw new Error("--note 不能超过 1000 个字符。");
      note = resolved.value; continue;
    }
    if (token.startsWith("-")) throw new Error(`review feedback 不支持参数：${token}`);
    positionals.push(token);
  }
  if (positionals.length !== 3) throw new Error("用法：ppilot review feedback <报告ID> <建议ID> <accepted|dismissed|existing|pending> [--note <备注>] [--json]");
  const [id, findingId, value] = positionals;
  if (!isUuid(id)) throw new Error("报告 ID 必须是有效的 UUID。");
  if (!FINDING_ID_RE.test(findingId)) throw new Error("建议 ID 必须是 24 位十六进制字符串。");
  if (!FEEDBACK_VALUES.has(value as ReviewFeedback)) throw new Error("反馈状态只支持 accepted、dismissed、existing 或 pending。");
  return { json, command: { action: "task.review.feedback", id, findingId, value: value as ReviewFeedback, ...(note !== undefined ? { note } : {}) } };
}

function parseReviewSaveTemplateArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  let dryRun = false;
  const positionals: string[] = [];
  for (const token of rest) {
    if (token === "--json") continue;
    if (token === "--dry-run") { dryRun = true; continue; }
    if (token.startsWith("-")) throw new Error(`review save-template 不支持参数：${token}`);
    positionals.push(token);
  }
  if (positionals.length !== 2 || !isUuid(positionals[0]) || !FINDING_ID_RE.test(positionals[1])) {
    throw new Error("用法：ppilot review save-template <报告UUID> <24位建议ID> [--dry-run] [--json]");
  }
  return { json, command: { action: "task.review.save_template", id: positionals[0], findingId: positionals[1], ...(dryRun ? { dryRun: true } : {}) } };
}

function parseReviewExportWorkflowArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let redacted = false;
  let dryRun = false;
  let outPath: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    if (token === "--redacted") { redacted = true; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--out") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--out 需要输出文件路径。" });
      i = resolved.nextIndex;
      outPath = resolved.value; continue;
    }
    if (token.startsWith("-")) throw new Error(`review export-workflow 不支持参数：${token}`);
    positionals.push(token);
  }
  if (positionals.length !== 2 || !isUuid(positionals[0]) || !FINDING_ID_RE.test(positionals[1])) {
    throw new Error("用法：ppilot review export-workflow <报告UUID> <24位建议ID> [--redacted] [--out <路径>] [--dry-run] [--json]");
  }
  return {
    json,
    ...(outPath ? { outPath } : {}),
    command: { action: "task.review.export_workflow", id: positionals[0], findingId: positionals[1], ...(redacted ? { redacted: true } : {}), ...(dryRun ? { dryRun: true } : {}) }
  };
}

function parseReviewExportArgs(rest: string[], json: boolean): ParsedReviewCliCommand {
  const fail = (message: string): never => { throw new Error(message); };
  let id: string | undefined;
  let latest = false;
  let snapshot = false;
  let format: "json" | "markdown" = "json";
  let includeEvidence = true;
  let dryRun = false;
  let outPath: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--json") continue;
    if (token === "--latest") { latest = true; continue; }
    if (token === "--snapshot") { snapshot = true; continue; }
    if (token === "--no-evidence") { includeEvidence = false; continue; }
    if (token === "--dry-run") { dryRun = true; continue; }
    const parsedFlag = splitLongFlag(token);
    if (parsedFlag?.flag === "--format") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--format 只支持 json 或 markdown。" });
      i = resolved.nextIndex;
      const val = resolved.value.trim().toLowerCase();
      if (val !== "json" && val !== "markdown" && val !== "md") throw new Error("--format 只支持 json 或 markdown。");
      format = val === "md" ? "markdown" : val; continue;
    }
    if (parsedFlag?.flag === "--out") {
      const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--out 需要输出文件路径。" });
      i = resolved.nextIndex;
      outPath = resolved.value; continue;
    }
    if (!token.startsWith("-") && !id) {
      if (!isUuid(token)) throw new Error(`报告 ID 必须是有效的 UUID：${token}`);
      id = token; continue;
    }
    throw new Error(`review export 不支持参数：${token}`);
  }
  if (snapshot && (id || latest)) throw new Error("--snapshot 不能与报告 ID 或 --latest 同时使用。");
  if (id && latest) throw new Error("报告 ID 与 --latest 不能同时使用。");
  return {
    json,
    ...(outPath ? { outPath } : {}),
    command: {
      action: "task.review.export",
      scope: snapshot ? "snapshot" : "report",
      format,
      ...(id ? { id } : {}),
      ...(latest ? { latest: true } : {}),
      ...(includeEvidence ? {} : { includeEvidence: false }),
      ...(dryRun ? { dryRun: true } : {})
    }
  };
}
