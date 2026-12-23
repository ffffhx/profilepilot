import { randomBytes, timingSafeEqual } from "node:crypto";
import { RUNNING_CONTROL_BUILD } from "./runtime-identity";
import { writeControlTrace } from "./control-trace";
import { controlRecovery, parseControlRecovery, type ControlRecovery } from "../shared/control-recovery";
import { promises as fs } from "node:fs";
import net from "node:net";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import type { AppState, PublicProfile, StoredProfile } from "../shared/types";
import type { NativeBrowserState } from "../shared/browser-connection";
import { extensionOnlyNativeProfiles } from "../shared/native-extension-only";
import type { ProfileManager } from "./profile-manager";
import { normalizeCdpPortInput } from "./cdp-client";
import { ProfileManagerError } from "./profile-manager-error";
import { writeDiagnosticLog } from "./diagnostic-log";
import type { TaskService } from "./tasks/service";
import { executeTaskManagementCommand, parseTaskManagementCommand } from "./tasks/management";
import { executePhoneCommand } from "./phones/management";
import { WirelessFailure } from "./phones/wireless-diagnostics";
import type { PhonesService } from "./phones/service";
import type { DesktopService } from "./desktop/service";
import type { GpuiService } from "./gpui/service";
import type { LocalAppsService } from "./local-apps/service";
import type { SkydiveService } from "./skydive/service";
import { executeLocalAppManagementCommand } from "./local-apps/management";
import {
  PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS,
  PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES,
  PROFILEPILOT_FOLLOW_MAX_REQUEST_BYTES,
  PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES,
  PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES,
  PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
  profilePilotManagementRoot,
  profilePilotManagementSecretPath,
  profilePilotManagementServerTimeoutMs,
  profilePilotManagementSocketPath,
  type ProfilePilotManagementCommand,
  type ProfilePilotManagementRequest,
  type ProfilePilotManagementResponse
} from "./profilepilot-management-protocol";

const REQUEST_TIMEOUT_MS = PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS;
const CLOSE_TIMEOUT_MS = 2_000;

type ManagementProfileManager = Pick<
  ProfileManager,
  "getState" | "setDefaultProfile" | "createProfile" | "renameProfile" | "configureProfileBrowser" | "launchProfile" | "launchProfileWithCdp" | "closeProfile" | "deleteProfile"
> & Partial<Pick<ProfileManager, "syncAccount">>;

export interface ProfilePilotManagementServerOptions {
  profileManager: ManagementProfileManager;
  getTaskService?: () => TaskService | undefined;
  /** Live extension connections; lets profile.list show connected system profiles missing from disk. */
  getNativeBrowserStates?: () => NativeBrowserState[];
  getPhoneService?: () => PhonesService | undefined;
  getDesktopService?: () => DesktopService | undefined;
  getGpuiService?: () => GpuiService | undefined;
  getLocalAppsService?: () => LocalAppsService | undefined;
  getSkydiveService?: () => SkydiveService | undefined;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  appVersion?: string;
  appLifecycle?: { status(): Record<string, unknown>; request(method: "quit" | "restart"): void };
  onMutation?: () => void;
}

export interface ProfilePilotManagementServerHandle {
  socketPath: string;
  close(): Promise<void>;
}

