import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { controlRecovery } from "../shared/control-recovery";
import type { BrowserConnectionSnapshot } from "../shared/browser-connection";
import type { CdpLiveView } from "../shared/types";
import type { BrowserManagementRequester } from "./browser-extensions-cli";
import type { BrowserExtensionManagementCommand } from "./browser-extensions-management";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import {
  createSandboxSocketEpermError,
  isSandboxSocketPermissionError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE,
  SANDBOX_SOCKET_EPERM_NEXT_STEP
} from "./native-control/errors";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import type { ProfilePilotManagementResponse } from "./profilepilot-management-protocol";

export const browserNativeCliHelp = `ppilot browser native · 原生 Chrome 扩展桥接管理

用法：
  ppilot browser native status [--json]
  ppilot browser native snapshot [--json]
  ppilot browser native pair <ID> [--output <NEW_FILE>] [--json]
  ppilot browser native authorize <ID> [--no-launch] [--json]
  ppilot browser native disconnect <ID> (--yes | --dry-run) [--json]
  ppilot browser native live-view <ID> [--out <FILE>] [--json]

说明：
  - <ID> 为系统原生 Chrome Profile ID（如 native:Default）或对应名称。
  - pair 采用密钥安全模式：配对码绝不打印到标准输出或诊断日志，而是以 0600 权限写入 --output 指定的新文件（不可覆盖已有文件）；省略 --output 时自动保存到 ~/.profilepilot/native-pairing/。
  - authorize 生成一次性授权连接并默认在对应系统 Profile 中打开安装页（--no-launch 仅登记不自动拉起浏览器）。
  - disconnect 为破坏性操作，必须显式传入 --yes 执行，或传入 --dry-run 预览当前连接状态。
  - live-view 返回紧凑的标签页与画面元数据；传入 --out <FILE> 时将图像字节安全写入文件。
`;

export const browserLiveViewCliHelp = `ppilot browser live-view · CDP / 浏览器实时画面与标签页快照

用法：
  ppilot browser live-view <PROFILE|PORT> [--out <FILE>] [--target <TARGET_ID>] [--no-screenshot] [--json]

说明：
  - <PROFILE|PORT> 支持运行中的 CDP 端口（1024-65535）、独立 Profile 名称/ID，或已连接的系统 Profile。
  - 传入 --out <FILE> 时将抓到的 JPEG/PNG 画面写入文件，并返回紧凑元数据（不在标准输出打印 base64）。
  - 传入 --no-screenshot 时仅读取打开的标签页元数据，不抓取截图（不能与 --out 同时使用）。
`;

const USAGE_EXIT_CODE = 64;
const SERVER_UNAVAILABLE_EXIT_CODE = 69;
const COMMAND_FAILED_EXIT_CODE = 1;
const DATA_URL_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i;

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "BROWSER_CLI_INVALID_ARGUMENTS" });
}

export interface ParsedBrowserNativeCli {
  command: Extract<BrowserExtensionManagementCommand, { action: `browser.native.${string}` }>;
  json: boolean;
  outputPath?: string;
}

export interface ParsedBrowserLiveViewCli {
  command: Extract<BrowserExtensionManagementCommand, { action: "browser.live_view" }>;
  json: boolean;
  outPath?: string;
}

