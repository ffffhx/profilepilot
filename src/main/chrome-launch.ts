import processOutput from "../shared/process-output.json";
import { execFileSync } from "node:child_process";
import { readProfileAvatar } from "./profile-avatar";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  BrowserKind,
  NativeChromeProfile,
  NativeProfileListRead,
  NativeProfileListReadStatus,
  PublicProfile
} from "../shared/types";
import { accountSyncDataScore } from "./account-sync";
import { CdpBrowserClient, requestCdpVersionInfo } from "./cdp-client";
import { openInspectablePageOverCdp } from "./cdp-page";
import { POSIX_LOCALE_ENV, execFileAsync, exists, getNestedValue, isRecord, isSafePathSegment, readJsonFile, sleep, stringValue, uniqueNumbers } from "./fs-util";
import { CdpRuntimeEvaluateResult, ChromeLocalState, ProfileRef, TemporaryChromeCdpLaunch } from "./internal-types";
import { ProfileManagerError } from "./profile-manager-error";
import {
  focusWindowsProcess,
  getWindowsSystemSnapshot,
  invalidateWindowsSystemSnapshot,
  windowsForegroundProcessId
} from "./windows-platform";
import { spawnPortableCommand } from "./portable-command";

const STALE_SINGLETON_LOCK_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

/**
 * Behaviorally detectable anti-feature switches that are never required for
 * ProfilePilot Gateway operation and unnecessarily trip anti-bot / risk checks.
 * Hygiene is strictly subtractive: never inject forged JS properties or attempt
 * to bypass Chrome ABE/DBSC or default user-data-dir protections.
 */
export const DETECTABLE_GATEWAY_CHROME_FLAGS = new Set([
  "--disable-popup-blocking",
  "--disable-ipc-flooding-protection",
  "--enable-automation"
]);

export const DETECTABLE_GATEWAY_DISABLED_FEATURES = new Set([
  "ThirdPartyStoragePartitioning"
]);

export interface SanitizeGatewayChromeArgsOptions {
  /**
   * Chromium maps `--remote-debugging-pipe` to `AutomationControlled` in
   * `content/child/runtime_features.cc`. Suppressing that blink feature by
   * default on Gateway launches avoids needlessly exposing `navigator.webdriver`
   * during normal browsing unless the caller explicitly disables it.
   */
  suppressAutomationControlled?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function sanitizeGatewayChromeLaunchArgs(
  rawArgs: readonly string[],
  options: SanitizeGatewayChromeArgsOptions = {}
): string[] {
  const sanitized: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === "--remote-debugging-port") {
      if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) i += 1;
      continue;
    }
    if (arg.startsWith("--remote-debugging-port=")) {
      continue;
    }
    if (DETECTABLE_GATEWAY_CHROME_FLAGS.has(arg)) {
      continue;
    }
    if (arg.startsWith("--disable-features=")) {
      const features = arg
        .slice("--disable-features=".length)
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && !DETECTABLE_GATEWAY_DISABLED_FEATURES.has(item));
      if (features.length > 0) {
        sanitized.push(`--disable-features=${features.join(",")}`);
      }
      continue;
    }
    sanitized.push(arg);
  }

  const env = options.env ?? process.env;
  const keepAutomationEnv = parseOptionalBooleanEnv(env.PROFILEPILOT_GATEWAY_KEEP_AUTOMATION_CONTROLLED) === true;
  const suppressAutomation = options.suppressAutomationControlled !== false && !keepAutomationEnv;
  if (suppressAutomation && !hasDisableBlinkFeature(sanitized, "AutomationControlled")) {
    sanitized.push("--disable-blink-features=AutomationControlled");
  }
  return sanitized;
}

function hasDisableBlinkFeature(args: readonly string[], feature: string): boolean {
  return args.some((arg) => {
    if (!arg.startsWith("--disable-blink-features=")) return false;
    return arg
      .slice("--disable-blink-features=".length)
      .split(",")
      .map((item) => item.trim())
      .includes(feature);
  });
}

export function normalizeBrowserKind(value: unknown): BrowserKind {
  return value === "edge" || value === "brave" || value === "chromium" || value === "chrome" ? value : "chrome";
}

export function browserKindDisplayName(kind: BrowserKind = "chrome"): string {
  switch (kind) {
    case "edge":
      return "Microsoft Edge";
    case "brave":
      return "Brave Browser";
    case "chromium":
      return "Chromium";
    case "chrome":
    default:
      return "Google Chrome";
  }
}

export function browserMacAppName(kind: BrowserKind = "chrome", env: NodeJS.ProcessEnv = process.env): string {
  switch (kind) {
    case "edge":
      return env.EDGE_APP_NAME?.trim() || "Microsoft Edge";
    case "brave":
      return env.BRAVE_APP_NAME?.trim() || "Brave Browser";
    case "chromium":
      return env.CHROMIUM_APP_NAME?.trim() || "Chromium";
    case "chrome":
    default:
      return env.CHROME_APP_NAME?.trim() || "Google Chrome";
  }
}

function browserBinaryEnvOverride(kind: BrowserKind, env: NodeJS.ProcessEnv): string | null {
  const raw =
    kind === "edge"
      ? env.EDGE_BINARY
      : kind === "brave"
        ? env.BRAVE_BINARY
        : kind === "chromium"
          ? env.CHROMIUM_BINARY
          : env.CHROME_BINARY;
  return raw?.trim() || null;
}

export async function cleanStaleSingletonLocks(profileDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of STALE_SINGLETON_LOCK_FILES) {
    const candidate = path.join(profileDir, name);
    try {
      // SingletonLock on macOS/Linux is a dangling symlink (e.g. hostname-pid).
      // fs.lstat detects dangling symlinks whereas fs.stat / fs.access returns ENOENT.
      await fs.lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
    }
    try {
      await fs.rm(candidate, { force: true });
      removed.push(name);
    } catch {
      // Ignore transient removal error if already gone.
    }
  }
  return removed;
}

