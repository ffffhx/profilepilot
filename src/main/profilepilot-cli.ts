#!/usr/bin/env node
import { promises as fs } from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import packageMetadata from "../../package.json";
import { ensureChatService } from "./cli/service-launcher";
import { runPhoneCli } from "./phones/cli";
import { runAdbCli, runPhoneWrap } from "./phones/adb-wrapper";
import { runBrowserCli } from "./browser-cli";
import { runElectronCli } from "./electron-cli";
import { runRemoteCli } from "./remote-control-cli";
import { runDesktopCli } from "./desktop/cli";
import { runSkydiveCli } from "./skydive/cli";
import { runMobileCli } from "./mobile/cli";
import { runGpuiCli } from "./gpui/cli";
import { runFlowCli } from "./flow/cli";
import { runVaultCli } from "./vault/cli";
import { runProfileStateCli } from "./profile-state-cli";
import { parseScheduleCliArgs, runScheduleCli } from "./schedule-cli";
import { parseReviewCliArgs, runReviewCli } from "./review-cli";
import { parseSettingsCliArgs, runSettingsCli } from "./settings-cli";
import { formatSettingsOutput } from "./settings-cli-format";
import { isSettingsManagementAction, type ProfilePilotSettingsCommand } from "./settings-management";
import {
  HeadlessProfileService,
  isHeadlessLinuxCliMode,
  runGatewayCli,
  supportsHeadlessManagementCommand
} from "./headless-profile-service";
import type { ControlDoctorTarget } from "./control-doctor";
import { buildDriftWarning, RUNNING_CONTROL_BUILD } from "./runtime-identity";
import { runWithControlTrace } from "./control-trace-cli";
import { noteControlTraceCommand, noteControlTraceResponse } from "./control-trace-context";
import { parseAgentCliArgs, runAgentCli, type AgentCliRuntime, type AgentCliTransport, type ParsedAgentCliCommand } from "./profilepilot-agent-cli";
import {
  PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS,
  PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES,
  PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES,
  PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES,
  PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES,
  PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES,
  PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
  profilePilotManagementCommandTimeoutMs,
  profilePilotManagementSecretPath,
  profilePilotManagementSocketPath,
  type ProfilePilotManagementCommand,
  type ProfilePilotManagementRequest,
  type ProfilePilotManagementResponse
} from "./profilepilot-management-protocol";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import {
  createSandboxSocketEpermError,
  isSandboxSocketPermissionError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE,
  SANDBOX_SOCKET_EPERM_NEXT_STEP
} from "./native-control/errors";
import { controlRecovery } from "../shared/control-recovery";
import {
  formatProfileCliSuccess,
  isProfileHelpInvocation,
  parseProfileCliArgs,
  profileCliHelpText,
  topLevelCliHelpText,
  type ParsedProfileCliCommand
} from "./profile-cli";
import {
  createDoctorReportWithRequester,
  formatDoctorReport,
  parseDoctorArgs,
  parseLogsArgs,
  runLogsCommand,
  type ParsedDoctorCliCommand,
  type ParsedLogsCliCommand,
  type ProfilePilotDoctorReport
} from "./profilepilot-diagnostics-cli";

export { type ProfilePilotDoctorReport };
export const PROFILEPILOT_CLI_VERSION = packageMetadata.version;
const REQUEST_TIMEOUT_MS = PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS;
const USAGE_EXIT_CODE = 2;
const SERVER_UNAVAILABLE_EXIT_CODE = 69;
const COMMAND_FAILED_EXIT_CODE = 1;

function phoneWrapperRequestTimeout(command: ProfilePilotManagementCommand): number {
  const action = command.action === "phone" && command.method === "wrapper-action"
    ? (command.params as { action?: { kind?: string; format?: string } } | undefined)?.action
    : undefined;
  return action?.kind === "screenshot" && action.format === "png" ? REQUEST_TIMEOUT_MS : 10_000;
}