export function parseBrowserNativeCliArgs(args: string[]): ParsedBrowserNativeCli {
  let json = false;
  const cleaned: string[] = [];
  for (const token of args) {
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--json") {
      if (parsed.hasInlineValue) invalid("--json 是布尔开关，不接受值。");
      json = true;
      continue;
    }
    cleaned.push(token);
  }

  const verb = cleaned[0];
  const rest = cleaned.slice(1);
  if (!verb) {
    invalid("用法：ppilot browser native <status|snapshot|pair|authorize|disconnect|live-view> ...");
  }

  if (verb === "status" || verb === "snapshot") {
    if (rest.length) invalid(`用法：ppilot browser native ${verb} [--json]`);
    return { json, command: { action: "browser.native.snapshot" } };
  }

  if (verb === "pair") {
    const positionals: string[] = [];
    let outputPath: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`native pair 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--output" || parsed.flag === "--out") {
        if (outputPath !== undefined) invalid("不能重复指定 --output / --out。");
        const resolved = resolveLongFlagValue(rest, i, parsed, {
          onError: invalid,
          missingMessage: `${parsed.flag} 需要新的输出文件路径。`
        });
        outputPath = resolved.value;
        i = resolved.nextIndex;
        continue;
      }
      invalid(`native pair 不支持参数 ${token}。`);
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      invalid("用法：ppilot browser native pair <ID> [--output <NEW_FILE>] [--json]");
    }
    return {
      json,
      ...(outputPath ? { outputPath } : {}),
      command: { action: "browser.native.pair", selector: positionals[0].trim() }
    };
  }

  if (verb === "authorize") {
    const positionals: string[] = [];
    let launch = true;
    for (const token of rest) {
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`native authorize 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--no-launch") {
        if (parsed.hasInlineValue) invalid("--no-launch 是布尔开关，不接受值。");
        launch = false;
        continue;
      }
      invalid(`native authorize 不支持参数 ${token}。`);
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      invalid("用法：ppilot browser native authorize <ID> [--no-launch] [--json]");
    }
    return {
      json,
      command: {
        action: "browser.native.authorize",
        selector: positionals[0].trim(),
        ...(launch ? {} : { launch: false })
      }
    };
  }

  if (verb === "disconnect") {
    const positionals: string[] = [];
    let yes = false;
    let dryRun = false;
    for (const token of rest) {
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`native disconnect 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--yes") {
        if (parsed.hasInlineValue) invalid("--yes 是布尔开关，不接受值。");
        yes = true;
        continue;
      }
      if (parsed.flag === "--dry-run") {
        if (parsed.hasInlineValue) invalid("--dry-run 是布尔开关，不接受值。");
        dryRun = true;
        continue;
      }
      invalid(`native disconnect 不支持参数 ${token}。`);
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      invalid("用法：ppilot browser native disconnect <ID> (--yes | --dry-run) [--json]");
    }
    if (yes && dryRun) {
      invalid("disconnect 不能同时指定 --yes 和 --dry-run。");
    }
    if (!yes && !dryRun) {
      throw Object.assign(
        new Error("断开原生浏览器扩展连接属于破坏性操作，必须显式传入 --yes，或先传入 --dry-run 预览。"),
        { code: "NATIVE_DISCONNECT_CONFIRMATION_REQUIRED" }
      );
    }
    return {
      json,
      command: {
        action: "browser.native.disconnect",
        selector: positionals[0].trim(),
        ...(dryRun ? { dryRun: true } : { confirmed: true })
      }
    };
  }

  if (verb === "live-view") {
    const positionals: string[] = [];
    let outputPath: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`native live-view 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--out" || parsed.flag === "--output") {
        if (outputPath !== undefined) invalid("不能重复指定 --out / --output。");
        const resolved = resolveLongFlagValue(rest, i, parsed, {
          onError: invalid,
          missingMessage: `${parsed.flag} 需要输出文件路径。`
        });
        outputPath = resolved.value;
        i = resolved.nextIndex;
        continue;
      }
      invalid(`native live-view 不支持参数 ${token}。`);
    }
    if (positionals.length !== 1 || !positionals[0].trim()) {
      invalid("用法：ppilot browser native live-view <ID> [--out <FILE>] [--json]");
    }
    return {
      json,
      ...(outputPath ? { outputPath } : {}),
      command: { action: "browser.native.live_view", selector: positionals[0].trim() }
    };
  }

  invalid(`不支持的 browser native 子命令：${verb}。可用：status、snapshot、pair、authorize、disconnect、live-view。`);
}