export async function startProfilePilotManagementServer(
  options: ProfilePilotManagementServerOptions
): Promise<ProfilePilotManagementServerHandle> {
  const env = options.env || process.env;
  const homeDir = options.homeDir || resolveProfilePilotHomeDir(undefined, env);
  const requestTimeoutMs = Number.isFinite(options.requestTimeoutMs) && Number(options.requestTimeoutMs) > 0
    ? Math.floor(Number(options.requestTimeoutMs))
    : REQUEST_TIMEOUT_MS;
  const root = profilePilotManagementRoot(homeDir, env);
  const socketPath = profilePilotManagementSocketPath(homeDir, env);
  const token = await ensureManagementSecret(homeDir, env);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.chmod(root, 0o700).catch(() => undefined);
  if (process.platform !== "win32") {
    await fs.rm(socketPath, { force: true });
  }

  const sockets = new Set<net.Socket>();
  let closing: Promise<void> | undefined;
  let accepting = true;
  const server = net.createServer((socket) => {
    if (!accepting) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // CLI callers can detach while an awaited browser operation is finishing.
    // A reset connection must not turn into an uncaught desktop error.
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(requestTimeoutMs, () => socket.destroy());
    let buffer = "";
    let handled = false;
    socket.on("data", (chunk: string) => {
      if (!accepting) { socket.destroy(); return; }
      if (handled) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > PROFILEPILOT_FOLLOW_MAX_REQUEST_BYTES) {
        handled = true;
        writeResponse(socket, errorResponse("unknown", "MANAGEMENT_REQUEST_TOO_LARGE", "管理请求超过大小限制。"));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      const line = buffer.slice(0, newline).trim();
      let maxResponseBytes = PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES;
      try {
        const { command } = JSON.parse(line);
        const follow = command?.action === "phone" && command.method === "follow-command";
        if (!follow && Buffer.byteLength(line, "utf8") > PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES) {
          writeResponse(socket, errorResponse("unknown", "MANAGEMENT_REQUEST_TOO_LARGE", "管理请求超过大小限制。")); return;
        }
        const serverTimeoutMs = profilePilotManagementServerTimeoutMs(command, requestTimeoutMs);
        if (serverTimeoutMs > requestTimeoutMs) socket.setTimeout(serverTimeoutMs);
        if (command?.action === "phone" && ["action", "wrapper-action", "camera-command", "camera-sources", "package-info", "packages", "diagnose", "follow-command"].includes(command.method)) maxResponseBytes = PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES;
        if (command?.action === "phone" && (command.method === "basic-action" || command.method === "action" && String((command.params as { id?: string })?.id || "").startsWith("iphone-"))) maxResponseBytes = PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES;
        if (command?.action === "desktop") maxResponseBytes = 4 * 1024 * 1024;
        if (command?.action === "gpui") maxResponseBytes = 33 * 1024 * 1024;
      } catch { /* handleRequestLine returns the normal invalid-request error */ }
      void handleRequestLine(line, token, options)
        .then((response) => writeResponse(socket, response, maxResponseBytes))
        .catch((error) => writeResponse(socket, responseFromError("unknown", error)));
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });
  if (process.platform !== "win32") {
    await fs.chmod(socketPath, 0o600).catch(() => undefined);
  }

  return {
    socketPath,
    close: () => {
      if (closing) return closing;
      accepting = false;
      closing = new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: NodeJS.ErrnoException | null): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        };
        const timer = setTimeout(() => finish(Object.assign(
          new Error("管理服务关闭超时；已断开客户端，未确认监听器完成关闭。"),
          { code: "MANAGEMENT_CLOSE_TIMEOUT" }
        )), CLOSE_TIMEOUT_MS);
        try { server.close(finish); }
        catch (error) { finish(error as NodeJS.ErrnoException); }
        // net.Server.close only stops accepting. Existing clients (including
        // incomplete requests whose traffic resets the idle timeout) otherwise
        // keep shutdown pending indefinitely on both named pipes and Unix sockets.
        for (const socket of sockets) socket.destroy();
      }).then(async () => {
        if (process.platform !== "win32") await fs.rm(socketPath, { force: true });
      });
      return closing;
    }
  };
}

