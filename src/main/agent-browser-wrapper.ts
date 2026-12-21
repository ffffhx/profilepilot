#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { controlRecovery } from "../shared/control-recovery";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentControlNotice } from "../shared/types";
import {
  clearAgentBrowserControlWaitStateSync,
  clearAgentBrowserCommandStateSync,
  readAgentBrowserDaemonPidSync,
  readAgentBrowserSessionActivitySync,
  repositoryIdentityFromCwd,
  writeAgentBrowserControlWaitStateSync,
  writeAgentBrowserCommandStateSync,
  writeAgentBrowserSessionActivitySync
} from "./agent-browser-session";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import {
  acquireAgentBrowserProfileLeaseSync,
  assertConfiguredAgentAccessAllowedSync,
  findConfiguredAgentBrowserProfileByPortSync,
  findAvailableAgentBrowserProfileCandidatesSync,
  findAgentBrowserProfileLeaseForSessionSync,
  listAgentBrowserProfileCatalogSync,
  releaseAgentBrowserProfileLeaseSync,
  releaseAgentBrowserProfileLeasesForSessionSync,
  resolveAgentBrowserProfileTargetSync,
  retireAgentBrowserSessionSync,
  retireReplacedAgentBrowserLeaseOwnerSync,
  setConfiguredAgentBrowserProfileBifrostProxySync,
  setAgentBrowserProfileLeasesDelegatedSync,
  type AcquireAgentBrowserProfileLeaseResult,
  type AgentBrowserProfileCandidate,
  type AgentBrowserProfileLease
} from "./agent-browser-lease";
import {
  browserGatewayDaemonIdentityPath,
  clearBrowserGatewayDaemonIdentity,
  ensureBrowserGatewayDaemon,
  readOrCreateBrowserGatewayDaemonIdentity,
  requestBrowserGateway,
  type GatewayControlResponse
} from "./browser-gateway-client";
import { ensureConfiguredGatewayProfileRunning, assertProtectedElectronPort, managedElectronPorts } from "./browser-gateway-driver-runtime";
import { requestCdpVersionInfo } from "./cdp-client";
import {
  canHotUpdateProfileBifrostProxy,
  destroyProfileBifrostProxy,
  ensureProfileBifrostProxy,
  getBifrostSnapshot,
  validateBifrostProxyConfig
} from "./bifrost-proxy";
import { validateUnpackedExtensionPath } from "./unpacked-extension";
import { spawnPortableCommand } from "./portable-command";
import { bundledBrowserExecutable } from "./tasks/browser-runtime";
import { controlTraceContext, noteControlTraceCommand, noteControlTraceResponse } from "./control-trace-context";
import { COMMON_BROWSER_ACTIONS } from "../shared/browser-contract";

export { ensureConfiguredGatewayProfileRunning } from "./browser-gateway-driver-runtime";

const HARD_STOP_CODES = new Set([
  "AGENT_USER_IN_CONTROL",
  "AGENT_TASK_STOPPED",
  "AGENT_DRIVER_RECONNECT_FAILED",
  "PROFILE_AGENT_ACCESS_DISABLED"
]);
const NOTICE_BYPASS_COMMANDS = new Set([
  "auth",
  "completion",
  "completions",
  "doctor",
  "help",
  "install",
  "session",
  "sessions",
  "skills",
  "upgrade",
  "version"
]);
const GATEWAY_ACTIVITY_EXEMPT_COMMANDS = new Set(["close", "connect", "read"]);
const GATEWAY_CONTROLLER_PROXY_ENV_KEYS = new Set([
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "agent_browser_proxy",
  "agent_browser_proxy_bypass"
]);
const OPTIONS_WITH_VALUES = new Set([
  "--browser",
  "--browser-path",
  "--cdp",
  "--config",
  "--format",
  "--log-level",
  "--output",
  "--params",
  "--profile",
  "--profile-dir",
  "--proxy",
  "--proxy-bypass",
  "--listener-port",
  "--rule",
  "--group-rule",
  "--expect-profile",
  "--expect-rule",
  "--expect-url",
  "--expect-login",
  "--reason",
  "--session",
  "--timeout",
  "--target",
  "--user-data-dir",
  "--viewport"
]);
const SAFE_SESSION_RE = /^[A-Za-z0-9._-]+$/;
function gatewayHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicitGatewayHome = env.PROFILEPILOT_GATEWAY_HOME?.trim();
  if (explicitGatewayHome) return path.resolve(explicitGatewayHome);
  return resolveProfilePilotHomeDir(undefined, env);
}
// Handoff can drain a command, clear emulation, and reveal/focus the target in
// three separately bounded phases. Do not abandon the control RPC mid-transition.
const HANDOFF_GATEWAY_TIMEOUT_MS = 18_000;
const HANDOFF_RECONCILE_TIMEOUT_MS = 3_000;

export const PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE = 75;
export const PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE = 64;
export const PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE = 75;

export interface AgentBrowserLeaseContext {
  cdpPort: number;
  session: string;
  acquisition: Extract<AcquireAgentBrowserProfileLeaseResult, { ok: true }>;
}

export interface AgentBrowserAutomaticProfileSwitch {
  from: AgentBrowserProfileLease;
  to: AgentBrowserProfileCandidate;
}

export interface AgentBrowserCommandLeaseResolution {
  args: string[];
  lease: { ok: true; context: AgentBrowserLeaseContext } | { ok: false; lease: AgentBrowserProfileLease } | null;
  automaticSwitch: AgentBrowserAutomaticProfileSwitch | null;
}

export interface ProfilePilotNoticeMatch {
  path: string;
  notice: AgentControlNotice;
}

interface GatewayAgentActivitySnapshot {
  generation: number;
  lastCdpAt: string | null;
  lastCdpMethod: string | null;
}

interface GatewayAgentActivityRead {
  supported: boolean;
  activity: GatewayAgentActivitySnapshot | null;
}

export function sessionFromAgentBrowserArgs(args: string[], env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--session") {
      const value = args[index + 1];
      return safeSessionName(value);
    }
    if (arg.startsWith("--session=")) {
      return safeSessionName(arg.slice("--session=".length));
    }
  }
  return safeSessionName(env.AGENT_BROWSER_SESSION);
}

export function agentBrowserCommandName(args: string[]): string | undefined {
  const index = agentBrowserCommandIndex(args);
  return index === undefined ? undefined : args[index];
}

function agentBrowserCommandIndex(args: string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }
    if (arg === "--") {
      continue;
    }
    if (arg.startsWith("--")) {
      const [option] = arg.split("=", 1);
      if (!arg.includes("=") && (OPTIONS_WITH_VALUES.has(option) || noAutoDialogConsumesValue(args, index))) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    return index;
  }
  return undefined;
}

// agent-browser 0.34 parses mouse coordinates as i32 on every platform. CSS
// coordinates derived from a scaled screenshot can be fractional; validate and
// round before acquiring control, rather than failing halfway through a drag.
export function normalizeAgentBrowserMouseArgs(args: string[]): string[] {
  const index = agentBrowserCommandIndex(args);
  if (index === undefined || args[index] !== "mouse" || args[index + 1] !== "move" || isAgentBrowserHelpInvocation(args)) return args;
  const result = [...args];
  for (const offset of [2, 3]) {
    const value = args[index + offset];
    const number = value && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : NaN;
    const rounded = Math.round(number);
    if (!Number.isFinite(number) || rounded < -2147483648 || rounded > 2147483647) {
      throw Object.assign(new Error("mouse move 需要两个有限的 CSS 坐标（x y）；小数会四舍五入到整数。"), { code: "BROWSER_MOUSE_INVALID_COORDINATES" });
    }
    result[index + offset] = String(rounded);
  }
  return result;
}

export function shouldCheckProfilePilotNotice(args: string[]): boolean {
  if (isAgentBrowserHelpInvocation(args)) return false;
  const command = agentBrowserCommandName(args);
  return Boolean(command && !NOTICE_BYPASS_COMMANDS.has(command));
}

/** Clap exits for these flags before executing a browser command. Only inspect
 * argument positions, never JS source, option values or arguments after --. */
export function isAgentBrowserHelpInvocation(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    if (["--help", "-h", "--version", "-V"].includes(arg)) return true;
    if (OPTIONS_WITH_VALUES.has(arg)) index++;
  }
  return ["help", "version"].includes(agentBrowserCommandName(args) || "");
}

export function managedGatewayAgentBrowserEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isolated = { ...env };
  for (const key of Object.keys(isolated)) {
    if (GATEWAY_CONTROLLER_PROXY_ENV_KEYS.has(key.toLowerCase())) {
      delete isolated[key];
    }
  }
  return isolated;
}

function noAutoDialogConsumesValue(args: string[], index: number): boolean {
  return args[index] === "--no-auto-dialog" && ["true", "false"].includes(args[index + 1]);
}

/** Keep this launch-time setting stable: changing it makes the native driver
 * restart, and an action without --cdp would then launch an unrelated browser. */
function prepareGatewayNoAutoDialog(
  args: string[], env: NodeJS.ProcessEnv, sessionId: string, daemonInstanceId: string,
  homeDir: string, connectionActive: boolean
): { args: string[]; connectArgs: string[] } {
  let requested: boolean | undefined;
  const stripped: string[] = [];
  const commandIndex = agentBrowserCommandIndex(args) ?? args.length;
  const separator = args.indexOf("--");
  const prefixEnd = separator < 0 ? commandIndex : Math.min(separator, commandIndex);
  // Public CLI arguments after the verb are opaque page data (including text
  // that is exactly "--no-auto-dialog"). Only normalize prefix options.
  const prefix = args.slice(0, prefixEnd);
  for (let index = 0; index < prefixEnd; index++) {
    const arg = args[index];
    if (arg === "--no-auto-dialog") {
      requested = noAutoDialogConsumesValue(args, index) ? args[++index] === "true" : true;
    } else {
      stripped.push(arg);
      if (OPTIONS_WITH_VALUES.has(arg) && index + 1 < args.length) stripped.push(args[++index]);
    }
  }
  const envKey = Object.keys(env).find(key => process.platform === "win32"
    ? key.toUpperCase() === "AGENT_BROWSER_NO_AUTO_DIALOG" : key === "AGENT_BROWSER_NO_AUTO_DIALOG");
  const envValue = envKey === undefined ? undefined : env[envKey];
  const explicit = requested !== undefined || envValue !== undefined;
  const statePath = `${browserGatewayDaemonIdentityPath(sessionId, homeDir)}.${daemonInstanceId}.no-auto-dialog.json`;
  const readSetting = (): boolean | undefined => {
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      if (state.daemonInstanceId === daemonInstanceId && typeof state.noAutoDialog === "boolean") return state.noAutoDialog;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    }
    throw gatewayWrapperError("GATEWAY_DRIVER_CONFIG_UNKNOWN", "当前 Session 的 no-auto-dialog 配置记录不可用；未执行浏览器命令，请 complete 后使用新 Session。");
  };
  let pinned = readSetting();
  // Do not guess a pre-upgrade driver's fingerprint. Ordinary implicit commands
  // remain compatible, but an explicit setting requires a fresh known session.
  if (pinned === undefined && connectionActive) {
    if (explicit) throw gatewayWrapperError("GATEWAY_DRIVER_CONFIG_UNKNOWN", "当前活跃 Session 没有 no-auto-dialog 配置记录；未执行浏览器命令，请 complete 后使用新 Session 设置该选项。");
    return { args, connectArgs: [] };
  }
  const desired = requested ?? (explicit || pinned === undefined
    ? Boolean(envValue !== undefined && !["", "0", "false", "no"].includes(envValue.toLowerCase())) || configuredNoAutoDialog(prefix, env)
    : pinned);
  if (pinned === undefined) {
    try {
      // One immutable record per driver identity: concurrent first commands with
      // different settings must not both start native drivers.
      writeFileSync(statePath, JSON.stringify({ daemonInstanceId, noAutoDialog: desired }), { flag: "wx", mode: 0o600 });
      pinned = desired;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      pinned = readSetting();
    }
  }
  if (pinned !== desired) throw gatewayWrapperError(
    "GATEWAY_DRIVER_CONFIG_CONFLICT",
    `当前 Session 的 no-auto-dialog 已固定为 ${pinned}，不能改为 ${desired}；未执行浏览器命令，请 complete 后使用新 Session 更改设置。`
  );
  const canonical = ["--no-auto-dialog", String(pinned)];
  stripped.push(...canonical, ...args.slice(prefixEnd));
  return { args: stripped, connectArgs: canonical };
}

function configuredNoAutoDialog(args: string[], env: NodeJS.ProcessEnv): boolean {
  const read = (file: string): boolean | undefined => {
    try {
      const value = JSON.parse(readFileSync(file, "utf8")).noAutoDialog;
      return typeof value === "boolean" ? value : undefined;
    } catch { return undefined; }
  };
  // agent-browser v0.34: explicit config replaces the default files; otherwise
  // project settings override user settings. Rust dirs uses the Windows profile
  // directory, while Unix honors HOME. Only this one setting is inspected here.
  // This is the native driver's own config location, not Gateway state; a
  // PROFILEPILOT_GATEWAY_HOME override must not change what that driver reads.
  const explicitConfig = optionValue(args, "--config") ?? env.AGENT_BROWSER_CONFIG;
  if (explicitConfig !== undefined) return read(explicitConfig) ?? false;
  const nativeHome = process.platform === "win32" ? os.homedir() : env.HOME || os.homedir();
  return read(path.join(process.cwd(), "agent-browser.json"))
    ?? read(path.join(nativeHome, ".agent-browser", "config.json")) ?? false;
}

export function assertManagedGatewayLaunchOptions(args: string[]): void {
  if (optionValue(args, "--proxy") === undefined && optionValue(args, "--proxy-bypass") === undefined) {
    return;
  }
  throw gatewayWrapperError(
    "GATEWAY_LAUNCH_OPTION_CONFLICT",
    "ProfilePilot Gateway 模式不能把 --proxy/--proxy-bypass 交给 agent-browser 控制器；请在目标 Profile 中配置代理并重启该 Profile"
  );
}

export function gatewaySupportsAgentActivity(response: GatewayControlResponse): boolean {
  const protocolVersion = Number(response.protocolVersion);
  // Activity reporting was introduced in v13. A later policy-only daemon
  // upgrade can be deferred while Chrome is running without blocking drivers.
  return Number.isSafeInteger(protocolVersion) && protocolVersion >= 13;
}

export function cdpPortFromAgentBrowserArgs(args: string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--cdp") {
      return parseCdpPortValue(args[index + 1]);
    }
    if (arg.startsWith("--cdp=")) {
      return parseCdpPortValue(arg.slice("--cdp=".length));
    }
  }

  const positionals = positionalArgs(args);
  if (positionals[0] === "connect") {
    return parseCdpPortValue(positionals[1]);
  }
  return undefined;
}

export function profilePilotNoticePaths(homeDir: string, session: string): string[] {
  return [
    path.join(homeDir, ".agent-browser", `${session}.profilepilot-control.json`),
    path.join(homeDir, ".profilepilot", "agent-control", `${session}.json`)
  ];
}

export function clearProfilePilotNoticesForSession(
  session: string,
  homeDir = gatewayHome(),
  onlyReason?: AgentControlNotice["reason"]
): string[] {
  const safeSession = safeSessionName(session);
  if (!safeSession) {
    return [];
  }
  const paths = profilePilotNoticePaths(homeDir, safeSession);
  const cleared: string[] = [];
  for (const filePath of paths) {
    if (onlyReason) {
      try {
        const notice = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AgentControlNotice>;
        if (notice.reason !== onlyReason) {
          continue;
        }
      } catch {
        continue;
      }
    }
    rmSync(filePath, { force: true });
    cleared.push(filePath);
  }
  return cleared;
}

export function findActiveProfilePilotNotice(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): ProfilePilotNoticeMatch | null {
  if (!shouldCheckProfilePilotNotice(args)) {
    return null;
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) {
    return null;
  }
  const homeDir = gatewayHome(env);
  for (const filePath of profilePilotNoticePaths(homeDir, session)) {
    const notice = readActiveNotice(filePath, now);
    if (notice) {
      return { path: filePath, notice };
    }
  }
  return null;
}