export type ParsedCliCommand =
  | ParsedProfileCliCommand
  | ParsedLogsCliCommand
  | ParsedDoctorCliCommand
  | ParsedAgentCliCommand;

export async function runProfilePilotCli(
  args = process.argv.slice(2),
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  runtime: AgentCliRuntime & { homeDir?: string; env?: NodeJS.ProcessEnv; request?: AgentCliTransport } = {}
): Promise<number> {
  if (args.length === 1 && args[0] === "--profilepilot-argv-env") {
    const env = runtime.env || process.env;
    const encoded = env.PROFILEPILOT_LAUNCHER_ARGV;
    delete env.PROFILEPILOT_LAUNCHER_ARGV;
    try {
      if (!encoded) throw new Error("missing argv");
      const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      if (!Array.isArray(decoded) || decoded.some((value) => typeof value !== "string")) throw new Error("invalid argv");
      args = decoded;
    } catch {
      io.stderr.write(`${JSON.stringify({ ok: false, code: "NATIVE_INVALID_REQUEST", error: "PowerShell 启动参数无效，请重新运行 ppilot。" })}\n`);
      return 64;
    }
  }
  return runWithControlTrace(args, io, runtime, runProfilePilotCommand);
}

async function runProfilePilotCommand(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  runtime: AgentCliRuntime & { homeDir?: string; env?: NodeJS.ProcessEnv; request?: AgentCliTransport }
): Promise<number> {
  const effectiveEnv = runtime.env || process.env;
  const effectiveHomeDir = runtime.homeDir || resolveProfilePilotHomeDir(undefined, effectiveEnv);
  if (args[0] === "gateway") return runGatewayCli(args.slice(1), io, effectiveHomeDir, effectiveEnv);
  if (args[0] === "vault") {
    return runVaultCli(args.slice(1), io, {
      homeDir: effectiveHomeDir,
      env: effectiveEnv,
      stdin: runtime.stdin
    });
  }
  if (args[0] === "flow") {
    return runFlowCli(args.slice(1), io, {
      homeDir: effectiveHomeDir,
      env: effectiveEnv,
      stdin: runtime.stdin,
      request: runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv))
    });
  }
  if (args[0] === "schedule" || args[0] === "schedules") {
    return runScheduleCli(args.slice(1), io, {
      stdin: runtime.stdin,
      request: runtime.request || ((command, signal) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, REQUEST_TIMEOUT_MS, signal))
    });
  }
  if (args[0] === "review" || args[0] === "reviews") {
    return runReviewCli(args.slice(1), io, {
      pollIntervalMs: runtime.pollIntervalMs,
      request: runtime.request || ((command, signal) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, REQUEST_TIMEOUT_MS, signal))
    });
  }
  if (args[0] === "settings") {
    return runSettingsCli(args.slice(1), io, {
      stdin: runtime.stdin,
      request: runtime.request || ((command, signal) => requestProfilePilotManagement(
        command,
        effectiveHomeDir,
        effectiveEnv,
        profilePilotManagementCommandTimeoutMs(command, REQUEST_TIMEOUT_MS),
        signal
      ))
    });
  }
  if (args[0] === "remote") return runRemoteCli(args.slice(1), io, runtime);
  if (args[0] === "gpui") return runGpuiCli(args.slice(1), runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, 90_000)), io, runtime.stdin, effectiveHomeDir);
  if (args[0] === "desktop") return runDesktopCli(args.slice(1), runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv)), io, runtime.stdin, effectiveHomeDir);
  if (args[0] === "skydive") return runSkydiveCli(args.slice(1), runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv)), io, runtime.stdin);
  if (args[0] === "mobile") return runMobileCli(args.slice(1), runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv)), io);
  const phoneAdb = args[0] === "phone" && args[1] === "adb";
  if (args[0] === "adb" || phoneAdb || (args[0] === "phone" && args[1] === "wrap")) {
    const request = runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, phoneWrapperRequestTimeout(command)));
    return args[0] === "adb" || phoneAdb ? runAdbCli(args.slice(phoneAdb ? 2 : 1), request, io, effectiveEnv) : runPhoneWrap(args.slice(2), request, io, effectiveEnv);
  }
  if (args[0] === "phone") {
    return runPhoneCli(
      args.slice(1),
      runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, profilePilotManagementCommandTimeoutMs(command, 125_000))),
      io,
      runtime.stdin,
      effectiveHomeDir
    );
  }
  if (args[0] === "electron") {
    return runElectronCli(args.slice(1), io, effectiveEnv, {
      homeDir: runtime.homeDir,
      stdin: runtime.stdin,
      request: runtime.request || ((command) => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, 90_000))
    });
  }
  if (args[0] === "browser" && !["profile", "profiles", "bifrost"].includes(args[1])) {
    return runBrowserCli(args.slice(1), io, effectiveEnv, {
      homeDir: effectiveHomeDir,
      request: runtime.request || ((command) => requestProfilePilotManagement(
        command,
        effectiveHomeDir,
        effectiveEnv,
        profilePilotManagementCommandTimeoutMs(command, REQUEST_TIMEOUT_MS)
      ))
    });
  }
  args = normalizeCliArgs(args);
  if ((args[0] === "profile" || args[0] === "profiles") && args[1] === "state") {
    return runProfileStateCli(args.slice(2), io, {
      homeDir: effectiveHomeDir,
      env: effectiveEnv,
      stdin: runtime.stdin,
      requestManagement: runtime.request || ((command) => requestProfilePilotManagement(
        command,
        effectiveHomeDir,
        effectiveEnv,
        profilePilotManagementCommandTimeoutMs(command, REQUEST_TIMEOUT_MS)
      ))
    });
  }
  if (isProfileHelpInvocation(args)) {
    io.stdout.write(profileCliHelpText());
    return 0;
  }
  if (args[0] !== "agent" && (args.includes("--help") || args.includes("-h"))) {
    io.stdout.write(topLevelCliHelpText(PROFILEPILOT_CLI_VERSION));
    return 0;
  }
  if (args[0] !== "agent" && (args.includes("--version") || args.includes("-V"))) {
    io.stdout.write(`${PROFILEPILOT_CLI_VERSION}\n`);
    return 0;
  }

  let parsed: ParsedCliCommand;
  try {
    parsed = parseProfilePilotCliArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (args[0] === "agent" && args.includes("--json")) {
      io.stdout.write(`${JSON.stringify({ type: "error", ok: false, error: { code: "INVALID_ARGUMENTS", message }, exitCode: USAGE_EXIT_CODE })}\n`);
    } else {
      const hint = args[0] === "agent"
        ? "运行 ppilot --help 查看用法。\n"
        : (args[0] === "profile" || args[0] === "profiles") ? profileCliHelpText() : topLevelCliHelpText(PROFILEPILOT_CLI_VERSION);
      io.stderr.write(`[ProfilePilot] ${message}\n\n${hint}`);
    }
    return USAGE_EXIT_CODE;
  }

  const homeDir = effectiveHomeDir;
  const env = effectiveEnv;
  if ("local" in parsed && parsed.local === "agent") {
    if (parsed.verb === "chat" && !runtime.request && (runtime.stdin || process.stdin).isTTY) {
      try { await ensureChatService((command, signal) => requestProfilePilotManagement(command, homeDir, env, 1500, signal), homeDir, (message) => io.stderr.write(message)); }
      catch (error) { io.stderr.write(`[ppilot] ${error instanceof Error ? error.message : error}\n`); return SERVER_UNAVAILABLE_EXIT_CODE; }
    }
    return runAgentCli(parsed, io, runtime.request || ((command, signal) => requestProfilePilotManagement(
      command, homeDir, env, profilePilotManagementCommandTimeoutMs(command, REQUEST_TIMEOUT_MS), signal
    )), { ...runtime, env });
  }
  if ("local" in parsed && parsed.local === "logs") {
    await runLogsCommand(parsed, io, homeDir, env);
    return 0;
  }
  if ("local" in parsed && parsed.local === "doctor") {
    const report = await createDoctorReport(homeDir, env, parsed, runtime.request);
    if (parsed.json) io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else io.stdout.write(formatDoctorReport(report));
    return report.status === "error" ? COMMAND_FAILED_EXIT_CODE : 0;
  }

  let response: ProfilePilotManagementResponse;
  const allowHeadlessFallback = !runtime.request && isHeadlessLinuxCliMode(env) && supportsHeadlessManagementCommand(parsed.command);
  try {
    response = await (runtime.request
      ? runtime.request(parsed.command)
      : requestProfilePilotManagement(parsed.command, homeDir, env));
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) {
      const wrapped = createSandboxSocketEpermError(error);
      const recovery = controlRecovery(SANDBOX_SOCKET_EPERM_CODE);
      const payload = {
        ok: false,
        code: SANDBOX_SOCKET_EPERM_CODE,
        retryable: false,
        actionOutcome: "not-executed" as const,
        nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
        recovery,
        error: {
          code: SANDBOX_SOCKET_EPERM_CODE,
          message: wrapped.message,
          retryable: false,
          actionOutcome: "not-executed" as const,
          nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
          recovery
        }
      };
      writeCliOutput(io, parsed.json, payload, true);
      return SANDBOX_SOCKET_EPERM_EXIT_CODE;
    }
    const candidate = error as NodeJS.ErrnoException;
    const unavailable = candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
    if (unavailable && allowHeadlessFallback) {
      response = await new HeadlessProfileService({ homeDir, env }).execute(parsed.command);
    } else {
      const payload = {
        ok: false,
        error: {
          code: unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : "PROFILEPILOT_CLI_CONNECTION_ERROR",
          message: unavailable ? "无法连接 ProfilePilot。请先启动桌面应用后重试。" : candidate?.message || String(error)
        }
      };
      writeCliOutput(io, parsed.json, payload, true);
      return unavailable ? SERVER_UNAVAILABLE_EXIT_CODE : COMMAND_FAILED_EXIT_CODE;
    }
  }

  if (!response.ok) {
    writeCliOutput(io, parsed.json, response, true);
    return COMMAND_FAILED_EXIT_CODE;
  }
  writeCliOutput(io, parsed.json, response, false, parsed.command.action);
  return 0;
}