export interface LaunchBrowserOptions {
  /** Launch in the background without stealing foreground focus (macOS `open -gna`). */
  background?: boolean;
  /** Environment variables used for browser resolution and background launch detection. */
  env?: NodeJS.ProcessEnv;
}

function parseOptionalBooleanEnv(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return undefined;
}

function isAutomationLaunchArgs(args: readonly string[]): boolean {
  return args.some((arg) =>
    arg === "--remote-debugging-pipe" ||
    arg === "--remote-debugging-port" ||
    arg.startsWith("--remote-debugging-port=") ||
    arg === "--headless" ||
    arg.startsWith("--headless=") ||
    arg === "--enable-unsafe-extension-debugging" ||
    arg === "--no-startup-window" ||
    arg === "--disable-blink-features=AutomationControlled"
  );
}

function isAutomationLaunchEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    parseOptionalBooleanEnv(env.PROFILEPILOT_AUTOMATION) === true ||
    parseOptionalBooleanEnv(env.CI) === true ||
    env.CODEX_THREAD_ID?.trim() ||
    env.CLAUDE_CODE_SESSION_ID?.trim()
  );
}

export function shouldLaunchBrowserInBackground(
  args: readonly string[],
  options?: { background?: boolean },
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (typeof options?.background === "boolean") {
    return options.background;
  }
  const envPreference = parseOptionalBooleanEnv(env.PROFILEPILOT_LAUNCH_BACKGROUND);
  if (envPreference !== undefined) {
    return envPreference;
  }
  return isAutomationLaunchArgs(args) || isAutomationLaunchEnv(env);
}

export function buildMacOpenArgs(
  appName: string,
  args: readonly string[],
  options?: { background?: boolean },
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const flags = shouldLaunchBrowserInBackground(args, options, env) ? "-gna" : "-na";
  return [flags, appName, "--args", ...args];
}

function isLaunchBrowserOptions(value: unknown): value is LaunchBrowserOptions {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.background === "boolean" || (candidate.env !== undefined && typeof candidate.env === "object" && candidate.env !== null);
}

export async function launchBrowser(
  args: string[],
  kind: BrowserKind = "chrome",
  envOrOptions: NodeJS.ProcessEnv | LaunchBrowserOptions = process.env,
  extraOptions: LaunchBrowserOptions = {}
): Promise<void> {
  const resolvedOptions: LaunchBrowserOptions = isLaunchBrowserOptions(envOrOptions) ? envOrOptions : extraOptions;
  const env: NodeJS.ProcessEnv = isLaunchBrowserOptions(envOrOptions)
    ? (envOrOptions.env ?? process.env)
    : envOrOptions;
  const normalizedKind = normalizeBrowserKind(kind);
  if (normalizedKind === "chrome" && env === process.env) {
    await launchChrome(args, resolvedOptions);
    return;
  }

  const envBinary = browserBinaryEnvOverride(normalizedKind, env);
  if (envBinary) {
    launchDetached(envBinary, args);
    return;
  }

  if (process.platform === "darwin") {
    const executable = resolveBrowserExecutable(normalizedKind, env, "darwin");
    if (!executable) {
      const displayName = browserKindDisplayName(normalizedKind);
      throw new ProfileManagerError(
        `找不到 ${displayName}。请先安装 ${displayName}，或改用其他浏览器内核。`,
        normalizedKind === "chrome" ? "CHROME_NOT_FOUND" : "BROWSER_NOT_FOUND"
      );
    }
    await execFileAsync(
      "open",
      buildMacOpenArgs(browserMacAppName(normalizedKind, env), args, resolvedOptions, env)
    );
    return;
  }

  const executable = resolveBrowserExecutable(normalizedKind, env, process.platform);
  if (!executable) {
    const displayName = browserKindDisplayName(normalizedKind);
    throw new ProfileManagerError(
      normalizedKind === "chrome"
        ? process.platform === "win32"
          ? "找不到 Google Chrome。请安装 Chrome，或通过 CHROME_BINARY 指定 chrome.exe。"
          : "找不到 Google Chrome / Chromium。请安装 Chrome 或 Chromium，或通过 CHROME_BINARY 指定可执行文件路径。"
        : `找不到 ${displayName}。请先安装 ${displayName}，或改用其他浏览器内核。`,
      normalizedKind === "chrome" ? "CHROME_NOT_FOUND" : "BROWSER_NOT_FOUND"
    );
  }
  launchDetached(executable, args);
}

export async function launchChrome(
  args: string[],
  options: LaunchBrowserOptions = {}
): Promise<void> {
  const env = options.env ?? process.env;
  if (env.CHROME_BINARY) {
    launchDetached(env.CHROME_BINARY, args);
  } else if (process.platform === "darwin") {
    await execFileAsync(
      "open",
      buildMacOpenArgs(env.CHROME_APP_NAME || "Google Chrome", args, options, env)
    );
  } else if (process.platform === "win32") {
    const executable = getDirectChromeCommand(env);
    if (!executable) {
      throw new ProfileManagerError(
        "找不到 Google Chrome。请安装 Chrome，或通过 CHROME_BINARY 指定 chrome.exe。",
        "CHROME_NOT_FOUND"
      );
    }
    launchDetached(executable, args);
  } else {
    const executable = resolveBrowserExecutable("chrome", env, process.platform);
    if (!executable) {
      throw new ProfileManagerError(
        "找不到 Google Chrome / Chromium。请安装 Chrome 或 Chromium，或通过 CHROME_BINARY 指定可执行文件路径。",
        "CHROME_NOT_FOUND"
      );
    }
    launchDetached(executable, args);
  }
}