export function formatHardStopNotice(match: ProfilePilotNoticeMatch): string {
  const notice = match.notice;
  noteControlTraceResponse({ ok: false, code: notice.code, recovery: controlRecovery(notice.code) });
  return `${JSON.stringify(
    {
      source: "ProfilePilot",
      error_code: notice.code,
      recovery: controlRecovery(notice.code),
      hard_stop: true,
      reason: notice.reason,
      ownership: notice.ownership,
      message: notice.message,
      action: notice.action,
      profile_id: notice.profileId,
      profile_name: notice.profileName,
      session: notice.session,
      session_title: notice.sessionTitle,
      agent: notice.agent,
      notice_path: match.path,
      expires_at: notice.expiresAt
    },
    null,
    2
  )}\n`;
}

export function consumeProfilePilotReturnNotice(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): ProfilePilotNoticeMatch | null {
  if (!shouldCheckProfilePilotNotice(args)) {
    return null;
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) {
    return null;
  }
  const homeDir = gatewayHome(env);
  const paths = profilePilotNoticePaths(homeDir, session);
  for (const filePath of paths) {
    const notice = readActiveReturnNotice(filePath, now);
    if (!notice) {
      continue;
    }
    for (const candidate of paths) {
      rmSync(candidate, { force: true });
    }
    return { path: filePath, notice };
  }
  return null;
}

export function formatControlReturnedNotice(match: ProfilePilotNoticeMatch): string {
  const notice = match.notice;
  return `${JSON.stringify(
    {
      source: "ProfilePilot",
      event_code: notice.code,
      hard_stop: false,
      reason: notice.reason,
      ownership: notice.ownership,
      message: notice.message,
      action: notice.action,
      profile_id: notice.profileId,
      profile_name: notice.profileName,
      session: notice.session,
      session_title: notice.sessionTitle,
      agent: notice.agent,
      notice_path: match.path,
      at: notice.at
    },
    null,
    2
  )}\n`;
}

export function resolveRealAgentBrowser(env: NodeJS.ProcessEnv = process.env, selfPath = process.argv[1] || ""): string | null {
  const explicit = env.PROFILEPILOT_AGENT_BROWSER_REAL;
  if (explicit && isExecutableFile(explicit) && !isProfilePilotLauncher(explicit)) {
    return explicit;
  }
  // Compatibility launchers use the same project-owned TypeScript engine.
  // An explicitly broken runtime must never select a different installation.
  if (explicit) return null;
  const manifest = path.join(path.dirname(selfPath), "browser-runtime.json");
  if (existsSync(manifest)) {
    try {
      const { executable } = JSON.parse(readFileSync(manifest, "utf8"));
      return typeof executable === "string" && path.isAbsolute(executable) && path.basename(executable) === "profilepilot-browser-engine.cjs" && isExecutableFile(executable) ? executable : null;
    } catch { return null; }
  }
  try { return bundledBrowserExecutable(); } catch { return null; }
}