export function parseProfilePilotCliArgs(args: string[]): ParsedCliCommand {
  args = normalizeCliArgs(args);
  if (args[0] === "agent") return parseAgentCliArgs(args.slice(1));
  const json = args.includes("--json");
  const yes = args.includes("--yes");
  if (args[0] === "logs") return parseLogsArgs(args.slice(1), json);
  if (args[0] === "doctor") return parseDoctorArgs(args.slice(1), json);
  const positionals = args.filter((arg) => arg !== "--json" && arg !== "--yes");
  if (positionals[0] === "status" && positionals.length === 1) {
    return { json, command: { action: "ping" } };
  }
  const noun = positionals[0];
  const verb = positionals[1];
  if (noun === "app") {
    if (positionals.length !== 2 || !["status", "quit", "restart", "update-status"].includes(verb)) {
      throw new Error("用法：ppilot app <status|quit|restart|update-status> [--json]。");
    }
    if (verb === "update-status") {
      return { json, command: { action: "settings.update_status" } };
    }
    return { json, command: { action: "app", method: verb as "status" | "quit" | "restart" } };
  }
  if (noun === "settings") {
    const parsedSettings = parseSettingsCliArgs(args.slice(1));
    if (!parsedSettings.command) throw new Error("用法：ppilot settings --help");
    return { json: parsedSettings.json, command: parsedSettings.command };
  }
  if (noun === "schedule" || noun === "schedules") {
    const parsedSchedule = parseScheduleCliArgs(args.slice(1));
    if (!parsedSchedule.command) throw new Error("用法：ppilot schedule --help");
    return { json: parsedSchedule.json, command: parsedSchedule.command };
  }
  if (noun === "review" || noun === "reviews") {
    const parsedReview = parseReviewCliArgs(args.slice(1));
    if (!parsedReview.command) throw new Error("用法：ppilot review --help");
    return { json: parsedReview.json, command: parsedReview.command };
  }
  if (noun === "template" || noun === "templates") {
    if (verb === "list" && positionals.length === 2) return { json, command: { action: "template.list" } };
    throw new Error("用法：ppilot template list [--json]。");
  }
  if (noun === "material" || noun === "materials") {
    if (verb === "list" && positionals.length === 2) return { json, command: { action: "material.list" } };
    throw new Error("用法：ppilot material list [--json]。");
  }
  if (noun !== "profile" && noun !== "profiles") {
    throw new Error("用法错误：请使用 profile <list|default|get|create|clone|import|sync|rename|configure|start|stop|delete>。");
  }
  return parseProfileCliArgs(positionals, json, yes);
}

