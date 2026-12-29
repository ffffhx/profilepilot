import processOutput from "../shared/process-output.json";
import http from "node:http";
import net from "node:net";
import { POSIX_LOCALE_ENV, execFileAsync, isRecord, sleep, stringValue } from "./fs-util";
import { CdpPendingRequest, CdpResponse, CdpTargetListEntry, CdpVersionInfo } from "./internal-types";
import { ProfileManagerError } from "./profile-manager-error";
import { gatewayHttpHeaders } from "./browser-gateway-client";
import { getWindowsSystemSnapshot } from "./windows-platform";

const SENSITIVE_CDP_ERROR_METHODS = new Set<string>([
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies"
]);

export class CdpBrowserClient {
  private nextId = 1;
  private readonly pending = new Map<number, CdpPendingRequest>();
  // CDP 事件订阅（长连接观察者用）：事件是浏览器主动推送的无 id 消息，默认丢弃；
  // 挂了 onEvent 才分发。onDisconnect 在连接关闭时通知持有方清理状态。
  onEvent: ((method: string, params: unknown, sessionId?: string) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  private constructor(private readonly socket: WebSocket) {
    this.socket.addEventListener("message", (event) => {
      this.handleMessage(event);
    });
    this.socket.addEventListener("close", () => {
      this.rejectPending(new Error("CDP 连接已关闭"));
      this.onDisconnect?.();
    });
  }

  static connect(url: string, timeoutMs: number, signal?: AbortSignal): Promise<CdpBrowserClient> {
    const WebSocketCtor = globalThis.WebSocket;
    if (typeof WebSocketCtor !== "function") {
      throw new ProfileManagerError("当前运行环境没有 WebSocket，无法连接 Chrome CDP。", "CDP_WEBSOCKET_UNAVAILABLE");
    }

    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const socket = new WebSocketCtor(url);
      const timer = setTimeout(() => {
        cleanup();
        socket.close();
        reject(new ProfileManagerError("连接 Chrome CDP 超时。", "CDP_CONNECT_TIMEOUT"));
      }, timeoutMs);

      const cleanup = (): void => {
        clearTimeout(timer);
        socket.removeEventListener("open", handleOpen);
        socket.removeEventListener("error", handleError);
        socket.removeEventListener("close", handleError);
        signal?.removeEventListener("abort", handleAbort);
      };
      const handleOpen = (): void => {
        cleanup();
        resolve(new CdpBrowserClient(socket));
      };
      const handleError = (): void => {
        cleanup();
        socket.close();
        reject(new ProfileManagerError("连接 Chrome CDP 失败。", "CDP_CONNECT_FAILED"));
      };
      const handleAbort = (): void => { cleanup(); socket.close(); reject(signal?.reason || new Error("连接已取消。")); };

      socket.addEventListener("open", handleOpen);
      socket.addEventListener("error", handleError);
      socket.addEventListener("close", handleError);
      signal?.addEventListener("abort", handleAbort, { once: true });
    });
  }

  send<T>(method: string, params?: Record<string, unknown>, timeoutMs = 15000, sessionId?: string): Promise<T> {
    if (this.socket.readyState !== 1) {
      return Promise.reject(new ProfileManagerError("Chrome CDP 连接未打开。", "CDP_NOT_CONNECTED"));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProfileManagerError(`Chrome CDP 调用 ${method} 超时。`, "CDP_COMMAND_TIMEOUT"));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer
      });

      try {
        const message: Record<string, unknown> = { id, method, params: params || {} };
        if (sessionId) {
          message.sessionId = sessionId;
        }
        this.socket.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    this.rejectPending(new Error("CDP 连接已关闭"));
    try {
      this.socket.close();
    } catch {
      // The browser may already be closed.
    }
  }

  private handleMessage(event: MessageEvent): void {
    const message = parseCdpMessage(event.data);
    if (!message) {
      return;
    }
    if (typeof message.id !== "number") {
      if (message.method && this.onEvent) {
        this.onEvent(message.method, message.params, stringValue((message as CdpResponse<unknown> & { sessionId?: unknown }).sessionId) || undefined);
      }
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(message.id);

    if (message.error) {
      if (pending.method && SENSITIVE_CDP_ERROR_METHODS.has(pending.method)) {
        const codePart = typeof message.error.code === "number" && Number.isFinite(message.error.code)
          ? `（code ${message.error.code}）`
          : "";
        pending.reject(
          new ProfileManagerError(
            `Chrome CDP 敏感存储调用 ${pending.method} 失败${codePart}，已省略原始协议错误详情。`,
            "CDP_COMMAND_FAILED"
          )
        );
        return;
      }
      const detail = message.error.message || `CDP error ${message.error.code ?? ""}`.trim();
      pending.reject(new ProfileManagerError(detail, "CDP_COMMAND_FAILED"));
      return;
    }

    pending.resolve(message.result);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export function parseCdpMessage(data: unknown): CdpResponse<unknown> | null {
  try {
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = Buffer.from(data).toString("utf8");
    } else if (ArrayBuffer.isView(data)) {
      text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    } else {
      text = String(data);
    }

    const parsed = JSON.parse(text);
    return isRecord(parsed) ? (parsed as CdpResponse<unknown>) : null;
  } catch {
    return null;
  }
}

export function parseRemoteDebuggingPort(command: string): number | null {
  const match = command.match(/--remote-debugging-port(?:=|\s+)(\d{1,5})(?:\s|$)/);
  if (!match) {
    return null;
  }

  const port = Number(match[1]);
  return isValidCdpPort(port) ? port : null;
}

export function makeCdpUrl(port: number | null): string | null {
  return port ? `http://127.0.0.1:${port}` : null;
}

export function normalizeCdpPortInput(portInput?: number | null): number | null {
  if (portInput === undefined || portInput === null) {
    return null;
  }

  const port = Number(portInput);
  if (!isValidCdpPort(port)) {
    throw new ProfileManagerError("CDP 端口必须是 1024-65535 之间的整数。", "INVALID_CDP_PORT");
  }

  return port;
}

export function isValidCdpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function isValidTcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export async function findAvailableCdpPort(startPort: number): Promise<number> {
  const firstPort = isValidCdpPort(startPort) ? startPort : 9222;
  for (let port = firstPort; port <= 65535; port += 1) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }

  throw new ProfileManagerError("没有找到可用的 CDP 端口。", "NO_CDP_PORT_AVAILABLE");
}

