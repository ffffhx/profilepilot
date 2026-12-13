import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defaultDataDir } from "../fs-util";
import { writeScreenshotOutput } from "../screenshot-output";
import { createSandboxSocketEpermError, isSandboxSocketPermissionError, NativeControlError, nativeControlError, nativeFailurePayload } from "./errors";
import { isNativeControlMethod } from "./protocol";
import { ensureBrowserService } from '../browser-service/launcher';
import { browserServiceRoot, readBrowserServiceConnection, processAlive, serviceRequest } from '../browser-service/connection';
import { controlRecovery } from '../../shared/control-recovery';
import { debugMethods, parseDebugArgs } from '../browser-debug/arguments';
import { extensionCommandHint } from '../../shared/browser-command-contract';
import { noteControlTraceCommand, noteControlTraceResponse } from '../control-trace-context';
import { COMMON_BROWSER_ACTIONS } from '../../shared/browser-contract';
export { nativeControlError } from "./errors";

export function nativeControlRoot(env: NodeJS.ProcessEnv = process.env): string { return env.PROFILEPILOT_NATIVE_ROOT || path.join(env.CPM_DATA_DIR || defaultDataDir(env), "browser-tasks"); }
export async function requestNativeControl(command: any, root = nativeControlRoot(), timeoutMs = 310000): Promise<any> {
  noteControlTraceCommand({ session: command.sessionId, target: command.profileId,
    params: { kind: (COMMON_BROWSER_ACTIONS as readonly string[]).includes(command.params?.kind) ? command.params.kind : undefined, requestId: command.requestId } });
  let connection;
  const discoveryFile = path.join(root, "native-control.json");
  try { connection = JSON.parse(readFileSync(discoveryFile, "utf8")); }
  catch (error) {
    if (isSandboxSocketPermissionError(error)) throw createSandboxSocketEpermError(error, discoveryFile);
    throw new Error("浏览器服务未运行，请运行 ppilot browser status 自动启动并检查连接。");
  }
  if (connection.version !== 1 || !Number.isInteger(connection.port) || connection.port < 1024 || connection.port > 65535 || !/^[a-f0-9]{64}$/.test(connection.token)) throw new Error("本地控制发现文件无效。");
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(command);
    const req = http.request({ hostname: "127.0.0.1", port: connection.port, path: "/native-control", method: "POST", headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, res => {
      const chunks: Buffer[] = []; let bytes = 0;
      res.on("data", chunk => { bytes += chunk.length; if (bytes > 32 * 1024 * 1024) { res.destroy(); reject(new Error("响应超过 32 MiB，请缩小读取范围。")); } else chunks.push(chunk); });
      res.on("error", reject);
      res.on("end", () => { try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        noteControlTraceResponse({ ok: value.ok, requestId: value.requestId || command.requestId, code: value.code, recovery: value.recovery });
        if (value.ok) resolve(value.result);
        else reject(Object.assign(new NativeControlError(value.code || "NATIVE_BROWSER_ERROR", value.error, value.recovery),
          { requestId: value.requestId, sessionId: value.sessionId, partialResult: value.partialResult }));
      } catch (error) { reject(error); } });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("直接请求超时；先核查当前状态，不要重新触发动作。")));
    req.on("error", error => {
      if (isSandboxSocketPermissionError(error)) reject(createSandboxSocketEpermError(error, `127.0.0.1:${connection.port}`));
      else reject(new Error(`本地浏览器连接失败：${error.message}`));
    });
    req.end(body);
  });
}
export const nativeControlHelp = `ProfilePilot Browser CLI (ppilot browser; no model invocation)
ppilot browser [--profile native:Default] [--session NAME] METHOD [--params JSON|--params-file PATH|--params-stdin]
  status                         Auto-start browser service; list Profiles/ownership
  pair --profile native:NAME      Generate an extension pairing code (no App needed)
  connect --profile native:NAME   Print the installation/connection page URL
  service start | status | stop   Manage the independent background service
  tabs                           List existing ordinary tabs (always lock-free)
  tabs cleanup [--close-created-tabs] [--ungroup]
                                 Clean up orphan finished/cancelled task tab groups
  claim --tab ID | --new-tab [--ttl DURATION]
                                 Claim one tab (default idle auto-release TTL 30m, e.g. 300, 5m)
  --controller NAME --task TEXT  Identify the owner/task in status (claim only)
  observe | read                 Read DOM and versioned element refs
  sites                          List site adapters and their input schemas
  site --params-file PATH        {operation:"zhihu.hot",params:{limit:10}}
  observe --output PATH          Save PNG and return matching version/refs/path
  action --params JSON           BrowserAction with current observation version
  pointer --params JSON          Coordinates from a screenshot observation
  screenshot [--output PATH]     PNG capture (auto-saves to local file when --output is omitted)
  open URL | switch ID | newTab [URL] | closeTab --tab ID
                                 Select, create, or close an authorized tab
  dialog [accept|dismiss]        Handle pending JS alert/confirm/prompt dialog
  cookies.export | cookies.import  Protocol-level decrypted cookie sync
  cdp METHOD --params JSON       Full Chrome-supported CDP, --cdp-session ID for OOPIF
  extension-ui connect          Current tab's extension UI; params {extensionId}
  extension-ui status|observe    Chrome approval status / versioned button refs
  extension-ui click            params {version,ref}; no password values exposed
  extension-ui disconnect       Close CDP companion before ordinary page commands
  debug start|status|stop         Collect Network/Runtime/Log events for this owned tab
  network requests               --filter URL --type fetch,xhr --method POST --status 4xx --failed
  network request ID             Request detail; --offset N --text-limit N --no-body
  network clear                  Clear the query list; active HAR keeps its records
  network har start|stop [PATH]   --content text|all|none; proactively retain response bodies
  network route URL              --abort OR --body TEXT [--status 200 --content-type TYPE]
  network unroute [URL] | routes  Remove matching/all routes or list them
  console | errors               --filter TEXT --level error --since CURSOR --limit N --clear
  profiler start|stop [PATH]      CDP performance trace JSON (trace is an alias)
  events --params JSON           Read events after {since:cursor,limit:100}
  history --params JSON          {query,startTime,endTime,maxResults}
  download --params JSON         Download and register a local output
  handoff | resume | complete [--close-created-tabs] [--ungroup] | release [--close-created-tabs] [--ungroup]
  --request-id ID                Reuse only to retrieve the SAME request result
  --root PATH                    Override browser service data directory
Use a session for every command after claim. Resume is explicit; never replay
an action after timeout/disconnect. Run observe again after actions or takeover.
For visual puzzles, the calling Agent reads observe --output's screenshotPath,
then uses action/pointer with that observation's version. No model is started.
Exit codes: 0 success, 64 invalid input, 69 disconnected/sandbox EPERM, 75 stop/reconcile,
1 browser error. JSON errors include a stable NATIVE_* or SANDBOX_SOCKET_EPERM code.
`;
function invalidInput(message: string): never { throw new NativeControlError("NATIVE_INVALID_REQUEST", message); }

