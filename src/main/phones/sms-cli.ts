import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import type { DefaultPhoneStatus } from "../../shared/default-targets";
import { phoneCommandHelp, phoneGroupFlags } from "./cli-contract";
import { phoneErrorResult, phoneExitCode, phoneFailure, phoneResponseError } from "./errors";
import { resolveLongFlagValue, splitLongFlag } from "../cli-flag-parser";

export const phoneSmsHelp = `ppilot phone sms list [--device <设备ID|mac-messages|default>] [--limit <1-100>] [--since <时间戳|ISO时间|相对时长>] [--sender <发件人>] [--query <关键词>] [--code-only] [--json]
ppilot phone sms wait [--device <设备ID|mac-messages|default>] [--timeout <毫秒|如30s/2m>] [--since <时间戳|ISO时间|相对时长>] [--sender <发件人>] [--query <关键词>] [--code-only] [--json]

读取或等待 Android 与 iPhone（Mac 信息转发）短信收件箱中的新短信。
- list 为只读查询，默认返回最新 20 条（最多 100 条），并提取常见短信验证码到 code 字段。
- wait 默认等待当前时刻之后的新短信（--since 默认为开始等待时刻）；默认超时 60000 毫秒（支持 100–300000 毫秒或 30s/2m）。
- --code-only 仅匹配包含验证码的短信；wait 超时未收到匹配短信时返回退出码 75（timedOut: true）。
- --device 支持 Android 设备 ID、iphone-* / mac-messages 或 default。
`;

const MAX_WAIT_TIMEOUT_MS = 300_000;
const MIN_WAIT_TIMEOUT_MS = 100;
const SERVER_WAIT_CHUNK_MS = 25_000;

export function parseSmsSince(raw: string, now = Date.now()): number {
  const value = raw.trim();
  if (!value) throw phoneFailure("PHONE_INVALID_REQUEST", "无效的 --since：不能为空。");
  if (/^\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw phoneFailure("PHONE_INVALID_REQUEST", "无效的 --since 时间戳。");
    return parsed;
  }
  const rel = value.match(/^(\d+)(ms|s|m|h|d)$/i);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const scale = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return Math.max(0, now - amount * scale);
  }
  const parsedDate = Date.parse(value);
  if (Number.isFinite(parsedDate) && parsedDate >= 0) return parsedDate;
  throw phoneFailure("PHONE_INVALID_REQUEST", "无效的 --since：请提供毫秒时间戳、ISO 时间或相对时长（如 60s、5m）。");
}

export function parseSmsTimeout(raw: string): number {
  const value = raw.trim();
  let ms: number;
  if (/^\d+$/.test(value)) {
    ms = Number(value);
  } else {
    const match = value.match(/^(\d+)(ms|s|m)$/i);
    if (!match) throw phoneFailure("PHONE_INVALID_REQUEST", "无效的 --timeout：请提供 100–300000 毫秒或如 30s、2m。");
    const unit = match[2].toLowerCase();
    ms = Number(match[1]) * (unit === "ms" ? 1 : unit === "s" ? 1000 : 60_000);
  }
  if (!Number.isSafeInteger(ms) || ms < MIN_WAIT_TIMEOUT_MS || ms > MAX_WAIT_TIMEOUT_MS) {
    throw phoneFailure("PHONE_INVALID_REQUEST", `无效的 --timeout：范围必须为 ${MIN_WAIT_TIMEOUT_MS}–${MAX_WAIT_TIMEOUT_MS} 毫秒。`);
  }
  return ms;
}

export interface RunPhoneSmsCliOptions {
  now?: () => number;
  chunkMs?: number;
}