/** Legacy discovery retained for diagnostics/tests of older installations. */
export function resolveLegacyAgentBrowser(env: NodeJS.ProcessEnv = process.env, selfPath = process.argv[1] || ""): string | null {
  let output = "";
  if (process.platform !== "win32") {
    try {
      output = execFileSync("which", ["-a", "agent-browser"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch {
      output = "";
    }
  }

  const self = realpathOrInput(selfPath);
  const managedLauncher = realpathOrInput(
    env.PROFILEPILOT_AGENT_BROWSER_LAUNCHER || path.join(
      gatewayHome(env),
      ".profilepilot",
      "bin",
      process.platform === "win32" ? "agent-browser.cmd" : "agent-browser"
    )
  );
  const seen = new Set<string>();
  const pathCandidates = process.platform === "win32"
    ? executableCandidatesOnPath("agent-browser", env)
    : output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const candidate of pathCandidates) {
    const real = realpathOrInput(candidate);
    const comparable = comparableExecutablePath(real);
    if (
      seen.has(comparable) ||
      comparable === comparableExecutablePath(self) ||
      comparable === comparableExecutablePath(managedLauncher) ||
      isProfilePilotLauncher(candidate)
    ) {
      continue;
    }
    seen.add(comparable);
    if ((process.platform === "win32" || path.basename(candidate) === "agent-browser") && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  // npx 安装的 agent-browser 外层是 Node 脚本，但包内带与平台匹配的原生 CLI。
  // ProfilePilot 的 shell wrapper 本身可由 Electron 的 Node runtime 启动，因此这里直接
  // 找原生 CLI，避免用户还必须全局安装一份 node/npm 才能让控制协议生效。
  for (const candidate of cachedNativeAgentBrowserCandidates(gatewayHome(env))) {
    const real = realpathOrInput(candidate);
    if (real !== self && isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

// A disposable HOME or a second installation can put a different managed shim
// on PATH. Comparing only the current HOME's launcher recurses into that shim.
function isProfilePilotLauncher(candidate: string): boolean {
  if (/\.(exe|com)$/i.test(candidate)) return false;
  try {
    const source = readFileSync(candidate, "utf8");
    return source.includes("profilepilot-agent-browser-wrapper") || source.includes("PROFILEPILOT_AGENT_BROWSER_WRAPPER");
  } catch { return false; }
}

function cachedNativeAgentBrowserCandidates(homeDir: string): string[] {
  const platform = process.platform;
  const arch = process.arch;
  const binaryName = platform === "win32"
    ? `agent-browser-${platform}-${arch}.exe`
    : `agent-browser-${platform}-${arch}`;
  const roots = [
    path.join(homeDir, ".npm", "_npx"),
    path.join(homeDir, ".npm", "_cacache", "tmp"),
    path.join(homeDir, ".cache", "npm", "_npx")
  ];
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const root of roots) {
    let names: string[] = [];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(root, name, "node_modules", "agent-browser", "bin", binaryName);
      try {
        candidates.push({ path: candidate, mtimeMs: statSync(candidate).mtimeMs });
      } catch {
        // Not an agent-browser npx cache entry.
      }
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).map((candidate) => candidate.path);
}

function executableCandidatesOnPath(command: string, env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH || env.Path || env.path || "";
  const extensions = process.platform === "win32"
    ? [".exe", ".ps1", ".cmd", ".bat", ".com"]
    : [""];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      const comparable = comparableExecutablePath(realpathOrInput(candidate));
      if (seen.has(comparable) || !isExecutableFile(candidate)) continue;
      seen.add(comparable);
      candidates.push(candidate);
    }
  }
  return candidates;
}

function comparableExecutablePath(filePath: string): string {
  return process.platform === "win32" ? path.win32.normalize(filePath).toLowerCase() : filePath;
}

export async function runAgentBrowserWrapper(
  args = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  let effectiveArgs = args;
  try {
    effectiveArgs = normalizeAgentBrowserMouseArgs(resolveProfilePilotUseArgs(args, env) || args);
  } catch (error) {
    const errorCode = typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : "";
    if (errorCode === "BROWSER_MOUSE_INVALID_COORDINATES") {
      process.stderr.write(`${JSON.stringify({ success: false, code: errorCode, error: (error as Error).message, hard_stop: false })}\n`);
      return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
    }
    process.stderr.write(formatGatewayFailure(error, args, env));
    return errorCode === "PROFILEPILOT_SESSION_REQUIRED" || errorCode === "PROFILEPILOT_PROFILE_NAME_REQUIRED"
      ? PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE
      : PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }

  noteControlTraceCommand({ session: sessionFromAgentBrowserArgs(effectiveArgs, env) });
  const internalExitCode = await runProfilePilotInternalCommand(effectiveArgs, env);
  if (internalExitCode !== null) {
    return internalExitCode;
  }

  args = effectiveArgs;
  // Local help must neither acquire a lease nor reconnect/retire an existing
  // session. It is not evidence of detached browser execution.
  if (isAgentBrowserHelpInvocation(args)) {
    const executable = resolveRealAgentBrowser(env);
    if (!executable) { process.stderr.write("[ProfilePilot] 未找到真实 agent-browser 可执行文件。\n"); return 127; }
    const result = await spawnRealAgentBrowser(executable, args, env, null);
    return typeof result.status === "number" ? result.status : result.error || result.signal ? 1 : 0;
  }
  emitControlReturnedNotice(args, env);
  const before = findActiveProfilePilotNotice(args, env);
  if (before) {
    process.stderr.write(formatHardStopNotice(before));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }

  let leaseResolution: AgentBrowserCommandLeaseResolution;
  try {
    leaseResolution = acquireProfileLeaseForCommandWithAutomaticSwitch(args, env);
  } catch (error) {
    process.stderr.write(formatGatewayFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
  const commandArgs = leaseResolution.args;
  const lease = leaseResolution.lease;
  if (lease && !lease.ok) {
    process.stderr.write(formatProfileLeaseConflict(lease.lease, sessionFromAgentBrowserArgs(args, env), args, env));
    return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
  }
  const leaseContext = lease?.ok ? lease.context : null;
  if (leaseContext?.acquisition.replacedLease) {
    const retired = retireReplacedAgentBrowserLeaseOwnerSync(
      leaseContext.acquisition.replacedLease,
      gatewayHome(env)
    );
    if (!retired) {
      releaseAgentBrowserProfileLeaseSync(
        leaseContext.cdpPort,
        leaseContext.session,
        gatewayHome(env)
      );
      process.stderr.write(formatProfileLeaseReclaimFailure(leaseContext.acquisition.replacedLease, leaseContext.session));
      return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
    }
  }

  const homeDir = gatewayHome(env);
  const managedGatewayRoute = Boolean(
    leaseContext && (
      findConfiguredAgentBrowserProfileByPortSync(leaseContext.cdpPort, env, homeDir) ||
      persistedGatewayOwnsPort(homeDir, leaseContext.cdpPort)
    )
  );
  const childEnv = managedGatewayRoute ? managedGatewayAgentBrowserEnv(env) : env;

  const realAgentBrowser = resolveRealAgentBrowser(env);
  if (!realAgentBrowser) {
    releaseNewProfileLeaseAfterFailure(leaseContext, env);
    process.stderr.write("[ProfilePilot] 未找到真实 agent-browser 可执行文件。\n");
    return 127;
  }

  let realArgs = commandArgs;
  let gatewayActivityBefore: GatewayAgentActivitySnapshot | null = null;
  try {
    // Keep the caller environment available to Profile auto-start so its own proxy
    // policy is unchanged. prepareGatewayTransport isolates only the agent-browser
    // connect child; the final controller command uses childEnv below.
    realArgs = await prepareGatewayTransport(realAgentBrowser, commandArgs, env, leaseContext?.cdpPort);
    if (managedGatewayRoute && leaseContext && shouldVerifyGatewayActivity(commandArgs)) {
      const activityRead = await readGatewayAgentActivity(leaseContext, env);
      gatewayActivityBefore = activityRead.activity;
      if (activityRead.supported && !gatewayActivityBefore) {
        throw gatewayWrapperError(
          "GATEWAY_ACTIVITY_UNAVAILABLE",
          "Gateway 已建立连接，但没有返回当前 agent-browser Session 的活动基线"
        );
      }
    }
  } catch (error) {
    if (
      managedGatewayRoute &&
      leaseContext &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      ["GATEWAY_ACTIVITY_UNAVAILABLE", "AGENT_TARGET_UNRESPONSIVE", "GATEWAY_CONNECT_FAILED"].includes(String(error.code))
    ) {
      await retireDetachedGatewaySession(leaseContext, env);
    } else {
      releaseNewProfileLeaseAfterFailure(leaseContext, env);
    }
    process.stderr.write(formatGatewayFailure(error, commandArgs, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
  if (leaseResolution.automaticSwitch) {
    process.stderr.write(formatAutomaticProfileSwitch(leaseResolution.automaticSwitch, commandArgs));
  }

  writeSessionActivityIfBrowserOperation(commandArgs, env, leaseContext?.cdpPort);
  const commandState = beginBrowserCommandState(commandArgs, env, leaseContext?.cdpPort);
  const result = await spawnRealAgentBrowser(realAgentBrowser, realArgs, childEnv, commandState);
  if (commandState) {
    clearAgentBrowserCommandStateSync(commandState.session, commandState.commandId, commandState.homeDir);
  }
  const exitCode = typeof result.status === "number" ? result.status : result.signal ? 1 : 0;
  // 用户可能在真实命令执行期间点击接管。先检查 notice，再续租和登记活动；否则一个刚完成的
  // 成功命令会把 Profile 租约重新抢回来，而且 Agent 要到下一条命令才知道用户已接管。
  acknowledgeRequestedTakeover(commandArgs, env);
  emitControlReturnedNotice(commandArgs, env);
  const after = findActiveProfilePilotNotice(commandArgs, env);
  if (after) {
    process.stderr.write(formatHardStopNotice(after));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
  if (leaseContext && gatewayActivityBefore && !result.error && exitCode === 0 && !result.signal) {
    const gatewayActivityAfter = await readGatewayAgentActivity(leaseContext, env)
      .then((read) => read.activity)
      .catch(() => null);
    if (!gatewayActivityAfter || gatewayActivityAfter.generation <= gatewayActivityBefore.generation) {
      await retireDetachedGatewaySession(leaseContext, env);
      process.stderr.write(formatGatewayFailure(gatewayWrapperError(
        "AGENT_BROWSER_DETACHED_FROM_GATEWAY",
        "agent-browser 命令成功退出，但没有任何 CDP 请求经过 ProfilePilot Gateway；已停止该 Session，防止它悄悄改用临时浏览器"
      ), commandArgs, env));
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
  }
  if (leaseContext && !result.error && exitCode === 0 && !result.signal) {
    renewProfileLeaseAfterSuccess(leaseContext, commandArgs, env);
  } else {
    releaseNewProfileLeaseAfterFailure(leaseContext, env);
  }
  writeSessionActivityIfBrowserOperation(commandArgs, env, leaseContext?.cdpPort);
  if (result.error) {
    process.stderr.write(`[ProfilePilot] 启动真实 agent-browser 失败：${result.error.message}\n`);
    return errorExitCode(result.error);
  }

  return exitCode;
}

// 给用户一个稳定、可读的 Profile 名称入口：
//   agent-browser profilepilot use "PPE 验证"
// wrapper 在本地把名称解析成固定逻辑端口，再复用既有 Gateway acquire/connect 流程。
export function resolveProfilePilotUseArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): string[] | null {
  const positionals = positionalArgs(args);
  if (positionals[0] !== "profilepilot" || positionals[1] !== "use") {
    return null;
  }
  const profileName = positionals[2]?.trim();
  if (!profileName || positionals.length !== 3) {
    throw gatewayWrapperError(
      "PROFILEPILOT_PROFILE_NAME_REQUIRED",
      "用法：agent-browser profilepilot use <Profile 名称>"
    );
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) {
    throw gatewayWrapperError(
      "PROFILEPILOT_SESSION_REQUIRED",
      "当前终端没有 Agent Session；请在新开的 Codex/Claude 会话中执行，或显式传入 --session <名称>"
    );
  }

  const homeDir = gatewayHome(env);
  const profiles = listAgentBrowserProfileCatalogSync({ requestedSession: session }, homeDir);
  const exact = profiles.filter((profile) => profile.profileName === profileName);
  const matches = exact.length
    ? exact
    : profiles.filter((profile) => profile.profileName.toLocaleLowerCase() === profileName.toLocaleLowerCase());
  if (!matches.length) {
    throw gatewayWrapperError(
      "PROFILEPILOT_PROFILE_NOT_FOUND",
      `没有找到名为“${profileName}”的 Profile；先执行 agent-browser profilepilot profiles 查看可选名称`
    );
  }
  if (matches.length > 1) {
    throw gatewayWrapperError(
      "PROFILEPILOT_PROFILE_NAME_AMBIGUOUS",
      `有多个 Profile 都叫“${profileName}”，请先在 ProfilePilot 中重命名后再连接`
    );
  }
  const profile = matches[0];
  if (profile.agentAccessDisabled) {
    throw gatewayWrapperError(
      "PROFILE_AGENT_ACCESS_DISABLED",
      `Profile“${profile.profileName}”已禁止 Agent 连接`
    );
  }
  if (!profile.available && !profile.alreadyOwnedBySession) {
    throw gatewayWrapperError(
      "PROFILEPILOT_PROFILE_OCCUPIED",
      `Profile“${profile.profileName}”正被其他 Agent Session 使用`
    );
  }
  return ["--session", session, "--cdp", String(profile.cdpPort), "connect", String(profile.cdpPort)];
}

interface BrowserCommandStateContext {
  commandId: string;
  session: string;
  command: string;
  cdpPort?: number;
  startedAt: string;
  homeDir: string;
}

interface SpawnedAgentBrowserResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error & { code?: string };
  diagnostic?: string;
}

export function classifyGatewayConnectFailure(output: string, spawnCode?: string): { code: string; message: string } {
  if (/tab is not responding|did not recover after activation/i.test(output)) return { code: "AGENT_TARGET_UNRESPONSIVE", message: "Gateway 已连通，但选中的页面无响应；驱动未完成初始化，请先恢复该页面" };
  if (/0x800705AF|paging file|页面文件太小|Thread failed to start|out of memory/i.test(output) || spawnCode === "ENOMEM") return { code: "AGENT_DRIVER_RESOURCE_EXHAUSTED", message: "系统内存或页面文件不足，驱动/辅助进程无法启动；需先释放系统资源" };
  if (spawnCode) return { code: "AGENT_DRIVER_START_FAILED", message: `浏览器驱动无法启动（${spawnCode}）` };
  if (/401|Unauthorized|GATEWAY_TICKET/.test(output)) return { code: "GATEWAY_AUTH_REJECTED", message: "Gateway 拒绝连接凭证；票据可能过期、已使用或失效，不能仅凭 401 判定具体原因" };
  if (/Failed to read.*(?:10060|timed out)|os error 10060/is.test(output)) return { code: "AGENT_DRIVER_IPC_TIMEOUT", message: "CLI 等待本机驱动响应超时；请检查驱动进程和遗留通信端口" };
  if (/ECONNREFUSED|Connection refused|10061/i.test(output)) return { code: "GATEWAY_CONNECTION_REFUSED", message: "连接被拒绝；请检查 Gateway 监听及本机驱动端口" };
  return { code: "GATEWAY_CONNECT_FAILED", message: "驱动未建立有效 Gateway 连接，现有信息不足以确定原因" };
}

function beginBrowserCommandState(
  args: string[],
  env: NodeJS.ProcessEnv,
  resolvedCdpPort?: number
): BrowserCommandStateContext | null {
  if (!shouldCheckProfilePilotNotice(args)) {
    return null;
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  const command = agentBrowserCommandName(args);
  if (!session || !command) {
    return null;
  }
  const context: BrowserCommandStateContext = {
    commandId: `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`,
    session,
    command,
    cdpPort: resolvedCdpPort || cdpPortFromAgentBrowserArgs(args),
    startedAt: new Date().toISOString(),
    homeDir: gatewayHome(env)
  };
  writeAgentBrowserCommandStateSync({
    commandId: context.commandId,
    session,
    command,
    wrapperPid: process.pid,
    cdpPort: context.cdpPort,
    phase: "running",
    startedAt: context.startedAt
  }, context.homeDir);
  return context;
}

export function assertGatewayConnectStillCurrent(
  args: string[], env: NodeJS.ProcessEnv, sessionId: string, daemonInstanceId: string, homeDir: string
): void {
  const notice = findActiveProfilePilotNotice(args, env);
  if (notice) throw gatewayWrapperError("AGENT_TASK_STOPPED", "连接期间控制权已变更，旧命令不能重新申请连接");
  let current = "";
  try { current = readFileSync(browserGatewayDaemonIdentityPath(sessionId, homeDir), "utf8").trim(); } catch { /* Retired identity. */ }
  if (current !== daemonInstanceId) {
    throw gatewayWrapperError("AGENT_TASK_STOPPED", "连接所属驱动已结束或更换，旧命令不能重新申请连接");
  }
}

export function spawnRealAgentBrowser(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  commandState: BrowserCommandStateContext | null,
  stdio: "inherit" | "ignore" = "inherit",
  captureDiagnostic = false
): Promise<SpawnedAgentBrowserResult> {
  return new Promise((resolve) => {
    const traceEnabled = !captureDiagnostic && stdio === "inherit" && Boolean(controlTraceContext.getStore());
    let traceBuffer = "";
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: SpawnedAgentBrowserResult): void => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      if (traceEnabled && traceBuffer.length <= 65536) for (const line of traceBuffer.split("\n")) {
        try {
          const receipt = JSON.parse(line);
          if ((COMMON_BROWSER_ACTIONS as readonly string[]).includes(receipt.actionKind)) noteControlTraceCommand({ params: { kind: receipt.actionKind } });
          noteControlTraceResponse({ ok: receipt.ok, requestId: receipt.requestId, code: receipt.code, recovery: receipt.recovery });
        } catch { /* Unsupported drivers send no metadata. */ }
      }
      resolve(result);
    };
    let child;
    try {
      child = spawnPortableCommand(executable, args, { env: traceEnabled ? { ...env, PROFILEPILOT_CONTROL_TRACE_FD: "3" } : env,
        stdio: captureDiagnostic ? ["ignore", "pipe", "pipe"] : traceEnabled ? ["inherit", "inherit", "inherit", "pipe"] : stdio, windowsHide: true });
    } catch (error) {
      finish({ status: null, signal: null, error: error as Error & { code?: string } });
      return;
    }
    if (commandState && typeof child.pid === "number" && child.pid > 0) {
      writeAgentBrowserCommandStateSync({
        commandId: commandState.commandId,
        session: commandState.session,
        command: commandState.command,
        wrapperPid: process.pid,
        childPid: child.pid,
        cdpPort: commandState.cdpPort,
        phase: "running",
        startedAt: commandState.startedAt
      }, commandState.homeDir);
    }
    let diagnostic = "";
    if (traceEnabled) {
      const channel = child.stdio[3];
      channel?.on("data", (chunk: Buffer) => {
        if (traceBuffer.length <= 65536) { traceBuffer += chunk.toString("utf8"); if (traceBuffer.length > 65536) traceBuffer = " ".repeat(65537); }
      });
      channel?.on("error", () => { /* Metadata must not affect the child result. */ });
      child.once("exit", (status, signal) => {
        if (settled) return;
        drainTimer = setTimeout(() => { channel?.destroy(); finish({ status, signal, diagnostic }); }, 200);
      });
    }
    if (captureDiagnostic) {
      const collect = (chunk: Buffer): void => { diagnostic = (diagnostic + chunk.toString()).slice(-8192); };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      // A detached daemon can inherit pipe handles on Windows. Its parent CLI
      // has exited, but Node's `close` waits for those handles indefinitely.
      // Drain buffered diagnostics briefly, then stop waiting for descendants.
      child.once("exit", (status, signal) => {
        if (settled) return;
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ status, signal, diagnostic });
        }, 200);
      });
    }
    child.once("error", (error) => {
      finish({ status: null, signal: null, error: error as Error & { code?: string } });
    });
    child.once("close", (status, signal) => {
      finish({ status, signal, diagnostic });
    });
  });
}

function emitControlReturnedNotice(args: string[], env: NodeJS.ProcessEnv): void {
  const returned = consumeProfilePilotReturnNotice(args, env);
  if (returned) {
    process.stderr.write(formatControlReturnedNotice(returned));
  }
}

export function formatProfileLeaseConflict(
  lease: AgentBrowserProfileLease,
  requestedSession?: string,
  originalArgs: string[] = [],
  env: NodeJS.ProcessEnv = process.env
): string {
  noteControlTraceResponse({ ok: false, code: "PROFILE_ALREADY_IN_USE", recovery: controlRecovery("PROFILE_ALREADY_IN_USE") });
  const homeDir = gatewayHome(env);
  const candidates = findAvailableAgentBrowserProfileCandidatesSync({
    excludedPort: lease.cdpPort,
    requestedSession,
    env
  }, homeDir);
  const alternatives = candidates.map((candidate) => {
    const retryArgs = replaceCdpPortInAgentBrowserArgs(originalArgs, candidate.cdpPort);
    return {
      profile_id: candidate.profileId,
      profile_name: candidate.profileName,
      selection_hint: candidate.profileName,
      cdp_port: candidate.cdpPort,
      project_tag: candidate.projectTag || null,
      already_owned_by_session: candidate.alreadyOwnedBySession,
      requires_start: !candidate.running,
      status: candidate.running ? "空闲 · 已启动" : "空闲 · 未启动",
      retry_args: retryArgs,
      command: formatAgentBrowserCommand(retryArgs)
    };
  });
  const recommended = alternatives[0] || null;
  const action = recommended
    ? `停手：不会静默切换到其他 Profile；请不要直接重试同一受控标签页或独占端口 ${lease.cdpPort}。如需切换，请显式选择 recommended_command；如需在同 Profile 并发独立标签页，请显式传入 --isolated-tab 或不同的 --target <targetId>。`
    : `停手：不要重试端口 ${lease.cdpPort}；当前没有空闲 Profile，请让用户启动或释放另一个 Profile。`;
  return `${JSON.stringify(
    {
      source: "ProfilePilot",
      error_code: "PROFILE_ALREADY_IN_USE",
      recovery: controlRecovery("PROFILE_LEASE_CONFLICT"),
      hard_stop: true,
      blocked_profile_hard_stop: true,
      retryable_with_alternative_profile: Boolean(recommended),
      requires_user_confirmation: false,
      message: `${lease.profileName} 已被另一个 agent-browser Session 占用`,
      action,
      auto_switch_allowed: false,
      auto_switch_strategy: null,
      recommended_profile_id: recommended?.profile_id || null,
      recommended_profile_name: recommended?.profile_name || null,
      recommended_cdp_port: recommended?.cdp_port || null,
      recommended_command: recommended?.command || null,
      available_candidate_count: candidates.length,
      alternatives,
      profile_id: lease.profileId,
      profile_name: lease.profileName,
      cdp_port: lease.cdpPort,
      requested_session: requestedSession || null,
      owner_session: lease.session,
      owner_agent: lease.agent || null,
      owner_project: lease.project || null,
      acquired_at: lease.acquiredAt,
      updated_at: lease.updatedAt,
      expires_at: lease.expiresAt
    },
    null,
    2
  )}\n`;
}

export function formatAutomaticProfileSwitch(
  automaticSwitch: AgentBrowserAutomaticProfileSwitch,
  switchedArgs: string[]
): string {
  return `${JSON.stringify(
    {
      source: "ProfilePilot",
      ok: true,
      event_code: "PROFILE_AUTO_SWITCHED",
      hard_stop: false,
      requires_user_confirmation: false,
      auto_switch_strategy: "reuse_current_session_then_lowest_available_port",
      message: `${automaticSwitch.from.profileName} 已被占用，已自动切换到 ${automaticSwitch.to.profileName}`,
      from_profile_id: automaticSwitch.from.profileId,
      from_profile_name: automaticSwitch.from.profileName,
      from_cdp_port: automaticSwitch.from.cdpPort,
      profile_id: automaticSwitch.to.profileId,
      profile_name: automaticSwitch.to.profileName,
      selection_hint: automaticSwitch.to.profileName,
      cdp_port: automaticSwitch.to.cdpPort,
      profile_started_on_demand: !automaticSwitch.to.running,
      command: formatAgentBrowserCommand(switchedArgs)
    },
    null,
    2
  )}\n`;
}

export function replaceCdpPortInAgentBrowserArgs(args: string[], cdpPort: number): string[] {
  const next = [...args];
  for (let index = 0; index < next.length; index += 1) {
    const arg = next[index];
    if (arg === "--cdp") {
      if (index + 1 < next.length) {
        next[index + 1] = String(cdpPort);
      } else {
        next.push(String(cdpPort));
      }
      return next;
    }
    if (arg.startsWith("--cdp=")) {
      next[index] = `--cdp=${cdpPort}`;
      return next;
    }
  }
  const positionals = positionalArgIndices(next);
  if (positionals.length >= 2 && next[positionals[0]] === "connect") {
    next[positionals[1]] = String(cdpPort);
    return next;
  }
  return ["--cdp", String(cdpPort), ...next];
}

function formatAgentBrowserCommand(args: string[]): string {
  return ["agent-browser", ...args].map(shellQuoteArg).join(" ");
}

function shellQuoteArg(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatProfileLeaseReclaimFailure(lease: AgentBrowserProfileLease, requestedSession: string): string {
  return `${JSON.stringify(
    {
      source: "ProfilePilot",
      error_code: "PROFILE_LEASE_RECLAIM_FAILED",
      hard_stop: true,
      message: `${lease.profileName} 的旧 agent-browser daemon 无法安全结束`,
      action: "停手：请在 ProfilePilot 中手动结束旧连接，再重试当前命令。",
      profile_id: lease.profileId,
      profile_name: lease.profileName,
      cdp_port: lease.cdpPort,
      requested_session: requestedSession,
      owner_session: lease.session
    },
    null,
    2
  )}\n`;
}

export function acquireProfileLeaseForCommandWithAutomaticSwitch(
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): AgentBrowserCommandLeaseResolution {
  const lease = acquireProfileLeaseForCommand(args, env);
  return { args, lease, automaticSwitch: null };
}

interface GatewaySharingOptions {
  targetId?: string;
  allocateTab?: boolean;
  allowSharedProfile?: boolean;
  exclusive?: boolean;
}

function extractGatewaySharingOptions(args: string[]): GatewaySharingOptions {
  const targetId = optionValue(args, "--target")?.trim() || undefined;
  const allocateTab = args.includes("--isolated-tab") || args.includes("--allocate-tab");
  const allowSharedProfile = allocateTab || args.includes("--shared-profile");
  const exclusive = args.includes("--exclusive");
  return {
    ...(targetId ? { targetId } : {}),
    ...(allocateTab ? { allocateTab: true } : {}),
    ...(allowSharedProfile ? { allowSharedProfile: true } : {}),
    ...(exclusive ? { exclusive: true } : {})
  };
}

function stripGatewaySharingFlags(args: string[]): string[] {
  return args.filter(
    (arg) =>
      arg !== "--isolated-tab" &&
      arg !== "--allocate-tab" &&
      arg !== "--shared-profile" &&
      arg !== "--exclusive"
  );
}

function acquireProfileLeaseForCommand(
  args: string[],
  env: NodeJS.ProcessEnv
): { ok: true; context: AgentBrowserLeaseContext } | { ok: false; lease: AgentBrowserProfileLease } | null {
  if (!shouldCheckProfilePilotNotice(args)) {
    return null;
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) {
    return null;
  }
  const homeDir = gatewayHome(env);
  const existingLease = findAgentBrowserProfileLeaseForSessionSync(session, homeDir);
  const activity = readAgentBrowserSessionActivitySync(session, homeDir);
  const cdpPort = cdpPortFromAgentBrowserArgs(args) || existingLease?.cdpPort || activity?.cdpPort;
  const command = agentBrowserCommandName(args);
  if (!cdpPort || !command) {
    return null;
  }
  assertConfiguredAgentAccessAllowedSync(cdpPort, env, homeDir);
  const target = resolveAgentBrowserProfileTargetSync(cdpPort, env, homeDir);
  const sharing = extractGatewaySharingOptions(args);
  const acquisition = acquireAgentBrowserProfileLeaseSync({
    cdpPort,
    session,
    holderPid: process.pid,
    daemonPid: readAgentBrowserDaemonPidSync(homeDir, session),
    profileId: target.profileId,
    profileName: target.profileName,
    ...sharing,
    agent: inferAgentFromSession(session),
    project: projectFromEnv(env),
    branch: branchFromEnv(env),
    command
  }, homeDir);
  if (!acquisition.ok) {
    return { ok: false, lease: acquisition.lease };
  }
  return { ok: true, context: { cdpPort, session, acquisition } };
}

function renewProfileLeaseAfterSuccess(
  context: AgentBrowserLeaseContext,
  args: string[],
  env: NodeJS.ProcessEnv
): void {
  const homeDir = gatewayHome(env);
  const target = resolveAgentBrowserProfileTargetSync(context.cdpPort, env, homeDir);
  const sharing = extractGatewaySharingOptions(args);
  acquireAgentBrowserProfileLeaseSync({
    cdpPort: context.cdpPort,
    session: context.session,
    holderPid: process.pid,
    daemonPid: readAgentBrowserDaemonPidSync(homeDir, context.session),
    profileId: target.profileId,
    profileName: target.profileName,
    ...sharing,
    agent: inferAgentFromSession(context.session),
    project: projectFromEnv(env),
    branch: branchFromEnv(env),
    command: agentBrowserCommandName(args)
  }, homeDir);
  // agent-browser 一个命名 Session 只持有一个 daemon；成功切到新端口后释放该 Session
  // 在旧 Profile 上的租约，避免顺序切换 Profile 后留下无主锁。
  releaseAgentBrowserProfileLeasesForSessionSync(context.session, homeDir, context.cdpPort);
}

function releaseNewProfileLeaseAfterFailure(context: AgentBrowserLeaseContext | null, env: NodeJS.ProcessEnv): void {
  if (!context || context.acquisition.status === "renewed") {
    return;
  }
  releaseAgentBrowserProfileLeaseSync(context.cdpPort, context.session, gatewayHome(env));
}

function shouldVerifyGatewayActivity(args: string[]): boolean {
  const command = agentBrowserCommandName(args);
  return Boolean(
    command &&
    shouldCheckProfilePilotNotice(args) &&
    !GATEWAY_ACTIVITY_EXEMPT_COMMANDS.has(command)
  );
}

async function readGatewayAgentActivity(
  context: AgentBrowserLeaseContext,
  env: NodeJS.ProcessEnv
): Promise<GatewayAgentActivityRead> {
  const homeDir = gatewayHome(env);
  const daemonInstanceId = readOrCreateBrowserGatewayDaemonIdentity(context.session, homeDir);
  const status = await requestBrowserGateway({ action: "status" }, { homeDir, timeoutMs: 3_000 });
  if (!gatewaySupportsAgentActivity(status)) {
    // A running Profile keeps its Chrome pipe inside the old daemon, so ProfilePilot
    // deliberately defers that daemon's protocol upgrade until the Profile restarts.
    // Proxy isolation is wrapper-local and is still effective immediately; strict CDP
    // activity verification starts as soon as the route moves to the current daemon.
    return { supported: false, activity: null };
  }
  const profile = gatewayProfiles(status).find((candidate) => {
    if (Number(candidate.publicPort) !== context.cdpPort || candidate.connectionActive !== true) {
      return false;
    }
    if (candidate.ownerSessionId === context.session && candidate.daemonInstanceId === daemonInstanceId) {
      return true;
    }
    const sessions = candidate.sessions && typeof candidate.sessions === "object"
      ? candidate.sessions as Record<string, Record<string, unknown>>
      : undefined;
    return sessions?.[context.session]?.daemonInstanceId === daemonInstanceId;
  });
  const sessionActivities = profile?.sessionActivities && typeof profile.sessionActivities === "object"
    ? profile.sessionActivities as Record<string, unknown>
    : undefined;
  const activity = profile?.ownerSessionId === context.session
    ? profile?.agentActivity
    : sessionActivities?.[context.session] ?? profile?.agentActivity;
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
    return { supported: true, activity: null };
  }
  const record = activity as Record<string, unknown>;
  const generation = Number(record.generation);
  if (!Number.isSafeInteger(generation) || generation < 0) {
    return { supported: true, activity: null };
  }
  return {
    supported: true,
    activity: {
      generation,
      lastCdpAt: typeof record.lastCdpAt === "string" ? record.lastCdpAt : null,
      lastCdpMethod: typeof record.lastCdpMethod === "string" ? record.lastCdpMethod : null
    }
  };
}

async function retireDetachedGatewaySession(
  context: AgentBrowserLeaseContext,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const homeDir = gatewayHome(env);
  const daemonPid = readAgentBrowserDaemonPidSync(homeDir, context.session);
  retireAgentBrowserSessionSync(context.session, daemonPid, homeDir);
  await controlGatewaySessionIfManaged(context.session, "stop", homeDir).catch(() => undefined);
  releaseAgentBrowserProfileLeasesForSessionSync(context.session, homeDir);
  clearProfilePilotNoticesForSession(context.session, homeDir);
  clearAgentBrowserControlWaitStateSync(context.session, undefined, homeDir);
  clearAgentBrowserCommandStateSync(context.session, undefined, homeDir);
  clearBrowserGatewayDaemonIdentity(context.session, homeDir);
}

async function runProfilePilotInternalCommand(
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<number | null> {
  const positionals = positionalArgs(args);
  if (positionals[0] !== "profilepilot") {
    return null;
  }
  const action = positionals[1];
  if (action !== "profiles" && action !== "readiness" && action !== "handoff" && action !== "wait-control" && action !== "complete" && action !== "resume" && action !== "release" && action !== "close" && action !== "status" && action !== "cdp" && action !== "extension" && action !== "device" && action !== "bifrost") {
    process.stderr.write("[ProfilePilot] 用法：agent-browser profilepilot <use|profiles|readiness|status|handoff|wait-control|complete|resume|release|close|cdp|extension|device|bifrost>\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  const homeDir = gatewayHome(env);
  if (action === "profiles") {
    const session = sessionFromAgentBrowserArgs(args, env);
    const profiles = listAgentBrowserProfileCatalogSync({
      requestedSession: session,
      env
    }, homeDir);
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      command: "profiles",
      selection_guidance: "Profile 名称就是选择提示。选择 available=true 且 selection_hint 与当前任务匹配的 Profile；禁止连接 agent_access=blocked 的 Profile。",
      session: session || null,
      profiles: profiles.map((profile) => ({
        profile_id: profile.profileId,
        profile_name: profile.profileName,
        selection_hint: profile.profileName,
        cdp_port: profile.cdpPort,
        running: profile.running,
        available: profile.available,
        status: profile.available ? (profile.running ? "空闲 · 已启动" : "空闲 · 未启动") : profile.unavailableReason === "occupied" ? "占用中" : "禁止 Agent 连接",
        unavailable_reason: profile.unavailableReason,
        agent_access: profile.agentAccessDisabled ? "blocked" : "allowed",
        project_tag: profile.projectTag || null,
        already_owned_by_session: profile.alreadyOwnedBySession,
        occupancy: profile.occupancy
      }))
    }, null, 2)}\n`);
    return 0;
  }
  if (action === "bifrost") {
    return runProfileBifrostConfig(args, env, homeDir);
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) {
    process.stderr.write(`[ProfilePilot] 找不到 AGENT_BROWSER_SESSION，无法执行 ${action}。\n`);
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  if (action === "cdp") {
    return runGatewayRawCdp(args, session, env, homeDir);
  }
  if (action === "extension") {
    return runGatewayExtensionCommand(args, session, env, homeDir);
  }
  if (action === "device") {
    return runGatewayDeviceCommand(args, session, env, homeDir);
  }
  if (action === "close") {
    return runGatewayCloseProfile(args, session, env, homeDir);
  }
  if (action === "status") {
    try {
      const response = await requestBrowserGateway({ action: "status" }, { homeDir, timeoutMs: 3_000 });
      const profile = gatewayProfiles(response).find((candidate) =>
        candidate.ownerSessionId === session ||
        Boolean(candidate.sessions && typeof candidate.sessions === "object" && session in (candidate.sessions as Record<string, unknown>))
      ) || null;
      process.stdout.write(`${JSON.stringify({
        source: "ProfilePilot Gateway",
        ok: true,
        gateway_pid: response.pid || null,
        session,
        profile
      }, null, 2)}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(formatGatewayFailure(error, args, env));
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
  }
  if (action === "readiness") {
    return runProfileReadinessCommand(args, session, env, homeDir);
  }
  if (action === "wait-control") {
    return waitForProfilePilotControl(session, homeDir, waitTimeoutFromArgs(args));
  }
  if (action === "release") {
    const daemonPid = readAgentBrowserDaemonPidSync(homeDir, session);
    const retired = retireAgentBrowserSessionSync(session, daemonPid, homeDir);
    if (!retired) {
      process.stderr.write(`[ProfilePilot] 无法安全结束 Session ${session} 的 agent-browser daemon。\n`);
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
    const releasedPorts = releaseAgentBrowserProfileLeasesForSessionSync(session, homeDir);
    const clearedNotices = clearProfilePilotNoticesForSession(session, homeDir);
    clearAgentBrowserControlWaitStateSync(session, undefined, homeDir);
    clearAgentBrowserCommandStateSync(session, undefined, homeDir);
    await controlGatewaySessionIfManaged(session, "stop", homeDir);
    clearBrowserGatewayDaemonIdentity(session, homeDir);
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "release",
      ownership: "user",
      session,
      daemonPid: daemonPid || null,
      releasedPorts,
      clearedNotices,
      message: "Agent Session 已关闭，浏览器控制权已交还用户"
    }, null, 2)}\n`);
    return 0;
  }

  const handoffReason = action === "handoff"
    ? normalizedHandoffReason(optionValue(args, "--reason"))
    : undefined;
  if (action === "handoff" && !handoffReason) {
    process.stderr.write("[ProfilePilot] handoff 必须通过 --reason 说明等待用户完成的操作。\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  const context = resolveProfilePilotControlContext(session, env, homeDir);
  if (!context) {
    process.stderr.write(`[ProfilePilot] 找不到 Session ${session} 对应的 Profile，无法执行 ${action}。\n`);
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  if (action === "handoff") {
    const pendingUserAction = handoffReason as string;
    const preserveDeviceEmulation = args.includes("--keep-device-emulation");
    if (!await isGatewaySessionManaged(session, homeDir)) {
      process.stderr.write(`${JSON.stringify({
        source: "ProfilePilot",
        error_code: "GATEWAY_PROFILE_NOT_FOUND",
        hard_stop: true,
        session,
        message: "当前 Session 没有受 ProfilePilot Gateway 管理的 Profile，无法安全交给用户",
        action: "停止浏览器操作并检查 agent-browser profilepilot status；不要用 complete 代替 handoff"
      }, null, 2)}\n`);
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
    const requested = makeWrapperHandoffNotice(
      context,
      pendingUserAction,
      nextControlVersion(session, homeDir),
      "requested"
    );
    writeProfilePilotControlNoticeSync(session, requested, homeDir);
    let controlResponse: GatewayControlResponse | null = null;
    let controlError: unknown = null;
    try {
      controlResponse = await controlGatewaySessionIfManaged(
        session,
        "takeover",
        homeDir,
        pendingUserAction,
        true,
        preserveDeviceEmulation
      );
    } catch (error) {
      controlError = error;
    }

    let gatewayProfile = gatewayResponseProfile(controlResponse);
    if (!gatewayProfile || controlError) {
      try {
        gatewayProfile = await gatewaySessionProfile(session, homeDir, HANDOFF_RECONCILE_TIMEOUT_MS);
      } catch {
        // Ownership is unknown. Keep the requested hard-stop notice and the existing
        // lease untouched instead of reviving Agent control after a request that may
        // already have committed the takeover in Gateway.
        throw controlError || gatewayWrapperError(
          "GATEWAY_HANDOFF_STATE_UNKNOWN",
          "无法确认 Gateway 当前控制权，已保留 handoff 停手状态"
        );
      }
    }

    const userOwnsGatewaySession = gatewayProfile?.sessionStatus === "active" && gatewayProfile.ownership === "user";
    if (!userOwnsGatewaySession) {
      setAgentBrowserProfileLeasesDelegatedSync(session, false, homeDir);
      clearProfilePilotNoticesForSession(session, homeDir);
      throw controlError || gatewayWrapperError(
        "GATEWAY_HANDOFF_NOT_COMMITTED",
        "Gateway 未将当前 Session 的浏览器控制权交给用户"
      );
    }

    setAgentBrowserProfileLeasesDelegatedSync(session, true, homeDir);
    const effectivePendingUserAction = normalizedHandoffReason(
      typeof gatewayProfile?.pendingUserAction === "string" ? gatewayProfile.pendingUserAction : undefined
    ) || pendingUserAction;
    const quiesced = makeWrapperHandoffNotice(
      context,
      effectivePendingUserAction,
      requested.controlVersion + 1,
      "quiesced"
    );
    writeProfilePilotControlNoticeSync(session, quiesced, homeDir);

    const handoffTransitioned = typeof controlResponse?.handoffTransitioned === "boolean"
      ? controlResponse.handoffTransitioned
      : null;
    const revealedTarget = controlResponse?.revealedTarget || null;
    const profileFocused = controlResponse?.profileFocused === true;
    const focusSkipped = typeof controlResponse?.focusSkipped === "string" ? controlResponse.focusSkipped : null;
    const revealAttempted = typeof controlResponse?.revealAttempted === "boolean"
      ? controlResponse.revealAttempted
      : Boolean(revealedTarget || profileFocused || focusSkipped || typeof controlResponse?.revealError === "string");
    const revealConfirmed = revealAttempted && Boolean(revealedTarget) && (profileFocused || Boolean(focusSkipped));
    const repeatedHandoff = handoffTransitioned === false;
    const controlFailureMessage = controlError instanceof Error
      ? controlError.message
      : controlError
        ? String(controlError)
        : null;
    const revealError = controlFailureMessage
      ? `Gateway 接管响应失败（${controlFailureMessage}），但已重新查询并确认控制权在用户侧；无法确认标签页显示结果`
      : typeof controlResponse?.revealError === "string"
        ? controlResponse.revealError
        : !repeatedHandoff && !revealConfirmed
          ? "Gateway 未确认 Agent 标签页和目标 Profile 窗口均已显示"
          : null;
    const message = repeatedHandoff
      ? "浏览器控制权此前已交给用户；本次未重复切换标签页或聚焦 Profile 窗口"
      : revealConfirmed
        ? focusSkipped
          ? "浏览器控制权已交给用户，Agent 标签页已通过 CDP 激活（当前无头 Linux 环境无需置前系统窗口）；Agent Session 和 Profile 租约继续保留"
          : "浏览器控制权已交给用户，Agent 标签页已带到台前；Agent Session 和 Profile 租约继续保留"
        : `浏览器控制权已交给用户，但自动显示 Agent 标签页未获确认：${revealError}。请提示用户点击“显示 Agent 标签页”`;
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "handoff",
      ownership: "user",
      session,
      profile_id: context.profileId,
      profile_name: context.profileName,
      pending_user_action: effectivePendingUserAction,
      control_version: quiesced.controlVersion,
      handoff_transitioned: handoffTransitioned,
      device_emulation_preserved: controlResponse?.deviceEmulationPreserved === true,
      reveal_attempted: revealAttempted,
      reveal_confirmed: revealConfirmed,
      reveal_skipped: repeatedHandoff ? "already_user_owned" : null,
      revealed_target: revealedTarget,
      profile_focused: profileFocused,
      ...(focusSkipped ? { focus_skipped: focusSkipped } : {}),
      reveal_error: revealError,
      message
    }, null, 2)}\n`);
    return 0;
  }

  if (action === "complete") {
    const gatewayProfile = await gatewaySessionProfile(session, homeDir);
    const pendingNotice = readAnyProfilePilotControlNotice(session, homeDir);
    const pendingUserAction = normalizedHandoffReason(
      pendingNotice?.reason === "user_takeover" ? pendingNotice.pendingUserAction : undefined
    ) || normalizedHandoffReason(
      typeof gatewayProfile?.pendingUserAction === "string" ? gatewayProfile.pendingUserAction : undefined
    );
    const userStillHasControl = gatewayProfile?.sessionStatus === "active" && gatewayProfile.ownership === "user";
    if (pendingNotice?.reason === "user_takeover" || pendingUserAction || userStillHasControl) {
      process.stderr.write(`${JSON.stringify({
        source: "ProfilePilot",
        error_code: "PROFILEPILOT_PENDING_USER_ACTION",
        hard_stop: true,
        session,
        profile_id: context.profileId,
        profile_name: context.profileName,
        pending_user_action: pendingUserAction || "用户正在操作浏览器",
        message: "任务仍在等待用户操作，不能 complete 并释放 Session",
        action: "保留当前 Session；用户完成后执行 resume 并重新 snapshot。只有用户明确放弃任务时才执行 release"
      }, null, 2)}\n`);
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
    const gatewayManaged = Boolean(gatewayProfile);
    if (gatewayManaged) {
      const requested = makeWrapperControlNotice(
        context,
        "agent_complete",
        nextControlVersion(session, homeDir),
        "requested"
      );
      writeProfilePilotControlNoticeSync(session, requested, homeDir);
    }
    await controlGatewaySessionIfManaged(session, "complete", homeDir);
    // 兼容仍在持有 Chrome pipe 的旧 Gateway：旧版本把 complete 当成临时接管，
    // 再发 stop 才能真正清掉 owner。新 Gateway 已在 complete 时停止，此调用会安全跳过。
    await controlGatewaySessionIfManaged(session, "stop", homeDir);
    const daemonPid = readAgentBrowserDaemonPidSync(homeDir, session);
    const retired = retireAgentBrowserSessionSync(session, daemonPid, homeDir);
    const releasedPorts = releaseAgentBrowserProfileLeasesForSessionSync(session, homeDir);
    const clearedNotices = clearProfilePilotNoticesForSession(session, homeDir);
    clearAgentBrowserControlWaitStateSync(session, undefined, homeDir);
    clearAgentBrowserCommandStateSync(session, undefined, homeDir);
    clearBrowserGatewayDaemonIdentity(session, homeDir);
    if (!retired) {
      process.stderr.write(`[ProfilePilot] Session ${session} 已从 Gateway 和 Profile 租约释放，但残留 agent-browser daemon 无法安全结束。\n`);
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "complete",
      ownership: "user",
      session,
      profile_id: context.profileId,
      profile_name: context.profileName,
      daemon_pid: daemonPid || null,
      released_ports: releasedPorts,
      cleared_notices: clearedNotices,
      message: "Agent 已完成当前任务，Session 和 Profile 租约已释放"
    }, null, 2)}\n`);
    return 0;
  }

  // resume 只允许由一次显式的“继续/交还 Agent”触发。先重新启用 Input Guard 所依赖的
  // 排它租约，再发布返回事件，防止事件先到而用户仍有一小段可点击窗口。
  setAgentBrowserProfileLeasesDelegatedSync(session, false, homeDir);
  try {
    await controlGatewaySessionIfManaged(session, "return", homeDir);
    const notice = makeWrapperControlNotice(context, "user_return", nextControlVersion(session, homeDir));
    writeProfilePilotControlNoticeSync(session, notice, homeDir);
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "resume",
      ownership: notice.ownership,
      session,
      profile_id: notice.profileId,
      profile_name: notice.profileName,
      control_version: notice.controlVersion,
      message: notice.message
    }, null, 2)}\n`);
  } catch (error) {
    setAgentBrowserProfileLeasesDelegatedSync(session, true, homeDir);
    await controlGatewaySessionIfManaged(session, "takeover", homeDir).catch(() => undefined);
    throw error;
  }
  return 0;
}