export async function executeProfilePilotManagementCommand(
  command: ProfilePilotManagementCommand,
  options: Pick<ProfilePilotManagementServerOptions, "profileManager" | "appVersion" | "appLifecycle" | "onMutation" | "getTaskService" | "getNativeBrowserStates" | "getPhoneService" | "getDesktopService" | "getLocalAppsService" | "getGpuiService" | "getSkydiveService">
): Promise<unknown> {
  if (typeof command?.action !== "string") throw new ProfileManagerError("管理请求缺少 command。", "MANAGEMENT_COMMAND_REQUIRED");
  if (command.action === "app") {
    if (!["status", "quit", "restart"].includes(command.method)) throw new ProfileManagerError("不支持的应用命令。", "APP_COMMAND_INVALID");
    if (!options.appLifecycle) throw new ProfileManagerError("当前应用未提供退出/重启接口，请先正常退出旧版并重新启动。", "APP_LIFECYCLE_UNAVAILABLE");
    const status = {pid: process.pid, ...options.appLifecycle.status()};
    if (command.method === "status") return status;
    options.appLifecycle.request(command.method);
    return {...status, accepted: true, operation: command.method};
  }
  if (command.action === "gpui") {
    const service = options.getGpuiService?.();
    if (!service) throw new ProfileManagerError("GPUI 服务尚未就绪，请更新并重启 ProfilePilot。", "GPUI_UNAVAILABLE");
    return service.execute(command);
  }
  if (command.action === "local-app") {
    const service = options.getLocalAppsService?.();
    if (!service) throw new ProfileManagerError("本地应用服务尚未就绪，请更新并重新打开 ProfilePilot。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    const result = await executeLocalAppManagementCommand(command, service);
    if (command.method === "connect" || command.method === "configure") options.onMutation?.();
    return result;
  }
  if (command.action === "desktop") {
    const service = options.getDesktopService?.();
    if (!service) throw new ProfileManagerError("桌面控制服务尚未就绪。", "DESKTOP_SERVICE_UNAVAILABLE");
    return service.execute(command);
  }
  if (command.action === "skydive") {
    const service = options.getSkydiveService?.();
    if (!service) throw new ProfileManagerError("Skydive 浮窗与屏幕标注服务尚未就绪。", "SKYDIVE_SERVICE_UNAVAILABLE");
    return service.execute(command);
  }
  if (command.action === "phone") {
    const service = options.getPhoneService?.();
    if (!service) throw new ProfileManagerError("手机服务尚未就绪。", "PHONE_SERVICE_UNAVAILABLE");
    return executePhoneCommand(command, service);
  }
  if (command.action.startsWith("task.") || ["schedule.list", "schedule.save", "schedule.delete", "template.list", "material.list"].includes(command.action)) {
    const parsed = parseTaskManagementCommand(command);
    const service = options.getTaskService?.();
    if (!service) throw new ProfileManagerError("Agent 服务尚未就绪，请稍后重试。", "TASK_SERVICE_UNAVAILABLE");
    return executeTaskManagementCommand(parsed, service, async selector => {
      if (selector === "__device__" || selector === "none") return "__device__";
      return resolveProfile(await options.profileManager.getState(), selector).id;
    });
  }
  if (!["ping", "profile.list", "profile.default", "profile.get", "profile.create", "profile.rename", "profile.configure", "profile.start", "profile.stop", "profile.sync", "profile.delete"].includes(command.action)) {
    throw new ProfileManagerError("未知的管理命令。", "MANAGEMENT_COMMAND_UNKNOWN");
  }
  if (command.action === "ping") {
    return {
      service: "ProfilePilot",
      build: RUNNING_CONTROL_BUILD,
      app_version: options.appVersion || null,
      protocol_version: PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
      pid: process.pid
    };
  }

  const manager = options.profileManager;
  if (command.action === "profile.default") {
    if (command.selector !== undefined) {
      if (command.selector !== null && typeof command.selector !== "string") throw new Error("Profile 名称或 ID 无效。");
      await manager.setDefaultProfile(command.selector === null ? null : resolveProfile(await manager.getState(), command.selector).id);
      options.onMutation?.();
    }
    const state = await manager.getState();
    const profile = state.profiles.find(item => item.id === state.defaultProfile?.id);
    return { saved: state.defaultProfile || null, profile: profile ? toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)) : null };
  }
  if (command.action === "profile.list") {
    const state = await manager.getState();
    const metadata = state.nativeProfileListRead;
    // Only report a failed system-profile read; ok/missing keep the response unchanged.
    const nativeProfileListRead = metadata && metadata.status !== "ok" && metadata.status !== "missing"
      ? { native_profile_metadata: { status: metadata.status, error_code: metadata.errorCode } } : {};
    // Connected system profiles the disk list lacks. Kept out of `profiles` so selectors and
    // management commands never treat them as manageable; identified by id only.
    let nativeStates: NativeBrowserState[] = [];
    try { nativeStates = options.getNativeBrowserStates?.() || []; } catch { nativeStates = []; }
    const extensionOnly = extensionOnlyNativeProfiles(state.profiles, nativeStates, metadata).map(item => ({
      id: item.profileId, name: item.dirName, source: "native", connection: "extension", connected: item.state.connected,
      manageable: false, metadata_available: false
    }));
    return { defaultProfile: state.defaultProfile || null, profiles: state.profiles.map(profile => ({ ...toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)), is_agent_default: profile.id === state.defaultProfile?.id })), ...nativeProfileListRead, ...(extensionOnly.length ? { extension_only_profiles: extensionOnly } : {}) };
  }
  if (command.action === "profile.get") {
    const state = await manager.getState();
    const profile = resolveProfile(state, command.selector);
    return { profile: toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)) };
  }
  if (command.action === "profile.create") {
    const created = command.browserKind
      ? await manager.createProfile({ name: command.name, browserKind: command.browserKind })
      : await manager.createProfile(command.name);
    const state = await manager.getState();
    const profile = resolveCreatedProfile(state, created);
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(profile) };
  }

  if (command.action === "profile.sync") {
    const state = await manager.getState();
    const source = resolveProfile(state, command.source);
    const target = resolveProfile(state, command.target);
    // The target is overwritten and closed while data is written. Only Profiles created by
    // ProfilePilot qualify: a system Chrome Profile is a source, never a target.
    if (target.source !== "isolated" || !target.id.startsWith("isolated:")) {
      throw new ProfileManagerError(
        `同步目标只能是本工具创建的独立 Profile；“${target.name}”是系统或子 Profile，只能作为来源。`,
        "PROFILE_SYNC_TARGET_NOT_ISOLATED"
      );
    }
    if (source.id === target.id) {
      throw new ProfileManagerError("同步的来源和目标不能是同一个 Profile。", "INVALID_ACCOUNT_SYNC_PROFILES");
    }
    // Writing account data closes a running target. Another Agent may hold it, so the caller stops it first.
    if (target.running) {
      throw new ProfileManagerError(
        `同步目标“${target.name}”正在运行。请先确认没有任务在使用它并停止（ppilot browser profile stop），再重新同步。`,
        "PROFILE_SYNC_TARGET_RUNNING"
      );
    }
    if (!manager.syncAccount) {
      throw new ProfileManagerError("当前运行环境不支持 Profile 同步。", "PROFILE_SYNC_UNSUPPORTED");
    }
    const result = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id, launchTarget: false, onlyChanged: true });
    options.onMutation?.();
    return {
      changed: result.copiedItems.length > 0,
      source: toManagementProfile(source),
      profile: toManagementProfile(resolveProfile(result.state, target.id)),
      copied: result.copiedItems.map(item => ({ label: item.label, path: item.relativePath })),
      skipped: result.skippedItems.map(item => ({ label: item.label, path: item.relativePath, reason: item.reason }))
    };
  }

  // Explicitly narrow to profile mutations: unknown actions must never fall
  // through to deleting the selected profile.
  if (!(command.action === "profile.rename" || command.action === "profile.configure" || command.action === "profile.start" || command.action === "profile.stop" || command.action === "profile.delete")) {
    throw new ProfileManagerError("未知的管理命令。", "MANAGEMENT_COMMAND_UNKNOWN");
  }
  const before = await manager.getState();
  const profile = resolveProfile(before, command.selector);
  assertCliManageable(profile);

  if (command.action === "profile.configure") {
    if (typeof command.hideAutomation !== "boolean") {
      throw new ProfileManagerError("hideAutomation 必须是布尔值。", "PROFILE_BROWSER_SETTINGS_INVALID");
    }
    const changed = (profile.hideAutomation === true) !== command.hideAutomation;
    await manager.configureProfileBrowser(profile.id, command.hideAutomation);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed, restart_required: changed && profile.running, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }
  if (command.action === "profile.rename") {
    await manager.renameProfile(profile.id, command.name);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }
  if (command.action === "profile.start") {
    if (command.cdp !== undefined && typeof command.cdp !== "boolean") {
      throw new ProfileManagerError("cdp 必须是布尔值。", "PROFILE_START_OPTIONS_INVALID");
    }
    const requestedPort = command.cdpPort === undefined ? null : normalizeCdpPortInput(command.cdpPort);
    if (command.cdp === false && requestedPort !== null) {
      throw new ProfileManagerError("指定 cdpPort 时必须启用 CDP 启动。", "PROFILE_START_OPTIONS_INVALID");
    }
    const wantCdp = command.cdp === true || requestedPort !== null;
    if (profile.running) {
      if (!wantCdp) {
        return { changed: false, profile: toManagementProfile(profile) };
      }
      if (!profile.cdpPort) {
        throw new ProfileManagerError(
          `Profile“${profile.name}”正在以普通模式运行，未开启 CDP。请先停止（ppilot browser profile stop），再使用 --cdp 启动。`,
          "PROFILE_CDP_RESTART_REQUIRED"
        );
      }
      if (requestedPort !== null && profile.cdpPort !== requestedPort) {
        throw new ProfileManagerError(
          `Profile“${profile.name}”已在 CDP 端口 ${profile.cdpPort} 运行，与请求的端口 ${requestedPort} 不一致。请先停止后再更换端口启动。`,
          "PROFILE_CDP_PORT_MISMATCH"
        );
      }
      return { changed: false, profile: toManagementProfile(profile) };
    }
    if (wantCdp) {
      await manager.launchProfileWithCdp(profile.id, requestedPort);
    } else {
      await manager.launchProfile(profile.id);
    }
    const state = await manager.getState();
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }
  if (command.action === "profile.stop") {
    if (!profile.running) {
      return { changed: false, profile: toManagementProfile(profile) };
    }
    await manager.closeProfile(profile.id);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }
  if (command.confirmed !== true) {
    throw new ProfileManagerError(
      `删除 Profile“${profile.name}”需要显式确认。请重新执行并添加 --yes。`,
      "PROFILE_DELETE_CONFIRMATION_REQUIRED"
    );
  }
  const result = await manager.deleteProfile(profile.id);
  options.onMutation?.();
  return {
    changed: true,
    deleted_profile: toManagementProfile(result.deletedProfile),
    recoverable: Boolean(result.trashPath),
    trash_path: result.trashPath
  };
}

