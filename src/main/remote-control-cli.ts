import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import { RemoteControlConnection, RemoteSessionStore, remoteError, type RemoteSession } from "./remote-control-client";
import { observeAfterAction } from './action-feedback';
import { commandGuidance, handleControlCliDiscovery, type ControlCliCommands } from './control-cli-contract';
import { controlRecovery } from '../shared/control-recovery';
import { resolveLongFlagValue, splitLongFlag } from './cli-flag-parser';
import { isSilentSubcommand, runRemoteSilentCli, silentRemoteCommands, silentRemoteHelpLines } from './remote-silent-cli';

export const remoteCommands: ControlCliCommands = {
  devices: { summary: '只读列出可发现及已配对的远程电脑', options: ['--json'], example: ['devices'] },
  sessions: { summary: '只读列出本机保存的远程 CLI 会话（不含凭据）', options: ['--json'], example: ['sessions'] },
  connect: { summary: '与指定远程设备建立限时会话', options: ['--json', '--lease-seconds'], example: ['connect', 'DEVICE_ID_FROM_DEVICES', '--lease-seconds', '300'] },
  status: { summary: '只读核对远程会话状态', options: ['--json', '--session', '--request-id'], required: ['--session'], example: ['status', '--session', 'SESSION_ID'] },
  disconnect: { summary: '释放远程控制会话', options: ['--json', '--session'], required: ['--session'], example: ['disconnect', '--session', 'SESSION_ID'] },
  profiles: { summary: '只读查询远端电脑的浏览器 Profile 列表', options: ['--json', '--session'], required: ['--session'], example: ['profiles', '--session', 'SESSION_ID'] },
  apps: { summary: '只读查询远端电脑的应用列表', options: ['--json', '--session'], required: ['--session'], example: ['apps', '--session', 'SESSION_ID'] },
  windows: { summary: '只读查询远端电脑的窗口列表', options: ['--json', '--session'], required: ['--session'], example: ['windows', '--session', 'SESSION_ID'] },
  profile: { summary: '管理远端电脑的独立浏览器 Profile', options: ['--json', '--session', '--profile', '--name', '--hide-automation', '--yes'], required: ['--session'], example: ['profile', 'get', '--session', 'SESSION_ID', '--profile', 'PROFILE_ID'] },
  browser: { summary: '操作远端受控浏览器页面（open/observe/tabs/navigate/action/handoff/resume/close）', options: ['--json', '--session', '--profile', '--browser', '--tab', '--new-tab', '--url', '--params', '--params-file', '--params-stdin', '--no-observe', '--request-id'], required: ['--session'], example: ['browser', 'observe', '--session', 'SESSION_ID', '--browser', 'BROWSER_ID'] },
  window: { summary: '操作远端电脑桌面窗口（observe/screenshot/action）', options: ['--json', '--session', '--window', '--output', '--params', '--params-file', '--params-stdin', '--no-observe', '--request-id'], required: ['--session'], example: ['window', 'observe', '--session', 'SESSION_ID', '--window', 'WINDOW_ID'] },
  ...silentRemoteCommands
};