export function parseBrowserLiveViewCliArgs(args: string[]): ParsedBrowserLiveViewCli {
  let json = false;
  let outPath: string | undefined;
  let targetId: string | undefined;
  let noScreenshot = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const parsed = splitLongFlag(token);
    if (!parsed) {
      if (token.startsWith("-")) invalid(`browser live-view 不支持参数 ${token}。`);
      positionals.push(token);
      continue;
    }
    if (parsed.flag === "--json") {
      if (parsed.hasInlineValue) invalid("--json 是布尔开关，不接受值。");
      json = true;
      continue;
    }
    if (parsed.flag === "--no-screenshot") {
      if (parsed.hasInlineValue) invalid("--no-screenshot 是布尔开关，不接受值。");
      noScreenshot = true;
      continue;
    }
    if (parsed.flag === "--out" || parsed.flag === "--output") {
      if (outPath !== undefined) invalid("不能重复指定 --out / --output。");
      const resolved = resolveLongFlagValue(args, i, parsed, {
        onError: invalid,
        missingMessage: `${parsed.flag} 需要输出文件路径。`
      });
      outPath = resolved.value;
      i = resolved.nextIndex;
      continue;
    }
    if (parsed.flag === "--target") {
      if (targetId !== undefined) invalid("不能重复指定 --target。");
      const resolved = resolveLongFlagValue(args, i, parsed, {
        onError: invalid,
        missingMessage: "--target 需要标签页 targetId。"
      });
      targetId = resolved.value;
      i = resolved.nextIndex;
      continue;
    }
    invalid(`browser live-view 不支持参数 ${token}。`);
  }

  if (positionals.length !== 1 || !positionals[0].trim()) {
    invalid("用法：ppilot browser live-view <PROFILE|PORT> [--out <FILE>] [--target <TARGET_ID>] [--no-screenshot] [--json]");
  }
  if (noScreenshot && outPath !== undefined) {
    invalid("--no-screenshot 不能与 --out / --output 同时使用。");
  }

  return {
    json,
    ...(outPath ? { outPath } : {}),
    command: {
      action: "browser.live_view",
      target: positionals[0].trim(),
      ...(targetId ? { targetId } : {}),
      ...(noScreenshot ? { screenshot: false } : {})
    }
  };
}

function writeError(
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  json: boolean,
  code: string,
  message: string,
  details?: unknown
): void {
  if (json) {
    io.stderr.write(
      `${JSON.stringify({
        ok: false,
        code,
        error: message,
        recovery: controlRecovery(code),
        ...(details === undefined ? {} : { details })
      })}\n`
    );
    return;
  }
  io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
}

function decodeImageDataUrl(dataUrl: string | null | undefined): { mimeType: string; bytes: Buffer } | null {
  if (typeof dataUrl !== "string" || !dataUrl) return null;
  const match = DATA_URL_IMAGE_RE.exec(dataUrl.trim());
  if (!match) return null;
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length) return null;
  return { mimeType: match[1].toLowerCase(), bytes };
}

