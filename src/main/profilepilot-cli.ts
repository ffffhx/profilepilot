#!/usr/bin/env node
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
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
import { runGpuiCli } from "./gpui/cli";
import { runFlowCli } from "./flow/cli";
import {
  HeadlessProfileService,
  isHeadlessLinuxCliMode,
  runGatewayCli,
  supportsHeadlessManagementCommand
} from "./headless-profile-service";
import { resolveBrowserExecutable, resolveXvfbExecutable } from "./chrome-launch";
import path from "node:path";
import { createBrowserDoctor, createApplicationDoctor, type ControlDoctorTarget, type DoctorCheck } from "./control-doctor";
import { buildDriftWarning, RUNNING_CONTROL_BUILD } from "./runtime-identity";
import { runWithControlTrace } from "./control-trace-cli";
import { noteControlTraceCommand, noteControlTraceResponse } from "./control-trace-context";
import type { electronRouting } from "./control-routing";
import { phoneReadiness } from "../shared/phone-readiness";
import type { PhonesSnapshot } from "../shared/phones";
import { parseAgentCliArgs, runAgentCli, type AgentCliRuntime, type AgentCliTransport, type ParsedAgentCliCommand } from "./profilepilot-agent-cli";
import {
  getDiagnosticLogStats,
  readDiagnosticLogs,
  type DiagnosticLogEntry,
  type DiagnosticLogLevel
} from "./diagnostic-log";
import {
  PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS,
  PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES,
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
import { MAC_FULL_DISK_ACCESS_STEPS } from "../shared/native-extension-only";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";

export const PROFILEPILOT_CLI_VERSION = packageMetadata.version;
const REQUEST_TIMEOUT_MS = PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS;
const USAGE_EXIT_CODE = 2;
const SERVER_UNAVAILABLE_EXIT_CODE = 69;
const COMMAND_FAILED_EXIT_CODE = 1;

function phoneWrapperRequestTimeout(command: ProfilePilotManagementCommand): number {
  const action = command.action === "phone" && command.method === "wrapper-action"
    ? (command.params as { action?: { kind?: string; format?: string } } | undefined)?.action : undefined;
  // One native PNG can spend 15 seconds assembling immutable chunks after sync
  // and capture. Only this known read receives more time; input and cleanup keep
  // their existing bound, and neither the transfer TTL nor replay policy changes.
  return action?.kind === "screenshot" && action.format === "png" ? REQUEST_TIMEOUT_MS : 10_000;
}

interface ParsedManagementCliCommand {
  command: ProfilePilotManagementCommand;
  json: boolean;
}

interface ParsedLogsCliCommand {
  local: "logs";
  json: boolean;
  levels: DiagnosticLogLevel[];
  since: number | null;
  limit: number;
  follow: boolean;
}

interface ParsedDoctorCliCommand extends ControlDoctorTarget {
  local: "doctor";
  json: boolean;
  profileId?: string;
  deviceId?: string;
}

export type ParsedCliCommand = ParsedManagementCliCommand | ParsedLogsCliCommand | ParsedDoctorCliCommand | ParsedAgentCliCommand;

export async function runProfilePilotCli(
  args = process.argv.slice(2),
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  runtime: AgentCliRuntime & { homeDir?: string; env?: NodeJS.ProcessEnv; request?: AgentCliTransport } = {}
): Promise<number> {
  // The Windows PowerShell entry transports argv without legacy native quoting
  // or cmd.exe reinterpreting URL/JSON characters. Consume it before any child
  // process can inherit the user's arguments; ordinary entries are unchanged.
  if (args.length === 1 && args[0] === "--profilepilot-argv-env") {
    const env = runtime.env || process.env;
    const encoded = env.PROFILEPILOT_LAUNCHER_ARGV;
    delete env.PROFILEPILOT_LAUNCHER_ARGV;
    try {
      if (!encoded) throw new Error("missing argv");
      const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      if (!Array.isArray(decoded) || decoded.some(value => typeof value !== "string")) throw new Error("invalid argv");
      args = decoded;
    } catch {
      io.stderr.write(`${JSON.stringify({ ok: false, code: "NATIVE_INVALID_REQUEST", error: "PowerShell 启动参数无效，请重新运行 ppilot。" })}\n`);
      return 64;
    }
  }
  return runWithControlTrace(args, io, runtime, runProfilePilotCommand);
}

async function runProfilePilotCommand(args: string[], io: Pick<NodeJS.Process, "stdout" | "stderr">,
  runtime: AgentCliRuntime & { homeDir?: string; env?: NodeJS.ProcessEnv; request?: AgentCliTransport }): Promise<number> {
  const effectiveEnv = runtime.env || process.env;
  const effectiveHomeDir = runtime.homeDir || resolveProfilePilotHomeDir(undefined, effectiveEnv);
  // Keep the former top-level adb spelling as a compatibility alias.
  if (args[0] === "gateway") {
    return runGatewayCli(args.slice(1), io, effectiveHomeDir, effectiveEnv);
  }
  if (args[0] === "flow") {
    return runFlowCli(args.slice(1), io, {
      homeDir: effectiveHomeDir,
      env: effectiveEnv,
      stdin: runtime.stdin,
      request: runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv))
    });
  }
  if (args[0] === "remote") return runRemoteCli(args.slice(1), io, runtime);
  if (args[0] === "gpui") return runGpuiCli(args.slice(1), runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, 90_000)), io, runtime.stdin, effectiveHomeDir);
  if (args[0] === "desktop") return runDesktopCli(args.slice(1), runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv)), io, runtime.stdin, effectiveHomeDir);
  if (args[0] === "skydive") return runSkydiveCli(args.slice(1), runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv)), io, runtime.stdin);
  const phoneAdb = args[0] === "phone" && args[1] === "adb";
  if (args[0] === "adb" || phoneAdb || args[0] === "phone" && args[1] === "wrap") {
    const request = runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, phoneWrapperRequestTimeout(command)));
    return args[0] === "adb" || phoneAdb ? runAdbCli(args.slice(phoneAdb ? 2 : 1), request, io, effectiveEnv) : runPhoneWrap(args.slice(2), request, io, effectiveEnv);
  }
  if (args[0] === "phone") {
    return runPhoneCli(
      args.slice(1),
      runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, profilePilotManagementCommandTimeoutMs(command, 125_000))),
      io,
      runtime.stdin,
      effectiveHomeDir
    );
  }
  if (args[0] === "electron") {
    return runElectronCli(args.slice(1), io, effectiveEnv, {
      homeDir: runtime.homeDir,
      request: runtime.request || (command => requestProfilePilotManagement(command, effectiveHomeDir, effectiveEnv, 90_000))
    });
  }
  if (args[0] === "browser" && !["profile", "profiles"].includes(args[1])) {
    return runBrowserCli(args.slice(1), io, effectiveEnv);
  }
  // The short command opens chat directly. Keep the explicit agent namespace
  // working for existing scripts alongside ppilot run/list/watch/etc.
  args = normalizeCliArgs(args);
  if (args[0] !== "agent" && (args.includes("--help") || args.includes("-h"))) {
    io.stdout.write(helpText());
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
    } else io.stderr.write(`[ProfilePilot] ${message}\n\n${args[0] === "agent" ? "运行 ppilot --help 查看用法。\n" : helpText()}`);
    return USAGE_EXIT_CODE;
  }

  const homeDir = effectiveHomeDir;
  const env = effectiveEnv;
  if ("local" in parsed && parsed.local === "agent") {
    if (parsed.verb === "chat" && !runtime.request && (runtime.stdin || process.stdin).isTTY) {
      try { await ensureChatService((command, signal) => requestProfilePilotManagement(command, homeDir, env, 1500, signal), homeDir, message => io.stderr.write(message)); }
      catch (error) { io.stderr.write(`[ppilot] ${error instanceof Error ? error.message : error}\n`); return SERVER_UNAVAILABLE_EXIT_CODE; }
    }
    return runAgentCli(parsed, io, runtime.request || ((command, signal) => requestProfilePilotManagement(command, homeDir, env,
      ["task.compact", "task.connection.test"].includes(command.action) ? 120_000 : REQUEST_TIMEOUT_MS, signal)), runtime);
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
  const allowHeadlessFallback =
    !runtime.request &&
    isHeadlessLinuxCliMode(env) &&
    supportsHeadlessManagementCommand(parsed.command);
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
      const headlessService = new HeadlessProfileService({ homeDir, env });
      response = await headlessService.execute(parsed.command);
    } else {
      const payload = {
        ok: false,
        error: {
          code: unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : "PROFILEPILOT_CLI_CONNECTION_ERROR",
          message: unavailable
            ? "无法连接 ProfilePilot。请先启动桌面应用后重试。"
            : candidate?.message || String(error)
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
  if (args[0] === "doctor") {
    const extra = args.slice(1).filter((arg) => arg !== "--json");
    const parsed: ParsedDoctorCliCommand = { local: "doctor", json };
    const fail = (message: string): never => { throw new Error(message); };
    for (let i = 0; i < extra.length; i++) {
      const flagToken = splitLongFlag(extra[i]);
      if (!flagToken) throw new Error(`doctor 不支持参数：${extra[i]}`);
      const key = flagToken.flag;
      const resolved = resolveLongFlagValue(extra, i, flagToken, { onError: fail, missingMessage: `${key} 需要目标参数。` });
      const value = resolved.value;
      i = resolved.nextIndex;
      if (key === "--profile" && !parsed.profileId) parsed.profileId = value;
      else if (key === "--device" && !parsed.deviceId) parsed.deviceId = value;
      else if (key === '--electron' && !parsed.electronId) parsed.electronId = value;
      else if (key === '--window' && !parsed.windowId && /^[a-f0-9]{32}$/.test(value)) parsed.windowId = value;
      else if (key === '--gpui' && !parsed.gpuiTarget) parsed.gpuiTarget = value;
      else if (key === '--session' && !parsed.sessionId && /^[A-Za-z0-9._:-]{1,100}$/.test(value)) parsed.sessionId = value;
      else if (key === '--route' && !parsed.route && ['browser', 'phone', 'electron', 'desktop', 'gpui'].includes(value)) parsed.route = value as ControlDoctorTarget['route'];
      else throw new Error(`doctor 不支持参数：${key}`);
    }
    const targets = [parsed.profileId && 'browser', parsed.deviceId && 'phone', parsed.electronId && 'electron', parsed.windowId && 'desktop', parsed.gpuiTarget && 'gpui'].filter(Boolean);
    if (targets.length > 1 || parsed.route && targets.length && targets[0] !== parsed.route) throw new Error('doctor 一次选择一个目标；--route 必须与 --profile/--device/--electron/--window/--gpui 一致。');
    return parsed;
  }
  const positionals = args.filter((arg) => arg !== "--json" && arg !== "--yes");
  if (positionals[0] === "status" && positionals.length === 1) {
    return { json, command: { action: "ping" } };
  }
  const noun = positionals[0];
  const verb = positionals[1];
  if (noun === "app") {
    if (positionals.length !== 2 || !["status", "quit", "restart"].includes(verb)) throw new Error("用法：ppilot app <status|quit|restart> [--json]。");
    return {json, command: {action: "app", method: verb as "status" | "quit" | "restart"}};
  }
  if (noun === "schedule" || noun === "schedules") {
    if (verb === "list" && positionals.length === 2) return { json, command: { action: "schedule.list" } };
    if (verb === "delete" && positionals.length === 3) {
      if (!yes) throw new Error("schedule delete 需要显式传入 --yes。");
      return { json, command: { action: "schedule.delete", id: requiredValue(positionals[2], "schedule delete 需要定时任务 ID") } };
    }
    throw new Error("用法：ppilot schedule <list|delete <ID> --yes> [--json]。");
  }
  if (noun === "template" || noun === "templates") {
    if (verb === "list" && positionals.length === 2) return { json, command: { action: "template.list" } };
    throw new Error("用法：ppilot template list [--json]。");
  }
  if (noun === "material" || noun === "materials") {
    if (verb === "list" && positionals.length === 2) return { json, command: { action: "material.list" } };
    throw new Error("用法：ppilot material list [--json]。");
  }
  if ((noun !== "profile" && noun !== "profiles") || !verb) {
    throw new Error("用法错误：请使用 profile <list|get|create|rename|configure|start|stop|sync|delete>。");
  }
  if (verb === "list" && positionals.length === 2) {
    return { json, command: { action: "profile.list" } };
  }
  if (verb === "default") {
    if (positionals.length > 3) throw new Error("用法：profile default [名称|ID|--clear]。");
    return { json, command: { action: "profile.default", ...(positionals[2] !== undefined ? { selector: positionals[2] === "--clear" ? null : requiredValue(positionals[2], "需要 Profile 名称或 ID") } : {}) } };
  }
  if (verb === "get" || verb === "stop" || verb === "delete") {
    const selector = requiredValue(positionals[2], `${verb} 需要 Profile 名称或 ID`);
    if (positionals.length !== 3) throw new Error(`${verb} 只接受一个 Profile 名称或 ID。`);
    const action = `profile.${verb}` as "profile.get" | "profile.stop" | "profile.delete";
    return {
      json,
      command: action === "profile.delete"
        ? { action, selector, confirmed: yes }
        : { action, selector }
    };
  }
  if (verb === "start") {
    const rest = positionals.slice(2);
    let selector: string | undefined;
    let cdp = false;
    let cdpPort: number | undefined;
    let background = false;
    let headless = false;
    let headed = false;
    let xvfb = false;
    let noSandbox = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--cdp") {
        if (cdp) throw new Error("start 不能重复指定 --cdp。");
        cdp = true;
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          if (selector !== undefined) {
            cdpPort = parseCliCdpPort(next);
            i += 1;
          } else if (/^\d+$/.test(next) && rest.slice(i + 2).some((token) => !token.startsWith("--"))) {
            cdpPort = parseCliCdpPort(next);
            i += 1;
          }
        }
      } else if (arg.startsWith("--cdp=")) {
        if (cdp) throw new Error("start 不能重复指定 --cdp。");
        cdp = true;
        cdpPort = parseCliCdpPort(arg.slice("--cdp=".length));
      } else if (arg === "--background") {
        if (background) throw new Error("start 不能重复指定 --background。");
        background = true;
      } else if (arg === "--headless") {
        if (headless) throw new Error("start 不能重复指定 --headless。");
        headless = true;
      } else if (arg === "--headed") {
        if (headed) throw new Error("start 不能重复指定 --headed。");
        headed = true;
      } else if (arg === "--xvfb") {
        if (xvfb) throw new Error("start 不能重复指定 --xvfb。");
        xvfb = true;
      } else if (arg === "--no-sandbox") {
        if (noSandbox) throw new Error("start 不能重复指定 --no-sandbox。");
        noSandbox = true;
      } else if (!arg.startsWith("--") && selector === undefined) {
        selector = arg;
      } else {
        throw new Error("start 用法：profile start <名称|ID> [--cdp [端口]] [--background] [--headless|--headed] [--xvfb] [--no-sandbox] [--json]");
      }
    }
    if (headless && (headed || xvfb)) {
      throw new Error("--headless 不能与 --headed 或 --xvfb 同时指定。");
    }
    const command: ProfilePilotManagementCommand & { background?: boolean } = {
      action: "profile.start",
      selector: requiredValue(selector, "start 需要 Profile 名称或 ID"),
      ...(cdp ? { cdp: true } : {}),
      ...(cdpPort !== undefined ? { cdpPort } : {}),
      ...(background ? { background: true } : {}),
      ...(headless ? { headless: true } : {}),
      ...(headed ? { headed: true } : {}),
      ...(xvfb ? { xvfb: true } : {}),
      ...(noSandbox ? { noSandbox: true } : {})
    };
    return { json, command };
  }
  if (verb === "configure") {
    let hideValue: string | undefined;
    if (positionals.length === 5 && positionals[3] === "--hide-automation") {
      hideValue = positionals[4];
    } else if (positionals.length === 4 && positionals[3].startsWith("--hide-automation=")) {
      hideValue = positionals[3].slice("--hide-automation=".length);
    }
    if (!hideValue || !["on", "off"].includes(hideValue)) {
      throw new Error("configure 需要 <名称|ID> --hide-automation <on|off>；保存后下次启动生效。");
    }
    return { json, command: {
      action: "profile.configure",
      selector: requiredValue(positionals[2], "configure 需要 Profile 名称或 ID"),
      hideAutomation: hideValue === "on"
    } };
  }
  if (verb === "create") {
    const rest = positionals.slice(2);
    let name: string | undefined;
    let browserKind: import("../shared/types").BrowserKind | undefined;
    const fail = (message: string): never => { throw new Error(message); };
    for (let i = 0; i < rest.length; i++) {
      const parsedFlag = splitLongFlag(rest[i]);
      if (parsedFlag?.flag === "--name") {
        const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "create 需要名称" });
        name = resolved.value;
        i = resolved.nextIndex;
      } else if (parsedFlag?.flag === "--browser") {
        const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: "--browser 只支持 chrome、edge、brave 或 chromium。" });
        const candidate = resolved.value;
        i = resolved.nextIndex;
        if (!["chrome", "edge", "brave", "chromium"].includes(String(candidate))) {
          throw new Error("--browser 只支持 chrome、edge、brave 或 chromium。");
        }
        browserKind = candidate as import("../shared/types").BrowserKind;
      } else if (!rest[i].startsWith("--") && name === undefined) {
        name = rest[i];
      } else {
        throw new Error("create 用法：profile create --name <名称> [--browser chrome|edge|brave|chromium]");
      }
    }
    return {
      json,
      command: {
        action: "profile.create",
        name: requiredValue(name, "create 需要 --name <名称>"),
        ...(browserKind ? { browserKind } : {})
      }
    };
  }
  if (verb === "sync") {
    const usage = "sync 用法：profile sync --from <来源名称|ID> --to <目标名称|ID> [--json]；目标只能是本工具创建的独立 Profile。";
    const rest = positionals.slice(2);
    let source: string | undefined;
    let target: string | undefined;
    const fail = (message: string): never => { throw new Error(message); };
    for (let i = 0; i < rest.length; i++) {
      const parsedFlag = splitLongFlag(rest[i]);
      if (parsedFlag?.flag === "--from" && source === undefined) {
        const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: usage });
        source = resolved.value;
        i = resolved.nextIndex;
      } else if (parsedFlag?.flag === "--to" && target === undefined) {
        const resolved = resolveLongFlagValue(rest, i, parsedFlag, { onError: fail, missingMessage: usage });
        target = resolved.value;
        i = resolved.nextIndex;
      } else {
        throw new Error(usage);
      }
    }
    return {
      json,
      command: { action: "profile.sync", source: requiredValue(source, usage), target: requiredValue(target, usage) }
    };
  }
  if (verb === "rename") {
    if (positionals.length !== 4) throw new Error("rename 需要 Profile 名称或 ID，以及新名称。");
    return {
      json,
      command: {
        action: "profile.rename",
        selector: requiredValue(positionals[2], "rename 需要 Profile 名称或 ID"),
        name: requiredValue(positionals[3], "rename 需要新名称")
      }
    };
  }
  throw new Error(`不支持的 profile 命令：${verb}`);
}