async function runGatewayCloseProfile(
  args: string[],
  session: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const publicPort = cdpPortFromAgentBrowserArgs(args);
  if (!publicPort) {
    process.stderr.write(
      "[ProfilePilot] 用法：agent-browser --cdp <逻辑端口> profilepilot close\n"
    );
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  try {
    const response = await requestBrowserGateway(
      { action: "status" },
      { homeDir, timeoutMs: 3_000 }
    );
    const profile = gatewayProfiles(response).find(
      (candidate) => Number(candidate.publicPort) === publicPort
    );
    if (!profile) {
      throw gatewayWrapperError(
        "GATEWAY_PROFILE_NOT_FOUND",
        `逻辑端口 ${publicPort} 当前没有受 ProfilePilot Gateway 管理的 Profile`
      );
    }
    const ownerSessionId =
      typeof profile.ownerSessionId === "string"
        ? profile.ownerSessionId
        : "";
    if (profile.ownership === "user" || profile.pendingUserAction) {
      throw gatewayWrapperError(
        "PROFILEPILOT_PENDING_USER_ACTION",
        `Profile“${String(profile.profileName || publicPort)}”当前由用户控制，拒绝从 CLI 关闭`
      );
    }
    if (ownerSessionId && ownerSessionId !== session) {
      throw gatewayWrapperError(
        "PROFILE_ALREADY_IN_USE",
        `Profile“${String(profile.profileName || publicPort)}”由另一个 Agent Session 占用`
      );
    }

    await requestBrowserGateway(
      {
        action: "unregister-profile",
        publicPort,
        closeChrome: true
      },
      { homeDir, timeoutMs: 10_000 }
    );

    const daemonPid = readAgentBrowserDaemonPidSync(homeDir, session);
    const retired = retireAgentBrowserSessionSync(session, daemonPid, homeDir);
    const releasedPorts = releaseAgentBrowserProfileLeasesForSessionSync(
      session,
      homeDir
    );
    const clearedNotices = clearProfilePilotNoticesForSession(session, homeDir);
    clearAgentBrowserControlWaitStateSync(session, undefined, homeDir);
    clearAgentBrowserCommandStateSync(session, undefined, homeDir);
    clearBrowserGatewayDaemonIdentity(session, homeDir);
    if (!retired) {
      throw gatewayWrapperError(
        "AGENT_DAEMON_RETIRE_FAILED",
        `Profile 已关闭，但 Session ${session} 的 agent-browser daemon 无法安全结束`
      );
    }

    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "close",
      session,
      profile_id: profile.profileId || null,
      profile_name: profile.profileName || null,
      cdp_port: publicPort,
      daemon_pid: daemonPid || null,
      released_ports: releasedPorts,
      cleared_notices: clearedNotices,
      message: `已通过 Gateway 关闭 Profile“${String(profile.profileName || publicPort)}”，并释放 Agent Session`
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(formatGatewayFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
}

async function runProfileBifrostConfig(
  args: string[],
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const publicPort = cdpPortFromAgentBrowserArgs(args);
  const clearRequested = args.includes("--clear");
  const listenerPort = parseCdpPortValue(optionValue(args, "--listener-port"));
  const rules = optionValues(args, "--rule");
  const groupRules = optionValues(args, "--group-rule");
  if (
    !publicPort ||
    (!clearRequested &&
      (!listenerPort || (!rules.length && !groupRules.length))) ||
    (clearRequested && (listenerPort || rules.length || groupRules.length))
  ) {
    process.stderr.write(
      "[ProfilePilot] 用法：agent-browser --cdp <逻辑端口> profilepilot bifrost (--clear | --listener-port <代理端口> (--rule <本地规则> | --group-rule <groupId/name>))\n"
    );
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  try {
    const configured = findConfiguredAgentBrowserProfileByPortSync(publicPort, env, homeDir);
    if (!configured) {
      throw gatewayWrapperError(
        "GATEWAY_PROFILE_NOT_CONFIGURED",
        `ProfilePilot 没有找到绑定到端口 ${publicPort} 的 Profile`
      );
    }
    const existing = configured.profile.bifrostProxy;
    if (clearRequested) {
      let running = false;
      try {
        await requestCdpVersionInfo(publicPort, homeDir);
        running = true;
      } catch {
        // Chrome 启动参数中的 --proxy-server 无法热清除；停止后再清理注册表与 listener。
      }
      if (running) {
        throw gatewayWrapperError(
          "PROFILE_RUNNING",
          `Profile“${configured.profileName}”正在运行；请先执行 profilepilot close，再清除 Bifrost 配置`
        );
      }
      const update = setConfiguredAgentBrowserProfileBifrostProxySync(
        publicPort,
        null,
        env,
        homeDir
      );
      const listenerDestroyed = update.previous
        ? await destroyProfileBifrostProxy(
            configured.profile.id,
            update.previous.listenerPort,
            env
          )
        : false;
      process.stdout.write(`${JSON.stringify({
        source: "ProfilePilot",
        ok: true,
        action: "bifrost-clear",
        profile_id: configured.profileId,
        profile_name: configured.profileName,
        cdp_port: publicPort,
        listener_port: update.previous?.listenerPort || null,
        listener_destroyed: listenerDestroyed,
        message: update.previous
          ? `已清除 Profile“${configured.profileName}”的 Bifrost 配置`
          : `Profile“${configured.profileName}”没有 Bifrost 配置，无需清理`
      }, null, 2)}\n`);
      return 0;
    }

    const config = validateBifrostProxyConfig({
      listenerPort: listenerPort as number,
      rules,
      groupRules
    });
    const configMatches = Boolean(
      existing &&
      existing.listenerPort === config.listenerPort &&
      JSON.stringify(existing.rules) === JSON.stringify(config.rules) &&
      JSON.stringify(existing.groupRules) === JSON.stringify(config.groupRules) &&
      JSON.stringify(existing.disabledRules || []) === JSON.stringify(config.disabledRules || []) &&
      JSON.stringify(existing.disabledGroupRules || []) === JSON.stringify(config.disabledGroupRules || [])
    );
    let running = false;
    try {
      await requestCdpVersionInfo(publicPort, homeDir);
      running = true;
    } catch {
      // 逻辑端口不可达即 Profile 已停止，允许更新启动配置。
    }
    if (running && !configMatches && !canHotUpdateProfileBifrostProxy(existing, config)) {
      throw gatewayWrapperError(
        "PROFILE_RUNNING",
        `Profile“${configured.profileName}”正在运行；当前只支持在入口端口不变时热更新 Bifrost 规则`
      );
    }

    if (running && !configMatches) {
      const update = setConfiguredAgentBrowserProfileBifrostProxySync(publicPort, config, env, homeDir);
      try {
        await ensureProfileBifrostProxy(configured.profile.id, config, env);
      } catch (error) {
        setConfiguredAgentBrowserProfileBifrostProxySync(publicPort, update.previous, env, homeDir);
        if (update.previous) {
          await ensureProfileBifrostProxy(configured.profile.id, update.previous, env).catch(() => undefined);
        }
        throw error;
      }
    } else if (running) {
      await ensureProfileBifrostProxy(configured.profile.id, config, env);
    } else {
      const update = setConfiguredAgentBrowserProfileBifrostProxySync(publicPort, config, env, homeDir);
      try {
        await ensureProfileBifrostProxy(configured.profile.id, config, env);
      } catch (error) {
        setConfiguredAgentBrowserProfileBifrostProxySync(publicPort, update.previous, env, homeDir);
        throw error;
      }
      if (update.previous && update.previous.listenerPort !== config.listenerPort) {
        await destroyProfileBifrostProxy(configured.profile.id, update.previous.listenerPort, env);
      }
    }

    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      ok: true,
      action: "bifrost",
      profile_id: configured.profileId,
      profile_name: configured.profileName,
      cdp_port: publicPort,
      listener_port: config.listenerPort,
      rules: config.rules,
      group_rules: config.groupRules,
      message: `已为 Profile“${configured.profileName}”配置 Bifrost 专属分流`
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(formatGatewayFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
}

async function runProfileReadinessCommand(
  args: string[],
  session: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const context = resolveProfilePilotControlContext(session, env, homeDir);
  const publicPort = context?.cdpPort || cdpPortFromAgentBrowserArgs(args);
  if (!context || !publicPort) {
    process.stderr.write(`${JSON.stringify({
      source: "ProfilePilot",
      version: 1,
      overall: "blocked",
      blocker_codes: ["TARGET_PROFILE_UNRESOLVED"],
      message: "没有找到当前 Session 对应的 Profile；先执行 agent-browser profilepilot profiles 并显式连接目标 Profile。"
    }, null, 2)}\n`);
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }

  const expectedProfile = optionValue(args, "--expect-profile")?.trim() || null;
  const expectedRules = optionValues(args, "--expect-rule");
  const expectedUrl = optionValue(args, "--expect-url")?.trim() || null;
  const expectedLogin = optionValue(args, "--expect-login")?.trim() || null;
  const configured = findConfiguredAgentBrowserProfileByPortSync(publicPort, env, homeDir);
  const gatewayProfile = await gatewaySessionProfile(session, homeDir).catch(() => null);
  const bifrost = configured?.profile.bifrostProxy || null;
  const disabledRules = new Set(bifrost?.disabledRules || []);
  const disabledGroupRules = new Set(bifrost?.disabledGroupRules || []);
  const activeRules = bifrost
    ? [
        ...bifrost.rules.filter((rule) => !disabledRules.has(rule)),
        ...bifrost.groupRules.filter((rule) => !disabledGroupRules.has(rule))
      ]
    : [];
  const missingRules = expectedRules.filter((rule) => !activeRules.includes(rule));
  const ruleReferences = bifrost
    ? [
        ...bifrost.rules.map((ref) => ({ kind: "local" as const, ref })),
        ...bifrost.groupRules.map((ref) => ({ kind: "group" as const, ref }))
      ]
    : [];
  const proxySnapshot = await getBifrostSnapshot(
    env,
    configured?.profile.upstreamProxy?.server ? [configured.profile.upstreamProxy.server] : [],
    ruleReferences
  ).catch(() => null);

  let cdpReady = false;
  try {
    await requestCdpVersionInfo(publicPort, homeDir);
    cdpReady = true;
  } catch {
    cdpReady = false;
  }

  const profileMatches = !expectedProfile ||
    expectedProfile === context.profileId ||
    expectedProfile === context.profileName;
  const ownershipReady = gatewayProfile?.sessionStatus === "active" && gatewayProfile.ownership === "agent";
  const targetUrl = typeof gatewayProfile?.agentTarget === "object" && gatewayProfile.agentTarget
    ? String((gatewayProfile.agentTarget as { url?: unknown }).url || "")
    : "";
  const targetMatches = !expectedUrl || Boolean(targetUrl && targetUrl.includes(expectedUrl));
  const rawProfileId = configured?.profile.id || context.profileId.replace(/^isolated:/, "");
  const binding = bifrost
    ? proxySnapshot?.ports.find((entry) => entry.port === bifrost.listenerPort)
    : null;
  const proxyReady = bifrost
    ? Boolean(proxySnapshot?.running && binding?.name === `profilepilot:${rawProfileId}` && !missingRules.length)
    : configured?.profile.upstreamProxy
      ? proxySnapshot?.upstreamHealth?.[configured.profile.upstreamProxy.server] === true
      : true;

  const checks = [
    readinessCliCheck(
      "profile",
      profileMatches ? "TARGET_PROFILE_MATCHED" : "TARGET_PROFILE_MISMATCH",
      profileMatches ? "pass" : "fail",
      expectedProfile,
      `${context.profileName} · ${context.profileId}`,
      profileMatches ? null : "停止操作，选择任务明确指定的 Profile。"
    ),
    readinessCliCheck(
      "cdp",
      cdpReady ? "CDP_READY" : "CDP_UNAVAILABLE",
      cdpReady ? "pass" : "fail",
      `逻辑端口 ${publicPort}`,
      cdpReady ? "可连接" : "不可达",
      cdpReady ? null : "通过 ProfilePilot Gateway 启动或恢复该 Profile。"
    ),
    readinessCliCheck(
      "proxy",
      proxyReady ? "PROXY_READY" : missingRules.length ? "BIFROST_RULE_MISMATCH" : "PROXY_UNAVAILABLE",
      proxyReady ? "pass" : "fail",
      expectedRules.length ? expectedRules.join(" · ") : bifrost ? "Bifrost 专属入口" : "Profile 已保存的代理配置",
      bifrost
        ? `${proxySnapshot?.running ? "Bifrost 运行中" : "Bifrost 不可用"} · ${activeRules.join(" · ") || "无启用规则"}`
        : configured?.profile.upstreamProxy?.server || (configured?.profile.directConnection ? "直接联网（绕过系统代理）" : "跟随系统代理"),
      proxyReady ? null : missingRules.length ? `缺少规则：${missingRules.join(" · ")}` : "恢复代理入口后重新检查。"
    ),
    readinessCliCheck(
      "target-route",
      !expectedUrl ? "TARGET_ROUTE_NOT_REQUESTED" : targetMatches ? "TARGET_ROUTE_MATCHED" : targetUrl ? "TARGET_ROUTE_MISMATCH" : "TARGET_ROUTE_UNKNOWN",
      !expectedUrl ? "not_applicable" : targetMatches ? "pass" : targetUrl ? "fail" : "unknown",
      expectedUrl,
      targetUrl || "尚未观测到 Agent 目标页面",
      !expectedUrl || targetMatches ? null : "导航到目标页面并重新 snapshot。"
    ),
    readinessCliCheck(
      "login",
      expectedLogin ? "SITE_LOGIN_REQUIRES_VERIFICATION" : "LOGIN_NOT_REQUESTED",
      expectedLogin ? "unknown" : "not_applicable",
      expectedLogin,
      expectedLogin ? "ProfilePilot 不用 Cookies 文件推断站点登录成功" : "未指定",
      expectedLogin ? "调用对应站点的登录验证工具，把验证结果作为下一份 receipt 的证据。" : null
    ),
    readinessCliCheck(
      "ownership",
      ownershipReady ? "AGENT_OWNS_PROFILE" : "AGENT_CONTROL_NOT_ACQUIRED",
      ownershipReady ? "pass" : "fail",
      "Agent",
      gatewayProfile ? `${String(gatewayProfile.ownership)} · ${String(gatewayProfile.driverState || "unknown")}` : "Gateway Session 不存在",
      ownershipReady ? null : "不要绕过 Gateway；等待用户交还或重新建立受控连接。"
    ),
    readinessCliCheck(
      "foreground",
      "PROFILE_FOREGROUND_NOT_REQUIRED",
      "not_applicable",
      "允许后台运行",
      "CLI 不激活窗口",
      null
    ),
    readinessCliCheck(
      "session-identity",
      "SESSION_IDENTITY_CANONICAL",
      "pass",
      session,
      canonicalSessionIdFromWrapperSession(session),
      null
    )
  ];
  const blockerCodes = checks.filter((check) => check.status === "fail").map((check) => check.code);
  const unknownCodes = checks.filter((check) => check.status === "unknown").map((check) => check.code);
  const overall = blockerCodes.length ? "blocked" : unknownCodes.length ? "degraded" : "ready";
  const receipt = {
    source: "ProfilePilot",
    version: 1,
    receipt_id: `${context.profileId}:${new Date().toISOString()}`,
    generated_at: new Date().toISOString(),
    ok: overall === "ready",
    overall,
    target: {
      profile_id: context.profileId,
      profile_name: context.profileName,
      expected_profile: expectedProfile,
      expected_rules: expectedRules,
      expected_url: expectedUrl,
      expected_login: expectedLogin
    },
    checks,
    blocker_codes: blockerCodes,
    unknown_codes: unknownCodes,
    session_identity: {
      canonical_session_id: canonicalSessionIdFromWrapperSession(session),
      native_session: session,
      provenance: "完整 representations/provenance 由桌面端 agent-session-core 索引提供"
    }
  };
  const output = `${JSON.stringify(receipt, null, 2)}\n`;
  if (overall === "ready") {
    process.stdout.write(output);
    return 0;
  }
  process.stderr.write(output);
  return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
}

function readinessCliCheck(
  id: string,
  code: string,
  status: "pass" | "fail" | "unknown" | "not_applicable",
  expected: string | null,
  actual: string,
  action: string | null
): {
  id: string;
  code: string;
  status: "pass" | "fail" | "unknown" | "not_applicable";
  expected: string | null;
  actual: string;
  action: string | null;
} {
  return { id, code, status, expected, actual, action };
}

function canonicalSessionIdFromWrapperSession(session: string): string {
  const codex = session.match(/^cx-([0-9a-fA-F-]{36})$/)?.[1];
  if (codex) return `codex:${codex.toLowerCase()}`;
  const claude = session.match(/^cc-([0-9a-fA-F-]{36})$/)?.[1];
  if (claude) return `claude:${claude.toLowerCase()}`;
  return `named:${session}`;
}

async function runGatewayExtensionCommand(
  args: string[],
  session: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const positionals = positionalArgs(args);
  const command = positionals[2];
  const isLoadUnpacked = command === "load-unpacked" && Boolean(positionals[3]) && positionals.length === 4;
  const isTriggerAction = command === "trigger-action" && Boolean(positionals[3]) && positionals.length === 4;
  if (!isLoadUnpacked && !isTriggerAction) {
    process.stderr.write(
      "[ProfilePilot] 用法：agent-browser --cdp <逻辑端口> profilepilot extension <load-unpacked 扩展绝对路径|trigger-action 扩展ID [--target <targetId>]>\n"
    );
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  const publicPort = cdpPortFromAgentBrowserArgs(args);
  if (!publicPort) {
    process.stderr.write(`[ProfilePilot] ${command} 必须通过 --cdp 指定 ProfilePilot 逻辑端口。\n`);
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  let extension: ReturnType<typeof validateUnpackedExtensionPath> | null = null;
  const extensionId = String(positionals[3] || "").trim();
  if (isLoadUnpacked) {
    try {
      extension = validateUnpackedExtensionPath(positionals[3]);
    } catch (error) {
      process.stderr.write(formatExtensionLoadFailure(error, args, env));
      return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
    }
  } else if (!/^[a-p]{32}$/.test(extensionId)) {
    process.stderr.write("[ProfilePilot] trigger-action 需要 32 位 Chrome 扩展 ID。\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  const activeNotice = findActiveProfilePilotNotice(args, env);
  if (activeNotice) {
    process.stderr.write(formatHardStopNotice(activeNotice));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }

  const lease = acquireProfileLeaseForCommand(args, env);
  if (lease && !lease.ok) {
    process.stderr.write(formatProfileLeaseConflict(lease.lease, session, args, env));
    return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
  }
  const leaseContext = lease?.ok ? lease.context : null;
  if (!leaseContext) {
    process.stderr.write(`[ProfilePilot] 无法为 ${command} 建立 Profile 租约。\n`);
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  if (leaseContext.acquisition.replacedLease) {
    const retired = retireReplacedAgentBrowserLeaseOwnerSync(
      leaseContext.acquisition.replacedLease,
      homeDir
    );
    if (!retired) {
      releaseAgentBrowserProfileLeaseSync(publicPort, session, homeDir);
      process.stderr.write(formatProfileLeaseReclaimFailure(leaseContext.acquisition.replacedLease, session));
      return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
    }
  }

  const realAgentBrowser = resolveRealAgentBrowser(env);
  if (!realAgentBrowser) {
    releaseNewProfileLeaseAfterFailure(leaseContext, env);
    process.stderr.write("[ProfilePilot] 未找到真实 agent-browser 可执行文件。\n");
    return 127;
  }

  let transportReady = false;
  const commandState = beginBrowserCommandState(args, env, publicPort);
  writeSessionActivityIfBrowserOperation(args, env, publicPort);
  try {
    await prepareGatewayTransport(realAgentBrowser, args, env, publicPort, { quietConnect: true });
    transportReady = true;
    const response = await requestBrowserGateway(
      isLoadUnpacked
        ? {
            action: "load-unpacked-extension",
            publicPort,
            sessionId: session,
            daemonInstanceId: readOrCreateBrowserGatewayDaemonIdentity(session, homeDir),
            extensionPath: extension!.path
          }
        : {
            action: "trigger-extension-action",
            publicPort,
            sessionId: session,
            daemonInstanceId: readOrCreateBrowserGatewayDaemonIdentity(session, homeDir),
            extensionId,
            ...(optionValue(args, "--target") ? { targetId: optionValue(args, "--target") } : {})
          },
      { homeDir, timeoutMs: isLoadUnpacked ? 50_000 : 20_000 }
    );

    acknowledgeRequestedTakeover(args, env);
    const after = findActiveProfilePilotNotice(args, env);
    if (after) {
      process.stderr.write(formatHardStopNotice(after));
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }

    renewProfileLeaseAfterSuccess(leaseContext, args, env);
    writeSessionActivityIfBrowserOperation(args, env, publicPort);
    const result = response.result && typeof response.result === "object"
      ? response.result as Record<string, unknown>
      : null;
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot Gateway",
      ok: true,
      action: command,
      session,
      cdp_port: publicPort,
      extension_id: isLoadUnpacked
        ? typeof result?.id === "string" ? result.id : null
        : extensionId,
      ...(isLoadUnpacked ? { extension: response.extension } : {}),
      ...(isTriggerAction
        ? {
            target_id:
              optionValue(args, "--target") || result?.targetId || null,
            action_target_id:
              result?.actionTargetId ||
              (
                optionValue(args, "--target") &&
                result?.targetId !== optionValue(args, "--target")
                  ? result?.targetId
                  : null
              )
          }
        : {}),
      message: isLoadUnpacked
        ? `已通过 Gateway 加载未打包扩展：${extension!.name}`
        : "已通过 Gateway 在指定页面触发扩展 action"
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (transportReady) {
      renewProfileLeaseAfterSuccess(leaseContext, args, env);
    } else {
      releaseNewProfileLeaseAfterFailure(leaseContext, env);
    }
    process.stderr.write(formatExtensionLoadFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  } finally {
    if (commandState) {
      clearAgentBrowserCommandStateSync(commandState.session, commandState.commandId, commandState.homeDir);
    }
  }
}

async function runGatewayDeviceCommand(
  args: string[],
  session: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const positionals = positionalArgs(args);
  const command = positionals[2];
  const preset = positionals[3];
  const valid =
    (command === "emulate" && Boolean(preset) && positionals.length === 4) ||
    ((command === "clear" || command === "status") && positionals.length === 3);
  if (!valid) {
    process.stderr.write(
      "[ProfilePilot] 用法：agent-browser --cdp <逻辑端口> profilepilot device <emulate iphone-16-pro|status|clear> [--target <targetId>]\n"
    );
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  const publicPort = cdpPortFromAgentBrowserArgs(args);
  if (!publicPort) {
    process.stderr.write("[ProfilePilot] device 必须通过 --cdp 指定 ProfilePilot 逻辑端口。\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }

  const activeNotice = findActiveProfilePilotNotice(args, env);
  if (activeNotice) {
    process.stderr.write(formatHardStopNotice(activeNotice));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }

  const lease = acquireProfileLeaseForCommand(args, env);
  if (lease && !lease.ok) {
    process.stderr.write(formatProfileLeaseConflict(lease.lease, session, args, env));
    return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
  }
  const leaseContext = lease?.ok ? lease.context : null;
  if (!leaseContext) {
    process.stderr.write("[ProfilePilot] 无法为 device 建立 Profile 租约。\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  if (leaseContext.acquisition.replacedLease) {
    const retired = retireReplacedAgentBrowserLeaseOwnerSync(
      leaseContext.acquisition.replacedLease,
      homeDir
    );
    if (!retired) {
      releaseAgentBrowserProfileLeaseSync(publicPort, session, homeDir);
      process.stderr.write(formatProfileLeaseReclaimFailure(leaseContext.acquisition.replacedLease, session));
      return PROFILEPILOT_AGENT_BROWSER_LEASE_CONFLICT_EXIT_CODE;
    }
  }

  const realAgentBrowser = resolveRealAgentBrowser(env);
  if (!realAgentBrowser) {
    releaseNewProfileLeaseAfterFailure(leaseContext, env);
    process.stderr.write("[ProfilePilot] 未找到真实 agent-browser 可执行文件。\n");
    return 127;
  }

  let transportReady = false;
  const commandState = beginBrowserCommandState(args, env, publicPort);
  writeSessionActivityIfBrowserOperation(args, env, publicPort);
  try {
    await prepareGatewayTransport(realAgentBrowser, args, env, publicPort, { quietConnect: true });
    transportReady = true;
    const response = await requestBrowserGateway({
      action: "device-emulation",
      publicPort,
      sessionId: session,
      daemonInstanceId: readOrCreateBrowserGatewayDaemonIdentity(session, homeDir),
      command: command as "emulate" | "clear" | "status",
      ...(preset ? { preset } : {}),
      ...(optionValue(args, "--target") ? { targetId: optionValue(args, "--target") } : {})
    }, { homeDir, timeoutMs: 20_000 });

    acknowledgeRequestedTakeover(args, env);
    const after = findActiveProfilePilotNotice(args, env);
    if (after) {
      process.stderr.write(formatHardStopNotice(after));
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }

    renewProfileLeaseAfterSuccess(leaseContext, args, env);
    writeSessionActivityIfBrowserOperation(args, env, publicPort);
    const state = response.deviceEmulation && typeof response.deviceEmulation === "object"
      ? response.deviceEmulation as Record<string, unknown>
      : null;
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot Gateway",
      ok: true,
      action: `device-${command}`,
      session,
      cdp_port: publicPort,
      active: response.active === true,
      device: state,
      message: command === "emulate"
        ? `已对当前页面启用受控设备模拟：${String(state?.preset || preset)}`
        : command === "clear"
          ? "已清除当前 Session 的设备模拟"
          : response.active === true
            ? `当前设备模拟：${String(state?.preset || "")}`
            : "当前 Session 未启用设备模拟"
    }, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (transportReady) {
      renewProfileLeaseAfterSuccess(leaseContext, args, env);
    } else {
      releaseNewProfileLeaseAfterFailure(leaseContext, env);
    }
    process.stderr.write(formatGatewayFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  } finally {
    if (commandState) {
      clearAgentBrowserCommandStateSync(commandState.session, commandState.commandId, commandState.homeDir);
    }
  }
}

export async function prepareGatewayTransport(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  resolvedCdpPort?: number,
  options: { quietConnect?: boolean } = {}
): Promise<string[]> {
  if (!shouldCheckProfilePilotNotice(args)) return args;
  const sessionId = sessionFromAgentBrowserArgs(args, env);
  const publicPort = resolvedCdpPort || cdpPortFromAgentBrowserArgs(args);
  if (!sessionId || !publicPort) return args;
  const homeDir = gatewayHome(env);
  assertProtectedElectronPort(publicPort, homeDir);
  let status: GatewayControlResponse | null = null;
  try {
    status = await requestBrowserGateway({ action: "status" }, { homeDir, timeoutMs: 800 });
  } catch (error) {
    if (persistedGatewayOwnsPort(homeDir, publicPort)) throw error;
    const configured = findConfiguredAgentBrowserProfileByPortSync(publicPort, env, homeDir);
    if (!configured && !managedElectronPorts(homeDir).some(profile => profile.publicPort === publicPort)) {
      if (env.PROFILEPILOT_BROWSER_CLI !== "1" && await isReachableLegacyCdp(publicPort, homeDir)) return args;
      throw gatewayWrapperError(
        "GATEWAY_PROFILE_NOT_CONFIGURED",
        `ProfilePilot 没有找到绑定到端口 ${publicPort} 的 Profile`
      );
    }
    await ensureBrowserGatewayDaemon({ homeDir });
    status = await requestBrowserGateway({ action: "status" }, { homeDir, timeoutMs: 800 });
  }
  if (path.basename(executable) === "profilepilot-browser-engine.cjs" &&
      typeof status.protocolVersion === "number" && status.protocolVersion < 19) {
    throw gatewayWrapperError("GATEWAY_UPGRADE_REQUIRED",
      "当前 Gateway 仍在使用旧版连接协议。请先结束并关闭受管理的浏览器 / Electron 连接，再重启 ProfilePilot 完成 Gateway 更新；未执行浏览器动作。");
  }
  const initiallyActivePorts = Array.isArray(status.ports) ? status.ports.map(Number) : [];
  if (
    env.PROFILEPILOT_BROWSER_CLI !== "1" &&
    !initiallyActivePorts.includes(publicPort) &&
    !findConfiguredAgentBrowserProfileByPortSync(publicPort, env, homeDir) &&
    await isReachableLegacyCdp(publicPort, homeDir)
  ) {
    return args;
  }
  assertSessionIsNotBoundToAnotherGatewayProfile(status, sessionId, publicPort);
  status = await ensureConfiguredGatewayProfileRunning(publicPort, status, env, homeDir);
  const profiles = gatewayProfiles(status);
  const activePorts = Array.isArray(status.ports) ? status.ports.map(Number) : [];
  if (!activePorts.includes(publicPort)) {
    throw gatewayWrapperError("GATEWAY_PROFILE_NOT_RUNNING", `Gateway 管理的 Profile ${publicPort} 当前未启动`);
  }
  if (!profiles.some((profile) => Number(profile.publicPort) === publicPort)) {
    throw gatewayWrapperError("GATEWAY_PROFILE_NOT_RUNNING", `Gateway 端口 ${publicPort} 缺少有效 Profile 绑定`);
  }

  assertManagedGatewayLaunchOptions(args);
  const sharing = extractGatewaySharingOptions(args);
  const gatewayChildEnv = managedGatewayAgentBrowserEnv(env);
  const daemonInstanceId = readOrCreateBrowserGatewayDaemonIdentity(sessionId, homeDir);
  let acquire = await requestBrowserGateway({
    action: "acquire",
    publicPort,
    sessionId,
    daemonInstanceId,
    daemonPid: readAgentBrowserDaemonPidSync(homeDir, sessionId),
    driverKind: "agent-browser",
    driverLabel: env.PROFILEPILOT_BROWSER_CLI === "1" ? "ppilot browser CLI" : "agent-browser",
    ...sharing,
    agent: inferAgentFromSession(sessionId),
    project: projectFromEnv(env),
    branch: branchFromEnv(env)
  }, { homeDir, timeoutMs: 3_000 });
  const webSocketUrl = typeof acquire.webSocketUrl === "string" ? acquire.webSocketUrl : "";
  if (!webSocketUrl) throw gatewayWrapperError("GATEWAY_INVALID_RESPONSE", "Gateway 没有返回 WebSocket Ticket");
  const dialogSetting = prepareGatewayNoAutoDialog(args, env, sessionId, daemonInstanceId, homeDir, acquire.connectionActive === true);
  args = dialogSetting.args;
  const command = agentBrowserCommandName(args);
  if (command === "connect") {
    return replaceConnectTarget(stripGatewaySharingFlags(stripCdpOption(args)), webSocketUrl);
  }
  if (acquire.connectionActive !== true) {
    let lastConnectError: Error | undefined;
    let lastDiagnostic = "";
    let lastConnectStatus: number | null = null;
    for (let attempt = 1; attempt <= 3 && acquire.connectionActive !== true; attempt += 1) {
      assertGatewayConnectStillCurrent(args, env, sessionId, daemonInstanceId, homeDir);
      const attemptWebSocketUrl = typeof acquire.webSocketUrl === "string" ? acquire.webSocketUrl : "";
      if (!attemptWebSocketUrl) {
        throw gatewayWrapperError("GATEWAY_INVALID_RESPONSE", "Gateway 没有返回 WebSocket Ticket");
      }
      const connected = await spawnRealAgentBrowser(
        executable,
        ["--session", sessionId, ...dialogSetting.connectArgs, "connect", attemptWebSocketUrl],
        gatewayChildEnv,
        null,
        options.quietConnect ? "ignore" : "inherit",
        true
      );
      lastConnectError = connected.error;
      lastDiagnostic = connected.diagnostic || "";
      if (connected.status !== 0 && lastDiagnostic) {
        process.stderr.write(`[ProfilePilot] Browser engine connection: ${lastDiagnostic.replace(/wss?:\/\/\S+/g, "[Gateway endpoint]").slice(-4096)}\n`);
      }
      lastConnectStatus = connected.status;
      // complete/takeover may have run while the native connect command was pending.
      // Never let its late result reacquire a released session with the old identity.
      assertGatewayConnectStillCurrent(args, env, sessionId, daemonInstanceId, homeDir);
      // Parallel commands may both observe an initially disconnected daemon. Re-acquire
      // after every attempt: it both observes the winner and issues a fresh one-shot Ticket.
      acquire = await requestBrowserGateway({
        action: "acquire",
        publicPort,
        sessionId,
        daemonInstanceId,
        daemonPid: readAgentBrowserDaemonPidSync(homeDir, sessionId),
        driverKind: "agent-browser",
        driverLabel: env.PROFILEPILOT_BROWSER_CLI === "1" ? "ppilot browser CLI" : "agent-browser",
        ...sharing,
        agent: inferAgentFromSession(sessionId),
        project: projectFromEnv(env),
        branch: branchFromEnv(env)
      }, { homeDir, timeoutMs: 3_000 });
      if (acquire.connectionActive === true) {
        // A live socket does not mean the CLI initialized its browser. In
        // particular, connect can leave a socket open after a tab liveness
        // failure; executing the next command would auto-launch a local browser.
        if (connected.error || connected.signal || connected.status !== 0) {
          await requestBrowserGateway({ action: "control", sessionId, command: "stop" }, { homeDir, timeoutMs: 3_000 }).catch(() => undefined);
          const failure = classifyGatewayConnectFailure(lastDiagnostic, connected.error?.code);
          throw gatewayWrapperError(failure.code, `${failure.message}（连接命令退出码 ${connected.status ?? "unknown"}）；已拒绝执行后续浏览器命令。`);
        }
        break;
      }
      if (attempt < 3) {
        await new Promise<void>((resolve) => setTimeout(resolve, attempt === 1 ? 250 : 750));
      }
    }
    if (acquire.connectionActive !== true) {
      await requestBrowserGateway({
        action: "reconnect-failed",
        sessionId,
        daemonInstanceId
      }, { homeDir, timeoutMs: 3_000 }).catch(() => undefined);
      const failure = classifyGatewayConnectFailure(lastDiagnostic, (lastConnectError as NodeJS.ErrnoException | undefined)?.code);
      throw gatewayWrapperError(failure.code, `${failure.message}（最后退出码 ${lastConnectStatus ?? "unknown"}）。旧 Session 已释放；停止重试，先恢复驱动/Gateway。`);
    }
    // The first acquire happens before agent-browser has created its daemon PID file.
    // Confirm the live connection once more so Gateway becomes the complete source of
    // truth for both connectionActive and daemonPid; otherwise the UI must (correctly)
    // refuse to infer a real Agent from a lease alone.
    assertGatewayConnectStillCurrent(args, env, sessionId, daemonInstanceId, homeDir);
    const confirmed = await requestBrowserGateway({
      action: "acquire",
      publicPort,
      sessionId,
      daemonInstanceId,
      daemonPid: readAgentBrowserDaemonPidSync(homeDir, sessionId),
      driverKind: "agent-browser",
      driverLabel: env.PROFILEPILOT_BROWSER_CLI === "1" ? "ppilot browser CLI" : "agent-browser",
      ...sharing,
      agent: inferAgentFromSession(sessionId),
      project: projectFromEnv(env),
      branch: branchFromEnv(env)
    }, { homeDir, timeoutMs: 3_000 });
    if (confirmed.connectionActive !== true) {
      throw gatewayWrapperError("GATEWAY_CONNECT_FAILED", "agent-browser daemon 已启动，但 Gateway 未观察到有效连接");
    }
  }
  // Bind the real CLI explicitly as well as the Gateway. Shell shims and
  // environment defaults must not redirect the operation to another daemon.
  const stripped = stripGatewaySharingFlags(stripCdpOption(args));
  return optionValue(stripped, "--session") === undefined
    ? ["--session", sessionId, ...stripped]
    : stripped;
}

function assertSessionIsNotBoundToAnotherGatewayProfile(
  status: GatewayControlResponse,
  sessionId: string,
  requestedPort: number
): void {
  const binding = gatewayProfiles(status).find(
    (profile) => (
      profile.ownerSessionId === sessionId ||
      Boolean(profile.sessions && typeof profile.sessions === "object" && sessionId in (profile.sessions as Record<string, unknown>))
    ) && Number(profile.publicPort) !== requestedPort
  );
  if (!binding) return;
  const boundPort = Number(binding.publicPort);
  throw gatewayWrapperError(
    "SESSION_ALREADY_BOUND",
    `当前 Session 已绑定端口 ${Number.isSafeInteger(boundPort) ? boundPort : "unknown"}，不能同时驱动端口 ${requestedPort}`
  );
}

async function isReachableLegacyCdp(publicPort: number, homeDir: string): Promise<boolean> {
  try {
    await requestCdpVersionInfo(publicPort, homeDir);
    return true;
  } catch {
    return false;
  }
}

function stripCdpOption(args: string[]): string[] {
  const next: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--cdp") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--cdp=")) continue;
    next.push(arg);
  }
  return next;
}

function replaceConnectTarget(args: string[], webSocketUrl: string): string[] {
  const next = [...args];
  const indices = positionalArgIndices(next);
  if (indices.length >= 2 && next[indices[0]] === "connect") {
    next[indices[1]] = webSocketUrl;
    return next;
  }
  return ["connect", webSocketUrl];
}

async function controlGatewaySessionIfManaged(
  sessionId: string,
  command: "takeover" | "complete" | "return" | "stop",
  homeDir: string,
  pendingUserAction?: string,
  revealAgentTarget = false,
  preserveDeviceEmulation = false
): Promise<GatewayControlResponse | null> {
  if (!await isGatewaySessionManaged(sessionId, homeDir)) return null;
  const response = await requestBrowserGateway({
    action: "control",
    sessionId,
    command,
    ...(pendingUserAction ? { pendingUserAction } : {}),
    ...(revealAgentTarget ? { revealAgentTarget: true } : {}),
    ...(preserveDeviceEmulation ? { preserveDeviceEmulation: true } : {})
  }, { homeDir, timeoutMs: revealAgentTarget ? HANDOFF_GATEWAY_TIMEOUT_MS : 3_000 });
  if (
    revealAgentTarget &&
    !("revealedTarget" in response) &&
    !("profileFocused" in response) &&
    !("revealError" in response)
  ) {
    return {
      ...response,
      revealedTarget: null,
      profileFocused: false,
      revealError: "当前 Gateway 尚未升级到支持自动显示 Agent 标签页的版本"
    };
  }
  return response;
}

async function isGatewaySessionManaged(sessionId: string, homeDir: string): Promise<boolean> {
  return Boolean(await gatewaySessionProfile(sessionId, homeDir));
}

async function gatewaySessionProfile(
  sessionId: string,
  homeDir: string,
  timeoutMs = 800
): Promise<Record<string, unknown> | null> {
  let status: GatewayControlResponse;
  try {
    status = await requestBrowserGateway({ action: "status" }, { homeDir, timeoutMs });
  } catch (error) {
    if (persistedGatewayOwnsSession(homeDir, sessionId)) throw error;
    return null;
  }
  return gatewayProfiles(status).find((profile) =>
    profile.ownerSessionId === sessionId ||
    Boolean(profile.sessions && typeof profile.sessions === "object" && sessionId in (profile.sessions as Record<string, unknown>))
  ) || null;
}

async function runGatewayRawCdp(
  args: string[],
  sessionId: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): Promise<number> {
  const positionals = positionalArgs(args);
  if (positionals[2] === "capabilities") {
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot Gateway",
      ok: true,
      command: "agent-browser profilepilot cdp call <Method> [--target <targetId>] [--params '<JSON>' | --params-stdin]",
      allowed_domains: ["DOM", "Emulation", "Input", "Page", "Runtime", "Target", "Network"],
      target_scoped_methods: "未传 --target 时自动选择当前 page 并临时 attach",
      denied_examples: ["Browser.close", "Network.getAllCookies", "Storage.clearDataForOrigin", "Target.closeTarget"]
    }, null, 2)}\n`);
    return 0;
  }
  if (positionals[2] !== "call" || !positionals[3]) {
    process.stderr.write("[ProfilePilot] 用法：agent-browser profilepilot cdp call <Method> [--target <targetId>] [--params '<JSON>' | --params-stdin]\n");
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  const context = resolveProfilePilotControlContext(sessionId, env, homeDir);
  if (!context?.cdpPort) {
    process.stderr.write(`[ProfilePilot] 找不到 Session ${sessionId} 对应的 Gateway Profile。\n`);
    return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
  }
  let params: Record<string, unknown> = {};
  let paramsText = optionValue(args, "--params");
  if (!paramsText && args.includes("--params-stdin")) {
    try {
      paramsText = await readLimitedStdin();
    } catch (error) {
      process.stderr.write(formatGatewayFailure(error, args, env));
      return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
    }
  }
  if (paramsText) {
    try {
      const parsed = JSON.parse(paramsText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("params must be an object");
      params = parsed as Record<string, unknown>;
    } catch (error) {
      process.stderr.write(`[ProfilePilot] --params 必须是 JSON 对象：${error instanceof Error ? error.message : String(error)}\n`);
      return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
    }
  }
  try {
    const response = await requestBrowserGateway({
      action: "raw-cdp",
      publicPort: context.cdpPort,
      sessionId,
      daemonInstanceId: readOrCreateBrowserGatewayDaemonIdentity(sessionId, homeDir),
      method: positionals[3],
      params,
      targetId: optionValue(args, "--target")
    }, { homeDir, timeoutMs: 20_000 });
    process.stdout.write(`${JSON.stringify({ source: "ProfilePilot Gateway", ok: true, method: positionals[3], result: response.result }, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (isControlledRawCdpFailure(error)) {
      process.stderr.write(formatControlledRawCdpFailure(error, args, env));
      return PROFILEPILOT_AGENT_BROWSER_USAGE_EXIT_CODE;
    }
    process.stderr.write(formatGatewayFailure(error, args, env));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
}

async function readLimitedStdin(maxBytes = 4 * 1024 * 1024): Promise<string> {
  if (process.stdin.isTTY) {
    throw gatewayWrapperError("GATEWAY_STDIN_REQUIRED", "--params-stdin 需要从标准输入传入 JSON 对象");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytes += buffer.length;
    if (bytes > maxBytes) throw gatewayWrapperError("GATEWAY_PARAMS_TOO_LARGE", "Raw CDP 参数超过 4MB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function optionValue(args: string[], option: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === option) return args[index + 1];
    if (args[index].startsWith(`${option}=`)) return args[index].slice(option.length + 1);
  }
  return undefined;
}

function optionValues(args: string[], option: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === option) {
      const value = args[index + 1]?.trim();
      if (value) values.push(value);
      index += 1;
      continue;
    }
    if (args[index].startsWith(`${option}=`)) {
      const value = args[index].slice(option.length + 1).trim();
      if (value) values.push(value);
    }
  }
  return [...new Set(values)];
}

function gatewayProfiles(response: GatewayControlResponse): Array<Record<string, unknown>> {
  const state = response.state;
  if (!state || typeof state !== "object") return [];
  const profiles = (state as { profiles?: unknown }).profiles;
  return Array.isArray(profiles) ? profiles.filter((profile): profile is Record<string, unknown> => Boolean(profile && typeof profile === "object")) : [];
}

function gatewayResponseProfile(response: GatewayControlResponse | null): Record<string, unknown> | null {
  const profile = response?.profile;
  return profile && typeof profile === "object" ? profile as Record<string, unknown> : null;
}

function persistedGatewayOwnsPort(homeDir: string, publicPort: number): boolean {
  return persistedGatewayProfiles(homeDir).some((profile) => Number(profile.publicPort) === publicPort);
}

function persistedGatewayOwnsSession(homeDir: string, sessionId: string): boolean {
  return persistedGatewayProfiles(homeDir).some((profile) =>
    profile.ownerSessionId === sessionId ||
    Boolean(profile.sessions && typeof profile.sessions === "object" && sessionId in (profile.sessions as Record<string, unknown>))
  );
}

function persistedGatewayProfiles(homeDir: string): Array<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(readFileSync(path.join(homeDir, ".profilepilot", "gateway", "state.json"), "utf8"));
    return Array.isArray(parsed?.profiles) ? parsed.profiles : [];
  } catch {
    return [];
  }
}

function gatewayWrapperError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function formatGatewayFailure(error: unknown, args: string[], env: NodeJS.ProcessEnv): string {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code : "GATEWAY_ERROR";
  noteControlTraceResponse({ ok: false, code, recovery: controlRecovery(code) });
  return `${JSON.stringify({
    source: "ProfilePilot Gateway",
    error_code: code,
    recovery: controlRecovery(code),
    hard_stop: true,
    message: typeof candidate?.message === "string" ? candidate.message : String(error || "Gateway error"),
    session: sessionFromAgentBrowserArgs(args, env) || null,
    cdp_port: cdpPortFromAgentBrowserArgs(args) || null,
    action: code === "PROFILE_AGENT_ACCESS_DISABLED"
      ? "停手：不要连接或绕过该 Profile；先执行 agent-browser profilepilot profiles，选择允许 Agent 使用且名称与任务匹配的 Profile。"
      : "停手：不要绕过 Gateway 直连 Chrome CDP；先恢复 ProfilePilot Gateway 或交还控制权。"
  }, null, 2)}\n`;
}

function isControlledRawCdpFailure(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    detail?: unknown;
  } | null;
  const code = candidate?.code;
  const detail =
    candidate?.detail && typeof candidate.detail === "object"
      ? candidate.detail as { hard_stop?: unknown }
      : null;
  return (
    code === "RAW_CDP_METHOD_DENIED" ||
    code === "CDP_CALL_TIMEOUT" ||
    code === "AGENT_TARGET_NOT_FOUND" ||
    code === "RAW_CDP_TARGET_NOT_FOUND" ||
    (detail !== null && detail.hard_stop !== true)
  );
}

export function formatControlledRawCdpFailure(
  error: unknown,
  args: string[],
  env: NodeJS.ProcessEnv
): string {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const code =
    typeof candidate?.code === "string"
      ? candidate.code
      : "RAW_CDP_METHOD_DENIED";
  noteControlTraceResponse({ ok: false, code, recovery: controlRecovery(code) });
  return `${JSON.stringify({
    source: "ProfilePilot Gateway",
    error_code: code,
    recovery: controlRecovery(code),
    hard_stop: false,
    message: typeof candidate?.message === "string" ? candidate.message : String(error || "Raw CDP method denied"),
    session: sessionFromAgentBrowserArgs(args, env) || null,
    cdp_port: cdpPortFromAgentBrowserArgs(args) || null,
    action:
      code === "CDP_CALL_TIMEOUT"
        ? "本次 CDP 调用已超时并被终止；Gateway 连接仍可继续使用，请检查页面任务本身是否会一直等待。"
        : code === "AGENT_TARGET_NOT_FOUND" ||
            code === "RAW_CDP_TARGET_NOT_FOUND"
          ? "指定页面 Target 已不存在或不是 page；请先调用 Target.getTargets 获取当前页面 ID 后重试。"
          : code === "RAW_CDP_METHOD_DENIED"
            ? "该 CDP 方法不在受控白名单内；请改用 ProfilePilot 允许的非破坏性命令。"
            : "本次 CDP 调用被页面或 Chrome 拒绝；Gateway 连接仍可继续使用，请修正目标或参数后重试。"
  }, null, 2)}\n`;
}

function formatExtensionLoadFailure(error: unknown, args: string[], env: NodeJS.ProcessEnv): string {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  return `${JSON.stringify({
    source: "ProfilePilot Gateway",
    error_code: typeof candidate?.code === "string" ? candidate.code : "EXTENSION_LOAD_FAILED",
    hard_stop: true,
    message: typeof candidate?.message === "string" ? candidate.message : String(error || "扩展加载失败"),
    session: sessionFromAgentBrowserArgs(args, env) || null,
    cdp_port: cdpPortFromAgentBrowserArgs(args) || null,
    action: "检查扩展绝对路径和 manifest.json；不要改用原生文件选择器或绕过 Gateway。"
  }, null, 2)}\n`;
}

interface ProfilePilotControlContext {
  session: string;
  cdpPort: number;
  profileId: string;
  profileName: string;
  pid: number;
  label: string;
  sessionTitle?: string;
  agent?: string;
}

function resolveProfilePilotControlContext(
  session: string,
  env: NodeJS.ProcessEnv,
  homeDir: string
): ProfilePilotControlContext | null {
  const existing = readAnyProfilePilotControlNotice(session, homeDir);
  const lease = findAgentBrowserProfileLeaseForSessionSync(session, homeDir);
  const activity = readAgentBrowserSessionActivitySync(session, homeDir);
  const cdpPort = lease?.cdpPort || activity?.cdpPort;
  if (!cdpPort && !existing) {
    return null;
  }
  const target = cdpPort ? resolveAgentBrowserProfileTargetSync(cdpPort, env, homeDir) : null;
  const pid = lease?.daemonPid || activity?.daemonPid || existing?.pid || lease?.holderPid || activity?.pid || process.pid;
  const project = lease?.project || activity?.project || existing?.sessionTitle;
  return {
    session,
    cdpPort: cdpPort || 0,
    profileId: lease?.profileId || existing?.profileId || target?.profileId || `cdp-${cdpPort}`,
    profileName: lease?.profileName || existing?.profileName || target?.profileName || `Chrome ${cdpPort}`,
    pid,
    label: existing?.label || `agent-browser (${session})`,
    sessionTitle: project,
    agent: lease?.agent || activity?.agent || existing?.agent || inferAgentFromSession(session)
  };
}

function makeWrapperControlNotice(
  context: ProfilePilotControlContext,
  reason: "agent_complete" | "user_return",
  controlVersion: number,
  handoffState: AgentControlNotice["handoffState"] = reason === "agent_complete" ? "quiesced" : undefined
): AgentControlNotice {
  const agentComplete = reason === "agent_complete";
  const notice: AgentControlNotice = {
    version: 1,
    controlVersion,
    code: agentComplete ? "AGENT_USER_IN_CONTROL" : "AGENT_CONTROL_RETURNED",
    reason,
    ownership: agentComplete ? "agentDelegatedToUser" : "agent",
    message: agentComplete
      ? "Agent 已完成当前任务，正在释放 Session 和 Profile"
      : "用户已将浏览器控制权交还 Agent",
    action: agentComplete
      ? "停手：当前任务已完成，ProfilePilot 正在关闭 Agent Session 并释放 Profile；不要重试或重新连接"
      : "控制权已恢复：重新 snapshot 后再继续，不要复用接管前的元素引用",
    hardStop: agentComplete,
    profileId: context.profileId,
    profileName: context.profileName,
    pid: context.pid,
    label: context.label,
    session: context.session,
    at: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z"
  };
  if (handoffState) {
    notice.handoffState = handoffState;
  }
  if (context.sessionTitle) {
    notice.sessionTitle = context.sessionTitle;
  }
  if (context.agent) {
    notice.agent = context.agent;
  }
  return notice;
}

function makeWrapperHandoffNotice(
  context: ProfilePilotControlContext,
  pendingUserAction: string,
  controlVersion: number,
  handoffState: NonNullable<AgentControlNotice["handoffState"]>
): AgentControlNotice {
  const notice: AgentControlNotice = {
    version: 1,
    controlVersion,
    code: "AGENT_USER_IN_CONTROL",
    reason: "user_takeover",
    ownership: "agentDelegatedToUser",
    handoffState,
    pendingUserAction,
    message: `等待用户完成：${pendingUserAction}`,
    action: "停手：Session 和 Profile 仍保留；等待用户明确完成后再 resume，重新 snapshot 后继续",
    hardStop: true,
    profileId: context.profileId,
    profileName: context.profileName,
    pid: context.pid,
    label: context.label,
    session: context.session,
    at: new Date().toISOString(),
    expiresAt: "9999-12-31T23:59:59.999Z"
  };
  if (context.sessionTitle) notice.sessionTitle = context.sessionTitle;
  if (context.agent) notice.agent = context.agent;
  return notice;
}

function readAnyProfilePilotControlNotice(session: string, homeDir: string): AgentControlNotice | null {
  let newest: AgentControlNotice | null = null;
  for (const filePath of profilePilotNoticePaths(homeDir, session)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AgentControlNotice>;
      if (!parsed || parsed.version !== 1 || parsed.session !== session || typeof parsed.reason !== "string") {
        continue;
      }
      const notice = parsed as AgentControlNotice;
      const version = Number.isSafeInteger(notice.controlVersion) ? notice.controlVersion : 0;
      const newestVersion = newest && Number.isSafeInteger(newest.controlVersion) ? newest.controlVersion : 0;
      if (!newest || version >= newestVersion) {
        newest = notice;
      }
    } catch {
      // 尝试镜像路径。
    }
  }
  return newest;
}

function nextControlVersion(session: string, homeDir: string): number {
  const current = readAnyProfilePilotControlNotice(session, homeDir);
  const version = current && Number.isSafeInteger(current.controlVersion) ? current.controlVersion : 0;
  return Math.max(0, version) + 1;
}

function writeProfilePilotControlNoticeSync(
  session: string,
  notice: AgentControlNotice,
  homeDir: string
): void {
  for (const filePath of profilePilotNoticePaths(homeDir, session)) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(notice, null, 2)}\n`, { mode: 0o600 });
    renameSync(tempPath, filePath);
  }
}

function acknowledgeRequestedTakeover(args: string[], env: NodeJS.ProcessEnv): void {
  const session = sessionFromAgentBrowserArgs(args, env);
  if (!session) return;
  const homeDir = gatewayHome(env);
  const current = readAnyProfilePilotControlNotice(session, homeDir);
  if (
    !current ||
    current.reason !== "user_takeover" ||
    current.hardStop !== true ||
    current.handoffState !== "requested"
  ) {
    return;
  }
  const quiesced: AgentControlNotice = {
    ...current,
    controlVersion: Math.max(0, Number(current.controlVersion) || 0) + 1,
    handoffState: "quiesced",
    at: new Date().toISOString()
  };
  setAgentBrowserProfileLeasesDelegatedSync(session, true, homeDir);
  writeProfilePilotControlNoticeSync(session, quiesced, homeDir);
}

async function waitForProfilePilotControl(
  session: string,
  homeDir: string,
  timeoutMs?: number
): Promise<number> {
  const initial = consumeWaitableControlState(session, homeDir);
  if (initial !== null) {
    return initial;
  }

  const directories = [...new Set(profilePilotNoticePaths(homeDir, session).map((filePath) => path.dirname(filePath)))];
  directories.forEach((directory) => mkdirSync(directory, { recursive: true }));
  writeAgentBrowserControlWaitStateSync(session, process.pid, homeDir);
  try {
    return await new Promise<number>((resolve) => {
      const watchers = new Map<string, FSWatcher>();
      let timer: NodeJS.Timeout | null = null;
      let done = false;
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        for (const watcher of watchers.values()) {
          try {
            watcher.close();
          } catch {
            // watcher may already be closed.
          }
        }
        watchers.clear();
        resolve(code);
      };
      const check = (): void => {
        const code = consumeWaitableControlState(session, homeDir);
        if (code !== null) finish(code);
      };
      const armWatcher = (directory: string): void => {
        if (done || watchers.has(directory)) return;
        try {
          const watcher = watch(directory, (_event, filename) => {
            if (!filename || String(filename).includes(session)) check();
          });
          watchers.set(directory, watcher);
          watcher.once("error", () => {
            watchers.delete(directory);
            try {
              watcher.close();
            } catch {
              // The replacement watcher below becomes the new durable subscription.
            }
            if (!done) {
              check();
              setImmediate(() => armWatcher(directory));
            }
          });
        } catch {
          // 如果目录 watcher 短暂创建失败，重试计时器本身必须保活；否则两个目录都失败时
          // wait-control 会在没有任何活动句柄的情况下提前退出，留下“用户无法交还”的假等待。
          if (!done) setTimeout(() => armWatcher(directory), 250);
        }
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          process.stderr.write(`${JSON.stringify({
            source: "ProfilePilot",
            error_code: "PROFILEPILOT_CONTROL_WAIT_TIMEOUT",
            hard_stop: false,
            session,
            message: "等待用户交还浏览器控制权超时；控制状态未被改变"
          }, null, 2)}\n`);
          finish(124);
        }, timeoutMs);
        timer.unref?.();
      }
      directories.forEach(armWatcher);
      // Close the initial-read → waiter-state → watch-registration race.
      check();
    });
  } finally {
    clearAgentBrowserControlWaitStateSync(session, process.pid, homeDir);
  }
}

function consumeWaitableControlState(session: string, homeDir: string): number | null {
  const current = readAnyProfilePilotControlNotice(session, homeDir);
  if (!current) {
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      event_code: "AGENT_CONTROL_ALREADY_AVAILABLE",
      hard_stop: false,
      ownership: "agent",
      session,
      message: "Agent 已持有浏览器控制权"
    }, null, 2)}\n`);
    return 0;
  }
  if (current.reason === "user_return" && current.ownership === "agent" && current.hardStop === false) {
    // The Gateway now parks the live agent-browser transport during takeover,
    // so the returned event can wake the waiting caller without replacing the
    // daemon or its browser connection.
    clearProfilePilotNoticesForSession(session, homeDir);
    process.stdout.write(formatControlReturnedNotice({
      path: profilePilotNoticePaths(homeDir, session)[0],
      notice: current
    }));
    return 0;
  }
  if (current.reason === "driver_reconnected" && current.ownership === "agent" && current.hardStop === false) {
    clearProfilePilotNoticesForSession(session, homeDir);
    process.stdout.write(`${JSON.stringify({
      source: "ProfilePilot",
      event_code: "AGENT_DRIVER_RECONNECTED",
      hard_stop: false,
      ownership: "agent",
      session,
      message: current.message,
      action: current.action
    }, null, 2)}\n`);
    return 0;
  }
  if (
    current.reason === "user_stop" ||
    current.reason === "user_disconnect" ||
    current.reason === "driver_reconnect_exhausted"
  ) {
    process.stderr.write(formatHardStopNotice({
      path: profilePilotNoticePaths(homeDir, session)[0],
      notice: current
    }));
    return PROFILEPILOT_AGENT_BROWSER_HARD_STOP_EXIT_CODE;
  }
  return null;
}

function waitTimeoutFromArgs(args: string[]): number | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = arg === "--timeout" ? args[index + 1] : arg.startsWith("--timeout=") ? arg.slice(10) : undefined;
    if (value === undefined) continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(24 * 60 * 60_000, Math.max(1_000, Math.round(seconds * 1_000)));
    }
  }
  // No business timeout: a user may keep control for hours. An explicit --timeout remains
  // available only for diagnostics and embedding environments that impose their own deadline.
  return undefined;
}

function writeSessionActivityIfBrowserOperation(args: string[], env: NodeJS.ProcessEnv, resolvedCdpPort?: number): void {
  if (!shouldCheckProfilePilotNotice(args)) {
    return;
  }
  const session = sessionFromAgentBrowserArgs(args, env);
  const cdpPort = resolvedCdpPort || cdpPortFromAgentBrowserArgs(args);
  const command = agentBrowserCommandName(args);
  if (!session || !cdpPort || !command) {
    return;
  }
  const homeDir = gatewayHome(env);
  try {
    writeAgentBrowserSessionActivitySync({
      session,
      command,
      cdpPort,
      pid: process.pid,
      daemonPid: readAgentBrowserDaemonPidSync(homeDir, session),
      cwd: env.PWD || process.cwd()
    }, homeDir);
  } catch {
    // 租约只服务 ProfilePilot 的可见化；失败时不能影响 agent-browser 本身。
  }
}

function inferAgentFromSession(session: string): string | undefined {
  if (session.startsWith("cc-")) {
    return "Claude Code";
  }
  if (session.startsWith("cx-")) {
    return "Codex";
  }
  return undefined;
}

function projectFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const cwd = typeof env.PWD === "string" && env.PWD.trim() ? env.PWD : "";
  return repositoryIdentityFromCwd(cwd).project;
}

function branchFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const cwd = typeof env.PWD === "string" && env.PWD.trim() ? env.PWD : "";
  return repositoryIdentityFromCwd(cwd).branch;
}