type Io = { stdout: { write(value: string): unknown }; stderr: { write(value: string): unknown } };
export interface RemoteCliRuntime { homeDir?: string; env?: NodeJS.ProcessEnv; stdin?: Readable; }
export interface RemoteCommand {
  kind: "devices" | "connect" | "sessions" | "disconnect" | "execute";
  json: boolean; session?: string; deviceId?: string; leaseSeconds?: number; operation?: string;
  params: Record<string, unknown>; paramsInline?: string; paramsFile?: string; paramsStdin?: boolean; requestId?: string; output?: string; observeAfter?: boolean;
}
export const remoteCliHelp = () => `ProfilePilot 远程控制：ppilot remote <命令>
  schema [命令]                               查询本地命令契约与参数说明
  devices [--json]                            列出可发现及已配对电脑
  connect <设备ID> [--lease-seconds 60..1800]   建立会话，默认闲置 300 秒后释放
  sessions                                   列出本机保存的 CLI 会话（不含凭据）
  status | disconnect --session <会话ID>      核对状态或释放控制
  profiles | apps | windows --session <会话ID>
  profile <get|create|rename|start|stop|delete|configure> --session ID
      [--profile ID] [--name 名称] [--hide-automation on|off] [--yes]
  browser open --session ID --profile ID [--tab ID | --new-tab]
  browser <observe|tabs|close|handoff|resume> --session ID --browser ID
  browser navigate --session ID --browser ID [--url URL [--new-tab] | --tab ID]
  browser tab-close --session ID --browser ID --tab ID
  browser action --session ID --browser ID --params-file action.json
  window <observe|screenshot> --session ID --window ID [--output 图片路径]
  window action --session ID --params-file action.json
${silentRemoteHelpLines()}

所有命令支持 --json；action 也可用 --params-stdin 读取 UTF-8 JSON。
browser action/navigate 和 window action 默认附带操作后的观察；目标端未提供时，本机等待 500ms 后读取同一目标。
--no-observe 跳过本机追加观察（目标端已有的反馈仍保留）。observationStatus:unavailable 不表示动作失败，不要重放输入。
动作包含最近观察的 version、ref、kind 等参数；使用 --request-id 32位十六进制值查询同一请求回执，不能改参数重放。
命令结束后会话在 ClipRelay 后台限时保留；后续命令延长有效期，任务结束必须 disconnect。
截图保存在本机并返回路径；--output 不覆盖已有文件。普通操作返回 JSON，日志不混入 stdout。
被控电脑需要新版 ClipRelay 应用并允许连接；浏览器/Electron 还需目标端准备 ProfilePilot 连接。
尊重远端接管和停止；只有用户明确交还后才 resume，再重新 observe。无需安装或注册 MCP。
退出码：0 成功，1 操作失败，2 参数错误，69 后台未就绪，75 控制停止/会话失效/结果未知。
`;