function normalizeCliArgs(args: string[]): string[] {
  if (args[0] === "browser" && ["profile", "profiles"].includes(args[1])) return args.slice(1);
  if (!args.length) return ["agent", "chat"];
  if (["run", "chat", "list", "show", "watch", "reply", "resume", "pause", "cancel", "takeover", "send"].includes(args[0])) {
    return ["agent", ...args];
  }
  if (["--profile", "--resume", "--prompt-file", "--authorization", "--minutes", "--actions", "--budget", "--screen-reader", "--reduced-motion", "--"].includes(args[0])) {
    return ["agent", "chat", ...args];
  }
  return args;
}

function parseLogsArgs(args: string[], json: boolean): ParsedLogsCliCommand {
  const levels: DiagnosticLogLevel[] = [];
  let since: number | null = null;
  let limit = 200;
  let follow = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") continue;
    if (arg === "--follow" || arg === "-f") {
      follow = true;
      continue;
    }
    if (arg === "--level") {
      const value = args[index + 1];
      if (!isDiagnosticLogLevel(value)) throw new Error("--level 只支持 debug、info、warn 或 error。");
      levels.push(value);
      index += 1;
      continue;
    }
    if (arg === "--since") {
      since = parseSince(args[index + 1]);
      index += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value <= 0 || value > 5_000) {
        throw new Error("--limit 必须是 1 到 5000 之间的整数。");
      }
      limit = value;
      index += 1;
      continue;
    }
    throw new Error(`logs 不支持参数：${arg}`);
  }
  return { local: "logs", json, levels, since, limit, follow };
}