async function handleRequestLine(
  line: string,
  expectedToken: string,
  options: ProfilePilotManagementServerOptions
): Promise<ProfilePilotManagementResponse> {
  let request: ProfilePilotManagementRequest;
  try {
    request = JSON.parse(line) as ProfilePilotManagementRequest;
  } catch {
    return errorResponse("unknown", "MANAGEMENT_INVALID_JSON", "管理请求不是有效 JSON。" );
  }
  const id = typeof request?.id === "string" && request.id ? request.id : "unknown";
  if (request?.version !== PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION) {
    return errorResponse(id, "MANAGEMENT_PROTOCOL_UNSUPPORTED", "CLI 与 ProfilePilot 的管理协议版本不兼容。" );
  }
  if (!tokensEqual(request.token, expectedToken)) {
    return errorResponse(id, "MANAGEMENT_UNAUTHORIZED", "管理请求认证失败。" );
  }
  if (!request.command || typeof request.command.action !== "string") {
    return errorResponse(id, "MANAGEMENT_COMMAND_REQUIRED", "管理请求缺少 command。" );
  }
  const startedAt = Date.now();
  const metadata = { ...managementCommandMetadata(request.command), requestId: id };
  let failureCode: string | undefined;
  let failureRecovery: ControlRecovery | undefined;
  writeDiagnosticLog("info", "management-cli", "command.started", `开始执行 ${request.command.action}`, metadata);
  try {
    const data = await executeProfilePilotManagementCommand(request.command, options);
    writeDiagnosticLog("info", "management-cli", "command.completed", `${request.command.action} 执行完成`, {
      ...metadata,
      duration_ms: Date.now() - startedAt
    });
    return { version: 1, id, ok: true, data };
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown };
    failureCode = typeof candidate?.code === "string" ? candidate.code : "PROFILEPILOT_MANAGEMENT_ERROR";
    failureRecovery = parseControlRecovery((error as any)?.details?.recovery) || controlRecovery(failureCode);
    writeDiagnosticLog("error", "management-cli", "command.failed", `${request.command.action} 执行失败`, {
      ...metadata,
      duration_ms: Date.now() - startedAt,
      error_code: typeof candidate?.code === "string" ? candidate.code : null,
      ...(error instanceof WirelessFailure ? { wireless: error.details.wireless } : {}),
      // Task errors can contain model text or user answers. Diagnostic logs
      // only record the error code for these commands.
      ...(request.command.action.startsWith("task.") || request.command.action === "phone" ? {} : { error: typeof candidate?.message === "string" ? candidate.message : String(error) })
    });
    return responseFromError(id, error);
  } finally {
    if (["phone", "desktop", "gpui", "local-app"].includes(request.command.action)) {
      const command = request.command as any, params = command.params;
      const route = command.action === "local-app" ? "electron" : command.action;
      writeControlTrace(profilePilotManagementRoot(options.homeDir, options.env || process.env), route, {
        requestId: id, sessionId: params?.sessionId || command.session, target: params?.id || command.windowId || command.target || command.selector, generation: params?.generation,
        method: command.method, actionKind: params?.action?.kind || params?.kind || command.tool,
        actionRequestId: params?.requestId || command.requestId, durationMs: Date.now() - startedAt, code: failureCode,
        ok: !failureCode, recovery: failureRecovery
      });
    }
  }
}