export function parseRemoteCliArgs(args: string[]): RemoteCommand {
  const words: string[] = [], options = new Map<string, string | true>();
  const booleans = new Set(["json", "new-tab", "yes", "params-stdin", "no-observe"]);
  const known = new Set([...booleans, "session", "browser", "profile", "window", "tab", "url", "name", "hide-automation", "lease-seconds", "params", "params-file", "request-id", "output"]);
  const bad = (message: string): never => { throw remoteError("REMOTE_INVALID_ARGUMENTS", message); };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const parsedFlag = splitLongFlag(arg);
    if (!parsedFlag) { words.push(arg); continue; }
    const key = parsedFlag.flag.slice(2);
    if (!known.has(key) || options.has(key)) bad(`未知或重复参数：${arg}`);
    if (booleans.has(key)) {
      if (parsedFlag.hasInlineValue) bad(`${parsedFlag.flag} 是布尔开关，不接受值。`);
      options.set(key, true);
    } else {
      const resolved = resolveLongFlagValue(args, i, parsedFlag, { onError: bad, missingMessage: `${parsedFlag.flag} 需要值。` });
      options.set(key, resolved.value);
      i = resolved.nextIndex;
    }
  }
  const get = (key: string) => options.get(key) as string | undefined;
  const requireOption = (key: string) => get(key) || bad(`需要 --${key}。`);
  const parsed: RemoteCommand = { kind: "execute", json: options.has("json"), params: {} };
  let allowed = ["json", "session", "request-id"];
  const exactWords = (count: number) => { if (words.length !== count) bad("位置参数不正确，请查看 ppilot remote --help。"); };
  const tab = () => { const value = requireOption("tab"); if (!/^(?:t?\d{1,10}|[A-Fa-f0-9]{32})$/.test(value)) bad("请使用观察到的标签页 ID。"); return /^\d+$/.test(value) ? Number(value) : value; };
  switch (words[0]) {
    case "devices": case "sessions": exactWords(1); parsed.kind = words[0]; allowed = ["json"]; break;
    case "connect":
      exactWords(2); parsed.kind = "connect"; parsed.deviceId = words[1]; allowed = ["json", "lease-seconds"];
      parsed.leaseSeconds = get("lease-seconds") === undefined ? 300 : Number(get("lease-seconds"));
      if (!Number.isInteger(parsed.leaseSeconds) || parsed.leaseSeconds < 60 || parsed.leaseSeconds > 1800) bad("租约需要 60 到 1800 秒的整数。");
      break;
    case "disconnect": exactWords(1); parsed.kind = "disconnect"; allowed = ["json", "session"]; break;
    case "status": case "profiles": case "apps": case "windows": exactWords(1); parsed.operation = words[0]; break;
    case "profile": {
      exactWords(2); const command = words[1]; parsed.operation = "profile"; parsed.params.command = command;
      if (!["get", "create", "rename", "start", "stop", "delete", "configure"].includes(command)) bad("不支持这个 Profile 命令。");
      allowed.push(command === "create" ? "name" : "profile");
      if (command !== "create") parsed.params.profileId = requireOption("profile");
      if (command === "create" || command === "rename") { allowed.push("name"); parsed.params.name = requireOption("name"); }
      if (command === "delete") { allowed.push("yes"); if (!options.has("yes")) bad("删除目标 Profile 需要明确指定 --yes。"); }
      if (command === "configure") { allowed.push("hide-automation"); const value = requireOption("hide-automation"); if (!["on", "off"].includes(value)) bad("--hide-automation 需要 on 或 off。"); parsed.params.hideAutomation = value === "on"; }
      break;
    }
    case "browser": {
      exactWords(2); const verb = words[1];
      if (!["open", "observe", "tabs", "close", "handoff", "resume", "navigate", "tab-close", "action"].includes(verb)) bad("不支持这个浏览器命令。");
      parsed.operation = "browser." + verb.replace("-", "_");
      if (verb === "open") {
        allowed.push("profile", "tab", "new-tab"); parsed.params.profileId = requireOption("profile");
        if (options.has("tab") && options.has("new-tab")) bad("--tab 和 --new-tab 只能选一个。");
        if (options.has("tab")) parsed.params.tabId = tab();
        if (options.has("new-tab")) parsed.params.newTab = true;
      } else if (verb === "tabs" && options.has("profile")) { allowed.push("profile"); parsed.params.profileId = get("profile"); }
      else { allowed.push("browser"); parsed.params.browserId = requireOption("browser"); }
      if (verb === "navigate") {
        allowed.push("url", "tab", "new-tab");
        if (options.has("tab")) { if (options.has("url") || options.has("new-tab")) bad("选择标签页时不能同时打开 URL。"); parsed.params.tabId = tab(); }
        else { parsed.params.url = requireOption("url"); if (options.has("new-tab")) parsed.params.newTab = true; }
      }
      if (verb === "tab-close") { allowed.push("tab"); parsed.params.tabId = tab(); }
      if (verb === "action") allowed.push("params", "params-file", "params-stdin");
      if (verb === 'action' || verb === 'navigate') allowed.push('no-observe');
      break;
    }
    case "window":
      exactWords(2); if (!["observe", "screenshot", "action"].includes(words[1])) bad("不支持这个窗口命令。");
      parsed.operation = "window." + words[1];
      if (words[1] === "action") allowed.push("params", "params-file", "params-stdin", "no-observe");
      else { allowed.push("window", "output"); parsed.params.windowId = requireOption("window"); parsed.output = get("output"); if (parsed.output) parsed.params.screenshot = true; }
      break;
    default: bad("请选择 remote 命令，运行 ppilot remote --help 查看用法。");
  }
  for (const key of options.keys()) if (!allowed.includes(key)) bad(`当前命令不支持 --${key}。`);
  if (parsed.kind === "execute" || parsed.kind === "disconnect") {
    parsed.session = requireOption("session"); if (!/^[a-f0-9]{32}$/.test(parsed.session)) bad("会话 ID 必须来自 connect 返回值。");
  }
  if (parsed.operation?.endsWith(".action")) {
    const sources = Number(options.has("params")) + Number(options.has("params-file")) + Number(options.has("params-stdin"));
    if (sources !== 1) bad("请选择且仅选择一种动作 JSON 输入：--params、--params-file 或 --params-stdin。");
    parsed.paramsInline = get("params"); parsed.paramsFile = get("params-file"); parsed.paramsStdin = options.has("params-stdin");
  }
  parsed.requestId = get("request-id");
  parsed.observeAfter = !options.has('no-observe');
  if (parsed.requestId && !/^[a-f0-9]{32}$/.test(parsed.requestId)) bad("--request-id 需要 32 位十六进制值。");
  return parsed;
}

