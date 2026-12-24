import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { z } from "zod";
import type { DefaultPhoneStatus } from "../../shared/default-targets";
import type { PhoneDevice, PhonesSnapshot } from "../../shared/phones";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { resolveLongFlagValue, splitLongFlag } from "../cli-flag-parser";
import { phoneCommandHelp, phoneDeviceAddCodeParamsSchema, phoneGroupFlags } from "./cli-contract";
import { readPhoneParams } from "./cli-input";
import { phoneErrorResult, phoneExitCode, phoneFailure, phoneResponseError } from "./errors";
import { statusUrl } from "./cloud";

const uuidSchema = z.string().uuid();
const registeredIdSchema = z.string().regex(/^registered-[a-f0-9-]{36}$/);
const cloudIdSchema = z.string().regex(/^cloud-[a-f0-9-]{36}$/);

export const phoneDeviceHelp = `ppilot phone device discover [--json]
ppilot phone device add-nearby --id <扫描结果UUID> [--json]
ppilot phone device add-code (--params-file <JSON文件> | --params-stdin) [--json]
ppilot phone device forget --device <registered-UUID> (--yes | --dry-run) [--json]
ppilot phone device recheck --device <设备ID|default> [--json]

管理 Android 真实设备登记与配套 App 重新检测（对应手机工作区「添加真实设备」与「重新检测」）：
- discover 扫描同一局域网内开启「允许局域网发现」的 ProfilePilot 手机 App（结果缓存 30 秒）。
- add-nearby 根据 discover 返回的临时 UUID 将该设备登记到设备列表，不建立 ADB/控制会话。
- add-code 通过 12 位一次性设备码跨网络添加设备；参数 JSON 为 {"code":"XXXX-XXXX-XXXX","url":"可选HTTPS服务器"}，设备码只通过文件或 stdin 传入，不进命令行。
- forget 移除已登记的 registered-* 设备；破坏性操作，必须显式传入 --yes 确认，或使用 --dry-run 预检。
- recheck 清除配套 App 安装检测缓存并重新刷新设备状态。
`;

export const phoneCloudHelp = `ppilot phone cloud pair --output <新文件路径> [--url <HTTPS状态服务器地址>] [--json]
ppilot phone cloud forget --device <cloud-UUID> (--yes | --dry-run) [--json]

管理跨网络状态同步通道（对应手机工作区「通过服务器同步状态」）：
- pair 创建状态同步配对通道，将包含敏感配对链接与二维码的 JSON 写入 --output 指定的新文件（0600 权限），不输出配对令牌到终端。
- forget 撤销并移除指定的 cloud-* 状态同步通道；破坏性操作，必须显式传入 --yes 确认，或使用 --dry-run 预检。
`;

function writeJson(io: Pick<NodeJS.Process, "stdout">, value: unknown, compact: boolean): void {
  io.stdout.write((compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + "\n");
}

function parseGroupFlags(
  args: string[],
  allowed: string[],
  booleanSet: Set<string>,
  groupLabel: string
): { flags: Map<string, string>; compactJson: boolean } {
  const flags = new Map<string, string>();
  let compactJson = false;
  const fail = (message: string): never => { throw phoneFailure("PHONE_INVALID_REQUEST", message); };
  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    const parsed = splitLongFlag(token);
    if (!parsed) throw phoneFailure("PHONE_INVALID_REQUEST", `无效的 ${groupLabel} 参数：${token}`);
    const key = parsed.flag;
    if (key === "--json") {
      if (parsed.hasInlineValue) throw phoneFailure("PHONE_INVALID_REQUEST", "--json 不接受参数值。");
      compactJson = true;
      continue;
    }
    if (!allowed.includes(key) || flags.has(key)) {
      throw phoneFailure("PHONE_INVALID_REQUEST", `无效或重复的 ${groupLabel} 参数：${key}`);
    }
    if (booleanSet.has(key)) {
      if (parsed.hasInlineValue) throw phoneFailure("PHONE_INVALID_REQUEST", `${key} 不接受参数值。`);
      flags.set(key, "on");
      continue;
    }
    const resolved = resolveLongFlagValue(args, i, parsed, {
      allowEmpty: false,
      onError: fail,
      missingMessage: `缺少参数值：${key}`
    });
    flags.set(key, resolved.value);
    i = resolved.nextIndex;
  }
  return { flags, compactJson };
}