function managementCommandMetadata(command: ProfilePilotManagementCommand): Record<string, unknown> {
  if (command.action === "phone" || command.action === "skydive") return { action: command.action, method: command.method };
  if (command.action.startsWith("task.")) return { action: command.action };
  if (command.action === "ping" || command.action === "profile.list") return { action: command.action };
  if (command.action === "profile.create") return { action: command.action, profile_name: command.name };
  if (command.action === "profile.rename") {
    return { action: command.action, profile_selector: command.selector, profile_name: command.name };
  }
  if (command.action === "profile.sync") {
    return { action: command.action, source_selector: command.source, target_selector: command.target };
  }
  if (command.action === "profile.start") {
    return {
      action: command.action,
      profile_selector: command.selector,
      ...(command.cdp ? { cdp: true } : {}),
      ...(command.cdpPort !== undefined ? { cdp_port: command.cdpPort } : {})
    };
  }
  return { action: command.action, ...("selector" in command ? { profile_selector: command.selector } : {}) };
}

function resolveProfile(state: AppState, selectorInput: string): PublicProfile {
  const selector = String(selectorInput || "").trim();
  if (!selector) {
    throw new ProfileManagerError("请提供 Profile 名称或 ID。", "PROFILE_SELECTOR_REQUIRED");
  }
  const byId = state.profiles.find((profile) => profile.id === selector);
  if (byId) return byId;
  const exact = state.profiles.filter((profile) => profile.name === selector);
  const matches = exact.length
    ? exact
    : state.profiles.filter((profile) => profile.name.toLocaleLowerCase() === selector.toLocaleLowerCase());
  if (!matches.length) {
    throw new ProfileManagerError(`没有找到 Profile“${selector}”。`, "PROFILE_NOT_FOUND");
  }
  if (matches.length > 1) {
    const error = new ProfileManagerError(
      `有多个 Profile 都叫“${selector}”，请改用 Profile ID。`,
      "PROFILE_NAME_AMBIGUOUS"
    ) as ProfileManagerError & { details?: unknown };
    error.details = { candidates: matches.map((profile) => ({ id: profile.id, name: profile.name })) };
    throw error;
  }
  return matches[0];
}