async function readAction(command: RemoteCommand, input: Readable) {
  let text: string;
  if (command.paramsInline !== undefined) {
    if (Buffer.byteLength(command.paramsInline, "utf8") > 49152) throw remoteError("REMOTE_INVALID_ARGUMENTS", "动作参数需要小于 48 KiB。");
    text = command.paramsInline;
  } else if (command.paramsFile) {
    const stat = await fs.stat(command.paramsFile);
    if (!stat.isFile() || stat.size > 49152) throw remoteError("REMOTE_INVALID_ARGUMENTS", "动作文件需要小于 48 KiB。");
    text = await fs.readFile(command.paramsFile, "utf8");
  } else {
    const chunks: Buffer[] = []; let size = 0;
    for await (const value of input) { const chunk = Buffer.from(value); size += chunk.length; if (size > 49152) throw remoteError("REMOTE_INVALID_ARGUMENTS"); chunks.push(chunk); }
    text = Buffer.concat(chunks).toString("utf8");
  }
  let value: any;
  try { value = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw remoteError("REMOTE_INVALID_ARGUMENTS", "动作必须是 UTF-8 JSON 对象。"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw remoteError("REMOTE_INVALID_ARGUMENTS");
  if (command.operation === "browser.action") command.params.action = value;
  else command.params = value;
}

async function saveImages(value: any, command: RemoteCommand, home: string): Promise<any> {
  if (!value || typeof value !== "object") return value;
  if (typeof value.data === "string" && ["image/jpeg", "image/png"].includes(value.mimeType)) {
    const output = command.output ? path.resolve(command.output) : path.join(home, ".profilepilot", "remote", "artifacts", command.session!, `${randomUUID()}.${value.mimeType === "image/png" ? "png" : "jpg"}`);
    if (!command.output) await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
    await fs.writeFile(output, Buffer.from(value.data, "base64"), { mode: 0o600, flag: "wx" });
    const { data: _bytes, ...metadata } = value; return { ...metadata, path: output };
  }
  if (Array.isArray(value)) return Promise.all(value.map(item => saveImages(item, command, home)));
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = await saveImages(item, command, home);
  return result;
}

function nestedFailure(value: any): number {
  if (!value || typeof value !== "object") return 0;
  if (value.ok === false) return /UNKNOWN|STALE|STOPPED|ENDED|CONTROL|SESSION/.test(String(value.code || value.error?.code || '')) ? 75 : 1;
  if (Number.isInteger(value.exitCode) && (value.exitCode !== 0 || value.data?.ok === false)) return value.exitCode === 75 ? 75 : 1;
  return Math.max(nestedFailure(value.data), nestedFailure(value.result));
}

/** Only unwrap transport envelopes, never search arbitrary page nodes for metadata. */
export function remotePayload(value: any): any {
  for (let i = 0; i < 8 && value && typeof value === 'object'; i++) {
    if (value.actionOutcome || value.observationStatus || value.observation || value.version || value.snapshot || value.nodes || value.elements || value.tree || value.image || value.executed) return value;
    const next = value.data ?? value.result;
    if (!next || typeof next !== 'object') break;
    value = next;
  }
  return value;
}
export async function remoteActionFeedback(command: RemoteCommand, result: any, call: (message: Record<string, unknown>) => Promise<any>): Promise<any> {
  if (command.observeAfter === false || !['browser.action', 'browser.navigate', 'window.action'].includes(command.operation || '') || nestedFailure(result)) return result;
  const payload = remotePayload(result);
  if (payload?.actionOutcome && payload.actionOutcome !== 'completed' || payload?.executed === false) return result;
  const receipt = { ...payload, ...(result.requestId ? { requestId: result.requestId } : {}), ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}) };
  // A newer remote browser already observes in its own queue. Preserve its
  // receipt (including unavailable observations) without waiting/reading twice.
  if (payload?.actionOutcome === 'completed' && ['available', 'unavailable'].includes(payload.observationStatus))
    return receipt;
  if (payload?.executed === true && payload.observation && !payload.requiresObservation)
    return { ...receipt, actionOutcome: 'completed', observationStatus: 'available', nextStep: 'use-observation' };
  const feedback = await observeAfterAction({ invalidate: () => {}, errorCode: 'REMOTE_OBSERVATION_FAILED',
    observe: async () => {
      const browser = command.operation!.startsWith('browser.');
      const id = browser ? command.params.browserId : command.params.windowId;
      if (typeof id !== 'string' || !id) throw remoteError('REMOTE_OBSERVATION_TARGET_REQUIRED');
      const observed = await call({ method: 'execute', params: { session: command.session,
        operation: browser ? 'browser.observe' : 'window.observe', params: browser ? { browserId: id } : { windowId: id },
        requestId: randomUUID().replaceAll('-', '') } });
      if (nestedFailure(observed)) throw remoteError('REMOTE_OBSERVATION_UNAVAILABLE');
      const observation = remotePayload(observed);
      if (!observation || typeof observation !== 'object' || observation.ok === false ||
        !['version', 'snapshot', 'nodes', 'elements', 'tree', 'image'].some(key => observation[key] !== undefined)) throw remoteError('REMOTE_OBSERVATION_INVALID');
      return observation;
    }
  });
  return { ...receipt, ...feedback };
}