async function handleLiveViewResponse(
  payload: { profileId?: string | null; profileName?: string | null; port?: number | null; source?: string; liveView: CdpLiveView },
  outPath: string | undefined,
  json: boolean,
  io: Pick<NodeJS.Process, "stdout" | "stderr">
): Promise<number> {
  const view = payload.liveView;
  if (!view || typeof view !== "object") {
    writeError(io, json, "LIVE_VIEW_INVALID_RESPONSE", "实时画面返回数据无效。");
    return COMMAND_FAILED_EXIT_CODE;
  }

  const decoded = decodeImageDataUrl(view.screenshot);
  let resolvedOutPath: string | undefined;

  if (outPath) {
    if (!decoded) {
      writeError(
        io,
        json,
        "LIVE_VIEW_SCREENSHOT_UNAVAILABLE",
        view.screenshotError || view.error || "暂时无法获取浏览器画面截图。"
      );
      return COMMAND_FAILED_EXIT_CODE;
    }
    resolvedOutPath = path.resolve(outPath);
    await fs.mkdir(path.dirname(resolvedOutPath), { recursive: true });
    await fs.writeFile(resolvedOutPath, decoded.bytes, { mode: 0o600 });
  } else if (view.error) {
    writeError(io, json, "LIVE_VIEW_UNAVAILABLE", view.error);
    return COMMAND_FAILED_EXIT_CODE;
  }

  const compact = {
    ...(payload.profileId !== undefined ? { profileId: payload.profileId } : {}),
    ...(payload.profileName !== undefined ? { profileName: payload.profileName } : {}),
    ...(payload.source ? { source: payload.source } : {}),
    port: view.port ?? payload.port ?? null,
    capturedAt: view.capturedAt || new Date().toISOString(),
    tabCount: typeof view.tabCount === "number" ? view.tabCount : Array.isArray(view.tabs) ? view.tabs.length : 0,
    tabs: Array.isArray(view.tabs) ? view.tabs : [],
    primaryTitle: view.primaryTitle ?? null,
    primaryUrl: view.primaryUrl ?? null,
    hasScreenshot: Boolean(decoded),
    screenshotBytes: decoded ? decoded.bytes.length : 0,
    mimeType: decoded ? decoded.mimeType : null,
    ...(resolvedOutPath ? { outputPath: resolvedOutPath } : {}),
    screenshotError: view.screenshotError ?? null,
    error: view.error ?? null
  };

  if (json) {
    io.stdout.write(`${JSON.stringify({ ok: true, result: compact }, null, 2)}\n`);
  } else {
    const label = payload.profileName
      ? `${payload.profileName} (${payload.profileId})`
      : payload.profileId || `port ${compact.port ?? "?"}`;
    const shotInfo = resolvedOutPath
      ? ` · 截图已保存至 ${resolvedOutPath} (${compact.screenshotBytes} bytes)`
      : compact.hasScreenshot
        ? ` · 已抓图 (${compact.screenshotBytes} bytes，传入 --out 保存)`
        : compact.screenshotError
          ? ` · 截图不可用：${compact.screenshotError}`
          : " · 未抓图";
    io.stdout.write(`${label} · ${compact.tabCount} 个标签页 · 主标签：${compact.primaryTitle || "(无)"}${shotInfo}\n`);
  }
  return 0;
}

async function openExclusivePairingFile(
  explicitOutputPath: string | undefined,
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv
): Promise<{ filePath: string; autoSaved: boolean; handle: fs.FileHandle }> {
  if (explicitOutputPath) {
    const filePath = path.resolve(explicitOutputPath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    try {
      const handle = await fs.open(filePath, "wx", 0o600);
      return { filePath, autoSaved: false, handle };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw Object.assign(
          new Error(`配对输出文件已存在，为防误覆盖已拒绝写入：${filePath}`),
          { code: "NATIVE_PAIR_OUTPUT_EXISTS" }
        );
      }
      throw error;
    }
  }

  const root = homeDir || resolveProfilePilotHomeDir(undefined, env);
  const dir = path.join(root, ".profilepilot", "native-pairing");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `pair-${randomUUID()}.json`);
  const handle = await fs.open(filePath, "wx", 0o600);
  return { filePath, autoSaved: true, handle };
}

function formatNativeSnapshotHuman(snapshot: BrowserConnectionSnapshot): string {
  const status = snapshot.nativeService?.status || "idle";
  const browsers = Array.isArray(snapshot.nativeBrowsers) ? snapshot.nativeBrowsers : [];
  const lines = [`原生浏览器服务：${status}${snapshot.nativeService?.error ? ` (${snapshot.nativeService.error})` : ""} · 已发现连接 ${browsers.length} 个`];
  for (const item of browsers) {
    lines.push(
      `  ${item.connected ? "已连接" : "未连接"}  ${item.profileId}  控制权=${item.ownership}${item.extensionVersion ? `  v${item.extensionVersion}` : ""}${item.ownerSessionId ? `  session=${item.ownerSessionId}` : ""}`
    );
  }
  return `${lines.join("\n")}\n`;
}