export async function openChromeUrl(url: string): Promise<void> {
  if (process.env.CHROME_BINARY) {
    launchDetached(process.env.CHROME_BINARY, [url]);
  } else if (process.platform === "darwin") {
    await setFrontMacChromeTabUrl(url);
  } else if (process.platform === "win32") {
    const executable = getDirectChromeCommand();
    if (!executable) {
      throw new ProfileManagerError(
        "找不到 Google Chrome。请安装 Chrome，或通过 CHROME_BINARY 指定 chrome.exe。",
        "CHROME_NOT_FOUND"
      );
    }
    launchDetached(executable, [url]);
  } else {
    const executable = resolveBrowserExecutable("chrome", process.env, process.platform);
    if (!executable) {
      throw new ProfileManagerError(
        "找不到 Google Chrome / Chromium。请安装 Chrome 或 Chromium，或通过 CHROME_BINARY 指定可执行文件路径。",
        "CHROME_NOT_FOUND"
      );
    }
    launchDetached(executable, [url]);
  }
}

export async function setFrontMacChromeTabUrl(url: string): Promise<void> {
  const appName = process.env.CHROME_APP_NAME || "Google Chrome";
  const script = `
tell application ${toAppleScriptString(appName)}
  if (count of windows) is 0 then make new window
  set URL of active tab of front window to ${toAppleScriptString(url)}
  activate
end tell
`;
  await execFileAsync("osascript", ["-e", script]);
}