export async function saveRemoteFeedbackImages(result: any, command: RemoteCommand, home: string): Promise<any> {
  try { return await saveImages(result, command, home); }
  catch (error) {
    if (result?.actionOutcome !== 'completed') throw error;
    // Never print binary data from a failed save, or turn confirmed input into
    // an input failure that callers might retry.
    const stripImages = (value: any): any => {
      if (!value || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(stripImages);
      return Object.fromEntries(Object.entries(value).filter(([key]) => !(key === 'data' && String(value.mimeType).startsWith('image/'))).map(([key, item]) => [key, stripImages(item)]));
    };
    return { ...stripImages(result), observation: undefined, observationStatus: 'unavailable', nextStep: 'observe-or-check-control',
      observationError: { code: 'REMOTE_OBSERVATION_WRITE_FAILED', message: '动作已执行，但操作后的截图未保存。请重新观察，不要重复动作。' } };
  }
}

export async function runRemoteCli(args: string[], io: Io = process, runtime: RemoteCliRuntime = {}): Promise<number> {
  if (['schema', 'capabilities'].includes(args[0]) || (args[0] && Object.hasOwn(remoteCommands, args[0]) && (args.includes('--help') || args.includes('-h'))) || (args[0] === 'help' && args[1])) {
    try {
      if (handleControlCliDiscovery('remote', args, remoteCommands, io as unknown as Pick<NodeJS.Process, 'stdout' | 'stderr'>)) return 0;
    } catch (error) {
      io.stdout.write(JSON.stringify({ ok: false, code: 'REMOTE_INVALID_ARGUMENTS', message: error instanceof Error ? error.message : String(error), recovery: controlRecovery('REMOTE_INVALID_ARGUMENTS'), guidance: commandGuidance('remote', args[1] || args[0], remoteCommands) }, null, 2) + "\n");
      return 2;
    }
  }
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") { io.stdout.write(remoteCliHelp()); return 0; }
  if (isSilentSubcommand(args[0])) return runRemoteSilentCli(args, io, runtime);
  const home = runtime.homeDir || resolveProfilePilotHomeDir(undefined, runtime.env), store = new RemoteSessionStore(home, runtime.env), connection = new RemoteControlConnection(runtime.env);
  let command: RemoteCommand | undefined, saved: RemoteSession | undefined;
  const write = (value: unknown) => io.stdout.write(JSON.stringify(value, null, command?.json ? undefined : 2) + "\n");
  try {
    command = parseRemoteCliArgs(args);
    if (command.kind === "sessions") { write({ ok: true, ...await store.list() }); return 0; }
    if (command.operation?.endsWith(".action")) await readAction(command, runtime.stdin || process.stdin);
    if (command.kind === "execute") command.requestId ||= randomUUID().replaceAll("-", "");
    if (command.session) saved = await store.read(command.session);
    await connection.start(saved);
    let result: any;
    if (command.kind === "devices") result = await connection.call({ method: "devices" });
    else if (command.kind === "connect") {
      result = await connection.call({ method: "connect", params: { deviceId: command.deviceId, leaseSeconds: command.leaseSeconds } });
      const { leaseToken, ...visible } = result;
      if (!/^[a-f0-9]{64}$/.test(leaseToken) || !/^[a-f0-9]{32}$/.test(result.session)) throw remoteError("REMOTE_INVALID_RESPONSE");
      saved = { session: result.session, leaseToken, deviceId: result.deviceId, name: result.name, expiresAt: result.expiresAt, leaseSeconds: result.leaseSeconds };
      try { await store.save(saved); } catch (error) { await connection.call({ method: "disconnect", params: { session: saved.session } }).catch(() => {}); throw error; }
      result = visible;
    } else if (command.kind === "disconnect") {
      result = await connection.call({ method: "disconnect", params: { session: command.session } }); await store.remove(command.session!);
    } else {
      result = await connection.call({ method: "execute", params: { session: command.session, operation: command.operation, params: command.params, requestId: command.requestId } });
      if (saved && Number.isFinite(result.expiresAt)) { saved.expiresAt = result.expiresAt; await store.save(saved); }
      result = await remoteActionFeedback(command, result, message => connection.call(message));
    }
    const failed = nestedFailure(result); result = await saveRemoteFeedbackImages(result, command, home);
    write({ ok: failed === 0, ...result }); return failed;
  } catch (cause) {
    const error = cause as Error & { code?: string; requestId?: string };
    if (command?.session && error.code === "AUTOMATION_CLI_SESSION_ENDED") await store.remove(command.session).catch(() => {});
    const code = error.code || "REMOTE_FAILED";
    write({ ok: false, code, message: error.message, requestId: error.requestId || command?.requestId, recovery: controlRecovery(code), ...(code === "REMOTE_INVALID_ARGUMENTS" ? { guidance: commandGuidance('remote', args[0], remoteCommands) } : {}) });
    if (error.code === "REMOTE_INVALID_ARGUMENTS" || error instanceof SyntaxError) return 2;
    if (["REMOTE_APP_NOT_RUNNING", "REMOTE_UPDATE_REQUIRED", "REMOTE_PLATFORM_UNAVAILABLE", "SANDBOX_SOCKET_EPERM"].includes(error.code || "")) return 69;
    if (/UNKNOWN|STALE|STOPPED|ENDED|UNPAIRED|ROUTE_CHANGED|CONTROL_BUSY|SESSION_NOT_FOUND|OBSERVATION/.test(error.code || "")) return 75;
    return 1;
  } finally { connection.close(); }
}