function parseSince(value: string | undefined, now = Date.now()): number {
  const normalized = String(value || "").trim();
  const relative = /^(\d+)(s|m|h|d)$/i.exec(normalized);
  if (relative) {
    const units: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
    return now - Number(relative[1]) * units[relative[2].toLowerCase()];
  }
  const absolute = Date.parse(normalized);
  if (Number.isFinite(absolute)) return absolute;
  throw new Error("--since 需要相对时间（如 30m、2h、7d）或 ISO 时间。");
}

function isDiagnosticLogLevel(value: string | undefined): value is DiagnosticLogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

async function runLogsCommand(
  parsed: ParsedLogsCliCommand,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  homeDir: string,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const read = (): DiagnosticLogEntry[] => readDiagnosticLogs({
    homeDir,
    env,
    since: parsed.since,
    levels: parsed.levels,
    limit: parsed.limit
  });
  let entries = read();
  writeLogEntries(io.stdout, entries, parsed.json);
  if (!parsed.follow) {
    if (!parsed.json && !entries.length) io.stdout.write("没有匹配的诊断日志。\n");
    return;
  }

  const seen = new Set(entries.map(logEntryIdentity));
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      entries = read();
      const fresh = entries.filter((entry) => !seen.has(logEntryIdentity(entry)));
      for (const entry of fresh) seen.add(logEntryIdentity(entry));
      while (seen.size > 10_000) seen.delete(seen.values().next().value as string);
      writeLogEntries(io.stdout, fresh, parsed.json);
    }, 500);
    const finish = (): void => {
      clearInterval(timer);
      process.off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

function writeLogEntries(
  stream: Pick<NodeJS.WriteStream, "write">,
  entries: DiagnosticLogEntry[],
  json: boolean
): void {
  for (const entry of entries) {
    if (json) {
      stream.write(`${JSON.stringify(entry)}\n`);
      continue;
    }
    const details = entry.details === undefined ? "" : `\n  ${JSON.stringify(entry.details)}`;
    stream.write(`${entry.timestamp} ${entry.level.toUpperCase().padEnd(5)} ${entry.component}/${entry.event} ${entry.message}${details}\n`);
  }
}

function logEntryIdentity(entry: DiagnosticLogEntry): string {
  return `${entry.timestamp}\0${entry.pid}\0${entry.level}\0${entry.component}\0${entry.event}\0${entry.message}`;
}

export interface ProfilePilotDoctorReport {
  status: "ok" | "warning" | "error";
  checked_at: string;
  cli_version: string;
  build: typeof RUNNING_CONTROL_BUILD;
  checks: DoctorCheck[];
  browser: Awaited<ReturnType<typeof createBrowserDoctor>>;
  phones: { devices: unknown[]; error?: string };
  applications: Awaited<ReturnType<typeof createApplicationDoctor>>;
  runtime: {
    node: string;
    platform: string;
    arch: string;
  };
  app: {
    running: boolean;
    version: string | null;
    protocol_version: number | null;
    pid: number | null;
    error: string | null;
    build?: { buildId?: string; entry?: string; runtime?: string } | null;
  };
  logs: ReturnType<typeof getDiagnosticLogStats> & {
    recent_errors: number;
    latest_error: Pick<DiagnosticLogEntry, "timestamp" | "component" | "event" | "message"> | null;
  };
}

export async function createDoctorReport(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  target: ControlDoctorTarget = {},
  transport?: AgentCliTransport
): Promise<ProfilePilotDoctorReport> {
  const defaultHome = resolveProfilePilotHomeDir(undefined, env);
  const resolvedHome = homeDir || defaultHome;
  const request = (command: ProfilePilotManagementCommand, timeout = 3000) => transport ? transport(command) : requestProfilePilotManagement(command, resolvedHome, env, timeout);
  let appStatus: ProfilePilotDoctorReport["app"];
  try {
    const response = await request({ action: "ping" });
    if (!response.ok) throw new Error(`${response.error.message} (${response.error.code})`);
    const data = response.data as Record<string, unknown>;
    appStatus = {
      running: true,
      version: typeof data.app_version === "string" ? data.app_version : null,
      protocol_version: typeof data.protocol_version === "number" ? data.protocol_version : null,
      pid: typeof data.pid === "number" ? data.pid : null,
      error: null,
      build: data.build && typeof data.build === "object" ? data.build : null
    };
  } catch (error) {
    const candidate = error as NodeJS.ErrnoException;
    appStatus = {
      running: false,
      version: null,
      protocol_version: null,
      pid: null,
      error: candidate.code === "ENOENT" || candidate.code === "ECONNREFUSED" || candidate.code === "EPIPE"
        ? "ProfilePilot 桌面应用未运行"
        : candidate.message || String(error)
    };
  }
  const recentErrors = readDiagnosticLogs({
    homeDir: resolvedHome,
    env,
    since: Date.now() - 24 * 60 * 60 * 1_000,
    levels: ["error"],
    limit: 5_000
  });
  const latestError = recentErrors.at(-1);
  const checks: DoctorCheck[] = [];
  const headlessLinux = isHeadlessLinuxCliMode(env);
  if (headlessLinux && !appStatus.running) {
    const chromeExecutable = resolveBrowserExecutable("chrome", env, "linux");
    const xvfbExecutable = resolveXvfbExecutable(env, "linux");
    const displayValue = env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim() || null;
    checks.push({
      id: "linux-headless-mode",
      status: "ok",
      message: "无头 Linux 独立模式：无需 Electron 桌面应用，通过 Node browser-gateway-daemon 管理 Profile。"
    });
    checks.push({
      id: "linux-chrome",
      status: chromeExecutable ? "ok" : "warning",
      message: chromeExecutable ? `已发现浏览器可执行文件：${chromeExecutable}` : "未找到 Chrome / Chromium 可执行文件。",
      ...(chromeExecutable ? {} : { nextStep: "安装 google-chrome 或 chromium，或设置 CHROME_BINARY。" })
    });
    checks.push({
      id: "linux-display",
      status: "ok",
      message: displayValue
        ? `当前有图形显示（${displayValue}），默认仍使用 --headless=new；需要交互登录时可加 --headed。`
        : xvfbExecutable
          ? `无图形显示环境，默认使用 --headless=new；已发现 Xvfb（${xvfbExecutable}），支持 --headed/--xvfb 交互登录。`
          : "无图形显示环境，默认使用 --headless=new；如需 --headed 交互登录请先安装 xvfb 或设置 DISPLAY。"
    });
  } else {
    const aligned = RUNNING_CONTROL_BUILD.buildId && appStatus.build?.buildId === RUNNING_CONTROL_BUILD.buildId;
    checks.push({ id: "desktop-build", status: aligned ? "ok" : "warning", message: aligned ? "桌面与 CLI 的实际运行构建一致。" : "桌面与 CLI 构建不同或尚未确认。",
      ...(aligned ? {} : { nextStep: "核对运行路径，更新 CLI 后重启桌面；浏览器扩展路径可独立于桌面运行。" }) });
  }
  const browserRoot = env.PROFILEPILOT_NATIVE_ROOT || (env.CPM_DATA_DIR ? path.join(env.CPM_DATA_DIR, "browser-tasks") : resolvedHome !== defaultHome ? path.join(resolvedHome, ".profilepilot", "browser-tasks") : undefined);
  const [browser, phones, applications] = await Promise.all([
    createBrowserDoctor({ root: browserRoot, profileId: target.profileId, sessionId: target.sessionId }),
    (async (): Promise<ProfilePilotDoctorReport["phones"]> => {
      if (!appStatus.running) return { devices: [], error: "手机控制需要桌面服务运行。" };
      try {
        const response = await request(target.deviceId ? { action: "phone", method: "readiness", params: { id: target.deviceId } } : { action: "phone", method: "list" }, target.deviceId ? 20000 : 6000);
        if (!response.ok) return { devices: [], error: response.error.message };
        return { devices: target.deviceId ? [response.data] : (response.data as PhonesSnapshot).devices.map(device => phoneReadiness(device)) };
      } catch (error) { return { devices: [], error: error instanceof Error ? error.message : String(error) }; }
    })(),
    createApplicationDoctor(target, command => request(command, 6000))
  ]);
  const applicationFailure = applications.selectedRoute === 'electron' ? !!applications.electron?.error
    : applications.selectedRoute === 'desktop' ? !!applications.desktop?.error || ['unsupported', 'repair-required'].includes(applications.desktop?.routing.state || '')
    : applications.selectedRoute === 'gpui' ? !!applications.gpui?.error || !!applications.gpui?.discovery?.error : false;
  const targetFailed = applicationFailure || target.profileId && browser.status === "error" || target.deviceId && (phones.error || phones.devices.some(d => !(d as { readyToStart?: boolean }).readyToStart));
  return {
    status: targetFailed ? "error" : !appStatus.running || recentErrors.length || checks.some(c => c.status !== "ok") || browser.status !== "ok" ? "warning" : "ok",
    checked_at: new Date().toISOString(),
    cli_version: PROFILEPILOT_CLI_VERSION,
    build: RUNNING_CONTROL_BUILD, checks, browser, phones, applications,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch
    },
    app: appStatus,
    logs: {
      ...getDiagnosticLogStats(resolvedHome, env),
      recent_errors: recentErrors.length,
      latest_error: latestError ? {
        timestamp: latestError.timestamp,
        component: latestError.component,
        event: latestError.event,
        message: latestError.message
      } : null
    }
  };
}