export async function runPhoneSmsCli(
  args: string[],
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  options: RunPhoneSmsCliOptions = {}
): Promise<number> {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(phoneSmsHelp);
    return 0;
  }
  const method = args[0];
  if (args.includes("--help") || args.includes("-h")) {
    if (Object.hasOwn(phoneGroupFlags.sms, method)) {
      io.stdout.write(phoneCommandHelp(`sms ${method}`));
    } else {
      io.stdout.write(phoneSmsHelp);
    }
    return 0;
  }
  let dispatched = false;
  const now = options.now ?? Date.now;
  const maxChunkMs = options.chunkMs ?? SERVER_WAIT_CHUNK_MS;
  try {
    if (!Object.hasOwn(phoneGroupFlags.sms, method)) {
      throw phoneFailure("PHONE_INVALID_REQUEST", "未知短信命令。请使用 ppilot phone sms list 或 ppilot phone sms wait。");
    }
    const allowed = phoneGroupFlags.sms[method];
    const flags = new Map<string, string>();
    let compactJson = false;
    const fail = (message: string): never => { throw phoneFailure("PHONE_INVALID_REQUEST", message); };
    for (let i = 1; i < args.length; i++) {
      const token = args[i];
      const parsed = splitLongFlag(token);
      if (!parsed) throw phoneFailure("PHONE_INVALID_REQUEST", `参数无效或重复：${token}`);
      const key = parsed.flag;
      if (key === "--json") {
        if (parsed.hasInlineValue) throw phoneFailure("PHONE_INVALID_REQUEST", "--json 不接受参数值。");
        compactJson = true;
        continue;
      }
      if (key === "--code-only") {
        if (parsed.hasInlineValue) throw phoneFailure("PHONE_INVALID_REQUEST", "--code-only 不接受参数值。");
        if (flags.has(key)) throw phoneFailure("PHONE_INVALID_REQUEST", `参数重复：${key}`);
        flags.set(key, "on");
        continue;
      }
      if (!allowed.includes(key) || flags.has(key)) {
        throw phoneFailure("PHONE_INVALID_REQUEST", `参数无效或重复：${key}`);
      }
      const resolved = resolveLongFlagValue(args, i, parsed, {
        allowEmpty: false,
        onError: fail,
        missingMessage: `参数缺少值：${key}`
      });
      flags.set(key, resolved.value);
      i = resolved.nextIndex;
    }

    let device = flags.get("--device");
    if (device === "default") {
      dispatched = true;
      const defResponse = await request({ action: "phone", method: "default" });
      if (!defResponse.ok) throw phoneResponseError(defResponse);
      const target = defResponse.data as DefaultPhoneStatus;
      if (!target?.saved) throw phoneFailure("PHONE_DEVICE_NOT_FOUND", "尚未设置默认设备，请在手机页面设置或明确指定 --device。");
      if (!target.available || !target.deviceId) throw phoneFailure("PHONE_CONNECTION_REQUIRED", `默认设备“${target.saved.name}”未连接，请先连接该设备；不会自动选择其他手机。`);
      device = target.deviceId;
    }

    const baseParams: Record<string, unknown> = {};
    if (device) baseParams.device = device;
    if (flags.has("--sender")) {
      const sender = flags.get("--sender")!.trim();
      if (!sender) throw phoneFailure("PHONE_INVALID_REQUEST", "--sender 不能为空。");
      baseParams.sender = sender;
    }
    if (flags.has("--query")) {
      const query = flags.get("--query")!.trim();
      if (!query) throw phoneFailure("PHONE_INVALID_REQUEST", "--query 不能为空。");
      baseParams.query = query;
    }
    if (flags.has("--code-only")) baseParams.codeOnly = true;
    const currentNow = now();
    if (flags.has("--since")) baseParams.since = parseSmsSince(flags.get("--since")!, currentNow);

    const writeOutput = (payload: unknown) => {
      io.stdout.write((compactJson ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + "\n");
    };

    if (method === "list") {
      if (flags.has("--limit")) {
        const rawLimit = flags.get("--limit")!;
        const limit = Number(rawLimit);
        if (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
          throw phoneFailure("PHONE_INVALID_REQUEST", "--limit 必须为 1–100 的整数。");
        }
        baseParams.limit = limit;
      }
      dispatched = true;
      const response = await request({ action: "phone", method: "sms-list", params: baseParams });
      if (!response.ok) throw phoneResponseError(response);
      writeOutput(response);
      return 0;
    }

    // method === "wait"
    const totalTimeoutMs = flags.has("--timeout") ? parseSmsTimeout(flags.get("--timeout")!) : 60_000;
    const startedAt = currentNow;
    const since = typeof baseParams.since === "number" ? baseParams.since : startedAt;
    const deadline = startedAt + totalTimeoutMs;
    baseParams.since = since;

    let lastResponse: Extract<ProfilePilotManagementResponse, { ok: true }> | undefined;
    dispatched = true;
    while (true) {
      const remaining = Math.max(0, deadline - now());
      const chunkTimeoutMs = Math.min(maxChunkMs, Math.max(MIN_WAIT_TIMEOUT_MS, remaining));
      const response = await request({
        action: "phone",
        method: "sms-wait",
        params: { ...baseParams, timeoutMs: chunkTimeoutMs }
      });
      if (!response.ok) throw phoneResponseError(response);
      lastResponse = response;
      const data = response.data as { matched?: boolean; timedOut?: boolean; waitedMs?: number } | undefined;
      if (data?.matched) {
        writeOutput(response);
        return 0;
      }
      if (now() >= deadline) {
        const finalData = data && typeof data === "object"
          ? { ...data, timedOut: true, waitedMs: Math.max(data.waitedMs ?? 0, now() - startedAt) }
          : { matched: false, timedOut: true, message: null, code: null, since, waitedMs: now() - startedAt };
        writeOutput({ ...lastResponse, data: finalData });
        return 75;
      }
    }
  } catch (error) {
    const failure = phoneErrorResult(error, dispatched);
    io.stderr.write(JSON.stringify(failure) + "\n");
    return phoneExitCode(failure.recovery);
  }
}
