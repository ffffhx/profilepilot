import { randomBytes, timingSafeEqual } from "node:crypto";
import { RUNNING_CONTROL_BUILD } from "./runtime-identity";
import { writeControlTrace } from "./control-trace";
import { controlRecovery, parseControlRecovery, type ControlRecovery } from "../shared/control-recovery";
import { promises as fs } from "node:fs";
import net from "node:net";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import type { NativeBrowserState } from "../shared/browser-connection";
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
import type { MobileService } from "./mobile/service";
import { executeMobileManagementCommand } from "./mobile/management";
import { executeLocalAppManagementCommand } from "./local-apps/management";
import {
  executeProfileManagementCommand,
  isProfileManagementAction,
  resolveProfile,
  type ManagementProfileManager,
  type ProfileManagementCommand
} from "./profile-management-commands";
import {
  isProfileAdvancedAction,
  sanitizeProfileAdvancedMetadata,
  scrubProxySecretsInText,
  type ProfileAdvancedManagementCommand
} from "./profile-advanced-protocol";
import {
  executeBrowserExtensionOrNativeCommand,
  isBrowserExtensionOrNativeAction,
  type BrowserConnectionManagementService,
  type BrowserExtensionManagementCommand
} from "./browser-extensions-management";
import type { CdpLiveView, CdpLiveViewOptions } from "../shared/types";
import {
  executeSettingsManagementCommand,
  isSettingsManagementAction,
  isSettingsRedactedErrorAction,
  settingsCommandLogMetadata,
  type ProfilePilotSettingsCommand,
  type SettingsManagementDependencies,
  type StartupSettingsPort
} from "./settings-management";
import type { AppUpdateState } from "../shared/app-update";
import {
  PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS,
  PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES,
  PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES,
  PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES,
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

export interface ProfilePilotManagementServerOptions {
  profileManager: ManagementProfileManager;
  getTaskService?: () => TaskService | undefined;
  /** Live extension connections; lets profile.list show connected system profiles missing from disk. */
  getNativeBrowserStates?: () => NativeBrowserState[];
  getBifrostSnapshot?: () => Promise<import("../shared/types").BifrostSnapshot>;
  setQuickLaunchShortcut?: (id: string, shortcut: string | null) => Promise<void>;
  getBrowserConnectionService?: () => BrowserConnectionManagementService | undefined;
  captureCdpLiveView?: (port: number, options?: CdpLiveViewOptions) => Promise<CdpLiveView>;
  getPhoneService?: () => PhonesService | undefined;
  getDesktopService?: () => DesktopService | undefined;
  getGpuiService?: () => GpuiService | undefined;
  getLocalAppsService?: () => LocalAppsService | undefined;
  getSkydiveService?: () => SkydiveService | undefined;
  getMobileService?: () => MobileService | undefined;
  getStartupSettingsManager?: () => StartupSettingsPort | undefined;
  getAppUpdateStatus?: () => AppUpdateState | undefined;
  settingsDeps?: Partial<SettingsManagementDependencies>;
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
        const isInstructions = typeof command?.action === "string" && command.action.startsWith("settings.instructions.");
        const isStateStage = command?.action === "profile.state.stage";
        const maxRequestBytes = isStateStage
          ? 8 * 1024 * 1024
          : isInstructions ? PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES : PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES;
        if (!follow && Buffer.byteLength(line, "utf8") > maxRequestBytes) {
          writeResponse(socket, errorResponse("unknown", "MANAGEMENT_REQUEST_TOO_LARGE", "管理请求超过大小限制。")); return;
        }
        const serverTimeoutMs = profilePilotManagementServerTimeoutMs(command, requestTimeoutMs);
        if (serverTimeoutMs > requestTimeoutMs) socket.setTimeout(serverTimeoutMs);
        if (isInstructions) maxResponseBytes = PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES;
        if (command?.action === "phone" && ["action", "wrapper-action", "preview", "camera-command", "camera-sources", "package-info", "packages", "diagnose", "follow-command"].includes(command.method)) maxResponseBytes = PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES;
        if (command?.action === "phone" && (command.method === "basic-action" || command.method === "screen" || command.method === "action" && String((command.params as { id?: string })?.id || "").startsWith("iphone-"))) maxResponseBytes = PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES;
        if (command?.action === "desktop") maxResponseBytes = 4 * 1024 * 1024;
        if (command?.action === "gpui") maxResponseBytes = 33 * 1024 * 1024;
        if (command?.action === "browser.live_view" || command?.action === "browser.native.live_view") {
          maxResponseBytes = PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES;
        }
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
  options: Pick<ProfilePilotManagementServerOptions, "profileManager" | "appVersion" | "appLifecycle" | "onMutation" | "getTaskService" | "getNativeBrowserStates" | "getBifrostSnapshot" | "setQuickLaunchShortcut" | "getBrowserConnectionService" | "captureCdpLiveView" | "getPhoneService" | "getDesktopService" | "getLocalAppsService" | "getGpuiService" | "getSkydiveService" | "getMobileService" | "getStartupSettingsManager" | "getAppUpdateStatus" | "settingsDeps">
): Promise<unknown> {
  if (typeof command?.action !== "string") throw new ProfileManagerError("管理请求缺少 command。", "MANAGEMENT_COMMAND_REQUIRED");
  if (command.action === "app") {
    if (command.method === "update-status") {
      return executeSettingsManagementCommand({ action: "settings.update_status" }, options);
    }
    if (!["status", "quit", "restart"].includes(command.method)) throw new ProfileManagerError("不支持的应用命令。", "APP_COMMAND_INVALID");
    if (!options.appLifecycle) throw new ProfileManagerError("当前应用未提供退出/重启接口，请先正常退出旧版并重新启动。", "APP_LIFECYCLE_UNAVAILABLE");
    const status = {pid: process.pid, ...options.appLifecycle.status()};
    if (command.method === "status") return status;
    options.appLifecycle.request(command.method);
    return {...status, accepted: true, operation: command.method};
  }
  if (isSettingsManagementAction(command.action)) {
    return executeSettingsManagementCommand(command as ProfilePilotSettingsCommand, options);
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
    const mutating = ["register", "configure", "update", "remove", "start", "stop", "restart", "connect"].includes(command.method)
      && !("dryRun" in command && command.dryRun === true);
    if (mutating) options.onMutation?.();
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
  if (command.action === "mobile") {
    const service = options.getMobileService?.();
    if (!service) throw new ProfileManagerError("移动版连接服务尚未就绪。", "MOBILE_SERVICE_UNAVAILABLE");
    return executeMobileManagementCommand(command, service);
  }
  if (command.action.startsWith("task.") || command.action.startsWith("schedule.") || command.action.startsWith("review.") || ["template.list", "template.save", "template.delete", "material.list", "material.save", "material.delete"].includes(command.action)) {
    const parsed = parseTaskManagementCommand(command);
    const service = options.getTaskService?.();
    if (!service) throw new ProfileManagerError("Agent 服务尚未就绪，请稍后重试。", "TASK_SERVICE_UNAVAILABLE");
    return executeTaskManagementCommand(parsed, service, async selector => {
      if (selector === "__device__" || selector === "none") return "__device__";
      return resolveProfile(await options.profileManager.getState(), selector).id;
    });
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
  if (isBrowserExtensionOrNativeAction(command.action)) {
    return executeBrowserExtensionOrNativeCommand(command as BrowserExtensionManagementCommand, options);
  }
  if (isProfileManagementAction(command.action)) {
    return executeProfileManagementCommand(command as ProfileManagementCommand, options);
  }
  throw new ProfileManagerError("未知的管理命令。", "MANAGEMENT_COMMAND_UNKNOWN");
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
      // Task, phone, mobile, settings instruction, and native bridge errors can contain model text,
      // user answers, instruction content, or pairing credentials. Diagnostic logs only record the error code.
      ...(request.command.action.startsWith("task.") || request.command.action.startsWith("schedule.") || request.command.action.startsWith("review.") || request.command.action.startsWith("material.") || request.command.action.startsWith("template.") || request.command.action === "phone" || request.command.action === "mobile" || request.command.action.startsWith("browser.native.") || request.command.action === "profile.state.stage" || isSettingsRedactedErrorAction(request.command.action) ? {} : { error: scrubProxySecretsInText(typeof candidate?.message === "string" ? candidate.message : String(error)) })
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
  if (isSettingsManagementAction(command.action)) {
    return settingsCommandLogMetadata(command as ProfilePilotSettingsCommand);
  }
  if (command.action === "local-app") {
    return {
      action: command.action,
      method: command.method,
      ...("selector" in command ? { app_selector: command.selector } : {}),
      ...("dryRun" in command && command.dryRun === true ? { dry_run: true } : {})
    };
  }
  if (command.action === "phone" || command.action === "skydive" || command.action === "mobile") return { action: command.action, method: command.method };
  if (command.action.startsWith("browser.native.")) {
    return {
      action: command.action,
      ...("selector" in command ? { profile_selector: command.selector } : {}),
      ...("dryRun" in command && command.dryRun === true ? { dry_run: true } : {})
    };
  }
  if (command.action.startsWith("browser.extension.")) {
    return {
      action: command.action,
      ...("selector" in command ? { profile_selector: command.selector } : {}),
      ...("source" in command ? { source_profile: command.source } : {}),
      ...("target" in command ? { target_profile: command.target } : {}),
      ...("extensionId" in command ? { extension_id: command.extensionId } : {}),
      ...("dryRun" in command && command.dryRun === true ? { dry_run: true } : {})
    };
  }
  if (command.action === "browser.live_view") {
    return { action: command.action, target: command.target };
  }
  if (command.action.startsWith("task.") || command.action.startsWith("schedule.") || command.action.startsWith("review.") || command.action.startsWith("material.") || command.action.startsWith("template.")) return { action: command.action };
  if (command.action === "ping" || command.action === "profile.list") return { action: command.action };
  if (command.action === "profile.create") return { action: command.action, profile_name: command.name };
  if (command.action === "profile.rename") {
    return { action: command.action, profile_selector: command.selector, profile_name: command.name };
  }
  if (command.action === "profile.start") {
    return {
      action: command.action,
      profile_selector: command.selector,
      ...(command.cdp ? { cdp: true } : {}),
      ...(command.cdpPort !== undefined ? { cdp_port: command.cdpPort } : {})
    };
  }
  if (command.action === "profile.clone") {
    return {
      action: command.action,
      source_profile: command.source,
      count: command.count ?? 1,
      dry_run: command.dryRun === true,
      include_extensions: command.includeExtensions === true
    };
  }
  if (command.action === "profile.import") {
    return {
      action: command.action,
      ...(command.source ? { source_profile: command.source } : {}),
      all_native: command.allNative === true,
      dry_run: command.dryRun === true,
      include_extensions: command.includeExtensions === true
    };
  }
  if (command.action === "profile.sync") {
    return {
      action: command.action,
      source_profile: command.source,
      target_profile: command.target,
      only_changed: command.onlyChanged !== false,
      dry_run: command.dryRun === true,
      include_extensions: command.includeExtensions === true,
      only_extensions: command.onlyExtensions === true,
      include_google: command.includeGoogleLogin === true
    };
  }
  if (command.action === "profile.state.stage") {
    return {
      action: command.action,
      profile_selector: command.selector,
      cookie_count: Array.isArray(command.cookies) ? command.cookies.length : 0,
      origin_count: Array.isArray(command.origins) ? command.origins.length : 0,
      replace: command.replace === true
    };
  }
  if (isProfileAdvancedAction(command.action)) {
    return sanitizeProfileAdvancedMetadata(command as ProfileAdvancedManagementCommand);
  }
  return { action: command.action, ...("selector" in command ? { profile_selector: command.selector } : {}) };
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
    scrubProxySecretsInText(typeof candidate?.message === "string" ? candidate.message : String(error)),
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
