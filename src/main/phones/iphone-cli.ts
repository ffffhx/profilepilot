import { setTimeout as delay } from "node:timers/promises";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import type { IphoneUsbStatus } from "../../shared/iphones";
import { phoneCommandHelp, phoneGroupFlags } from "./cli-contract";
import { phoneErrorResult, phoneExitCode, phoneFailure, phoneResponseError } from "./errors";
import { parseSmsTimeout } from "./sms-cli";
import { resolveLongFlagValue, splitLongFlag } from "../cli-flag-parser";

export const iphoneHelp = `ppilot phone iphone setup [--json]
ppilot phone iphone doctor [--json]
ppilot phone iphone devices [--json]
ppilot phone iphone prepare-wda [--json]
ppilot phone iphone signing-setup [--json]
ppilot phone iphone renew-wda --udid <UDID> [--bundle-id <bundleID>] [--json]  (macOS / Xcode)
ppilot phone iphone sign-sideloadly --udid <UDID> [--bundle-id <bundleID>] [--json]
ppilot phone iphone install-signed --udid <UDID> --ipa <已签名IPA路径> [--json]
ppilot phone iphone usb-start --udid <UDID> [--bundle-id <bundleID>] [--name iPhone] [--launcher auto|xcode|go-ios] [--wait] [--timeout <毫秒|如120s>] [--json]
ppilot phone iphone usb-status [--json]
ppilot phone iphone usb-stop --udid <UDID> [--json]
ppilot phone iphone devmode-reveal --udid <USB列表返回的UDID> [--json]
ppilot phone iphone add --endpoint http://127.0.0.1:8100 [--name iPhone] [--json]
ppilot phone iphone remove --device <iphone-ID> [--json]

Windows/macOS 的 iOS 18+ 真机可使用 USB 启动，也可连接已启动的 WebDriverAgent 本机/局域网地址。
usb-start 默认在后台准备连接，用 usb-status 查询阶段和设备ID；加 --wait 可阻塞等待直至就绪或失败；拔线/失败后不会自动恢复控制。
没有 Mac：prepare-wda 获取安装包，在 Sideloadly 中由本人登录 Apple ID 并签名安装一次。
随后 signing-setup、sign-sideloadly 使用本地开发证书和手机上的有效描述文件为内部测试包补签并安装。
Windows 签名工具需 Python 3.11+，macOS 使用本机 codesign，不读取 Apple 登录会话；临时签名材料用完删除。免费签名过期后需重新签名。
首次使用需安装签名后的 WebDriverAgent、开启开发者模式、启用 UI 自动化并信任电脑。
添加只验证连接；用 phone start --device <ID> --mode view|control 显式开始会话。
操作沿用 phone action/pause/resume/stop。iPhone 不使用 --backend basic，也不支持 Android ADB/APK 命令。
坐标以最近 screenshot 返回的像素为准；内部自动换算 iPhone 的逻辑点，输入后须重新截图。
`;

export interface RunIphoneCliOptions {
  pollIntervalMs?: number;
  defaultWaitTimeoutMs?: number;
  now?: () => number;
}

