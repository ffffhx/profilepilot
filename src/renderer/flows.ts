import {
  FLOW_EFFECTS,
  FLOW_HEAL_POLICIES,
  FLOW_IR_VERSION,
  FLOW_ON_ERROR_POLICIES,
  FLOW_ROUTES,
  FLOW_SCHEMA_VERSION_V1,
  FLOW_STATUSES,
  type CanaryPatch,
  type FlowCondition,
  type FlowDetailPayload,
  type FlowEffect,
  type FlowHealHistoryEntry,
  type FlowHealPolicy,
  type FlowIRv1,
  type FlowListSnapshot,
  type FlowLocator,
  type FlowOnErrorPolicy,
  type FlowRecordStatus,
  type FlowRoute,
  type FlowRunReceipt,
  type FlowRunResultPayload,
  type FlowRunStreamEvent,
  type FlowStatus,
  type FlowStep,
  type FlowStepOp,
  type FlowSummary
} from "../shared/flows";
import { workspaceIdentityBar, workspaceSwitcher, refreshWorkspaceSwitcher } from "./workspace-switcher";
import { onWorkspaceVisibilityChanged } from "./workspace-lifecycle";

type ConsoleTab = "run" | "vars" | "heal";
type InspectorMode = "none" | "step" | "meta";

interface StepLocation {
  parentIndex?: number;
  branch?: "then" | "else";
  index: number;
}

const ROUTE_LABELS: Record<FlowRoute, string> = {
  browser: "Browser",
  electron: "Electron",
  desktop: "Desktop",
  phone: "Phone",
  gpui: "GPUI",
  remote: "Remote"
};

const STATUS_LABELS: Record<FlowStatus, string> = {
  stable: "稳定",
  draft: "草稿",
  degraded: "已降级",
  archived: "已归档"
};

const EFFECT_LABELS: Record<FlowEffect, string> = {
  read: "只读",
  idempotent_write: "幂等写入",
  reversible_write: "可逆写入",
  irreversible_critical: "不可逆高危"
};

const RUN_STATUS_LABELS: Record<string, string> = {
  completed: "完成",
  dry_run: "演练通过",
  healed: "已自愈",
  paused_for_approval: "待审批放行",
  paused_user_takeover: "用户接管",
  reconcile_required: "需人工核查",
  skipped: "已跳过",
  failed: "失败"
};

const OP_KINDS = [
  "open",
  "click",
  "fill",
  "type",
  "select",
  "check",
  "uncheck",
  "hover",
  "focus",
  "invoke",
  "press",
  "scroll",
  "wait",
  "wait_for",
  "extract",
  "site",
  "sms.wait_code",
  "branch"
] as const;

const STEP_PRESETS: Array<{ id: string; label: string; create: (index: number) => FlowStep }> = [
  {
    id: "browser-open",
    label: "Browser · 打开页面 (open)",
    create: idx => ({
      id: `open_page_${idx}`,
      route: "browser",
      effect: "read",
      healPolicy: "read-only",
      intent: "打开目标网页",
      op: { kind: "open", url: "https://example.com" }
    })
  },
  {
    id: "browser-click",
    label: "Browser · 点击元素 (click)",
    create: idx => ({
      id: `click_btn_${idx}`,
      route: "browser",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "点击目标按钮",
      locator: { browser: { role: "button", name: "确认" } },
      op: { kind: "click" }
    })
  },
  {
    id: "browser-fill",
    label: "Browser · 填写输入 (fill)",
    create: idx => ({
      id: `fill_input_${idx}`,
      route: "browser",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "填写表单字段",
      locator: { browser: { role: "textbox", name: "输入框" } },
      op: { kind: "fill", value: "{{inputs.query}}", clearFirst: true }
    })
  },
  {
    id: "phone-sms",
    label: "Phone · 等待 SMS 验证码 (sms.wait_code)",
    create: idx => ({
      id: `wait_sms_${idx}`,
      route: "phone",
      effect: "read",
      healPolicy: "never",
      intent: "从已连接手机等待并提取短信验证码",
      op: {
        kind: "sms.wait_code",
        senderPattern: "验证码|Verify",
        timeoutSec: 60,
        codePattern: "(\\d{6})",
        bindSecretSlot: "sms_code"
      }
    })
  },
  {
    id: "desktop-invoke",
    label: "Desktop · 原生桌面控件操作",
    create: idx => ({
      id: `desktop_step_${idx}`,
      route: "desktop",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "操作本机桌面应用控件",
      locator: { desktop: { processName: "TargetApp", role: "Button", title: "导出" } },
      op: { kind: "invoke" }
    })
  },
  {
    id: "electron-click",
    label: "Electron · 本地 Electron 应用步骤",
    create: idx => ({
      id: `electron_step_${idx}`,
      route: "electron",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "点击 Electron 应用界面元素",
      locator: { electron: { role: "button", name: "同步" } },
      op: { kind: "click" }
    })
  },
  {
    id: "gpui-click",
    label: "GPUI · GPUI 调试桥元素操作",
    create: idx => ({
      id: `gpui_step_${idx}`,
      route: "gpui",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "触发 GPUI 窗口控件",
      locator: { gpui: { role: "button", name: "Run" } },
      op: { kind: "click" }
    })
  },
  {
    id: "remote-click",
    label: "Remote · 远端设备步骤",
    create: idx => ({
      id: `remote_step_${idx}`,
      route: "remote",
      effect: "idempotent_write",
      healPolicy: "read-only",
      intent: "执行远端浏览器/窗口操作",
      locator: { remote: { targetKind: "browser", role: "button", name: "提交" } },
      op: { kind: "click" }
    })
  },
  {
    id: "wait-for",
    label: "控制流 · 智能等待 (wait_for)",
    create: idx => ({
      id: `wait_ready_${idx}`,
      route: "browser",
      effect: "read",
      healPolicy: "read-only",
      intent: "等待页面状态或文本出现",
      op: { kind: "wait_for", timeoutMs: 8000, pollIntervalMs: 400, textAppears: "已完成" }
    })
  },
  {
    id: "extract-var",
    label: "数据 · 提取变量 (extract)",
    create: idx => ({
      id: `extract_val_${idx}`,
      route: "browser",
      effect: "read",
      healPolicy: "read-only",
      intent: "提取页面文本写入运行时变量",
      locator: { browser: { role: "status", name: "结果" } },
      op: { kind: "extract", as: `result_${idx}`, mode: "text" }
    })
  },
  {
    id: "branch-if-else",
    label: "控制流 · 条件分支 (if / else)",
    create: idx => ({
      id: `branch_${idx}`,
      route: "browser",
      effect: "read",
      healPolicy: "read-only",
      intent: "根据条件执行不同分支步骤",
      op: {
        kind: "branch",
        condition: { route: "browser", textAppears: "需要二次验证" },
        thenSteps: [
          {
            id: `branch_${idx}_then_1`,
            route: "phone",
            effect: "read",
            healPolicy: "never",
            intent: "等待手机短信验证码",
            op: { kind: "sms.wait_code", timeoutSec: 60, bindSecretSlot: "otp_code" }
          }
        ],
        elseSteps: [
          {
            id: `branch_${idx}_else_1`,
            route: "browser",
            effect: "read",
            healPolicy: "read-only",
            intent: "直接提取页面确认状态",
            op: { kind: "extract", as: "page_url", mode: "url" }
          }
        ]
      }
    })
  }
];

const api = window.flows;
const root = document.getElementById("flows")!;

interface FlowsUiState {
  snapshot: FlowListSnapshot | null;
  selectedName: string | null;
  viewingVersion: number | null;
  detail: FlowDetailPayload | null;
  draft: FlowIRv1 | null;
  dirty: boolean;
  search: string;
  routeFilter: "all" | FlowRoute;
  inspectorMode: InspectorMode;
  selectedStep: StepLocation | null;
  consoleTab: ConsoleTab;
  consoleCollapsed: boolean;
  healMode: "off" | "read-only";
  autoHealWriteBack: boolean;
  approveWrites: boolean;
  showTargets: boolean;
  targetOptions: {
    profile: string;
    cdpPort: string;
    device: string;
    windowId: string;
    gpuiTarget: string;
    remoteSession: string;
  };
  paramValues: Record<string, string>;
  running: boolean;
  liveRunId: string | null;
  liveStepStatus: Record<string, { status: string; durationMs?: number; healed?: boolean; message?: string }>;
  liveEvents: FlowRunStreamEvent[];
  lastRunResult: FlowRunResultPayload | null;
  selectedReceiptId: string | null;
  banner: { tone: "info" | "success" | "warn" | "error"; text: string } | null;
  recording: FlowRecordStatus;
}

const state: FlowsUiState = {
  snapshot: null,
  selectedName: null,
  viewingVersion: null,
  detail: null,
  draft: null,
  dirty: false,
  search: "",
  routeFilter: "all",
  inspectorMode: "none",
  selectedStep: null,
  consoleTab: "run",
  consoleCollapsed: false,
  healMode: "read-only",
  autoHealWriteBack: false,
  approveWrites: false,
  showTargets: false,
  targetOptions: {
    profile: "",
    cdpPort: "",
    device: "",
    windowId: "",
    gpuiTarget: "",
    remoteSession: ""
  },
  paramValues: {},
  running: false,
  liveRunId: null,
  liveStepStatus: {},
  liveEvents: [],
  lastRunResult: null,
  selectedReceiptId: null,
  banner: null,
  recording: { active: false, eventCount: 0, eventsPreview: [] }
};

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, ch =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!
  );
}

function cleanError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause || "发生未知错误");
  return raw.replace(/^(?:Error:\s*)?Error invoking remote method '[^'\r\n]{1,128}':\s*(?:Error: )?/, "");
}

function cloneFlow<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

function stepLocationKey(loc: StepLocation | null): string {
  if (!loc) return "";
  if (loc.parentIndex !== undefined && loc.branch) {
    return `${loc.parentIndex}:${loc.branch}:${loc.index}`;
  }
  return `root:${loc.index}`;
}

function parseStepLocationKey(key: string): StepLocation | null {
  if (!key) return null;
  if (key.startsWith("root:")) {
    const index = Number(key.slice(5));
    return Number.isInteger(index) && index >= 0 ? { index } : null;
  }
  const parts = key.split(":");
  if (parts.length === 3 && (parts[1] === "then" || parts[1] === "else")) {
    const parentIndex = Number(parts[0]);
    const index = Number(parts[2]);
    if (Number.isInteger(parentIndex) && Number.isInteger(index)) {
      return { parentIndex, branch: parts[1], index };
    }
  }
  return null;
}

function getStepsContainer(flow: FlowIRv1, loc: StepLocation): FlowStep[] | null {
  if (loc.parentIndex === undefined) return flow.steps;
  const parent = flow.steps[loc.parentIndex];
  if (!parent || parent.op.kind !== "branch") return null;
  if (loc.branch === "then") return parent.op.thenSteps;
  if (loc.branch === "else") {
    if (!parent.op.elseSteps) parent.op.elseSteps = [];
    return parent.op.elseSteps;
  }
  return null;
}

function getStepAt(flow: FlowIRv1 | null, loc: StepLocation | null): FlowStep | null {
  if (!flow || !loc) return null;
  const container = getStepsContainer(flow, loc);
  if (!container) return null;
  return container[loc.index] ?? null;
}

function extractTemplateRefs(step: FlowStep): string[] {
  const refs = new Set<string>();
  const scan = (val: unknown): void => {
    if (typeof val === "string") {
      const re = /\{\{\s*([^}]+?)\s*\}\}/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(val)) !== null) {
        refs.add(`{{${match[1].trim()}}}`);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) scan(item);
      return;
    }
    if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (k === "thenSteps" || k === "elseSteps") continue;
        scan(v);
      }
    }
  };
  scan(step.op);
  scan(step.locator);
  return [...refs];
}

function summarizeLocatorChips(route: FlowRoute, locator?: FlowLocator): Array<{ tier: string; text: string }> {
  if (!locator) return [];
  const chips: Array<{ tier: string; text: string }> = [];
  if (route === "browser" || route === "electron") {
    const loc = route === "electron" ? locator.electron || locator.browser : locator.browser;
    if (!loc) return chips;
    if (loc.role || loc.name) {
      chips.push({ tier: "role+name", text: [loc.role, loc.name || loc.namePattern].filter(Boolean).join(" · ") });
    }
    if (loc.attributes?.["aria-label"]) {
      chips.push({ tier: "aria", text: loc.attributes["aria-label"] });
    }
    const testid = loc.testid || loc.attributes?.["data-testid"];
    if (testid || loc.cssHint) {
      chips.push({ tier: "testid/css", text: testid ? `[data-testid=${testid}]` : loc.cssHint! });
    }
    if (loc.nearText || loc.anchorText) {
      chips.push({ tier: "anchor", text: loc.anchorText || loc.nearText! });
    }
    if (route === "electron" && locator.electron?.appId) {
      chips.push({ tier: "app", text: locator.electron.appId });
    }
  } else if (route === "desktop" && locator.desktop) {
    const d = locator.desktop;
    if (d.role || d.title || d.name) {
      chips.push({ tier: "role+title", text: [d.role, d.title || d.name].filter(Boolean).join(" · ") });
    }
    if (d.automationId) chips.push({ tier: "automationId", text: d.automationId });
    if (d.processName) chips.push({ tier: "process", text: d.processName });
    if (d.nearText) chips.push({ tier: "anchor", text: d.nearText });
  } else if (route === "phone" && locator.phone) {
    const p = locator.phone;
    if (p.resourceId) chips.push({ tier: "resourceId", text: p.resourceId });
    if (p.text || p.label || p.description) {
      chips.push({ tier: "text/label", text: p.text || p.label || p.description! });
    }
    if (p.packageName) chips.push({ tier: "pkg", text: p.packageName });
    if (p.nearText) chips.push({ tier: "anchor", text: p.nearText });
  } else if (route === "gpui" && locator.gpui) {
    const g = locator.gpui;
    if (g.elementId) chips.push({ tier: "elementId", text: g.elementId });
    if (g.role || g.name || g.text || g.label) {
      chips.push({ tier: "role+name", text: [g.role, g.name || g.label || g.text].filter(Boolean).join(" · ") });
    }
    if (g.targetId) chips.push({ tier: "target", text: g.targetId });
  } else if (route === "remote" && locator.remote) {
    const r = locator.remote;
    if (r.targetKind) chips.push({ tier: "target", text: r.targetKind });
    if (r.role || r.name || r.title || r.text) {
      chips.push({ tier: "role+name", text: [r.role, r.name || r.title || r.text].filter(Boolean).join(" · ") });
    }
    if (r.automationId || r.cssHint) {
      chips.push({ tier: "id/css", text: r.automationId || r.cssHint! });
    }
  }
  return chips;
}