async function dispatchManagementRequest(
  command: BrowserExtensionManagementCommand,
  json: boolean,
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  request?: BrowserManagementRequester
): Promise<{ response?: ProfilePilotManagementResponse; exitCode?: number }> {
  if (!request) {
    writeError(
      io,
      json,
      "PROFILEPILOT_MANAGEMENT_UNAVAILABLE",
      "当前命令需要 ProfilePilot 管理服务连接；请通过 ppilot browser 运行。"
    );
    return { exitCode: SERVER_UNAVAILABLE_EXIT_CODE };
  }
  try {
    const response = await request(command);
    if (!response.ok) {
      writeError(io, json, response.error.code, response.error.message, response.error.details);
      return { exitCode: COMMAND_FAILED_EXIT_CODE };
    }
    return { response };
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) {
      const wrapped = createSandboxSocketEpermError(error);
      if (json) {
        io.stderr.write(
          `${JSON.stringify({
            ok: false,
            code: SANDBOX_SOCKET_EPERM_CODE,
            retryable: false,
            actionOutcome: "not-executed",
            nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
            recovery: controlRecovery(SANDBOX_SOCKET_EPERM_CODE),
            error: wrapped.message
          })}\n`
        );
      } else {
        io.stderr.write(`[ProfilePilot] ${wrapped.message} (${SANDBOX_SOCKET_EPERM_CODE})\n`);
      }
      return { exitCode: SANDBOX_SOCKET_EPERM_EXIT_CODE };
    }
    const candidate = error as NodeJS.ErrnoException;
    const unavailable = candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
    const code = unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : "PROFILEPILOT_CLI_CONNECTION_ERROR";
    const message = unavailable ? "无法连接 ProfilePilot。请先启动桌面应用后重试。" : candidate?.message || String(error);
    writeError(io, json, code, message);
    return { exitCode: unavailable ? SERVER_UNAVAILABLE_EXIT_CODE : COMMAND_FAILED_EXIT_CODE };
  }
}