function normalizeCliArgs(args: string[]): string[] {
  if (args[0] === "browser" && ["profile", "profiles"].includes(args[1])) return args.slice(1);
  if (args[0] === "browser" && args[1] === "bifrost") return ["profile", ...args.slice(1)];
  if (!args.length) return ["agent", "chat"];
  if (["run", "chat", "list", "show", "watch", "reply", "resume", "pause", "cancel", "takeover", "send"].includes(args[0])) {
    return ["agent", ...args];
  }
  if (["--profile", "--resume", "--prompt-file", "--authorization", "--minutes", "--actions", "--budget", "--screen-reader", "--reduced-motion", "--"].includes(args[0])) {
    return ["agent", "chat", ...args];
  }
  return args;
}

export async function createDoctorReport(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  target: ControlDoctorTarget = {},
  transport?: AgentCliTransport
): Promise<ProfilePilotDoctorReport> {
  return createDoctorReportWithRequester(
    (command, resolvedHome, resolvedEnv, timeoutMs) => requestProfilePilotManagement(command, resolvedHome, resolvedEnv, timeoutMs),
    homeDir,
    env,
    target,
    transport
  );
}

export async function requestProfilePilotManagement(
  command: ProfilePilotManagementCommand,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = profilePilotManagementCommandTimeoutMs(command, REQUEST_TIMEOUT_MS),
  signal?: AbortSignal
): Promise<ProfilePilotManagementResponse> {
  noteControlTraceCommand(command);
  signal?.throwIfAborted();
  const secretPath = profilePilotManagementSecretPath(homeDir, env);
  const socketPath = profilePilotManagementSocketPath(homeDir, env);
  let token: string;
  try {
    token = (await fs.readFile(secretPath, "utf8")).trim();
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) throw createSandboxSocketEpermError(error, secretPath);
    throw error;
  }
  const request: ProfilePilotManagementRequest = {
    version: PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
    id: randomUUID(),
    token,
    command
  };
  signal?.throwIfAborted();
  const maxResponseBytes = command.action === "gpui" ? 33 * 1024 * 1024
    : command.action === "desktop" ? 4 * 1024 * 1024
    : command.action === "browser.live_view" || command.action === "browser.native.live_view" ? PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES
    : command.action.startsWith("settings.instructions.") ? PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES
    : command.action === "phone" && (command.method === "basic-action" || command.method === "screen" || (command.method === "action" && String((command.params as { id?: string })?.id || "").startsWith("iphone-"))) ? PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES
    : command.action === "phone" && ["action", "wrapper-action", "preview", "camera-command", "camera-sources", "package-info", "packages", "diagnose", "follow-command"].includes(command.method) ? PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES
    : PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES;
  const response = await new Promise<ProfilePilotManagementResponse & { daemonBuildId?: string }>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = "";
    let settled = false;
    let connected = false;
    const finish = (error?: Error, res?: ProfilePilotManagementResponse): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else if (res) resolve(res);
    };
    const abort = (): void => finish(Object.assign(new Error("终端连接已中断。"), { name: "AbortError" }));
    signal?.addEventListener("abort", abort, { once: true });
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish(Object.assign(new Error(connected
      ? "等待 ProfilePilot 管理服务返回结果超时。请先核对操作结果，不要直接重放。"
      : "连接 ProfilePilot 管理服务超时。"), { code: "ETIMEDOUT" })));
    socket.once("error", (error) => finish(isSandboxSocketPermissionError(error) ? createSandboxSocketEpermError(error, socketPath) : error));
    socket.once("end", () => finish(Object.assign(new Error("ProfilePilot 管理连接已关闭。"), { code: "ECONNRESET" })));
    socket.once("close", () => finish(Object.assign(new Error("ProfilePilot 管理连接已关闭。"), { code: "ECONNRESET" })));
    socket.once("connect", () => { connected = true; socket.write(`${JSON.stringify(request)}\n`); });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > maxResponseBytes) {
        finish(new Error("ProfilePilot 管理响应超过大小限制。"));
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      try {
        finish(undefined, JSON.parse(buffer.slice(0, newline)) as ProfilePilotManagementResponse);
      } catch {
        finish(new Error("ProfilePilot 返回了无效 JSON。"));
      }
    });
  });
  const { daemonBuildId, ...result } = response;
  if (RUNNING_CONTROL_BUILD.buildId) {
    if (daemonBuildId || command.action === "ping") {
      const running = daemonBuildId || (result.ok ? (result.data as { build?: { buildId?: string } })?.build?.buildId : undefined);
      const message = buildDriftWarning(RUNNING_CONTROL_BUILD.buildId, running, "desktop");
      if (message) process.stderr.write(message);
    } else if (command.action !== "app" || command.method === "status") {
      await requestProfilePilotManagement({ action: "ping" }, homeDir, env, 1500, signal).catch(() => {});
    }
  }
  noteControlTraceResponse(result);
  return result;
}