function resolveCreatedProfile(state: AppState, created: StoredProfile): PublicProfile {
  const profile = state.profiles.find((item) => item.source === "isolated" && item.dirName === created.dirName);
  if (!profile) {
    throw new ProfileManagerError("Profile 已创建，但刷新状态时没有找到它。", "PROFILE_CREATE_STATE_MISSING");
  }
  return profile;
}

function assertCliManageable(profile: PublicProfile): void {
  if (profile.source !== "isolated" || !profile.id.startsWith("isolated:")) {
    throw new ProfileManagerError(
      "ProfilePilot CLI 的 Profile 管理命令只允许修改本工具创建的独立 Profile；系统和子 Profile 只能查询。",
      "PROFILE_CLI_MANAGED_ONLY"
    );
  }
}

function toManagementProfile(profile: PublicProfile, availability?: { ready: boolean; reason?: string; code?: string }): Record<string, unknown> {
  const proxyKind = profile.bifrostProxy
    ? "bifrost"
    : profile.upstreamProxy
      ? "upstream"
      : profile.directConnection
        ? "direct"
        : "system";
  const occupancy = profile.agentBrowserOccupancy || null;
  return {
    id: profile.id,
    name: profile.name,
    source: profile.source,
    manageable: profile.source === "isolated" && profile.id.startsWith("isolated:"),
    running: profile.running,
    cdp_port: profile.cdpPort,
    fixed_cdp_port: profile.fixedCdpPort,
    proxy_kind: proxyKind,
    project_tag: profile.projectTag,
    agent_access: profile.agentAccessDisabled ? "blocked" : "allowed",
    hide_automation: profile.hideAutomation === true,
    ...(availability ? { task_ready: availability.ready, task_unavailable_reason: availability.reason, task_unavailable_code: availability.code } : {}),
    occupancy: occupancy ? {
      session: occupancy.session,
      ownership: occupancy.ownership,
      agent: occupancy.agent,
      project: occupancy.project,
      updated_at: occupancy.updatedAt
    } : null,
    created_at: profile.createdAt,
    last_launched_at: profile.lastLaunchedAt
  };
}