function readParams(inline: string | undefined, file: string | undefined, stdin: boolean): Record<string, any> {
  let text = inline ?? "{}";
  if (file !== undefined || stdin) {
    try { text = readFileSync(file ?? 0, "utf8"); }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      invalidInput(file !== undefined ? `无法读取 params 文件 ${file}：${detail}` : `无法读取 params 标准输入：${detail}`);
    }
  }
  let params;
  try { params = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch (error) { invalidInput(`params JSON 语法无效：${error instanceof Error ? error.message : String(error)}`); }
  if (!params || typeof params !== "object" || Array.isArray(params)) invalidInput("params 必须是 JSON 对象。");
  return params;
}

function positiveTabId(value: unknown): number {
  const id = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) invalidInput("tabId 必须是正整数；使用 switch ID、closeTab --tab ID、--tab ID 或 params 中的 tabId。");
  return id;
}

const MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
export function parseClaimTtlMs(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) invalidInput("--ttl 必须是大于 0 的秒数或时长（如 300、5m、1h）。");
    const ms = Math.round(value * 1000);
    if (ms > MAX_CLAIM_TTL_MS) invalidInput("--ttl 不能超过 24 小时（86400s）。");
    return ms;
  }
  const normalized = String(value ?? "").trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(normalized);
  if (!match) invalidInput("--ttl 必须是正数秒或带单位时长（支持 ms/s/m/h，例如 300、30s、5m、1h）。");
  const amount = Number(match[1]);
  const unit = (match[2] || "s").toLowerCase();
  const multiplier: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  const ms = Math.round(amount * multiplier[unit]);
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_CLAIM_TTL_MS) {
    invalidInput("--ttl 必须大于 0 且不超过 24 小时（86400s）。");
  }
  return ms;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(nativeControlHelp); return; }
  if (argv[0] === 'service') {
    const rest = argv.slice(1); const rootAt = rest.indexOf('--root');
    let root = browserServiceRoot();
    if (rootAt >= 0) { if (!rest[rootAt + 1]) invalidInput('--root 需要目录。'); root = path.resolve(rest.splice(rootAt, 2)[1]); }
    if (rest.length !== 1 || !['start', 'status', 'stop'].includes(rest[0])) invalidInput('用法：ppilot browser service start|status|stop');
    let connection = rest[0] === 'start' ? await ensureBrowserService(root) : readBrowserServiceConnection(root);
    if (connection && !processAlive(connection.pid)) connection = undefined;
    const result = connection ? (await serviceRequest(connection, rest[0] === 'stop' ? 'stop' : 'ping')).result : { service: 'browser', running: false };
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); return;
  }
  const args = [...argv];
  const flag = (name: string): string | undefined => { const index = args.indexOf(name); if (index < 0) return; if (!args[index + 1] || args[index + 1].startsWith("--")) invalidInput(`${name} 需要参数。`); return args.splice(index, 2)[1]; };
  const boolean = (name: string): boolean => { const index = args.indexOf(name); if (index < 0) return false; args.splice(index, 1); return true; };
  const profileId = flag("--profile"), sessionId = flag("--session"), root = flag("--root"), requestId = flag("--request-id") || randomUUID();
  const output = flag("--output"), cdpSessionId = flag("--cdp-session"), tabId = flag("--tab"), newTab = boolean("--new-tab"), activeTab = boolean("--active-tab");
  const controller = flag("--controller"), task = flag("--task"), ttl = flag("--ttl");
  const closeCreatedTabs = boolean("--close-created-tabs"), ungroup = boolean("--ungroup");
  const inline = flag("--params"), file = flag("--params-file"), stdin = boolean("--params-stdin");
  boolean("--json"); // Extension responses are always JSON; match Gateway's output flag.
  if ([inline !== undefined, file !== undefined, stdin].filter(Boolean).length > 1) invalidInput("只使用一种 params 输入方式。");
  let method = args.shift();
  if (method === "tabs" && args[0] === "cleanup") { args.shift(); method = "tabs.cleanup"; }
  if ((controller !== undefined || task !== undefined || ttl !== undefined) && method !== "claim") invalidInput("--controller、--task 和 --ttl 仅用于 claim。");
  if ((closeCreatedTabs || ungroup) && !["complete", "release", "tabs.cleanup"].includes(method || "")) {
    invalidInput("--close-created-tabs 和 --ungroup 仅用于 complete、release 或 tabs cleanup。");
  }
  if (method === 'pair' || method === 'connect') {
    if (!profileId || !/^native:[^/\\]{1,100}$/.test(profileId) || ['.', '..'].includes(profileId.slice(7))) invalidInput('请用 --profile native:目录名称 指定要配对的 Chrome Profile。');
    if (args.length || sessionId || output || tabId || newTab || inline !== undefined || file !== undefined || stdin) invalidInput('pair/connect 只接受 --profile 和 --root。');
    const connection = await ensureBrowserService(root);
    const { result } = await serviceRequest(connection, method === 'pair' ? 'pair' : 'authorize', [profileId, profileId.slice(7)]);
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); return;
  }
  const controlAlias = ["handoff", "resume", "complete", "release"].includes(method || "");
  if (!isNativeControlMethod(method) && !controlAlias) invalidInput(method ? extensionCommandHint(method) || `未知浏览器方法：${method}。运行 ppilot browser --connection extension schema 查看可用命令。` : "需要浏览器方法；运行 ppilot browser --help 查看用法。");
  if (!/^[\w.-]{1,128}$/.test(requestId)) invalidInput("requestId 必须是 1–128 个字母、数字、下划线、连字符或点。");
  if (output && !["screenshot", "observe",...debugMethods].includes(method!)) invalidInput("--output 仅支持截图或调试导出。");
  const positional = ["open", "newTab", "switch", "closeTab", "cdp", "extension-ui", "dialog"].includes(method!) && args[0] && !args[0].startsWith("--") ? args.shift() : undefined;
  let params = readParams(inline, file, stdin);
  if(debugMethods.includes(method!)){params=parseDebugArgs(method!,args,params);if(output)params.path=output;args.length=0;}
  if (args.length) invalidInput(`未知参数：${args.join(" ")}。运行 ppilot browser ${method} --help 查看当前连接的用法。`);
  if (method === 'extension-ui') {
    if (positional !== undefined) params.action = positional;
    if (!['connect', 'status', 'observe', 'click', 'disconnect'].includes(params.action)) invalidInput('extension-ui 需要 connect/status/observe/click/disconnect。');
  }
  if (method === "claim") {
    if (controller !== undefined) params.controller = controller;
    if (task !== undefined) params.task = task;
    if (ttl !== undefined) params.ttlMs = parseClaimTtlMs(ttl);
    else if (params.ttl !== undefined && params.ttlMs === undefined) params.ttlMs = parseClaimTtlMs(params.ttl);
    params.source ??= process.env.CODEX_THREAD_ID ? `codex:${process.env.CODEX_THREAD_ID}` : process.env.CLAUDE_CODE_SESSION_ID ? `claude:${process.env.CLAUDE_CODE_SESSION_ID}` : undefined;
  }
  if (output && method === "observe") {
    if (params.screenshot === false) invalidInput("observe --output 需要截图，不能同时指定 screenshot:false。");
    params.screenshot = true;
  }
  if (controlAlias) {
    params = {
      ...params,
      action: method,
      ...(closeCreatedTabs ? { closeCreatedTabs: true } : {}),
      ...(ungroup ? { ungroup: true } : {})
    };
    method = "control";
  } else if (method === "tabs.cleanup") {
    if (closeCreatedTabs) params.closeCreatedTabs = true;
    if (ungroup) params.ungroup = true;
  } else if (method === "cdp") {
    if (!positional || !/^[A-Za-z]+\.[A-Za-z0-9]+$/.test(positional)) invalidInput("cdp 需要有效方法，例如 Runtime.evaluate。");
    params = { method: positional, params, cdpSessionId };
  } else if (method === "open" || (method === "newTab" && (positional !== undefined || params.url !== undefined))) {
    if (positional !== undefined) params.url = positional;
    if (typeof params.url !== "string") invalidInput(`${method} 需要字符串 URL；使用 ${method} URL 或 params 中的 url。`);
    let url: URL;
    try { url = new URL(params.url); } catch { invalidInput(`${method} 需要有效 URL；使用 ${method} URL 或 params 中的 url。`); }
    if (!["http:", "https:", "chrome-extension:", "chrome:"].includes(url.protocol) || url.username || url.password) invalidInput(`${method} 只支持不含凭据的 HTTP/HTTPS、chrome-extension:// 或 chrome:// 页面。`);
  } else if (method === "dialog" && positional !== undefined) {
    if (!["accept", "dismiss"].includes(positional)) invalidInput("dialog 参数必须是 accept 或 dismiss。");
    params.accept = positional === "accept";
  } else if ((method === "switch" || method === "closeTab") && positional !== undefined) params.tabId = positiveTabId(positional);
  if (tabId !== undefined) params.tabId = positiveTabId(tabId);
  if (method === "switch" || method === "closeTab" || params.tabId !== undefined) params.tabId = positiveTabId(params.tabId);
  if (newTab) params.newTab = true;
  if (activeTab) params.activeTab = true;
  if (method === "claim" && params.tabId === undefined && params.newTab === undefined && !params.activeTab && !params.useCurrentTab) {
    params.newTab = true;
  }
  await ensureBrowserService(root);
  const effectiveRoot = root || nativeControlRoot();
  const artifactsDir = path.join(effectiveRoot, "artifacts");
  const result = await requestNativeControl({ requestId, method, profileId, sessionId, params }, root);
  if (method === "observe" && (output || (typeof result?.screenshotDataUrl === "string" && result.screenshotDataUrl.startsWith("data:image/png;base64,")))) {
    if (typeof result?.screenshotDataUrl !== "string" || !result.screenshotDataUrl.startsWith("data:image/png;base64,") || !result.version) {
      throw Object.assign(new NativeControlError("NATIVE_RENDER_UNAVAILABLE", "本次观察未取得可用截图；未写入图片，请勿使用同一路径的旧截图。partialResult 保留本次 DOM 观察。",
        controlRecovery("NATIVE_RENDER_UNAVAILABLE", { actionOutcome: "not-applicable" })), { partialResult: result, requestId, sessionId });
    }
    const bytes = Buffer.from(result.screenshotDataUrl.slice("data:image/png;base64,".length), "base64");
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new NativeControlError("NATIVE_RENDER_UNAVAILABLE", "本次截图格式无效；未写入图片，请勿使用旧截图。");
    const written = await writeScreenshotOutput({
      data: bytes,
      outputPath: output,
      artifactsDir,
      mimeType: "image/png",
      defaultExtension: "png",
      allowOverwriteExplicit: true
    });
    // Preserve the very observation used to bind pointer coordinates. A second
    // screenshot/observe would create a different visual state. Keep image bytes
    // out of the text tool result; the calling Agent opens this local artifact.
    process.stdout.write(JSON.stringify({ ok: true, requestId, result: { ...result, screenshotDataUrl: undefined, screenshotPath: written.path } }) + "\n");
  } else if (method === "screenshot") {
    if (typeof result?.data !== "string") {
      if (output) throw new Error("--output 仅支持截图。");
      process.stdout.write(JSON.stringify({ ok: true, requestId, result }) + "\n");
      return;
    }
    const written = await writeScreenshotOutput({
      data: result.data,
      outputPath: output,
      artifactsDir,
      mimeType: "image/png",
      defaultExtension: "png",
      allowOverwriteExplicit: true
    });
    process.stdout.write(JSON.stringify({ ok: true, requestId, path: written.path, capturedAt: result.capturedAt, stable: result.stable, coordinateObservation: false }) + "\n");
  } else process.stdout.write(JSON.stringify({ ok: true, requestId, result }) + "\n");
}
export function reportNativeControlError(error: unknown): void {
  const result = nativeControlError(error);
  process.stderr.write(JSON.stringify(nativeFailurePayload(error)) + "\n"); process.exitCode = result.exitCode;
}
// esbuild flattens this reusable module into ppilot's entry module. Its own
// require.main guard would then also be true, executing the request twice.
if (require.main === module && /[\\/]native-control[\\/]cli\.(?:js|ts)$/.test(process.argv[1] || "")) void main().catch(reportNativeControlError);
