import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { IphoneTools, iphoneUdid, parseGoIosJson } from "./iphone-tools";
import { forwardIphone, type IphoneForward } from "./iphone-usbmux";
import { requestWda, wdaSessionId, type WdaRequest } from "./iphone-wda";
import type { IphoneUsbStatus } from "../../shared/iphones";

import { findXcode, prepareXcodeRunner, xcodeLaunchIssue } from "./iphone-xcode";

export const iphoneBundleId = z.string().regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/).max(255);
export const iphoneUsbInput = z.object({ udid: iphoneUdid, launcher: z.enum(["auto", "xcode", "go-ios"]).optional(), bundleId: iphoneBundleId.optional(), name: z.string().trim().min(1).max(80).optional() }).strict();
type Input = z.infer<typeof iphoneUsbInput>;
type Job = { state: IphoneUsbStatus; abort: AbortController; children: Set<ChildProcess>; cleanups: Set<() => Promise<void>>; forward?: IphoneForward; work?: Promise<void>; stopping?: Promise<void> };
export interface IphoneUsbTimingOptions {
  disposeGraceMs?: number;
  disposeForceMs?: number;
  forceKillChild?: (child: ChildProcess, platform: string) => void | Promise<void>;
}
const execFileAsync = promisify(execFile);

async function defaultForceKillChild(child: ChildProcess, platform: string): Promise<void> {
  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    await execFileAsync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 3000, windowsHide: true }).catch(() => {});
  }
  try { child.kill("SIGKILL"); } catch { /* Process may have already exited. */ }
}
type Hooks = { ready(state: IphoneUsbStatus): Promise<string>; ended(state: IphoneUsbStatus): void; changed(): void };
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer(); server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const port = (server.address() as net.AddressInfo).port; server.close(() => resolve(port)); });
});

export function parseIosVersion(version?: string): { major: number; minor: number; tunnelMode: "userspace" | "kernel" | "none" } {
  const parts = String(version || "").trim().split(".").map(part => Number(part));
  const major = parts[0];
  const minor = Number.isInteger(parts[1]) ? parts[1] : 0;
  if (!version || !Number.isInteger(major) || major < 15) {
    throw new Error("自动 USB 连接需要 iOS 15 及以上版本；更早系统请在启动 WDA 后使用手动控制地址。");
  }
  const tunnelMode = major >= 18 || (major === 17 && minor >= 4) ? "userspace" : major === 17 ? "kernel" : "none";
  return { major, minor, tunnelMode };
}