function formatDoctorReport(report: ProfilePilotDoctorReport): string {
  const state = report.status === "ok" ? "正常" : report.status === "warning" ? "需要注意" : "异常";
  const app = report.app.running
    ? `运行中 · v${report.app.version || "unknown"} · PID ${report.app.pid || "?"}`
    : `未连接 · ${report.app.error || "原因未知"}`;
  const latest = report.logs.latest_error
    ? `\n最近错误：${report.logs.latest_error.timestamp} ${report.logs.latest_error.component}/${report.logs.latest_error.event} ${report.logs.latest_error.message}`
    : "";
  const routingRows = [
    ...(report.applications.electron?.targets || []).map((target: { id: string; routing: ReturnType<typeof electronRouting> }) => ({ label: target.id, routing: target.routing })),
    ...(report.applications.electron?.routing ? [{ label: 'electron', routing: report.applications.electron.routing }] : []),
    ...(report.applications.desktop ? [{ label: 'desktop', routing: report.applications.desktop.routing }] : []),
    ...(report.applications.gpui ? [{ label: 'gpui', routing: report.applications.gpui.routing }] : [])
  ];
  return [
    `ProfilePilot Doctor：${state}`,
    `桌面应用：${app}`,
    `CLI：v${report.cli_version} · Node ${report.runtime.node} · ${report.runtime.platform}/${report.runtime.arch}`,
    `CLI 路径：${report.build.entry}`,
    ...report.checks.map(check => `${check.id}：${check.message}${check.nextStep ? ` ${check.nextStep}` : ""}`),
    `浏览器诊断：${report.browser.status} · ${report.browser.profiles.length} 个目标`,
    ...report.browser.checks.filter(check => check.status !== "ok").map(check => `${check.id}：${check.message} ${check.nextStep || ""}`),
    ...report.browser.profiles.flatMap(profile => profile.checks.filter(check => check.status !== "ok").map(check => `${profile.profileId} / ${check.id}：${check.message} ${check.nextStep || ""}`)),
    `手机诊断：${report.phones.devices.length} 个目标${report.phones.error ? ` · ${report.phones.error}` : ""}（完整能力信息使用 --json）`,
    ...routingRows.map(({ label, routing }) => `${label}：${routing.state} · ${routing.detail}\n下一步：${report.runtime.platform === 'win32' ? routing.nextCommand.powershell : routing.nextCommand.posix}`),
    `诊断日志：${report.logs.files} 个文件 · ${formatBytes(report.logs.bytes)} · 最近 24 小时 ${report.logs.recent_errors} 个错误`,
    `日志路径：${report.logs.active_file}${latest}`,
    ""
  ].join("\n");
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MiB`;
}

export async function requestProfilePilotManagement(
  command: ProfilePilotManagementCommand,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  // Desktop action --observe includes two admission checks, the input and two
  // native reads. Long iPhone setup/signing/renew commands can take several minutes.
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
  // Phone screenshots are already bounded by the companion transport (8 MiB).
  // Allow its image plus the management envelope without relaxing request limits.
  const maxResponseBytes = command.action === "gpui" ? 33 * 1024 * 1024 : command.action === "desktop" ? 4 * 1024 * 1024 : command.action === "phone" && (command.method === "basic-action" || command.method === "action" && String((command.params as { id?: string })?.id || "").startsWith("iphone-")) ? PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES
    : command.action === "phone" && ["action", "wrapper-action", "camera-command", "camera-sources", "package-info", "packages", "diagnose", "follow-command"].includes(command.method) ? PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES : PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES;
  const response = await new Promise<ProfilePilotManagementResponse & { daemonBuildId?: string }>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = "";
    let settled = false, connected = false;
    const finish = (error?: Error, response?: ProfilePilotManagementResponse): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      if (error) reject(error);
      else if (response) resolve(response);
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
      // Pre-envelope daemons already report their startup manifest on ping.
      // Probe read-only; a failed probe cannot replace the original result.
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
      const gw = (data.gateway && typeof data.gateway === "object" ? data.gateway : {}) as { running?: boolean; pid?: number | null; ports?: number[] };
      return `ProfilePilot 无头 Linux 模式 · CLI ${String(data.app_version || "unknown")} · Gateway ${gw.running ? `运行中 (PID ${gw.pid ?? "?"})` : "未启动"}\n`;
    }
    return `ProfilePilot 正在运行 · App ${String(data.app_version || "unknown")} · Protocol v${String(data.protocol_version || "?")}\n`;
  }
  if (action === "profile.list") {
    const profiles = Array.isArray(data.profiles) ? data.profiles as Array<Record<string, unknown>> : [];
    const metadata = data.native_profile_metadata as { status?: unknown; error_code?: unknown } | undefined;
    const extensionOnly = Array.isArray(data.extension_only_profiles) ? data.extension_only_profiles as Array<Record<string, unknown>> : [];
    const extensionRows = extensionOnly.map(profile => `${(profile.connected ? "已连接" : "未连接").padEnd(5)}  ${"仅扩展连接".padEnd(8)}  ${String(profile.name)}  ${String(profile.id)}  （只读${profile.connected ? "，可用 ppilot browser --profile 使用" : "，扩展当前未连接"}）`);
    const reason = metadata?.status === "permission_denied" ? "无读取权限" : metadata?.status === "invalid" ? "清单格式无法识别" : `读取失败${typeof metadata?.error_code === "string" ? ` ${metadata.error_code}` : ""}`;
    const grant = metadata?.status === "permission_denied" && process.platform === "darwin" ? `如需完整列表：${MAC_FULL_DISK_ACCESS_STEPS}\n` : "";
    const note = metadata && typeof metadata.status === "string"
      ? `注意：未能读取系统 Chrome 的 Profile 清单（${reason}），系统 Profile 的名称和管理操作暂不可用；${extensionRows.length ? "上面列出的是扩展上报的连接。" : "已连接的扩展可用 ppilot browser status 查看。"}\n${grant}`
      : "";
    if (!profiles.length && !extensionRows.length) return `没有可用 Profile。\n${note}`;
    const rows = profiles.map((profile) => {
      const state = profile.running ? "运行中" : "未运行";
      const access = profile.agent_access === "blocked" ? "Agent 禁止" : "Agent 可用";
      return `${profile.is_agent_default ? "[默认] " : ""}${state.padEnd(5)}  ${access.padEnd(8)}  ${String(profile.name)}  ${String(profile.id)}`;
    });
    return `${[...rows, ...extensionRows].join("\n")}\n${note}`;
  }
  if (action === "profile.default") {
    const saved = data.saved as { id: string; name: string } | null;
    return saved ? `默认 Profile：${saved.name} · ${saved.id}${data.profile ? "" : " · 当前不可用"}\n` : "尚未设置默认 Profile。\n";
  }
  if (action === "profile.get") {
    return `${formatProfile(data.profile as Record<string, unknown>)}\n`;
  }
  if (action === "profile.sync") {
    const source = data.source as Record<string, unknown> | undefined;
    const target = data.profile as Record<string, unknown> | undefined;
    const copied = Array.isArray(data.copied) ? data.copied as Array<Record<string, unknown>> : [];
    const skipped = Array.isArray(data.skipped) ? data.skipped as Array<Record<string, unknown>> : [];
    const lines = copied.map(item => `  已同步  ${String(item.label)}`);
    return `${data.changed === false ? "无需变更" : "同步完成"}：${String(source?.name || "")} → ${String(target?.name || "")}，同步 ${copied.length} 项，跳过 ${skipped.length} 项。\n${lines.length ? `${lines.join("\n")}\n` : ""}下一步：ppilot browser profile start "${String(target?.name || "")}" --cdp --background，然后打开页面核对登录状态。\n`;
  }
  if (action === "profile.delete") {
    const deleted = data.deleted_profile as Record<string, unknown>;
    return `已删除 Profile“${String(deleted?.name || "") }”${data.recoverable ? "，数据已移入废纸篓" : ""}。\n`;
  }
  if (action === "schedule.list" || action === "schedule.delete" || action === "template.list" || action === "material.list") {
    return `${JSON.stringify(data, null, 2)}\n`;
  }
  const profile = data.profile as Record<string, unknown>;
  const changed = data.changed === false ? "无需变更" : "完成";
  return `${changed}：${formatProfile(profile)}\n`;
}

function formatProfile(profile: Record<string, unknown> | undefined): string {
  if (!profile) return "Profile 状态未知";
  const cdp = typeof profile.cdp_port === "number" ? ` · CDP ${profile.cdp_port}` : "";
  return `${String(profile.name)} · ${profile.running ? "运行中" : "未运行"}${cdp} · ${String(profile.id)}`;
}

function parseCliCdpPort(raw: string): number {
  const value = String(raw || "").trim();
  if (!/^\d+$/.test(value)) throw new Error("--cdp 端口必须是 1024-65535 之间的整数。");
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("--cdp 端口必须是 1024-65535 之间的整数。");
  }
  return port;
}

function requiredValue(value: string | undefined, message: string): string {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(message);
  return normalized;
}

function helpText(): string {
  return `ppilot · ProfilePilot CLI ${PROFILEPILOT_CLI_VERSION}

用法：
  ppilot                                      进入对话并选择 Profile
  ppilot --profile <名称|ID>                   使用指定 Profile 对话
  ppilot --resume <任务ID>                     继续已有对话
  ppilot browser <method>                     ppilot browser CLI：扩展 / Gateway 统一浏览器控制
  ppilot browser --help                       浏览器命令与会话说明
  ppilot browser profile <操作>               Profile 查询、创建、重命名、配置、启动、停止、删除
  ppilot gateway <start|status|ping|stop>     管理独立 Browser Gateway 守护进程（纯 Node，无头 Linux 无需 Electron）
  ppilot electron --help                      Electron 应用窗口控制与会话说明
  ppilot desktop --help                       本机 Windows / macOS 桌面、原生窗口与控件
  ppilot skydive --help                       Skydive 浮窗（Blossom）、屏幕标注（Ink）与 Agent 光标
  ppilot gpui --help                          GPUI 应用元素树、交互、截图与性能调试
  ppilot remote --help                        远程电脑、浏览器、Electron 与 Windows 控件
  ppilot phone --help                         ppilot phone CLI：Android / iPhone 设备、会话与手机控制
  ppilot phone wrap --help                    为脚本或工具建立手机控制会话
  ppilot phone adb --help                     ADB 兼容命令
  ppilot flow --help                          ppilot flow CLI v1.0：跨 6 端 AI 肌肉记忆（录制、编译、校验、回放、导入导出与自愈治理）
  ppilot <run|chat|list|show|watch|reply|resume|pause|cancel|takeover|send> [参数]
  ppilot schedule <list|delete <ID> --yes> [--json]
  ppilot template list [--json]
  ppilot material list [--json]
  ppilot chat --help
  ppilot status [--json]
  ppilot app <status|quit|restart> [--json]
  ppilot trace report [--since 14d] [--task-kind real|verification] [--json]
  控制命令的路由前可加 --task-kind real|verification --task-id TASK --operation-id STEP；恢复步骤可加 --recovery-of STEP。
  ppilot doctor [--profile ID | --device ID | --electron NAME_OR_ID | --window ID | --gpui TARGET_ID]
                [--route browser|phone|electron|desktop|gpui] [--session TASK] [--json]
  ppilot logs [--level <级别>] [--since <时间>] [--limit <数量>] [--follow] [--json]
  ppilot browser profile default [名称|ID|--clear] [--json]
  ppilot browser profile list [--json]
  ppilot browser profile get <名称|ID> [--json]
  ppilot browser profile create --name <名称> [--browser chrome|edge|brave|chromium] [--json]
  ppilot browser profile rename <名称|ID> <新名称> [--json]
  ppilot browser profile configure <名称|ID> --hide-automation <on|off> [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--background] [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--headless|--headed] [--xvfb] [--no-sandbox] [--json]
  ppilot browser profile stop <名称|ID> [--json]
  ppilot browser profile sync --from <来源名称|ID> --to <目标名称|ID> [--json]
  ppilot browser profile delete <名称|ID> --yes [--json]

说明：
  ppilot profile <操作> 保留为 ppilot browser profile <操作> 的兼容入口。
  对话需要交互终端；任务与桌面应用同步，桌面应用需保持运行。
  logs 可在桌面应用未运行时读取本地脱敏诊断日志；--since 支持 30m、2h、7d 或 ISO 时间。
  doctor 检查桌面应用连接、版本、运行环境和最近 24 小时错误。
  doctor 的路由/下一步只读发现，不接管、恢复、重启或切换工具；优先专用 Skill/API/CLI，界面使用目标入口。
  修改操作仅支持 ProfilePilot 创建的独立 Profile。
  --hide-automation 持久保存 Chromium 自动化标记设置，下次启动生效，不保证通过网站验证。
  系统 Profile 和子 Profile 可以查询，但不能通过 Profile 管理命令修改。
  profile sync 把来源的登录数据复制到目标并覆盖目标原有账号数据；目标只能是已停止的独立 Profile，系统 Profile 只能作来源。
  CLI 通过本机受保护 Socket 调用正在运行的 ProfilePilot，不会直接修改 profiles.json。
`;
}

if (require.main === module) {
  void runProfilePilotCli().then((code) => {
    process.exitCode = code;
  });
}