export function toAppleScriptString(value: string): string {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")}"`;
}

export function launchDetached(command: string, args: string[]): void {
  if (process.platform === "win32") invalidateWindowsSystemSnapshot();
  const child = spawnPortableCommand(command, args, {
    detached: true,
    stdio: "ignore"
  });
  // spawn 失败（如可执行文件不存在）会异步触发 error；监听以免未处理错误并留下线索，
  // 同时让 CDP 等待超时时能区分“没起来”而不是被静默吞掉。
  child.once("error", (error) => {
    console.error(`[profilepilot] 启动 ${command} 失败：`, error);
  });
  child.unref();
}

export function isWindowFocusSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export async function focusProfileWindow(
  pids: number[],
  signal?: AbortSignal,
  options: { platform?: NodeJS.Platform } = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    signal?.throwIfAborted();
    return focusWindowsProcess(pids);
  }
  if (platform !== "darwin") {
    // Headless Linux and non-macOS/Windows POSIX hosts do not support native OS
    // window activation; degrade cleanly to a no-op instead of throwing.
    signal?.throwIfAborted();
    return false;
  }

  signal?.throwIfAborted();
  let lastError: unknown = null;
  let activatedAnyProcess = false;
  for (const pid of pids) {
    try {
      const raisedWindow = await focusMacProcess(pid, signal);
      activatedAnyProcess = true;
      if (raisedWindow) {
        return true;
      }
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason || error;
      }
      lastError = error;
    }
  }

  if (activatedAnyProcess) {
    return false;
  }

  const detail = lastError instanceof Error && lastError.message ? ` ${lastError.message}` : "";
  throw new ProfileManagerError(
    `无法把这个 Chrome Profile 窗口显示到最前面。${detail}`,
    "FOCUS_PROFILE_FAILED"
  );
}

export async function focusMacProcess(pid: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  await activateMacProcess(pid, signal);
  if (await isFrontmostMacProcess(pid, signal)) {
    return true;
  }

  const script = `
tell application "System Events"
  set targetProcesses to every process whose unix id is ${pid}
  if (count of targetProcesses) is 0 then error "Process not found"
  set targetProcess to item 1 of targetProcesses
	  tell targetProcess
	    set visible to true
	    set raisedWindow to false
	    try
	      repeat with targetWindow in windows
	        try
	          set value of attribute "AXMinimized" of targetWindow to false
	        end try
      end repeat
	    end try
	    if (count of windows) is greater than 0 then
	      perform action "AXRaise" of window 1
	      set raisedWindow to true
	    end if
	    return raisedWindow
	  end tell
	end tell
`;

  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], { maxBuffer: processOutput.maxBuffer, signal });
    const raisedWindow = stdout.trim().toLowerCase() === "true";
    return raisedWindow || (await isFrontmostMacProcess(pid, signal));
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason || error;
    }
    // 窗口级 AXRaise 可能因多 profile 实例或缺少辅助功能权限失败。
    // 只有能确认目标 PID 已成为前台进程时才算成功，避免把其它 Profile 当成已显示。
    return isFrontmostMacProcess(pid, signal);
  }
}

export async function isFrontmostMacProcess(pid: number, signal?: AbortSignal): Promise<boolean> {
  return isAnyMacProcessFrontmost([pid], signal);
}

export async function isAnyMacProcessFrontmost(pids: number[], signal?: AbortSignal): Promise<boolean> {
  if (process.platform === "win32") {
    signal?.throwIfAborted();
    const frontmostPid = await windowsForegroundProcessId();
    return frontmostPid !== null && pids.includes(frontmostPid);
  }
  if (process.platform !== "darwin") {
    return false;
  }
  signal?.throwIfAborted();
  const normalizedPids = uniqueNumbers(pids.filter((pid) => Number.isInteger(pid) && pid > 0));
  if (!normalizedPids.length) {
    return false;
  }

  const script = `
ObjC.import("AppKit");
const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
if (!front) {
  false;
} else {
  [${normalizedPids.join(",")}].includes(front.processIdentifier);
}
`;

  try {
    const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], { maxBuffer: processOutput.maxBuffer, signal });
    return stdout.trim().toLowerCase() === "true";
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason || error;
    }
    return false;
  }
}

// 一次读取当前前台进程 PID，供 getState 给所有 Profile 派生 windowActivation。
// 与逐 Profile 调 isAnyMacProcessFrontmost 相比只启动一次 osascript，也不会激活任何窗口。
export async function frontmostMacProcessId(signal?: AbortSignal): Promise<number | null> {
  if (process.platform === "win32") {
    signal?.throwIfAborted();
    return windowsForegroundProcessId();
  }
  if (process.platform !== "darwin") {
    return null;
  }
  signal?.throwIfAborted();
  const script = `
ObjC.import("AppKit");
const front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
front ? Number(front.processIdentifier) : 0;
`;
  try {
    const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], {
      maxBuffer: processOutput.maxBuffer,
      signal,
      timeout: 2_000,
      killSignal: "SIGKILL"
    });
    const pid = Number(stdout.trim());
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason || error;
    }
    return null;
  }
}

export async function hasRendererProcessForProfile(profilePath: string): Promise<boolean> {
  if (process.platform === "win32") {
    try {
      const normalized = normalizeWindowsPath(profilePath);
      const snapshot = await getWindowsSystemSnapshot();
      return snapshot.processes.some((processInfo) => {
        const command = processInfo.commandLine;
        return /--type=renderer(?:\s|$)/i.test(command) && normalizeWindowsPath(command).includes(normalized);
      });
    } catch {
      return true;
    }
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "command="], {
      maxBuffer: processOutput.maxBuffer,
      env: POSIX_LOCALE_ENV
    });

    return stdout.split("\n").some((command) => {
      if (!command.includes("--type=renderer") || !command.includes(`--user-data-dir=${profilePath}`)) {
        return false;
      }
      if (process.platform === "darwin") {
        return /(?:Google Chrome|Chromium|Microsoft Edge|Brave Browser|Arc|Vivaldi).*Helper \(Renderer\)/.test(command);
      }
      return /(?:google-chrome|chrome|chromium|msedge|microsoft-edge|brave)/i.test(command);
    });
  } catch {
    return true;
  }
}

export async function requestIsolatedProfileWindow(profile: PublicProfile): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    return;
  }

  const kind = normalizeBrowserKind(profile.browserKind);
  const command = resolveBrowserExecutable(kind);
  if (!command) {
    throw new ProfileManagerError(
      `找不到可直接唤起窗口的 ${browserKindDisplayName(kind)} 二进制。`,
      "FOCUS_PROFILE_FAILED"
    );
  }

  launchDetached(command, [`--user-data-dir=${profile.path}`, "--no-first-run"]);
}

export function getDirectChromeCommand(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveBrowserExecutable("chrome", env);
}

export function resolveBrowserExecutable(
  kind: BrowserKind = "chrome",
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
  fileExists: (candidate: string) => boolean = existsSync
): string | null {
  const normalizedKind = normalizeBrowserKind(kind);
  const override = browserBinaryEnvOverride(normalizedKind, env);
  if (override) {
    return override;
  }

  if (platform === "win32") {
    return resolveWindowsBrowserExecutable(normalizedKind, env, fileExists);
  }

  if (platform === "darwin") {
    const appName = browserMacAppName(normalizedKind, env);
    const macCandidates = [
      path.posix.join("/Applications", `${appName}.app`, "Contents", "MacOS", appName),
      path.posix.join(homeDir.replace(/\\/g, "/"), "Applications", `${appName}.app`, "Contents", "MacOS", appName)
    ];
    return macCandidates.find((candidate) => fileExists(candidate)) || null;
  }

  const linuxExecutables: Record<BrowserKind, string[]> = {
    chrome: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "google-chrome-beta", "google-chrome-unstable"],
    edge: ["microsoft-edge", "microsoft-edge-stable", "microsoft-edge-beta"],
    brave: ["brave-browser", "brave-browser-stable", "brave"],
    chromium: ["chromium", "chromium-browser"]
  };
  for (const name of linuxExecutables[normalizedKind]) {
    const found = executableFromPath(name, env, platform, fileExists);
    if (found) return found;
  }
  const linuxFallbackPaths: Record<BrowserKind, string[]> = {
    chrome: [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/google-chrome",
      "/opt/google/chrome/chrome",
      "/usr/local/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium"
    ],
    edge: [
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/opt/microsoft/msedge/microsoft-edge"
    ],
    brave: [
      "/usr/bin/brave-browser",
      "/opt/brave.com/brave/brave-browser",
      "/snap/bin/brave"
    ],
    chromium: [
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/local/bin/chromium"
    ]
  };
  for (const candidate of linuxFallbackPaths[normalizedKind]) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

export interface LinuxDisplayResolution {
  mode: "headless" | "headed";
  display: string | null;
  waylandDisplay: string | null;
  needsXvfb: boolean;
  headlessFlag: "--headless=new" | null;
  reason:
    | "non-linux"
    | "explicit-headless"
    | "explicit-headed"
    | "explicit-xvfb"
    | "env-headless"
    | "env-headed"
    | "linux-default-headless";
}

export interface LinuxChromeLaunchOptions {
  headless?: boolean;
  headed?: boolean;
  xvfb?: boolean;
  noSandbox?: boolean;
  windowSize?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  uid?: number | null;
}

export function resolveXvfbExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fileExists: (candidate: string) => boolean = existsSync
): string | null {
  if (platform === "win32") return null;
  const override = env.XVFB_BINARY?.trim();
  if (override) return override;
  const fromPath = executableFromPath("Xvfb", env, platform, fileExists);
  if (fromPath) return fromPath;
  for (const candidate of ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb", "/opt/X11/bin/Xvfb"]) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

export function resolveLinuxDisplayMode(options: LinuxChromeLaunchOptions = {}): LinuxDisplayResolution {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      mode: "headed",
      display: null,
      waylandDisplay: null,
      needsXvfb: false,
      headlessFlag: null,
      reason: "non-linux"
    };
  }
  const env = options.env ?? process.env;
  const display = env.DISPLAY?.trim() || null;
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim() || null;
  const hasDisplay = Boolean(display || waylandDisplay);

  if (options.headless === true && (options.headed === true || options.xvfb === true)) {
    throw new ProfileManagerError("--headless 不能与 --headed 或 --xvfb 同时指定。", "INVALID_DISPLAY_MODE");
  }
  if (options.xvfb === true) {
    return {
      mode: "headed",
      display,
      waylandDisplay,
      needsXvfb: true,
      headlessFlag: null,
      reason: "explicit-xvfb"
    };
  }
  if (options.headed === true || options.headless === false) {
    return {
      mode: "headed",
      display,
      waylandDisplay,
      needsXvfb: !hasDisplay,
      headlessFlag: null,
      reason: "explicit-headed"
    };
  }
  if (options.headless === true) {
    return {
      mode: "headless",
      display,
      waylandDisplay,
      needsXvfb: false,
      headlessFlag: "--headless=new",
      reason: "explicit-headless"
    };
  }
  const envHeaded = parseOptionalBooleanEnv(env.PROFILEPILOT_HEADED);
  const envHeadless = parseOptionalBooleanEnv(env.PROFILEPILOT_HEADLESS);
  if (envHeaded === true || envHeadless === false) {
    return {
      mode: "headed",
      display,
      waylandDisplay,
      needsXvfb: !hasDisplay,
      headlessFlag: null,
      reason: "env-headed"
    };
  }
  if (envHeadless === true) {
    return {
      mode: "headless",
      display,
      waylandDisplay,
      needsXvfb: false,
      headlessFlag: "--headless=new",
      reason: "env-headless"
    };
  }
  return {
    mode: "headless",
    display,
    waylandDisplay,
    needsXvfb: false,
    headlessFlag: "--headless=new",
    reason: "linux-default-headless"
  };
}

export function buildLinuxChromeLaunchArgs(
  baseArgs: readonly string[],
  options: LinuxChromeLaunchOptions = {}
): { args: string[]; display: LinuxDisplayResolution } {
  const platform = options.platform ?? process.platform;
  const display = resolveLinuxDisplayMode(options);
  if (platform !== "linux") {
    return { args: [...baseArgs], display };
  }
  const env = options.env ?? process.env;
  const args = display.mode === "headed"
    ? baseArgs.filter((arg) => arg !== "--headless" && !arg.startsWith("--headless="))
    : [...baseArgs];

  const hasFlag = (prefix: string): boolean => args.some((arg) => arg === prefix || arg.startsWith(`${prefix}=`));

  if (display.mode === "headless") {
    if (!hasFlag("--headless")) args.push("--headless=new");
    if (!hasFlag("--disable-gpu")) args.push("--disable-gpu");
    if (!hasFlag("--window-size")) args.push(`--window-size=${options.windowSize?.trim() || "1280,800"}`);
  }

  if (!hasFlag("--disable-dev-shm-usage")) args.push("--disable-dev-shm-usage");
  if (!hasFlag("--no-default-browser-check")) args.push("--no-default-browser-check");

  const uid = options.uid !== undefined
    ? options.uid
    : (typeof process.getuid === "function" ? process.getuid() : null);
  const wantNoSandbox =
    options.noSandbox === true ||
    parseOptionalBooleanEnv(env.PROFILEPILOT_CHROME_NO_SANDBOX) === true ||
    uid === 0;
  if (wantNoSandbox && !hasFlag("--no-sandbox")) {
    args.push("--no-sandbox");
  }

  return { args, display };
}

export function resolveWindowsBrowserExecutable(
  kind: BrowserKind = "chrome",
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (candidate: string) => boolean = existsSync
): string | null {
  const override = browserBinaryEnvOverride(kind, env);
  if (override) return override;

  const winPath = path.win32;
  const localAppData = env.LOCALAPPDATA?.trim();
  const programFiles = env.ProgramFiles?.trim();
  const programFilesX86 = (env["ProgramFiles(x86)"] as string | undefined)?.trim();
  const userProfile = env.USERPROFILE?.trim();

  let candidates: Array<string | undefined | ""> = [];
  let appPathExe = "";
  let pathExecutables: string[] = [];

  switch (kind) {
    case "edge":
      candidates = [
        programFilesX86 && winPath.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
        programFiles && winPath.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
        localAppData && winPath.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe")
      ];
      appPathExe = "msedge.exe";
      pathExecutables = ["msedge.exe"];
      break;
    case "brave":
      candidates = [
        localAppData && winPath.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        programFiles && winPath.join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        programFilesX86 && winPath.join(programFilesX86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
      ];
      appPathExe = "brave.exe";
      pathExecutables = ["brave.exe"];
      break;
    case "chromium":
      candidates = [
        localAppData && winPath.join(localAppData, "Chromium", "Application", "chrome.exe"),
        programFiles && winPath.join(programFiles, "Chromium", "Application", "chrome.exe"),
        programFilesX86 && winPath.join(programFilesX86, "Chromium", "Application", "chrome.exe"),
        userProfile && winPath.join(userProfile, "scoop", "apps", "chromium", "current", "chrome.exe")
      ];
      appPathExe = "";
      pathExecutables = ["chromium.exe"];
      break;
    case "chrome":
    default:
      candidates = [
        localAppData && winPath.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
        programFiles && winPath.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
        programFilesX86 && winPath.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
        localAppData && winPath.join(localAppData, "Google", "Chrome Beta", "Application", "chrome.exe")
      ];
      appPathExe = "chrome.exe";
      pathExecutables = ["chrome.exe"];
      break;
  }

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) return candidate;
  }

  if (appPathExe && process.platform === "win32" && fileExists === existsSync) {
    for (const registryPath of [
      `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${appPathExe}`,
      `HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${appPathExe}`,
      `HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${appPathExe}`
    ]) {
      try {
        const output = execFileSync("reg.exe", ["query", registryPath, "/ve"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
          timeout: 1_500
        });
        const match = output.match(/REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im);
        const value = match?.[1]?.trim().replace(/^"|"$/g, "");
        if (value && fileExists(value)) return value;
      } catch {
        // Try the next registry hive or PATH.
      }
    }
  }

  for (const exe of pathExecutables) {
    const found = executableFromPath(exe, env, "win32", fileExists);
    if (found) return found;
  }
  return null;
}

export function resolveWindowsChromeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveWindowsBrowserExecutable("chrome", env);
}

function executableFromPath(
  executable: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  fileExists: (candidate: string) => boolean = existsSync
): string | null {
  const value = env.PATH || env.Path || env.path || "";
  const delimiter = platform === "win32" ? ";" : ":";
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  for (const entry of value.split(delimiter)) {
    const directory = entry.trim().replace(/^"|"$/g, "");
    if (!directory) continue;
    const candidate = pathImpl.join(directory, executable);
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

function normalizeWindowsPath(value: string): string {
  return value.replace(/\//g, "\\").toLowerCase();
}

export async function activateMacProcess(pid: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const script = `
ObjC.import("AppKit");
const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
if (!app) {
  throw new Error("Process not found");
}
const activated = app.activateWithOptions(
  $.NSApplicationActivateIgnoringOtherApps | $.NSApplicationActivateAllWindows
);
if (!activated) {
  throw new Error("Activate failed");
}
`;

  await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], { maxBuffer: processOutput.maxBuffer, signal });
}

export async function readIsolatedProfileUserName(profileRootPath: string): Promise<string | null> {
  const profileDataPath = await resolveIsolatedProfileDataPath(profileRootPath);
  const preferences = await readJsonFile<Record<string, unknown>>(path.join(profileDataPath, "Preferences"));
  if (!preferences) {
    return null;
  }

  return accountDisplayNameFromPreferences(preferences);
}

export async function resolveIsolatedProfileDataPath(profileRootPath: string): Promise<string> {
  const defaultProfilePath = path.join(profileRootPath, "Default");
  const [rootScore, defaultScore] = await Promise.all([
    accountSyncDataScore(profileRootPath),
    accountSyncDataScore(defaultProfilePath)
  ]);

  if (defaultScore > 0 || (await exists(defaultProfilePath)) || rootScore === 0) {
    return defaultProfilePath;
  }

  return profileRootPath;
}

export function accountDisplayNameFromPreferences(preferences: Record<string, unknown>): string | null {
  const accountInfoValue = preferences.account_info;
  if (Array.isArray(accountInfoValue)) {
    for (const accountInfo of accountInfoValue) {
      const label = accountDisplayNameFromRecord(accountInfo);
      if (label) {
        return label;
      }
    }
  } else {
    const label = accountDisplayNameFromRecord(accountInfoValue);
    if (label) {
      return label;
    }
  }

  return (
    stringValue(getNestedValue(preferences, ["profile", "user_name"])) ||
    stringValue(getNestedValue(preferences, ["profile", "gaia_name"])) ||
    stringValue(getNestedValue(preferences, ["google", "services", "username"])) ||
    stringValue(getNestedValue(preferences, ["google", "services", "last_username"])) ||
    null
  );
}

export function accountDisplayNameFromRecord(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }

  return (
    stringValue(value.email) ||
    stringValue(value.account_email) ||
    stringValue(value.full_name) ||
    stringValue(value.gaia_name) ||
    stringValue(value.name) ||
    null
  );
}

export async function launchTemporaryChromeWithCdp(userDataDir: string): Promise<TemporaryChromeCdpLaunch> {
  const command = directChromeCommandForMaintenance();
  await fs.mkdir(userDataDir, { recursive: true });
  const activePortPath = path.join(userDataDir, "DevToolsActivePort");
  await fs.rm(activePortPath, { force: true }).catch(() => undefined);

  const args = [
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    "--disable-component-update",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0"
  ];
  const child = spawnPortableCommand(command, args, { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  let spawnError: Error | null = null;
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  child.once("error", (error) => {
    spawnError = error instanceof Error ? error : new Error(String(error));
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw spawnError;
    }
    if (child.exitCode !== null) {
      throw new ProfileManagerError(
        `临时 Chrome 启动失败，退出码 ${child.exitCode}。${stderr}`,
        "TEMP_CHROME_EXITED"
      );
    }
    if (await exists(activePortPath)) {
      const [portText] = (await fs.readFile(activePortPath, "utf8")).trim().split(/\n/);
      const port = Number(portText);
      if (Number.isInteger(port) && port > 0) {
        return { child, port, stderr: () => stderr };
      }
    }
    await sleep(100);
  }

  throw new ProfileManagerError(`临时 Chrome 没有返回 CDP 端口。${stderr}`, "TEMP_CHROME_CDP_NOT_READY");
}

export function directChromeCommandForMaintenance(): string {
  const direct = getDirectChromeCommand();
  if (direct) {
    return direct;
  }
  return "google-chrome";
}

export async function closeTemporaryChromeWithCdp(launch: TemporaryChromeCdpLaunch): Promise<void> {
  try {
    const version = await requestCdpVersionInfo(launch.port);
    if (version.webSocketDebuggerUrl) {
      const client = await CdpBrowserClient.connect(version.webSocketDebuggerUrl, 3000);
      try {
        await client.send("Browser.close", {}, 3000).catch(() => undefined);
      } finally {
        client.close();
      }
    } else {
      launch.child.kill("SIGTERM");
    }
  } catch {
    launch.child.kill("SIGTERM");
  }

  const exited = await waitForChildExit(launch.child, 5000);
  if (!exited) {
    launch.child.kill("SIGKILL");
    await waitForChildExit(launch.child, 3000);
  }
}

export function waitForChildExit(child: ReturnType<typeof spawnPortableCommand>, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", handleExit);
      resolve(false);
    }, timeoutMs);
    const handleExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", handleExit);
  });
}

export async function enableDeveloperModeOverCdp(port: number): Promise<void> {
  const pageClient = await openInspectablePageOverCdp(port, "chrome://extensions/");
  try {
    const expression = `
new Promise((resolve) => {
  chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => {
    resolve(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : { ok: true });
  });
})
`;
    const result = await pageClient.send<CdpRuntimeEvaluateResult>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      10000
    );
    if (result.exceptionDetails) {
      throw new ProfileManagerError("开启 Chrome 开发者模式时 WebUI 执行失败。", "DEVELOPER_MODE_UPDATE_FAILED");
    }
    const value = result.result?.value;
    if (!isRecord(value) || value.ok !== true) {
      const detail = isRecord(value) && typeof value.error === "string" ? value.error : "unknown error";
      throw new ProfileManagerError(`开启 Chrome 开发者模式失败：${detail}`, "DEVELOPER_MODE_UPDATE_FAILED");
    }
    await sleep(500);
  } finally {
    pageClient.close();
  }
}

export async function readChromeMajorVersion(): Promise<number | null> {
  return readBrowserMajorVersion("chrome");
}

export async function readBrowserMajorVersion(kind: BrowserKind = "chrome"): Promise<number | null> {
  const normalizedKind = normalizeBrowserKind(kind);
  const versionOutputs: string[] = [];

  const command = resolveBrowserExecutable(normalizedKind);
  if (command) {
    const output = await readCommandVersion(command, ["--version"]);
    if (output) {
      versionOutputs.push(output);
    }
  }

  if (!versionOutputs.length && process.platform === "darwin" && !browserBinaryEnvOverride(normalizedKind, process.env)) {
    const appName = browserMacAppName(normalizedKind, process.env);
    const plistPath = `/Applications/${appName}.app/Contents/Info.plist`;
    const output = await readCommandVersion("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :CFBundleShortVersionString",
      plistPath
    ]);
    if (output) {
      versionOutputs.push(output);
    }
  }

  for (const output of versionOutputs) {
    const match = output.match(/(?:Chrome|Chromium|Edge|Brave)?\s*(\d+)(?:\.|$)/i);
    const version = match ? Number.parseInt(match[1], 10) : Number.NaN;
    if (Number.isFinite(version)) {
      return version;
    }
  }

  return null;
}

export async function readCommandVersion(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: 2000 });
    return `${stdout || ""}${stderr || ""}`.trim() || null;
  } catch {
    return null;
  }
}

export async function scanNativeChromeProfiles(): Promise<NativeChromeProfile[]> {
  return scanChromeProfilesInDir(nativeChromeUserDataDir());
}

/** Same as scanNativeChromeProfiles, plus why the list may be incomplete. */
export async function scanNativeChromeProfilesWithStatus(
  userDataDir = nativeChromeUserDataDir()
): Promise<{ profiles: NativeChromeProfile[]; metadata: NativeProfileListRead }> {
  const result = await readChromeLocalStateDetailed(userDataDir);
  return {
    profiles: await profilesFromLocalState(userDataDir, result.localState),
    metadata: { status: result.status, errorCode: result.errorCode }
  };
}

// 枚举任意 user-data-dir 里的所有 profile 子目录（读它的 Local State → info_cache）。
// 原生系统目录和隔离目录复用同一套逻辑；隔离目录里的额外子 profile 由此发现。
export async function scanChromeProfilesInDir(userDataDir: string): Promise<NativeChromeProfile[]> {
  return profilesFromLocalState(userDataDir, await readChromeLocalStateFrom(userDataDir));
}

async function profilesFromLocalState(userDataDir: string, localState: ChromeLocalState): Promise<NativeChromeProfile[]> {
  const rawCache = localState.profile?.info_cache;
  const infoCache = rawCache && typeof rawCache === "object" && !Array.isArray(rawCache) ? rawCache : {};

  const profiles = await Promise.all(Object.entries(infoCache)
    // dirName 来自 Chrome 的 Local State，过滤掉含 ../ 或路径分隔符的恶意目录名。
    .filter(([dirName, profile]) => isSafePathSegment(dirName) && profile && typeof profile === "object")
    .map(async ([dirName, profile]) => ({
      avatarDataUrl: await readProfileAvatar(path.join(userDataDir, dirName), profile.gaia_picture_file_name || undefined),
      dirName,
      name: typeof profile.name === "string" && profile.name.trim() ? profile.name : dirName,
      userName: typeof profile.user_name === "string" && profile.user_name.trim() ? profile.user_name : null,
      path: path.join(userDataDir, dirName),
      userDataDir,
      isDefault: dirName === "Default"
    })));
  return profiles.sort((a, b) => {
      if (a.isDefault !== b.isDefault) {
        return a.isDefault ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
}

export async function readChromeLocalState(): Promise<ChromeLocalState> {
  return readChromeLocalStateFrom(nativeChromeUserDataDir());
}

async function readChromeLocalStateFrom(userDataDir: string): Promise<ChromeLocalState> {
  return (await readChromeLocalStateDetailed(userDataDir)).localState;
}

/**
 * Reads Local State and classifies failures instead of hiding them. macOS may
 * deny another app's data (EPERM/EACCES); that must not look like "no profiles".
 */
export async function readChromeLocalStateDetailed(userDataDir: string): Promise<{
  localState: ChromeLocalState;
  status: NativeProfileListReadStatus;
  errorCode: string | null;
}> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(userDataDir, "Local State"), "utf8");
  } catch (error) {
    const code = typeof (error as NodeJS.ErrnoException)?.code === "string" ? (error as NodeJS.ErrnoException).code! : "UNKNOWN";
    const status: NativeProfileListReadStatus = code === "ENOENT" || code === "ENOTDIR"
      ? "missing"
      : code === "EACCES" || code === "EPERM"
        ? "permission_denied"
        : "read_error";
    return { localState: {}, status, errorCode: status === "missing" ? null : code };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { localState: {}, status: "invalid", errorCode: null };
    }
    return { localState: parsed as ChromeLocalState, status: "ok", errorCode: null };
  } catch {
    return { localState: {}, status: "invalid", errorCode: null };
  }
}

export async function writeChromeLocalState(localState: ChromeLocalState): Promise<void> {
  await writeChromeLocalStateAt(nativeChromeUserDataDir(), localState);
}

// 把 Local State 写回指定 user-data-dir（原生或隔离目录都可）。原子替换 + 落一份备份。
async function writeChromeLocalStateAt(userDataDir: string, localState: ChromeLocalState): Promise<void> {
  const localStatePath = path.join(userDataDir, "Local State");
  const raw = await fs.readFile(localStatePath, "utf8");
  const tmpPath = `${localStatePath}.cpm-tmp-${process.pid}`;
  try {
    // 先把新内容写到临时文件——这步失败时原文件和备份都未改动，状态保持一致。
    await fs.writeFile(tmpPath, `${JSON.stringify(localState, null, 2)}\n`, "utf8");
    // 临时文件写成功后再落备份，避免出现“有备份但没写成功”的孤儿备份。
    const backupPath = `${localStatePath}.cpm-backup-${Date.now()}`;
    await fs.writeFile(backupPath, raw, "utf8");
    await fs.rename(tmpPath, localStatePath);
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

export async function removeNativeProfileFromLocalState(dirName: string): Promise<void> {
  await removeProfileFromLocalStateIn(nativeChromeUserDataDir(), dirName);
}

// 从指定 user-data-dir 的 Local State 里彻底摘掉某个 profile 子目录的记录：
// info_cache 主记录，外加 profiles_order / last_active_profiles 里的引用、last_used 兜底，
// 否则 Chrome 下次启动仍会“看见”这个已删目录、重新为它建空目录或报错。
export async function removeProfileFromLocalStateIn(userDataDir: string, dirName: string): Promise<void> {
  const localState = await readChromeLocalStateFrom(userDataDir);
  const profile = localState.profile;
  if (!profile) {
    return;
  }

  let changed = false;
  if (profile.info_cache && profile.info_cache[dirName]) {
    delete profile.info_cache[dirName];
    changed = true;
  }
  if (Array.isArray(profile.profiles_order)) {
    const next = profile.profiles_order.filter((item) => item !== dirName);
    if (next.length !== profile.profiles_order.length) {
      profile.profiles_order = next;
      changed = true;
    }
  }
  if (Array.isArray(profile.last_active_profiles)) {
    const next = profile.last_active_profiles.filter((item) => item !== dirName);
    if (next.length !== profile.last_active_profiles.length) {
      profile.last_active_profiles = next;
      changed = true;
    }
  }
  if (profile.last_used === dirName) {
    delete profile.last_used;
    changed = true;
  }

  if (!changed) {
    return;
  }
  await writeChromeLocalStateAt(userDataDir, localState);
}

export function nativeChromeLocalStatePath(): string {
  return path.join(nativeChromeUserDataDir(), "Local State");
}

export function nativeBrowserUserDataDir(
  kind: BrowserKind = "chrome",
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir()
): string {
  const normalizedKind = normalizeBrowserKind(kind);
  if (normalizedKind === "chrome") {
    const override = env.CPM_NATIVE_CHROME_USER_DATA_DIR?.trim();
    if (override) {
      return path.resolve(override);
    }
  }

  if (platform === "darwin") {
    const appSupport = path.posix.join(homeDir.replace(/\\/g, "/"), "Library", "Application Support");
    switch (normalizedKind) {
      case "edge":
        return path.posix.join(appSupport, "Microsoft Edge");
      case "brave":
        return path.posix.join(appSupport, "BraveSoftware", "Brave-Browser");
      case "chromium":
        return path.posix.join(appSupport, "Chromium");
      case "chrome":
      default:
        return path.posix.join(appSupport, "Google", "Chrome");
    }
  }

  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || path.win32.join(homeDir, "AppData", "Local");
    switch (normalizedKind) {
      case "edge":
        return path.win32.join(base, "Microsoft", "Edge", "User Data");
      case "brave":
        return path.win32.join(base, "BraveSoftware", "Brave-Browser", "User Data");
      case "chromium":
        return path.win32.join(base, "Chromium", "User Data");
      case "chrome":
      default:
        return path.win32.join(base, "Google", "Chrome", "User Data");
    }
  }

  const configRoot = env.XDG_CONFIG_HOME?.trim() || path.posix.join(homeDir.replace(/\\/g, "/"), ".config");
  switch (normalizedKind) {
    case "edge":
      return path.posix.join(configRoot, "microsoft-edge");
    case "brave":
      return path.posix.join(configRoot, "BraveSoftware", "Brave-Browser");
    case "chromium":
      return path.posix.join(configRoot, "chromium");
    case "chrome":
    default:
      return path.posix.join(configRoot, "google-chrome");
  }
}

export function nativeChromeUserDataDir(): string {
  return nativeBrowserUserDataDir("chrome");
}

export function parseProfileId(profileId: string): ProfileRef {
  if (profileId.startsWith("native:")) {
    return { source: "native", dirName: profileId.slice("native:".length) };
  }

  if (profileId.startsWith("isolated-sub:")) {
    const rest = profileId.slice("isolated-sub:".length);
    const sep = rest.indexOf(":");
    // parentId 是 registry uuid（无冒号），冒号后整段是子 profile 目录名（可含空格，如 "Profile 2"）。
    return { source: "isolated-sub", parentId: rest.slice(0, sep), dirName: rest.slice(sep + 1) };
  }

  if (profileId.startsWith("isolated:")) {
    return { source: "isolated", id: profileId.slice("isolated:".length) };
  }

  return { source: "isolated", id: profileId };
}

export function makeNativeProfileId(dirName: string): string {
  return `native:${dirName}`;
}

export function makeIsolatedProfileId(id: string): string {
  return `isolated:${id}`;
}

export function makeIsolatedSubProfileId(parentId: string, dirName: string): string {
  return `isolated-sub:${parentId}:${dirName}`;
}
