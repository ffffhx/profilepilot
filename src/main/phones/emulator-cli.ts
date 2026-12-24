import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { AndroidSetupSnapshot } from "../../shared/android-setup";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { resolveLongFlagValue, splitLongFlag } from "../cli-flag-parser";
import { phoneCommandHelp, phoneGroupFlags } from "./cli-contract";
import { phoneErrorResult, phoneExitCode, phoneFailure, phoneResponseError } from "./errors";

const emulatorNameSchema = z.string().regex(/^[\w.-]{1,200}$/);
const avdCreateNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,49}$/);
const systemImageSchema = z.string().regex(/^system-images;android-\d+;google_apis;(x86_64|arm64-v8a)$/);
const licenseTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
const jobIdSchema = z.string().uuid();

const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_SETUP_TIMEOUT_MS = 1_800_000;
const DEFAULT_CREATE_TIMEOUT_MS = 300_000;

export const phoneEmulatorHelp = `ppilot phone emulator list [--json]
ppilot phone emulator connect --name <模拟器名称> [--json]
ppilot phone emulator status [--json]
ppilot phone emulator catalog [--json]
ppilot phone emulator setup-env --license-token <64位SHA256> [--wait] [--timeout <毫秒|如30m>] [--dry-run] [--json]
ppilot phone emulator download-image --image <系统镜像ID> --license-token <64位SHA256> [--wait] [--timeout <毫秒|如30m>] [--dry-run] [--json]
ppilot phone emulator create --name <AVD名称> --image <系统镜像ID> [--memory-mb <1024-16384>] [--storage-gb <2-64>] [--wait] [--timeout <毫秒|如5m>] [--dry-run] [--json]
ppilot phone emulator cancel --job <任务UUID> [--json]

管理本机 Android 模拟器（含 Windows 腾讯手游助手检测与连接）以及免 Android Studio 环境准备：
- list / connect 与既有 ppilot phone emulator-list / emulator-connect 完全等价，启动或复用指定模拟器并在 Windows 校核窗口位置。
- status 只读检测本机平台支持、SDK 路径、Java/cmdline-tools/ADB/emulator 就绪态及当前安装任务。
- catalog 拉取官方 Android SDK 组件与系统镜像目录、许可文本及当前 licenseToken。
- setup-env 自动补齐 cmdline-tools、Temurin Java 21、platform-tools 与 emulator；需要用户阅读许可后传入 catalog 返回的 --license-token。
- download-image 下载并安装指定系统镜像（需先完成环境就绪并同意当前 --license-token）。
- create 基于已安装镜像创建 Pixel 6 规格 AVD（默认内存 2048 MB、存储 8 GB；不覆盖同名设备）。
- setup-env / download-image / create 支持 --dry-run 预检与 --wait [--timeout] 阻塞等待任务结束；cancel 可取消运行中的任务。
`;

export function parseEmulatorTimeout(raw: string): number {
  const value = raw.trim();
  let ms: number;
  if (/^\d+$/.test(value)) {
    ms = Number(value);
  } else {
    const match = value.match(/^(\d+)(ms|s|m|h)$/i);
    if (!match) throw phoneFailure("PHONE_INVALID_REQUEST", "无效的 --timeout：请提供 100–3600000 毫秒或如 30s、15m、1h。");
    const unit = match[2].toLowerCase();
    ms = Number(match[1]) * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000);
  }
  if (!Number.isSafeInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
    throw phoneFailure("PHONE_INVALID_REQUEST", `无效的 --timeout：范围必须为 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 毫秒。`);
  }
  return ms;
}

function parseIntInRange(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw.trim())) throw phoneFailure("PHONE_INVALID_REQUEST", `${flag} 必须为 ${min}–${max} 的整数。`);
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw phoneFailure("PHONE_INVALID_REQUEST", `${flag} 必须为 ${min}–${max} 的整数。`);
  }
  return parsed;
}

export interface RunPhoneEmulatorCliOptions {
  pollIntervalMs?: number;
  now?: () => number;
}

