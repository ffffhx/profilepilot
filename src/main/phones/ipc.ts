import { safeStorage, Notification, BrowserWindow, dialog, ipcMain, net, session, shell } from "electron";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { isWorkspaceShell } from "../workspace-shell";
import { PHONE_CHANNEL, PHONE_CHANGED } from "../../shared/phones";
import { SmsInbox } from "./sms-inbox";
import { MacMessagesSync } from "./mac-messages";
import { secureStorageAvailable } from "./secrets";
import { readCompanion } from "./companion";
import { PhonesService } from "./service";
import { executePhoneCommand } from "./management";
import { AndroidSetup } from "./android-setup";
import { desktopCameraCapture } from "./screen-camera-capture";
import { cameraStartSchema } from "./screen-camera";
import { z } from "zod";
import type { PhoneVideoStream } from "./screen-video";

export function registerPhones(root: string, apkPath: string, poll = true): PhonesService {
  const smsRoot = readCompanion(apkPath).variant === "debug" ? path.join(root, "development") : root;
  const inbox = new SmsInbox(smsRoot, {
    encrypt(value) {
      if (!secureStorageAvailable()) throw new Error("系统安全存储暂不可用");
      return safeStorage.encryptString(value);
    },
    decrypt: value => safeStorage.decryptString(value)
  }, name => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && trusted(window.webContents.getURL(), true)) window.webContents.send("phone-sms-received");
    }
    if (poll && Notification.isSupported()) new Notification({ title: "收到新短信", body: name + " · 在手机控制台的短信收件箱查看" }).show();
  });
  const receive = inbox.receive.bind(inbox);
  const macSms = process.platform === "darwin"
    ? new MacMessagesSync(smsRoot, path.join(os.homedir(), "Library", "Messages", "chat.db"), inbox)
    : undefined;
  const smsInbox = {
    receive,
    list: () => inbox.list(),
    listWithSource: () => inbox.listWithSource(),
    subscribe: (listener: () => void) => inbox.subscribe(listener),
    sync: macSms ? () => macSms.pollAsync() : undefined,
    iphoneSmsStatus: macSms ? () => macSms.status() : undefined,
    configureIphoneSms: macSms ? (enabled: boolean) => macSms.configureAsync(enabled) : undefined,
    close() { macSms?.close(); inbox.close(); }
  };
  const service = new PhonesService({ root, apkPath, smsInbox, iphoneFetch: (input, init) => net.fetch(input instanceof URL ? input.href : input, init), cameraCapture: desktopCameraCapture(), androidSetup: new AndroidSetup({
    fetch: (input, init) => net.fetch(input instanceof URL ? input.href : input, init),
    proxy: async () => {
      const route = (await session.defaultSession.resolveProxy("https://dl.google.com/android/repository/repository2-3.xml")).split(";")[0].trim();
      const match = route.match(/^(PROXY|SOCKS5?)\s+([^\s:]+):(\d+)$/);
      return match ? [`--proxy=${match[1] === "PROXY" ? "http" : "socks"}`, `--proxy_host=${match[2]}`, `--proxy_port=${match[3]}`] : [];
    }
  }), onChanged: snapshot => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed() && trusted(window.webContents.getURL())) window.webContents.send(PHONE_CHANGED, snapshot);
  } });
  let followOwner: { contents: Electron.WebContents; stop: () => void } | undefined;
  const videos = new Map<number, { controller: AbortController; stream?: PhoneVideoStream; stop(): void }>();
  ipcMain.handle(PHONE_CHANNEL, async (event, method: string, params: unknown) => {
    const url = event.senderFrame?.url || "";
    if (event.senderFrame !== event.sender.mainFrame || !trusted(url)) throw new Error("手机接口仅供 ProfilePilot 工作区使用。");
    if (method === "snapshot") return service.snapshot();
    if (!trusted(url, true)) throw new Error("请在手机工作区操作设备。");
    if (method === "sms-inbox") return inbox.list();
    if (method === "iphone-sms-status" || method === "iphone-sms-sync" || method === "iphone-sms-permissions") {
      if (!macSms) throw new Error("iPhone 短信转发仅适用于 Mac。");
      if (method === "iphone-sms-status") return macSms.status();
      if (method === "iphone-sms-sync") {
        const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(params);
        return macSms.configureAsync(enabled);
      }
      return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    }
    if (method === "iphone-select-file") {
      z.object({ kind: z.literal("ipa") }).strict().parse(params);
      const result = await dialog.showOpenDialog({ title: "选择已签名的 iPhone 控制组件", properties: ["openFile"], filters: [{ name: "iPhone IPA", extensions: ["ipa"] }] });
      return result.canceled ? null : result.filePaths[0];
    }
    if (method === "iphone-open-guide") {
      const { kind } = z.object({ kind: z.enum(["driver", "signer"]) }).strict().parse(params);
      return shell.openExternal(kind === "driver" ? "https://apps.microsoft.com/detail/9np83lwlpz9k" : "https://sideloadly.io/");
    }
    if (method === "iphone-show-artifact") {
      z.object({}).strict().parse(params); shell.showItemInFolder((await service.iphones.tools.prepareWda()).ipa); return;
    }
    if (method === "video-start") {
      const { id, basic } = z.object({ id: z.string().min(1).max(200), basic: z.object({ sessionId: z.string().min(1).max(100), generation: z.number().int().nonnegative() }).strict().optional() }).strict().parse(params);
      const owner = event.sender, window = BrowserWindow.fromWebContents(owner);
      if (!window?.isVisible() || window.isMinimized()) throw new Error("预览窗口不可见。");
      videos.get(owner.id)?.stop();
      const item = { controller: new AbortController(), stream: undefined as PhoneVideoStream | undefined, stop: () => {
        item.controller.abort(); item.stream?.stop();
        owner.removeListener("destroyed", item.stop); owner.removeListener("render-process-gone", item.stop);
        window.removeListener("hide", item.stop); window.removeListener("minimize", item.stop);
        if (videos.get(owner.id) === item) videos.delete(owner.id);
      } };
      videos.set(owner.id, item);
      owner.once("destroyed", item.stop); owner.once("render-process-gone", item.stop);
      window.once("hide", item.stop); window.once("minimize", item.stop);
      try {
        item.stream = await service.startScreenVideo(id, item.controller.signal, basic);
        item.controller.signal.throwIfAborted();
        return { streamId: item.stream.id };
      } catch (error) { item.stop(); throw error; }
    }
    if (method === "video-read" || method === "video-stop") {
      const { streamId } = z.object({ streamId: z.string().uuid() }).strict().parse(params);
      const item = videos.get(event.sender.id);
      if (!item?.stream || item.stream.id !== streamId) {
        if (method === "video-stop") return;
        throw new Error("视频预览已停止。");
      }
      if (method === "video-stop") { item.stop(); return; }
      try {
        const result = await item.stream.read();
        if (result.error) item.stop();
        return result;
      } catch (error) { item.stop(); throw error; }
    }
    if (method === "follow-command" && (params as { op?: string })?.op === "start") {
      const owner = event.sender;
      const result = await executePhoneCommand({ action: "phone", method, params }, service, "desktop") as { runId: string };
      if (followOwner && !followOwner.contents.isDestroyed()) followOwner.contents.removeListener("destroyed", followOwner.stop);
      const stop = () => { void service.gameFollower.command({ op: "stop", runId: result.runId }).catch(() => {}); };
      if (owner.isDestroyed()) stop();
      else { owner.once("destroyed", stop); followOwner = { contents: owner, stop }; }
      return result;
    }
    if (method === "camera-start") {
      const input = cameraStartSchema.parse(params);
      const owner = event.sender;
      const controller = new AbortController();
      const stop = () => controller.abort();
      const detached = () => owner.removeListener("destroyed", stop);
      owner.once("destroyed", stop);
      try {
        const result = await service.screenCamera.start(input, { signal: controller.signal, detached });
        if (owner.isDestroyed()) { stop(); throw new Error("扫码窗口已关闭"); }
        return result;
      } catch (error) { detached(); throw error; }
    }
    return executePhoneCommand({ action: "phone", method, params }, service, "desktop");
  });
  if (poll) {
    service.startPolling();
    macSms?.start({ background: true });
  }
  return service;
}
function trusted(url: string, phonesOnly = false): boolean {
  if (isWorkspaceShell(url, path.resolve(__dirname, "../../../public"))) return true;
  try {
    const file = fileURLToPath(new URL(url));
    const allowed = phonesOnly ? ["phones.html"] : ["phones.html", "index.html", "tasks.html", "local-apps.html", "tools.html"];
    return allowed.some(name => path.resolve(file) === path.resolve(__dirname, "../../../public", name));
  } catch { return false; }
}
