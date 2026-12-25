#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants as fsConstants, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import net, { type Socket } from "node:net";
import path from "node:path";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import {
  BrowserGatewayControlError,
  BrowserGatewayControlPlane,
  type GatewayControlEvent,
  type GatewayProfileBinding
} from "./browser-gateway-control";
import {
  browserGatewayControlTokenPath,
  browserGatewayRoot,
  BROWSER_GATEWAY_PROTOCOL_VERSION,
  BROWSER_GATEWAY_START_GENERATION_ENV,
  browserGatewaySecretPath,
  browserGatewayShutdownGenerationPath,
  browserGatewaySocketPath,
  readBrowserGatewayShutdownGeneration,
  type GatewayControlRequest,
  type GatewayControlResponse
} from "./browser-gateway-client";
import { timingSafeSecretEqual } from "./browser-gateway-policy";
import {
  createBrowserGatewayDriverLifecycle,
  type BrowserGatewayDriverLifecycle
} from "./browser-gateway-driver-lifecycle";
import { BrowserGatewayServer } from "./browser-gateway-server";
import { ChromePipeTransport } from "./browser-gateway-transport";
import { ElectronCdpTransport } from "./electron-cdp-transport";
import { focusProfileWindow, isWindowFocusSupported } from "./chrome-launch";
import { validateUnpackedExtensionPath } from "./unpacked-extension";

const MAX_CONTROL_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_HANDOFF_REVEAL_DEADLINE_MS = 5_000;
const DEFAULT_AGENT_COMMAND_QUIESCE_TIMEOUT_MS = 5_000;
// wait-control 醒来后，Agent 还需要完成一次模型调度并重新 snapshot。10 秒在真实工具
// 往返中会把正在恢复的 Session 误判为失联；无 waiter 的 UI 交还已由 ProfileManager
// 拒绝，因此这里可以给有效接收方完整的恢复窗口。
export const DEFAULT_DRIVER_RECONNECT_GRACE_MS = 30_000;
export const GATEWAY_START_SUPERSEDED = "GATEWAY_START_SUPERSEDED";

export interface BrowserGatewayDaemonOptions {
  focusProfileWindow?: (pids: number[], signal?: AbortSignal) => Promise<boolean>;
  platform?: NodeJS.Platform;
  handoffRevealDeadlineMs?: number;
  agentCommandQuiesceTimeoutMs?: number;
  driverReconnectGraceMs?: number;
  driverLifecycle?: BrowserGatewayDriverLifecycle;
  allowTestBrowserExecutable?: boolean;
  /**
   * Shutdown generation seen by whoever requested this start. When an orderly
   * shutdown has happened since, the start is refused with
   * GATEWAY_START_SUPERSEDED instead of reviving a Gateway the user closed.
   */
  expectedShutdownGeneration?: number;
}

interface ManagedGatewayProfile {
  profileId: string;
  profileName: string;
  agentAccessDisabled: boolean;
  electronCdpPort?: number;
}

interface DriverReconnectTimer {
  publicPort: number;
  sessionId: string;
  daemonInstanceId: string;
  timer: NodeJS.Timeout;
}

export class BrowserGatewayDaemon {
  private readonly homeDir: string;
  private readonly root: string;
  private readonly socketPath: string;
  private readonly pidPath: string;
  private readonly lockPath: string;
  private readonly internalSecret: string;
  private readonly controlToken: string;
  private readonly allowTestBrowserExecutable: boolean;
  private readonly managedProfilesPath: string;
  private readonly managedProfiles = new Map<number, ManagedGatewayProfile>();
  private readonly control: BrowserGatewayControlPlane;
  private readonly gateway: BrowserGatewayServer;
  private readonly controlServer: net.Server;
  private ownership?: DatabaseSync;
  private readonly expectedShutdownGeneration?: number;
  private readonly sockets = new Set<Socket>();
  private readonly subscribers = new Set<Socket>();
  private readonly sessionControlQueues = new Map<string, Promise<void>>();
  private readonly focusProfileWindow: (pids: number[], signal?: AbortSignal) => Promise<boolean>;
  private readonly hasCustomFocusProfileWindow: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly handoffRevealDeadlineMs: number;
  private readonly agentCommandQuiesceTimeoutMs: number;
  private readonly driverReconnectGraceMs: number;
  private readonly driverLifecycle: BrowserGatewayDriverLifecycle;
  private readonly driverReconnectTimers = new Map<string, DriverReconnectTimer>();
  private eventSequence = 0;
  private stopping?: Promise<void>;
  private shutdownRequested = false;
  private routeRegistration: Promise<unknown> = Promise.resolve();

  constructor(
    homeDir?: string,
    options: BrowserGatewayDaemonOptions = {}
  ) {
    const explicitHome = homeDir?.trim() || process.env.PROFILEPILOT_GATEWAY_HOME?.trim() || undefined;
    const resolvedHome = explicitHome ? path.resolve(explicitHome) : resolveProfilePilotHomeDir(undefined, process.env);
    this.homeDir = resolvedHome;
    this.root = browserGatewayRoot(resolvedHome);
    this.socketPath = browserGatewaySocketPath(resolvedHome);
    this.pidPath = path.join(this.root, "daemon.pid");
    this.lockPath = path.join(this.root, "daemon.lock");
    this.managedProfilesPath = path.join(this.root, "managed-profiles.json");
    this.expectedShutdownGeneration = Number.isSafeInteger(options.expectedShutdownGeneration)
      ? Number(options.expectedShutdownGeneration)
      : undefined;
    this.focusProfileWindow = options.focusProfileWindow || focusProfileWindow;
    this.hasCustomFocusProfileWindow = Boolean(options.focusProfileWindow);
    this.platform = options.platform ?? process.platform;
    this.handoffRevealDeadlineMs = Number.isFinite(options.handoffRevealDeadlineMs) && Number(options.handoffRevealDeadlineMs) > 0
      ? Math.floor(Number(options.handoffRevealDeadlineMs))
      : DEFAULT_HANDOFF_REVEAL_DEADLINE_MS;
    this.agentCommandQuiesceTimeoutMs = Number.isFinite(options.agentCommandQuiesceTimeoutMs) && Number(options.agentCommandQuiesceTimeoutMs) > 0
      ? Math.floor(Number(options.agentCommandQuiesceTimeoutMs))
      : DEFAULT_AGENT_COMMAND_QUIESCE_TIMEOUT_MS;
    this.driverReconnectGraceMs = Number.isFinite(options.driverReconnectGraceMs) && Number(options.driverReconnectGraceMs) > 0
      ? Math.floor(Number(options.driverReconnectGraceMs))
      : DEFAULT_DRIVER_RECONNECT_GRACE_MS;
    this.driverLifecycle = options.driverLifecycle || createBrowserGatewayDriverLifecycle(resolvedHome);
    this.allowTestBrowserExecutable = options.allowTestBrowserExecutable ?? (
      process.env.PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE === "1" || Boolean(options.focusProfileWindow)
    );
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.loadManagedProfiles();
    this.internalSecret = loadOrCreateSecret(browserGatewaySecretPath(resolvedHome));
    this.controlToken = loadOrCreateSecret(browserGatewayControlTokenPath(resolvedHome));
    let gatewayRef: BrowserGatewayServer | null = null;
    this.control = new BrowserGatewayControlPlane({
      homeDir: resolvedHome,
      statePath: path.join(this.root, "state.json"),
      onEvent: (event) => {
        gatewayRef?.handleControlEvent(event);
        this.publishControlEvent(event);
      }
    });
    this.gateway = new BrowserGatewayServer(this.control, {
      internalSecret: this.internalSecret,
      onBackendClose: (publicPort) => {
        this.cancelDriverReconnectForPort(publicPort);
        void this.gateway.unregisterBackend(publicPort, false).finally(() => {
          this.control.unregisterProfile(publicPort);
        });
      },
      onAgentConnectionChange: (publicPort, active, identity) => {
        this.handleAgentConnectionChange(publicPort, active, identity.sessionId, identity.daemonInstanceId);
      },
      onAgentTargetChange: (publicPort, targetChange) => {
        const profile = this.control.getProfile(publicPort);
        if (profile) {
          this.publishControlEvent({
            type: "connection-updated",
            profile,
            reason: "agent-target-changed",
            ...(targetChange ? { targetChange } : {})
          });
        }
      }
    });
    gatewayRef = this.gateway;
    this.controlServer = net.createServer((socket) => this.handleControlSocket(socket));
  }

