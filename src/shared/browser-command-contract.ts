import { browserContract } from "./browser-contract";
import { browserActOperationContract } from "./browser-act-contract";

export type BrowserConnection = "extension" | "gateway";
interface CommandContract { usage: string; description: string; input?: unknown; example?: string; note?: string; }
const lifecycle = Object.fromEntries(["status", "handoff", "resume", "complete", "release"].map(command => [command, {
  usage: command, description: command === "status" ? "读取连接、任务和控制权。" : "保持原任务会话；resume 必须由用户明确交还控制后调用。"
}])) as Record<string, CommandContract>;
const common: Record<string, CommandContract> = {
  default: { usage: "default [--json]", description: "读取浏览器页面保存的默认 Profile；不会启动应用或授予控制权限。", note: "用户本次指定的目标和已有任务会话优先；默认目标不可用时停止，不选择其他 Profile。" },
  ...lifecycle,
  schema: { usage: "schema [COMMAND]", description: "本地输出当前连接的命令契约；不会连接或操作浏览器。" },
  capabilities: { usage: "capabilities [COMMAND]", description: "本地输出当前连接的能力契约；实际准备状态请运行 doctor。" },
  observe: { usage: "observe [--delta|--diff] [--root CSS|@ref] [--output|--out PNG_PATH] [--allow-activate]", description: "读取当前页面（或指定 --root 子树）及 version/ref；unnamed/重复控件自动附带 disambiguation hint，--delta/--diff 返回相对上次 observationVersion 的增量差异或 unchanged。", input: browserContract.operations.observe, note: "可选截图默认后台安全抓图不抢焦点；失败时检查 partialResult / availability，不得使用旧图片。" },
  action: { usage: "action [--delta|--diff] --params-file ACTION.json | action [--delta|--diff] --params-stdin", description: "使用最近观察的 version/ref 操作；不会自动重放，--delta/--diff 可让动作后观察返回增量差异。", input: browserContract.operations.action, example: '{"kind":"click","version":"FROM_OBSERVE","ref":"e1"}' },
  act: { usage: "act [--delta|--diff] --params-file ACT.json | act [--delta|--diff] --params-stdin", description: "带 observationVersion / snapshotGeneration 与可见性门控的操作；仅在确认未执行的前置失败时最多执行一次有界重定位，未知结果绝不重放，--delta/--diff 可让动作后观察返回增量差异。", input: browserActOperationContract, example: '{"kind":"click","observationVersion":"FROM_OBSERVE","ref":"e1"}' },
  open: { usage: "open URL", description: "在当前任务页打开 HTTP/HTTPS、chrome-extension:// 或 chrome:// 地址。" },
  "fill-secret": {
    usage: "fill-secret REF --secret ALIAS [--totp] [--clear] [--submit]",
    description: "在本地浏览器服务内部解析凭据保险箱别名（或即时生成 RFC6238 TOTP），通过真实键盘事件注入目标输入框并返回脱敏回执；明文绝不经过 CLI 输出或模型上下文。",
    input: { ref: "元素引用（如 e4 / @e4）或 CSS 选择器", secret: "ppilot vault 别名", totp: "可选布尔值，强制按 TOTP 动态生成验证码", clear: "可选布尔值，输入前全选清空", submit: "可选布尔值，输入后按 Enter 提交" },
    example: "fill-secret '@e4' --secret github-pwd --clear --submit",
    note: "仅允许使用 ppilot vault 中已保存的别名；禁止传递明文 --value。回执仅包含 redacted:true 与 lengthClass，绝不回显凭据内容或精确长度。"
  },
  doctor: { usage: "doctor", description: "只读检查当前路由的连接、控制准备状态、DevToolsActivePort / macOS TCC 权限状态与高风控 OAuth 路由建议。", note: "扩展连接返回 connectionDiagnostics 历史证据、devToolsActivePort（区分 DevToolsActivePort 缺失与 macOS TCC EPERM/EACCES）和 routingHints.highRiskOAuth。" },
  readiness: { usage: "readiness", description: "只读检查当前路由的连接与控制准备状态。", note: "扩展离线或尚未上报时，版本与能力尚无法确认；不据此判定需要更新。" },
  cdp: { usage: "cdp METHOD --params-file PARAMS.json [--allow-activate]", description: "在已授权的目标内执行 CDP；服务端 --strict-background 默认拦截未授权的 Page.bringToFront / Target.activateTarget，确需激活时显式传入 --allow-activate。", note: "不确定写操作结果时检查状态，不重放。" }
};
const extension: Record<string, CommandContract> = {
  ...common,
  install: { usage: "install [--json]", description: "macOS：为本机 Chrome Default 准备并打开持久安装，等待 Chrome 记录安装且扩展在线。首次加载及配对由用户确认。" },
  tabs: { usage: "tabs | tabs cleanup [--close-created-tabs] [--ungroup]", description: "只读列出当前 Profile 已有标签页（不受其他 session 占锁阻塞）；tabs cleanup 清理孤儿已完成/已取消/执行异常/已暂停任务标签组。" },
  "tabs.cleanup": { usage: "tabs cleanup [--close-created-tabs] [--ungroup]", description: "回收不再属于任何活跃会话的已完成/已取消/执行异常/已暂停任务标签组，并触发过期僵尸会话回收；默认解散标签组，--close-created-tabs 同时关闭由 ProfilePilot 创建的孤儿标签页。", input: { closeCreatedTabs: "可选布尔值，关闭孤儿自建标签页", ungroup: "可选布尔值，解散剩余孤儿任务标签组（默认 true）" } },
  claim: { usage: "claim [--tab ID | --new-tab | --new-window [--window-width W --window-height H]] [--ttl DURATION] [--strict-background|--no-strict-background] [--controller NAME] [--task TEXT]", description: "为本次任务取得所选 Profile 指定标签页、新建标签页或后台独立窗口的控制权；--ttl 支持秒数或 30s/5m/1h，闲置超时后自动回收会话锁；默认开启服务端 --strict-background 护栏拦截未授权切焦/窗口激活。", note: "支持多会话在同一 Profile 并发使用不同标签页或独立窗口（--new-window 后台创建不抢焦点）；同一标签页已被占用或 Profile 处于用户接管状态时停止，不得换 Profile 绕过。" },
  newTab: { usage: "newTab [URL]", description: "在当前任务中创建标签页，可指定 HTTP/HTTPS、chrome-extension:// 或 chrome:// 地址。" },
  closeTab: { usage: "closeTab --tab TAB_ID | closeTab TAB_ID", description: "关闭当前任务已授权的标签页；若关闭当前页且还有其他授权页，自动切回上一授权页。", input: { tabId: "正整数标签页编号" } },
  complete: { usage: "complete [--close-created-tabs] [--ungroup]", description: "完成并释放当前任务会话；--close-created-tabs 关闭本任务新建的临时标签页并清理空组，--ungroup 解散本任务标签组。", input: { closeCreatedTabs: "可选布尔值", ungroup: "可选布尔值" } },
  release: { usage: "release [--close-created-tabs] [--ungroup]", description: "取消并释放当前任务会话；可选 --close-created-tabs 或 --ungroup 清理临时标签页与标签组。", input: { closeCreatedTabs: "可选布尔值", ungroup: "可选布尔值" } },
  switch: { usage: "switch TAB_ID", description: "切换到实际 tabs 返回的标签页编号。" },
  read: { usage: "read --params-file READ.json", description: "按 frame、文本查询和分页读取页面。", input: { frameId: "可选，使用观察返回的 frame id", query: "可选文本", cursor: "可选当前分页游标", limit: "可选控件条数", textLimit: "可选文本长度" } },
  click: { usage: "click REF [--version VER]", description: "快捷点击当前观察到的元素引用（复用 action {kind:'click'} 协议，自动使用最近 observe 的 version）。", example: "click e1" },
  fill: { usage: "fill REF TEXT [--version VER]", description: "快捷向当前观察到的输入框元素填充文本（复用 action {kind:'fill'} 协议，允许空字符串）。", example: "fill e2 'hello'" },
  screenshot: { usage: "screenshot [PNG_PATH] [--output|--out PNG_PATH] [--allow-activate] [--selector CSS] [--container CSS] [--context-padding PX] [--redline SPEC] [--redline-spec-file FILE] [--redline-title TEXT]", description: "保存当前标签页安全截图（支持元素裁剪、上下文留白与 Figma Dev Mode 风格 DOM 红线标注）；独立截图不授权坐标操作。", note: "内置并发抓图互斥、后台冷却保护与休眠/零尺寸/后台长图防崩校验；--redline 基于真实 getBoundingClientRect/getComputedStyle 绘制 CSP 安全 Shadow DOM 标注并在截图后自动清理；--allow-activate 仅在明确授权时经焦点互斥锁短暂切焦并立即恢复。" },
  network: { usage: "network [requests] [--filter URL] [--match GLOB] [--type fetch,xhr] [--method POST] [--status 4xx] [--failed] [--include-headers] [--include-body] [--full] [--capture-bodies] | network request ID | network clear | network har start|stop [PATH]", description: "按 URL/glob 过滤抓取当前标签页网络请求，--include-headers/--include-body/--full 输出状态码、请求/响应体与 x-tt-logid 等响应头。" },
  route: { usage: "route [--match GLOB|GLOB] [--req-headers JSON] [--req-header 'K: V'] [--delay MS] [--status CODE] [--body JSON] [--content-type TYPE] [--headers JSON] [--type TYPES] [--abort] | route list | route clear [GLOB|--id ID]", description: "基于 CDP Fetch 对当前标签页按域名/URL 规则注入请求头（--req-headers/--req-header，严格作用域不污染第三方域）、慢网延迟（--delay）、错态 mock（--status/--body）或断网（--abort），route clear 清除规则。", example: "route --match '*://*.example.internal/*' --req-headers '{\"x-use-ppe\":\"1\",\"x-tt-env\":\"test-lane\"}'" },
  wait: {
    usage: "wait --settled [--quiet-ms MS] [--max-ms MS] | wait SELECTOR [--visible|--state attached|detached|visible|hidden] [--timeout MS] | wait MS | wait --text TEXT | wait --url PATTERN | wait --fn JS",
    description: "执行事件驱动有界 settled 等待（监听 DOM 变更、动作触发的 fetch/XHR 与滚动稳定，自动忽略长定时心跳/SSE/WebSocket），或等待元素可见/存在、文本、URL、JS 条件满足。",
    input: {
      settled: "布尔值，启用事件驱动有界等待（默认 quietMs=120ms，maxWaitMs=2000ms）",
      quietMs: "静默窗口毫秒数（20–5000，默认 120）",
      maxWaitMs: "最大等待上限毫秒数（50–30000，默认 2000）",
      selector: "CSS 选择器（独立 wait 默认 --state visible；batch 中支持 visible: true 或 state）",
      visible: "布尔值，等价于 state: 'visible'",
      state: "attached | detached | visible | hidden",
      ms: "等待毫秒数（0–30000）",
      text: "等待页面可见文本包含指定字符串",
      url: "等待 URL 匹配模式",
      fn: "等待自定义 JS 表达式返回真值"
    },
    example: "wait --settled --quiet-ms 120 --max-ms 2000"
  },
  batch: { usage: "batch [--file PATH|--steps JSON|--stdin|PATH_OR_JSON] [--bail|--continue-on-error]", description: "单次进程调用按序执行 JSON/YAML 动作序列（open/wait/observe/click/fill/press/scroll/screenshot/assert/route/network/eval），其中 wait 支持 settled:true 与 selector + visible:true / state；返回每步结果与 console/network 摘要。" },
  assert: { usage: "assert [--no-console-errors] [--no-page-errors] [--no-network-errors] [--no-horizontal-overflow] [--overflow-tolerance PX] [--text STR] [--not-text STR] [--selector CSS] [--visible] [--url PAT] [--title STR]", description: "一键执行 E2E 页面与调试硬断言；任一断言失败返回非零退出码与结构化失败原因。" },
  record: { usage: "record start|stop|status|run [PATH] [--output|--out PATH] [--format mp4|webm|gif|frames] [--fps N] [--quality standard|hd|N] [--click-feedback|--no-click-feedback] [--max-width W] [--max-height H] [--max-duration SEC] [--cursor] [--ripple] [--gif [GIF_PATH]] [--crisp] [--file PATH|--steps JSON|--stdin] [--bail|--continue-on-error]", description: "基于目标标签页 CDP Screencast 的高清无打码隔离录屏（绝不录到用户其他桌面窗口）；支持一键编排录制 record run（start->steps->encode->cleanup 全链路结构化回执）、HD 高清预设（--quality hd）、高对比点击视觉反馈（--click-feedback）、平滑鼠标轨迹（--cursor）、点击波纹（--ripple）与伴随紧凑 GIF（--gif）。" },
  pointer: { usage: "pointer --params-file POINTER.json", description: "使用带稳定截图的最近 observe version 执行坐标操作。", input: { kind: "click | hover", version: "FROM_OBSERVE", x: "number", y: "number" } },
  "wait-control": { usage: "wait-control [--timeout MILLISECONDS]", description: "等待原任务的控制状态变化；不会自动 resume。" }
};
const gateway: Record<string, CommandContract> = {
  ...common,
  cdp: { usage: "cdp call METHOD [--target TARGET_ID] [--params JSON | --params-stdin]", description: "在当前授权 Gateway 目标内执行受限 CDP。", note: "运行 cdp capabilities 查看允许的协议域；不确定写操作结果时检查状态，不重放。" },
  snapshot: { usage: "snapshot [-i] [-c] [--delta|--diff] [-d DEPTH] [-s SELECTOR] [--root CSS|@ref]", description: "读取当前目标的结构化元素引用；-i 保留含可交互后代的地标/容器结构，--delta/--diff 返回与上一次快照的紧凑差异，--root 限定子树范围。" },
  screenshot: { usage: "screenshot [PNG_PATH] [--output|--out PNG_PATH] [--full] [--annotate] [--selector CSS|@ref] [--container CSS|@ref] [--context-padding PX] [--redline SPEC] [--redline-spec-file FILE] [--redline-title TEXT]", description: "保存当前页面截图；支持 --annotate 引用标注、元素裁剪+留白（--selector/--container/--context-padding）与基于真实 DOM 的 Figma 风格红线测量标注（--redline），截图后自动清理覆盖层。" },
  record: {
    usage: "record start|stop|status|run [PATH] [--output|--out PATH] [--format mp4|webm|gif|frames] [--fps N] [--quality standard|hd|N] [--click-feedback|--no-click-feedback] [--max-width W] [--max-height H] [--max-duration SEC] [--cursor] [--ripple] [--gif [GIF_PATH]] [--crisp] [--file PATH|--steps JSON|--stdin] [--bail|--continue-on-error]",
    description: "基于目标标签页 CDP Screencast 的高清无打码隔离录屏；支持一键编排录制 record run（自动 start->steps->encode->cleanup 并输出含 sourceFrameCount/outputDurationMs/outputPath/cleanup 的结构化回执）、HD 高清预设（--quality hd）、高对比点击视觉反馈（--click-feedback）、平滑鼠标轨迹（--cursor）与可选紧凑 GIF（--gif）。",
    input: { action: "start | stop | status | run", format: "mp4 | webm | gif | frames", quality: "standard | hd | 10..100", fps: "1–30", clickFeedback: "boolean", cursor: "boolean", ripple: "boolean", gif: "boolean | path", crisp: "boolean" }
  },
  read: {
    usage: "read [--query TEXT] [--cursor N] [--limit N] [--text-limit N] | read --params-file READ.json",
    description: "按查询条件、控件分页与文本上限读取当前授权页面或 frame。",
    input: { query: "可选过滤关键词", cursor: "可选分页起始游标（整数）", limit: "可选控件条数上限（默认 50）", textLimit: "可选正文字符数上限（默认 16000）" }
  },
  pointer: {
    usage: "pointer <click|dblclick|move|down|up|wheel|drag> X Y [END_X END_Y] | pointer --params-file POINTER.json",
    description: "在当前授权页面按视口坐标执行指针动作。",
    input: { kind: "click | dblclick | move | down | up | wheel | drag", x: "number", y: "number", toX: "number (drag)", toY: "number (drag)", deltaX: "number (wheel)", deltaY: "number (wheel)", button: "left | right | middle (optional)" }
  },
  dialog: {
    usage: "dialog [status] | dialog accept [PROMPT_TEXT] | dialog dismiss",
    description: "查看最近/挂起的原生 JS 弹窗（alert/confirm/prompt/beforeunload），或显式接受/关闭挂起弹窗。",
    input: { action: "status | accept | dismiss", promptText: "可选 prompt 输入文本" }
  },
  network: {
    usage: "network requests [--filter URL --match GLOB --type fetch,xhr --method POST --status 4xx --failed --include-headers --include-body --full --since N --limit N] | network request ID [--offset N --text-limit N --no-body] | network clear | network route URL [--req-headers JSON --req-header 'K: V' --delay MS --abort|--body TEXT --status CODE] | network unroute [URL] | network routes | network har start|stop [PATH]",
    description: "在当前授权目标内查询网络请求、录制 HAR 或设置域名级请求头/拦截规则。",
    input: { action: "requests | request | clear | route | unroute | routes | har" }
  },
  route: {
    usage: "route [--match GLOB|GLOB] [--req-headers JSON] [--req-header 'K: V'] [--delay MS] [--status CODE] [--body JSON] [--content-type TYPE] [--headers JSON] [--type TYPES] [--abort] | route list | route clear [GLOB|--id ID]",
    description: "在当前授权目标内按 URL/域名规则注入请求头（不泄漏到未匹配第三方域）、慢网延迟、错态 mock 或断网规则。",
    input: { match: "URL glob 模式", reqHeaders: "可选请求头 JSON 对象（仅注入匹配域名，保留原有请求头）", delayMs: "可选延迟毫秒数", status: "可选 HTTP 状态码", body: "可选响应体文本/JSON", abort: "可选布尔值" }
  },
  assert: {
    usage: "assert [--no-console-errors] [--no-page-errors] [--no-network-errors] [--no-horizontal-overflow] [--text STR] [--not-text STR] [--selector CSS] [--url PAT] [--title STR]",
    description: "在当前授权目标执行一键 E2E 断言；失败时返回非零退出码与结构化原因。"
  },
  wait: {
    usage: "wait --settled [--quiet-ms MS] [--max-ms MS] | wait SELECTOR [--state attached|detached|visible|hidden] | wait MS | wait --text TEXT | wait --url PATTERN | wait --load load|domcontentloaded|networkidle | wait --fn JS",
    description: "执行事件驱动有界 settled 等待（监听 DOM 变更、动作触发的 fetch/XHR 与滚动稳定，忽略长定时心跳/SSE/WebSocket），或等待元素状态、毫秒数、可见文本、URL 模式、页面加载状态或自定义 JS 条件满足。",
    input: {
      settled: "布尔开关，启用事件驱动有界 settled 等待（默认 quietMs=120ms，maxWaitMs=2000ms）",
      quietMs: "静默窗口毫秒数（20–5000，默认 120）",
      maxWaitMs: "最大等待上限毫秒数（50–30000，默认 2000）",
      selector: "CSS 选择器或 @ref（默认 --state visible）",
      state: "attached | detached | visible | hidden",
      ms: "等待毫秒数（上限 300000）",
      text: "等待匹配文本可见",
      url: "等待 URL 匹配模式",
      load: "load | domcontentloaded | networkidle",
      fn: "等待自定义 JS 表达式返回真值"
    },
    example: "wait --settled --quiet-ms 120 --max-ms 2000",
    note: "超时时间由命令前全局参数 --timeout MS 控制（默认 15000ms）；Extension 与 Gateway 双通道均支持独立 wait --settled。"
  },
  batch: {
    usage: "batch --stdin [--bail] [--observe-each] | batch [--bail] [--observe-each] \"COMMAND\"...",
    description: "单次进程调用按序执行命令数组（如 [[\"wait\",\"[data-testid=report]\",\"--state\",\"visible\"],[\"wait\",\"--text\",\"打分详情\"],[\"observe\"]]），返回 {results, failed}；任一步失败时整体退出码非零。",
    input: {
      stdin: "JSON 二维字符串数组（1–100 条命令）；不接受 Extension 的对象数组格式",
      commands: "可选位置命令字符串列表",
      bail: "可选布尔开关，遇首错立即中止",
      observeEach: "可选布尔开关，每步后均返回观察"
    },
    example: "--json batch --stdin --bail <<< '[[\"wait\",\"[data-testid=report]\",\"--state\",\"visible\"],[\"wait\",\"--text\",\"打分详情\"],[\"observe\"]]'",
    note: "Gateway batch 返回 {success, data:{results:[{command,success,data|error}], failed:boolean}}（与 Extension 的 steps[].ok 和数值 result.failed 不同）；不得切换连接/会话或嵌套 batch。"
  },
  debug: {
    usage: "debug [start|status|stop] [--domains Network,Runtime,Log,Performance]",
    description: "管理当前授权标签页的调试采集生命周期（暂停/切换时自动解除 Fetch 与新 iframe 断点拦截）。",
    input: { action: "start | status | stop", domains: "Network | Runtime | Log | Performance" }
  },
  profiler: {
    usage: "profiler start | profiler stop [PATH]",
    description: "采集当前授权目标的 CDP 性能火焰图 JSON（与 trace 性能采集同源）。",
    input: { action: "start | stop", path: "可选输出文件路径" }
  },
  console: {
    usage: "console [--filter TEXT] [--level LEVEL] [--since CURSOR] [--limit N] [--details] [--clear]",
    description: "分页读取当前授权目标的控制台日志。",
    input: { filter: "可选文本过滤", level: "可选日志级别", since: "可选增量游标", limit: "可选条数上限", clear: "boolean" }
  },
  errors: {
    usage: "errors [--filter TEXT] [--since CURSOR] [--limit N] [--clear]",
    description: "分页读取当前授权目标的未捕获异常与错误日志。",
    input: { filter: "可选文本过滤", since: "可选增量游标", limit: "可选条数上限", clear: "boolean" }
  },
  trace: {
    usage: "trace start | trace stop [ZIP_PATH]",
    description: "录制或保存 Playwright/CDP 执行轨迹。",
    input: { action: "start | stop", path: "可选输出路径" }
  },
  tab: { usage: "tab list | tab new [URL] | tab close [ID] | tab ID", description: "管理当前授权连接中的标签页。" },
  get: { usage: "get text|html|value|count|box|styles SELECTOR | get attr SELECTOR ATTRIBUTE | get title|url", description: "读取当前目标的页面或元素属性。", example: "get attr '@e1' href" },
  click: { usage: "click SELECTOR [--new-tab]", description: "点击最近 snapshot 的引用或明确选择器。", example: "click '@e1'" },
  hover: { usage: "hover SELECTOR", description: "悬停于最近 snapshot 的引用或明确选择器。", example: "hover '@e1'" },
  fill: { usage: "fill SELECTOR TEXT", description: "替换输入框文本，允许空字符串。", example: "fill '@e1' '中文文本'" },
  eval: { usage: "eval JAVASCRIPT | eval --stdin", description: "在当前授权页面执行 JavaScript。" }
};
export const commandSchema: Record<BrowserConnection, Record<string, CommandContract>> = {
  extension,
  gateway
};
export function getCommandSchema(connection: BrowserConnection, command?: string): CommandContract | Record<string, CommandContract> | undefined {
  const table = commandSchema[connection];
  return command ? table[command] : table;
}
export function browserRouteCommands(connection: BrowserConnection): Record<string, CommandContract> { return commandSchema[connection]; }
export function browserCommandHelp(connection: BrowserConnection, command: string): string | undefined {
  const spec = browserRouteCommands(connection)[command];
  if (!spec) return;
  const prefix = command === "install" ? "ppilot browser" : connection === "extension" ? "ppilot browser --session TASK" : "ppilot browser --session TASK --cdp LOGICAL_PORT";
  return `${prefix} ${spec.usage}\n${spec.description}\n${spec.example ? `示例：${spec.example}\n` : ""}${spec.input ? `参数：${JSON.stringify(spec.input)}\n` : ""}${spec.note ? `${spec.note}\n` : ""}连接：${connection}。--json 可选。PowerShell 元素引用必须加引号，如 '@e1'。\n`;
}
export function extensionCommandHint(command: string): string | undefined {
  if (["get", "hover", "snapshot", "tab"].includes(command)) return `当前使用 extension 连接，${command} 是 Gateway 命令。保持当前连接，使用 observe/read 读取 fast.candidates（含 href），使用 action --params-file ACTION.json（或 click/fill 快捷命令）操作；运行 ppilot browser schema action 查看参数。`;
}
