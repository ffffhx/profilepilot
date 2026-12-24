import http from "node:http";
import type { Socket } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, renameSync } from "node:fs";
import path from "node:path";
import { GatewayWebSocketPeer } from "../browser-gateway-websocket";
import type { NativeBrowserState } from "../../shared/tasks";
import { NativeOnboarding } from "./native-onboarding";
import type { NativeInstallDriver } from "./native-installer";
import { NativeControlService } from "../native-control/service";
import { NativeControlError, nativeFailurePayload } from "../native-control/errors";
import { nativeExtensionReady, NATIVE_EXTENSION_UPDATE_MESSAGE } from "./native-compatibility";
import { parseDebuggerDiagnostic } from "../../shared/debugger-diagnostic";
import { writeControlTrace } from "../control-trace";
import { BROWSER_SERVICE_VERSION } from "../browser-service/connection";
import { ExtensionConnectionJournal } from '../extension-connection-diagnostics';

interface Pairing { token: string; expiresAt: number; }
interface Connection {
  peer: GatewayWebSocketPeer; state: NativeBrowserState; generation: number; lastSeen: number;
  pending: Map<number, { resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout }>;
}
interface SecretStore { read(): Record<string, string>; write(value: Record<string, string>): void; }
export interface NativeBrowserTransport {
  states(): NativeConnectionState[];
  onEvent(listener: (event: NativeEvent) => void): () => void;
  request(profileId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
}
export interface NativeDialogPending {
  type: string;
  message: string;
  defaultPrompt?: string;
  url?: string;
  hasBrowserHandler?: boolean;
  openedAt?: number;
}
export interface NativeSessionConnectionState {
  sessionId: string;
  tabId?: number;
  tabs?: number[];
  ownership: "agent" | "user";
  pausedByBrowser?: boolean;
  tabClosedByUser?: boolean;
  debuggerState?: "detached" | "attaching" | "attached" | "stuck" | "releasing";
  controlGeneration?: string;
  controlIssue?: { code: string; message: string };
  dialogPending?: NativeDialogPending;
  tabTitle?: string;
  url?: string;
}
export type NativeEvent = { profileId: string; sessionId?: string; cdpSessionId?: string; tabId?: number; type: "state" | "cdp" | "disconnected"; method?: string; params?: any; state?: NativeConnectionState };
export type NativeConnectionState = NativeBrowserState & {
  extensionVersion?: string;
  installationType?: string;
  installationMode?: string;
  capabilities?: string[];
  dialogPending?: NativeDialogPending;
  tabClosedByUser?: boolean;
  debuggerState?: "detached" | "attaching" | "attached" | "stuck" | "releasing";
  sessions?: NativeSessionConnectionState[];
};
/** The pairing token was valid but could not be persisted (e.g. macOS Keychain or
 * Windows DPAPI unavailable to the service process). Never reported as a bad token. */
export class PairingStorageError extends Error {
  constructor(readonly cause: unknown) { super("系统安全存储不可用，无法保存扩展配对。"); this.name = "PairingStorageError"; }
}
const equalSecret = (a: string, b: string): boolean => { const left = Buffer.from(a), right = Buffer.from(b); return left.length === right.length && timingSafeEqual(left, right); };
export const NATIVE_EXTENSION_ID = "gmdaabnoocjlpimglalnbegfdaklfnaj";

// A local authenticated gateway for the extension transport. Pairing is initiated
// by the desktop and confirmed in the actual browser Profile, never inferred from
// cookies or the name of whichever Chrome window happens to be active.
export class NativeBrowserBridge {
  private readonly onboarding = new NativeOnboarding(NATIVE_EXTENSION_ID);
  private readonly server = http.createServer((req, res) => {
    if (req.url === "/native-control") void this.handleControl(req, res);
    else if (req.url?.split('?')[0] === '/native-service' && this.serviceHandler) {
      if (!this.authenticatedLocalRequest(req)) { res.writeHead(403); res.end(); return; }
      this.serviceHandler(req, res);
    }
    else this.onboarding.handle(req, res, this.port);
  });
  private serviceHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  private stopping = false;
  hasSessions(): boolean { return this.control.hasSessions(); }
  stopAcceptingCommands(): void { this.stopping = true; }
  configureService(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): void { this.serviceHandler = handler; }
  private readonly control: NativeControlService;
  private readonly controlToken = randomBytes(32).toString("hex");
  private uiHandler?: (profileId: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  private connections = new Map<string, Connection>();
  private pairings = new Map<string, Pairing>();
  private tokens: Record<string, string> = {};
  private primaryProfileBinding?: string;
  private listeners = new Set<(event: NativeEvent) => void>();
  private nextId = 0;
  private generation = 0;
  private port = 0;
  private readonly connectionJournal: ExtensionConnectionJournal;
  private timer?: NodeJS.Timeout;
  private starting?: Promise<void>;
  private authorizing = new Map<string, Promise<{ url: string; expiresAt: string }>>();
  constructor(private readonly root: string, private readonly secrets: SecretStore) {
    this.connectionJournal = new ExtensionConnectionJournal(root);
    this.control = new NativeControlService(this, root);
    this.server.on("upgrade", (req, socket, head) => {
      if (req.headers.origin !== `chrome-extension://${NATIVE_EXTENSION_ID}` || req.url !== "/profilepilot" || req.headers.host !== `127.0.0.1:${this.port}`) { socket.destroy(); return; }
      let peer: GatewayWebSocketPeer;
      try { peer = GatewayWebSocketPeer.accept(req, socket as Socket, head); } catch { socket.destroy(); return; }
      const timeout = setTimeout(() => peer.close(4001, "Authentication timeout"), 5000);
      peer.onClose = () => clearTimeout(timeout);
      peer.onText = text => {
        clearTimeout(timeout);
        try { this.authenticate(peer, JSON.parse(text)); } catch (error) {
          // 4001 tells the extension its token is wrong and a new pairing is needed.
          // A credential-store failure is a local service fault: the token was valid,
          // so the extension must keep it and the user must not be sent to re-pair.
          if (error instanceof PairingStorageError) peer.close(4004, "Pairing storage unavailable");
          else peer.close(4001, "Pairing failed");
        }
      };
    });
  }
  start(): Promise<void> {
    return this.starting ||= (async () => {
      this.tokens = this.secrets.read();
      this.loadPrimaryProfileBinding();
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const file = path.join(this.root, "extension-listener.json");
      let preferred = 0;
      if (existsSync(file)) { try { preferred = JSON.parse(readFileSync(file, "utf8")).port; } catch {} }
      if (!Number.isInteger(preferred) || preferred < 1024 || preferred > 65535) preferred = 0;
      const listen = (port: number) => new Promise<void>((resolve, reject) => {
        const error = (e: Error) => { this.server.off("listening", ready); reject(e); };
        const ready = () => { this.server.off("error", error); resolve(); };
        this.server.once("error", error); this.server.once("listening", ready); this.server.listen(port, "127.0.0.1");
      });
      try { await listen(preferred); } catch {
        // Paired extensions remember this port. A daemon must never silently
        // move them to another port when an old desktop or other process owns it.
        if (this.serviceHandler || !preferred) throw new Error("扩展连接端口被占用，请退出旧版 ProfilePilot 后重试。");
        await listen(0);
      }
      this.port = (this.server.address() as { port: number }).port;
      this.connectionJournal.record('service-start', { port: this.port });
      writeFileSync(file, JSON.stringify({ port: this.port }), { mode: 0o600 });
      const discovery = path.join(this.root, 'native-control.json');
      const temporary = `${discovery}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, port: this.port, token: this.controlToken, pid: process.pid, ...(this.serviceHandler ? { service: 'browser', serviceVersion: BROWSER_SERVICE_VERSION } : {}) }), { mode: 0o600 });
      renameSync(temporary, discovery);
      this.timer = setInterval(() => {
        for (const c of this.connections.values()) if (Date.now() - c.lastSeen > 45000) {
          this.connectionJournal.record('heartbeat-timeout', { elapsedMs: Date.now() - c.lastSeen, port: this.port }, c.state.profileId);
          c.peer.close(4000, "Extension heartbeat expired");
        }
      }, 15000); this.timer.unref();
    })();
  }
  async pair(profileId: string): Promise<{ code: string; expiresAt: string }> {
    if (!/^native:[^/\\]{1,100}$/.test(profileId) || ['.', '..'].includes(profileId.slice(7))) throw new Error('系统 Profile 无效。');
    await this.start();
    if (this.connections.get(profileId)?.state.ownerSessionId || (this.connections.get(profileId)?.state as NativeConnectionState | undefined)?.sessions?.length) throw new Error("请先结束此浏览器上的任务，再重新配对。");
    const pairing = { token: randomBytes(32).toString("hex"), expiresAt: Date.now() + 5 * 60000 };
    this.pairings.set(profileId, pairing);
    const code = Buffer.from(JSON.stringify({ version: 1, port: this.port, profileId, token: pairing.token })).toString("base64url");
    return { code: `PP1.${code}`, expiresAt: new Date(pairing.expiresAt).toISOString() };
  }
  states(): NativeConnectionState[] {
    return [...new Set([...Object.keys(this.tokens), ...this.connections.keys()])].map(profileId => ({
      profileId, connected: false, ownership: "user", ...this.connections.get(profileId)?.state
    }));
  }
  primaryProfileId(): string | undefined {
    if (this.primaryProfileBinding && (this.tokens[this.primaryProfileBinding] || this.connections.has(this.primaryProfileBinding))) {
      return this.primaryProfileBinding;
    }
    if (this.tokens["native:Default"] || this.connections.has("native:Default")) return "native:Default";
    return Object.keys(this.tokens)[0];
  }
  private primaryBindingFile(): string {
    return path.join(this.root, "primary-profile-binding.json");
  }
  private loadPrimaryProfileBinding(): void {
    try {
      const file = this.primaryBindingFile();
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (typeof parsed?.profileId === "string" && /^native:[^/\\]{1,100}$/.test(parsed.profileId) && this.tokens[parsed.profileId]) {
          this.primaryProfileBinding = parsed.profileId;
          return;
        }
      }
    } catch {
      // Fall back to deterministic primary selection from stored tokens.
    }
    if (this.tokens["native:Default"]) this.primaryProfileBinding = "native:Default";
    else this.primaryProfileBinding = Object.keys(this.tokens)[0];
  }
  private persistPrimaryProfileBinding(): void {
    try {
      const file = this.primaryBindingFile();
      if (!this.primaryProfileBinding) {
        rmSync(file, { force: true });
        return;
      }
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, profileId: this.primaryProfileBinding }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // Best-effort metadata persistence; never break authentication.
    }
  }
  authorize(profileId: string, profileName: string): Promise<{ url: string; expiresAt: string }> {
    const connected = this.connections.get(profileId)?.state;
    if (connected && !connected.taskTabs) return Promise.reject(new NativeControlError("NATIVE_EXTENSION_UPDATE_REQUIRED", NATIVE_EXTENSION_UPDATE_MESSAGE));
    const existing = this.authorizing.get(profileId);
    if (existing) return existing;
    const pending = this.onboarding.pending(profileId);
    if (pending) return Promise.resolve(pending);
    const work = (async () => {
      await this.start();
      const connected = this.connections.get(profileId)?.state;
      if (connected) {
        if (!connected.taskTabs) throw new NativeControlError("NATIVE_EXTENSION_UPDATE_REQUIRED", NATIVE_EXTENSION_UPDATE_MESSAGE);
        const expiresAt = new Date(Date.now() + 5 * 60000).toISOString();
        const url = this.onboarding.create(this.port, "", profileName, expiresAt, profileId);
        this.onboarding.connected(profileId);
        return { url, expiresAt };
      }
      const pairing = await this.pair(profileId);
      return { url: this.onboarding.create(this.port, pairing.code, profileName, pairing.expiresAt, profileId), expiresAt: pairing.expiresAt };
    })();
    this.authorizing.set(profileId, work);
    void work.finally(() => { if (this.authorizing.get(profileId) === work) this.authorizing.delete(profileId); }).catch(() => {});
    return work;
  }
  configureInstallation(driver: NativeInstallDriver, changed: () => void): void { this.onboarding.configure(driver, changed); }
  configureUi(handler: (profileId: string, method: string, params: Record<string, unknown>) => Promise<unknown>): void { this.uiHandler = handler; }
  isDirectSession(profileId: string, sessionId: string): boolean { return this.control.ownsSession(profileId, sessionId); }
  private authenticatedLocalRequest(req: http.IncomingMessage): boolean {
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    return !req.headers.origin && req.headers.host === `127.0.0.1:${this.port}` && equalSecret(this.controlToken, token);
  }
  private async handleControl(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const respond = (status: number, data: unknown) => { if (!res.destroyed) { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(data)); } };
    // A website cannot use this local API, even if it learns the listening port.
    if (req.method !== "POST" || !this.authenticatedLocalRequest(req)) { respond(403, { ok: false, error: "本地控制认证失败。" }); return; }
    try {
      if (this.stopping) throw new NativeControlError('NATIVE_DISCONNECTED', '浏览器服务正在停止。');
      const chunks: Buffer[] = []; let bytes = 0;
      req.setTimeout(10000, () => req.destroy());
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 1024 * 1024) throw new Error("请求超过 1 MiB。"); chunks.push(chunk); }
      req.setTimeout(0);
      const result = await this.control.request(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      respond(200, { ok: true, result });
    } catch (error) { respond(400, nativeFailurePayload(error)); }
  }
  beginInstallation(url: string): void { this.onboarding.start(url); }
  installationStates() { return this.onboarding.states(); }
  onEvent(listener: (event: NativeEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: NativeEvent): void { for (const listener of this.listeners) listener(event); }
  private authenticate(peer: GatewayWebSocketPeer, message: any): void {
    if (message?.type !== "hello" || typeof message.profileId !== "string" || !/^native:[^/\\]{1,100}$/.test(message.profileId) || !/^[a-f0-9]{64}$/.test(message.token || "")) throw new Error("Invalid pairing");
    const profileId = message.profileId;
    const pairing = this.pairings.get(profileId);
    const newlyPaired = pairing && pairing.expiresAt > Date.now() && equalSecret(pairing.token, message.token);
    if (!newlyPaired && !equalSecret(this.tokens[profileId] || "", message.token)) throw new Error("Invalid token");
    if (this.connections.has(profileId)) { peer.close(4009, "This Profile already has a connection"); return; }
    if (newlyPaired) {
      const tokens = { ...this.tokens, [profileId]: message.token };
      try { this.secrets.write(tokens); } catch (cause) {
        // Keep the short-lived pairing so the extension's automatic retry can
        // succeed once the system credential store is available again.
        this.connectionJournal.record('pairing-storage-failed', { errorName: cause instanceof Error ? cause.name : undefined }, profileId);
        throw new PairingStorageError(cause);
      }
      this.tokens = tokens; this.pairings.delete(profileId);
      // Guard primary profile binding: authorizing a secondary profile must never
      // silently overwrite an existing (even currently disconnected) primary binding.
      const existingPrimary = this.primaryProfileBinding && this.tokens[this.primaryProfileBinding]
        ? this.primaryProfileBinding
        : undefined;
      if (!existingPrimary) {
        this.primaryProfileBinding = profileId;
        this.persistPrimaryProfileBinding();
      }
    }
    const connection: Connection = { peer, state: { profileId, connected: true, taskTabs: false, ownership: "user" }, generation: ++this.generation, lastSeen: Date.now(), pending: new Map() };
    this.connections.set(profileId, connection);
    this.connectionJournal.record('transport-connected', { port: this.port }, profileId);
    peer.onText = text => {
      try { this.receive(connection, JSON.parse(text)); } catch { peer.close(4002, "Invalid message"); }
    };
    peer.onClose = () => {
      if (this.connections.get(profileId) !== connection) return;
      this.connectionJournal.record('transport-closed', { port: this.port, elapsedMs: Date.now() - connection.lastSeen }, profileId);
      this.connections.delete(profileId);
      for (const p of connection.pending.values()) { clearTimeout(p.timer); p.reject(new Error("扩展连接中断；操作结果需要重新核查。")); }
      connection.pending.clear();
      this.emit({ type: "disconnected", profileId, sessionId: connection.state.ownerSessionId });
    };
    peer.sendText(JSON.stringify({ type: "welcome" }));
    this.emit({ type: "state", profileId, state: connection.state });
  }
  private receive(connection: Connection, message: any): void {
    connection.lastSeen = Date.now();
    const profileId = connection.state.profileId;
    if (message?.type === 'connectionDiagnostics') {
      // Only authenticated extension metadata enters this journal.
      this.connectionJournal.ingest(Array.isArray(message.events) ? message.events.filter((row: any) => row?.source === 'worker' || row?.source === 'popup') : [], profileId);
      return;
    }
    if (message?.type === "heartbeat") { connection.peer.sendText('{"type":"heartbeat"}'); return; }
    if (message?.type === "debuggerDiagnostic") {
      const diagnostic = parseDebuggerDiagnostic(message.diagnostic);
      if (diagnostic) {
        connection.state.debuggerDiagnostic = diagnostic;
        writeControlTrace(this.root, "extension", { requestId: diagnostic.id, sessionId: connection.state.ownerSessionId,
          target: profileId, method: `debugger.${diagnostic.phase}`, durationMs: 0,
          code: diagnostic.code, debuggerDiagnostic: diagnostic });
      }
      return;
    }
    if (message?.type === "state") {
      const state = message.state;
      if (!state || !["agent", "user"].includes(state.ownership)) throw new Error("Invalid state");
      const parseDialog = (raw: any): NativeDialogPending | undefined =>
        raw && typeof raw === "object" && typeof raw.type === "string"
          ? {
              type: raw.type.slice(0, 32),
              message: typeof raw.message === "string" ? raw.message.slice(0, 2000) : "",
              ...(typeof raw.defaultPrompt === "string" ? { defaultPrompt: raw.defaultPrompt.slice(0, 1000) } : {}),
              ...(typeof raw.url === "string" ? { url: raw.url.slice(0, 2000) } : {}),
              ...(typeof raw.hasBrowserHandler === "boolean" ? { hasBrowserHandler: raw.hasBrowserHandler } : {}),
              ...(Number.isFinite(raw.openedAt) ? { openedAt: Number(raw.openedAt) } : {})
            }
          : undefined;
      const sessions: NativeSessionConnectionState[] | undefined = Array.isArray(state.sessions)
        ? state.sessions
            .filter((item: any) => item && typeof item.sessionId === "string" && ["agent", "user"].includes(item.ownership))
            .slice(0, 64)
            .map((item: any) => ({
              sessionId: item.sessionId.slice(0, 200),
              tabId: Number.isSafeInteger(item.tabId) ? item.tabId : undefined,
              tabs: Array.isArray(item.tabs) ? item.tabs.filter(Number.isSafeInteger).slice(0, 128) : undefined,
              ownership: item.ownership,
              pausedByBrowser: item.pausedByBrowser === true,
              ...(item.tabClosedByUser === true ? { tabClosedByUser: true } : {}),
              ...(["detached", "attaching", "attached", "stuck", "releasing"].includes(item.debuggerState) ? { debuggerState: item.debuggerState } : {}),
              controlGeneration:
                typeof item.controlGeneration === "string" && /^[a-z0-9-]{1,80}:[0-9]{1,16}$/i.test(item.controlGeneration)
                  ? item.controlGeneration
                  : undefined,
              controlIssue:
                item.ownership === "user" && /^NATIVE_[A-Z_]{1,64}$/.test(item.controlIssue?.code) && typeof item.controlIssue?.message === "string"
                  ? { code: item.controlIssue.code, message: item.controlIssue.message.slice(0, 1000) }
                  : undefined,
              dialogPending: parseDialog(item.dialogPending),
              tabTitle: typeof item.tabTitle === "string" ? item.tabTitle.slice(0, 300) : undefined,
              url: typeof item.url === "string" ? item.url.slice(0, 2000) : undefined
            }))
        : undefined;
      connection.state = { profileId, connected: true, extensionVersion: typeof state.extensionVersion === "string" ? state.extensionVersion.slice(0, 40) : undefined, installationType: typeof state.installationType === "string" ? state.installationType.slice(0, 40) : undefined, installationMode: typeof state.installationMode === "string" ? state.installationMode.slice(0, 40) : undefined, capabilities: Array.isArray(state.capabilities) ? state.capabilities.filter((s: unknown) => typeof s === "string").slice(0, 30) : undefined, taskTabs: false, pausedByBrowser: state.pausedByBrowser === true, ...(state.tabClosedByUser === true ? { tabClosedByUser: true } : {}), ...(["detached", "attaching", "attached", "stuck", "releasing"].includes(state.debuggerState) ? { debuggerState: state.debuggerState } : {}), tabId: Number.isSafeInteger(state.tabId) ? state.tabId : undefined, ownership: state.ownership, ownerSessionId: typeof state.sessionId === "string" ? state.sessionId : undefined,
        controlGeneration: typeof state.controlGeneration === "string" && /^[a-z0-9-]{1,80}:[0-9]{1,16}$/i.test(state.controlGeneration) ? state.controlGeneration : undefined,
        controlIssue: state.ownership === "user" && /^NATIVE_[A-Z_]{1,64}$/.test(state.controlIssue?.code) && typeof state.controlIssue?.message === "string"
          ? { code: state.controlIssue.code, message: state.controlIssue.message.slice(0, 1000) } : undefined,
        debuggerDiagnostic: parseDebuggerDiagnostic(state.debuggerDiagnostic),
        dialogPending: parseDialog(state.dialogPending),
        ...(sessions !== undefined ? { sessions } : {}),
        tabTitle: typeof state.tabTitle === "string" ? state.tabTitle.slice(0, 300) : undefined, url: typeof state.url === "string" ? state.url.slice(0, 2000) : undefined } as NativeConnectionState;
      connection.state.taskTabs = nativeExtensionReady({ ...connection.state, taskTabs: state.taskTabs });
      if (connection.state.taskTabs) this.onboarding.connected(profileId);
      this.emit({ type: "state", profileId, sessionId: connection.state.ownerSessionId, state: connection.state }); return;
    }
    if (message?.type === "cdp" && typeof message.method === "string") {
      this.emit({ type: "cdp", profileId, sessionId: typeof message.sessionId === "string" ? message.sessionId : connection.state.ownerSessionId, cdpSessionId: typeof message.cdpSessionId === "string" ? message.cdpSessionId : undefined, tabId: Number.isInteger(message.tabId) ? message.tabId : connection.state.tabId, method: message.method, params: message.params }); return;
    }
    if (message?.type === "ui" && typeof message.id === "string") {
      const allowed = ["getUiState", "startTask", "taskMessage", "taskControl", "taskReply", "setAccess"];
      const handle = async () => {
        if (!this.uiHandler || !allowed.includes(message.method)) throw new Error("请更新 ProfilePilot 应用以启用侧边任务。");
        if (!message.params || typeof message.params !== "object" || Array.isArray(message.params)) throw new Error("任务参数无效。");
        return this.uiHandler(profileId, message.method, message.params);
      };
      void handle().then(result => connection.peer.sendText(JSON.stringify({ type: "ui-result", id: message.id, result })), error => connection.peer.sendText(JSON.stringify({ type: "ui-result", id: message.id, error: String(error.message || error) })));
      return;
    }
    const pending = connection.pending.get(message?.id); if (!pending) return;
    connection.pending.delete(message.id); clearTimeout(pending.timer);
    if (message.error) pending.reject(typeof message.code === "string" && /^NATIVE_[A-Z_]{1,64}$/.test(message.code)
      ? new NativeControlError(message.code, String(message.error).slice(0, 1000)) : new Error(String(message.error).slice(0, 1000)));
    else pending.resolve(message.result);
  }
  async request(profileId: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<any> {
    if (this.stopping) throw new NativeControlError('NATIVE_DISCONNECTED', '浏览器服务正在停止。');
    const connection = this.connections.get(profileId);
    if (!connection) throw new Error("系统浏览器扩展未连接，请在该 Profile 中打开 ProfilePilot 扩展并连接。");
    const id = ++this.nextId;
    const expiresAt = Date.now() + timeoutMs;
    const step = method === "claim" ? "准备任务标签页" : method === "preview" ? "获取实时画面" : method === "cdp" && params.method === "Runtime.evaluate" ? "读取或操作当前页面" : method === "control" ? "切换浏览器控制权" : "执行浏览器操作";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { connection.pending.delete(id); reject(new Error(`${step}超时。请检查授权标签页是否已加载，再继续当前任务；已发送的页面操作需要先核查结果。`)); }, timeoutMs);
      connection.pending.set(id, { resolve, reject, timer }); connection.peer.sendText(JSON.stringify({ id, method, params, expiresAt }));
    });
  }
  async disconnect(profileId: string): Promise<void> {
    await this.request(profileId, "disconnect").catch(() => {});
    this.connections.get(profileId)?.peer.close(1000, "Disconnected by user");
    delete this.tokens[profileId]; this.pairings.delete(profileId); this.secrets.write(this.tokens);
    if (this.primaryProfileBinding === profileId) {
      this.primaryProfileBinding = this.tokens["native:Default"] ? "native:Default" : Object.keys(this.tokens)[0];
      this.persistPrimaryProfileBinding();
    }
  }
  close(): void {
    this.connectionJournal.record('service-stopping', { port: this.port });
    this.control.close();
    const file = path.join(this.root, "native-control.json");
    try { if (JSON.parse(readFileSync(file, "utf8")).token === this.controlToken) rmSync(file); } catch {}
    this.onboarding.close();
    clearInterval(this.timer); for (const c of this.connections.values()) c.peer.close(1001, "Browser service closed");
    this.server.close();
  }
}