  async start(): Promise<void> {
    this.acquireDaemonLock();
    try {
      if (process.platform !== "win32") rmSync(this.socketPath, { force: true });
      await new Promise<void>((resolve, reject) => {
        this.controlServer.once("error", reject);
        this.controlServer.listen(this.socketPath, () => {
          this.controlServer.off("error", reject);
          resolve();
        });
      });
      if (process.platform !== "win32") {
        try {
          // Owner read/write only; the gateway carries browser-control authority.
          require("node:fs").chmodSync(this.socketPath, 0o600);
        } catch {
          // Best effort on filesystems without chmod semantics.
        }
      }
    } catch (error) {
      this.cleanupFiles();
      throw error;
    }
  }

  stop(): Promise<void> {
    return this.stopping ??= this.close();
  }

  private async close(): Promise<void> {
    this.shutdownRequested = true;
    // Still holding the owner lock: starters requested before this point see a
    // newer generation once they can take the lock and stand down.
    if (this.ownership) this.recordShutdownGeneration();
    for (const reconnect of this.driverReconnectTimers.values()) clearTimeout(reconnect.timer);
    this.driverReconnectTimers.clear();
    const controlClosed = new Promise<void>(resolve => this.controlServer.close(() => resolve()));
    for (const socket of this.sockets) socket.destroy();
    await this.routeRegistration.catch(() => undefined);
    await this.gateway.close().catch(() => undefined);
    await controlClosed;
    this.cleanupFiles();
  }