function writeJson(io: Pick<NodeJS.Process, "stdout">, value: unknown, compact: boolean): void {
  io.stdout.write((compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + "\n");
}

function missingEnvComponents(snapshot: AndroidSetupSnapshot): string[] {
  const missing: string[] = [];
  if (!snapshot.javaReady) missing.push("java");
  if (!snapshot.toolsReady) missing.push("cmdline-tools");
  if (!snapshot.adbReady) missing.push("platform-tools");
  if (!snapshot.emulatorReady) missing.push("emulator");
  return missing;
}

async function waitForSetupJob(
  initial: AndroidSetupSnapshot,
  timeoutMs: number,
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  options: RunPhoneEmulatorCliOptions
): Promise<AndroidSetupSnapshot> {
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const deadline = now() + timeoutMs;
  const expectedJobId = initial.job?.id;
  let current = initial;
  while (true) {
    const job = current.job;
    if (!job || (expectedJobId && job.id !== expectedJobId)) {
      throw phoneFailure("PHONE_EXECUTION_UNCERTAIN", "安装任务状态已变化，请运行 ppilot phone emulator status 核对结果。", "unknown");
    }
    if (job.status === "succeeded") return current;
    if (job.status === "failed" || job.status === "cancelled") {
      throw phoneFailure(
        "PHONE_INSTALL_FAILED",
        job.error || job.message || (job.status === "cancelled" ? "Android 模拟器准备任务已取消。" : "Android 模拟器准备任务失败。"),
        "not-executed",
        { job }
      );
    }
    if (now() >= deadline) {
      throw phoneFailure(
        "PHONE_EMULATOR_SETUP_TIMEOUT",
        `等待模拟器准备任务超时（当前状态：${job.status}，${job.message}），请运行 ppilot phone emulator status 查看进度。`,
        "unknown",
        { job }
      );
    }
    await delay(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
    const statusReply = await request({ action: "phone", method: "android-setup-snapshot", params: {} });
    if (!statusReply.ok) throw phoneResponseError(statusReply);
    current = statusReply.data as AndroidSetupSnapshot;
  }
}

export async function runPhoneEmulatorCli(
  args: string[],
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  options: RunPhoneEmulatorCliOptions = {}
): Promise<number> {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(phoneEmulatorHelp);
    return 0;
  }
  const op = args[0];
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(Object.hasOwn(phoneGroupFlags.emulator, op) ? phoneCommandHelp(`emulator ${op}`) : phoneEmulatorHelp);
    return 0;
  }
  let dispatched = false;
  try {
    const allowed = phoneGroupFlags.emulator[op];
    if (!allowed) {
      throw phoneFailure("PHONE_INVALID_REQUEST", "未知模拟器命令。请使用 ppilot phone emulator list|connect|status|catalog|setup-env|download-image|create|cancel。");
    }
    const booleans = new Set(["--wait", "--dry-run"]);
    const flags = new Map<string, string>();
    let compactJson = false;
    const fail = (message: string): never => { throw phoneFailure("PHONE_INVALID_REQUEST", message); };
    for (let i = 1; i < args.length; i++) {
      const token = args[i];
      const parsed = splitLongFlag(token);
      if (!parsed) throw phoneFailure("PHONE_INVALID_REQUEST", `无效的模拟器参数：${token}`);
      const key = parsed.flag;
      if (key === "--json") {
        if (parsed.hasInlineValue) throw phoneFailure("PHONE_INVALID_REQUEST", "--json 不接受参数值。");
        compactJson = true;
        continue;
      }
      if (!allowed.includes(key) || flags.has(key)) {
        throw phoneFailure("PHONE_INVALID_REQUEST", `无效或重复的模拟器参数：${key}`);
      }
      if (booleans.has(key)) {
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

    if (op === "list") {
      dispatched = true;
      const reply = await request({ action: "phone", method: "emulator-list", params: {} });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "connect") {
      const name = flags.get("--name");
      if (!name || !emulatorNameSchema.safeParse(name).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "请指定有效的 --name（来自 emulator list 返回的模拟器名称）。");
      }
      dispatched = true;
      const reply = await request({ action: "phone", method: "emulator-connect", params: { name } });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "status" || op === "catalog") {
      dispatched = true;
      const reply = await request({
        action: "phone",
        method: op === "status" ? "android-setup-snapshot" : "android-setup-catalog",
        params: {}
      });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    if (op === "cancel") {
      const id = flags.get("--job");
      if (!id || !jobIdSchema.safeParse(id).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "cancel 需要有效的 --job（来自 emulator status 返回的任务 UUID）。");
      }
      dispatched = true;
      const reply = await request({ action: "phone", method: "android-setup-cancel", params: { id } });
      if (!reply.ok) throw phoneResponseError(reply);
      writeJson(io, reply, compactJson);
      return 0;
    }

    // setup-env | download-image | create
    const wait = flags.has("--wait");
    const dryRun = flags.has("--dry-run");
    if (dryRun && wait) throw phoneFailure("PHONE_INVALID_REQUEST", "--dry-run 不能和 --wait 一起使用。");
    if (flags.has("--timeout") && !wait) throw phoneFailure("PHONE_INVALID_REQUEST", "--timeout 需要和 --wait 一起使用。");
    const timeoutMs = flags.has("--timeout")
      ? parseEmulatorTimeout(flags.get("--timeout")!)
      : (op === "create" ? DEFAULT_CREATE_TIMEOUT_MS : DEFAULT_SETUP_TIMEOUT_MS);

    let startParams:
      | { kind: "environment"; licenseToken: string }
      | { kind: "image"; imageId: string; licenseToken: string }
      | { kind: "create"; imageId: string; name: string; memoryMb: number; storageGb: number };

    if (op === "setup-env") {
      const licenseToken = flags.get("--license-token");
      if (!licenseToken || !licenseTokenSchema.safeParse(licenseToken).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "setup-env 需要有效的 --license-token（来自 emulator catalog 返回的 64 位许可令牌）。");
      }
      startParams = { kind: "environment", licenseToken };
    } else if (op === "download-image") {
      const imageId = flags.get("--image");
      const licenseToken = flags.get("--license-token");
      if (!imageId || !systemImageSchema.safeParse(imageId).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "download-image 需要有效的 --image（例如 system-images;android-35;google_apis;arm64-v8a）。");
      }
      if (!licenseToken || !licenseTokenSchema.safeParse(licenseToken).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "download-image 需要有效的 --license-token（来自 emulator catalog 返回的 64 位许可令牌）。");
      }
      startParams = { kind: "image", imageId, licenseToken };
    } else {
      const name = flags.get("--name");
      const imageId = flags.get("--image");
      if (!name || !avdCreateNameSchema.safeParse(name).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "create 需要有效的 --name（英文字母开头，支持字母、数字、下划线或短横线，最多 50 字符）。");
      }
      if (!imageId || !systemImageSchema.safeParse(imageId).success) {
        throw phoneFailure("PHONE_INVALID_REQUEST", "create 需要有效的 --image（来自 emulator catalog 返回的系统镜像 ID）。");
      }
      const memoryMb = flags.has("--memory-mb") ? parseIntInRange(flags.get("--memory-mb")!, "--memory-mb", 1024, 16384) : 2048;
      const storageGb = flags.has("--storage-gb") ? parseIntInRange(flags.get("--storage-gb")!, "--storage-gb", 2, 64) : 8;
      startParams = { kind: "create", imageId, name, memoryMb, storageGb };
    }

    if (dryRun) {
      dispatched = true;
      const snapReply = await request({ action: "phone", method: "android-setup-snapshot", params: {} });
      if (!snapReply.ok) throw phoneResponseError(snapReply);
      const snapshot = snapReply.data as AndroidSetupSnapshot;
      const jobRunning = snapshot.job?.status === "running";
      if (startParams.kind === "environment") {
        const missing = missingEnvComponents(snapshot);
        const licenseMatched = Boolean(snapshot.catalogLoaded && snapshot.licenseToken === startParams.licenseToken);
        writeJson(io, {
          ok: true,
          data: {
            dryRun: true,
            action: "android-setup-environment",
            supported: snapshot.supported,
            sdkRoot: snapshot.sdkRoot,
            ready: snapshot.ready,
            catalogLoaded: snapshot.catalogLoaded,
            licenseMatched,
            missingComponents: missing,
            jobRunning,
            canStart: snapshot.supported && !jobRunning && snapshot.catalogLoaded && licenseMatched
          }
        }, compactJson);
        return 0;
      }
      const matchedImage = snapshot.images.find(item => item.id === startParams.imageId);
      if (startParams.kind === "image") {
        const licenseMatched = Boolean(snapshot.catalogLoaded && snapshot.licenseToken === startParams.licenseToken);
        writeJson(io, {
          ok: true,
          data: {
            dryRun: true,
            action: "android-setup-image",
            imageId: startParams.imageId,
            ready: snapshot.ready,
            catalogLoaded: snapshot.catalogLoaded,
            licenseMatched,
            imageAvailable: Boolean(matchedImage),
            imageInstalled: Boolean(matchedImage?.installed),
            bytes: matchedImage?.bytes ?? null,
            jobRunning,
            canStart: snapshot.supported && snapshot.ready && !jobRunning && snapshot.catalogLoaded && licenseMatched && Boolean(matchedImage)
          }
        }, compactJson);
        return 0;
      }
      let existingAvds: string[] = [];
      const listReply = await request({ action: "phone", method: "emulator-list", params: {} }).catch(() => null);
      if (listReply?.ok && Array.isArray(listReply.data)) existingAvds = listReply.data as string[];
      const alreadyExists = existingAvds.includes(startParams.name);
      writeJson(io, {
        ok: true,
        data: {
          dryRun: true,
          action: "android-setup-create",
          name: startParams.name,
          imageId: startParams.imageId,
          memoryMb: startParams.memoryMb,
          storageGb: startParams.storageGb,
          deviceProfile: "pixel_6",
          ready: snapshot.ready,
          catalogLoaded: snapshot.catalogLoaded,
          imageInstalled: Boolean(matchedImage?.installed),
          alreadyExists,
          jobRunning,
          canStart: snapshot.supported && snapshot.ready && !jobRunning && Boolean(matchedImage?.installed) && !alreadyExists
        }
      }, compactJson);
      return 0;
    }

    dispatched = true;
    const reply = await request({ action: "phone", method: "android-setup-start", params: startParams });
    if (!reply.ok) throw phoneResponseError(reply);
    if (wait) {
      const finished = await waitForSetupJob(reply.data as AndroidSetupSnapshot, timeoutMs, request, options);
      writeJson(io, { ...reply, data: finished }, compactJson);
      return 0;
    }
    writeJson(io, reply, compactJson);
    return 0;
  } catch (error) {
    const failure = phoneErrorResult(error, dispatched);
    io.stderr.write(JSON.stringify(failure) + "\n");
    return phoneExitCode(failure.recovery);
  }
}