function writeCliOutput(
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  json: boolean,
  payload: unknown,
  error: boolean,
  action?: ProfilePilotManagementCommand["action"]
): void {
  const stream = error ? io.stderr : io.stdout;
  if (json) {
    stream.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (error) {
    const response = payload as { error?: { code?: string; message?: string } };
    stream.write(`[ProfilePilot] ${response.error?.message || "命令执行失败"}${response.error?.code ? ` (${response.error.code})` : ""}\n`);
    return;
  }
  stream.write(formatHumanSuccess(payload as ProfilePilotManagementResponse, action));
}

export function formatHumanSuccess(response: ProfilePilotManagementResponse, action?: ProfilePilotManagementCommand["action"]): string {
  if (!response.ok) return "";
  const data = response.data as Record<string, unknown>;
  if (action === "ping") {
    if (data.mode === "headless-linux") {
      const gw = (data.gateway && typeof data.gateway === "object" ? data.gateway : {}) as { running?: boolean; pid?: number | null };
      return `ProfilePilot 无头 Linux 模式 · CLI ${String(data.app_version || "unknown")} · Gateway ${gw.running ? `运行中 (PID ${gw.pid ?? "?"})` : "未启动"}\n`;
    }
    return `ProfilePilot 正在运行 · App ${String(data.app_version || "unknown")} · Protocol v${String(data.protocol_version || "?")}\n`;
  }
  if (action === "schedule.list" || action === "schedule.delete" || action === "template.list" || action === "material.list") {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  if (action && isSettingsManagementAction(action)) {
    return formatSettingsOutput({ action } as ProfilePilotSettingsCommand, data);
  }
  return formatProfileCliSuccess(response, action);
}

if (require.main === module) {
  void runProfilePilotCli().then((code) => {
    process.exitCode = code;
  });
}