async function resolveDefaultDevice(
  deviceId: string,
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>
): Promise<string> {
  if (deviceId !== "default") return deviceId;
  const response = await request({ action: "phone", method: "default" });
  if (!response.ok) throw phoneResponseError(response);
  const target = response.data as DefaultPhoneStatus;
  if (!target?.saved) throw phoneFailure("PHONE_DEVICE_NOT_FOUND", "尚未设置默认设备，请在手机页面设置或明确指定 --device。");
  if (!target.available || !target.deviceId) throw phoneFailure("PHONE_CONNECTION_REQUIRED", `默认设备“${target.saved.name}”未连接，请先连接该设备；不会自动选择其他手机。`);
  return target.deviceId;
}

async function dryRunForget(
  action: "device-forget" | "cloud-forget",
  id: string,
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>
) {
  const listed = await request({ action: "phone", method: "list", params: {} });
  if (!listed.ok) throw phoneResponseError(listed);
  const snapshot = listed.data as PhonesSnapshot | undefined;
  const matched: PhoneDevice | null = snapshot?.devices?.find(device => device.id === id) ?? null;
  return {
    ok: true as const,
    data: {
      dryRun: true,
      action,
      id,
      exists: Boolean(matched),
      device: matched ? { id: matched.id, name: matched.name, transport: matched.transport, connection: matched.connection } : null
    }
  };
}

export async function runPhoneDeviceCli(
  args: string[],
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  input: Readable
): Promise<number> {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(phoneDeviceHelp);
    return 0;
  }
  const op = args[0];
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(Object.hasOwn(phoneGroupFlags.device, op) ? phoneCommandHelp(`device ${op}`) : phoneDeviceHelp);
    return 0;
  }
  let dispatched = false;
  try {
    const allowed = phoneGroupFlags.device[op];
    if (!allowed) throw phoneFailure("PHONE_INVALID_REQUEST", "未知设备管理命令。请使用 ppilot phone device discover|add-nearby|add-code|forget|recheck。");
    const { flags, compactJson } = parseGroupFlags(args, allowed, new Set(["--params-stdin", "--yes", "--dry-run"]), "device");

    if (op === "discover") {
      dispatched = true;
      const reply = await request({ action: "phone", method: "device-discover", params: {} });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "add-nearby") {
      const id = flags.get("--id");
      if (!id || !uuidSchema.safeParse(id).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "add-nearby 需要有效的 --id（来自 phone device discover 返回的 UUID）。");
      }
      dispatched = true;
      const reply = await request({ action: "phone", method: "device-add-nearby", params: { id } });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "add-code") {
      const raw = await readPhoneParams(flags, 8192, input);
      let parsed: z.infer<typeof phoneDeviceAddCodeParamsSchema>;
      try {
        parsed = phoneDeviceAddCodeParamsSchema.parse(raw);
      } catch {
        throw phoneFailure("PHONE_INVALID_REQUEST", "设备码参数无效：请提供包含 12 位 code 与可选 HTTPS url 的 JSON。");
      }
      dispatched = true;
      const reply = await request({
        action: "phone",
        method: "device-add-code",
        params: parsed.url ? { code: parsed.code, url: parsed.url } : { code: parsed.code }
      });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "forget") {
      const id = flags.get("--device");
      if (!id || !registeredIdSchema.safeParse(id).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "forget 需要明确指定已登记的 --device（格式 registered-<UUID>）。");
      }
      const yes = flags.has("--yes");
      const dryRun = flags.has("--dry-run");
      if (yes && dryRun) throw phoneFailure("PHONE_INVALID_REQUEST", "--yes 和 --dry-run 不能同时使用。");
      if (!yes && !dryRun) throw phoneFailure("PHONE_INVALID_REQUEST", "移除已登记设备需要显式传入 --yes，或使用 --dry-run 预检。");
      dispatched = true;
      if (dryRun) {
        writeJson(io, await dryRunForget("device-forget", id, request), compactJson);
        return 0;
      }
      const reply = await request({ action: "phone", method: "device-forget", params: { id } });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, { ...reply, data: reply.data ?? { removed: true, id } }, compactJson);
      return 0;
    }

    // op === "recheck"
    const rawDevice = flags.get("--device");
    if (!rawDevice) throw phoneFailure("PHONE_INVALID_REQUEST", "recheck 需要 --device。");
    dispatched = true;
    const id = await resolveDefaultDevice(rawDevice, request);
    const reply = await request({ action: "phone", method: "inspect", params: { id } });
    if (!reply.ok) throw phoneResponseError(reply);
    writeJson(io, reply, compactJson);
    return 0;
  } catch (error) {
    const failure = phoneErrorResult(error, dispatched);
    io.stderr.write(JSON.stringify(failure) + "\n");
    return phoneExitCode(failure.recovery);
  }
}