function readActiveNotice(filePath: string, now: number): AgentControlNotice | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AgentControlNotice>;
    if (!parsed || parsed.hardStop !== true || typeof parsed.code !== "string" || !HARD_STOP_CODES.has(parsed.code)) {
      return null;
    }
    // agent_complete 只在正在收敛/释放的短窗口内阻止并发命令；旧版本遗留的
    // quiesced 完成 notice 不能继续把已经释放的 Session 永久锁住。
    if (parsed.reason === "agent_complete" && parsed.handoffState !== "requested") {
      return null;
    }
    const expiresAt = typeof parsed.expiresAt === "string" ? Date.parse(parsed.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      return null;
    }
    return parsed as AgentControlNotice;
  } catch {
    return null;
  }
}

function readActiveReturnNotice(filePath: string, now: number): AgentControlNotice | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<AgentControlNotice>;
    if (
      !parsed ||
      parsed.code !== "AGENT_CONTROL_RETURNED" ||
      parsed.reason !== "user_return" ||
      parsed.ownership !== "agent" ||
      parsed.hardStop !== false
    ) {
      return null;
    }
    const expiresAt = typeof parsed.expiresAt === "string" ? Date.parse(parsed.expiresAt) : Number.NaN;
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      return null;
    }
    return parsed as AgentControlNotice;
  } catch {
    return null;
  }
}