function summarizeOp(op: FlowStepOp): string {
  switch (op.kind) {
    case "open":
      return `open ${op.url}`;
    case "click":
      return `${op.double ? "double-" : ""}click${op.button && op.button !== "left" ? ` (${op.button})` : ""}`;
    case "fill":
    case "type":
    case "select":
      return `${op.kind} "${op.value}"`;
    case "press":
      return `press ${op.keys?.length ? op.keys.join("+") : op.key || "Enter"}`;
    case "scroll":
      return `scroll ${op.direction || "down"}${op.amount ? ` ${op.amount}` : ""}`;
    case "wait":
      return `wait ${[op.textAppears ? `text~"${op.textAppears}"` : "", op.urlMatches ? `url~/${op.urlMatches}/` : "", op.timeoutMs ? `${op.timeoutMs}ms` : ""].filter(Boolean).join(" · ") || "ready"}`;
    case "wait_for":
      return `wait_for ${[op.textAppears ? `text="${op.textAppears}"` : "", op.textMatches ? `match=/${op.textMatches}/` : "", op.urlMatches ? `url~/${op.urlMatches}/` : "", op.varName ? `var:${op.varName}` : "", op.timeoutMs ? `${op.timeoutMs}ms` : ""].filter(Boolean).join(" · ") || "condition"}`;
    case "extract":
      return `extract(${op.mode || "text"}${op.regex ? ` /${op.regex}/` : ""}) → ${op.secret ? `{{secret:${op.as}}}` : `{{vars.${op.as}}}`}`;
    case "site":
      return `site ${op.operation}${op.preset ? ` [${op.preset}]` : ""}`;
    case "sms.wait_code":
      return `sms.wait_code${op.senderPattern ? ` sender~/${op.senderPattern}/` : ""} → ${op.bindSecretSlot ? `{{secret:${op.bindSecretSlot}}}` : op.bindVar ? `{{vars.${op.bindVar}}}` : "otp"}`;
    case "branch":
      return summarizeCondition(op.condition);
    default:
      return op.kind;
  }
}

function summarizeCondition(cond: FlowCondition | undefined): string {
  if (!cond) return "条件未设置";
  const parts: string[] = [];
  if (cond.route) parts.push(`[${ROUTE_LABELS[cond.route]}]`);
  if (cond.varName) {
    parts.push(`vars.${cond.varName} ${cond.operator || "exists"}${cond.value !== undefined && cond.value !== "" ? ` ${JSON.stringify(cond.value)}` : ""}`);
  }
  if (cond.textAppears) parts.push(`文本包含 "${cond.textAppears}"`);
  if (cond.textMatches) parts.push(`文本匹配 /${cond.textMatches}/`);
  if (cond.urlMatches) parts.push(`URL 匹配 /${cond.urlMatches}/`);
  if (cond.elementExists) parts.push("目标元素存在");
  const joined = parts.join(" 且 ") || "任意条件";
  return cond.not ? `NOT (${joined})` : joined;
}

function summarizeLocatorJson(locator?: FlowLocator): string {
  if (!locator) return "(无定位器)";
  return JSON.stringify(locator);
}

function stepIsGated(step: FlowStep): boolean {
  return Boolean(step.sideEffectGate?.enabled || step.effect === "irreversible_critical");
}

function buildSampleCrossRouteFlow(): Omit<FlowIRv1, "revision"> {
  return {
    version: FLOW_IR_VERSION,
    schemaVersion: FLOW_SCHEMA_VERSION_V1,
    name: "cross-device-invoice-demo",
    description: "跨端示例：浏览器登录 + 手机 SMS 验证码条件分支 + 安全门禁提交 + 桌面归档",
    status: "stable",
    allowedOrigins: ["https://portal.example.com"],
    parameters: {
      account: { type: "string", required: true, default: "ops@example.com", description: "登录账号" },
      period: { type: "string", required: false, default: "2026-12", description: "账期" }
    },
    healBudget: { maxStepsPerRun: 3, maxRetriesPerStep: 2 },
    steps: [
      {
        id: "open_portal",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开结算门户登录页",
        op: { kind: "open", url: "https://portal.example.com/login" }
      },
      {
        id: "fill_account",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "read-only",
        intent: "填写登录账号并触发下一步",
        locator: { browser: { role: "textbox", name: "账号", testid: "login-account", nearText: "企业邮箱" } },
        op: { kind: "fill", value: "{{inputs.account}}", clearFirst: true },
        retry: { maxAttempts: 2, backoffMs: 400 },
        onError: "heal"
      },
      {
        id: "check_sms_branch",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "检测是否需要手机短信二次验证",
        op: {
          kind: "branch",
          condition: { route: "browser", textAppears: "短信验证码" },
          thenSteps: [
            {
              id: "wait_phone_sms",
              route: "phone",
              effect: "read",
              healPolicy: "never",
              intent: "从手机自动接收 6 位短信验证码",
              op: {
                kind: "sms.wait_code",
                senderPattern: "结算平台|Verify",
                codePattern: "(\\d{6})",
                timeoutSec: 60,
                bindSecretSlot: "login_otp"
              }
            },
            {
              id: "fill_otp",
              route: "browser",
              effect: "idempotent_write",
              healPolicy: "never",
              intent: "回填短信验证码（安全槽位不落盘）",
              locator: { browser: { role: "textbox", name: "验证码", testid: "otp-input" } },
              op: { kind: "fill", value: "{{secret:login_otp}}", clearFirst: true }
            }
          ],
          elseSteps: [
            {
              id: "extract_session_badge",
              route: "browser",
              effect: "read",
              healPolicy: "read-only",
              intent: "读取已登录状态标识",
              locator: { browser: { role: "status", name: "当前账期" } },
              op: { kind: "extract", as: "active_period", mode: "text" }
            }
          ]
        }
      },
      {
        id: "submit_settlement",
        route: "browser",
        effect: "irreversible_critical",
        healPolicy: "never",
        intent: "确认并提交月度结算单（受安全门禁保护）",
        locator: { browser: { role: "button", name: "确认提交结算", testid: "submit-settlement" } },
        op: { kind: "click" },
        sideEffectGate: {
          enabled: true,
          category: "submit",
          reason: "提交结算单将触发不可逆财务流程，必须人工确认或显式放行"
        }
      },
      {
        id: "desktop_archive",
        route: "desktop",
        effect: "idempotent_write",
        healPolicy: "read-only",
        intent: "在本地桌面归档工具中点击同步回执",
        locator: { desktop: { processName: "ArchiveTool", role: "Button", title: "同步本月回执", automationId: "btnSyncReceipt" } },
        op: { kind: "invoke" },
        retry: { maxAttempts: 3, backoffMs: 500 },
        onError: "heal"
      }
    ]
  };
}

function setBanner(tone: "info" | "success" | "warn" | "error", text: string): void {
  state.banner = { tone, text };
  renderBanner();
}

function clearBanner(): void {
  state.banner = null;
  renderBanner();
}

function mountShell(): void {
  root.innerHTML = `${workspaceSwitcher("flows")}${workspaceIdentityBar()}
    <div class="flows-shell">
      <aside class="flows-sidebar" aria-label="工作流列表">
        <div class="flows-sidebar-header">
          <div class="flows-sidebar-title">
            <h1>工作流</h1>
            <span id="flows-count" class="flows-count-pill">0</span>
          </div>
          <button type="button" id="btn-new-flow" class="primary btn-compact">+ 新建</button>
        </div>
        <div class="flows-sidebar-controls">
          <div class="flows-search-wrap">
            <svg class="flows-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
            <input id="flows-search" class="flows-search-input" type="search" placeholder="搜索工作流名称、描述或步骤…" aria-label="搜索工作流">
          </div>
          <div id="flows-route-filters" class="flows-route-filters" role="group" aria-label="按目标端筛选"></div>
        </div>
        <div id="flows-list" class="flows-list" role="list"></div>
      </aside>
      <main class="flows-main" id="flows-main">
        <div id="flows-topbar" class="flows-topbar"></div>
        <div id="flows-record-bar" class="flows-record-bar" hidden></div>
        <div id="flows-run-bar" class="flows-run-bar" hidden></div>
        <div id="flows-banner" class="flows-banner" hidden></div>
        <div id="flows-body" class="flows-body"></div>
        <section id="flows-console" class="flows-console" hidden aria-label="执行与自愈控制台"></section>
      </main>
    </div>
    <dialog id="dialog-new-flow" class="flows-dialog" aria-labelledby="dialog-new-title">
      <form id="form-new-flow" class="flows-dialog-form" method="dialog">
        <div class="flows-dialog-head">
          <h3 id="dialog-new-title">新建工作流</h3>
          <button type="button" class="btn-icon" data-close-dialog="dialog-new-flow" aria-label="关闭">×</button>
        </div>
        <div class="flows-dialog-body">
          <div class="inspector-field">
            <label for="new-flow-name">工作流名称（小写字母、数字、. _ -）</label>
            <input id="new-flow-name" type="text" required pattern="[a-z0-9][a-z0-9._-]{0,79}" placeholder="例如：daily-portal-sync">
          </div>
          <div class="inspector-field">
            <label for="new-flow-desc">描述</label>
            <input id="new-flow-desc" type="text" placeholder="简述此工作流自动化的目标">
          </div>
          <div class="inspector-field">
            <label for="new-flow-origin">默认允许域名 Origin（可选，如 https://example.com）</label>
            <input id="new-flow-origin" type="text" placeholder="https://example.com">
          </div>
          <p class="flows-hint">创建后可在画布中自由编排 Browser / Electron / Desktop / Phone / GPUI / Remote 跨端步骤与安全门禁。</p>
        </div>
        <div class="flows-dialog-foot">
          <button type="button" data-close-dialog="dialog-new-flow">取消</button>
          <button type="submit" class="primary">创建工作流</button>
        </div>
      </form>
    </dialog>
    <dialog id="dialog-import-flow" class="flows-dialog" aria-labelledby="dialog-import-title">
      <form id="form-import-flow" class="flows-dialog-form" method="dialog">
        <div class="flows-dialog-head">
          <h3 id="dialog-import-title">导入工作流 JSON</h3>
          <button type="button" class="btn-icon" data-close-dialog="dialog-import-flow" aria-label="关闭">×</button>
        </div>
        <div class="flows-dialog-body">
          <div class="inspector-field">
            <label for="import-flow-name">重命名（可选，留空保留 JSON 内名称）</label>
            <input id="import-flow-name" type="text" placeholder="可选，如 my-imported-flow">
          </div>
          <label class="flows-check-label">
            <input id="import-flow-overwrite" type="checkbox" checked>
            若同名工作流已存在则覆盖并生成新版本快照
          </label>
          <div class="inspector-field">
            <label for="import-flow-json">直接粘贴 Flow JSON（或点击下方选择本地文件）</label>
            <textarea id="import-flow-json" rows="9" placeholder='{"version":1,"schemaVersion":"1.0","name":"...","steps":[...]}'></textarea>
          </div>
        </div>
        <div class="flows-dialog-foot">
          <button type="button" id="btn-import-pick-file">从本地文件导入…</button>
          <button type="button" data-close-dialog="dialog-import-flow">取消</button>
          <button type="submit" class="primary">导入粘贴内容</button>
        </div>
      </form>
    </dialog>
    <dialog id="dialog-confirm" class="flows-dialog" aria-labelledby="dialog-confirm-title">
      <form id="form-confirm" class="flows-dialog-form" method="dialog">
        <div class="flows-dialog-head">
          <h3 id="dialog-confirm-title">确认操作</h3>
          <button type="button" class="btn-icon" data-close-dialog="dialog-confirm" aria-label="关闭">×</button>
        </div>
        <div class="flows-dialog-body">
          <p id="dialog-confirm-message" class="flows-hint"></p>
        </div>
        <div class="flows-dialog-foot">
          <button type="button" data-close-dialog="dialog-confirm">取消</button>
          <button type="submit" id="dialog-confirm-ok" class="danger-ghost">确认</button>
        </div>
      </form>
    </dialog>`;
  refreshWorkspaceSwitcher();
}

let pendingConfirmAction: (() => Promise<void>) | null = null;

function openConfirmDialog(title: string, message: string, okLabel: string, danger: boolean, onConfirm: () => Promise<void>): void {
  const dialogEl = document.getElementById("dialog-confirm") as HTMLDialogElement;
  document.getElementById("dialog-confirm-title")!.textContent = title;
  document.getElementById("dialog-confirm-message")!.textContent = message;
  const okBtn = document.getElementById("dialog-confirm-ok") as HTMLButtonElement;
  okBtn.textContent = okLabel;
  okBtn.className = danger ? "danger-ghost" : "primary";
  pendingConfirmAction = onConfirm;
  dialogEl.showModal();
}

function getFilteredFlows(): FlowSummary[] {
  const list = state.snapshot?.flows || [];
  const q = state.search.trim().toLowerCase();
  return list.filter(flow => {
    if (state.routeFilter !== "all" && !flow.routes.includes(state.routeFilter)) {
      return false;
    }
    if (!q) return true;
    const hay = `${flow.name} ${flow.description || ""} ${flow.routes.join(" ")}`.toLowerCase();
    return hay.includes(q);
  });
}

function renderRouteFilters(): void {
  const container = document.getElementById("flows-route-filters")!;
  const items: Array<{ key: "all" | FlowRoute; label: string }> = [
    { key: "all", label: "全部" },
    ...FLOW_ROUTES.map(route => ({ key: route, label: ROUTE_LABELS[route] }))
  ];
  container.innerHTML = items
    .map(
      item =>
        `<button type="button" class="flows-route-filter${state.routeFilter === item.key ? " active" : ""}" data-route-filter="${item.key}">${escapeHtml(item.label)}</button>`
    )
    .join("");
}