export async function runPhoneCloudCli(
  args: string[],
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  io: Pick<NodeJS.Process, "stdout" | "stderr">
): Promise<number> {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(phoneCloudHelp);
    return 0;
  }
  const op = args[0];
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(Object.hasOwn(phoneGroupFlags.cloud, op) ? phoneCommandHelp(`cloud ${op}`) : phoneCloudHelp);
    return 0;
  }
  let dispatched = false;
  try {
    const allowed = phoneGroupFlags.cloud[op];
    if (!allowed) throw phoneFailure("PHONE_INVALID_REQUEST", "未知云状态同步命令。请使用 ppilot phone cloud pair 或 ppilot phone cloud forget。");
    const { flags, compactJson } = parseGroupFlags(args, allowed, new Set(["--yes", "--dry-run"]), "cloud");

    if (op === "pair") {
      const output = flags.get("--output");
      if (!output) throw phoneFailure("PHONE_INVALID_REQUEST", "cloud pair 需要 --output 新文件路径；配对链接与令牌不会打印到终端。");
      const rawUrl = flags.get("--url");
      let validatedUrl: string | undefined;
      if (rawUrl !== undefined) {
        if (rawUrl.length > 2000) throw phoneFailure("PHONE_INVALID_REQUEST", "--url 长度不能超过 2000 个字符。");
        try {
          validatedUrl = statusUrl(rawUrl);
        } catch (error) {
          throw phoneFailure("PHONE_INVALID_REQUEST", error instanceof Error ? error.message : "状态服务器地址无效。");
        }
      }
      const file = path.resolve(output);
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(file, "wx", 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        throw phoneFailure("PHONE_INVALID_REQUEST", code === "EEXIST" ? `输出文件已存在，不会覆盖：${file}` : `无法创建配对输出文件：${file}`);
      }
      let written = false;
      try {
        dispatched = true;
        const reply = await request({ action: "phone", method: "cloud-pair", params: validatedUrl ? { url: validatedUrl } : {} });
        if (!reply.ok) throw phoneResponseError(reply);
        const pair = reply.data as { id: string; uri: string; qrCode: string; expiresAt: number };
        await handle.writeFile(JSON.stringify(pair), "utf8");
        written = true;
        writeJson(io, {
          ok: true,
          data: {
            id: `cloud-${pair.id}`,
            channelId: pair.id,
            file,
            expiresAt: pair.expiresAt
          }
        }, compactJson);
        return 0;
      } finally {
        await handle.close();
        if (!written) await fs.rm(file, { force: true }).catch(() => {});
      }
    }

    // op === "forget"
    const id = flags.get("--device");
    if (!id || !cloudIdSchema.safeParse(id).success) {
      throw phoneFailure("PHONE_INVALID_REQUEST", "cloud forget 需要明确指定 --device（格式 cloud-<UUID>）。");
    }
    const yes = flags.has("--yes");
    const dryRun = flags.has("--dry-run");
    if (yes && dryRun) throw phoneFailure("PHONE_INVALID_REQUEST", "--yes 和 --dry-run 不能同时使用。");
    if (!yes && !dryRun) throw phoneFailure("PHONE_INVALID_REQUEST", "移除状态同步通道需要显式传入 --yes，或使用 --dry-run 预检。");
    dispatched = true;
    if (dryRun) {
      writeJson(io, await dryRunForget("cloud-forget", id, request), compactJson);
      return 0;
    }
    const reply = await request({ action: "phone", method: "cloud-forget", params: { id } });
    if (!reply.ok) throw phoneResponseError(reply);
    writeJson(io, { ...reply, data: reply.data ?? { removed: true, id } }, compactJson);
    return 0;
  } catch (error) {
    const failure = phoneErrorResult(error, dispatched);
    io.stderr.write(JSON.stringify(failure) + "\n");
    return phoneExitCode(failure.recovery);
  }
}