/** Per-device, explicitly started USB jobs. Never use/stop the global go-ios agent. */
export class IphoneUsb {
  private jobs = new Map<string, Job>();
  private closed = false;
  constructor(private tools: IphoneTools, private hooks: Hooks, private forward = forwardIphone, private request: WdaRequest = requestWda,
    private locateXcode = findXcode, private prepareRunner = prepareXcodeRunner, private timing: IphoneUsbTimingOptions = {}) {}
  status(): IphoneUsbStatus[] { return [...this.jobs.values()].map(job => structuredClone(job.state)); }
  start(raw: unknown, profiles?: IphoneUsbStatus["profiles"]): IphoneUsbStatus {
    const input = iphoneUsbInput.parse(raw);
    if (this.closed) throw new Error("iPhone USB 服务已关闭。");
    const previous = this.jobs.get(input.udid);
    if (previous && !["error", "stopped"].includes(previous.state.phase)) throw new Error("该 iPhone 已在连接；请查看状态或先停止连接。");
    if (previous?.stopping) throw new Error("上次 USB 连接尚在清理，请稍后重试。");
    const job: Job = { state: { ...(profiles ? { profiles } : {}), udid: input.udid, name: input.name || "iPhone", bundleId: input.bundleId || "", phase: "checking", message: "检查 USB、信任状态与已安装的控制组件…" }, children: new Set(), cleanups: new Set(), abort: new AbortController() };
    this.jobs.set(input.udid, job); this.hooks.changed();
    job.work = this.run(job, input).catch(async error => {
      if (job.abort.signal.aborted) { await this.dispose(job); return; }
      job.state.phase = "error"; job.state.message = (error as Error).message;
      await this.dispose(job); this.hooks.ended(job.state); this.hooks.changed();
    });
    return structuredClone(job.state);
  }
  private check(job: Job): void { job.abort.signal.throwIfAborted(); }
  private phase(job: Job, phase: IphoneUsbStatus["phase"], message: string): void { this.check(job); job.state.phase = phase; job.state.message = message; this.hooks.changed(); }
  private child(job: Job, args: string[], longRunning = true): ChildProcess {
    this.check(job); return this.track(job, this.tools.spawn(args), longRunning);
  }
  private track(job: Job, child: ChildProcess, longRunning: boolean, diagnosis?: () => string | undefined): ChildProcess {
    job.children.add(child);
    const failed = () => {
      job.children.delete(child);
      if (longRunning && !job.abort.signal.aborted) {
        const phase = job.state.phase;
        job.state.phase = "error"; job.state.message = diagnosis?.() || (phase === "runner" || phase === "ready"
          ? "iPhone 控制组件已退出。请检查开发者模式、证书有效期和 .xctest 签名，再重新连接。"
          : "iPhone USB 隧道已退出。请解锁手机、检查信任状态并重新连接。");
        void this.dispose(job).then(() => { this.hooks.ended(job.state); this.hooks.changed(); });
      }
    };
    child.once("error", failed); child.once("exit", failed); return child;
  }
  private async operation(job: Job, args: string[], timeoutMs: number): Promise<void> {
    const child = this.child(job, args, false);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); job.abort.signal.removeEventListener("abort", abort); child.off("error", failed); child.off("exit", exited); error ? reject(error) : resolve(); };
      const abort = () => { child.kill(); finish(new Error("iPhone USB 连接已取消。")); };
      const failed = () => finish(new Error("无法启动 iPhone USB 工具。"));
      const exited = (code: number | null) => finish(code === 0 ? undefined : new Error("iPhone 开发者镜像准备失败。请检查网络和手机开发者模式，再重新连接。"));
      const timer = setTimeout(() => { child.kill(); finish(new Error("iPhone 开发者镜像准备超时，请检查网络后重试。")); }, timeoutMs);
      child.once("error", failed); child.once("exit", exited); job.abort.signal.addEventListener("abort", abort, { once: true });
    }); this.check(job);
  }
  private async run(job: Job, input: Input): Promise<void> {
    const device = (await this.tools.devices()).find(item => item.udid === input.udid); this.check(job);
    if (!device || device.error) throw new Error(device?.error || "没有找到所选 iPhone，请用数据线连接、解锁并信任电脑。");
    const { tunnelMode } = parseIosVersion(device.version);
    job.state.name = input.name || device.name.slice(0, 80);
    const forward = await this.forward(input.udid);
    if (job.abort.signal.aborted) {
      await forward.close().catch(() => {});
      this.check(job);
    }
    job.forward = forward;
    job.state.endpoint = forward.endpoint;
    const existing = await this.request(job.forward.endpoint, "/status", "GET", undefined, AbortSignal.any([job.abort.signal, AbortSignal.timeout(2000)])).catch(() => undefined); this.check(job);
    if (existing) {
      const runningBundle = existing.value?.build?.productBundleIdentifier;
      if (typeof runningBundle === "string" && iphoneBundleId.safeParse(runningBundle).success) {
        job.state.bundleId = runningBundle;
        job.state.profiles = job.state.profiles?.filter(p => p.bundleId === runningBundle);
      }
      job.state.launcher = "existing";
      if (existing.value?.ready !== true) throw new Error("iPhone 上的控制组件尚未就绪。");
      if (wdaSessionId(existing)) throw new Error("该 iPhone 的控制组件正被其他会话使用，请先在原控制器中结束。");
    } else {
      const apps = z.array(z.object({ CFBundleIdentifier: z.string(), CFBundleExecutable: z.string().optional(), CFBundleName: z.string().optional() }).passthrough()).max(5000).parse(parseGoIosJson(await this.tools.run(["apps", "--all", `--udid=${input.udid}`]))); this.check(job);
      const candidates = apps.filter(app => /WebDriverAgentRunner/i.test(`${app.CFBundleName} ${app.CFBundleExecutable} ${app.CFBundleIdentifier}`));
      const app = input.bundleId ? candidates.find(app => app.CFBundleIdentifier === input.bundleId) : candidates.length === 1 ? candidates[0] : undefined;
      if (!app) throw new Error(candidates.length > 1 ? "手机有多个 WebDriverAgent，请填写要使用的 bundle ID。" : "未找到签名后的 WebDriverAgent。请先在「准备控制组件」中准备、签名并安装，然后重试。");
      job.state.bundleId = iphoneBundleId.parse(app.CFBundleIdentifier);
      job.state.profiles = job.state.profiles?.filter(p => p.bundleId === job.state.bundleId);
      const developerDir = this.tools.platform === "darwin" && input.launcher !== "go-ios" ? await this.locateXcode() : undefined;
      this.check(job);
      if (developerDir) {
        job.state.launcher = "xcode";
        this.phase(job, "runner", "正在用 Xcode 启动已安装的 WebDriverAgent，请解锁手机并确认 UI 自动化授权…");
        const runner = await this.prepareRunner(input.udid, job.state.bundleId, developerDir);
        const runCleanup = async () => {
          job.cleanups.delete(runCleanup);
          await runner.cleanup().catch(() => {});
        };
        job.cleanups.add(runCleanup);
        try {
          this.check(job);
          let issue: string | undefined;
          const child = this.track(job, runner.start(), true, () => issue);
          for (const stream of [child.stdout, child.stderr]) {
            let tail = "";
            stream?.on("data", (chunk: Buffer) => {
              const output = tail + chunk.toString();
              issue ??= xcodeLaunchIssue(output);
              tail = output.slice(-256);
            });
          }
          child.once("close", () => { void runCleanup(); });
          child.once("exit", () => { void runCleanup(); });
        } catch (error) { await runCleanup(); throw error; }
      } else {
        if (input.launcher === "xcode") throw new Error("找不到完整的 Xcode；请在 macOS 选择已安装的 Xcode 或设置 DEVELOPER_DIR。");
        job.state.launcher = "go-ios";
        await this.startGoIos(job, tunnelMode);
      }
      let running = false; const runnerDeadline = Date.now() + (job.state.launcher === "xcode" ? 120000 : 60000);
      while (!running && Date.now() < runnerDeadline) {
        this.check(job);
        const status = await this.request(job.forward.endpoint, "/status", "GET", undefined, AbortSignal.any([job.abort.signal, AbortSignal.timeout(2000)])).catch(() => undefined);
        running = status?.value?.ready === true;
        if (status && running && wdaSessionId(status)) throw new Error("WDA 已有其他控制会话，请在原控制器中结束后重试。");
        if (!running) await delay(750, undefined, { signal: job.abort.signal });
      }
      if (!running) throw new Error("WebDriverAgent 未启动。请确认开发者模式、证书有效期，以及控制组件内部 .xctest 已签名。");
    }
    this.check(job); job.state.deviceId = await this.hooks.ready(structuredClone(job.state)); this.check(job);
    this.phase(job, "ready", "USB 连接已就绪；请单独开始查看或控制会话。");
  }
  private async startGoIos(job: Job, tunnelMode: ReturnType<typeof parseIosVersion>["tunnelMode"]): Promise<void> {
    let common = [`--udid=${job.state.udid}`];
    if (tunnelMode !== "none") {
      const tunnelPort = await freePort(); this.check(job);
      common = [`--udid=${job.state.udid}`, `--tunnel-info-host=127.0.0.1`, `--tunnel-info-port=${tunnelPort}`];
      const pairing = path.join(this.tools.directory, "pairing", job.state.udid); await fs.mkdir(pairing, { recursive: true });
      this.phase(job, "tunnel", "正在建立 iPhone 开发者隧道，请留意手机上的信任提示…");
      const tunnelArgs = tunnelMode === "userspace"
        ? ["tunnel", "start", "--userspace", `--pair-record-path=${pairing}`, ...common]
        : ["tunnel", "start", `--pair-record-path=${pairing}`, ...common];
      this.child(job, tunnelArgs);
      const deadline = Date.now() + 45000; let ready = false;
      while (!ready && Date.now() < deadline) {
        this.check(job);
        try { const tunnels = parseGoIosJson(await this.tools.run(["tunnel", "ls", ...common], 3000)); ready = Array.isArray(tunnels) && tunnels.some(item => (item.udid || item.Udid) === job.state.udid); } catch { /* Agent may still be pairing. */ }
        if (!ready) await delay(750, undefined, { signal: job.abort.signal });
      }
      if (!ready) throw new Error("iPhone 隧道未就绪，请解锁手机、确认信任并开启开发者模式。");
    }
    this.phase(job, "image", "正在准备 iOS 开发者镜像，首次连接需要下载…");
    await this.operation(job, ["image", "auto", `--basedir=${path.join(this.tools.directory, "images")}`, ...common], 180000);
    this.phase(job, "runner", "正在启动 WebDriverAgent，请保持手机解锁…");
    this.child(job, ["runwda", `--bundleid=${job.state.bundleId}`, `--testrunnerbundleid=${job.state.bundleId}`, "--xctestconfig=WebDriverAgentRunner.xctest", ...common]);
  }
  private terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode) return Promise.resolve();
    const graceMs = this.timing.disposeGraceMs ?? 3000;
    const forceMs = this.timing.disposeForceMs ?? 1500;
    const forceKill = this.timing.forceKillChild ?? defaultForceKillChild;
    return new Promise<void>(resolve => {
      let settled = false;
      let forceTimer: NodeJS.Timeout | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer);
        if (forceTimer) clearTimeout(forceTimer);
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      const graceTimer = setTimeout(() => {
        if (settled || child.exitCode !== null || child.signalCode) { done(); return; }
        void Promise.resolve(forceKill(child, this.tools.platform)).catch(() => {});
        forceTimer = setTimeout(done, forceMs);
      }, graceMs);
      child.once("exit", done);
      child.once("close", done);
      try { child.kill("SIGTERM"); } catch { done(); }
    });
  }
  private async dispose(job: Job): Promise<void> {
    if (job.stopping) return job.stopping;
    job.abort.abort();
    const closeForward = async () => {
      const current = job.forward;
      job.forward = undefined;
      if (current) await current.close();
    };
    job.stopping = (async () => {
      const waits = [...job.children].map(child => this.terminateChild(child));
      await closeForward();
      await Promise.all(waits);
      job.children.clear();
      await Promise.allSettled([...job.cleanups].map(cleanup => cleanup()));
      job.cleanups.clear();
      await closeForward();
      job.state.endpoint = undefined;
    })();
    await job.stopping; job.stopping = undefined;
  }
  async stop(udid: string): Promise<void> {
    iphoneUdid.parse(udid); const job = this.jobs.get(udid); if (!job) return;
    job.state.phase = "stopped"; job.state.message = "USB 连接已停止。";
    await this.dispose(job); await job.work; this.hooks.ended(job.state); this.hooks.changed();
  }
  async close(): Promise<void> { this.closed = true; await Promise.all([...this.jobs.keys()].map(udid => this.stop(udid))); }
}