export async function runBrowserNativeCli(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  options: { request?: BrowserManagementRequester; homeDir?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<number> {
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.stdout.write(browserNativeCliHelp);
    return 0;
  }

  const jsonRequested = args.includes("--json");
  let parsed: ParsedBrowserNativeCli;
  try {
    parsed = parseBrowserNativeCliArgs(args);
  } catch (error) {
    const code = (error as { code?: string })?.code || "BROWSER_CLI_INVALID_ARGUMENTS";
    const message = error instanceof Error ? error.message : String(error);
    writeError(io, jsonRequested, code, message);
    return USAGE_EXIT_CODE;
  }

  if (parsed.command.action === "browser.native.pair") {
    let fileTarget: { filePath: string; autoSaved: boolean; handle: fs.FileHandle };
    try {
      fileTarget = await openExclusivePairingFile(parsed.outputPath, options.homeDir, options.env || process.env);
    } catch (error) {
      const code = (error as { code?: string })?.code || "NATIVE_PAIR_OUTPUT_ERROR";
      const message = error instanceof Error ? error.message : String(error);
      writeError(io, parsed.json, code, message);
      return COMMAND_FAILED_EXIT_CODE;
    }

    let written = false;
    try {
      const dispatched = await dispatchManagementRequest(parsed.command, parsed.json, io, options.request);
      if (dispatched.exitCode !== undefined || !dispatched.response?.ok) {
        return dispatched.exitCode ?? COMMAND_FAILED_EXIT_CODE;
      }
      const pairData = dispatched.response.data as {
        profileId: string;
        profileName: string;
        code: string;
        expiresAt: string;
      };
      await fileTarget.handle.writeFile(
        `${JSON.stringify(
          {
            profileId: pairData.profileId,
            profileName: pairData.profileName,
            code: pairData.code,
            expiresAt: pairData.expiresAt
          },
          null,
          2
        )}\n`,
        "utf8"
      );
      written = true;
      const safeResult = {
        profileId: pairData.profileId,
        profileName: pairData.profileName,
        outputPath: fileTarget.filePath,
        autoSaved: fileTarget.autoSaved,
        expiresAt: pairData.expiresAt,
        redacted: true
      };
      if (parsed.json) {
        io.stdout.write(`${JSON.stringify({ ok: true, result: safeResult }, null, 2)}\n`);
      } else {
        io.stdout.write(
          `已为 ${safeResult.profileName} (${safeResult.profileId}) 生成配对码并写入受保护文件（0600）：${safeResult.outputPath}（过期时间：${safeResult.expiresAt}；原始配对码不会输出到终端或日志）。\n`
        );
      }
      return 0;
    } finally {
      await fileTarget.handle.close().catch(() => undefined);
      if (!written) {
        await fs.unlink(fileTarget.filePath).catch(() => undefined);
      }
    }
  }

  const dispatched = await dispatchManagementRequest(parsed.command, parsed.json, io, options.request);
  if (dispatched.exitCode !== undefined || !dispatched.response?.ok) {
    return dispatched.exitCode ?? COMMAND_FAILED_EXIT_CODE;
  }

  if (parsed.command.action === "browser.native.live_view") {
    return handleLiveViewResponse(
      dispatched.response.data as { profileId: string; profileName?: string; liveView: CdpLiveView },
      parsed.outputPath,
      parsed.json,
      io
    );
  }

  const data = dispatched.response.data as Record<string, unknown>;
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ ok: true, result: data }, null, 2)}\n`);
    return 0;
  }

  if (parsed.command.action === "browser.native.snapshot") {
    io.stdout.write(formatNativeSnapshotHuman(data as unknown as BrowserConnectionSnapshot));
    return 0;
  }
  if (parsed.command.action === "browser.native.authorize") {
    io.stdout.write(
      `已发起 ${String(data.profileName)} (${String(data.profileId)}) 的扩展授权连接${data.launched ? "，并已打开浏览器确认页" : "（未自动拉起浏览器）"}（过期时间：${String(data.expiresAt)}）。\n`
    );
    return 0;
  }
  if (parsed.command.action === "browser.native.disconnect") {
    if (data.dryRun) {
      io.stdout.write(
        `[Dry Run] 将断开 ${String(data.profileName)} (${String(data.profileId)}) 的原生扩展连接（当前${data.connected ? "已连接" : "未连接"}，控制权=${String(data.ownership ?? "无")}）。\n`
      );
      return 0;
    }
    io.stdout.write(`已断开 ${String(data.profileName)} (${String(data.profileId)}) 的原生扩展连接。\n`);
    return 0;
  }
  io.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  return 0;
}

export async function runBrowserLiveViewCli(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  options: { request?: BrowserManagementRequester } = {}
): Promise<number> {
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.stdout.write(browserLiveViewCliHelp);
    return 0;
  }

  const jsonRequested = args.includes("--json");
  let parsed: ParsedBrowserLiveViewCli;
  try {
    parsed = parseBrowserLiveViewCliArgs(args);
  } catch (error) {
    const code = (error as { code?: string })?.code || "BROWSER_CLI_INVALID_ARGUMENTS";
    const message = error instanceof Error ? error.message : String(error);
    writeError(io, jsonRequested, code, message);
    return USAGE_EXIT_CODE;
  }

  const dispatched = await dispatchManagementRequest(parsed.command, parsed.json, io, options.request);
  if (dispatched.exitCode !== undefined || !dispatched.response?.ok) {
    return dispatched.exitCode ?? COMMAND_FAILED_EXIT_CODE;
  }

  return handleLiveViewResponse(
    dispatched.response.data as {
      profileId?: string | null;
      profileName?: string | null;
      port?: number | null;
      source?: string;
      liveView: CdpLiveView;
    },
    parsed.outPath,
    parsed.json,
    io
  );
}