function safeSessionName(value: string | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return SAFE_SESSION_RE.test(trimmed) ? trimmed : undefined;
}

function normalizedHandoffReason(value: string | undefined): string | undefined {
  const normalized = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return normalized ? normalized.slice(0, 240) : undefined;
}

function positionalArgs(args: string[]): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }
    if (arg === "--") {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [option] = arg.split("=", 1);
      if (!arg.includes("=") && (OPTIONS_WITH_VALUES.has(option) || noAutoDialogConsumesValue(args, index))) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

function positionalArgIndices(args: string[]): number[] {
  const indices: number[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) {
      continue;
    }
    if (arg === "--") {
      for (let rest = index + 1; rest < args.length; rest += 1) {
        indices.push(rest);
      }
      break;
    }
    if (arg.startsWith("--")) {
      const [option] = arg.split("=", 1);
      if (!arg.includes("=") && (OPTIONS_WITH_VALUES.has(option) || noAutoDialogConsumesValue(args, index))) {
        index += 1;
      }
      continue;
    }
    if (!arg.startsWith("-")) {
      indices.push(index);
    }
  }
  return indices;
}

function parseCdpPortValue(value: string | undefined): number | undefined {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return undefined;
  }
  const numeric = Number(raw);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 65535) {
    return numeric;
  }
  try {
    const url = new URL(raw);
    const port = Number(url.port);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      return false;
    }
    accessSync(filePath, /\.[cm]?js$/i.test(filePath) ? fsConstants.R_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function realpathOrInput(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function errorExitCode(error: Error & { code?: string }): number {
  return error.code === "ENOENT" ? 127 : 1;
}

function isAgentBrowserWrapperEntrypoint(entryPath = process.argv[1] || ""): boolean {
  const name = path.basename(entryPath).toLowerCase();
  return name === "agent-browser-wrapper.js" ||
    name === "agent-browser-wrapper.cjs" ||
    name === "profilepilot-agent-browser-wrapper.js" ||
    name === "profilepilot-agent-browser-wrapper.cjs";
}

// Bundled CLI imports must not run this wrapper as a second entrypoint.
if (require.main === module && isAgentBrowserWrapperEntrypoint()) {
  void runAgentBrowserWrapper().then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[ProfilePilot] agent-browser wrapper 执行失败：${message}\n`);
      process.exitCode = 1;
    }
  );
}