async function ensureManagementSecret(homeDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const root = profilePilotManagementRoot(homeDir, env);
  const secretPath = profilePilotManagementSecretPath(homeDir, env);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.chmod(root, 0o700).catch(() => undefined);
  try {
    return validateSecret(await fs.readFile(secretPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const secret = randomBytes(32).toString("hex");
  try {
    await fs.writeFile(secretPath, `${secret}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return validateSecret(await fs.readFile(secretPath, "utf8"));
  }
  await fs.chmod(secretPath, 0o600).catch(() => undefined);
  return secret;
}

function validateSecret(content: string): string {
  const secret = content.trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) {
    throw new ProfileManagerError("ProfilePilot 管理密钥损坏，请删除后重启应用。", "MANAGEMENT_SECRET_INVALID");
  }
  return secret;
}

function tokensEqual(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function responseFromError(id: string, error: unknown): ProfilePilotManagementResponse {
  const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
  return errorResponse(
    id,
    typeof candidate?.code === "string" ? candidate.code : "PROFILEPILOT_MANAGEMENT_ERROR",
    typeof candidate?.message === "string" ? candidate.message : String(error),
    candidate?.details
  );
}

function errorResponse(id: string, code: string, message: string, details?: unknown): ProfilePilotManagementResponse {
  return {
    version: 1,
    id,
    ok: false,
    error: { code, message, ...(details === undefined ? {} : { details }) }
  };
}

function writeResponse(socket: net.Socket, response: ProfilePilotManagementResponse, maxResponseBytes = PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES): void {
  if (socket.destroyed) return;
  const line = `${JSON.stringify({ ...response, daemonBuildId: RUNNING_CONTROL_BUILD.buildId })}\n`;
  if (Buffer.byteLength(line, "utf8") > maxResponseBytes) {
    socket.end(`${JSON.stringify(errorResponse("unknown", "MANAGEMENT_RESPONSE_TOO_LARGE", "响应超过大小限制，请缩小分页或在桌面应用查看。"))}\n`);
    return;
  }
  socket.end(line);
}