  private handleControlSocket(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > MAX_CONTROL_REQUEST_BYTES) {
        handled = true;
        writeControlResponse(socket, { ok: false, error_code: "GATEWAY_REQUEST_TOO_LARGE", message: "Gateway 请求过大" });
        return;
      }
      const boundary = buffer.indexOf("\n");
      if (boundary < 0) return;
      handled = true;
      try {
        const request = JSON.parse(buffer.slice(0, boundary)) as GatewayControlRequest;
        if (!timingSafeSecretEqual(request.authToken, this.controlToken)) {
          writeControlResponse(socket, {
            ok: false,
            error_code: "GATEWAY_UNAUTHORIZED",
            message: "Gateway 控制通道鉴权失败",
            hard_stop: true
          });
          return;
        }
        if (request.action === "subscribe") {
          this.addSubscriber(socket);
          return;
        }
      } catch {
        // 普通请求交给 handleRequest 统一返回结构化解析错误。
      }
      void this.handleRequest(buffer.slice(0, boundary)).then(
        (response) => writeControlResponse(socket, response),
        (error) => writeControlResponse(socket, errorResponse(error))
      );
    });
    socket.once("error", () => undefined);
  }

  private addSubscriber(socket: Socket): void {
    this.subscribers.add(socket);
    socket.write(`${JSON.stringify({ ok: true, event: "subscribed", pid: process.pid, protocolVersion: BROWSER_GATEWAY_PROTOCOL_VERSION })}\n`);
    const remove = (): void => {
      this.subscribers.delete(socket);
    };
    socket.once("close", remove);
    socket.once("error", remove);
  }

  private publishControlEvent(event: GatewayControlEvent): void {
    if (!this.subscribers.size) return;
    const payload = `${JSON.stringify({
      ok: true,
      event: "gateway-control",
      sequence: ++this.eventSequence,
      at: new Date().toISOString(),
      controlEvent: event
    })}\n`;
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.destroyed || !subscriber.writable) {
        this.subscribers.delete(subscriber);
        continue;
      }
      subscriber.write(payload);
    }
  }

  private async handleRequest(text: string): Promise<GatewayControlResponse> {
    const request = JSON.parse(text) as GatewayControlRequest;
    if (!timingSafeSecretEqual(request.authToken, this.controlToken)) {
      return {
        ok: false,
        error_code: "GATEWAY_UNAUTHORIZED",
        message: "Gateway 控制通道鉴权失败",
        hard_stop: true
      };
    }
    if (["launch-profile", "unregister-profile", "attach-electron", "reconnect-electron", "detach-electron",
      "update-profile-agent-settings"].includes(request.action)) {
      // Chrome and Electron share the same port catalog. Check and publish each
      // registration as one operation, including rollback after a failed bind.
      const operation = this.routeRegistration.catch(() => undefined).then(() => this.dispatchRequest(request));
      this.routeRegistration = operation;
      return operation;
    }
    return this.dispatchRequest(request);
  }

  private async dispatchRequest(request: GatewayControlRequest): Promise<GatewayControlResponse> {
    if (this.shutdownRequested && request.action !== "ping" && request.action !== "status" && request.action !== "shutdown") {
      return { ok: false, error_code: "GATEWAY_SHUTTING_DOWN", message: "ProfilePilot Gateway 正在退出" };
    }
    if (request.action === "ping") {
      return { ok: true, protocolVersion: BROWSER_GATEWAY_PROTOCOL_VERSION, pid: process.pid, shuttingDown: this.shutdownRequested, ports: this.gateway.registeredPorts(), managedPorts: [...this.managedProfiles.keys()].sort((a, b) => a - b) };
    }
    if (request.action === "status") {
      const snapshot = this.control.snapshot();
      const profiles = await Promise.all(snapshot.profiles.map(async (profile) => {
        const members = collectProfileMembers(profile);
        const anyConnected = members.some((member) =>
          this.gateway.hasActiveAgentConnection(
            profile.publicPort,
            member.sessionId,
            member.daemonInstanceId
          )
        );
        const sessionActivities = profile.sessions
          ? Object.fromEntries(
              members.map((member) => [
                member.sessionId,
                this.gateway.getAgentActivity(
                  profile.publicPort,
                  member.sessionId,
                  member.daemonInstanceId
                )
              ])
            )
          : undefined;
        return {
          ...profile,
          connectionActive: anyConnected,
          agentActivity: profile.ownerSessionId && profile.daemonInstanceId
            ? this.gateway.getAgentActivity(
                profile.publicPort,
                profile.ownerSessionId,
                profile.daemonInstanceId
              )
            : null,
          ...(sessionActivities ? { sessionActivities } : {}),
          agentTarget: profile.ownerSessionId
            ? await this.gateway.getAgentTarget(profile.publicPort, profile.ownerSessionId).catch(() => null)
            : null
        };
      }));
      return {
        ok: true,
        protocolVersion: BROWSER_GATEWAY_PROTOCOL_VERSION,
        pid: process.pid,
        shuttingDown: this.shutdownRequested,
        ports: this.gateway.registeredPorts(),
        managedPorts: [...this.managedProfiles.keys()].sort((a, b) => a - b),
        managedProfiles: [...this.managedProfiles.entries()].map(([publicPort, profile]) => ({ publicPort, ...profile })),
        state: {
          ...snapshot,
          profiles
        }
      };
    }
    if (request.action === "activate-agent-target") {
      const profile = this.control.getProfile(request.publicPort);
      const requestedSessionId = typeof request.sessionId === "string" && request.sessionId.trim()
        ? request.sessionId.trim()
        : profile?.ownerSessionId;
      const hasSessionOnProfile = Boolean(
        requestedSessionId &&
        profile &&
        (profile.ownerSessionId === requestedSessionId || Boolean(profile.sessions?.[requestedSessionId]))
      );
      if (!profile || !requestedSessionId || !hasSessionOnProfile || profile.sessionStatus !== "active") {
        return {
          ok: false,
          error_code: "AGENT_TARGET_NOT_FOUND",
          message: "当前 Profile 没有活跃的 Agent Session"
        };
      }
      const expectedSessionId = requestedSessionId;
      const expectedGeneration = profile.controlGeneration;
      return this.withSessionControlLock(expectedSessionId, async () => {
        const current = this.control.getProfile(request.publicPort);
        const stillHasSession = Boolean(
          current &&
          (current.ownerSessionId === expectedSessionId || Boolean(current.sessions?.[expectedSessionId]))
        );
        if (
          !current ||
          !stillHasSession ||
          current.sessionStatus !== "active" ||
          current.controlGeneration !== expectedGeneration
        ) {
          throw new BrowserGatewayControlError(
            "CONTROL_GENERATION_STALE",
            "Agent Session 已经变化，请重新点击显示最新标签页"
          );
        }
        const target = await this.gateway.activateAgentTarget(
          request.publicPort,
          expectedSessionId,
          expectedGeneration
        );
        let profileFocused = false;
        let focusError: string | null = null;
        let focusSkipped: string | null = null;
        try {
          const focusResult = await this.focusGatewayProfile(current);
          profileFocused = focusResult.focused;
          focusSkipped = focusResult.skippedReason ?? null;
        } catch (error) {
          // The trusted CDP path has already activated and brought the tab forward.
          // Keep that success visible while reporting that the OS could not confirm
          // the exact Profile window as the frontmost application.
          focusError = error instanceof Error ? error.message : String(error || "显示 Chrome Profile 失败");
        }
        return {
          ok: true,
          target,
          profileFocused,
          focusError,
          ...(focusSkipped ? { focusSkipped } : {})
        };
      });
    }
    if (request.action === "attach-electron" || request.action === "reconnect-electron" || request.action === "detach-electron") {
      if (request.action === "detach-electron") {
        const managed = this.managedProfiles.get(request.publicPort);
        if (!managed) return { ok: true };
        if (!managed.electronCdpPort || managed.profileId !== request.profileId) throw new Error("此端口不属于该 Electron 应用。");
        const profile = this.control.getProfile(request.publicPort);
        if (profile?.ownerSessionId && profile.sessionStatus === "active") {
          await this.withSessionControlLock(profile.ownerSessionId, () => this.handleSessionControl({ action: "control", sessionId: profile.ownerSessionId!, command: "stop", allSessions: true }));
          this.driverLifecycle.sessionStopped(profile, "electron-detached");
        }
        this.cancelDriverReconnectForPort(request.publicPort);
        await this.gateway.unregisterBackend(request.publicPort, true);
        this.control.unregisterProfile(request.publicPort);
        this.managedProfiles.delete(request.publicPort); this.persistManagedProfiles();
        return { ok: true };
      }
      if (request.action === "reconnect-electron") {
        const managed = this.managedProfiles.get(request.publicPort);
        if (!managed?.electronCdpPort) throw new Error("未配置此 Electron Agent 端口。");
        return this.attachElectron({ ...managed, action: "attach-electron", publicPort: request.publicPort, backendPort: managed.electronCdpPort });
      }
      return this.attachElectron(request);
    }
    if (request.action === "launch-profile") {
      if ([...this.managedProfiles.entries()].some(([port, profile]) => profile.electronCdpPort && (port === request.publicPort || profile.electronCdpPort === request.publicPort))) {
        throw new BrowserGatewayControlError("PROFILE_LEASE_CONFLICT", "此端口已保留给 Electron 应用，不能用于启动 Chrome。");
      }
      const managedProfile = {
        profileId: request.profileId,
        profileName: request.profileName,
        agentAccessDisabled: request.agentAccessDisabled === true
      };
      if (this.gateway.registeredPorts().includes(request.publicPort)) {
        const current = this.control.getProfile(request.publicPort);
        if (current?.profileId !== request.profileId) {
          throw new BrowserGatewayControlError(
            "PROFILE_LEASE_CONFLICT",
            `端口 ${request.publicPort} 已由 ${current?.profileName || "另一个 Profile"} 使用`
          );
        }
        this.managedProfiles.set(request.publicPort, managedProfile);
        this.persistManagedProfiles();
        const stoppedSessionId = await this.stopAgentSessionIfAccessDisabled(request.publicPort);
        return {
          ok: true,
          alreadyRunning: true,
          profile: this.control.getProfile(request.publicPort),
          stoppedSessionId
        };
      }
      const validatedExecutable = validateBrowserLaunchExecutable(request.executable, {
        allowTestExecutable: this.allowTestBrowserExecutable
      });
      // A persisted control record without a live route is from a previous Gateway/Chrome
      // lifetime. Never revive its old Agent ownership against a newly launched browser.
      if (this.control.getProfile(request.publicPort)) {
        this.control.unregisterProfile(request.publicPort);
      }
      const transport = await ChromePipeTransport.launch({
        executable: validatedExecutable,
        args: request.args,
        env: request.env ? { ...process.env, ...request.env } : process.env,
        cwd: request.cwd
      });
      try {
        this.control.registerProfile({
          profileId: request.profileId,
          profileName: request.profileName,
          publicPort: request.publicPort,
          chromePid: transport.child.pid
        });
        await this.gateway.registerBackend({ publicPort: request.publicPort, backend: transport });
        this.managedProfiles.set(request.publicPort, managedProfile);
        this.persistManagedProfiles();
      } catch (error) {
        transport.close();
        this.control.unregisterProfile(request.publicPort);
        throw error;
      }
      return { ok: true, chromePid: transport.child.pid, profile: this.control.getProfile(request.publicPort) };
    }
    if (request.action === "update-profile-agent-settings") {
      const managed = this.managedProfiles.get(request.publicPort);
      const current = this.control.getProfile(request.publicPort);
      if (
        (managed && managed.profileId !== request.profileId) ||
        (current && current.profileId !== request.profileId)
      ) {
        throw new BrowserGatewayControlError(
          "PROFILE_LEASE_CONFLICT",
          `端口 ${request.publicPort} 已由 ${current?.profileName || managed?.profileName || "另一个 Profile"} 使用`
        );
      }
      if (!managed && !current) {
        throw new BrowserGatewayControlError(
          "GATEWAY_PROFILE_NOT_RUNNING",
          `Gateway 没有找到端口 ${request.publicPort} 的 Profile`
        );
      }
      this.managedProfiles.set(request.publicPort, {
        profileId: request.profileId,
        profileName: request.profileName,
        agentAccessDisabled: request.agentAccessDisabled === true
      });
      this.persistManagedProfiles();
      const stoppedSessionId = await this.stopAgentSessionIfAccessDisabled(request.publicPort);
      return {
        ok: true,
        profile: this.control.getProfile(request.publicPort),
        stoppedSessionId
      };
    }
    if (request.action === "unregister-profile") {
      this.cancelDriverReconnectForPort(request.publicPort);
      await this.gateway.unregisterBackend(request.publicPort, request.closeChrome !== false);
      this.control.unregisterProfile(request.publicPort);
      this.managedProfiles.delete(request.publicPort);
      this.persistManagedProfiles();
      return { ok: true };
    }
    if (request.action === "acquire") {
      const managed = this.managedProfiles.get(request.publicPort);
      if (managed?.agentAccessDisabled) {
        throw new BrowserGatewayControlError(
          "PROFILE_AGENT_ACCESS_DISABLED",
          `Profile“${managed.profileName}”已禁止 Agent 连接`
        );
      }
      let acquired = this.control.acquire(request);
      if (
        acquired.profile.ownerSessionId &&
        !acquired.profile.targetId &&
        acquired.profile.sessions &&
        Object.keys(acquired.profile.sessions).length > 1
      ) {
        const primaryTarget = await this.gateway.getAgentTarget(
          request.publicPort,
          acquired.profile.ownerSessionId
        ).catch(() => null);
        if (primaryTarget?.targetId) {
          this.control.setSessionTarget(acquired.profile.ownerSessionId, primaryTarget.targetId);
        }
      }
      const shouldAllocateTab = !acquired.claims.targetId && (
        request.allocateTab === true ||
        (acquired.profile.ownerSessionId !== request.sessionId && request.allowSharedProfile === true)
      );
      if (shouldAllocateTab) {
        const allocatedTargetId = await this.gateway.allocateSessionTab(
          request.publicPort,
          request.sessionId
        ).catch(() => null);
        if (allocatedTargetId) {
          acquired = this.control.bindAllocatedTarget(
            request.sessionId,
            request.daemonInstanceId,
            allocatedTargetId
          );
        }
      }
      if (acquired.claims.targetId) {
        this.gateway.assignSessionTarget(
          request.publicPort,
          request.sessionId,
          acquired.claims.targetId
        );
      }
      const connectionActive = this.gateway.hasActiveAgentConnection(
        request.publicPort,
        request.sessionId,
        request.daemonInstanceId
      );
      if (!connectionActive) {
        this.beginDriverReconnectForSession(
          acquired.profile,
          request.sessionId,
          request.daemonInstanceId,
          "driver-connect-pending"
        );
      }
      return {
        ok: true,
        ticket: acquired.ticket,
        claims: acquired.claims,
        profile: acquired.profile,
        connectionActive,
        agentActivity: this.gateway.getAgentActivity(
          request.publicPort,
          request.sessionId,
          request.daemonInstanceId
        ),
        webSocketUrl: `ws://127.0.0.1:${request.publicPort}/devtools/browser/gateway?ticket=${encodeURIComponent(acquired.ticket)}`
      };
    }
    if (request.action === "prepare-daemon-restart") {
      return { ok: true, restartNonce: this.control.prepareDaemonRestart(request.sessionId, request.daemonInstanceId) };
    }
    if (request.action === "reconnect-failed") {
      await this.expireDriverReconnect(request.sessionId, request.daemonInstanceId, "driver-retry-exhausted");
      return { ok: true };
    }
    if (request.action === "control") {
      return this.withSessionControlLock(request.sessionId, () => this.handleSessionControl(request));
    }
    if (request.action === "raw-cdp") {
      const result = await this.gateway.callRaw(request);
      return { ok: true, result };
    }
    if (request.action === "device-emulation") {
      return this.withSessionControlLock(request.sessionId, async () => {
        const result = await this.gateway.controlDeviceEmulation(request);
        return {
          ok: true,
          command: request.command,
          active: Boolean(
            request.command === "emulate"
              ? result
              : request.command === "status"
                ? result
                : false
          ),
          deviceEmulation: result
        };
      });
    }
    if (request.action === "load-unpacked-extension") {
      const extension = validateUnpackedExtensionPath(request.extensionPath);
      const result = await this.gateway.loadUnpackedExtension({
        publicPort: request.publicPort,
        sessionId: request.sessionId,
        daemonInstanceId: request.daemonInstanceId,
        extensionPath: extension.path,
        extensionVersion: extension.version
      });
      return {
        ok: true,
        result,
        extension: {
          path: extension.path,
          name: extension.name,
          version: extension.version,
          manifestVersion: extension.manifestVersion
        }
      };
    }
    if (request.action === "trigger-extension-action") {
      const result = await this.gateway.triggerExtensionAction(request);
      return {
        ok: true,
        result
      };
    }
    if (request.action === "shutdown") {
      if (request.expectedPid !== undefined && request.expectedPid !== process.pid) {
        return { ok: false, error_code: "GATEWAY_OWNER_CHANGED", message: "Gateway 已由新进程接管" };
      }
      this.shutdownRequested = true;
      setImmediate(() => void this.stop().finally(() => process.exit(0)));
      return { ok: true };
    }
    return { ok: false, error_code: "GATEWAY_UNKNOWN_ACTION", message: "未知 Gateway 操作" };
  }

  private async handleSessionControl(
    request: Extract<GatewayControlRequest, { action: "control" }>
  ): Promise<GatewayControlResponse> {
    const sessionProfile = this.control.getProfileForSession(request.sessionId);
    const wasAgentControlled = Boolean(
      sessionProfile?.sessionStatus === "active" && sessionProfile.ownership === "agent"
    );
    const allProfileSessionIds = sessionProfile
      ? collectProfileMembers(sessionProfile).map((member) => member.sessionId)
      : [request.sessionId];
    const targetSessionIds = request.command === "takeover" || request.allSessions === true
      ? allProfileSessionIds
      : [request.sessionId];
    const preserveDeviceEmulation = Boolean(
      request.command === "takeover" &&
      request.preserveDeviceEmulation === true &&
      wasAgentControlled &&
      sessionProfile &&
      this.gateway.prepareDeviceEmulationUserHandoff(
        sessionProfile.publicPort,
        request.sessionId
      )
    );
    const quiescedSessionIds: string[] = [];
    let forcedAgentDisconnects = 0;
    if (request.command === "takeover" && wasAgentControlled && sessionProfile) {
      // 先在 Gateway 执行面封锁所有活跃 Session 的新命令，再等已发往 Chrome 的命令收敛。
      // Profile 级用户接管暂停全部活跃标签页 Session，确保不会和用户并发操作。
      for (const sid of targetSessionIds) {
        const quiesced = await this.gateway.quiesceAgentSession(
          sessionProfile.publicPort,
          sid,
          this.agentCommandQuiesceTimeoutMs
        );
        quiescedSessionIds.push(sid);
        if (!quiesced) {
          forcedAgentDisconnects += this.gateway.disconnectAgentSession(
            sessionProfile.publicPort,
            sid,
            "AGENT_TAKEOVER_QUIESCE_TIMEOUT"
          );
        }
      }
    }
    if (
      request.command !== "return" &&
      sessionProfile?.sessionStatus === "active" &&
      sessionProfile.ownership === "agent"
    ) {
      for (const sid of targetSessionIds) {
        if (preserveDeviceEmulation && sid === request.sessionId) continue;
        await this.gateway.clearDeviceEmulationForSession(
          sessionProfile.publicPort,
          sid
        );
      }
    }
    let profile: GatewayProfileBinding;
    try {
      profile = request.command === "takeover"
        ? this.control.delegateToUser(request.sessionId, "user_takeover", request.pendingUserAction)
        : request.command === "complete"
          ? this.control.delegateToUser(request.sessionId, "agent_complete")
          : request.command === "return"
            ? this.control.returnToAgent(request.sessionId)
            : this.control.stopSession(request.sessionId, { allSessions: request.allSessions === true });
    } catch (error) {
      if (preserveDeviceEmulation && sessionProfile) {
        this.gateway.cancelDeviceEmulationUserHandoff(
          sessionProfile.publicPort,
          request.sessionId
        );
      }
      if (quiescedSessionIds.length > 0 && sessionProfile) {
        for (const sid of quiescedSessionIds) {
          this.gateway.cancelAgentQuiesce(sessionProfile.publicPort, sid);
        }
      }
      throw error;
    }
    for (const sid of targetSessionIds) {
      this.cancelDriverReconnect(sid);
    }
    if ((request.command === "stop" || request.command === "complete") && sessionProfile) {
      for (const sid of targetSessionIds) {
        this.gateway.disconnectAgentSession(sessionProfile.publicPort, sid, "AGENT_TASK_STOPPED");
        this.gateway.clearAgentTarget(sessionProfile.publicPort, sid);
      }
    } else if (profile.sessionStatus === "stopped" && sessionProfile) {
      for (const sid of allProfileSessionIds) {
        this.gateway.clearAgentTarget(sessionProfile.publicPort, sid);
      }
    } else if (request.command === "return") {
      for (const member of collectProfileMembers(profile)) {
        if (this.gateway.hasActiveAgentConnection(
          profile.publicPort,
          member.sessionId,
          member.daemonInstanceId
        )) {
          profile = this.control.markAgentConnected(member.sessionId, member.daemonInstanceId);
        } else {
          this.beginDriverReconnectForSession(
            profile,
            member.sessionId,
            member.daemonInstanceId,
            "control-return"
          );
        }
      }
    }

    let revealedTarget = null;
    let revealError: string | null = null;
    let profileFocused = false;
    let focusSkipped: string | null = null;
    let revealAttempted = false;
    if (
      request.command === "takeover" &&
      request.revealAgentTarget === true &&
      wasAgentControlled &&
      sessionProfile
    ) {
      revealAttempted = true;
      try {
        // delegateToUser has already revoked the Agent connection. The trusted
        // activation is pinned to that exact user-owned control generation, and
        // this whole transition is serialized against resume/stop for the Session.
        await this.withHandoffRevealDeadline(async (signal, deadlineAt) => {
          const activationTimeoutMs = Math.max(1, Math.min(1_500, deadlineAt - Date.now()));
          revealedTarget = await this.gateway.activateDelegatedAgentTarget(
            sessionProfile.publicPort,
            request.sessionId,
            profile.controlGeneration,
            activationTimeoutMs,
            preserveDeviceEmulation
          );
          signal.throwIfAborted();
          const focusResult = await this.focusGatewayProfile(profile, signal);
          profileFocused = focusResult.focused;
          focusSkipped = focusResult.skippedReason ?? null;
        });
      } catch (error) {
        // The takeover is already effective and must never be rolled back merely
        // because the target disappeared or the OS could not raise the exact window.
        revealError = error instanceof Error ? error.message : String(error || "显示 Agent 标签页失败");
      }
    }
    return {
      ok: true,
      profile,
      forcedAgentDisconnects,
      ...(request.revealAgentTarget === true ? {
        handoffTransitioned: wasAgentControlled,
        deviceEmulationPreserved: preserveDeviceEmulation,
        revealAttempted,
        revealedTarget,
        profileFocused,
        ...(focusSkipped ? { focusSkipped } : {}),
        revealError
      } : {})
    };
  }

  private handleAgentConnectionChange(
    publicPort: number,
    active: boolean,
    sessionId: string,
    daemonInstanceId: string
  ): void {
    const profile = this.control.getProfile(publicPort);
    if (!profile) return;
    const isPrimary = profile.ownerSessionId === sessionId && profile.daemonInstanceId === daemonInstanceId;
    const secondary = profile.sessions?.[sessionId];
    const isSecondary = Boolean(secondary && secondary.daemonInstanceId === daemonInstanceId);
    if (!isPrimary && !isSecondary) {
      return;
    }
    if (profile.sessionStatus !== "active" || profile.ownership !== "agent") {
      this.publishControlEvent({
        type: "connection-updated",
        profile,
        reason: active ? "agent-connected" : "agent-disconnected"
      });
      return;
    }
    const previousDriverState = isPrimary ? profile.driverState : secondary?.driverState;
    if (active) {
      const recoveredFromDisconnect = previousDriverState === "reconnecting";
      this.cancelDriverReconnect(sessionId);
      try {
        const connected = this.control.markAgentConnected(sessionId, daemonInstanceId);
        if (recoveredFromDisconnect && isPrimary) {
          this.driverLifecycle.connected(connected);
        }
        this.publishControlEvent({
          type: "connection-updated",
          profile: connected,
          reason: "agent-connected"
        });
      } catch {
        // The connection lost the ownership race; its next command will be rejected.
      }
      return;
    }
    if (this.gateway.hasActiveAgentConnection(publicPort, sessionId, daemonInstanceId)) {
      return;
    }
    this.beginDriverReconnectForSession(profile, sessionId, daemonInstanceId, "agent-disconnected");
    const reconnecting = this.control.getProfile(publicPort);
    if (reconnecting) {
      this.publishControlEvent({
        type: "connection-updated",
        profile: reconnecting,
        reason: "agent-disconnected"
      });
    }
  }

  private beginDriverReconnectForSession(
    profile: GatewayProfileBinding,
    sessionId: string,
    daemonInstanceId: string,
    reason: string
  ): void {
    if (
      !sessionId ||
      !daemonInstanceId ||
      profile.sessionStatus !== "active" ||
      profile.ownership !== "agent"
    ) {
      return;
    }
    const existing = this.driverReconnectTimers.get(sessionId);
    if (existing?.daemonInstanceId === daemonInstanceId && existing.publicPort === profile.publicPort) {
      return;
    }
    if (existing) {
      clearTimeout(existing.timer);
      this.driverReconnectTimers.delete(sessionId);
    }
    const reconnectDeadlineAt = new Date(Date.now() + this.driverReconnectGraceMs).toISOString();
    let reconnecting: GatewayProfileBinding;
    try {
      reconnecting = this.control.markAgentReconnecting(
        sessionId,
        reconnectDeadlineAt,
        reason,
        reason === "driver-connect-pending" ? "connecting" : "reconnecting"
      );
    } catch {
      return;
    }
    if (reconnecting.ownerSessionId === sessionId && reconnecting.driverState === "reconnecting") {
      this.driverLifecycle.reconnecting(reconnecting, reconnectDeadlineAt);
    }
    // close() has already cleared the deadlines and then drops the driver sockets
    // itself. A deadline armed by that disconnect would outlive the daemon and
    // retire the Session it no longer owns.
    if (this.shutdownRequested) return;
    const timer = setTimeout(() => {
      void this.expireDriverReconnect(sessionId, daemonInstanceId, "driver-reconnect-timeout");
    }, this.driverReconnectGraceMs);
    timer.unref?.();
    this.driverReconnectTimers.set(sessionId, {
      publicPort: profile.publicPort,
      sessionId,
      daemonInstanceId,
      timer
    });
  }

  private cancelDriverReconnect(sessionId: string): void {
    const reconnect = this.driverReconnectTimers.get(sessionId);
    if (!reconnect) return;
    clearTimeout(reconnect.timer);
    this.driverReconnectTimers.delete(sessionId);
  }

  private cancelDriverReconnectForPort(publicPort: number): void {
    for (const reconnect of [...this.driverReconnectTimers.values()]) {
      if (reconnect.publicPort === publicPort) this.cancelDriverReconnect(reconnect.sessionId);
    }
  }

  private async expireDriverReconnect(
    sessionId: string,
    daemonInstanceId: string,
    reason: string
  ): Promise<void> {
    await this.withSessionControlLock(sessionId, async () => {
      const profile = this.control.getProfileForSession(sessionId);
      const memberDaemonId = profile?.ownerSessionId === sessionId
        ? profile.daemonInstanceId
        : profile?.sessions?.[sessionId]?.daemonInstanceId;
      if (
        !profile ||
        memberDaemonId !== daemonInstanceId ||
        profile.sessionStatus !== "active" ||
        profile.ownership !== "agent"
      ) {
        this.cancelDriverReconnect(sessionId);
        return;
      }
      if (this.gateway.hasActiveAgentConnection(profile.publicPort, sessionId, daemonInstanceId)) {
        this.cancelDriverReconnect(sessionId);
        this.control.markAgentConnected(sessionId, daemonInstanceId);
        return;
      }

      this.cancelDriverReconnect(sessionId);
      const wasPrimary = profile.ownerSessionId === sessionId;
      const stopped = this.control.stopSession(sessionId);
      this.gateway.clearAgentTarget(profile.publicPort, sessionId);
      if (wasPrimary) {
        this.driverLifecycle.sessionStopped(profile, "reconnect-exhausted");
      }
      this.publishControlEvent({
        type: "connection-updated",
        profile: stopped,
        reason
      });
    });
  }

  private async stopAgentSessionIfAccessDisabled(publicPort: number): Promise<string | null> {
    if (!this.managedProfiles.get(publicPort)?.agentAccessDisabled) return null;
    const profile = this.control.getProfile(publicPort);
    const sessionId = profile?.ownerSessionId;
    if (!profile || !sessionId || profile.sessionStatus !== "active") return null;
    await this.withSessionControlLock(sessionId, async () => {
      const current = this.control.getProfile(publicPort);
      if (
        !current ||
        current.ownerSessionId !== sessionId ||
        current.sessionStatus !== "active"
      ) {
        return;
      }
      await this.handleSessionControl({
        action: "control",
        sessionId,
        command: "stop",
        allSessions: true
      });
      this.driverLifecycle.sessionStopped(current, "agent-access-disabled");
    });
    return sessionId;
  }

  private async focusGatewayProfile(
    profile: GatewayProfileBinding,
    signal?: AbortSignal
  ): Promise<{ focused: boolean; skippedReason?: string }> {
    signal?.throwIfAborted();
    if (!this.hasCustomFocusProfileWindow && !isWindowFocusSupported(this.platform)) {
      return { focused: false, skippedReason: "linux_window_focus_unavailable" };
    }
    if (!profile.chromePid) {
      throw new Error("Gateway 没有记录这个 Chrome Profile 的进程，无法精确带到台前");
    }
    const focused = await this.focusProfileWindow([profile.chromePid], signal);
    if (!focused) {
      if (!isWindowFocusSupported(this.platform)) {
        return { focused: false, skippedReason: "linux_window_focus_unavailable" };
      }
      throw new Error(`${this.platform === "win32" ? "Windows" : "macOS"} 没有确认目标 Chrome Profile 已到台前`);
    }
    return { focused: true };
  }

  private async withHandoffRevealDeadline<T>(
    operation: (signal: AbortSignal, deadlineAt: number) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const deadlineAt = Date.now() + this.handoffRevealDeadlineMs;
    const timeoutError = new Error(
      `自动显示 Agent 标签页超过 ${this.handoffRevealDeadlineMs}ms 截止时间`
    );
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason || timeoutError), { once: true });
    });
    const timer = setTimeout(() => controller.abort(timeoutError), this.handoffRevealDeadlineMs);
    timer.unref?.();
    try {
      return await Promise.race([operation(controller.signal, deadlineAt), aborted]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async withSessionControlLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.sessionControlQueues.get(sessionId) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.sessionControlQueues.set(sessionId, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionControlQueues.get(sessionId) === tail) {
        this.sessionControlQueues.delete(sessionId);
      }
    }
  }

  private recordShutdownGeneration(): void {
    try {
      writeFileSync(
        browserGatewayShutdownGenerationPath(this.homeDir),
        `${readBrowserGatewayShutdownGeneration(this.homeDir) + 1}\n`,
        { mode: 0o600 }
      );
    } catch {
      // Best effort: without the marker a late starter behaves as before.
    }
  }

  private assertStartNotSuperseded(): void {
    if (this.expectedShutdownGeneration === undefined) return;
    if (readBrowserGatewayShutdownGeneration(this.homeDir) === this.expectedShutdownGeneration) return;
    throw Object.assign(new Error("ProfilePilot Gateway 已在本次启动请求之后被关闭，不再接管"), {
      code: GATEWAY_START_SUPERSEDED
    });
  }

  private acquireDaemonLock(): void {
    // Usually decided here, so a superseded starter never touches the lock.
    this.assertStartNotSuperseded();
    // Keep this inode stable. SQLite releases the OS writer lock even on a crash.
    // The directory/PID pair remains visible to pre-upgrade daemons and CLI readers.
    const ownership = new DatabaseSync(path.join(this.root, "ownership.sqlite"));
    const marker = path.join(this.lockPath, "sqlite-owner");
    try {
      ownership.exec("BEGIN IMMEDIATE");
      // The previous owner records its shutdown before releasing this lock.
      this.assertStartNotSuperseded();
      try {
        mkdirSync(this.lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // Legacy owners only use the PID file. A marked directory belongs to
        // this protocol, so the kernel lock is authoritative even after PID reuse.
        if (!existsSync(marker)) {
          const pid = readPid(this.pidPath);
          if (pid && isProcessAlive(pid)) throw new Error(`ProfilePilot Gateway 已运行（PID ${pid}）`);
          if (!pid && Date.now() - statSync(this.lockPath).mtimeMs < 1000) {
            throw new Error("ProfilePilot Gateway 正在启动");
          }
        }
        // Adopt the stale directory in place so legacy starters still see a lock.
      }
      writeFileSync(marker, "", { mode: 0o600 });
      writeFileSync(this.pidPath, `${process.pid}\n`, { mode: 0o600 });
      this.ownership = ownership;
    } catch (error) {
      ownership.close();
      throw error;
    }
  }

  private loadManagedProfiles(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.managedProfilesPath, "utf8"));
      if (!Array.isArray(parsed?.profiles)) return;
      for (const candidate of parsed.profiles) {
        const publicPort = Number(candidate?.publicPort);
        const profileId = typeof candidate?.profileId === "string" ? candidate.profileId.trim() : "";
        const profileName = typeof candidate?.profileName === "string" ? candidate.profileName.trim() : "";
        if (Number.isInteger(publicPort) && publicPort >= 1024 && publicPort <= 65535 && profileId && profileName) {
          this.managedProfiles.set(publicPort, {
            profileId,
            profileName,
            agentAccessDisabled: candidate?.agentAccessDisabled === true,
            ...(Number.isInteger(candidate?.electronCdpPort) && candidate.electronCdpPort >= 1024 && candidate.electronCdpPort <= 65535
              ? { electronCdpPort: candidate.electronCdpPort } : {})
          });
        }
      }
    } catch {
      // First run or a recoverable catalog corruption.
    }
  }

  private async attachElectron(request: Extract<GatewayControlRequest, { action: "attach-electron" }>): Promise<GatewayControlResponse> {
    const { publicPort, backendPort, profileId, profileName } = request;
    if (![publicPort, backendPort].every(port => Number.isInteger(port) && port >= 1024 && port <= 65535)
      || publicPort === backendPort || !/^local-app:[a-f0-9-]{36}$/i.test(profileId) || !profileName?.trim()) {
      throw new Error("Electron Agent 连接配置无效；Agent 端口必须与应用调试端口不同。");
    }
    for (const [port, managed] of this.managedProfiles) {
      if ((port === publicPort && (managed.profileId !== profileId || managed.electronCdpPort !== backendPort))
        || (port !== publicPort && (managed.profileId === profileId || managed.electronCdpPort === backendPort))
        || port === backendPort || managed.electronCdpPort === publicPort) {
        throw new BrowserGatewayControlError("PROFILE_LEASE_CONFLICT", "应用或端口已有 Gateway 绑定，请先解除原连接。");
      }
    }
    if (this.gateway.registeredPorts().includes(publicPort)) {
      const current = this.control.getProfile(publicPort);
      if (current?.profileId !== profileId) throw new BrowserGatewayControlError("PROFILE_LEASE_CONFLICT", "Agent 端口已被其他应用使用。");
      return { ok: true, alreadyRunning: true, profile: current };
    }
    const transport = await ElectronCdpTransport.connect(backendPort);
    try {
      const chromePid = await transport.browserPid();
      // A new application lifetime never revives the previous Agent's ownership.
      this.control.unregisterProfile(publicPort);
      this.control.registerProfile({ profileId, profileName, publicPort, chromePid });
      await this.gateway.registerBackend({ publicPort, backend: transport, kind: "electron" });
      this.managedProfiles.set(publicPort, { profileId, profileName, agentAccessDisabled: false, electronCdpPort: backendPort });
      this.persistManagedProfiles();
      return { ok: true, profile: this.control.getProfile(publicPort) };
    } catch (error) {
      transport.close(); this.control.unregisterProfile(publicPort); throw error;
    }
  }

  private persistManagedProfiles(): void {
    const temporary = `${this.managedProfilesPath}.${process.pid}.${Date.now()}.tmp`;
    const profiles = [...this.managedProfiles.entries()]
      .sort(([a], [b]) => a - b)
      .map(([publicPort, profile]) => ({ publicPort, ...profile }));
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`, { mode: 0o600 });
      require("node:fs").renameSync(temporary, this.managedProfilesPath);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private cleanupFiles(): void {
    if (!this.ownership) return;
    try {
      if (readPid(this.pidPath) === process.pid) {
        rmSync(this.pidPath, { force: true });
        rmSync(this.lockPath, { recursive: true, force: true });
      }
    } finally {
      this.ownership.close();
      this.ownership = undefined;
    }
  }
}

function writeControlResponse(socket: Socket, response: GatewayControlResponse): void {
  socket.end(`${JSON.stringify(response)}\n`);
}

function errorResponse(error: unknown): GatewayControlResponse {
  if (error instanceof BrowserGatewayControlError) {
    return { ok: false, error_code: error.code, message: error.message, hard_stop: true };
  }
  const candidate = error as { code?: unknown; message?: unknown } | null;
  return {
    ok: false,
    error_code: typeof candidate?.code === "string" ? candidate.code : "GATEWAY_ERROR",
    message: typeof candidate?.message === "string" ? candidate.message : String(error || "Gateway error")
  };
}

function collectProfileMembers(
  profile: GatewayProfileBinding
): Array<{ sessionId: string; daemonInstanceId: string }> {
  const members = new Map<string, { sessionId: string; daemonInstanceId: string }>();
  if (profile.sessionStatus !== "active") return [];
  if (profile.ownerSessionId && profile.daemonInstanceId) {
    members.set(profile.ownerSessionId, {
      sessionId: profile.ownerSessionId,
      daemonInstanceId: profile.daemonInstanceId
    });
  }
  if (profile.sessions) {
    for (const entry of Object.values(profile.sessions)) {
      if (entry.sessionId && entry.daemonInstanceId) {
        members.set(entry.sessionId, {
          sessionId: entry.sessionId,
          daemonInstanceId: entry.daemonInstanceId
        });
      }
    }
  }
  return [...members.values()];
}

const FORBIDDEN_EXECUTABLE_EXTENSIONS = new Set([
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".vbs",
  ".vbe",
  ".js",
  ".cjs",
  ".mjs",
  ".jse",
  ".wsf",
  ".wsh",
  ".hta",
  ".sh",
  ".bash",
  ".zsh",
  ".py",
  ".pl",
  ".rb",
  ".jar",
  ".scr",
  ".pif",
  ".com",
  ".msi",
  ".dll"
]);

const FORBIDDEN_INTERPRETER_BASENAMES = new Set([
  "cmd",
  "powershell",
  "pwsh",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "wscript",
  "cscript",
  "mshta",
  "rundll32",
  "regsvr32",
  "osascript",
  "open",
  "start",
  "explorer",
  "xdg-open",
  "python",
  "python3",
  "perl",
  "ruby",
  "php",
  "java",
  "javaw",
  "curl",
  "wget",
  "nc",
  "ncat",
  "socat",
  "busybox",
  "env",
  "nohup"
]);

const ALLOWED_BROWSER_BASENAME_PATTERN = /^(?:google[- ]chrome|chromium|chrome|msedge|microsoft[- ]edge|brave(?:[- ]browser)?|vivaldi|arc|opera|thorium|helium|(?:naver[- ])?whale|headless[_-]shell|chrome[- ]headless[- ]shell|ungoogled[- ]chromium)(?:[- ](?:stable|beta|dev|canary|nightly|unstable|for[- ]testing|browser))?$/i;

export interface ValidateBrowserExecutableOptions {
  allowTestExecutable?: boolean;
  platform?: NodeJS.Platform;
  checkFilesystem?: boolean;
}

export function validateBrowserLaunchExecutable(
  executable: string,
  options: ValidateBrowserExecutableOptions = {}
): string {
  const platform = options.platform || process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  if (typeof executable !== "string" || !executable.trim() || executable.includes("\0")) {
    throw new BrowserGatewayControlError("GATEWAY_INVALID_EXECUTABLE", "浏览器可执行文件路径不能为空");
  }
  const trimmed = executable.trim();
  const isRootlessWinDriveRelative = platform === "win32" && /^\\[^\\]/.test(trimmed);
  if (!pathImpl.isAbsolute(trimmed) || isRootlessWinDriveRelative) {
    throw new BrowserGatewayControlError(
      "GATEWAY_INVALID_EXECUTABLE",
      `浏览器可执行文件必须使用绝对路径：${trimmed}`
    );
  }
  const allowTestExecutable = options.allowTestExecutable === true ||
    process.env.PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE === "1";
  const base = pathImpl.basename(trimmed);
  const ext = pathImpl.extname(base).toLowerCase();
  const isAllowedTestScript = allowTestExecutable && (ext === ".js" || ext === ".mjs" || ext === ".cjs");
  if (!base || (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(ext) && !isAllowedTestScript)) {
    throw new BrowserGatewayControlError(
      "GATEWAY_INVALID_EXECUTABLE",
      `禁止将脚本或解释器作为浏览器启动：${base || trimmed}`
    );
  }
  const stem = (ext === ".exe" ? base.slice(0, -4) : base).trim().toLowerCase();
  if (!stem || FORBIDDEN_INTERPRETER_BASENAMES.has(stem)) {
    throw new BrowserGatewayControlError(
      "GATEWAY_INVALID_EXECUTABLE",
      `禁止将系统解释器或命令壳作为浏览器启动：${base}`
    );
  }

  const isAllowedTestBinary = allowTestExecutable && (
    stem === "node" ||
    stem === "electron" ||
    isAllowedTestScript ||
    path.resolve(trimmed) === path.resolve(process.execPath)
  );
  if (!ALLOWED_BROWSER_BASENAME_PATTERN.test(stem) && !isAllowedTestBinary) {
    throw new BrowserGatewayControlError(
      "GATEWAY_INVALID_EXECUTABLE",
      `不受信任的浏览器可执行文件：${base}`
    );
  }

  if (options.checkFilesystem !== false) {
    let stat;
    try {
      stat = statSync(trimmed);
    } catch {
      throw new BrowserGatewayControlError(
        "GATEWAY_INVALID_EXECUTABLE",
        `浏览器可执行文件不存在：${trimmed}`
      );
    }
    if (!stat.isFile()) {
      throw new BrowserGatewayControlError(
        "GATEWAY_INVALID_EXECUTABLE",
        `浏览器可执行文件路径不是文件：${trimmed}`
      );
    }
    if (platform !== "win32") {
      try {
        accessSync(trimmed, fsConstants.X_OK);
      } catch {
        throw new BrowserGatewayControlError(
          "GATEWAY_INVALID_EXECUTABLE",
          `浏览器可执行文件缺少执行权限：${trimmed}`
        );
      }
    }
  }
  return trimmed;
}

function loadOrCreateSecret(filePath: string): string {
  try {
    const value = readFileSync(filePath, "utf8").trim();
    if (value) {
      if (process.platform !== "win32") {
        try {
          chmodSync(filePath, 0o600);
        } catch {
          // Best effort on filesystems without POSIX permissions.
        }
      }
      return value;
    }
  } catch {
    // Create atomically below.
  }
  const secret = randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${secret}\n`, { mode: 0o600 });
  try {
    // link publishes complete bytes only if no concurrent starter won first.
    linkSync(temporary, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = readFileSync(filePath, "utf8").trim();
    if (!existing) throw new Error("Gateway 令牌文件为空，请检查本地 Gateway 数据目录。");
    return existing;
  } finally {
    rmSync(temporary, { force: true });
  }
  return secret;
}

function readPid(filePath: string): number | null {
  try {
    const pid = Number(readFileSync(filePath, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

if (require.main === module) {
  const requestedGeneration = process.env[BROWSER_GATEWAY_START_GENERATION_ENV]?.trim();
  // It describes this start only; browsers and drivers launched later must not inherit it.
  delete process.env[BROWSER_GATEWAY_START_GENERATION_ENV];
  const daemon = new BrowserGatewayDaemon(undefined, {
    expectedShutdownGeneration: requestedGeneration && /^\d+$/.test(requestedGeneration) ? Number(requestedGeneration) : undefined
  });
  const shutdown = (): void => {
    void daemon.stop().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  void daemon.start().catch((error) => {
    // Not a failure: the Gateway this starter was meant for has since been closed.
    if ((error as NodeJS.ErrnoException)?.code === GATEWAY_START_SUPERSEDED) process.exit(0);
    process.stderr.write(`[ProfilePilot Gateway] ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