function renderSidebar(): void {
  const flows = state.snapshot?.flows || [];
  document.getElementById("flows-count")!.textContent = String(flows.length);
  renderRouteFilters();

  const listEl = document.getElementById("flows-list")!;
  const filtered = getFilteredFlows();

  if (filtered.length === 0) {
    const isEmptyRepo = flows.length === 0;
    listEl.innerHTML = `<div class="flows-sidebar-empty">
      <h3>${isEmptyRepo ? "暂无工作流" : "无匹配结果"}</h3>
      <p>${isEmptyRepo ? "创建你的第一条跨端肌肉记忆工作流，或导入现有 Flow JSON。" : "尝试调整搜索关键词或切换目标端筛选条件。"}</p>
      <div class="flows-sidebar-empty-actions">
        ${isEmptyRepo ? `<button type="button" class="primary" data-action="create-sample">+ 创建示例跨端工作流</button>` : ""}
        <button type="button" data-action="open-import">导入 JSON</button>
      </div>
    </div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map(flow => {
      const selected = flow.name === state.selectedName;
      const runDotClass = !flow.lastRun
        ? ""
        : flow.lastRun.status === "completed"
          ? "ok"
          : flow.lastRun.status === "dry_run"
            ? "info"
            : flow.lastRun.status === "paused_for_approval" || flow.lastRun.status === "paused_user_takeover"
              ? "warn"
              : "fail";
      const runText = flow.lastRun
        ? `${RUN_STATUS_LABELS[flow.lastRun.status] || flow.lastRun.status} · ${formatDuration(flow.lastRun.durationMs)}`
        : `${flow.stepsCount} 步 · 未运行`;
      return `<button type="button" role="listitem" class="flow-list-card${selected ? " selected" : ""}" data-select-flow="${escapeHtml(flow.name)}">
        <div class="flow-card-head">
          <span class="flow-card-name" title="${escapeHtml(flow.name)}">${escapeHtml(flow.name)}</span>
          <span class="flow-card-badges">
            <span class="badge badge-version">v${flow.flowVersion}</span>
            <span class="badge badge-status-${escapeHtml(flow.status)}">${escapeHtml(STATUS_LABELS[flow.status] || flow.status)}</span>
          </span>
        </div>
        ${flow.description ? `<p class="flow-card-desc">${escapeHtml(flow.description)}</p>` : ""}
        <div class="flow-card-routes">
          ${flow.routes.map(r => `<span class="route-badge route-${r}">${escapeHtml(ROUTE_LABELS[r])}</span>`).join("")}
        </div>
        <div class="flow-card-footer">
          <span class="flow-run-indicator"><span class="status-dot ${runDotClass}"></span><span>${escapeHtml(runText)}</span></span>
          ${flow.healCount > 0 ? `<span class="badge badge-heal">自愈 ${flow.healCount}</span>` : ""}
          ${flow.pendingPatchesCount > 0 ? `<span class="badge badge-canary">待审补丁 ${flow.pendingPatchesCount}</span>` : ""}
        </div>
      </button>`;
    })
    .join("");
}

function renderTopbar(): void {
  const el = document.getElementById("flows-topbar")!;
  const flow = state.draft;
  const recording = state.recording;

  if (!flow) {
    el.innerHTML = `<div class="flows-topbar-meta">
        <div class="flows-topbar-title-row"><h2>ProfilePilot 工作流控制台</h2></div>
        <span class="flows-desc-text muted">跨 Browser / Electron / Desktop / Phone / GPUI / Remote 的可复现自动化编排与语义自愈</span>
      </div>
      <div class="flows-topbar-actions">
        <button type="button" class="flows-record-btn${recording.active ? " is-recording" : ""}" data-action="toggle-record">
          <span class="record-dot"></span><span>${recording.active ? `停止录制 (${recording.eventCount})` : "录制"}</span>
        </button>
        <button type="button" data-action="open-import">导入 JSON</button>
        <button type="button" class="primary" data-action="open-new">+ 新建工作流</button>
      </div>`;
    return;
  }

  const versions = state.detail?.versions || [];
  const currentVersion = flow.flowVersion ?? 1;
  const latestVersion = state.detail?.flow.flowVersion ?? currentVersion;
  const versionOptions = versions.length
    ? [...versions]
        .reverse()
        .map(v => `<option value="${v.flowVersion}"${v.flowVersion === (state.viewingVersion ?? latestVersion) ? " selected" : ""}>v${v.flowVersion}</option>`)
        .join("")
    : `<option value="${currentVersion}" selected>v${currentVersion}</option>`;
  const canRollback = versions.length > 1 && (state.viewingVersion ?? latestVersion) !== latestVersion;

  el.innerHTML = `<div class="flows-topbar-meta">
      <div class="flows-topbar-title-row">
        <h2 title="${escapeHtml(flow.name)}">${escapeHtml(flow.name)}</h2>
        <span class="badge badge-status-${escapeHtml(flow.status)}">${escapeHtml(STATUS_LABELS[flow.status] || flow.status)}</span>
        <select id="flows-version-select" class="flows-version-select" aria-label="选择历史版本">${versionOptions}</select>
        ${canRollback ? `<button type="button" class="btn-compact" data-action="rollback-selected">回滚到此版本</button>` : ""}
        <button type="button" class="btn-compact" data-action="open-meta" title="编辑允许域名与工作流配置">允许域名 ${flow.allowedOrigins.length}</button>
      </div>
      <button type="button" class="flows-desc-trigger" data-action="open-meta" title="点击编辑工作流描述与配置">
        <span class="flows-desc-text">${escapeHtml(flow.description || "点击添加工作流描述、参数或安全域名配置…")}</span>
      </button>
    </div>
    <div class="flows-topbar-actions">
      <button type="button" class="flows-record-btn${recording.active ? " is-recording" : ""}" data-action="toggle-record">
        <span class="record-dot"></span><span>${recording.active ? `停止录制 (${recording.eventCount})` : "录制"}</span>
      </button>
      <button type="button" data-action="dry-run" ${state.running ? "disabled" : ""}>模拟演练</button>
      <button type="button" class="primary" data-action="run-flow" ${state.running ? "disabled" : ""}>${state.running ? "执行中…" : "执行"}</button>
      <button type="button" data-action="save-flow" ${!state.dirty ? "" : ""}>
        ${state.dirty ? `<span class="dirty-dot" aria-hidden="true"></span>` : ""}<span>保存</span>
      </button>
      <button type="button" data-action="open-import">导入</button>
      <button type="button" data-action="export-flow">导出</button>
      <button type="button" class="danger-ghost" data-action="delete-flow">删除</button>
    </div>`;
}

function renderRecordBar(): void {
  const bar = document.getElementById("flows-record-bar")!;
  const rec = state.recording;
  bar.hidden = !rec.active;
  if (!rec.active) {
    bar.innerHTML = "";
    return;
  }

  bar.innerHTML = `<div class="flows-record-bar-info">
      <span class="record-dot"></span>
      <span>正在录制：${escapeHtml(rec.flowName || "新工作流")} · 已捕获 ${rec.eventCount} 个事件</span>
    </div>
    <div class="flows-record-bar-form">
      <select id="rec-route" aria-label="事件目标端">
        ${FLOW_ROUTES.map(r => `<option value="${r}"${r === (rec.route || "browser") ? " selected" : ""}>${escapeHtml(ROUTE_LABELS[r])}</option>`).join("")}
      </select>
      <select id="rec-kind" aria-label="事件动作">
        <option value="open">open</option>
        <option value="click" selected>click</option>
        <option value="fill">fill</option>
        <option value="extract">extract</option>
        <option value="sms.wait_code">sms.wait_code</option>
        <option value="wait_for">wait_for</option>
      </select>
      <input id="rec-intent" type="text" placeholder="步骤意图（如 点击导出）">
      <input id="rec-value" type="text" placeholder="URL 或填写值（可选）">
      <button type="button" class="btn-compact" data-action="append-record-event">+ 记录事件</button>
      <button type="button" class="primary btn-compact" data-action="stop-compile-record">停止并编译为 v1.0 Flow</button>
    </div>`;
}

function renderRunBar(): void {
  const bar = document.getElementById("flows-run-bar")!;
  const flow = state.draft;
  bar.hidden = !flow;
  if (!flow) {
    bar.innerHTML = "";
    return;
  }

  const paramsEntries = Object.entries(flow.parameters || {});
  const paramsHtml = paramsEntries.length
    ? `<div class="flows-params-row">
        <span class="badge">运行参数 (--var)</span>
        ${paramsEntries
          .map(([key, def]) => {
            const val = state.paramValues[key] ?? (def.default !== undefined ? String(def.default) : "");
            const isSecret = Boolean(def.secret);
            const label = `${key}${def.required ? " *" : ""}`;
            if (def.type === "enum" && Array.isArray(def.values) && def.values.length > 0) {
              return `<div class="flows-param-field">
                <label for="param-${escapeHtml(key)}" title="${escapeHtml(def.description || key)}">${escapeHtml(label)}</label>
                <select id="param-${escapeHtml(key)}" data-param-key="${escapeHtml(key)}">
                  ${def.values.map(v => `<option value="${escapeHtml(v)}"${v === val ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}
                </select>
              </div>`;
            }
            return `<div class="flows-param-field">
              <label for="param-${escapeHtml(key)}" title="${escapeHtml(def.description || key)}">${escapeHtml(label)}</label>
              <input id="param-${escapeHtml(key)}" type="${isSecret ? "password" : "text"}" data-param-key="${escapeHtml(key)}" value="${escapeHtml(val)}" placeholder="${escapeHtml(def.description || def.type)}">
            </div>`;
          })
          .join("")}
      </div>`
    : "";

  const targetsHtml = state.showTargets
    ? `<div class="flows-target-grid">
        <div class="flows-target-field"><label for="target-profile">Browser Profile</label><input id="target-profile" type="text" data-target-key="profile" value="${escapeHtml(state.targetOptions.profile)}" placeholder="默认 Profile"></div>
        <div class="flows-target-field"><label for="target-cdp">CDP 端口</label><input id="target-cdp" type="text" data-target-key="cdpPort" value="${escapeHtml(state.targetOptions.cdpPort)}" placeholder="例如 9222"></div>
        <div class="flows-target-field"><label for="target-device">Phone 设备 ID</label><input id="target-device" type="text" data-target-key="device" value="${escapeHtml(state.targetOptions.device)}" placeholder="默认已连接手机"></div>
        <div class="flows-target-field"><label for="target-window">Desktop 窗口 ID</label><input id="target-window" type="text" data-target-key="windowId" value="${escapeHtml(state.targetOptions.windowId)}" placeholder="自动匹配窗口"></div>
        <div class="flows-target-field"><label for="target-gpui">GPUI Target</label><input id="target-gpui" type="text" data-target-key="gpuiTarget" value="${escapeHtml(state.targetOptions.gpuiTarget)}" placeholder="gpui target_id"></div>
        <div class="flows-target-field"><label for="target-remote">Remote Session</label><input id="target-remote" type="text" data-target-key="remoteSession" value="${escapeHtml(state.targetOptions.remoteSession)}" placeholder="远端会话名"></div>
      </div>`
    : "";

  bar.innerHTML = `<div class="flows-run-bar-row">
      <div class="flows-control-group">
        <label for="run-heal-mode">自愈策略</label>
        <select id="run-heal-mode">
          <option value="read-only"${state.healMode === "read-only" ? " selected" : ""}>只读自愈 (read-only)</option>
          <option value="off"${state.healMode === "off" ? " selected" : ""}>关闭 (off)</option>
        </select>
      </div>
      <label class="flows-check-label">
        <input id="run-auto-writeback" type="checkbox"${state.autoHealWriteBack ? " checked" : ""}${state.healMode === "off" ? " disabled" : ""}>
        高置信度自动回写定位器
      </label>
      <label class="flows-check-label${state.approveWrites ? " is-warn" : ""}">
        <input id="run-approve-writes" type="checkbox"${state.approveWrites ? " checked" : ""}>
        放行高危写操作 (--approve-writes)
      </label>
      <button type="button" class="btn-compact" data-action="toggle-targets">${state.showTargets ? "收起目标端参数" : "目标端参数"}</button>
    </div>
    ${paramsHtml}
    ${targetsHtml}`;
}

function renderBanner(): void {
  const el = document.getElementById("flows-banner")!;
  if (!state.banner) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  el.hidden = false;
  el.dataset.tone = state.banner.tone;
  el.innerHTML = `<span class="flows-banner-text">${escapeHtml(state.banner.text)}</span>
    <button type="button" class="btn-icon" data-action="dismiss-banner" aria-label="关闭提示">×</button>`;
}

function renderStepCardHtml(step: FlowStep, loc: StepLocation, totalSiblings: number, nested: boolean): string {
  const locKey = stepLocationKey(loc);
  const selected = stepLocationKey(state.selectedStep) === locKey && state.inspectorMode === "step";
  const gated = stepIsGated(step);
  const critical = step.effect === "irreversible_critical";
  const live = state.liveStepStatus[step.id];
  const locatorChips = summarizeLocatorChips(step.route, step.locator);
  const templateRefs = extractTemplateRefs(step);

  const extractPill =
    step.op.kind === "extract"
      ? `<span class="badge ${step.op.secret ? "badge-secret" : "badge-var"}">→ ${escapeHtml(step.op.secret ? `{{secret:${step.op.as}}}` : `{{vars.${step.op.as}}}`)}</span>`
      : step.op.kind === "sms.wait_code" && (step.op.bindSecretSlot || step.op.bindVar)
        ? `<span class="badge ${step.op.bindSecretSlot ? "badge-secret" : "badge-var"}">→ ${escapeHtml(step.op.bindSecretSlot ? `{{secret:${step.op.bindSecretSlot}}}` : `{{vars.${step.op.bindVar}}}`)}</span>`
        : step.extract?.as
          ? `<span class="badge ${step.extract.secret ? "badge-secret" : "badge-var"}">→ ${escapeHtml(step.extract.secret ? `{{secret:${step.extract.as}}}` : `{{vars.${step.extract.as}}}`)}</span>`
          : "";

  const retryPill =
    step.retry && step.retry.maxAttempts > 1
      ? `<span class="badge">重试 ×${step.retry.maxAttempts}</span>`
      : "";
  const onErrorPill =
    step.onError && step.onError !== "abort"
      ? `<span class="badge">错误: ${escapeHtml(step.onError)}</span>`
      : "";
  const liveBadge = live
    ? `<span class="run-status-pill run-status-${escapeHtml(live.healed ? "healed" : live.status)}">${escapeHtml(live.healed ? "已自愈" : RUN_STATUS_LABELS[live.status] || live.status)}${live.durationMs !== undefined ? ` · ${formatDuration(live.durationMs)}` : ""}</span>`
    : "";

  const gateLabel = critical
    ? "🛡 不可逆门禁"
    : step.sideEffectGate?.enabled
      ? "🛡 安全门禁 · 开"
      : "🛡 安全门禁";

  let branchHtml = "";
  if (step.op.kind === "branch" && !nested) {
    const thenSteps = step.op.thenSteps || [];
    const elseSteps = step.op.elseSteps || [];
    branchHtml = `<div class="branch-block">
      <div class="branch-cond-header">
        <span class="branch-keyword">IF</span>
        <span>${escapeHtml(summarizeCondition(step.op.condition))}</span>
      </div>
      <div class="branch-lanes">
        <div class="branch-lane">
          <div class="branch-lane-head">
            <span><span class="branch-keyword">THEN</span> 条件成立时执行 (${thenSteps.length})</span>
            <button type="button" class="btn-compact" data-add-branch-step="${loc.index}:then">+ 添加 THEN 步骤</button>
          </div>
          <div class="branch-substep-list">
            ${
              thenSteps.length
                ? thenSteps.map((child, ci) => renderStepCardHtml(child, { parentIndex: loc.index, branch: "then", index: ci }, thenSteps.length, true)).join("")
                : `<p class="branch-substep-empty">暂无步骤</p>`
            }
          </div>
        </div>
        <div class="branch-lane else-lane">
          <div class="branch-lane-head">
            <span><span class="branch-keyword else-kw">ELSE</span> 否则执行 (${elseSteps.length})</span>
            <button type="button" class="btn-compact" data-add-branch-step="${loc.index}:else">+ 添加 ELSE 步骤</button>
          </div>
          <div class="branch-substep-list">
            ${
              elseSteps.length
                ? elseSteps.map((child, ci) => renderStepCardHtml(child, { parentIndex: loc.index, branch: "else", index: ci }, elseSteps.length, true)).join("")
                : `<p class="branch-substep-empty">留空表示条件不成立时直接跳过</p>`
            }
          </div>
        </div>
      </div>
    </div>`;
  }

  return `<article class="flow-step-card${selected ? " is-selected" : ""}${critical ? " is-critical" : gated ? " is-gated" : ""}" data-select-step="${escapeHtml(locKey)}">
    <div class="flow-step-card-top">
      <div class="flow-step-badges">
        <span class="route-badge route-${step.route}">${escapeHtml(ROUTE_LABELS[step.route] || step.route)}</span>
        <span class="badge badge-op">${escapeHtml(step.op.kind)}</span>
        <span class="badge">${escapeHtml(EFFECT_LABELS[step.effect] || step.effect)}</span>
        ${step.optional ? `<span class="badge">可选</span>` : ""}
        ${liveBadge}
      </div>
      <div class="flow-step-actions">
        <button type="button" class="gate-toggle-btn${critical ? " is-critical" : step.sideEffectGate?.enabled ? " is-active" : ""}" data-toggle-gate="${escapeHtml(locKey)}" title="${critical ? "不可逆高危步骤默认强制开启安全门禁" : "点击切换此步骤的安全门禁开关"}">${gateLabel}</button>
        <button type="button" class="btn-icon" data-move-step="${escapeHtml(locKey)}:up" ${loc.index === 0 ? "disabled" : ""} title="上移" aria-label="上移">↑</button>
        <button type="button" class="btn-icon" data-move-step="${escapeHtml(locKey)}:down" ${loc.index >= totalSiblings - 1 ? "disabled" : ""} title="下移" aria-label="下移">↓</button>
        <button type="button" class="btn-compact" data-dup-step="${escapeHtml(locKey)}" title="复制步骤">复制</button>
        <button type="button" class="btn-compact danger-ghost" data-del-step="${escapeHtml(locKey)}" title="删除步骤">删除</button>
      </div>
    </div>
    <div class="flow-step-title-row">
      <span class="flow-step-intent">${escapeHtml(step.intent)}</span>
      <code class="flow-step-id" title="${escapeHtml(step.id)}">${escapeHtml(step.id)}</code>
    </div>
    ${step.op.kind !== "branch" ? `<div class="flow-step-op-summary" title="${escapeHtml(summarizeOp(step.op))}">${escapeHtml(summarizeOp(step.op))}</div>` : ""}
    ${
      locatorChips.length || extractPill || templateRefs.length || retryPill || onErrorPill
        ? `<div class="flow-step-chips">
            ${locatorChips.map(c => `<span class="locator-chip" title="${escapeHtml(`${c.tier}: ${c.text}`)}"><span class="locator-chip-tier">${escapeHtml(c.tier)}</span>${escapeHtml(c.text)}</span>`).join("")}
            ${extractPill}
            ${templateRefs.map(ref => `<span class="badge ${ref.startsWith("{{secret:") ? "badge-secret" : "badge-var"}">${escapeHtml(ref)}</span>`).join("")}
            ${retryPill}
            ${onErrorPill}
          </div>`
        : ""
    }
    ${branchHtml}
  </article>`;
}

function renderStepInspector(flow: FlowIRv1): string {
  if (state.inspectorMode === "meta") {
    const paramsJson = JSON.stringify(flow.parameters || {}, null, 2);
    return `<aside class="flows-inspector" aria-label="工作流配置检查器">
      <div class="flows-inspector-head">
        <h3>工作流基础设置</h3>
        <button type="button" class="btn-icon" data-action="close-inspector" aria-label="关闭检查器">×</button>
      </div>
      <form id="form-flow-meta" class="flows-inspector-body">
        <div class="inspector-section">
          <h4>基本信息</h4>
          <div class="inspector-field">
            <label for="meta-desc">描述</label>
            <input id="meta-desc" name="description" type="text" value="${escapeHtml(flow.description || "")}" placeholder="工作流用途说明">
          </div>
          <div class="inspector-field">
            <label for="meta-status">发布状态</label>
            <select id="meta-status" name="status">
              ${FLOW_STATUSES.map(st => `<option value="${st}"${flow.status === st ? " selected" : ""}>${escapeHtml(STATUS_LABELS[st])} (${st})</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="inspector-section">
          <h4>安全白名单域名 (allowedOrigins)</h4>
          <div class="inspector-field">
            <label for="meta-origins">每行一个 Origin（如 https://portal.example.com）</label>
            <textarea id="meta-origins" name="allowedOrigins" rows="4" placeholder="https://example.com">${escapeHtml((flow.allowedOrigins || []).join("\n"))}</textarea>
          </div>
        </div>
        <div class="inspector-section">
          <h4>自愈预算 (healBudget)</h4>
          <div class="inspector-grid">
            <div class="inspector-field">
              <label for="meta-max-steps">单次最多自愈步数</label>
              <input id="meta-max-steps" name="maxStepsPerRun" type="number" min="0" max="20" value="${flow.healBudget?.maxStepsPerRun ?? 3}">
            </div>
            <div class="inspector-field">
              <label for="meta-max-retries">单步最多自愈次数</label>
              <input id="meta-max-retries" name="maxRetriesPerStep" type="number" min="0" max="10" value="${flow.healBudget?.maxRetriesPerStep ?? 2}">
            </div>
          </div>
        </div>
        <div class="inspector-section">
          <h4>运行时参数定义 (parameters JSON)</h4>
          <div class="inspector-field">
            <label for="meta-params">JSON 对象，键名为参数名</label>
            <textarea id="meta-params" name="parameters" rows="7">${escapeHtml(paramsJson)}</textarea>
          </div>
        </div>
      </form>
      <div class="flows-inspector-footer">
        <button type="button" data-action="close-inspector">取消</button>
        <button type="submit" form="form-flow-meta" class="primary">应用配置</button>
      </div>
    </aside>`;
  }

  const step = getStepAt(flow, state.selectedStep);
  if (state.inspectorMode !== "step" || !step) return "";

  const op = step.op;
  const loc = step.locator || {};
  const bLoc = step.route === "electron" ? loc.electron || loc.browser || {} : loc.browser || {};
  const dLoc = loc.desktop || {};
  const pLoc = loc.phone || {};
  const gLoc = loc.gpui || {};
  const rLoc = loc.remote || {};

  let opFieldsHtml = "";
  if (op.kind === "open") {
    opFieldsHtml = `<div class="inspector-field full"><label for="ed-op-url">目标 URL</label><input id="ed-op-url" name="opUrl" type="text" value="${escapeHtml(op.url)}"></div>`;
  } else if (op.kind === "click") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-op-btn">按键</label><select id="ed-op-btn" name="opButton"><option value="left"${(op.button || "left") === "left" ? " selected" : ""}>left</option><option value="right"${op.button === "right" ? " selected" : ""}>right</option><option value="middle"${op.button === "middle" ? " selected" : ""}>middle</option></select></div>
      <div class="inspector-field"><label class="flows-check-label"><input name="opDouble" type="checkbox"${op.double ? " checked" : ""}>双击</label></div>`;
  } else if (op.kind === "fill" || op.kind === "type") {
    opFieldsHtml = `<div class="inspector-field full"><label for="ed-op-val">输入值（支持 {{inputs.*}} / {{vars.*}} / {{secret:*}}）</label><input id="ed-op-val" name="opValue" type="text" value="${escapeHtml(op.value)}"></div>
      <div class="inspector-field full"><label class="flows-check-label"><input name="opClearFirst" type="checkbox"${op.clearFirst ? " checked" : ""}>填写前先清空原内容</label></div>`;
  } else if (op.kind === "select") {
    opFieldsHtml = `<div class="inspector-field full"><label for="ed-op-val">选项值</label><input id="ed-op-val" name="opValue" type="text" value="${escapeHtml(op.value)}"></div>`;
  } else if (op.kind === "press") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-op-key">单键 (key)</label><input id="ed-op-key" name="opKey" type="text" value="${escapeHtml(op.key || "")}" placeholder="Enter"></div>
      <div class="inspector-field"><label for="ed-op-keys">组合键 (逗号分隔)</label><input id="ed-op-keys" name="opKeys" type="text" value="${escapeHtml((op.keys || []).join(","))}" placeholder="Control,s"></div>`;
  } else if (op.kind === "scroll") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-op-dir">方向</label><select id="ed-op-dir" name="opDirection">${["down", "up", "left", "right", "forward", "backward"].map(d => `<option value="${d}"${(op.direction || "down") === d ? " selected" : ""}>${d}</option>`).join("")}</select></div>
      <div class="inspector-field"><label for="ed-op-amt">距离 (px)</label><input id="ed-op-amt" name="opAmount" type="number" value="${op.amount ?? 300}"></div>`;
  } else if (op.kind === "wait" || op.kind === "wait_for") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-op-to">超时 (ms)</label><input id="ed-op-to" name="opTimeoutMs" type="number" value="${op.timeoutMs ?? 5000}"></div>
      ${op.kind === "wait_for" ? `<div class="inspector-field"><label for="ed-op-poll">轮询间隔 (ms)</label><input id="ed-op-poll" name="opPollMs" type="number" value="${op.pollIntervalMs ?? 300}"></div>` : ""}
      <div class="inspector-field full"><label for="ed-op-ta">等待文本出现 (textAppears)</label><input id="ed-op-ta" name="opTextAppears" type="text" value="${escapeHtml(op.textAppears || "")}"></div>
      ${op.kind === "wait_for" ? `<div class="inspector-field full"><label for="ed-op-tm">文本正则匹配 (textMatches)</label><input id="ed-op-tm" name="opTextMatches" type="text" value="${escapeHtml(op.textMatches || "")}"></div>` : ""}
      <div class="inspector-field full"><label for="ed-op-um">URL 正则匹配 (urlMatches)</label><input id="ed-op-um" name="opUrlMatches" type="text" value="${escapeHtml(op.urlMatches || "")}"></div>
      ${op.kind === "wait_for" ? `<div class="inspector-field"><label for="ed-op-vn">变量名 (varName)</label><input id="ed-op-vn" name="opVarName" type="text" value="${escapeHtml(op.varName || "")}"></div><div class="inspector-field"><label for="ed-op-vv">变量期望值</label><input id="ed-op-vv" name="opVarValue" type="text" value="${escapeHtml(op.value ?? "")}"></div>` : ""}`;
  } else if (op.kind === "extract") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-ex-as">写入变量名 (as)</label><input id="ed-ex-as" name="opAs" type="text" value="${escapeHtml(op.as)}"></div>
      <div class="inspector-field"><label for="ed-ex-mode">提取模式</label><select id="ed-ex-mode" name="opMode">${["text", "value", "attribute", "url", "json", "regex"].map(m => `<option value="${m}"${(op.mode || "text") === m ? " selected" : ""}>${m}</option>`).join("")}</select></div>
      <div class="inspector-field"><label for="ed-ex-attr">属性名 (attribute)</label><input id="ed-ex-attr" name="opAttribute" type="text" value="${escapeHtml(op.attribute || "")}"></div>
      <div class="inspector-field"><label for="ed-ex-re">正则 (regex)</label><input id="ed-ex-re" name="opRegex" type="text" value="${escapeHtml(op.regex || "")}"></div>
      <div class="inspector-field full"><label for="ed-ex-jp">JSON Path</label><input id="ed-ex-jp" name="opJsonPath" type="text" value="${escapeHtml(op.jsonPath || "")}"></div>
      <div class="inspector-field full"><label class="flows-check-label"><input name="opSecret" type="checkbox"${op.secret ? " checked" : ""}>作为敏感槽位 ({{secret:*}} 脱敏不落盘)</label></div>`;
  } else if (op.kind === "site") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-site-op">Operation</label><input id="ed-site-op" name="opOperation" type="text" value="${escapeHtml(op.operation)}"></div>
      <div class="inspector-field"><label for="ed-site-pre">Preset</label><input id="ed-site-pre" name="opPreset" type="text" value="${escapeHtml(op.preset || "")}"></div>
      <div class="inspector-field full"><label for="ed-site-as">结果变量 (as)</label><input id="ed-site-as" name="opAs" type="text" value="${escapeHtml(op.as || "")}"></div>`;
  } else if (op.kind === "sms.wait_code") {
    opFieldsHtml = `<div class="inspector-field"><label for="ed-sms-dev">设备 ID (device)</label><input id="ed-sms-dev" name="smsDevice" type="text" value="${escapeHtml(op.device || "")}" placeholder="留空使用默认手机"></div>
      <div class="inspector-field"><label for="ed-sms-to">超时 (秒)</label><input id="ed-sms-to" name="smsTimeoutSec" type="number" value="${op.timeoutSec ?? 60}"></div>
      <div class="inspector-field full"><label for="ed-sms-sender">发件人正则 (senderPattern)</label><input id="ed-sms-sender" name="smsSenderPattern" type="text" value="${escapeHtml(op.senderPattern || "")}"></div>
      <div class="inspector-field full"><label for="ed-sms-code">验证码提取正则 (codePattern)</label><input id="ed-sms-code" name="smsCodePattern" type="text" value="${escapeHtml(op.codePattern || "")}" placeholder="(\\d{6})"></div>
      <div class="inspector-field"><label for="ed-sms-slot">绑定敏感槽位 (bindSecretSlot)</label><input id="ed-sms-slot" name="smsBindSecretSlot" type="text" value="${escapeHtml(op.bindSecretSlot || "")}"></div>
      <div class="inspector-field"><label for="ed-sms-var">绑定普通变量 (bindVar)</label><input id="ed-sms-var" name="smsBindVar" type="text" value="${escapeHtml(op.bindVar || "")}"></div>`;
  } else if (op.kind === "branch") {
    const c = op.condition || {};
    opFieldsHtml = `<div class="inspector-field"><label for="ed-br-route">检测目标端</label><select id="ed-br-route" name="condRoute"><option value="">同步骤端</option>${FLOW_ROUTES.map(r => `<option value="${r}"${c.route === r ? " selected" : ""}>${escapeHtml(ROUTE_LABELS[r])}</option>`).join("")}</select></div>
      <div class="inspector-field"><label for="ed-br-op">比较运算符</label><select id="ed-br-op" name="condOperator">${["exists", "eq", "neq", "contains", "matches", "gt", "lt"].map(o => `<option value="${o}"${(c.operator || "exists") === o ? " selected" : ""}>${o}</option>`).join("")}</select></div>
      <div class="inspector-field"><label for="ed-br-var">变量名 (varName)</label><input id="ed-br-var" name="condVarName" type="text" value="${escapeHtml(c.varName || "")}"></div>
      <div class="inspector-field"><label for="ed-br-val">比较值 (value)</label><input id="ed-br-val" name="condValue" type="text" value="${escapeHtml(c.value ?? "")}"></div>
      <div class="inspector-field full"><label for="ed-br-ta">页面包含文本 (textAppears)</label><input id="ed-br-ta" name="condTextAppears" type="text" value="${escapeHtml(c.textAppears || "")}"></div>
      <div class="inspector-field full"><label for="ed-br-tm">页面匹配正则 (textMatches)</label><input id="ed-br-tm" name="condTextMatches" type="text" value="${escapeHtml(c.textMatches || "")}"></div>
      <div class="inspector-field full"><label for="ed-br-um">URL 匹配正则 (urlMatches)</label><input id="ed-br-um" name="condUrlMatches" type="text" value="${escapeHtml(c.urlMatches || "")}"></div>
      <div class="inspector-field full"><label class="flows-check-label"><input name="condNot" type="checkbox"${c.not ? " checked" : ""}>条件取反 (NOT)</label></div>`;
  }

  let locatorFieldsHtml = "";
  if (step.route === "browser" || step.route === "electron") {
    locatorFieldsHtml = `<div class="inspector-grid">
      <div class="inspector-field"><label>role</label><input name="locRole" type="text" value="${escapeHtml(bLoc.role || "")}" placeholder="button / textbox"></div>
      <div class="inspector-field"><label>name</label><input name="locName" type="text" value="${escapeHtml(bLoc.name || "")}" placeholder="可见名称"></div>
      <div class="inspector-field"><label>data-testid</label><input name="locTestid" type="text" value="${escapeHtml(bLoc.testid || bLoc.attributes?.["data-testid"] || "")}"></div>
      <div class="inspector-field"><label>aria-label</label><input name="locAria" type="text" value="${escapeHtml(bLoc.attributes?.["aria-label"] || "")}"></div>
      <div class="inspector-field full"><label>cssHint</label><input name="locCssHint" type="text" value="${escapeHtml(bLoc.cssHint || "")}" placeholder="button.submit"></div>
      <div class="inspector-field"><label>nearText / 锚点</label><input name="locNearText" type="text" value="${escapeHtml(bLoc.nearText || "")}"></div>
      <div class="inspector-field"><label>anchorText</label><input name="locAnchorText" type="text" value="${escapeHtml(bLoc.anchorText || "")}"></div>
      ${step.route === "electron" ? `<div class="inspector-field"><label>Electron appId</label><input name="locAppId" type="text" value="${escapeHtml(loc.electron?.appId || "")}"></div><div class="inspector-field"><label>CDP Port</label><input name="locCdpPort" type="number" value="${loc.electron?.cdpPort ?? ""}"></div>` : ""}
    </div>`;
  } else if (step.route === "desktop") {
    locatorFieldsHtml = `<div class="inspector-grid">
      <div class="inspector-field"><label>processName</label><input name="locProcessName" type="text" value="${escapeHtml(dLoc.processName || "")}"></div>
      <div class="inspector-field"><label>automationId</label><input name="locAutomationId" type="text" value="${escapeHtml(dLoc.automationId || "")}"></div>
      <div class="inspector-field"><label>role</label><input name="locRole" type="text" value="${escapeHtml(dLoc.role || "")}"></div>
      <div class="inspector-field"><label>title</label><input name="locTitle" type="text" value="${escapeHtml(dLoc.title || "")}"></div>
      <div class="inspector-field"><label>name / text</label><input name="locName" type="text" value="${escapeHtml(dLoc.name || dLoc.text || "")}"></div>
      <div class="inspector-field"><label>nearText</label><input name="locNearText" type="text" value="${escapeHtml(dLoc.nearText || "")}"></div>
    </div>`;
  } else if (step.route === "phone") {
    locatorFieldsHtml = `<div class="inspector-grid">
      <div class="inspector-field full"><label>resourceId</label><input name="locResourceId" type="text" value="${escapeHtml(pLoc.resourceId || "")}"></div>
      <div class="inspector-field"><label>text</label><input name="locText" type="text" value="${escapeHtml(pLoc.text || "")}"></div>
      <div class="inspector-field"><label>label / contentDesc</label><input name="locLabel" type="text" value="${escapeHtml(pLoc.label || pLoc.description || "")}"></div>
      <div class="inspector-field"><label>packageName</label><input name="locPackageName" type="text" value="${escapeHtml(pLoc.packageName || "")}"></div>
      <div class="inspector-field"><label>nearText</label><input name="locNearText" type="text" value="${escapeHtml(pLoc.nearText || "")}"></div>
    </div>`;
  } else if (step.route === "gpui") {
    locatorFieldsHtml = `<div class="inspector-grid">
      <div class="inspector-field"><label>targetId</label><input name="locTargetId" type="text" value="${escapeHtml(gLoc.targetId || "")}"></div>
      <div class="inspector-field"><label>elementId</label><input name="locElementId" type="text" value="${escapeHtml(gLoc.elementId || "")}"></div>
      <div class="inspector-field"><label>role</label><input name="locRole" type="text" value="${escapeHtml(gLoc.role || "")}"></div>
      <div class="inspector-field"><label>name / label</label><input name="locName" type="text" value="${escapeHtml(gLoc.name || gLoc.label || gLoc.text || "")}"></div>
    </div>`;
  } else if (step.route === "remote") {
    locatorFieldsHtml = `<div class="inspector-grid">
      <div class="inspector-field"><label>targetKind</label><select name="locTargetKind"><option value="browser"${(rLoc.targetKind || "browser") === "browser" ? " selected" : ""}>browser</option><option value="window"${rLoc.targetKind === "window" ? " selected" : ""}>window</option></select></div>
      <div class="inspector-field"><label>role</label><input name="locRole" type="text" value="${escapeHtml(rLoc.role || "")}"></div>
      <div class="inspector-field"><label>name / title</label><input name="locName" type="text" value="${escapeHtml(rLoc.name || rLoc.title || "")}"></div>
      <div class="inspector-field"><label>automationId</label><input name="locAutomationId" type="text" value="${escapeHtml(rLoc.automationId || "")}"></div>
      <div class="inspector-field full"><label>cssHint</label><input name="locCssHint" type="text" value="${escapeHtml(rLoc.cssHint || "")}"></div>
    </div>`;
  }

  return `<aside class="flows-inspector" aria-label="步骤检查器">
    <div class="flows-inspector-head">
      <h3 title="${escapeHtml(step.id)}">步骤检查器 · ${escapeHtml(step.id)}</h3>
      <button type="button" class="btn-icon" data-action="close-inspector" aria-label="关闭检查器">×</button>
    </div>
    <form id="form-step-editor" class="flows-inspector-body">
      <div class="inspector-section">
        <h4>基本属性</h4>
        <div class="inspector-grid">
          <div class="inspector-field">
            <label for="ed-id">步骤 ID</label>
            <input id="ed-id" name="id" type="text" required value="${escapeHtml(step.id)}">
          </div>
          <div class="inspector-field">
            <label for="ed-route">目标端 (route)</label>
            <select id="ed-route" name="route">
              ${FLOW_ROUTES.map(r => `<option value="${r}"${step.route === r ? " selected" : ""}>${escapeHtml(ROUTE_LABELS[r])}</option>`).join("")}
            </select>
          </div>
          <div class="inspector-field full">
            <label for="ed-intent">步骤意图 (intent)</label>
            <input id="ed-intent" name="intent" type="text" required value="${escapeHtml(step.intent)}">
          </div>
          <div class="inspector-field">
            <label for="ed-effect">副作用等级</label>
            <select id="ed-effect" name="effect">
              ${FLOW_EFFECTS.map(ef => `<option value="${ef}"${step.effect === ef ? " selected" : ""}>${escapeHtml(EFFECT_LABELS[ef])}</option>`).join("")}
            </select>
          </div>
          <div class="inspector-field">
            <label for="ed-heal">自愈策略</label>
            <select id="ed-heal" name="healPolicy">
              ${FLOW_HEAL_POLICIES.map(hp => `<option value="${hp}"${step.healPolicy === hp ? " selected" : ""}>${hp}</option>`).join("")}
            </select>
          </div>
          <div class="inspector-field">
            <label for="ed-onerror">出错策略 (onError)</label>
            <select id="ed-onerror" name="onError">
              ${FLOW_ON_ERROR_POLICIES.map(oe => `<option value="${oe}"${(step.onError || "abort") === oe ? " selected" : ""}>${oe}</option>`).join("")}
            </select>
          </div>
          <div class="inspector-field">
            <label class="flows-check-label"><input name="optional" type="checkbox"${step.optional ? " checked" : ""}>允许跳过 (optional)</label>
          </div>
        </div>
      </div>

      <div class="inspector-section">
        <h4>动作操作 (op)</h4>
        <div class="inspector-grid">
          <div class="inspector-field full">
            <label for="ed-op-kind">动作类型 (op.kind)</label>
            <select id="ed-op-kind" name="opKind">
              ${OP_KINDS.map(k => `<option value="${k}"${op.kind === k ? " selected" : ""}>${k}</option>`).join("")}
            </select>
          </div>
          ${opFieldsHtml}
        </div>
      </div>

      <div class="inspector-section">
        <h4>多阶语义定位器 (${escapeHtml(ROUTE_LABELS[step.route])})</h4>
        ${locatorFieldsHtml}
      </div>

      <div class="inspector-section">
        <h4>安全门禁与重试</h4>
        <div class="inspector-grid">
          <div class="inspector-field full">
            <label class="flows-check-label"><input name="gateEnabled" type="checkbox"${step.sideEffectGate?.enabled ? " checked" : ""}>启用 side_effect_gate 人工确认门禁</label>
          </div>
          <div class="inspector-field">
            <label>门禁分类</label>
            <select name="gateCategory">
              ${["submit", "payment", "send", "delete", "custom"].map(cat => `<option value="${cat}"${(step.sideEffectGate?.category || "submit") === cat ? " selected" : ""}>${cat}</option>`).join("")}
            </select>
          </div>
          <div class="inspector-field">
            <label>重试次数 (maxAttempts)</label>
            <input name="retryMax" type="number" min="1" max="10" value="${step.retry?.maxAttempts ?? 1}">
          </div>
          <div class="inspector-field full">
            <label>门禁提示说明</label>
            <input name="gateReason" type="text" value="${escapeHtml(step.sideEffectGate?.reason || "")}" placeholder="为何该步骤需要人工确认">
          </div>
          <div class="inspector-field">
            <label>重试退避 (backoffMs)</label>
            <input name="retryBackoff" type="number" min="0" max="30000" value="${step.retry?.backoffMs ?? 300}">
          </div>
          <div class="inspector-field">
            <label>提取变量 (步骤级 extract.as)</label>
            <input name="stepExtractAs" type="text" value="${escapeHtml(step.extract?.as || "")}" placeholder="可选">
          </div>
        </div>
      </div>
    </form>
    <div class="flows-inspector-footer">
      <button type="button" data-action="close-inspector">取消</button>
      <button type="submit" form="form-step-editor" class="primary">应用修改</button>
    </div>
  </aside>`;
}

function renderBody(): void {
  const body = document.getElementById("flows-body")!;
  const flow = state.draft;

  if (!flow) {
    body.className = "flows-body";
    body.innerHTML = `<div class="flows-empty-stage">
      <div class="flows-empty-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 6h7M6 8.5v4.5a5 5 0 0 0 5 5h4.5"/><path d="m13.5 15.5 2 2.5-2 2.5"/></svg>
      </div>
      <h2>把高频跨端操作沉淀为肌肉记忆工作流</h2>
      <p>在左侧选择一条工作流，或新建 / 导入一条涵盖 Browser、Electron、Desktop、Phone、GPUI 与 Remote 的可执行工作流。支持 Dry-Run 演练、安全门禁审批与四阶语义自愈。</p>
      <div class="flows-empty-actions">
        <button type="button" class="primary" data-action="create-sample">+ 创建示例跨端工作流</button>
        <button type="button" data-action="open-new">新建空白工作流</button>
        <button type="button" data-action="open-import">导入 JSON</button>
      </div>
    </div>`;
    return;
  }

  const inspectorOpen =
    state.inspectorMode === "meta" ||
    (state.inspectorMode === "step" && Boolean(getStepAt(flow, state.selectedStep)));
  body.className = `flows-body${inspectorOpen ? " inspector-open" : ""}`;

  const stepsHtml = flow.steps.length
    ? flow.steps
        .map((step, index) => {
          const loc: StepLocation = { index };
          const selected =
            state.inspectorMode === "step" && stepLocationKey(state.selectedStep) === stepLocationKey(loc);
          const live = state.liveStepStatus[step.id];
          const statusCls = live ? ` status-${live.healed ? "healed" : live.status}` : "";
          return `<div class="flow-step-row${selected ? " is-selected" : ""}${statusCls}">
            <div class="flow-step-rail">
              <span class="flow-step-index">${index + 1}</span>
              <span class="flow-step-connector" aria-hidden="true"></span>
            </div>
            ${renderStepCardHtml(step, loc, flow.steps.length, false)}
          </div>`;
        })
        .join("")
    : `<div class="flows-empty-stage">
        <h2>还没有步骤</h2>
        <p>使用上方“+ 添加步骤”快速插入跨端操作、短信验证码提取或 if / else 条件分支。</p>
      </div>`;

  body.innerHTML = `<section class="flows-canvas" aria-label="步骤时间线">
      <div class="flows-canvas-head">
        <div class="flows-canvas-title">
          <h3>步骤时间线</h3>
          <span class="badge">${flow.steps.length} 步</span>
          ${state.dirty ? `<span class="badge badge-canary">未保存修改</span>` : ""}
        </div>
        <div class="flows-canvas-actions">
          <div class="flows-add-step-wrap">
            <select id="flows-step-preset" class="flows-preset-select" aria-label="选择步骤模板">
              ${STEP_PRESETS.map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join("")}
            </select>
            <button type="button" class="primary btn-compact" data-action="add-preset-step">+ 添加步骤</button>
          </div>
          <button type="button" class="btn-compact" data-action="open-meta">基础设置</button>
        </div>
      </div>
      <div class="flows-timeline">${stepsHtml}</div>
    </section>
    ${inspectorOpen ? renderStepInspector(flow) : ""}`;
}

function getActiveReceipt(): FlowRunReceipt | null {
  if (state.selectedReceiptId) {
    if (state.lastRunResult?.receipt.runId === state.selectedReceiptId) {
      return state.lastRunResult.receipt;
    }
    const found = state.detail?.recentRuns.find(r => r.runId === state.selectedReceiptId);
    if (found) return found;
  }
  if (state.lastRunResult?.receipt) return state.lastRunResult.receipt;
  return state.detail?.recentRuns[0] || null;
}

function renderConsole(): void {
  const container = document.getElementById("flows-console")!;
  const flow = state.draft;
  container.hidden = !flow;
  if (!flow) {
    container.innerHTML = "";
    return;
  }

  container.className = `flows-console${state.consoleCollapsed ? " collapsed" : ""}`;
  const activeReceipt = getActiveReceipt();
  const extractedObj =
    (state.lastRunResult?.receipt.runId === activeReceipt?.runId ? state.lastRunResult?.extracted : undefined) ||
    activeReceipt?.extracted ||
    {};
  const extractedEntries = Object.entries(extractedObj);
  const patches = state.detail?.patches || [];
  const pendingPatches = patches.filter(p => p.status === "canary");
  const healHistory = state.detail?.healHistory || [];
  const versions = state.detail?.versions || [];

  let bodyHtml = "";
  if (state.consoleTab === "run") {
    const recentRuns = state.detail?.recentRuns || [];
    const historyChips = recentRuns.length
      ? `<div class="run-summary-strip">
          <span class="muted">历史记录：</span>
          ${recentRuns
            .slice(0, 6)
            .map(r => `<button type="button" class="btn-compact${activeReceipt?.runId === r.runId ? " primary" : ""}" data-select-receipt="${escapeHtml(r.runId)}">${r.dryRun ? "演练" : "实跑"} · ${escapeHtml(RUN_STATUS_LABELS[r.status] || r.status)} (${formatDuration(r.durationMs)})</button>`)
            .join("")}
        </div>`
      : "";

    const approvalBox =
      activeReceipt?.status === "paused_for_approval"
        ? `<div class="run-approval-box">
            <span>🛡 安全门禁已拦截步骤 <strong>${escapeHtml(activeReceipt.pausedStep?.id || "")}</strong>（${escapeHtml(activeReceipt.pausedStep?.gateReason || activeReceipt.pausedStep?.intent || "高危写操作需确认")}）</span>
            <button type="button" class="primary btn-compact" data-action="approve-and-rerun">放行高危写操作并重试</button>
          </div>`
        : "";

    const dryRunPlan =
      state.lastRunResult?.receipt.runId === activeReceipt?.runId && Array.isArray(state.lastRunResult?.plan)
        ? state.lastRunResult.plan
        : null;
    const gatedCount = dryRunPlan ? dryRunPlan.filter(s => s.requiresApproval || s.sideEffectGateEnabled).length : 0;

    const summaryStrip = activeReceipt
      ? `<div class="run-summary-strip">
          <span class="run-status-pill run-status-${escapeHtml(activeReceipt.status)}">${escapeHtml(RUN_STATUS_LABELS[activeReceipt.status] || activeReceipt.status)}</span>
          <span class="badge">${activeReceipt.dryRun ? "Dry-Run 模拟演练" : "实机执行"}</span>
          <span class="badge">耗时 ${formatDuration(activeReceipt.durationMs)}</span>
          <span class="badge">Run ID: ${escapeHtml(activeReceipt.runId)}</span>
          ${dryRunPlan ? `<span class="badge badge-canary">安全门禁步骤 ${gatedCount} / ${dryRunPlan.length}</span>` : ""}
          ${activeReceipt.errorMessage ? `<span class="badge badge-status-degraded">${escapeHtml(activeReceipt.errorMessage)}</span>` : ""}
        </div>`
      : state.running
        ? `<div class="run-summary-strip"><span class="badge">正在执行工作流，实时接收步骤事件…</span></div>`
        : `<p class="flows-console-empty">尚未执行此工作流。点击上方“模拟演练”安全校验全流程，或点击“执行”运行。</p>`;

    const stepRows = activeReceipt?.steps?.length
      ? activeReceipt.steps
          .map(
            (st, idx) => `<div class="run-step-item">
              <span class="badge">#${idx + 1}</span>
              <span class="route-badge route-${escapeHtml(st.route)}">${escapeHtml(ROUTE_LABELS[st.route as FlowRoute] || st.route)}</span>
              <code>${escapeHtml(st.id)}</code>
              <span class="badge badge-op">${escapeHtml(st.opKind)}</span>
              <span class="run-status-pill run-status-${escapeHtml(st.healed ? "healed" : st.status)}">${escapeHtml(st.healed ? "已自愈" : RUN_STATUS_LABELS[st.status] || st.status)}</span>
              <span class="muted">${formatDuration(st.durationMs)}</span>
              ${st.healTier ? `<span class="badge badge-heal">${escapeHtml(st.healTier)}${st.healConfidence !== undefined ? ` ${Math.round(st.healConfidence * 100)}%` : ""}</span>` : ""}
              ${st.branchTaken ? `<span class="badge">分支: ${escapeHtml(st.branchTaken)}</span>` : ""}
              ${st.errorMessage || st.skipReason ? `<span class="run-step-msg">${escapeHtml(st.errorMessage || st.skipReason)}</span>` : ""}
            </div>`
          )
          .join("")
      : state.liveEvents.length
        ? state.liveEvents
            .map(
              ev => `<div class="run-step-item">
                <span class="badge badge-op">${escapeHtml(ev.type)}</span>
                ${ev.stepId ? `<code>${escapeHtml(ev.stepId)}</code>` : ""}
                ${ev.route ? `<span class="route-badge route-${ev.route}">${escapeHtml(ROUTE_LABELS[ev.route])}</span>` : ""}
                ${ev.durationMs !== undefined ? `<span class="muted">${formatDuration(ev.durationMs)}</span>` : ""}
                ${ev.errorMessage ? `<span class="run-step-msg">${escapeHtml(ev.errorMessage)}</span>` : ""}
              </div>`
            )
            .join("")
        : "";

    bodyHtml = `${historyChips}${approvalBox}${summaryStrip}<div class="run-step-log">${stepRows}</div>`;
  } else if (state.consoleTab === "vars") {
    bodyHtml = extractedEntries.length
      ? `<div class="vars-grid">
          ${extractedEntries
            .map(([k, v]) => {
              const isRedacted = String(v) === "<REDACTED_SECRET>" || /secret|otp|token|password/i.test(k);
              const display = isRedacted ? "<REDACTED_SECRET>" : typeof v === "string" ? v : JSON.stringify(v, null, 2);
              return `<div class="var-card">
                <div class="var-card-key">${escapeHtml(k)} ${isRedacted ? `<span class="badge badge-secret">已脱敏</span>` : ""}</div>
                <div class="var-card-val">${escapeHtml(display)}</div>
              </div>`;
            })
            .join("")}
        </div>`
      : `<p class="flows-console-empty">本次运行暂无提取变量。在步骤中使用 extract 或 sms.wait_code 后，结果会显示在此处（敏感槽位强制脱敏）。</p>`;
  } else {
    const patchesHtml = pendingPatches.length
      ? pendingPatches
          .map(
            (patch: CanaryPatch) => `<div class="patch-card">
              <div class="flow-step-card-top">
                <div class="flow-step-badges">
                  <code>${escapeHtml(patch.stepId)}</code>
                  ${patch.tier ? `<span class="badge badge-heal">${escapeHtml(patch.tier)}</span>` : ""}
                  ${patch.confidence !== undefined ? `<span class="badge">${Math.round(patch.confidence * 100)}%</span>` : ""}
                  <span class="badge badge-canary">验证 ${patch.passCount}/${patch.requiredPasses}</span>
                </div>
                <button type="button" class="primary btn-compact" data-approve-patch="${escapeHtml(patch.patchId)}">审批晋升</button>
              </div>
              <div class="patch-diff">
                <div class="patch-diff-old">- ${escapeHtml(summarizeLocatorJson(patch.originalLocator))}</div>
                <div class="patch-diff-new">+ ${escapeHtml(summarizeLocatorJson(patch.proposedLocator))}</div>
              </div>
              <span class="muted">${escapeHtml(patch.reason)}</span>
            </div>`
          )
          .join("")
      : `<p class="flows-console-empty">当前没有待审批的 Canary 自愈补丁。</p>`;

    const historyHtml = healHistory.length
      ? healHistory
          .map((item: FlowHealHistoryEntry) => {
            const pct = Math.max(0, Math.min(100, Math.round((item.confidence <= 1 ? item.confidence * 100 : item.confidence))));
            return `<div class="heal-entry-card">
              <div class="flow-step-card-top">
                <div class="flow-step-badges">
                  <span class="route-badge route-${item.route}">${escapeHtml(ROUTE_LABELS[item.route] || item.route)}</span>
                  <code>${escapeHtml(item.stepId)}</code>
                  <span class="badge badge-op">${escapeHtml(item.tier)}</span>
                  <span class="badge ${item.writtenBack ? "badge-heal" : "badge-canary"}">${item.writtenBack ? "已自动回写" : "Canary 候选"}</span>
                </div>
                <span class="muted">${escapeHtml(formatTime(item.timestamp))}</span>
              </div>
              <div class="heal-conf-row">
                <progress class="heal-conf-bar" max="100" value="${pct}"></progress>
                <span>置信度 ${pct}%</span>
              </div>
              <span class="muted">${escapeHtml(item.reason)}</span>
            </div>`;
          })
          .join("")
      : `<p class="flows-console-empty">尚无语义自愈审计记录。开启“只读自愈”运行并触发漂移修复后，四阶定位轨迹将记录在此。</p>`;

    const latestVersion = state.detail?.flow.flowVersion ?? flow.flowVersion ?? 1;
    const versionsHtml = versions.length
      ? [...versions]
          .reverse()
          .map(
            v => `<div class="version-card">
              <div class="version-card-meta">
                <strong>v${v.flowVersion} ${v.flowVersion === latestVersion ? `<span class="badge badge-status-stable">当前</span>` : ""}</strong>
                <span class="muted">${escapeHtml(v.revision.slice(0, 19))} · ${escapeHtml(formatTime(v.savedAt))}</span>
              </div>
              ${v.flowVersion !== latestVersion ? `<button type="button" class="btn-compact" data-rollback-version="${v.flowVersion}">回滚到此版本</button>` : ""}
            </div>`
          )
          .join("")
      : `<p class="flows-console-empty">保存修改后自动创建不可变版本快照。</p>`;

    bodyHtml = `<div class="heal-columns">
      <div class="heal-section"><h4>待审批 Canary 补丁 (${pendingPatches.length})</h4>${patchesHtml}</div>
      <div class="heal-section"><h4>语义自愈审计轨迹 (${healHistory.length})</h4>${historyHtml}</div>
      <div class="heal-section"><h4>版本历史与回滚 (${versions.length})</h4>${versionsHtml}</div>
    </div>`;
  }

  container.innerHTML = `<div class="flows-console-bar">
      <div class="flows-console-tabs" role="tablist">
        <button type="button" role="tab" class="flows-console-tab${state.consoleTab === "run" ? " active" : ""}" data-console-tab="run">运行进度 & 日志</button>
        <button type="button" role="tab" class="flows-console-tab${state.consoleTab === "vars" ? " active" : ""}" data-console-tab="vars">提取变量 (${extractedEntries.length})</button>
        <button type="button" role="tab" class="flows-console-tab${state.consoleTab === "heal" ? " active" : ""}" data-console-tab="heal">语义自愈审计轨迹 (${pendingPatches.length + healHistory.length})</button>
      </div>
      <button type="button" class="btn-compact" data-action="toggle-console">${state.consoleCollapsed ? "展开面板" : "收起"}</button>
    </div>
    <div class="flows-console-body">${bodyHtml}</div>`;
}

function renderAll(): void {
  renderSidebar();
  renderTopbar();
  renderRecordBar();
  renderRunBar();
  renderBanner();
  renderBody();
  renderConsole();
}

function syncParamDefaults(flow: FlowIRv1 | null): void {
  if (!flow) {
    state.paramValues = {};
    return;
  }
  const next: Record<string, string> = {};
  for (const [k, def] of Object.entries(flow.parameters || {})) {
    if (state.paramValues[k] !== undefined) {
      next[k] = state.paramValues[k];
    } else if (def.default !== undefined) {
      next[k] = String(def.default);
    } else {
      next[k] = "";
    }
  }
  state.paramValues = next;
}

async function selectFlow(name: string, version?: number): Promise<void> {
  try {
    const detail = await api.get(name, version);
    state.selectedName = name;
    state.viewingVersion = version ?? detail.flow.flowVersion ?? 1;
    state.detail = detail;
    state.draft = cloneFlow(detail.flow);
    state.dirty = false;
    state.inspectorMode = "none";
    state.selectedStep = null;
    state.liveStepStatus = {};
    state.liveEvents = [];
    state.lastRunResult = null;
    state.selectedReceiptId = detail.recentRuns[0]?.runId || null;
    syncParamDefaults(state.draft);
    renderAll();
  } catch (cause) {
    setBanner("error", `加载工作流失败：${cleanError(cause)}`);
  }
}

async function refreshSnapshot(preferredName?: string): Promise<void> {
  try {
    const snapshot = await api.list();
    state.snapshot = snapshot;
    state.recording = snapshot.recording;
    const targetName = preferredName ?? state.selectedName;
    if (targetName && snapshot.flows.some(f => f.name === targetName)) {
      if (!state.dirty || preferredName) {
        await selectFlow(targetName);
        return;
      }
    } else if (snapshot.flows.length > 0) {
      await selectFlow(snapshot.flows[0].name);
      return;
    } else {
      state.selectedName = null;
      state.detail = null;
      state.draft = null;
      state.dirty = false;
      state.inspectorMode = "none";
      state.selectedStep = null;
    }
    renderAll();
  } catch (cause) {
    setBanner("error", `无法读取工作流列表：${cleanError(cause)}`);
  }
}

function collectRuntimeParams(): Record<string, unknown> {
  const flow = state.draft;
  if (!flow) return {};
  const result: Record<string, unknown> = {};
  for (const [k, def] of Object.entries(flow.parameters || {})) {
    const raw = state.paramValues[k];
    if (raw === undefined || raw === "") continue;
    if (def.type === "integer") result[k] = Number.parseInt(raw, 10);
    else if (def.type === "number") result[k] = Number(raw);
    else if (def.type === "boolean") result[k] = raw === "true" || raw === "1";
    else result[k] = raw;
  }
  return result;
}

async function saveCurrentFlow(silent = false): Promise<boolean> {
  if (!state.draft) return false;
  try {
    const saved = await api.save(state.draft);
    state.detail = saved.detail;
    state.draft = cloneFlow(saved.flow);
    state.viewingVersion = saved.flow.flowVersion ?? 1;
    state.dirty = false;
    syncParamDefaults(state.draft);
    if (!silent) {
      setBanner("success", `已保存 "${saved.flow.name}"（v${saved.flow.flowVersion ?? 1}）。`);
    }
    renderAll();
    return true;
  } catch (cause) {
    setBanner("error", `保存失败：${cleanError(cause)}`);
    return false;
  }
}

async function runCurrentFlow(dryRun: boolean): Promise<void> {
  if (!state.draft || state.running) return;
  if (state.dirty) {
    const ok = await saveCurrentFlow(true);
    if (!ok) return;
  }
  state.running = true;
  state.liveStepStatus = {};
  state.liveEvents = [];
  state.consoleTab = "run";
  state.consoleCollapsed = false;
  clearBanner();
  renderAll();

  try {
    const cdpNum = state.targetOptions.cdpPort.trim() ? Number(state.targetOptions.cdpPort.trim()) : undefined;
    const req = {
      name: state.draft.name,
      params: collectRuntimeParams(),
      healMode: state.healMode,
      autoHealWriteBack: state.autoHealWriteBack,
      approveWrites: state.approveWrites,
      ...(state.targetOptions.profile.trim() ? { profile: state.targetOptions.profile.trim() } : {}),
      ...(cdpNum && Number.isFinite(cdpNum) ? { cdpPort: cdpNum } : {}),
      ...(state.targetOptions.device.trim() ? { device: state.targetOptions.device.trim() } : {}),
      ...(state.targetOptions.windowId.trim() ? { windowId: state.targetOptions.windowId.trim() } : {}),
      ...(state.targetOptions.gpuiTarget.trim() ? { gpuiTarget: state.targetOptions.gpuiTarget.trim() } : {}),
      ...(state.targetOptions.remoteSession.trim() ? { remoteSession: state.targetOptions.remoteSession.trim() } : {})
    };
    const result = dryRun ? await api.dryRun(req) : await api.run(req);
    state.lastRunResult = result;
    state.selectedReceiptId = result.receipt.runId;
    for (const st of result.receipt.steps || []) {
      state.liveStepStatus[st.id] = {
        status: st.status,
        durationMs: st.durationMs,
        healed: st.healed,
        message: st.errorMessage
      };
    }
    const detail = await api.get(state.draft.name);
    state.detail = detail;
    if (!state.dirty) {
      state.draft = cloneFlow(detail.flow);
      state.viewingVersion = detail.flow.flowVersion ?? 1;
    }
    if (result.status === "paused_for_approval") {
      setBanner("warn", result.approvalHint || "已到达安全门禁步骤，等待人工确认或勾选“放行高危写操作”。");
    } else if (result.ok) {
      setBanner("success", dryRun ? `模拟演练通过（耗时 ${formatDuration(result.receipt.durationMs)}）。` : `执行完成（耗时 ${formatDuration(result.receipt.durationMs)}）。`);
    } else {
      setBanner("error", result.message || `执行未成功（状态：${result.status}）。`);
    }
  } catch (cause) {
    setBanner("error", `${dryRun ? "模拟演练" : "执行"}失败：${cleanError(cause)}`);
  } finally {
    state.running = false;
    renderAll();
  }
}

function applyStepForm(form: HTMLFormElement): void {
  if (!state.draft || !state.selectedStep) return;
  const container = getStepsContainer(state.draft, state.selectedStep);
  if (!container) return;
  const existing = container[state.selectedStep.index];
  if (!existing) return;

  const fd = new FormData(form);
  const str = (k: string): string => String(fd.get(k) ?? "").trim();
  const num = (k: string): number | undefined => {
    const raw = str(k);
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const checked = (k: string): boolean => fd.get(k) === "on";

  const route = (str("route") || existing.route) as FlowRoute;
  const opKind = (str("opKind") || existing.op.kind) as FlowStepOp["kind"];

  let op: FlowStepOp;
  switch (opKind) {
    case "open":
      op = { kind: "open", url: str("opUrl") || "https://example.com" };
      break;
    case "click":
      op = {
        kind: "click",
        button: (str("opButton") || "left") as "left" | "right" | "middle",
        ...(checked("opDouble") ? { double: true } : {})
      };
      break;
    case "fill":
    case "type":
      op = { kind: opKind, value: String(fd.get("opValue") ?? ""), ...(checked("opClearFirst") ? { clearFirst: true } : {}) };
      break;
    case "select":
      op = { kind: "select", value: String(fd.get("opValue") ?? "") };
      break;
    case "press": {
      const keys = str("opKeys")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
      op = { kind: "press", ...(keys.length ? { keys } : { key: str("opKey") || "Enter" }) };
      break;
    }
    case "scroll":
      op = {
        kind: "scroll",
        direction: (str("opDirection") || "down") as "up" | "down" | "left" | "right" | "forward" | "backward",
        ...(num("opAmount") !== undefined ? { amount: num("opAmount") } : {})
      };
      break;
    case "wait":
      op = {
        kind: "wait",
        ...(num("opTimeoutMs") !== undefined ? { timeoutMs: num("opTimeoutMs") } : {}),
        ...(str("opTextAppears") ? { textAppears: str("opTextAppears") } : {}),
        ...(str("opUrlMatches") ? { urlMatches: str("opUrlMatches") } : {})
      };
      break;
    case "wait_for":
      op = {
        kind: "wait_for",
        ...(num("opTimeoutMs") !== undefined ? { timeoutMs: num("opTimeoutMs") } : {}),
        ...(num("opPollMs") !== undefined ? { pollIntervalMs: num("opPollMs") } : {}),
        ...(str("opTextAppears") ? { textAppears: str("opTextAppears") } : {}),
        ...(str("opTextMatches") ? { textMatches: str("opTextMatches") } : {}),
        ...(str("opUrlMatches") ? { urlMatches: str("opUrlMatches") } : {}),
        ...(str("opVarName") ? { varName: str("opVarName") } : {}),
        ...(str("opVarValue") ? { value: str("opVarValue") } : {})
      };
      break;
    case "extract":
      op = {
        kind: "extract",
        as: str("opAs") || "extracted_value",
        mode: (str("opMode") || "text") as "text" | "value" | "attribute" | "url" | "json" | "regex",
        ...(str("opAttribute") ? { attribute: str("opAttribute") } : {}),
        ...(str("opRegex") ? { regex: str("opRegex") } : {}),
        ...(str("opJsonPath") ? { jsonPath: str("opJsonPath") } : {}),
        ...(checked("opSecret") ? { secret: true } : {})
      };
      break;
    case "site":
      op = {
        kind: "site",
        operation: str("opOperation") || "list",
        ...(str("opPreset") ? { preset: str("opPreset") } : {}),
        ...(str("opAs") ? { as: str("opAs") } : {})
      };
      break;
    case "sms.wait_code":
      op = {
        kind: "sms.wait_code",
        ...(str("smsDevice") ? { device: str("smsDevice") } : {}),
        ...(str("smsSenderPattern") ? { senderPattern: str("smsSenderPattern") } : {}),
        ...(str("smsCodePattern") ? { codePattern: str("smsCodePattern") } : {}),
        ...(num("smsTimeoutSec") !== undefined ? { timeoutSec: num("smsTimeoutSec") } : {}),
        ...(str("smsBindSecretSlot") ? { bindSecretSlot: str("smsBindSecretSlot") } : {}),
        ...(str("smsBindVar") ? { bindVar: str("smsBindVar") } : {})
      };
      break;
    case "branch": {
      const prevBranch = existing.op.kind === "branch" ? existing.op : null;
      const condRoute = str("condRoute") as FlowRoute | "";
      const condition: FlowCondition = {
        ...(condRoute ? { route: condRoute } : {}),
        ...(str("condVarName") ? { varName: str("condVarName") } : {}),
        ...(str("condVarName") ? { operator: (str("condOperator") || "exists") as FlowCondition["operator"] } : {}),
        ...(str("condValue") ? { value: str("condValue") } : {}),
        ...(str("condTextAppears") ? { textAppears: str("condTextAppears") } : {}),
        ...(str("condTextMatches") ? { textMatches: str("condTextMatches") } : {}),
        ...(str("condUrlMatches") ? { urlMatches: str("condUrlMatches") } : {}),
        ...(checked("condNot") ? { not: true } : {})
      };
      op = {
        kind: "branch",
        condition,
        thenSteps: prevBranch?.thenSteps || [],
        ...(prevBranch?.elseSteps ? { elseSteps: prevBranch.elseSteps } : {})
      };
      break;
    }
    default:
      op = { kind: opKind } as FlowStepOp;
      break;
  }

  let locator: FlowLocator | undefined;
  if (route === "browser" || route === "electron") {
    const attrs: Record<string, string> = {};
    if (str("locAria")) attrs["aria-label"] = str("locAria");
    if (str("locTestid")) attrs["data-testid"] = str("locTestid");
    const base = {
      ...(str("locRole") ? { role: str("locRole") } : {}),
      ...(str("locName") ? { name: str("locName") } : {}),
      ...(str("locTestid") ? { testid: str("locTestid") } : {}),
      ...(str("locCssHint") ? { cssHint: str("locCssHint") } : {}),
      ...(str("locNearText") ? { nearText: str("locNearText") } : {}),
      ...(str("locAnchorText") ? { anchorText: str("locAnchorText") } : {}),
      ...(Object.keys(attrs).length ? { attributes: attrs } : {})
    };
    if (route === "electron") {
      const eObj = {
        ...base,
        ...(str("locAppId") ? { appId: str("locAppId") } : {}),
        ...(num("locCdpPort") !== undefined ? { cdpPort: num("locCdpPort") } : {})
      };
      if (Object.keys(eObj).length) locator = { electron: eObj };
    } else if (Object.keys(base).length) {
      locator = { browser: base };
    }
  } else if (route === "desktop") {
    const dObj = {
      ...(str("locProcessName") ? { processName: str("locProcessName") } : {}),
      ...(str("locAutomationId") ? { automationId: str("locAutomationId") } : {}),
      ...(str("locRole") ? { role: str("locRole") } : {}),
      ...(str("locTitle") ? { title: str("locTitle") } : {}),
      ...(str("locName") ? { name: str("locName") } : {}),
      ...(str("locNearText") ? { nearText: str("locNearText") } : {})
    };
    if (Object.keys(dObj).length) locator = { desktop: dObj };
  } else if (route === "phone") {
    const pObj = {
      ...(str("locResourceId") ? { resourceId: str("locResourceId") } : {}),
      ...(str("locText") ? { text: str("locText") } : {}),
      ...(str("locLabel") ? { label: str("locLabel") } : {}),
      ...(str("locPackageName") ? { packageName: str("locPackageName") } : {}),
      ...(str("locNearText") ? { nearText: str("locNearText") } : {})
    };
    if (Object.keys(pObj).length) locator = { phone: pObj };
  } else if (route === "gpui") {
    const gObj = {
      ...(str("locTargetId") ? { targetId: str("locTargetId") } : {}),
      ...(str("locElementId") ? { elementId: str("locElementId") } : {}),
      ...(str("locRole") ? { role: str("locRole") } : {}),
      ...(str("locName") ? { name: str("locName") } : {})
    };
    if (Object.keys(gObj).length) locator = { gpui: gObj };
  } else if (route === "remote") {
    const rObj = {
      targetKind: (str("locTargetKind") || "browser") as "browser" | "window",
      ...(str("locRole") ? { role: str("locRole") } : {}),
      ...(str("locName") ? { name: str("locName") } : {}),
      ...(str("locAutomationId") ? { automationId: str("locAutomationId") } : {}),
      ...(str("locCssHint") ? { cssHint: str("locCssHint") } : {})
    };
    if (Object.keys(rObj).length > 1) locator = { remote: rObj };
  }

  const retryMax = num("retryMax") ?? 1;
  const retryBackoff = num("retryBackoff");
  const gateEnabled = checked("gateEnabled");
  const gateCategory = (str("gateCategory") || "submit") as NonNullable<FlowStep["sideEffectGate"]>["category"];
  const gateReason = str("gateReason");
  const stepExtractAs = str("stepExtractAs");

  const updated: FlowStep = {
    ...existing,
    id: str("id") || existing.id,
    route,
    intent: str("intent") || existing.intent,
    effect: (str("effect") || existing.effect) as FlowEffect,
    healPolicy: (str("healPolicy") || existing.healPolicy) as FlowHealPolicy,
    onError: (str("onError") || "abort") as FlowOnErrorPolicy,
    ...(checked("optional") ? { optional: true } : { optional: undefined }),
    op,
    ...(locator ? { locator } : { locator: undefined }),
    ...(retryMax > 1 ? { retry: { maxAttempts: retryMax, ...(retryBackoff !== undefined ? { backoffMs: retryBackoff } : {}) } } : { retry: undefined }),
    ...(gateEnabled
      ? { sideEffectGate: { enabled: true, category: gateCategory, ...(gateReason ? { reason: gateReason } : {}) } }
      : { sideEffectGate: undefined }),
    ...(stepExtractAs ? { extract: { as: stepExtractAs, mode: existing.extract?.mode || "text" } } : { extract: undefined })
  };

  if (updated.optional === undefined) delete updated.optional;
  if (updated.locator === undefined) delete updated.locator;
  if (updated.retry === undefined) delete updated.retry;
  if (updated.sideEffectGate === undefined) delete updated.sideEffectGate;
  if (updated.extract === undefined) delete updated.extract;

  container[state.selectedStep.index] = updated;
  state.dirty = true;
  setBanner("info", `已更新步骤 "${updated.id}"，点击右上角“保存”持久化新版本。`);
  renderAll();
}

function applyMetaForm(form: HTMLFormElement): void {
  if (!state.draft) return;
  const fd = new FormData(form);
  const desc = String(fd.get("description") ?? "").trim();
  const status = String(fd.get("status") ?? state.draft.status) as FlowStatus;
  const origins = String(fd.get("allowedOrigins") ?? "")
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
  const maxSteps = Number(fd.get("maxStepsPerRun") ?? 3);
  const maxRetries = Number(fd.get("maxRetriesPerStep") ?? 2);
  const paramsRaw = String(fd.get("parameters") ?? "{}").trim() || "{}";

  let parsedParams: FlowIRv1["parameters"];
  try {
    const obj = JSON.parse(paramsRaw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error("parameters 必须是 JSON 对象。");
    }
    parsedParams = obj as FlowIRv1["parameters"];
  } catch (cause) {
    setBanner("error", `参数 JSON 解析失败：${cleanError(cause)}`);
    return;
  }

  state.draft.description = desc || undefined;
  state.draft.status = status;
  state.draft.allowedOrigins = origins;
  state.draft.healBudget = {
    maxStepsPerRun: Number.isFinite(maxSteps) ? Math.max(0, Math.floor(maxSteps)) : 3,
    maxRetriesPerStep: Number.isFinite(maxRetries) ? Math.max(0, Math.floor(maxRetries)) : 2
  };
  state.draft.parameters = parsedParams;
  state.dirty = true;
  syncParamDefaults(state.draft);
  setBanner("info", "已更新工作流基础配置，点击右上角“保存”生效。");
  renderAll();
}

function bindEvents(): void {
  root.addEventListener("input", event => {
    const target = event.target as HTMLElement;
    if (target.id === "flows-search") {
      state.search = (target as HTMLInputElement).value;
      renderSidebar();
      return;
    }
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) {
      if (target.dataset.paramKey) {
        state.paramValues[target.dataset.paramKey] = target.value;
        return;
      }
      if (target.dataset.targetKey) {
        const key = target.dataset.targetKey as keyof FlowsUiState["targetOptions"];
        state.targetOptions[key] = target.value;
      }
    }
  });

  root.addEventListener("change", event => {
    const target = event.target as HTMLElement;
    if (target.id === "flows-version-select" && state.selectedName) {
      const ver = Number((target as HTMLSelectElement).value);
      if (Number.isInteger(ver) && ver >= 1) {
        void selectFlow(state.selectedName, ver);
      }
      return;
    }
    if (target.id === "run-heal-mode") {
      state.healMode = (target as HTMLSelectElement).value as "off" | "read-only";
      if (state.healMode === "off") state.autoHealWriteBack = false;
      renderRunBar();
      return;
    }
    if (target.id === "run-auto-writeback") {
      state.autoHealWriteBack = (target as HTMLInputElement).checked;
      return;
    }
    if (target.id === "run-approve-writes") {
      state.approveWrites = (target as HTMLInputElement).checked;
      renderRunBar();
      return;
    }
    if (target.id === "ed-route" || target.id === "ed-op-kind") {
      const form = document.getElementById("form-step-editor") as HTMLFormElement | null;
      if (form) applyStepForm(form);
    }
  });

  root.addEventListener("submit", event => {
    const form = event.target as HTMLFormElement;
    if (form.id === "form-step-editor") {
      event.preventDefault();
      applyStepForm(form);
      return;
    }
    if (form.id === "form-flow-meta") {
      event.preventDefault();
      applyMetaForm(form);
      return;
    }
    if (form.id === "form-new-flow") {
      event.preventDefault();
      const name = (document.getElementById("new-flow-name") as HTMLInputElement).value.trim();
      const desc = (document.getElementById("new-flow-desc") as HTMLInputElement).value.trim();
      const origin = (document.getElementById("new-flow-origin") as HTMLInputElement).value.trim();
      const dlg = document.getElementById("dialog-new-flow") as HTMLDialogElement;
      dlg.close();
      const newFlow: Omit<FlowIRv1, "revision"> = {
        version: FLOW_IR_VERSION,
        schemaVersion: FLOW_SCHEMA_VERSION_V1,
        name,
        ...(desc ? { description: desc } : {}),
        status: "draft",
        allowedOrigins: origin ? [origin] : [],
        parameters: {},
        healBudget: { maxStepsPerRun: 3, maxRetriesPerStep: 2 },
        steps: [
          {
            id: "step_1_open",
            route: "browser",
            effect: "read",
            healPolicy: "read-only",
            intent: "打开初始页面",
            op: { kind: "open", url: origin || "https://example.com" }
          }
        ]
      };
      void api
        .save(newFlow)
        .then(res => {
          setBanner("success", `已创建工作流 "${res.flow.name}"。`);
          return refreshSnapshot(res.flow.name);
        })
        .catch(cause => setBanner("error", `创建失败：${cleanError(cause)}`));
      return;
    }
    if (form.id === "form-import-flow") {
      event.preventDefault();
      const json = (document.getElementById("import-flow-json") as HTMLTextAreaElement).value.trim();
      const nameOverride = (document.getElementById("import-flow-name") as HTMLInputElement).value.trim();
      const overwrite = (document.getElementById("import-flow-overwrite") as HTMLInputElement).checked;
      const dlg = document.getElementById("dialog-import-flow") as HTMLDialogElement;
      if (!json) {
        setBanner("warn", "请先粘贴 JSON 内容，或点击“从本地文件导入…”。");
        return;
      }
      dlg.close();
      void api
        .importJson({ json, nameOverride: nameOverride || undefined, overwrite })
        .then(res => {
          if (res.flow) {
            setBanner("success", `已导入工作流 "${res.flow.name}"。`);
            return refreshSnapshot(res.flow.name);
          }
        })
        .catch(cause => setBanner("error", `导入失败：${cleanError(cause)}`));
      return;
    }
    if (form.id === "form-confirm") {
      event.preventDefault();
      const dlg = document.getElementById("dialog-confirm") as HTMLDialogElement;
      dlg.close();
      const action = pendingConfirmAction;
      pendingConfirmAction = null;
      if (action) void action();
    }
  });

  root.addEventListener("click", event => {
    const target = event.target as HTMLElement;

    const closeDlg = target.closest<HTMLElement>("[data-close-dialog]");
    if (closeDlg) {
      const dlg = document.getElementById(closeDlg.dataset.closeDialog!) as HTMLDialogElement | null;
      dlg?.close();
      return;
    }

    if (target.id === "btn-new-flow" || target.closest('[data-action="open-new"]')) {
      const dlg = document.getElementById("dialog-new-flow") as HTMLDialogElement;
      (document.getElementById("form-new-flow") as HTMLFormElement).reset();
      dlg.showModal();
      return;
    }

    if (target.id === "btn-import-pick-file") {
      const nameOverride = (document.getElementById("import-flow-name") as HTMLInputElement).value.trim();
      const overwrite = (document.getElementById("import-flow-overwrite") as HTMLInputElement).checked;
      const dlg = document.getElementById("dialog-import-flow") as HTMLDialogElement;
      dlg.close();
      void api
        .importJson({ fromDialog: true, nameOverride: nameOverride || undefined, overwrite })
        .then(res => {
          if (!res.canceled && res.flow) {
            setBanner("success", `已从文件导入 "${res.flow.name}"。`);
            return refreshSnapshot(res.flow.name);
          }
        })
        .catch(cause => setBanner("error", `导入失败：${cleanError(cause)}`));
      return;
    }

    const filterBtn = target.closest<HTMLElement>("[data-route-filter]");
    if (filterBtn) {
      state.routeFilter = filterBtn.dataset.routeFilter as "all" | FlowRoute;
      renderSidebar();
      return;
    }

    const selectFlowBtn = target.closest<HTMLElement>("[data-select-flow]");
    if (selectFlowBtn) {
      const name = selectFlowBtn.dataset.selectFlow!;
      if (name !== state.selectedName) {
        void selectFlow(name);
      }
      return;
    }

    const toggleGateBtn = target.closest<HTMLElement>("[data-toggle-gate]");
    if (toggleGateBtn && state.draft) {
      event.stopPropagation();
      const loc = parseStepLocationKey(toggleGateBtn.dataset.toggleGate!);
      const step = getStepAt(state.draft, loc);
      if (step) {
        if (step.effect === "irreversible_critical") {
          setBanner("warn", `步骤 "${step.id}" 为不可逆高危步骤，安全门禁默认强制启用。`);
        } else {
          const currentlyEnabled = Boolean(step.sideEffectGate?.enabled);
          if (currentlyEnabled) {
            delete step.sideEffectGate;
          } else {
            step.sideEffectGate = {
              enabled: true,
              category: "submit",
              reason: `执行 "${step.intent}" 前需要人工确认`
            };
          }
          state.dirty = true;
          renderAll();
        }
      }
      return;
    }

    const moveBtn = target.closest<HTMLElement>("[data-move-step]");
    if (moveBtn && state.draft) {
      event.stopPropagation();
      const raw = moveBtn.dataset.moveStep!;
      const lastColon = raw.lastIndexOf(":");
      const loc = parseStepLocationKey(raw.slice(0, lastColon));
      const dir = raw.slice(lastColon + 1);
      if (loc) {
        const list = getStepsContainer(state.draft, loc);
        if (list) {
          const targetIdx = dir === "up" ? loc.index - 1 : loc.index + 1;
          if (targetIdx >= 0 && targetIdx < list.length) {
            const [item] = list.splice(loc.index, 1);
            list.splice(targetIdx, 0, item);
            if (stepLocationKey(state.selectedStep) === stepLocationKey(loc)) {
              state.selectedStep = { ...loc, index: targetIdx };
            }
            state.dirty = true;
            renderAll();
          }
        }
      }
      return;
    }

    const dupBtn = target.closest<HTMLElement>("[data-dup-step]");
    if (dupBtn && state.draft) {
      event.stopPropagation();
      const loc = parseStepLocationKey(dupBtn.dataset.dupStep!);
      if (loc) {
        const list = getStepsContainer(state.draft, loc);
        const orig = list?.[loc.index];
        if (list && orig) {
          const copy = cloneFlow(orig);
          copy.id = `${orig.id}_copy_${Date.now().toString(36).slice(-3)}`;
          list.splice(loc.index + 1, 0, copy);
          state.selectedStep = { ...loc, index: loc.index + 1 };
          state.inspectorMode = "step";
          state.dirty = true;
          renderAll();
        }
      }
      return;
    }

    const delBtn = target.closest<HTMLElement>("[data-del-step]");
    if (delBtn && state.draft) {
      event.stopPropagation();
      const loc = parseStepLocationKey(delBtn.dataset.delStep!);
      if (loc) {
        const list = getStepsContainer(state.draft, loc);
        if (list && loc.index < list.length) {
          list.splice(loc.index, 1);
          if (stepLocationKey(state.selectedStep) === stepLocationKey(loc)) {
            state.selectedStep = null;
            state.inspectorMode = "none";
          }
          state.dirty = true;
          renderAll();
        }
      }
      return;
    }

    const addBranchBtn = target.closest<HTMLElement>("[data-add-branch-step]");
    if (addBranchBtn && state.draft) {
      event.stopPropagation();
      const [parentStr, lane] = addBranchBtn.dataset.addBranchStep!.split(":");
      const parentIndex = Number(parentStr);
      const parent = state.draft.steps[parentIndex];
      if (parent && parent.op.kind === "branch" && (lane === "then" || lane === "else")) {
        const arr = lane === "then" ? parent.op.thenSteps : (parent.op.elseSteps ??= []);
        const newStep: FlowStep = {
          id: `${parent.id}_${lane}_${arr.length + 1}`,
          route: parent.route,
          effect: "read",
          healPolicy: "read-only",
          intent: `${lane.toUpperCase()} 分支步骤 ${arr.length + 1}`,
          locator: { browser: { role: "button", name: "确认" } },
          op: { kind: "click" }
        };
        arr.push(newStep);
        state.selectedStep = { parentIndex, branch: lane, index: arr.length - 1 };
        state.inspectorMode = "step";
        state.dirty = true;
        renderAll();
      }
      return;
    }

    const selectStepCard = target.closest<HTMLElement>("[data-select-step]");
    if (selectStepCard && state.draft) {
      const loc = parseStepLocationKey(selectStepCard.dataset.selectStep!);
      if (loc) {
        state.selectedStep = loc;
        state.inspectorMode = "step";
        renderBody();
      }
      return;
    }

    const tabBtn = target.closest<HTMLElement>("[data-console-tab]");
    if (tabBtn) {
      state.consoleTab = tabBtn.dataset.consoleTab as ConsoleTab;
      state.consoleCollapsed = false;
      renderConsole();
      return;
    }

    const receiptBtn = target.closest<HTMLElement>("[data-select-receipt]");
    if (receiptBtn) {
      state.selectedReceiptId = receiptBtn.dataset.selectReceipt!;
      renderConsole();
      return;
    }

    const approvePatchBtn = target.closest<HTMLElement>("[data-approve-patch]");
    if (approvePatchBtn && state.selectedName) {
      const patchId = approvePatchBtn.dataset.approvePatch!;
      void api
        .approvePatch(state.selectedName, patchId)
        .then(res => {
          state.detail = res.detail;
          state.draft = cloneFlow(res.flow);
          state.viewingVersion = res.flow.flowVersion ?? 1;
          state.dirty = false;
          setBanner("success", `已审批晋升补丁 ${patchId}，工作流升级至 v${res.flow.flowVersion ?? 1}。`);
          renderAll();
        })
        .catch(cause => setBanner("error", `审批晋升失败：${cleanError(cause)}`));
      return;
    }

    const rollbackBtn = target.closest<HTMLElement>("[data-rollback-version]");
    if (rollbackBtn && state.selectedName) {
      const toVersion = Number(rollbackBtn.dataset.rollbackVersion);
      const flowName = state.selectedName;
      openConfirmDialog(
        "确认回滚版本",
        `将把工作流 "${flowName}" 恢复到历史快照 v${toVersion} 并生成新版本号，活跃的 Canary 补丁将被标记为已替代。`,
        `回滚到 v${toVersion}`,
        false,
        async () => {
          try {
            const res = await api.rollback(flowName, toVersion);
            state.detail = res.detail;
            state.draft = cloneFlow(res.flow);
            state.viewingVersion = res.flow.flowVersion ?? 1;
            state.dirty = false;
            setBanner("success", `已从 v${res.rolledBackFromVersion} 回滚至 v${res.restoredTargetVersion}（新版本 v${res.flow.flowVersion ?? 1}）。`);
            renderAll();
          } catch (cause) {
            setBanner("error", `回滚失败：${cleanError(cause)}`);
          }
        }
      );
      return;
    }

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action!;

    if (action === "dismiss-banner") {
      clearBanner();
    } else if (action === "open-import") {
      const dlg = document.getElementById("dialog-import-flow") as HTMLDialogElement;
      (document.getElementById("form-import-flow") as HTMLFormElement).reset();
      dlg.showModal();
    } else if (action === "create-sample") {
      void api
        .save(buildSampleCrossRouteFlow())
        .then(res => {
          setBanner("success", `已创建示例跨端工作流 "${res.flow.name}"。`);
          return refreshSnapshot(res.flow.name);
        })
        .catch(cause => setBanner("error", `创建示例失败：${cleanError(cause)}`));
    } else if (action === "open-meta") {
      state.inspectorMode = "meta";
      renderBody();
    } else if (action === "close-inspector") {
      state.inspectorMode = "none";
      renderBody();
    } else if (action === "toggle-targets") {
      state.showTargets = !state.showTargets;
      renderRunBar();
    } else if (action === "toggle-console") {
      state.consoleCollapsed = !state.consoleCollapsed;
      renderConsole();
    } else if (action === "save-flow") {
      void saveCurrentFlow();
    } else if (action === "dry-run") {
      void runCurrentFlow(true);
    } else if (action === "run-flow") {
      void runCurrentFlow(false);
    } else if (action === "approve-and-rerun") {
      state.approveWrites = true;
      renderRunBar();
      void runCurrentFlow(false);
    } else if (action === "add-preset-step" && state.draft) {
      const presetId = (document.getElementById("flows-step-preset") as HTMLSelectElement | null)?.value;
      const preset = STEP_PRESETS.find(p => p.id === presetId) || STEP_PRESETS[0];
      const nextStep = preset.create(state.draft.steps.length + 1);
      state.draft.steps.push(nextStep);
      state.selectedStep = { index: state.draft.steps.length - 1 };
      state.inspectorMode = "step";
      state.dirty = true;
      renderAll();
    } else if (action === "export-flow" && state.selectedName) {
      void api
        .exportJson(state.selectedName, { saveDialog: true, version: state.viewingVersion ?? undefined })
        .then(res => {
          if (!res.canceled) {
            setBanner("success", `已导出至 ${res.savedPath || `${res.name}.flow.json`}`);
          }
        })
        .catch(cause => setBanner("error", `导出失败：${cleanError(cause)}`));
    } else if (action === "delete-flow" && state.selectedName) {
      const flowName = state.selectedName;
      openConfirmDialog(
        "确认删除工作流",
        `确定要删除工作流 "${flowName}" 吗？此操作将移除当前工作流文件。`,
        "确认删除",
        true,
        async () => {
          try {
            await api.delete(flowName);
            state.selectedName = null;
            state.dirty = false;
            setBanner("info", `已删除工作流 "${flowName}"。`);
            await refreshSnapshot();
          } catch (cause) {
            setBanner("error", `删除失败：${cleanError(cause)}`);
          }
        }
      );
    } else if (action === "rollback-selected" && state.selectedName && state.viewingVersion) {
      const flowName = state.selectedName;
      const toVersion = state.viewingVersion;
      openConfirmDialog(
        "确认回滚版本",
        `确定将工作流 "${flowName}" 回滚到 v${toVersion} 吗？`,
        `回滚到 v${toVersion}`,
        false,
        async () => {
          try {
            const res = await api.rollback(flowName, toVersion);
            state.detail = res.detail;
            state.draft = cloneFlow(res.flow);
            state.viewingVersion = res.flow.flowVersion ?? 1;
            state.dirty = false;
            setBanner("success", `已回滚至 v${res.restoredTargetVersion}（新版本 v${res.flow.flowVersion ?? 1}）。`);
            renderAll();
          } catch (cause) {
            setBanner("error", `回滚失败：${cleanError(cause)}`);
          }
        }
      );
    } else if (action === "toggle-record") {
      if (state.recording.active) {
        void stopAndCompileRecording();
      } else {
        const defaultName = state.draft?.name ? `${state.draft.name}-rec` : undefined;
        void api
          .startRecord({ name: defaultName, route: "browser", goal: "桌面端录制工作流" })
          .then(rec => {
            state.recording = rec;
            setBanner("info", `录制已开始（${rec.flowName || "新会话"}）。可捕获跨端事件后停止并编译为 v1.0 Flow。`);
            renderTopbar();
            renderRecordBar();
          })
          .catch(cause => setBanner("error", `启动录制失败：${cleanError(cause)}`));
      }
    } else if (action === "append-record-event") {
      const route = ((document.getElementById("rec-route") as HTMLSelectElement | null)?.value || "browser") as FlowRoute;
      const kind = (document.getElementById("rec-kind") as HTMLSelectElement | null)?.value || "click";
      const intent = (document.getElementById("rec-intent") as HTMLInputElement | null)?.value.trim();
      const val = (document.getElementById("rec-value") as HTMLInputElement | null)?.value.trim();
      void api
        .appendRecordEvent({
          route,
          kind,
          intent: intent || `${ROUTE_LABELS[route]} ${kind}`,
          ...(kind === "open" && val ? { url: val } : val ? { value: val } : {})
        })
        .then(rec => {
          state.recording = rec;
          renderTopbar();
          renderRecordBar();
        })
        .catch(cause => setBanner("error", `记录事件失败：${cleanError(cause)}`));
    } else if (action === "stop-compile-record") {
      void stopAndCompileRecording();
    }
  });
}

async function stopAndCompileRecording(): Promise<void> {
  try {
    const res = await api.stopRecord({ compile: true, save: true });
    state.recording = res.recording;
    if (res.flow) {
      setBanner("success", `录制完成并编译为工作流 "${res.flow.name}"（${res.flow.steps.length} 步）。`);
      await refreshSnapshot(res.flow.name);
    } else {
      setBanner("info", "已停止录制（未捕获到可编译的事件）。");
      renderTopbar();
      renderRecordBar();
    }
  } catch (cause) {
    setBanner("error", `停止录制失败：${cleanError(cause)}`);
  }
}

mountShell();
bindEvents();

const unsubChanged = api.onChanged(snapshot => {
  state.snapshot = snapshot;
  state.recording = snapshot.recording;
  renderSidebar();
  renderTopbar();
  renderRecordBar();
});

const unsubRun = api.onRunEvent(ev => {
  if (!state.selectedName || ev.flowName !== state.selectedName) return;
  if (ev.type === "run_started") {
    state.liveRunId = ev.runId;
    state.liveStepStatus = {};
    state.liveEvents = [ev];
  } else {
    state.liveEvents = [...state.liveEvents.slice(-80), ev];
    if (ev.stepId) {
      const status =
        ev.type === "step_healed"
          ? "completed"
          : ev.type === "step_skipped"
            ? "skipped"
            : ev.type === "step_paused"
              ? "paused_for_approval"
              : ev.type === "step_failed"
                ? "failed"
                : ev.status || "completed";
      state.liveStepStatus[ev.stepId] = {
        status,
        durationMs: ev.durationMs,
        healed: ev.type === "step_healed",
        message: ev.errorMessage
      };
    }
  }
  renderBody();
  renderConsole();
});

const unsubRecord = api.onRecordEvent(rec => {
  state.recording = rec;
  renderTopbar();
  renderRecordBar();
});

onWorkspaceVisibilityChanged(() => {
  if (window.workspacePane?.active !== false && !state.dirty) {
    void refreshSnapshot();
  }
});

window.addEventListener(
  "pagehide",
  () => {
    unsubChanged();
    unsubRun();
    unsubRecord();
  },
  { once: true }
);

void refreshSnapshot();