export function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once("error", () => {
      resolve(false);
    });
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen({ host: "127.0.0.1", port });
  });
}

export async function describePortOwner(port: number): Promise<string | null> {
  if (process.platform === "win32") {
    const snapshot = await getWindowsSystemSnapshot().catch(() => null);
    const connection = snapshot?.tcp.find((entry) => entry.localPort === port && entry.state.toLowerCase() === "listen");
    if (!connection) return null;
    const owner = snapshot?.processes.find((entry) => entry.pid === connection.pid);
    const label = driverLabelFromCommand(owner?.commandLine || "", owner?.name || "未知进程");
    return `${label} (PID ${connection.pid})`;
  }
  try {
    const { stdout } = await execFileAsync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      maxBuffer: processOutput.maxBuffer
    });
    const ownerLine = stdout
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("COMMAND"));
    const match = ownerLine?.match(/^(\S+)\s+(\d+)\s+/);
    if (!match) {
      return null;
    }

    const commandName = match[1];
    const pid = Number(match[2]);
    const label = await processLabelForPid(pid, commandName);
    return `${label} (PID ${pid})`;
  } catch {
    return null;
  }
}

// 把一整条命令行翻成“人话工具名”。很多 CDP 驱动工具是借通用运行时（node 等）启动的，
// 单看进程名只有 "node"，对用户没信息量——这里从命令行里认出它到底是谁。
// 认不出时退回 fallback（通常是 lsof 抓到的进程名），保证至少有个名字。
export function driverLabelFromCommand(command: string, fallback: string): string {
  if (command.includes("Google Chrome.app")) {
    return "Google Chrome";
  }
  // Codex 的浏览器驱动跑在自带的 cua_node 运行时里，进程名只是 node，靠 Codex.app / cua_node 认出来。
  if (command.includes("Codex.app") || command.includes("cua_node")) {
    return "Codex";
  }
  if (/[\\/ ]puppeteer/i.test(command)) {
    return "Puppeteer";
  }
  if (command.includes("agent-browser")) {
    return "agent-browser";
  }
  if (command.includes("Electron.app")) {
    return "Electron";
  }
  if (command.includes("node")) {
    return "node";
  }

  return fallback;
}

