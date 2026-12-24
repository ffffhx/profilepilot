import path from "node:path";
import packageMetadata from "../../package.json";
import { createBrowserDoctor, createApplicationDoctor, type ControlDoctorTarget, type DoctorCheck } from "./control-doctor";
import { RUNNING_CONTROL_BUILD } from "./runtime-identity";
import type { electronRouting } from "./control-routing";
import { phoneReadiness } from "../shared/phone-readiness";
import type { PhonesSnapshot } from "../shared/phones";
import type { AgentCliTransport } from "./profilepilot-agent-cli";
import {
  getDiagnosticLogStats,
  readDiagnosticLogs,
  type DiagnosticLogEntry,
  type DiagnosticLogLevel
} from "./diagnostic-log";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import { isHeadlessLinuxCliMode } from "./headless-profile-service";
import { resolveBrowserExecutable, resolveXvfbExecutable } from "./chrome-launch";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";

export interface ParsedLogsCliCommand {
  local: "logs";
  json: boolean;
  levels: DiagnosticLogLevel[];
  since: number | null;
  limit: number;
  follow: boolean;
}

export interface ParsedDoctorCliCommand extends ControlDoctorTarget {
  local: "doctor";
  json: boolean;
  profileId?: string;
  deviceId?: string;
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

export function parseDoctorArgs(args: string[], json: boolean): ParsedDoctorCliCommand {
  const extra = args.filter((arg) => arg !== "--json");
  const parsed: ParsedDoctorCliCommand = { local: "doctor", json };
  const fail = (message: string): never => { throw new Error(message); };
  for (let i = 0; i < extra.length; i += 1) {
    const flagToken = splitLongFlag(extra[i]);
    if (!flagToken) throw new Error(`doctor 不支持参数：${extra[i]}`);
    const key = flagToken.flag;
    const resolved = resolveLongFlagValue(extra, i, flagToken, { onError: fail, missingMessage: `${key} 需要目标参数。` });
    const value = resolved.value;
    i = resolved.nextIndex;
    if (key === "--profile" && !parsed.profileId) parsed.profileId = value;
    else if (key === "--device" && !parsed.deviceId) parsed.deviceId = value;
    else if (key === "--electron" && !parsed.electronId) parsed.electronId = value;
    else if (key === "--window" && !parsed.windowId && /^[a-f0-9]{32}$/.test(value)) parsed.windowId = value;
    else if (key === "--gpui" && !parsed.gpuiTarget) parsed.gpuiTarget = value;
    else if (key === "--session" && !parsed.sessionId && /^[A-Za-z0-9._:-]{1,100}$/.test(value)) parsed.sessionId = value;
    else if (key === "--route" && !parsed.route && ["browser", "phone", "electron", "desktop", "gpui"].includes(value)) {
      parsed.route = value as ControlDoctorTarget["route"];
    } else {
      throw new Error(`doctor 不支持参数：${key}`);
    }
  }
  const targets = [
    parsed.profileId && "browser",
    parsed.deviceId && "phone",
    parsed.electronId && "electron",
    parsed.windowId && "desktop",
    parsed.gpuiTarget && "gpui"
  ].filter(Boolean);
  if (targets.length > 1 || (parsed.route && targets.length && targets[0] !== parsed.route)) {
    throw new Error("doctor 一次选择一个目标；--route 必须与 --profile/--device/--electron/--window/--gpui 一致。");
  }
  return parsed;
}

export function parseLogsArgs(args: string[], json: boolean): ParsedLogsCliCommand {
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

export async function runLogsCommand(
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

export async function createDoctorReportWithRequester(
  requester: (command: ProfilePilotManagementCommand, homeDir: string, env: NodeJS.ProcessEnv, timeoutMs: number) => ReturnType<AgentCliTransport>,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  target: ControlDoctorTarget = {},
  transport?: AgentCliTransport
): Promise<ProfilePilotDoctorReport> {
  const defaultHome = resolveProfilePilotHomeDir(undefined, env);
  const resolvedHome = homeDir || defaultHome;
  const request = (command: ProfilePilotManagementCommand, timeout = 3000) => (
    transport ? transport(command) : requester(command, resolvedHome, env, timeout)
  );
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
    checks.push({
      id: "desktop-build",
      status: aligned ? "ok" : "warning",
      message: aligned ? "桌面与 CLI 的实际运行构建一致。" : "桌面与 CLI 构建不同或尚未确认。",
      ...(aligned ? {} : { nextStep: "核对运行路径，更新 CLI 后重启桌面；浏览器扩展路径可独立于桌面运行。" })
    });
  }
  const browserRoot = env.PROFILEPILOT_NATIVE_ROOT || (env.CPM_DATA_DIR ? path.join(env.CPM_DATA_DIR, "browser-tasks") : resolvedHome !== defaultHome ? path.join(resolvedHome, ".profilepilot", "browser-tasks") : undefined);
  const [browser, phones, applications] = await Promise.all([
    createBrowserDoctor({ root: browserRoot, profileId: target.profileId, sessionId: target.sessionId }),
    (async (): Promise<ProfilePilotDoctorReport["phones"]> => {
      if (!appStatus.running) return { devices: [], error: "手机控制需要桌面服务运行。" };
      try {
        const response = await request(target.deviceId ? { action: "phone", method: "readiness", params: { id: target.deviceId } } : { action: "phone", method: "list" }, target.deviceId ? 20000 : 6000);
        if (!response.ok) return { devices: [], error: response.error.message };
        return { devices: target.deviceId ? [response.data] : (response.data as PhonesSnapshot).devices.map((device) => phoneReadiness(device)) };
      } catch (error) {
        return { devices: [], error: error instanceof Error ? error.message : String(error) };
      }
    })(),
    createApplicationDoctor(target, (command) => request(command, 6000))
  ]);
  const applicationFailure = applications.selectedRoute === "electron" ? !!applications.electron?.error
    : applications.selectedRoute === "desktop" ? !!applications.desktop?.error || ["unsupported", "repair-required"].includes(applications.desktop?.routing.state || "")
    : applications.selectedRoute === "gpui" ? !!applications.gpui?.error || !!applications.gpui?.discovery?.error : false;
  const targetFailed = applicationFailure || (target.profileId && browser.status === "error") || (target.deviceId && (phones.error || phones.devices.some((d) => !(d as { readyToStart?: boolean }).readyToStart)));
  return {
    status: targetFailed ? "error" : !appStatus.running || recentErrors.length || checks.some((c) => c.status !== "ok") || browser.status !== "ok" ? "warning" : "ok",
    checked_at: new Date().toISOString(),
    cli_version: packageMetadata.version,
    build: RUNNING_CONTROL_BUILD,
    checks,
    browser,
    phones,
    applications,
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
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

export function formatDoctorReport(report: ProfilePilotDoctorReport): string {
  const state = report.status === "ok" ? "正常" : report.status === "warning" ? "需要注意" : "异常";
  const app = report.app.running
    ? `运行中 · v${report.app.version || "unknown"} · PID ${report.app.pid || "?"}`
    : `未连接 · ${report.app.error || "原因未知"}`;
  const latest = report.logs.latest_error
    ? `\n最近错误：${report.logs.latest_error.timestamp} ${report.logs.latest_error.component}/${report.logs.latest_error.event} ${report.logs.latest_error.message}`
    : "";
  const routingRows = [
    ...(report.applications.electron?.targets || []).map((target: { id: string; routing: ReturnType<typeof electronRouting> }) => ({ label: target.id, routing: target.routing })),
    ...(report.applications.electron?.routing ? [{ label: "electron", routing: report.applications.electron.routing }] : []),
    ...(report.applications.desktop ? [{ label: "desktop", routing: report.applications.desktop.routing }] : []),
    ...(report.applications.gpui ? [{ label: "gpui", routing: report.applications.gpui.routing }] : [])
  ];
  return [
    `ProfilePilot Doctor：${state}`,
    `桌面应用：${app}`,
    `CLI：v${report.cli_version} · Node ${report.runtime.node} · ${report.runtime.platform}/${report.runtime.arch}`,
    `CLI 路径：${report.build.entry}`,
    ...report.checks.map((check) => `${check.id}：${check.message}${check.nextStep ? ` ${check.nextStep}` : ""}`),
    `浏览器诊断：${report.browser.status} · ${report.browser.profiles.length} 个目标`,
    ...report.browser.checks.filter((check) => check.status !== "ok").map((check) => `${check.id}：${check.message} ${check.nextStep || ""}`),
    ...report.browser.profiles.flatMap((profile) => profile.checks.filter((check) => check.status !== "ok").map((check) => `${profile.profileId} / ${check.id}：${check.message} ${check.nextStep || ""}`)),
    `手机诊断：${report.phones.devices.length} 个目标${report.phones.error ? ` · ${report.phones.error}` : ""}（完整能力信息使用 --json）`,
    ...routingRows.map(({ label, routing }) => `${label}：${routing.state} · ${routing.detail}\n下一步：${report.runtime.platform === "win32" ? routing.nextCommand.powershell : routing.nextCommand.posix}`),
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