export async function runIphoneCli(
  args: string[],
  request: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  cliOptions: RunIphoneCliOptions = {}
): Promise<number> {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    io.stdout.write(iphoneHelp);
    return 0;
  }
  const rawMethod = args[0];
  const method = rawMethod === "forget" ? "remove" : rawMethod;
  if (args.includes("--help") || args.includes("-h")) {
    if (Object.hasOwn(phoneGroupFlags.iphone, method)) {
      io.stdout.write(phoneCommandHelp(`iphone ${method}`));
    } else {
      io.stdout.write(iphoneHelp);
    }
    return 0;
  }
  let dispatched = false;
  try {
    const flags = new Map<string, string>();
    let compactJson = false;
    let waitForReady = false;
    const options = phoneGroupFlags.iphone;
    if (!Object.hasOwn(options, method)) throw new Error("未知 iPhone 命令。运行 ppilot phone iphone --help 查看用法。");
    const allowed = options[method];
    const fail = (message: string): never => { throw new Error(message); };
    for (let i = 1; i < args.length; i++) {
      const token = args[i];
      const parsed = splitLongFlag(token);
      if (!parsed) throw new Error(`参数无效：${token}`);
      const key = parsed.flag;
      if (key === "--json") {
        if (parsed.hasInlineValue) throw new Error("--json 是布尔开关，不接受值。");
        compactJson = true;
        continue;
      }
      if (key === "--wait") {
        if (!allowed.includes("--wait")) throw new Error(`参数无效：${key}`);
        if (parsed.hasInlineValue) throw new Error("--wait 不接受参数值。");
        if (waitForReady) throw new Error("参数重复：--wait");
        waitForReady = true;
        continue;
      }
      if (!allowed.includes(key) || flags.has(key)) throw new Error(`参数无效：${key}`);
      const resolved = resolveLongFlagValue(args, i, parsed, { onError: fail, missingMessage: `参数无效：${key}` });
      flags.set(key, resolved.value);
      i = resolved.nextIndex;
    }
    if (allowed.length && !flags.has(allowed[0])) throw new Error(`请提供 ${allowed[0]}。`);
    if (method === "install-signed" && !flags.has("--ipa")) throw new Error("请提供 --ipa。");
    if (flags.has("--launcher") && !["auto", "xcode", "go-ios"].includes(flags.get("--launcher")!)) throw new Error("无效的 --launcher。");
    if (flags.has("--timeout") && !waitForReady) throw new Error("--timeout 需要和 --wait 一起使用。");
    const waitTimeoutMs = flags.has("--timeout")
      ? parseSmsTimeout(flags.get("--timeout")!)
      : (cliOptions.defaultWaitTimeoutMs ?? 120_000);
    const params: Record<string, string> = {};
    for (const [flag, value] of flags) {
      if (flag === "--timeout") continue;
      params[flag === "--device" ? "id" : flag === "--bundle-id" ? "bundleId" : flag.slice(2)] = value;
    }
    const writeOutput = (payload: unknown) => {
      io.stdout.write((compactJson ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)) + "\n");
    };
    dispatched = true;
    const result = await request({
      action: "phone",
      method: method === "remove" ? "iphone-forget" : `iphone-${method}`,
      params: method === "add" ? { ...params, name: flags.get("--name") || "iPhone" } : params
    });
    if (!result.ok) throw phoneResponseError(result);
    if (method === "usb-start" && waitForReady) {
      const udid = params.udid;
      const now = cliOptions.now ?? Date.now;
      const pollIntervalMs = cliOptions.pollIntervalMs ?? 500;
      const deadline = now() + waitTimeoutMs;
      let current = result.data as IphoneUsbStatus | undefined;
      while (true) {
        if (current?.phase === "ready") {
          writeOutput({ ...result, data: current });
          return 0;
        }
        if (current?.phase === "error" || current?.phase === "stopped") {
          throw phoneFailure("PHONE_CONNECTION_REQUIRED", current.message || "iPhone USB 连接失败。", "not-executed");
        }
        if (now() >= deadline) {
          throw phoneFailure(
            "PHONE_USB_START_TIMEOUT",
            `等待 iPhone USB 连接就绪超时（当前阶段：${current?.phase || "unknown"}），请运行 ppilot phone iphone usb-status 查看状态。`,
            "unknown"
          );
        }
        await delay(Math.min(pollIntervalMs, Math.max(10, deadline - now())));
        const statusRes = await request({ action: "phone", method: "iphone-usb-status", params: {} });
        if (!statusRes.ok) throw phoneResponseError(statusRes);
        const list = Array.isArray(statusRes.data) ? statusRes.data as IphoneUsbStatus[] : [];
        current = list.find(item => item.udid === udid);
        if (!current) {
          throw phoneFailure("PHONE_CONNECTION_REQUIRED", "未找到该 iPhone 的 USB 连接任务，请重新运行 usb-start。", "not-executed");
        }
      }
    }
    writeOutput(result);
    return 0;
  } catch (error) {
    const result = phoneErrorResult(error, dispatched);
    io.stderr.write(JSON.stringify(result) + "\n");
    return phoneExitCode(result.recovery);
  }
}