export async function processLabelForPid(pid: number, fallback: string): Promise<string> {
  if (process.platform === "win32") {
    const snapshot = await getWindowsSystemSnapshot().catch(() => null);
    const processInfo = snapshot?.processes.find((entry) => entry.pid === pid);
    return processInfo ? driverLabelFromCommand(processInfo.commandLine, processInfo.name || fallback) : fallback;
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "command="], {
      maxBuffer: 1024 * 1024,
      env: POSIX_LOCALE_ENV
    });
    return driverLabelFromCommand(stdout.trim(), fallback);
  } catch {
    // Fall through to lsof's command name.
    return fallback;
  }
}

export async function waitForCdp(port: number, timeoutMs: number, homeDir?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;

  while (Date.now() < deadline) {
    try {
      await requestCdpVersion(port, homeDir);
      return;
    } catch (error) {
      lastError = error;
      await sleep(200);
    }
  }

  const detail = lastError instanceof Error && lastError.message ? `最后一次错误：${lastError.message}` : "";
  throw new ProfileManagerError(
    `Chrome 已启动，但 CDP 没有在 127.0.0.1:${port} 响应。` +
      `如果这个 Profile 已有 Chrome 实例在运行（包括之前 CDP 启动后未关闭的窗口），` +
      `新进程会移交给旧实例导致新端口不生效，请先关闭该 Profile 再重试。${detail}`,
    "CDP_NOT_READY"
  );
}

export function requestCdpVersion(port: number, homeDir?: string): Promise<void> {
  return requestCdpVersionInfo(port, homeDir).then(() => undefined);
}

export function requestCdpVersionInfo(port: number, homeDir?: string): Promise<CdpVersionInfo> {
  return requestCdpJson<unknown>(port, "/json/version", homeDir).then((parsed) => ({
    webSocketDebuggerUrl: isRecord(parsed) ? stringValue(parsed.webSocketDebuggerUrl) || undefined : undefined
  }));
}

export function requestCdpTargets(port: number): Promise<CdpTargetListEntry[]> {
  return requestCdpJson<unknown>(port, "/json/list").then((parsed) => {
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed.filter(isRecord).map((target) => ({
      id: stringValue(target.id) || undefined,
      type: stringValue(target.type) || undefined,
      title: stringValue(target.title) || undefined,
      url: stringValue(target.url) || undefined,
      faviconUrl: stringValue(target.faviconUrl) || undefined,
      webSocketDebuggerUrl: stringValue(target.webSocketDebuggerUrl) || undefined
    }));
  });
}

// /json/close/<id> 返回纯文本（"Target is closing"），不能走 JSON 解析，只看状态码。
export function requestCdpCloseTarget(port: number, targetId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: `/json/close/${targetId}`,
        timeout: 700,
        agent: false,
        headers: { Connection: "close", ...gatewayHttpHeaders() }
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`HTTP ${response.statusCode || "unknown"}`));
            return;
          }
          resolve();
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("timeout"));
    });
    request.on("error", reject);
  });
}

export function requestCdpJson<T>(port: number, requestPath: string, homeDir?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        timeout: 700,
        agent: false,
        headers: { Connection: "close", ...gatewayHttpHeaders(homeDir) }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`HTTP ${response.statusCode || "unknown"}`));
            return;
          }

          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }
    );

    request.on("timeout", () => {
      request.destroy(new Error("timeout"));
    });
    request.on("error", reject);
  });
}
