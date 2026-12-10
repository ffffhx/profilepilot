import processOutput from "../../shared/process-output.json";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { performance } from "node:perf_hooks";
import type { PhoneDevice } from "../../shared/phones";
import type { PhoneRequestTiming } from "../../shared/game-follow";
import { isPhoneRead } from "./actions";
import { phoneFailure } from "./errors";
import { androidSdkRoots } from "./android-paths";
import { spawnAdb, type AdbProcess, type AdbProcessOptions } from "./adb-process";
import { sanitizeWirelessOutput, type WirelessEvidence } from "./wireless-diagnostics";
import { WirelessServerLog } from "./wireless-server-log";

export interface AdbRunner {
  run(args: string[], timeout?: number, input?: string, signal?: AbortSignal): Promise<string>;
  runBinary?(args: string[], timeout?: number, signal?: AbortSignal): Promise<Buffer>;
  spawn?(args: string[], options: AdbProcessOptions): AdbProcess;
}
type AdbLaunchDelay = { at: number; operation: string; resolveMs: number; spawnMs: number };
const slowLaunches: AdbLaunchDelay[] = [];
/** Bounded timing evidence only; never retain argv, device IDs or credentials. */
export function adbLaunchDelays(since: number): AdbLaunchDelay[] {
  return slowLaunches.filter(value => value.at >= since).map(value => ({ ...value }));
}
function recordLaunch(args: string[], began: number, resolved: number): void {
  const finished = performance.now();
  if (finished - began < 100) return;
  const command = args[0] === "-s" ? args[2] : args[0];
  const operation = command === "shell" ? (args[3]?.startsWith("'settings' 'get' 'global'") ? "settings" : "shell")
    : ["devices", "forward", "connect", "disconnect", "mdns", "version"].includes(command) ? command : "other";
  slowLaunches.push({ at: Date.now(), operation, resolveMs: Math.round(resolved - began), spawnMs: Math.round(finished - resolved) });
  if (slowLaunches.length > 8) slowLaunches.shift();
}
export function findAdb(env = process.env, platform = process.platform): string {
  if (env.PROFILEPILOT_ADB_PATH) return env.PROFILEPILOT_ADB_PATH;
  const executable = platform === "win32" ? "adb.exe" : "adb";
  const sdkRoots = androidSdkRoots(env, platform);
  for (const root of sdkRoots) if (root && fs.existsSync(path.join(root, "platform-tools", executable))) return path.join(root, "platform-tools", executable);
  return executable;
}
export class Adb implements AdbRunner {
  private serverLog?: WirelessServerLog;
  constructor(private overrideExecutable?: string, private launch: typeof execFile = execFile, serverLog?: WirelessServerLog) {
    this.serverLog = serverLog || (launch === execFile ? new WirelessServerLog(() => this.runProcess(["server-status"], 1500)) : undefined);
  }
  get executable(): string { return this.overrideExecutable || findAdb(); }
  spawn(args: string[], options: AdbProcessOptions): AdbProcess {
    const began = performance.now(), executable = this.executable, resolved = performance.now();
    try { return spawnAdb(executable, args, options); }
    finally { recordLaunch(args, began, resolved); }
  }
  runBinary(args: string[], timeout = 12000, signal?: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const began = performance.now(), executable = this.executable, resolved = performance.now();
      try { this.launch(executable, args, { windowsHide: true, timeout, signal, encoding: "buffer", maxBuffer: processOutput.maxBuffer }, (error, stdout, stderr) => {
        if (error) reject(new Error(`手机画面获取失败：${error.code === "ENOENT" ? "未找到 Android Platform Tools" : stderr.toString("utf8").trim().slice(0, 300) || "连接中断或超时"}`));
        else resolve(stdout);
      }); } finally { recordLaunch(args, began, resolved); }
    });
  }
  run(args: string[], timeout = 8000, input?: string, signal?: AbortSignal): Promise<string> {
    if (this.serverLog && ["pair", "connect"].includes(args[0]) && /^\d+(?:\.\d+){3}:\d+$/.test(args[1] || ""))
      return this.runWireless(args, timeout, input, signal);
    return this.runProcess(args, timeout, input, signal);
  }
  private async runWireless(args: string[], timeout: number, input?: string, signal?: AbortSignal): Promise<string> {
    const cursor = await this.serverLog!.capture();
    let output: string;
    try {
      output = await this.runProcess(args, timeout, input, signal);
    } catch (error) {
      const server = await this.serverLog!.finish(cursor, args[0], args[1], !signal?.aborted);
      if (server && error instanceof Error) {
        const failure = error as Error & { wirelessEvidence?: WirelessEvidence };
        failure.wirelessEvidence = { ...failure.wirelessEvidence, server };
      }
      throw error;
    }
    const success = args[0] === "pair" ? output.includes(`Successfully paired to ${args[1]}`)
      : output.split(/\r?\n/).some(line => ["connected to ", "already connected to "].some(prefix => line.trim() === prefix + args[1]));
    const server = await this.serverLog!.finish(cursor, args[0], args[1], !success && !signal?.aborted);
    if (!success && server) throw Object.assign(new Error("无线调试连接失败。"), {
      wirelessEvidence: { exitCode: 0, stdout: sanitizeWirelessOutput(output), server } satisfies WirelessEvidence
    });
    return output;
  }
  private runProcess(args: string[], timeout = 8000, input?: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      const began = performance.now(), executable = this.executable, resolved = performance.now();
      let child;
      try { child = this.launch(executable, args, { windowsHide: true, timeout, signal, encoding: "utf8", maxBuffer: processOutput.maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        const wirelessEvidence: WirelessEvidence | undefined = ["pair", "connect", "mdns"].includes(args[0]) ? {
          exitCode: error.code ?? undefined,
          signal: error.signal || undefined,
          timedOut: !!error.killed && !signal?.aborted && performance.now() - began >= timeout,
          stdout: sanitizeWirelessOutput(String(stdout || "")),
          stderr: sanitizeWirelessOutput(String(stderr || ""))
        } : undefined;
        // Never echo argv: pairing arguments contain the device credential.
        const detail = input !== undefined ? "配对未完成，请核对地址和最新配对码。" : String([stderr, stdout].filter(Boolean).join("\n") || error.code || "连接超时").replace(/[a-f0-9]{64}/g, "[credential]").trim().slice(0, 800);
        reject(Object.assign(new Error(error.code === "ENOENT" ? "未找到 ADB，请安装 Android Platform Tools，或设置 PROFILEPILOT_ADB_PATH。" : `ADB 操作失败：${detail}`), { code: error.code, ...(wirelessEvidence ? { wirelessEvidence } : {}) }));
      } else resolve(stdout.trim());
      }); } finally { recordLaunch(args, began, resolved); }
      child.stdin?.on("error", () => { /* execFile completion reports a failed process. */ });
      child.stdin?.end(input);
    });
  }
}
export function validateDeviceId(id: string): string {
  if (!/^[a-zA-Z0-9_.:[\]-]{1,200}$/.test(id)) throw new Error("手机设备标识无效。");
  return id;
}
export function deviceShell(args: string[]): string { return args.map(arg => `'${arg.replaceAll("'", "'\\''")}'`).join(" "); }
export function parseAdbDevices(output: string): PhoneDevice[] {
  return output.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^(\S+)\s+(device|offline|unauthorized)(?:\s+(.*))?$/);
    if (!match) return [];
    try { validateDeviceId(match[1]); } catch { return []; }
    const model = match[3]?.match(/(?:^|\s)model:(\S+)/)?.[1]?.replaceAll("_", " ") || "Android 手机";
    return [{ id: match[1], transportId: match[3]?.match(/(?:^|\s)transport_id:(\d+)/)?.[1], name: model, model, transport: match[1].startsWith("emulator-") ? "emulator" : /:|_adb-tls/.test(match[1]) ? "wifi" : "usb", connection: match[2] as PhoneDevice["connection"], companion: "unknown", state: null, confirmedAt: null, pending: null, error: "" }];
  });
}
const requestTimings: PhoneRequestTiming[] = [];
/** Last twelve completed requests only. Never retains routes, credentials, bodies or error text. */
export function phoneRequestTimings(since: number): PhoneRequestTiming[] {
  return requestTimings.filter(value => value.at >= since).map(value => ({ ...value }));
}
function timingOperation(method: string, body: unknown): PhoneRequestTiming["operation"] {
  if (method === "sync") return "sync";
  if (method === "screenshot-chunk") return "screenshot-chunk";
  const op = body && typeof body === "object" ? (body as { op?: unknown }).op : undefined;
  if (method === "follow") {
    if (op === "frame") return "follow-frame";
    if (op === "touch") return "follow-touch";
    if (op === "probe") return "follow-probe";
  }
  return "other";
}
export function phoneRequest(port: number, token: string, method: string, body: unknown = {}, signal?: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const began = performance.now();
    const timing: PhoneRequestTiming = { at: Date.now(), operation: timingOperation(method, body), totalMs: 0, responseBytes: 0, outcome: "error" };
    const elapsed = () => Math.round(performance.now() - began);
    let recorded = false;
    const finish = (outcome: PhoneRequestTiming["outcome"]) => {
      if (recorded) return;
      recorded = true; timing.totalMs = elapsed(); timing.outcome = outcome;
      requestTimings.push({ ...timing });
      if (requestTimings.length > 12) requestTimings.shift();
    };
    const fail = (error: Error) => {
      finish("error");
      const sent = timing.connectedMs !== undefined && timing.sentMs !== undefined;
      reject(phoneFailure(sent ? "PHONE_EXECUTION_UNCERTAIN" : "PHONE_CONNECT_FAILED", error.message,
        sent && method !== "sync" ? "unknown" : "not-executed"));
    };
    const payload = JSON.stringify(body);
    const request = http.request({ hostname: "127.0.0.1", port, method: "POST", path: `/${method}`, agent: false, signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, response => {
      timing.headersMs = elapsed();
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", chunk => {
        timing.firstDataMs ??= elapsed(); size += chunk.length; timing.responseBytes = size;
        if (size > 8 * 1024 * 1024) request.destroy(new Error("手机响应超过大小限制。")); else chunks.push(chunk);
      });
      response.on("error", fail);
      response.on("end", () => {
        timing.endMs = elapsed();
        try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); finish("complete"); resolve(value); }
        catch { fail(new Error("手机返回了无效响应。")); }
      });
    });
    request.once("socket", socket => {
      timing.socketMs = elapsed();
      if (socket.connecting) socket.once("connect", () => { timing.connectedMs = elapsed(); });
      else timing.connectedMs = elapsed();
    });
    request.once("finish", () => { timing.sentMs = elapsed(); });
    const action = (body as { action?: { kind?: string } } | null)?.action;
    const timeoutMessage = method === "action" && !isPhoneRead(action?.kind || "")
      ? "手机没有返回这次操作的结果。请先查看手机，确认点击或输入是否已生效，再决定是否重试。"
      : "手机 App 超过 7 秒没有回复。请解锁手机并打开 ProfilePilot，再检查连接是否恢复。";
    request.setTimeout(7000, () => request.destroy(new Error(timeoutMessage)));
    request.on("error", fail); request.end(payload);
  });
}
