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
import { splitLongFlag, takeBooleanFlag, takeLongFlag } from '../cli-flag-parser';
import { loadBatchPlanFromInput } from './batch';
import { loadRedlineSpecFromInputs, parseContextPadding } from '../browser-media/redline';
import { applyExtensionRecordCliArgs } from '../browser-media/record-cli-args';
import { parseFillSecretCliArgs } from '../vault/fill-secret';
import { VaultError } from '../vault/types';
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
        else reject(Object.assign(new NativeControlError(value.code || "NATIVE_BROWSER_ERROR", value.error, value.recovery, value.details),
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
  claim --tab ID | --new-tab | --new-window [--window-width W --window-height H] [--ttl DURATION] [--strict-background|--no-strict-background]
                                 Claim one tab or isolated background window (default idle TTL 30m, server-side strict-background ON)
  --controller NAME --task TEXT  Identify the owner/task in status (claim only)
  observe | read                 Read DOM and versioned element refs
  sites                          List site adapters and their input schemas
  site --params-file PATH        {operation:"zhihu.hot",params:{limit:10}}
  observe [--delta|--diff] [--root CSS|@ref] [--output|--out PATH] [--allow-activate]
                                 Read DOM/version/refs (optional delta hunks, subtree scope, PNG capture)
  action [--delta|--diff] --params JSON
                                 BrowserAction with current observation version
  act [--delta|--diff] --params JSON
                                 Observation-version & visibility gated action (at most 1 non-execution relocate)
  click REF [--version VER] [--delta|--diff]
                                 Shortcut for action {kind:"click"} using latest/explicit ref
  fill REF TEXT [--version VER] [--delta|--diff]
                                 Shortcut for action {kind:"fill"} using latest/explicit ref
  fill-secret REF --secret ALIAS [--totp] [--clear] [--submit] [--version VER]
                                 Resolve vault secret inside local Browser Service and type via real keystrokes (zero plaintext in CLI)
  pointer --params JSON          Coordinates from a screenshot observation
  screenshot [PATH] [--output|--out PATH] [--allow-activate]
             [--selector CSS] [--container CSS] [--context-padding PX]
             [--redline SPEC] [--redline-spec-file FILE] [--redline-title TEXT]
                                 PNG capture (with optional element crop, context padding & Figma-style DOM redline)
  wait --settled [--quiet-ms MS] [--max-ms MS] | wait SELECTOR [--visible|--state STATE] | wait MS | wait --text STR | wait --url PAT | wait --fn JS
                                 Event-driven bounded settle or selector/text/url/fn wait
  batch [--file PATH|--steps JSON|--stdin] [--bail|--continue-on-error]
                                 Run multi-step JSON/YAML sequence with console/network summary (wait supports visible:true and settled:true)
  assert [--no-console-errors] [--no-page-errors] [--no-network-errors] [--no-horizontal-overflow]
         [--text STR] [--not-text STR] [--selector CSS] [--visible] [--url PAT] [--title STR]
                                 Run E2E assertions; exits non-zero with structured failures
  record start|stop|status|run [PATH] [--out PATH] [--format mp4|webm|gif|frames] [--fps N]
         [--quality standard|hd|N] [--click-feedback|--no-click-feedback] [--cursor] [--ripple]
         [--gif [GIF_PATH]] [--crisp] [--file PATH|--steps JSON|--stdin] [--bail|--continue-on-error]
                                 Tab-isolated recording (or one-shot record run with HD preset & click feedback)
  open URL | switch ID | newTab [URL] | closeTab --tab ID
                                 Select, create, or close an authorized tab
  dialog [accept|dismiss]        Handle pending JS alert/confirm/prompt dialog
  cookies.export | cookies.import  Protocol-level decrypted cookie sync
                                 cookies.import leaves Google sign-in cookies out unless params has includeGoogleLogin:true
                                 (carrying them may sign the source profile out of Google); Google-only input is refused
  cdp METHOD --params JSON [--allow-activate]
                                 Full Chrome-supported CDP, --cdp-session ID for OOPIF (--allow-activate for explicit bringToFront/activateTarget)
  extension-ui connect          Current tab's extension UI; params {extensionId}
  extension-ui status|observe    Chrome approval status / versioned button refs
  extension-ui click            params {version,ref}; no password values exposed
  extension-ui disconnect       Close CDP companion before ordinary page commands
  debug start|status|stop         Collect Network/Runtime/Log events (--capture-bodies optional)
  network [requests]             --filter URL --match GLOB --type fetch,xhr --method POST --status 4xx --failed
                                 --include-headers --include-body --full (includes x-tt-logid & bodies)
  network request ID             Request detail; --offset N --text-limit N --no-body
  network clear                  Clear the query list; active HAR keeps its records
  network har start|stop [PATH]   --content text|all|none; proactively retain response bodies
  route [--match GLOB|GLOB]      --req-headers JSON --req-header 'K: V' --delay MS --status CODE --body JSON --headers JSON --abort
  route list | route clear [GLOB|--id ID]  List or clear active request routes (alias: network route/unroute)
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

export async function main(argv = process.argv.slice(2)): Promise<number> {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(nativeControlHelp); return 0; }
  if (argv[0] === 'service') {
    const rest = argv.slice(1);
    const rootFlag = takeLongFlag(rest, '--root', { onError: invalidInput, missingMessage: '--root 需要目录。' });
    const root = rootFlag ? path.resolve(rootFlag) : browserServiceRoot();
    if (rest.length !== 1 || !['start', 'status', 'stop'].includes(rest[0])) invalidInput('用法：ppilot browser service start|status|stop');
    let connection = rest[0] === 'start' ? await ensureBrowserService(root) : readBrowserServiceConnection(root);
    if (connection && !processAlive(connection.pid)) connection = undefined;
    const result = connection ? (await serviceRequest(connection, rest[0] === 'stop' ? 'stop' : 'ping')).result : { service: 'browser', running: false };
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); return 0;
  }
  const args = [...argv];
  // Extract a leading --root (before the command verb) as the browser service
  // data directory so `observe --root <CSS|@ref>` can unambiguously use --root
  // after `observe` for subtree-scoped observation.
  const LEADING_VALUE_FLAGS = new Set([
    "--profile", "--session", "--root", "--request-id", "--output", "--out",
    "--cdp-session", "--tab", "--window-width", "--window-height", "--controller",
    "--task", "--ttl", "--params", "--params-file"
  ]);
  let verbIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) { verbIndex = i; break; }
    const eq = arg.indexOf("=");
    const name = eq < 0 ? arg : arg.slice(0, eq);
    if (eq < 0 && LEADING_VALUE_FLAGS.has(name) && i + 1 < args.length) i++;
  }
  const leadingVerb = verbIndex >= 0 ? args[verbIndex] : undefined;
  let root: string | undefined;
  if (leadingVerb === "observe") {
    const prefix = args.slice(0, verbIndex);
    root = takeLongFlag(prefix, "--root", { onError: invalidInput, missingMessage: "--root 需要参数。" });
    args.splice(0, verbIndex, ...prefix);
  }
  const flag = (name: string): string | undefined => takeLongFlag(args, name, { onError: invalidInput, missingMessage: `${name} 需要参数。` });
  const boolean = (name: string): boolean => takeBooleanFlag(args, name, invalidInput);
  const profileId = flag("--profile"), sessionId = flag("--session");
  if (leadingVerb !== "observe") root = flag("--root");
  const requestId = flag("--request-id") || randomUUID();
  const outputFlag = flag("--output"), outFlag = flag("--out");
  if (outputFlag !== undefined && outFlag !== undefined) invalidInput("不要同时指定 --output 和 --out。");
  let output = outputFlag ?? outFlag;
  const cdpSessionId = flag("--cdp-session"), tabId = flag("--tab"), newTab = boolean("--new-tab"), activeTab = boolean("--active-tab");
  const newWindow = boolean("--new-window"), windowWidth = flag("--window-width"), windowHeight = flag("--window-height");
  const allowActivate = boolean("--allow-activate");
  const strictBackgroundOn = boolean("--strict-background");
  const strictBackgroundOff = boolean("--no-strict-background");
  if (strictBackgroundOn && strictBackgroundOff) invalidInput("不要同时指定 --strict-background 和 --no-strict-background。");
  const deltaFlag = boolean("--delta"), diffFlag = boolean("--diff");
  const deltaRequested = deltaFlag || diffFlag;
  const controller = flag("--controller"), task = flag("--task"), ttl = flag("--ttl");
  const closeCreatedTabs = boolean("--close-created-tabs"), ungroup = boolean("--ungroup");
  const inline = flag("--params"), file = flag("--params-file"), stdin = boolean("--params-stdin");
  boolean("--json"); // Extension responses are always JSON; match Gateway's output flag.
  if ([inline !== undefined, file !== undefined, stdin].filter(Boolean).length > 1) invalidInput("只使用一种 params 输入方式。");
  let method = args.shift();
  if (method === "tabs" && args[0] === "cleanup") { args.shift(); method = "tabs.cleanup"; }
  if ((controller !== undefined || task !== undefined || ttl !== undefined || newWindow || windowWidth !== undefined || windowHeight !== undefined || strictBackgroundOn || strictBackgroundOff) && method !== "claim") {
    invalidInput("--controller、--task、--ttl、--new-window、--window-width、--window-height 和 --strict-background 仅用于 claim。");
  }
  if (allowActivate && !["screenshot", "observe", "cdp"].includes(method || "")) {
    invalidInput("--allow-activate 仅用于 screenshot、observe 或 cdp。");
  }
  if (deltaRequested && !["observe", "action", "act", "click", "fill"].includes(method || "")) {
    invalidInput("--delta / --diff 仅用于 observe、action、act、click 或 fill。");
  }
  if ((closeCreatedTabs || ungroup) && !["complete", "release", "tabs.cleanup"].includes(method || "")) {
    invalidInput("--close-created-tabs 和 --ungroup 仅用于 complete、release 或 tabs cleanup。");
  }
  if (method === 'pair' || method === 'connect') {
    if (!profileId || !/^native:[^/\\]{1,100}$/.test(profileId) || ['.', '..'].includes(profileId.slice(7))) invalidInput('请用 --profile native:目录名称 指定要配对的 Chrome Profile。');
    if (args.length || sessionId || output || tabId || newTab || inline !== undefined || file !== undefined || stdin) invalidInput('pair/connect 只接受 --profile 和 --root。');
    const connection = await ensureBrowserService(root);
    const { result } = await serviceRequest(connection, method === 'pair' ? 'pair' : 'authorize', [profileId, profileId.slice(7)]);
    process.stdout.write(JSON.stringify({ ok: true, result }) + '\n'); return 0;
  }
  const controlAlias = ["handoff", "resume", "complete", "release"].includes(method || "");
  const actionShortcut = method === "click" || method === "fill";
  if (!isNativeControlMethod(method) && !controlAlias && !actionShortcut) {
    invalidInput(method ? extensionCommandHint(method) || `未知浏览器方法：${method}。运行 ppilot browser --connection extension schema 查看可用命令。` : "需要浏览器方法；运行 ppilot browser --help 查看用法。");
  }
  if (!/^[\w.-]{1,128}$/.test(requestId)) invalidInput("requestId 必须是 1–128 个字母、数字、下划线、连字符或点。");
  if (output && !["screenshot", "observe", "record", ...debugMethods].includes(method!)) invalidInput("--output / --out 仅支持截图、录屏或调试导出。");
  let params: Record<string, any>;
  let positional: string | undefined;
  if (actionShortcut) {
    const versionFlag = takeLongFlag(args, "--version", { onError: invalidInput, missingMessage: "--version 需要参数。" });
    params = readParams(inline, file, stdin);
    const refArg = args.shift();
    if (!refArg || !refArg.trim() || refArg.startsWith("--")) {
      invalidInput(`${method} 需要非空元素引用（例如 ppilot browser --session TASK ${method} e1${method === "fill" ? " '文本'" : ""}）。`);
    }
    const normalizedRef = refArg.trim().replace(/^@/, "");
    if (method === "fill") {
      if (!args.length) invalidInput("fill 需要第二个参数 TEXT（允许空字符串 ''）。");
      const textArg = args.shift()!;
      params = { ...params, kind: "fill", ref: normalizedRef, value: textArg };
    } else {
      params = { ...params, kind: "click", ref: normalizedRef };
    }
    if (args.length) invalidInput(`未知参数：${args.join(" ")}。运行 ppilot browser ${method} --help 查看当前连接的用法。`);
    if (versionFlag !== undefined) params.version = versionFlag;
    else if (params.version === undefined) params.useLatestVersion = true;
    method = "action";
  } else if (method === "fill-secret") {
    params = readParams(inline, file, stdin);
    try {
      const parsed = parseFillSecretCliArgs(args, params);
      params = {
        ref: parsed.ref,
        ...(parsed.secretAlias !== undefined ? { secretAlias: parsed.secretAlias } : {}),
        ...(parsed.template !== undefined ? { template: parsed.template } : {}),
        totp: parsed.totp,
        clear: parsed.clear,
        submit: parsed.submit,
        ...(parsed.version !== undefined ? { version: parsed.version } : { useLatestVersion: true })
      };
    } catch (error) {
      if (error instanceof VaultError) throw new NativeControlError(error.code, error.message);
      throw error;
    }
  } else if (method === "wait") {
    params = readParams(inline, file, stdin);
    while (args.length) {
      const arg = args.shift()!;
      const parsed = splitLongFlag(arg);
      if (!parsed) {
        if (arg.startsWith("-")) invalidInput(`未知 wait 参数：${arg}。运行 ppilot browser wait --help 查看用法。`);
        if (/^\d+$/.test(arg) && params.selector === undefined && params.ms === undefined) {
          params.ms = Number(arg);
        } else if (params.selector === undefined) {
          params.selector = arg;
        } else {
          invalidInput(`wait 不支持多余位置参数：${arg}。`);
        }
        continue;
      }
      const key = parsed.flag;
      const takeVal = () => {
        const val = parsed.hasInlineValue ? parsed.inlineValue : args.shift();
        if (val === undefined) invalidInput(`${key} 需要参数。`);
        return val;
      };
      if (key === "--settled") {
        params.settled = true;
        if (parsed.hasInlineValue && parsed.inlineValue && parsed.inlineValue.length > 0) {
          params.maxWaitMs = Number(parsed.inlineValue);
        }
      } else if (key === "--quiet-ms") {
        params.quietMs = Number(takeVal());
      } else if (key === "--max-ms") {
        params.maxWaitMs = Number(takeVal());
      } else if (key === "--visible") {
        if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`);
        params.visible = true;
      } else if (key === "--state") {
        params.state = takeVal();
      } else if (key === "--text") {
        params.text = takeVal();
      } else if (key === "--url") {
        params.url = takeVal();
      } else if (key === "--fn") {
        params.fn = takeVal();
      } else if (key === "--timeout") {
        params.timeoutMs = Number(takeVal());
      } else {
        invalidInput(`未知 wait 参数：${arg}。运行 ppilot browser wait --help 查看用法。`);
      }
    }
    if (params.selector !== undefined && params.visible === undefined && params.state === undefined) {
      params.state = "visible";
    }
  } else if (method === "batch") {
    const batchFile = takeLongFlag(args, "--file", { onError: invalidInput, missingMessage: "--file 需要文件路径。" });
    const batchSteps = takeLongFlag(args, "--steps", { onError: invalidInput, missingMessage: "--steps 需要 JSON。", allowLeadingDash: true });
    const batchStdin = takeBooleanFlag(args, "--stdin", invalidInput);
    const bailFlag = takeBooleanFlag(args, "--bail", invalidInput);
    const continueFlag = takeBooleanFlag(args, "--continue-on-error", invalidInput);
    if (bailFlag && continueFlag) invalidInput("batch 不能同时指定 --bail 和 --continue-on-error。");
    const posBatch = args.length && !args[0].startsWith("--") ? args.shift() : undefined;
    if (args.length) invalidInput(`未知参数：${args.join(" ")}。运行 ppilot browser batch --help 查看用法。`);
    if ([batchFile !== undefined, batchSteps !== undefined, batchStdin, posBatch !== undefined, inline !== undefined, file !== undefined, stdin].filter(Boolean).length > 1) {
      invalidInput("batch 只接受一种步骤输入来源（--file、--steps、--stdin、--params* 或位置参数）。");
    }
    const bailOverride = bailFlag ? true : continueFlag ? false : undefined;
    const plan = loadBatchPlanFromInput({
      file: batchFile ?? file,
      inline: batchSteps ?? inline,
      stdin: batchStdin || stdin,
      positional: posBatch,
      bail: bailOverride
    });
    params = { steps: plan.steps, bail: plan.bail };
  } else if (method === "assert") {
    params = readParams(inline, file, stdin);
    const texts: string[] = Array.isArray(params.text) ? [...params.text] : typeof params.text === "string" ? [params.text] : [];
    const notTexts: string[] = Array.isArray(params.notText) ? [...params.notText] : typeof params.notText === "string" ? [params.notText] : [];
    const selectors: string[] = Array.isArray(params.selector) ? [...params.selector] : typeof params.selector === "string" ? [params.selector] : [];
    while (args.length) {
      const arg = args.shift()!;
      const parsed = splitLongFlag(arg);
      if (!parsed) invalidInput(`assert 不支持位置参数：${arg}。请使用 --text / --selector / --no-console-errors 等选项。`);
      const key = parsed.flag;
      const takeVal = () => {
        const val = parsed.hasInlineValue ? parsed.inlineValue : args.shift();
        if (val === undefined) invalidInput(`${key} 需要参数。`);
        return val;
      };
      if (key === "--no-console-errors") { if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`); params.noConsoleErrors = true; }
      else if (key === "--no-page-errors") { if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`); params.noPageErrors = true; }
      else if (key === "--no-network-errors") { if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`); params.noNetworkErrors = true; }
      else if (key === "--no-horizontal-overflow") { if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`); params.noHorizontalOverflow = true; }
      else if (key === "--visible") { if (parsed.hasInlineValue) invalidInput(`${key} 不接受参数值。`); params.visible = true; }
      else if (key === "--overflow-tolerance") { params.overflowTolerance = Number(takeVal()); }
      else if (key === "--since") { params.sinceCursor = Number(takeVal()); }
      else if (key === "--text") { texts.push(takeVal()); }
      else if (key === "--not-text") { notTexts.push(takeVal()); }
      else if (key === "--selector") { selectors.push(takeVal()); }
      else if (key === "--url") { params.url = takeVal(); }
      else if (key === "--title") { params.title = takeVal(); }
      else invalidInput(`未知 assert 参数：${arg}。运行 ppilot browser assert --help 查看用法。`);
    }
    if (texts.length) params.text = texts;
    if (notTexts.length) params.notText = notTexts;
    if (selectors.length) params.selector = selectors;
  } else if (method === "screenshot") {
    params = readParams(inline, file, stdin);
    const redlineArgs: string[] = [];
    let redlineSpecFile: string | undefined;
    let redlineTitle: string | undefined;
    let selectorFlag: string | undefined;
    let containerFlag: string | undefined;
    let contextPaddingFlag: number | undefined;
    while (args.length) {
      const arg = args.shift()!;
      const parsed = splitLongFlag(arg);
      if (!parsed) {
        if (arg.startsWith("-")) invalidInput(`未知 screenshot 参数：${arg}。运行 ppilot browser screenshot --help 查看用法。`);
        if (output !== undefined) invalidInput("screenshot 不要同时指定位置路径和 --output/--out。");
        output = arg;
        continue;
      }
      const key = parsed.flag;
      const takeVal = () => {
        const val = parsed.hasInlineValue ? parsed.inlineValue : args.shift();
        if (val === undefined || !val.length) invalidInput(`${key} 需要参数。`);
        return val;
      };
      if (key === "--selector") selectorFlag = takeVal();
      else if (key === "--container") containerFlag = takeVal();
      else if (key === "--context-padding") contextPaddingFlag = parseContextPadding(takeVal(), invalidInput);
      else if (key === "--redline") redlineArgs.push(takeVal());
      else if (key === "--redline-spec-file") redlineSpecFile = takeVal();
      else if (key === "--redline-title") redlineTitle = takeVal();
      else invalidInput(`未知 screenshot 参数：${arg}。运行 ppilot browser screenshot --help 查看用法。`);
    }
    if (selectorFlag !== undefined) params.selector = selectorFlag;
    if (containerFlag !== undefined) params.container = containerFlag;
    if (contextPaddingFlag !== undefined) params.contextPadding = contextPaddingFlag;
    else if (params.contextPadding !== undefined) params.contextPadding = parseContextPadding(params.contextPadding, invalidInput);
    const redlineSpec = loadRedlineSpecFromInputs({
      redlineArgs,
      specFile: redlineSpecFile,
      inlineSpec: params.redline,
      container: typeof params.container === "string" ? params.container : undefined,
      contextPadding: typeof params.contextPadding === "number" ? params.contextPadding : undefined,
      title: redlineTitle ?? (typeof params.redlineTitle === "string" ? params.redlineTitle : undefined)
    }, invalidInput);
    if (redlineSpec) params.redline = redlineSpec;
  } else if (method === "observe") {
    const observeRoot = takeLongFlag(args, "--root", { onError: invalidInput, missingMessage: "--root 需要 CSS 选择器或 @ref。" });
    params = readParams(inline, file, stdin);
    if (args.length) invalidInput(`未知参数：${args.join(" ")}。运行 ppilot browser observe --help 查看当前连接的用法。`);
    if (observeRoot !== undefined) {
      if (params.root !== undefined && params.root !== observeRoot) invalidInput("observe 不能同时指定不一致的 --root 和 params.root。");
      params.root = observeRoot;
    }
  } else if (method === "record") {
    params = readParams(inline, file, stdin);
    applyExtensionRecordCliArgs(args, params, output, invalidInput);
  } else {
    positional = ["open", "newTab", "switch", "closeTab", "cdp", "extension-ui", "dialog", "screenshot"].includes(method!) && args[0] && !args[0].startsWith("--") ? args.shift() : undefined;
    if (method === "screenshot" && positional !== undefined) {
      if (output !== undefined) invalidInput("screenshot 不要同时指定位置路径和 --output/--out。");
      output = positional;
      positional = undefined;
    }
    params = readParams(inline, file, stdin);
    if (debugMethods.includes(method!)) { params = parseDebugArgs(method!, args, params); if (output) params.path = output; args.length = 0; }
    if (args.length) invalidInput(`未知参数：${args.join(" ")}。运行 ppilot browser ${method} --help 查看当前连接的用法。`);
  }
  if (method === 'extension-ui') {
    if (positional !== undefined) params.action = positional;
    if (!['connect', 'status', 'observe', 'click', 'disconnect'].includes(params.action)) invalidInput('extension-ui 需要 connect/status/observe/click/disconnect。');
  }
  if (method === "claim") {
    if (controller !== undefined) params.controller = controller;
    if (task !== undefined) params.task = task;
    if (ttl !== undefined) params.ttlMs = parseClaimTtlMs(ttl);
    else if (params.ttl !== undefined && params.ttlMs === undefined) params.ttlMs = parseClaimTtlMs(params.ttl);
    if (newWindow) params.newWindow = true;
    if (strictBackgroundOn) params.strictBackground = true;
    if (strictBackgroundOff) params.strictBackground = false;
    if (windowWidth !== undefined) params.windowWidth = Number(windowWidth);
    if (windowHeight !== undefined) params.windowHeight = Number(windowHeight);
    if (params.newWindow === true && (tabId !== undefined || params.tabId !== undefined)) {
      invalidInput("claim 不能同时指定 --new-window 和 --tab。");
    }
    params.source ??= process.env.CODEX_THREAD_ID ? `codex:${process.env.CODEX_THREAD_ID}` : process.env.CLAUDE_CODE_SESSION_ID ? `claude:${process.env.CLAUDE_CODE_SESSION_ID}` : undefined;
  }
  if (allowActivate && (method === "screenshot" || method === "observe" || method === "cdp")) {
    params.allowActivate = true;
  }
  if (deltaRequested) {
    if (params.delta === false || params.diff === false) invalidInput(`${method} 不能同时传入 --delta/--diff 与 delta:false/diff:false。`);
    params.delta = true;
  } else if (params.diff === true && params.delta === undefined) {
    params.delta = true;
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
    params = { method: positional, params, cdpSessionId, ...(allowActivate ? { allowActivate: true } : {}) };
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
  if (method === "claim" && params.tabId === undefined && params.newTab === undefined && params.newWindow !== true && !params.activeTab && !params.useCurrentTab) {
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
    return 0;
  } else if (method === "screenshot") {
    if (typeof result?.data !== "string") {
      if (output) throw new Error("--output 仅支持截图。");
      process.stdout.write(JSON.stringify({ ok: true, requestId, result }) + "\n");
      return 0;
    }
    const written = await writeScreenshotOutput({
      data: result.data,
      outputPath: output,
      artifactsDir,
      mimeType: "image/png",
      defaultExtension: "png",
      allowOverwriteExplicit: true
    });
    process.stdout.write(JSON.stringify({
      ok: true,
      requestId,
      path: written.path,
      capturedAt: result.capturedAt,
      stable: result.stable,
      coordinateObservation: false,
      ...(result.clip ? { clip: result.clip } : {}),
      ...(result.redline ? { redline: result.redline } : {})
    }) + "\n");
    return 0;
  } else if (method === "assert") {
    if (result?.passed === false) {
      const reasons = Array.isArray(result.failures) ? result.failures.map((f: any) => f.reason || f.name).join("; ") : "页面断言失败";
      throw Object.assign(
        new NativeControlError("NATIVE_ASSERTION_FAILED", `断言未通过：${reasons}`, controlRecovery("NATIVE_ASSERTION_FAILED")),
        { partialResult: result, requestId, sessionId }
      );
    }
    process.stdout.write(JSON.stringify({ ok: true, requestId, result }) + "\n");
    return 0;
  } else if (method === "batch" || (method === "record" && params.action === "run")) {
    process.stdout.write(JSON.stringify({ ok: Boolean(result?.ok), requestId, result }) + "\n");
    if (result?.ok === false) {
      const code = result?.status === "cancelled" ? 130 : 1;
      process.exitCode = code;
      return code;
    }
    return 0;
  } else if (method === "fill-secret") {
    process.stdout.write(JSON.stringify({ ...result, ok: true, requestId }) + "\n");
    return 0;
  } else {
    process.stdout.write(JSON.stringify({ ok: true, requestId, result }) + "\n");
    return 0;
  }
}
export function reportNativeControlError(error: unknown): void {
  const result = nativeControlError(error);
  process.stderr.write(JSON.stringify(nativeFailurePayload(error)) + "\n"); process.exitCode = result.exitCode;
}
// esbuild flattens this reusable module into ppilot's entry module. Its own
// require.main guard would then also be true, executing the request twice.
if (require.main === module && /[\\/]native-control[\\/]cli\.(?:js|ts)$/.test(process.argv[1] || "")) void main().catch(reportNativeControlError);
