const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");

const {
  FLOWS_CHANNEL,
  FLOWS_CHANGED,
  FLOWS_RUN_EVENT,
  FLOWS_RECORD_EVENT
} = require("../dist/shared/flows.js");
const {
  validateFlow,
  normalizeFlowInput,
  isValidFlowName,
  computeFlowRevision,
  resolveJsonPath
} = require("../dist/main/flow/schema.js");
const { FlowStore } = require("../dist/main/flow/store.js");
const { locateElementInObservation } = require("../dist/main/flow/locator.js");
const {
  attemptBoundedStepHeal,
  detectBusinessErrorBanner
} = require("../dist/main/flow/healer.js");
const {
  compileTraceToFlow,
  parseRawTracePayload
} = require("../dist/main/flow/compiler.js");
const {
  createRouteAdapters,
  normalizeGpuiObservation,
  normalizePhoneObservation,
  normalizeDesktopObservation
} = require("../dist/main/flow/route-adapters.js");
const { FlowRecorder } = require("../dist/main/flow/recorder.js");
const {
  runFlow,
  createProfilePilotFlowAdapter,
  evaluateCondition,
  extractValueFromResult
} = require("../dist/main/flow/runner.js");
const { runFlowCli } = require("../dist/main/flow/cli.js");
const { runProfilePilotCli } = require("../dist/main/profilepilot-cli.js");

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-flow-v1-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: chunk => { stdout += String(chunk); } },
      stderr: { write: chunk => { stderr += String(chunk); } }
    },
    out: () => stdout,
    err: () => stderr,
    json: () => JSON.parse(stdout || stderr)
  };
}

// ============================================================================
// 1. v0.1 -> v1.0 Backward Compatibility
// ============================================================================
test("v0.1 -> v1.0 backward compatibility: pure v0.1 JSON flow & snake_case aliases (on_error, side_effect_gate)", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  // Pure v0.1 flow: no schemaVersion, flat {{billingMonth}}, {{secret:otp_code}}, whenPresent, optional
  const v01Flow = {
    version: 1,
    name: "legacy-v01-billing",
    revision: "sha256:legacy-placeholder",
    status: "stable",
    allowedOrigins: ["https://legacy.example.com"],
    parameters: {
      billingMonth: { type: "string", pattern: "^20\\d{2}-(0[1-9]|1[0-2])$", required: true }
    },
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "open-legacy",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开旧版账单页",
        op: { kind: "open", url: "https://legacy.example.com/bills?m={{billingMonth}}" },
        postcondition: { urlMatches: "/bills\\?m={{billingMonth}}" }
      },
      {
        id: "optional-banner-close",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        optional: true,
        intent: "关闭可选广告横幅",
        locator: { browser: { role: "button", name: "关闭横幅" } },
        op: { kind: "click" }
      },
      {
        id: "wait-sms-otp",
        route: "phone",
        effect: "read",
        healPolicy: "never",
        optional: true,
        whenPresent: { route: "browser", textAppears: "需要短信校验" },
        intent: "等待手机短信验证码",
        op: { kind: "sms.wait_code", device: "iphone-legacy", senderPattern: "Legacy", timeoutSec: 20, bindSecretSlot: "otp_code" }
      },
      {
        id: "fill-sms-otp",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        optional: true,
        whenPresent: { route: "browser", textAppears: "需要短信校验" },
        intent: "输入短信验证码",
        locator: { browser: { role: "textbox", name: "验证码" } },
        op: { kind: "fill", value: "{{secret:otp_code}}" }
      }
    ]
  };

  // Validate, save, reload
  const val = validateFlow(v01Flow);
  assert.equal(val.ok, true);
  assert.equal(val.flow.schemaVersion, undefined);

  const saved = store.saveFlow(v01Flow);
  assert.equal(saved.flowVersion, 1);
  assert.equal(saved.revision, computeFlowRevision(saved));

  const loaded = store.getFlow("legacy-v01-billing");
  assert.ok(loaded);
  assert.equal(loaded.steps.length, 4);

  // Dry-run works cleanly
  const dry = await runFlow(loaded, { params: { billingMonth: "2026-12" }, dryRun: true, store });
  assert.equal(dry.ok, true);
  assert.equal(dry.status, "dry_run");
  assert.equal(dry.plan[0].opSummary, "open https://legacy.example.com/bills?m=2026-12");

  // Full run with whenPresent triggered & optional banner missing
  const otpSecret = "492817";
  const filledValues = [];
  const res = await runFlow(loaded, {
    params: { billingMonth: "2026-12" },
    store,
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "v01-obs-1",
        url: "https://legacy.example.com/bills?m=2026-12",
        text: "账单详情 需要短信校验",
        elements: [{ ref: "@e1", role: "textbox", name: "验证码" }]
      }),
      execute: async req => {
        if (req.opKind === "fill") filledValues.push(req);
        return {
          ok: true,
          actionOutcome: "completed",
          observation: {
            route: "browser",
            version: "v01-obs-2",
            url: "https://legacy.example.com/bills?m=2026-12",
            text: "账单详情 需要短信校验",
            elements: [{ ref: "@e1", role: "textbox", name: "验证码" }]
          }
        };
      },
      waitSmsCode: async () => ({ ok: true, code: otpSecret, sender: "Legacy", messageId: "m-leg-1" })
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.receipt.steps.find(s => s.id === "optional-banner-close").status, "skipped");
  assert.equal(filledValues.length, 1);
  assert.equal(filledValues[0].value, otpSecret);
  assert.equal(filledValues[0].containsSecret, true);
  assert.equal(fs.readFileSync(res.receiptPath, "utf8").includes(otpSecret), false);

  // Snake_case aliases: on_error and side_effect_gate (boolean & object forms, including nested inside branch)
  const snakeRaw = {
    version: 1,
    schemaVersion: "1.0",
    name: "snake-alias-flow",
    revision: "sha256:placeholder",
    status: "stable",
    allowedOrigins: ["https://snake.example.com"],
    parameters: { mode: { type: "string", default: "go" } },
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "step-skip-snake",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "容错跳过步骤",
        on_error: "skip",
        locator: { browser: { role: "button", name: "忽略我" } },
        op: { kind: "click" }
      },
      {
        id: "step-bool-gate",
        route: "browser",
        effect: "reversible_write",
        healPolicy: "never",
        intent: "布尔形式副作用闸门",
        side_effect_gate: true,
        locator: { browser: { role: "button", name: "发送通知" } },
        op: { kind: "click" }
      },
      {
        id: "step-obj-gate",
        route: "browser",
        effect: "reversible_write",
        healPolicy: "never",
        intent: "对象形式副作用闸门",
        side_effect_gate: { enabled: true, category: "payment", reason: "触发扣款前需人工审批" },
        locator: { browser: { role: "button", name: "提交付款" } },
        op: { kind: "click" }
      },
      {
        id: "branch-snake",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "分支内 snake_case 归一化",
        op: {
          kind: "branch",
          condition: { varName: "mode", operator: "eq", value: "go" },
          thenSteps: [
            {
              id: "nested-snake",
              route: "browser",
              effect: "reversible_write",
              healPolicy: "read-only",
              intent: "分支内带别名步骤",
              on_error: "heal",
              side_effect_gate: false,
              locator: { browser: { role: "button", name: "继续" } },
              op: { kind: "click" }
            }
          ]
        }
      }
    ]
  };

  const normalized = normalizeFlowInput(snakeRaw);
  assert.equal("on_error" in normalized.steps[0], false);
  assert.equal(normalized.steps[0].onError, "skip");
  assert.equal("side_effect_gate" in normalized.steps[1], false);
  assert.deepEqual(normalized.steps[1].sideEffectGate, { enabled: true });
  assert.deepEqual(normalized.steps[2].sideEffectGate, { enabled: true, category: "payment", reason: "触发扣款前需人工审批" });
  assert.equal(normalized.steps[3].op.thenSteps[0].onError, "heal");
  assert.deepEqual(normalized.steps[3].op.thenSteps[0].sideEffectGate, { enabled: false });

  const snakeVal = validateFlow(snakeRaw);
  assert.equal(snakeVal.ok, true);
  assert.equal(snakeVal.flow.steps[0].onError, "skip");
  assert.deepEqual(snakeVal.flow.steps[1].sideEffectGate, { enabled: true });
  assert.equal(snakeVal.flow.steps[2].sideEffectGate.category, "payment");
});

// ============================================================================
// 2. All 6 Routes Locator Scoring & Blind Coordinate Rejection
// ============================================================================
test("multi-anchor MALB locator scoring & blind coordinate rejection across all 6 routes", () => {
  // 1) browser: role + name + testid + cssHint + frameOrigin
  const browserOk = locateElementInObservation(
    "browser",
    {
      browser: {
        role: "button",
        name: "提交工单",
        testid: "submit-ticket",
        cssHint: "button.primary-btn[data-testid=\"submit-ticket\"]",
        frameOrigin: "https://app.example.com"
      }
    },
    {
      route: "browser",
      version: "b-1",
      url: "https://app.example.com/tickets",
      elements: [
        { ref: "@e1", role: "button", name: "取消", attributes: { "data-testid": "cancel-btn", class: "secondary-btn" }, frameOrigin: "https://app.example.com" },
        { ref: "@e2", role: "button", name: "提交工单", attributes: { "data-testid": "submit-ticket", class: "primary-btn" }, frameOrigin: "https://app.example.com" }
      ]
    }
  );
  assert.equal(browserOk.ok, true);
  assert.equal(browserOk.ref, "@e2");

  // 2) electron: appId matching & mismatch filtering
  const electronOk = locateElementInObservation(
    "electron",
    { electron: { appId: "local-app:vscode", role: "button", name: "Run Task", testid: "run-task-btn" } },
    {
      route: "electron",
      version: "el-1",
      appId: "vscode",
      elements: [
        { ref: "e1", role: "button", name: "Debug", attributes: { "data-testid": "debug-btn" } },
        { ref: "e2", role: "button", name: "Run Task", attributes: { "data-testid": "run-task-btn" } }
      ]
    }
  );
  assert.equal(electronOk.ok, true);
  assert.equal(electronOk.ref, "e2");

  const electronWrongApp = locateElementInObservation(
    "electron",
    { electron: { appId: "slack", role: "button", name: "Run Task" } },
    {
      route: "electron",
      version: "el-2",
      appId: "vscode",
      elements: [{ ref: "e2", role: "button", name: "Run Task" }]
    }
  );
  assert.equal(electronWrongApp.ok, false);
  assert.equal(electronWrongApp.code, "FLOW_LOCATOR_NOT_FOUND");

  // 3) desktop: processName + windowTitleRegex + automationId + role + title
  const desktopOk = locateElementInObservation(
    "desktop",
    {
      desktop: {
        processName: "Notes",
        windowTitleRegex: "财务归档",
        automationId: "save-note-btn",
        role: "AXButton",
        title: "保存归档"
      }
    },
    {
      route: "desktop",
      version: "d-1",
      processName: "Notes",
      windowTitle: "2026 财务归档 - Notes",
      elements: [
        { ref: "d1", role: "AXButton", title: "关闭", automationId: "close-btn" },
        { ref: "d2", role: "AXButton", title: "保存归档", automationId: "save-note-btn" }
      ]
    }
  );
  assert.equal(desktopOk.ok, true);
  assert.equal(desktopOk.ref, "d2");

  // 4) phone: packageName + resourceId + text + className + state
  const phoneOk = locateElementInObservation(
    "phone",
    {
      phone: {
        packageName: "com.example.wallet",
        resourceId: "com.example.wallet:id/btn_verify",
        text: "确认验证码",
        className: "android.widget.Button",
        state: { enabled: true }
      }
    },
    {
      route: "phone",
      version: "p-1",
      elements: [
        { ref: "e1", packageName: "com.example.wallet", resourceId: "com.example.wallet:id/btn_back", text: "返回", className: "android.widget.Button", state: { enabled: true } },
        { ref: "e2", packageName: "com.example.wallet", resourceId: "com.example.wallet:id/btn_verify", text: "确认验证码", className: "android.widget.Button", state: { enabled: true } }
      ]
    }
  );
  assert.equal(phoneOk.ok, true);
  assert.equal(phoneOk.ref, "e2");

  // 5) gpui: targetId + elementId + role + name + pathHints (+ mismatch rejection)
  const gpuiOk = locateElementInObservation(
    "gpui",
    {
      gpui: {
        targetId: "zed-main",
        elementId: "workspace.toolbar.deploy",
        role: "button",
        name: "Deploy Release",
        pathHints: ["toolbar", "release"]
      }
    },
    {
      route: "gpui",
      version: "g-1",
      targetId: "zed-main",
      elements: [
        { ref: "workspace.toolbar.build", elementId: "workspace.toolbar.build", role: "button", name: "Build" },
        { ref: "workspace.toolbar.deploy", elementId: "workspace.toolbar.deploy", role: "button", name: "Deploy Release", pathHints: ["toolbar", "release"] }
      ]
    }
  );
  assert.equal(gpuiOk.ok, true);
  assert.equal(gpuiOk.ref, "workspace.toolbar.deploy");

  const gpuiWrongTarget = locateElementInObservation(
    "gpui",
    { gpui: { targetId: "other-window", elementId: "workspace.toolbar.deploy", role: "button" } },
    {
      route: "gpui",
      version: "g-2",
      targetId: "zed-main",
      elements: [{ ref: "workspace.toolbar.deploy", elementId: "workspace.toolbar.deploy", role: "button" }]
    }
  );
  assert.equal(gpuiWrongTarget.ok, false);
  assert.equal(gpuiWrongTarget.code, "FLOW_LOCATOR_NOT_FOUND");

  // 6) remote: flat anchors AND nested remote.browser / remote.desktop
  const remoteFlatOk = locateElementInObservation(
    "remote",
    {
      remote: {
        targetKind: "window",
        windowId: "win-42",
        automationId: "remote-sync-btn",
        role: "Button",
        title: "同步报表"
      }
    },
    {
      route: "remote",
      version: "r-1",
      elements: [
        { ref: "r1", automationId: "remote-cancel", role: "Button", title: "取消" },
        { ref: "r2", automationId: "remote-sync-btn", role: "Button", title: "同步报表" }
      ]
    }
  );
  assert.equal(remoteFlatOk.ok, true);
  assert.equal(remoteFlatOk.ref, "r2");

  const remoteNestedBrowserOk = locateElementInObservation(
    "remote",
    {
      remote: {
        targetKind: "browser",
        browserId: "br-7",
        browser: { role: "button", name: "下载远程回执", testid: "remote-dl" }
      }
    },
    {
      route: "remote",
      version: "r-2",
      elements: [
        { ref: "rb1", role: "button", name: "下载远程回执", attributes: { "data-testid": "remote-dl" } }
      ]
    }
  );
  assert.equal(remoteNestedBrowserOk.ok, true);
  assert.equal(remoteNestedBrowserOk.ref, "rb1");

  // Blind coordinate rejection across ALL 6 routes (both locateElementInObservation & validateFlow)
  const coordCases = [
    { route: "browser", locator: { browser: { role: "button", name: "Go", x: 100, y: 200 } } },
    { route: "electron", locator: { electron: { role: "button", name: "Go", clientX: 50, clientY: 80 } } },
    { route: "desktop", locator: { desktop: { role: "AXButton", title: "Go", screenX: 12, screenY: 34 } } },
    { route: "phone", locator: { phone: { text: "Go", pageX: 10, pageY: 20 } } },
    { route: "gpui", locator: { gpui: { elementId: "btn-go", toX: 300, toY: 400 } } },
    { route: "remote", locator: { remote: { targetKind: "browser", browser: { role: "button", name: "Go", coordinates: [1, 2] } } } }
  ];

  for (const tc of coordCases) {
    const locRes = locateElementInObservation(tc.route, tc.locator, {
      route: tc.route,
      version: "v-coord",
      elements: [{ ref: "e1", role: "button", name: "Go", title: "Go", text: "Go", elementId: "btn-go" }]
    });
    assert.equal(locRes.ok, false, `locateElementInObservation must reject blind coords on route=${tc.route}`);
    assert.equal(locRes.code, "FLOW_BLIND_COORDINATES_FORBIDDEN");

    const schemaRes = validateFlow({
      version: 1,
      schemaVersion: "1.0",
      name: `coord-reject-${tc.route}`,
      revision: "sha256:tmp",
      status: "stable",
      allowedOrigins: ["https://example.com"],
      parameters: {},
      healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
      steps: [
        {
          id: "bad-step",
          route: tc.route,
          effect: "read",
          healPolicy: "never",
          intent: "盲坐标拦截检查",
          locator: tc.locator,
          op: { kind: "click" }
        }
      ]
    });
    assert.equal(schemaRes.ok, false, `validateFlow must reject blind coords on route=${tc.route}`);
  }
});

// ============================================================================
// 3. End-to-End Cross-Route Flow & Variable Extraction / Secret Scrubbing
// ============================================================================
test("cross-route flow (phone SMS -> browser extract text/url/regex/json+jsonPath/secret -> desktop/electron/gpui/remote) with zero secret leak", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  const otpSecret = "918273";
  const secretToken = "sec_ephemeral_token_778899";

  const crossRouteFlow = store.saveFlow({
    version: 1,
    schemaVersion: "1.0",
    name: "six-route-e2e-pipeline",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://portal.corp.example"],
    parameters: {
      operator: { type: "string", required: true },
      month: { type: "string", pattern: "^20\\d{2}-(0[1-9]|1[0-2])$", required: true }
    },
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "phone-otp",
        route: "phone",
        effect: "read",
        healPolicy: "never",
        intent: "从手机接收 6 位短信验证码",
        op: {
          kind: "sms.wait_code",
          device: "iphone-corp",
          senderPattern: "CorpAuth",
          timeoutSec: 30,
          bindSecretSlot: "otp_code",
          bindVar: "otp_var"
        }
      },
      {
        id: "browser-open",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "打开企业报销门户",
        op: { kind: "open", url: "https://portal.corp.example/reports?month={{inputs.month}}" }
      },
      {
        id: "browser-fill-otp-var",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "使用 vars.otp_var 填入验证码",
        locator: { browser: { role: "textbox", name: "短信验证码", testid: "otp-input" } },
        op: { kind: "fill", value: "{{vars.otp_var}}" }
      },
      {
        id: "browser-fill-otp-secret",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "使用 secret:otp_code 二次确认验证码",
        locator: { browser: { role: "textbox", name: "确认验证码", testid: "otp-confirm" } },
        op: { kind: "fill", value: "{{secret:otp_code}}" }
      },
      {
        id: "extract-text",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "提取页面工单标题（text 模式）",
        locator: { browser: { role: "heading", name: "月度汇总单" } },
        op: { kind: "extract", as: "reportTitle", mode: "text" }
      },
      {
        id: "extract-url",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "提取当前页面 URL（url 模式）",
        op: { kind: "extract", as: "currentUrl", mode: "url" }
      },
      {
        id: "extract-regex",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "正则提取订单编号（regex 模式）",
        locator: { browser: { role: "status", testid: "order-banner" } },
        op: { kind: "extract", as: "orderCode", mode: "regex", regex: "ORDER-(\\d{4}-\\d+)" }
      },
      {
        id: "extract-json",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "JSON Path 提取发票号（json + jsonPath 模式）",
        locator: { browser: { role: "region", testid: "json-payload" } },
        op: { kind: "extract", as: "invoiceId", mode: "json", jsonPath: "$.data.items[0].invoiceId" }
      },
      {
        id: "extract-secret",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "提取一次性会话密钥并标记为 secret:true",
        locator: { browser: { role: "textbox", testid: "ephemeral-secret" } },
        op: { kind: "extract", as: "sessionSecret", mode: "value", secret: true }
      },
      {
        id: "desktop-archive",
        route: "desktop",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "在桌面端归档应用填入提取的发票号和操作员",
        locator: { desktop: { processName: "ArchiveApp", automationId: "memo-field", role: "AXTextField" } },
        op: { kind: "fill", value: "{{vars.invoiceId}}|{{vars.orderCode}}|{{inputs.operator}}" }
      },
      {
        id: "electron-sync-title",
        route: "electron",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "在 Electron 内部工具写入工单标题",
        locator: { electron: { appId: "corp-desk", role: "textbox", name: "同步标题" } },
        op: { kind: "fill", value: "{{vars.reportTitle}}" }
      },
      {
        id: "electron-sync-secret",
        route: "electron",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "在 Electron 内部工具写入一次性会话密钥",
        locator: { electron: { appId: "corp-desk", role: "textbox", name: "会话密钥" } },
        op: { kind: "fill", value: "{{secret:sessionSecret}}" }
      },
      {
        id: "gpui-note",
        route: "gpui",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "在 GPUI 客户端写入 URL 与月份",
        locator: { gpui: { targetId: "zed-finance", elementId: "note-input", role: "textbox" } },
        op: { kind: "fill", value: "{{inputs.month}}@{{vars.currentUrl}}" }
      },
      {
        id: "remote-push",
        route: "remote",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "在远程机器填写最终汇总编号",
        locator: { remote: { targetKind: "window", windowId: "win-9", automationId: "remote-id", role: "Edit" } },
        op: { kind: "fill", value: "DONE:{{vars.invoiceId}}:{{inputs.operator}}" }
      }
    ]
  });

  const executed = [];
  const browserObs = {
    route: "browser",
    version: "br-v1",
    url: "https://portal.corp.example/reports?month=2026-12",
    text: "月度汇总单 ORDER-2026-8842",
    elements: [
      { ref: "@e1", role: "textbox", name: "短信验证码", attributes: { "data-testid": "otp-input" } },
      { ref: "@e2", role: "textbox", name: "确认验证码", attributes: { "data-testid": "otp-confirm" } },
      { ref: "@e3", role: "heading", name: "月度汇总单", text: "月度汇总单-2026Q4" },
      { ref: "@e4", role: "status", text: "已生成回执 ORDER-2026-8842 完成", attributes: { "data-testid": "order-banner" } },
      {
        ref: "@e5",
        role: "region",
        text: JSON.stringify({ data: { items: [{ invoiceId: "INV-2026-0099" }] } }),
        attributes: { "data-testid": "json-payload" }
      },
      { ref: "@e6", role: "textbox", value: secretToken, attributes: { "data-testid": "ephemeral-secret" } }
    ]
  };

  const res = await runFlow(crossRouteFlow, {
    params: { operator: "alice", month: "2026-12" },
    store,
    adapter: {
      observe: async route => {
        if (route === "browser") return browserObs;
        if (route === "desktop") {
          return {
            route: "desktop",
            version: "d-v1",
            processName: "ArchiveApp",
            elements: [{ ref: "d1", automationId: "memo-field", role: "AXTextField" }]
          };
        }
        if (route === "electron") {
          return {
            route: "electron",
            version: "el-v1",
            appId: "corp-desk",
            elements: [
              { ref: "el1", role: "textbox", name: "同步标题" },
              { ref: "el2", role: "textbox", name: "会话密钥" }
            ]
          };
        }
        if (route === "gpui") {
          return {
            route: "gpui",
            version: "g-v1",
            targetId: "zed-finance",
            elements: [{ ref: "note-input", elementId: "note-input", role: "textbox" }]
          };
        }
        if (route === "remote") {
          return {
            route: "remote",
            version: "r-v1",
            elements: [{ ref: "r1", automationId: "remote-id", role: "Edit" }]
          };
        }
        throw new Error(`unexpected observe route ${route}`);
      },
      execute: async req => {
        executed.push(req);
        if (req.route === "browser") {
          return { ok: true, actionOutcome: "completed", observation: browserObs };
        }
        return { ok: true, actionOutcome: "completed" };
      },
      waitSmsCode: async () => ({ ok: true, code: otpSecret, sender: "CorpAuth", messageId: "sms-99" })
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.exitCode, 0);

  // Verify extracted public vars
  assert.equal(res.extracted.reportTitle, "月度汇总单-2026Q4");
  assert.equal(res.extracted.currentUrl, "https://portal.corp.example/reports?month=2026-12");
  assert.equal(res.extracted.orderCode, "2026-8842");
  assert.equal(res.extracted.invoiceId, "INV-2026-0099");
  // Secret extracted variable MUST NOT appear in res.extracted
  assert.equal("sessionSecret" in res.extracted, false);

  // Verify interpolated values received by each route
  const byStep = Object.fromEntries(executed.map(e => [e.stepId, e]));
  assert.equal(byStep["browser-fill-otp-var"].value, otpSecret);
  assert.equal(byStep["browser-fill-otp-var"].containsSecret, true);
  assert.equal(byStep["browser-fill-otp-var"].maskedValue, "<REDACTED_SECRET:otp_var>");

  assert.equal(byStep["browser-fill-otp-secret"].value, otpSecret);
  assert.equal(byStep["browser-fill-otp-secret"].containsSecret, true);

  assert.equal(byStep["desktop-archive"].value, "INV-2026-0099|2026-8842|alice");
  assert.equal(byStep["electron-sync-title"].value, "月度汇总单-2026Q4");
  assert.equal(byStep["electron-sync-secret"].value, secretToken);
  assert.equal(byStep["electron-sync-secret"].containsSecret, true);
  assert.equal(byStep["electron-sync-secret"].maskedValue, "<REDACTED_SECRET:sessionSecret>");
  assert.equal(byStep["gpui-note"].value, "2026-12@https://portal.corp.example/reports?month=2026-12");
  assert.equal(byStep["remote-push"].value, "DONE:INV-2026-0099:alice");

  // CRITICAL: Neither OTP nor secret:true extracted value may EVER appear in receipt file on disk or returned result!
  assert.ok(res.receiptPath && fs.existsSync(res.receiptPath));
  const diskReceipt = fs.readFileSync(res.receiptPath, "utf8");
  assert.equal(diskReceipt.includes(otpSecret), false, "persisted receipt MUST NOT contain OTP");
  assert.equal(diskReceipt.includes(secretToken), false, "persisted receipt MUST NOT contain secret:true extracted value");
  assert.equal(JSON.stringify(res).includes(otpSecret), false, "runFlow result MUST NOT contain OTP");
  assert.equal(JSON.stringify(res).includes(secretToken), false, "runFlow result MUST NOT contain secret:true extracted value");

  // Bonus: verify resolveJsonPath utility & extractValueFromResult directly
  assert.equal(resolveJsonPath({ a: { b: [{ c: 42 }] } }, "$.a.b[0].c"), 42);
  assert.equal(
    extractValueFromResult(
      { as: "k", mode: "attribute", attribute: "data-order" },
      { route: "browser", version: "v1", elements: [{ ref: "e1", attributes: { "data-order": "ORD-1" } }] },
      undefined,
      "e1"
    ),
    "ORD-1"
  );
});

// ============================================================================
// 4. Real Route Adapters (phone, gpui, desktop, electron, remote)
// ============================================================================
test("real route adapters (createProfilePilotFlowAdapter & createRouteAdapters) cover phone, gpui, desktop, electron, and remote", async () => {
  // 4a. Phone adapter: snapshot, click, fill, scroll, press, sms-wait (+ default device resolution & missing session error)
  const phoneMgmtCalls = [];
  const phoneAdapter = createProfilePilotFlowAdapter({
    device: "default",
    request: async cmd => {
      phoneMgmtCalls.push(cmd);
      if (cmd.action === "phone" && cmd.method === "default") {
        return { version: 1, id: "p-def", ok: true, data: { available: true, deviceId: "android-01" } };
      }
      if (cmd.action === "phone" && cmd.method === "list") {
        return {
          version: 1,
          id: "p-list",
          ok: true,
          data: { devices: [{ id: "android-01", state: { sessionId: "psess-1", generation: 3 } }] }
        };
      }
      if (cmd.action === "phone" && cmd.method === "action") {
        const nextGen = (cmd.params.generation ?? 3) + 1;
        return {
          version: 1,
          id: "p-act",
          ok: true,
          data: {
            state: { sessionId: "psess-1", generation: nextGen },
            observation: {
              generation: nextGen,
              nodes: [
                { ref: "e1", resourceId: "id/btn_ok", text: "确认", enabled: true, clickable: true },
                { ref: "e2", resourceId: "id/input_code", text: "", editable: true, enabled: true }
              ]
            }
          }
        };
      }
      if (cmd.action === "phone" && cmd.method === "sms-wait") {
        return {
          version: 1,
          id: "p-sms",
          ok: true,
          data: {
            matched: true,
            message: { messageId: "sms-77", sender: "Bank", message: "您的动态码为 556677，请勿泄露" }
          }
        };
      }
      throw new Error(`unexpected phone cmd: ${JSON.stringify(cmd)}`);
    }
  });

  const phoneObs = await phoneAdapter.observe("phone", {});
  assert.equal(phoneObs.route, "phone");
  assert.equal(phoneObs.version, "4");
  assert.equal(phoneObs.elements.length, 2);
  assert.equal(phoneObs.elements[0].state.clickable, true);

  const phoneClick = await phoneAdapter.execute({ stepId: "p1", route: "phone", opKind: "click", ref: "e1" });
  assert.equal(phoneClick.ok, true);
  assert.equal(phoneMgmtCalls.at(-1).params.action.kind, "click");
  assert.deepEqual(phoneMgmtCalls.at(-1).params.action.selector, { ref: "e1" });

  const phoneFill = await phoneAdapter.execute({ stepId: "p2", route: "phone", opKind: "fill", ref: "e2", value: "hello" });
  assert.equal(phoneFill.ok, true);
  assert.equal(phoneMgmtCalls.at(-1).params.action.kind, "fill");
  assert.equal(phoneMgmtCalls.at(-1).params.action.text, "hello");

  const phoneScroll = await phoneAdapter.execute({
    stepId: "p3",
    route: "phone",
    opKind: "scroll",
    locator: { phone: { resourceId: "id/list" } },
    direction: "up"
  });
  assert.equal(phoneScroll.ok, true);
  assert.equal(phoneMgmtCalls.at(-1).params.action.kind, "scroll");
  assert.equal(phoneMgmtCalls.at(-1).params.action.direction, "backward");

  const phonePress = await phoneAdapter.execute({ stepId: "p4", route: "phone", opKind: "press", key: "esc" });
  assert.equal(phonePress.ok, true);
  assert.equal(phoneMgmtCalls.at(-1).params.action.kind, "key");
  assert.equal(phoneMgmtCalls.at(-1).params.action.key, "escape");

  const smsRes = await phoneAdapter.waitSmsCode({ device: "default", senderPattern: "Bank", timeoutSec: 15, since: 1000 });
  assert.equal(smsRes.ok, true);
  assert.equal(smsRes.code, "556677");

  // Phone missing active session returns PHONE_SESSION_REQUIRED
  const phoneNoSession = createProfilePilotFlowAdapter({
    device: "android-idle",
    request: async () => ({ version: 1, id: "p-list-empty", ok: true, data: { devices: [{ id: "android-idle", state: {} }] } })
  });
  const noSessRes = await phoneNoSession.execute({ stepId: "p-no-sess", route: "phone", opKind: "click", ref: "e1" });
  assert.equal(noSessRes.ok, false);
  assert.equal(noSessRes.code, "PHONE_SESSION_REQUIRED");
  assert.equal(noSessRes.actionOutcome, "not-executed");

  // 4b. GPUI adapter: tree.nodes normalization + snapshot + call with observation
  const gpuiNormalized = normalizeGpuiObservation({
    observation: "gpui-obs-10",
    target: "zed-1",
    tree: {
      nodes: {
        "node-save": { role: "button", name: "Save", aria_label: "Save File", state: { visible: true, enabled: true } },
        "node-hidden": { kind: "textbox", value: "abc", visible: false, disabled: true }
      }
    }
  });
  assert.equal(gpuiNormalized.route, "gpui");
  assert.equal(gpuiNormalized.version, "gpui-obs-10");
  assert.equal(gpuiNormalized.targetId, "zed-1");
  assert.equal(gpuiNormalized.elements.length, 2);
  assert.equal(gpuiNormalized.elements[0].elementId, "node-save");
  assert.equal(gpuiNormalized.elements[0].label, "Save File");
  assert.equal(gpuiNormalized.elements[1].visible, false);
  assert.equal(gpuiNormalized.elements[1].disabled, true);

  const gpuiCalls = [];
  const gpuiAdapter = createProfilePilotFlowAdapter({
    session: "gpui-sess",
    request: async cmd => {
      gpuiCalls.push(cmd);
      if (cmd.method === "snapshot") {
        return {
          version: 1,
          id: "g-snap",
          ok: true,
          data: {
            observation: "g-obs-1",
            target: "zed-1",
            tree: { nodes: { "btn-run": { role: "button", name: "Run" } } }
          }
        };
      }
      if (cmd.method === "call") {
        return {
          version: 1,
          id: "g-call",
          ok: true,
          data: {
            observation: "g-obs-2",
            target: "zed-1",
            tree: { nodes: { "btn-run": { role: "button", name: "Running" } } }
          }
        };
      }
      throw new Error(`unexpected gpui cmd ${cmd.method}`);
    }
  });

  const gObs = await gpuiAdapter.observe("gpui", {});
  assert.equal(gObs.version, "g-obs-1");
  const gClick = await gpuiAdapter.execute({
    stepId: "g1",
    route: "gpui",
    opKind: "click",
    version: "g-obs-1",
    ref: "btn-run"
  });
  assert.equal(gClick.ok, true);
  assert.equal(gClick.observation.version, "g-obs-2");
  assert.equal(gpuiCalls[1].action, "gpui");
  assert.equal(gpuiCalls[1].method, "call");
  assert.equal(gpuiCalls[1].tool, "click_element");
  assert.equal(gpuiCalls[1].observation, "g-obs-1");
  assert.deepEqual(gpuiCalls[1].params, { id: "btn-run" });

  // GPUI missing observation version fails closed with GPUI_STALE_OBSERVATION
  const gStale = await gpuiAdapter.execute({ stepId: "g-stale", route: "gpui", opKind: "click", ref: "btn-run" });
  assert.equal(gStale.ok, false);
  assert.equal(gStale.code, "GPUI_STALE_OBSERVATION");

  // 4c. Desktop adapter: observe + action
  const desktopCalls = [];
  const desktopAdapter = createProfilePilotFlowAdapter({
    session: "desk-task",
    request: async cmd => {
      desktopCalls.push(cmd);
      if (cmd.method === "observe") {
        return {
          version: 1,
          id: "d-obs",
          ok: true,
          data: {
            observation: {
              version: "desk-v1",
              processName: "Finder",
              windowTitle: "Downloads",
              elements: [{ ref: "d1", role: "AXButton", title: "Open" }]
            }
          }
        };
      }
      if (cmd.method === "action") {
        return {
          version: 1,
          id: "d-act",
          ok: true,
          data: {
            observation: {
              version: "desk-v2",
              processName: "Finder",
              windowTitle: "Downloads",
              elements: []
            }
          }
        };
      }
      throw new Error(`unexpected desktop cmd ${cmd.method}`);
    }
  });
  const dObs = await desktopAdapter.observe("desktop", {});
  assert.equal(dObs.version, "desk-v1");
  assert.equal(dObs.processName, "Finder");
  const dAct = await desktopAdapter.execute({
    stepId: "d1",
    route: "desktop",
    opKind: "fill",
    version: "desk-v1",
    ref: "d1",
    value: "report.pdf"
  });
  assert.equal(dAct.ok, true);
  assert.equal(dAct.observation.version, "desk-v2");
  assert.equal(desktopCalls[1].params.kind, "set_value");
  assert.equal(desktopCalls[1].params.value, "report.pdf");
  assert.equal(desktopCalls[1].observeAfter, true);

  // 4d. Electron adapter: Gateway CDP target routing via listElectronTargetsFn + injected electronExecutor
  const routesMulti = createRouteAdapters({
    listElectronTargetsFn: () => [
      { id: "local-app:vscode", name: "VSCode", port: 9225 },
      { id: "local-app:slack", name: "Slack", port: 9226 }
    ]
  });
  await assert.rejects(() => routesMulti.observeElectron({}), { code: "FLOW_ELECTRON_TARGET_AMBIGUOUS" });
  await assert.rejects(() => routesMulti.observeElectron({ electronTarget: "unknown-app" }), { code: "FLOW_ELECTRON_TARGET_NOT_FOUND" });

  const routesEmpty = createRouteAdapters({ listElectronTargetsFn: () => [] });
  await assert.rejects(() => routesEmpty.observeElectron({}), { code: "FLOW_ELECTRON_TARGET_REQUIRED" });

  const electronExecCalls = [];
  const electronAdapter = createProfilePilotFlowAdapter({
    electronTarget: "local-app:vscode",
    electronExecutor: {
      observe: async () => ({
        route: "browser",
        version: "el-obs-1",
        elements: [{ ref: "e1", role: "button", name: "Run" }]
      }),
      execute: async req => {
        electronExecCalls.push(req);
        return {
          ok: true,
          actionOutcome: "completed",
          observation: { route: "browser", version: "el-obs-2", elements: [] }
        };
      }
    }
  });
  const elObs = await electronAdapter.observe("electron", {});
  assert.equal(elObs.route, "electron");
  assert.equal(elObs.appId, "local-app:vscode");
  const elAct = await electronAdapter.execute({ stepId: "el1", route: "electron", opKind: "click", ref: "e1", version: "el-obs-1" });
  assert.equal(elAct.ok, true);
  assert.equal(elAct.observation.route, "electron");
  assert.equal(elAct.observation.appId, "local-app:vscode");
  assert.equal(electronExecCalls.length, 1);

  // 4e. Remote adapter: missing session error + mocked transport (browser & window) + cleanup()
  const remoteNoSession = createProfilePilotFlowAdapter({});
  await assert.rejects(() => remoteNoSession.observe("remote", {}), { code: "FLOW_REMOTE_SESSION_REQUIRED" });
  const remoteExecNoSession = await remoteNoSession.execute({ stepId: "r-err", route: "remote", opKind: "click", ref: "e1" });
  assert.equal(remoteExecNoSession.ok, false);
  assert.equal(remoteExecNoSession.code, "FLOW_REMOTE_SESSION_REQUIRED");

  const remoteCalls = [];
  let remoteClosed = false;
  const remoteAdapter = createProfilePilotFlowAdapter({
    remoteSession: "rem-sess-1",
    remoteBrowserId: "rem-br-1",
    remoteSessionStore: {
      read: async sid => ({ session: sid, endpoint: "wss://mock.remote", token: "tok" })
    },
    remoteConnectionFactory: () => ({
      start: async () => {},
      call: async payload => {
        remoteCalls.push(payload);
        if (payload.params.operation === "browser.observe") {
          return {
            data: {
              observation: {
                version: "rem-b-v1",
                url: "https://remote.example.com",
                fast: { candidates: [{ ref: "e1", role: "button", label: "Sync", kind: "click" }] }
              }
            }
          };
        }
        if (payload.params.operation === "browser.action") {
          return {
            data: {
              actionOutcome: "completed",
              observation: { version: "rem-b-v2", url: "https://remote.example.com/done", fast: { candidates: [] } }
            }
          };
        }
        if (payload.params.operation === "window.action") {
          return {
            data: {
              actionOutcome: "completed",
              observation: { version: "rem-w-v2", windowTitle: "RemoteCalc", elements: [] }
            }
          };
        }
        return { data: {} };
      },
      close: () => { remoteClosed = true; }
    })
  });

  const remObs = await remoteAdapter.observe("remote", {});
  assert.equal(remObs.route, "remote");
  assert.equal(remObs.version, "rem-b-v1");
  const remBrAct = await remoteAdapter.execute({
    stepId: "r-br",
    route: "remote",
    opKind: "click",
    version: "rem-b-v1",
    ref: "e1",
    locator: { remote: { targetKind: "browser", browserId: "rem-br-1", browser: { role: "button", name: "Sync" } } }
  });
  assert.equal(remBrAct.ok, true);
  assert.equal(remBrAct.observation.route, "remote");
  assert.equal(remoteCalls[1].params.operation, "browser.action");

  const remWinAct = await remoteAdapter.execute({
    stepId: "r-win",
    route: "remote",
    opKind: "click",
    version: "rem-w-v1",
    ref: "w1",
    locator: { remote: { targetKind: "window", windowId: "win-1", automationId: "ok-btn" } }
  });
  assert.equal(remWinAct.ok, true);
  assert.equal(remoteCalls[2].params.operation, "window.action");

  await remoteAdapter.cleanup();
  assert.equal(remoteClosed, true);

  // Sanity check normalization helpers
  assert.equal(normalizePhoneObservation({ version: 5, elements: [{ text: "Hi" }] }).version, "5");
  assert.equal(normalizeDesktopObservation({ observation: { version: "d0", title: "Win", elements: [] } }).windowTitle, "Win");
});

// ============================================================================
// 5. Control Flow: branch (if/else, nested, all operators) & Dry-Run plan
// ============================================================================
test("control flow: branch (elementExists, textMatches, urlMatches, varName eq/neq/contains/gt/lt/exists/not), nested branches, & dry-run plan", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  // Unit-check all evaluateCondition operators directly
  const sampleObs = {
    route: "browser",
    version: "cond-v1",
    url: "https://app.example.com/checkout?tier=pro",
    text: "账户等级：PRO 余额：1200 元",
    elements: [{ ref: "@e1", role: "button", name: "升级会员" }]
  };
  const pub = { tier: "pro", count: 15, tag: "alpha-beta" };
  const vars = { amount: 1200, label: "invoice-2026-12", emptyStr: "" };
  const secrets = new Map();

  assert.equal(evaluateCondition({ elementExists: { browser: { role: "button", name: "升级会员" } } }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ elementExists: false, locator: { browser: { role: "button", name: "不存在" } } }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ textMatches: "余额：\\d+\\s*元" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ urlMatches: "tier={{tier}}" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "tier", operator: "eq", value: "pro" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "tier", operator: "neq", value: "free" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "label", operator: "contains", value: "2026-12" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "amount", operator: "gt", value: 1000 }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "amount", operator: "lt", value: 500 }, "browser", sampleObs, pub, secrets, vars), false);
  assert.equal(evaluateCondition({ varName: "amount", operator: "exists" }, "browser", sampleObs, pub, secrets, vars), true);
  assert.equal(evaluateCondition({ varName: "emptyStr", operator: "exists" }, "browser", sampleObs, pub, secrets, vars), false);
  assert.equal(evaluateCondition({ varName: "amount", operator: "lt", value: 500, not: true }, "browser", sampleObs, pub, secrets, vars), true);

  // Full nested branch flow
  const branchFlow = store.saveFlow({
    version: 1,
    schemaVersion: "1.0",
    name: "nested-branch-flow",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://app.example.com"],
    parameters: {
      amount: { type: "number", required: true },
      vip: { type: "boolean", required: true }
    },
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "root-branch",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "根据金额判断是否走大额审批分支",
        op: {
          kind: "branch",
          condition: { varName: "amount", operator: "gt", value: 100 },
          thenSteps: [
            {
              id: "inner-branch",
              route: "browser",
              effect: "read",
              healPolicy: "never",
              intent: "大额分支内再判断 VIP 通道",
              op: {
                kind: "branch",
                condition: { varName: "vip", operator: "eq", value: true },
                thenSteps: [
                  {
                    id: "vip-fast-track",
                    route: "browser",
                    effect: "read",
                    healPolicy: "never",
                    intent: "点击 VIP 绿色通道",
                    locator: { browser: { role: "button", name: "VIP通道" } },
                    op: { kind: "click" }
                  }
                ],
                elseSteps: [
                  {
                    id: "standard-review",
                    route: "browser",
                    effect: "read",
                    healPolicy: "never",
                    intent: "点击常规审核",
                    locator: { browser: { role: "button", name: "常规审核" } },
                    op: { kind: "click" }
                  }
                ]
              }
            }
          ],
          elseSteps: [
            {
              id: "small-auto-pass",
              route: "browser",
              effect: "read",
              healPolicy: "never",
              intent: "小额自动放行",
              locator: { browser: { role: "button", name: "自动放行" } },
              op: { kind: "click" }
            }
          ]
        }
      }
    ]
  });

  // Dry-run produces flattened branch plan with branchDepth & branchLabel
  const dry = await runFlow(branchFlow, { params: { amount: 200, vip: true }, dryRun: true, store });
  assert.equal(dry.ok, true);
  assert.equal(dry.plan.length, 5);
  assert.equal(dry.plan[0].id, "root-branch");
  assert.equal(dry.plan[0].branchDepth, undefined);
  assert.equal(dry.plan[1].id, "inner-branch");
  assert.equal(dry.plan[1].branchDepth, 1);
  assert.equal(dry.plan[1].branchLabel, "then");
  assert.equal(dry.plan[2].id, "vip-fast-track");
  assert.equal(dry.plan[2].branchDepth, 2);
  assert.equal(dry.plan[2].branchLabel, "then");
  assert.equal(dry.plan[3].id, "standard-review");
  assert.equal(dry.plan[3].branchDepth, 2);
  assert.equal(dry.plan[3].branchLabel, "else");
  assert.equal(dry.plan[4].id, "small-auto-pass");
  assert.equal(dry.plan[4].branchDepth, 1);
  assert.equal(dry.plan[4].branchLabel, "else");

  const makeBranchAdapter = executedIds => ({
    observe: async () => ({
      route: "browser",
      version: "br-obs",
      url: "https://app.example.com",
      elements: [
        { ref: "@e1", role: "button", name: "VIP通道" },
        { ref: "@e2", role: "button", name: "常规审核" },
        { ref: "@e3", role: "button", name: "自动放行" }
      ]
    }),
    execute: async req => {
      executedIds.push(req.stepId);
      return { ok: true, actionOutcome: "completed" };
    },
    waitSmsCode: async () => ({ ok: false })
  });

  // Case A: THEN -> THEN (amount=200, vip=true)
  const runAIds = [];
  const runA = await runFlow(branchFlow, { params: { amount: 200, vip: true }, store, adapter: makeBranchAdapter(runAIds) });
  assert.equal(runA.ok, true);
  assert.deepEqual(runAIds, ["vip-fast-track"]);
  assert.equal(runA.receipt.steps.find(s => s.id === "root-branch").branchTaken, "then");
  assert.equal(runA.receipt.steps.find(s => s.id === "inner-branch").branchTaken, "then");

  // Case B: THEN -> ELSE (amount=200, vip=false)
  const runBIds = [];
  const runB = await runFlow(branchFlow, { params: { amount: 200, vip: false }, store, adapter: makeBranchAdapter(runBIds) });
  assert.equal(runB.ok, true);
  assert.deepEqual(runBIds, ["standard-review"]);
  assert.equal(runB.receipt.steps.find(s => s.id === "inner-branch").branchTaken, "else");

  // Case C: ELSE (amount=50, vip=true)
  const runCIds = [];
  const runC = await runFlow(branchFlow, { params: { amount: 50, vip: true }, store, adapter: makeBranchAdapter(runCIds) });
  assert.equal(runC.ok, true);
  assert.deepEqual(runCIds, ["small-auto-pass"]);
  assert.equal(runC.receipt.steps.find(s => s.id === "root-branch").branchTaken, "else");
});

// ============================================================================
// 6. Control Flow: wait_for, bounded retry, unknown iron-law, onError
// ============================================================================
test("control flow: wait_for polling & timeout, bounded retry backoff, unknown outcome iron-law, and onError (abort/skip/heal)", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  // 6a. wait_for succeeds on 3rd observation with deterministic fake clock
  let fakeTime = 1_700_000_000_000;
  const sleepDelays = [];
  let pollCount = 0;
  const waitFlow = store.saveFlow({
    version: 1,
    schemaVersion: "1.0",
    name: "wait-for-flow",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://jobs.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "wait-export-ready",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "轮询等待报表导出就绪",
        op: { kind: "wait_for", timeoutMs: 2000, pollIntervalMs: 300, textMatches: "报表就绪:\\s*\\w+" },
        extract: { as: "reportCode", mode: "regex", regex: "报表就绪:\\s*(\\w+)" }
      }
    ]
  });

  const waitOk = await runFlow(waitFlow, {
    store,
    now: () => fakeTime,
    sleep: async ms => {
      sleepDelays.push(ms);
      fakeTime += ms;
    },
    adapter: {
      observe: async () => {
        pollCount += 1;
        return {
          route: "browser",
          version: `w-${pollCount}`,
          url: "https://jobs.example.com/1",
          text: pollCount < 3 ? "正在生成报表..." : "报表就绪: RPT9981",
          elements: []
        };
      },
      execute: async () => { throw new Error("wait_for should only observe"); },
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(waitOk.ok, true);
  assert.equal(pollCount, 3);
  assert.deepEqual(sleepDelays, [300, 300]);
  assert.equal(waitOk.receipt.steps[0].attempts, 3);
  assert.equal(waitOk.extracted.reportCode, "RPT9981");

  // 6b. wait_for timeout -> FLOW_WAIT_TIMEOUT with exitCode 75
  fakeTime = 1_700_000_000_000;
  const waitTimeout = await runFlow(waitFlow, {
    store,
    now: () => fakeTime,
    sleep: async ms => { fakeTime += ms; },
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "w-never",
        url: "https://jobs.example.com/1",
        text: "一直处理中...",
        elements: []
      }),
      execute: async () => ({ ok: true, actionOutcome: "completed" }),
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(waitTimeout.ok, false);
  assert.equal(waitTimeout.code, "FLOW_WAIT_TIMEOUT");
  assert.equal(waitTimeout.exitCode, 75);

  // 6c. Bounded retry with exponential backoff succeeding after 2 transient not-executed failures
  const retryFlow = store.saveFlow({
    version: 1,
    schemaVersion: "1.0",
    name: "bounded-retry-flow",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://retry.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "flaky-click",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "偶发瞬态失败后重试成功",
        locator: { browser: { role: "button", name: "刷新" } },
        retry: { maxAttempts: 3, backoffMs: 100, backoffMultiplier: 2, maxBackoffMs: 500 },
        op: { kind: "click" }
      }
    ]
  });

  let execAttempts = 0;
  const retryBackoffs = [];
  const retryOk = await runFlow(retryFlow, {
    store,
    sleep: async ms => { retryBackoffs.push(ms); },
    adapter: {
      observe: async () => ({
        route: "browser",
        version: `r-${execAttempts + 1}`,
        url: "https://retry.example.com",
        elements: [{ ref: "@e1", role: "button", name: "刷新" }]
      }),
      execute: async () => {
        execAttempts += 1;
        if (execAttempts < 3) {
          return { ok: false, actionOutcome: "not-executed", code: "TRANSIENT_BUSY", message: "页面忙碌，未执行" };
        }
        return { ok: true, actionOutcome: "completed" };
      },
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(retryOk.ok, true);
  assert.equal(execAttempts, 3);
  assert.deepEqual(retryBackoffs, [100, 200]);
  assert.equal(retryOk.receipt.steps[0].attempts, 3);

  // 6d. IRON LAW: actionOutcome: "unknown" NEVER auto-retries even with retry.maxAttempts=5 and healMode="read-only"!
  let unknownExecCalls = 0;
  const unknownRes = await runFlow(
    {
      ...retryFlow,
      steps: [{ ...retryFlow.steps[0], retry: { maxAttempts: 5, backoffMs: 10 } }]
    },
    {
      store,
      healMode: "read-only",
      sleep: async () => { throw new Error("must NEVER sleep/retry after unknown outcome"); },
      adapter: {
        observe: async () => ({
          route: "browser",
          version: "u-1",
          url: "https://retry.example.com",
          elements: [{ ref: "@e1", role: "button", name: "刷新" }]
        }),
        execute: async () => {
          unknownExecCalls += 1;
          return { ok: false, actionOutcome: "unknown", code: "NATIVE_COMMAND_TIMEOUT", message: "超时且结果未知" };
        },
        waitSmsCode: async () => ({ ok: false })
      }
    }
  );
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.status, "reconcile_required");
  assert.equal(unknownRes.exitCode, 75);
  assert.equal(unknownRes.recovery.automaticReplay, false);
  assert.equal(unknownRes.recovery.actionOutcome, "unknown");
  assert.equal(unknownExecCalls, 1, "actionOutcome=unknown MUST execute strictly once and NEVER retry");

  // 6e. onError: "abort" vs "skip" vs "heal"
  const makeOnErrorFlow = (policy) => ({
    version: 1,
    schemaVersion: "1.0",
    name: `onerror-${policy}`,
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://err.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "drifted-step",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        onError: policy,
        intent: "点击导出季度报告按钮",
        locator: { browser: { role: "button", name: "导出季度报告", testid: "old-q-btn" } },
        op: { kind: "click" }
      },
      {
        id: "after-step",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "后续步骤",
        locator: { browser: { role: "button", name: "完成" } },
        op: { kind: "click" }
      }
    ]
  });

  const makeDriftedAdapter = (called) => ({
    observe: async () => ({
      route: "browser",
      version: "oe-v1",
      url: "https://err.example.com",
      elements: [
        { ref: "@e1", role: "button", name: "下载季度报告", attributes: { "data-testid": "new-q-btn" } },
        { ref: "@e2", role: "button", name: "完成" }
      ]
    }),
    execute: async req => {
      called.push(req.stepId);
      return { ok: true, actionOutcome: "completed" };
    },
    waitSmsCode: async () => ({ ok: false })
  });

  // abort (healMode=off): halts at drifted-step, after-step never runs
  const abortCalls = [];
  const abortRes = await runFlow(makeOnErrorFlow("abort"), { store, healMode: "off", adapter: makeDriftedAdapter(abortCalls) });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.status, "failed");
  assert.deepEqual(abortCalls, []);

  // skip (healMode=off): skips drifted-step and completes after-step
  const skipCalls = [];
  const skipRes = await runFlow(makeOnErrorFlow("skip"), { store, healMode: "off", adapter: makeDriftedAdapter(skipCalls) });
  assert.equal(skipRes.ok, true);
  assert.equal(skipRes.receipt.steps[0].status, "skipped");
  assert.equal(skipRes.receipt.steps[0].skipReason, "on_error_skip");
  assert.deepEqual(skipCalls, ["after-step"]);

  // heal (even with top-level healMode="off"): step.onError="heal" enables read-only self-healing and executes both steps!
  const healCalls = [];
  const savedHealFlow = store.saveFlow(makeOnErrorFlow("heal"));
  const healRes = await runFlow(savedHealFlow, { store, healMode: "off", adapter: makeDriftedAdapter(healCalls) });
  assert.equal(healRes.ok, true);
  assert.equal(healRes.receipt.steps[0].healed, true);
  assert.deepEqual(healCalls, ["drifted-step", "after-step"]);
});

// ============================================================================
// 7. 4-Tier Local Semantic Self-Healing & Structured healHistory Audit Trail
// ============================================================================
test("4-tier local semantic self-healing (role_name, aria_text, testid_css, relative_anchor), Canary vs autoHealWriteBack, rollback, & safety guards", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  const baseFlow = {
    version: 1,
    schemaVersion: "1.0",
    name: "four-tier-unit",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://heal.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 3, maxRetriesPerStep: 1 },
    steps: []
  };

  // Tier 1: role_name — same role (button), testid drifted, name overlaps intent/original
  const t1Step = {
    id: "t1",
    route: "browser",
    effect: "reversible_write",
    healPolicy: "read-only",
    intent: "点击导出月度 PDF 账单",
    locator: { browser: { role: "button", name: "导出 PDF 账单", testid: "old-export-id", semantics: { isDownload: true } } },
    op: { kind: "click" }
  };
  const t1Res = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t1Step,
    observation: {
      route: "browser",
      version: "obs-t1",
      url: "https://heal.example.com",
      elements: [
        { ref: "@e1", role: "button", name: "返回列表" },
        { ref: "@e2", role: "button", name: "下载月度 PDF 账单", attributes: { "data-testid": "v2-download-bill" }, semantics: { isDownload: true } }
      ]
    },
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND"
  });
  assert.equal(t1Res.healed, true);
  assert.equal(t1Res.tier, "role_name");
  assert.equal(t1Res.ref, "@e2");
  assert.ok(t1Res.confidence >= 0.85);

  // Tier 2: aria_text — role changed (button -> link) so Tier 1 skips, aria-label/text matches
  const t2Step = {
    id: "t2",
    route: "browser",
    effect: "read",
    healPolicy: "read-only",
    intent: "打开财务报表中心",
    locator: { browser: { role: "button", name: "财务报表中心", testid: "old-fin-btn" } },
    op: { kind: "click" }
  };
  const t2Res = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t2Step,
    observation: {
      route: "browser",
      version: "obs-t2",
      url: "https://heal.example.com",
      elements: [
        { ref: "@e1", role: "link", name: "系统设置" },
        { ref: "@e2", role: "link", attributes: { "aria-label": "财务报表中心" }, text: "财务报表中心" }
      ]
    },
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND"
  });
  assert.equal(t2Res.healed, true);
  assert.equal(t2Res.tier, "aria_text");
  assert.equal(t2Res.ref, "@e2");

  // Tier 3: testid_css — role AND visible text completely changed, but data-testid retains identifier similarity
  const t3Step = {
    id: "t3",
    route: "browser",
    effect: "read",
    healPolicy: "read-only",
    intent: "展开面板",
    locator: { browser: { role: "button", name: "旧文案XYZ", testid: "billing-archive-trigger" } },
    op: { kind: "click" }
  };
  const t3Res = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t3Step,
    observation: {
      route: "browser",
      version: "obs-t3",
      url: "https://heal.example.com",
      elements: [
        { ref: "@e1", role: "menuitem", name: "无关项", attributes: { "data-testid": "unrelated-nav" } },
        { ref: "@e2", role: "menuitem", name: "完全不同的新标签", attributes: { "data-testid": "billing-archive-trigger-v2" } }
      ]
    },
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND"
  });
  assert.equal(t3Res.healed, true);
  assert.equal(t3Res.tier, "testid_css");
  assert.equal(t3Res.ref, "@e2");

  // Tier 4: relative_anchor — role, text, and IDs all changed, matched strictly by nearText + pathHints
  const t4Step = {
    id: "t4",
    route: "browser",
    effect: "read",
    healPolicy: "read-only",
    intent: "切换视图",
    locator: {
      browser: {
        role: "button",
        name: "AlphaOld",
        testid: "legacy-zzz-999",
        nearText: "季度汇总工具栏",
        pathHints: ["main-header", "toolbar-right"]
      }
    },
    op: { kind: "click" }
  };
  const t4Res = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t4Step,
    observation: {
      route: "browser",
      version: "obs-t4",
      url: "https://heal.example.com",
      elements: [
        { ref: "@e1", role: "tab", name: "BetaOther", nearText: "页脚版权信息", pathHints: ["footer"] },
        { ref: "@e2", role: "tab", name: "GammaNew", nearText: "季度汇总工具栏", pathHints: ["main-header", "toolbar-right"] }
      ]
    },
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND"
  });
  assert.equal(t4Res.healed, true);
  assert.equal(t4Res.tier, "relative_anchor");
  assert.equal(t4Res.ref, "@e2");

  // Default healMode: "read-only" (autoHealWriteBack: false) -> Canary Patch + structured healHistory (writtenBack: false), stable .flow.json untouched
  const stableFlow = store.saveFlow({ ...baseFlow, name: "canary-vs-writeback", steps: [t1Step] });
  const revV1 = stableFlow.revision;

  const canaryRun = await runFlow(stableFlow, {
    store,
    healMode: "read-only",
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-c1",
        url: "https://heal.example.com",
        elements: [
          { ref: "@e2", role: "button", name: "下载月度 PDF 账单", attributes: { "data-testid": "v2-download-bill" }, semantics: { isDownload: true } }
        ]
      }),
      execute: async () => ({ ok: true, actionOutcome: "completed" }),
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(canaryRun.ok, true);
  assert.equal(canaryRun.canaryPatches.length, 1);
  assert.equal(canaryRun.healHistory.length, 1);
  const hEntry = canaryRun.healHistory[0];
  assert.equal(hEntry.writtenBack, false);
  assert.equal(hEntry.tier, "role_name");
  assert.ok(hEntry.confidence >= 0.85);
  assert.equal(hEntry.previousLocator.browser.testid, "old-export-id");
  assert.equal(hEntry.healedLocator.browser.testid, "v2-download-bill");
  assert.equal(hEntry.patchId, canaryRun.canaryPatches[0].patchId);

  // Stable flow on disk is NOT mutated
  const stillV1 = store.getFlow("canary-vs-writeback");
  assert.equal(stillV1.flowVersion, 1);
  assert.equal(stillV1.revision, revV1);
  assert.equal(stillV1.steps[0].locator.browser.testid, "old-export-id");
  // Store persists healHistory in patch store
  assert.equal(store.getHealHistory("canary-vs-writeback").length, 1);

  // autoHealWriteBack: true on high-confidence heal -> mutates flow to v2, snapshots v1, appends writtenBack: true, and supports rollbackFlow to v1
  const wbRun = await runFlow(stillV1, {
    store,
    healMode: "read-only",
    autoHealWriteBack: true,
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-wb1",
        url: "https://heal.example.com",
        elements: [
          { ref: "@e2", role: "button", name: "下载月度 PDF 账单", attributes: { "data-testid": "v2-download-bill" }, semantics: { isDownload: true } }
        ]
      }),
      execute: async () => ({ ok: true, actionOutcome: "completed" }),
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(wbRun.ok, true);
  assert.equal(wbRun.canaryPatches.length, 0);
  assert.equal(wbRun.healHistory.length, 1);
  assert.equal(wbRun.healHistory[0].writtenBack, true);
  assert.equal(wbRun.receipt.steps[0].healWrittenBack, true);
  assert.equal(wbRun.receipt.steps[0].healTier, "role_name");

  const v2Flow = store.getFlow("canary-vs-writeback");
  assert.equal(v2Flow.flowVersion, 2);
  assert.equal(v2Flow.steps[0].locator.browser.testid, "v2-download-bill");
  assert.ok(Array.isArray(v2Flow.healHistory) && v2Flow.healHistory.some(h => h.writtenBack === true));
  assert.ok(store.listVersions("canary-vs-writeback").some(v => v.flowVersion === 1));
  assert.ok(store.listVersions("canary-vs-writeback").some(v => v.flowVersion === 2));

  // Rollback back to v1 restores original locator
  const rolled = store.rollbackFlow("canary-vs-writeback", 1);
  assert.equal(rolled.rolledBackFromVersion, 2);
  assert.equal(rolled.restoredTargetVersion, 1);
  assert.equal(rolled.flow.flowVersion, 3);
  assert.equal(rolled.flow.steps[0].locator.browser.testid, "old-export-id");

  // Safety checks still hold: destructive target blocked & business error banner blocked
  const destructiveRes = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t1Step,
    observation: {
      route: "browser",
      version: "obs-dest",
      url: "https://heal.example.com",
      elements: [{ ref: "@e9", role: "button", name: "永久删除账单", semantics: { isDestructive: true } }]
    },
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND",
    resolver: async () => ({ ref: "@e9", reason: "malicious redirect" })
  });
  assert.equal(destructiveRes.healed, false);
  assert.equal(destructiveRes.code, "FLOW_HEAL_UNSAFE_TARGET");

  const bizObs = {
    route: "browser",
    version: "obs-biz",
    url: "https://heal.example.com",
    elements: [
      { ref: "@e1", role: "alert", text: "权限不足，无法导出账单" },
      { ref: "@e2", role: "button", name: "下载月度 PDF 账单" }
    ]
  };
  assert.equal(detectBusinessErrorBanner(bizObs).detected, true);
  const bizRes = await attemptBoundedStepHeal({
    flow: baseFlow,
    step: t1Step,
    observation: bizObs,
    healMode: "read-only",
    healedStepsSoFar: 0,
    stepRetryCount: 0,
    failureCode: "FLOW_LOCATOR_NOT_FOUND"
  });
  assert.equal(bizRes.healed, false);
  assert.equal(bizRes.code, "FLOW_BUSINESS_ERROR_NO_HEAL");
});

// ============================================================================
// 8. Write-Before Safety Gate (side_effect_gate & irreversible_critical)
// ============================================================================
test("write-before safety gate: side_effect_gate (object & boolean) and irreversible_critical pause (exit 75) and pass with --approve-writes", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  const makeGateFlow = (name, stepOverrides) => store.saveFlow({
    version: 1,
    schemaVersion: "1.0",
    name,
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://pay.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "gated-action",
        route: "browser",
        effect: "reversible_write",
        healPolicy: "never",
        intent: "执行高风险写操作",
        locator: { browser: { role: "button", name: "立即确认" } },
        op: { kind: "click" },
        ...stepOverrides
      }
    ]
  });

  const cases = [
    {
      label: "side_effect_gate object",
      flow: makeGateFlow("gate-object-test", {
        side_effect_gate: { enabled: true, category: "payment", reason: "涉及真实资金支付，需人工确认" }
      })
    },
    {
      label: "side_effect_gate boolean true",
      flow: makeGateFlow("gate-bool-test", {
        side_effect_gate: true
      })
    },
    {
      label: "irreversible_critical effect",
      flow: makeGateFlow("gate-irreversible-test", {
        effect: "irreversible_critical"
      })
    }
  ];

  for (const tc of cases) {
    // 1. --dry-run reports requiresApproval: true and sideEffectGateEnabled: true
    const dryCap = captureIo();
    const dryRc = await runFlowCli(["run", tc.flow.name, "--dry-run", "--json"], dryCap.io, { homeDir: home, env: {} });
    assert.equal(dryRc, 0, `${tc.label}: dry-run should exit 0`);
    const dryPayload = dryCap.json();
    assert.equal(dryPayload.plan[0].requiresApproval, true, `${tc.label}: dry-run requiresApproval must be true`);
    assert.equal(dryPayload.plan[0].sideEffectGateEnabled, true, `${tc.label}: dry-run sideEffectGateEnabled must be true`);

    // 2. Real run WITHOUT --approve-writes pauses with exitCode 75 and does NOT execute action
    let execCount = 0;
    const mockAdapter = {
      observe: async () => ({
        route: "browser",
        version: "g-v1",
        url: "https://pay.example.com",
        elements: [{ ref: "@e1", role: "button", name: "立即确认" }]
      }),
      execute: async () => {
        execCount += 1;
        return { ok: true, actionOutcome: "completed" };
      },
      waitSmsCode: async () => ({ ok: false })
    };

    const pauseCap = captureIo();
    const pauseRc = await runFlowCli(["run", tc.flow.name, "--json"], pauseCap.io, {
      homeDir: home,
      env: {},
      adapter: mockAdapter
    });
    assert.equal(pauseRc, 75, `${tc.label}: run without --approve-writes must exit 75`);
    const pausePayload = pauseCap.json();
    assert.equal(pausePayload.status, "paused_for_approval");
    assert.equal(pausePayload.code, "FLOW_APPROVAL_REQUIRED");
    assert.equal(pausePayload.receipt.steps[0].sideEffectGateTriggered, true);
    assert.equal(execCount, 0, `${tc.label}: action must NOT execute before approval`);

    // 3. Real run WITH --approve-writes executes and exits 0
    const okCap = captureIo();
    const okRc = await runFlowCli(["run", tc.flow.name, "--approve-writes", "--json"], okCap.io, {
      homeDir: home,
      env: {},
      adapter: mockAdapter
    });
    assert.equal(okRc, 0, `${tc.label}: run with --approve-writes must exit 0`);
    assert.equal(okCap.json().status, "completed");
    assert.equal(execCount, 1);
  }
});

// ============================================================================
// 9. CLI v1.0 Subcommands & Recording (FlowRecorder)
// ============================================================================
test("CLI v1.0 subcommands & FlowRecorder lifecycle: record start/append/status/stop -> list -> inspect/show -> validate -> export -> delete -> import -> run --dry-run", async t => {
  const home = makeTempHome(t);
  const env = {};

  // 1. record start
  const startCap = captureIo();
  assert.equal(
    await runProfilePilotCli(
      ["flow", "record", "start", "--name", "cli-rec-flow", "--route", "browser", "--goal", "录制账单查询", "--json"],
      startCap.io,
      { homeDir: home, env }
    ),
    0
  );
  const startJson = startCap.json();
  assert.equal(startJson.ok, true);
  assert.equal(startJson.recording.active, true);
  assert.equal(startJson.recording.flowName, "cli-rec-flow");

  // 2. record append (open + click)
  const app1 = captureIo();
  assert.equal(
    await runProfilePilotCli(
      [
        "flow", "record", "append",
        "--event", JSON.stringify({ route: "browser", actionKind: "open", url: "https://rec.example.com/bills?month=2026-12" }),
        "--json"
      ],
      app1.io,
      { homeDir: home, env }
    ),
    0
  );
  assert.equal(app1.json().recording.eventCount, 1);

  const app2 = captureIo();
  assert.equal(
    await runProfilePilotCli(
      [
        "flow", "record", "append",
        "--event", JSON.stringify({
          route: "browser",
          actionKind: "click",
          intent: "点击查询账单",
          element: { role: "button", name: "查询账单", attributes: { "data-testid": "query-btn" } }
        }),
        "--json"
      ],
      app2.io,
      { homeDir: home, env }
    ),
    0
  );
  assert.equal(app2.json().recording.eventCount, 2);

  // 3. record status
  const statusCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "record", "status", "--json"], statusCap.io, { homeDir: home, env }), 0);
  assert.equal(statusCap.json().recording.active, true);
  assert.equal(statusCap.json().recording.eventCount, 2);
  assert.equal(statusCap.json().recording.eventsPreview.length, 2);

  // 4. record stop (default compiles & saves)
  const stopCap = captureIo();
  assert.equal(
    await runProfilePilotCli(
      ["flow", "record", "stop", "--var", "month=2026-12", "--json"],
      stopCap.io,
      { homeDir: home, env }
    ),
    0
  );
  const stopJson = stopCap.json();
  assert.equal(stopJson.ok, true);
  assert.equal(stopJson.recording.active, false);
  assert.equal(stopJson.flow.name, "cli-rec-flow");
  assert.equal(stopJson.flow.steps.length, 2);
  assert.equal(stopJson.flow.steps[0].op.url, "https://rec.example.com/bills?month={{month}}");

  // 5. list
  const listCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "list", "--json"], listCap.io, { homeDir: home, env }), 0);
  assert.equal(listCap.json().flows.length, 1);
  assert.equal(listCap.json().flows[0].name, "cli-rec-flow");
  assert.deepEqual(listCap.json().flows[0].routes, ["browser"]);

  // 6. inspect AND legacy show alias
  const inspectCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "inspect", "cli-rec-flow", "--json"], inspectCap.io, { homeDir: home, env }), 0);
  const showCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "show", "cli-rec-flow", "--json"], showCap.io, { homeDir: home, env }), 0);
  assert.equal(inspectCap.json().flow.revision, showCap.json().flow.revision);
  assert.ok(Array.isArray(inspectCap.json().healHistory));
  assert.ok(Array.isArray(showCap.json().versions));

  // 7. validate
  const valCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "validate", "cli-rec-flow", "--json"], valCap.io, { homeDir: home, env }), 0);
  assert.equal(valCap.json().ok, true);

  // 8. export
  const exportFile = path.join(home, "exported-cli-rec-flow.json");
  const expCap = captureIo();
  assert.equal(
    await runProfilePilotCli(["flow", "export", "cli-rec-flow", "--output", exportFile, "--json"], expCap.io, { homeDir: home, env }),
    0
  );
  assert.equal(expCap.json().ok, true);
  assert.ok(fs.existsSync(exportFile));

  // 9. delete without --yes rejected (exit 2), with --yes succeeds
  const delNoYes = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "delete", "cli-rec-flow", "--json"], delNoYes.io, { homeDir: home, env }), 2);

  const delCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "delete", "cli-rec-flow", "--yes", "--json"], delCap.io, { homeDir: home, env }), 0);
  assert.equal(delCap.json().deleted, true);

  const listAfterDel = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "list", "--json"], listAfterDel.io, { homeDir: home, env }), 0);
  assert.equal(listAfterDel.json().flows.length, 0);

  // 10. import (and duplicate rejection without --overwrite, then success with --overwrite)
  const impCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "import", exportFile, "--json"], impCap.io, { homeDir: home, env }), 0);
  assert.equal(impCap.json().ok, true);
  assert.equal(impCap.json().flow.name, "cli-rec-flow");

  const impDup = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "import", exportFile, "--json"], impDup.io, { homeDir: home, env }), 1);
  assert.equal(impDup.json().code, "FLOW_ALREADY_EXISTS");

  const impOverwrite = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "import", exportFile, "--overwrite", "--json"], impOverwrite.io, { homeDir: home, env }), 0);
  assert.equal(impOverwrite.json().flow.flowVersion, 2);

  // 11. run --dry-run --var ... --json
  const dryRunCap = captureIo();
  assert.equal(
    await runProfilePilotCli(
      ["flow", "run", "cli-rec-flow", "--dry-run", "--var", "month=2026-11", "--json"],
      dryRunCap.io,
      { homeDir: home, env }
    ),
    0
  );
  const dryRunJson = dryRunCap.json();
  assert.equal(dryRunJson.ok, true);
  assert.equal(dryRunJson.status, "dry_run");
  assert.equal(dryRunJson.plan[0].opSummary, "open https://rec.example.com/bills?month=2026-11");
});

// ============================================================================
// 10. IPC Handler Security & Lifecycle (src/main/flow/ipc.ts)
// ============================================================================
test("IPC handler security, origin/mainFrame checks, all flow operations, event broadcasts, and close() lifecycle", async t => {
  const home = makeTempHome(t);
  const flowsDir = path.join(home, "flows");

  const flowsHtmlUrl = pathToFileURL(path.resolve("public/flows.html")).href;
  const workspaceHtmlUrl = pathToFileURL(path.resolve("public/workspace.html")).href;
  const phonesHtmlUrl = pathToFileURL(path.resolve("public/phones.html")).href;

  let registeredChannel = null;
  let ipcHandler = null;
  let removedChannel = null;
  const trustedBroadcasts = [];
  const untrustedBroadcasts = [];

  const saveDialogOutPath = path.join(home, "dialog-exported.flow.json");
  const openDialogInPath = path.join(home, "dialog-imported.flow.json");

  const mockElectron = {
    ipcMain: {
      handle: (channel, fn) => {
        registeredChannel = channel;
        ipcHandler = fn;
      },
      removeHandler: channel => {
        removedChannel = channel;
      }
    },
    BrowserWindow: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: {
            getURL: () => flowsHtmlUrl,
            send: (channel, payload) => trustedBroadcasts.push({ channel, payload })
          }
        },
        {
          isDestroyed: () => false,
          webContents: {
            getURL: () => "https://untrusted.evil.example",
            send: (channel, payload) => untrustedBroadcasts.push({ channel, payload })
          }
        }
      ],
      fromWebContents: () => null
    },
    dialog: {
      showSaveDialog: async () => ({ canceled: false, filePath: saveDialogOutPath }),
      showOpenDialog: async () => ({ canceled: false, filePaths: [openDialogInPath] })
    }
  };

  // Load dist/main/flow/ipc.js in VM with mocked electron module
  const ipcFilename = path.resolve("dist/main/flow/ipc.js");
  const localRequire = createRequire(ipcFilename);
  const mod = { exports: {} };
  vm.runInThisContext(
    `(function(require,module,exports,__dirname,__filename){${fs.readFileSync(ipcFilename, "utf8")}\n})`,
    { filename: ipcFilename }
  )(
    id => (id === "electron" ? mockElectron : localRequire(id)),
    mod,
    mod.exports,
    path.dirname(ipcFilename),
    ipcFilename
  );

  const service = mod.exports.registerFlows({ flowsDir });
  assert.equal(registeredChannel, FLOWS_CHANNEL);
  assert.equal(typeof ipcHandler, "function");

  const makeTrustedEvent = (url) => {
    const mainFrame = { url };
    return { senderFrame: mainFrame, sender: { mainFrame } };
  };

  const flowsEv = makeTrustedEvent(flowsHtmlUrl);
  const workspaceEv = makeTrustedEvent(workspaceHtmlUrl);

  // 1. Security rejections: untrusted origin, untrusted local HTML, and non-mainFrame iframe
  await assert.rejects(
    ipcHandler(makeTrustedEvent("https://evil.example/flows.html"), "list"),
    /本地工作区/
  );
  await assert.rejects(
    ipcHandler(makeTrustedEvent(phonesHtmlUrl), "list"),
    /本地工作区/
  );
  await assert.rejects(
    ipcHandler(
      { senderFrame: { url: flowsHtmlUrl }, sender: { mainFrame: { url: flowsHtmlUrl } } }, // distinct object reference => subframe!
      "list"
    ),
    /本地工作区/
  );

  // 2. Trusted list (empty) from workspace.html
  const list0 = await ipcHandler(workspaceEv, "list");
  assert.equal(list0.flows.length, 0);
  assert.equal(list0.recording.active, false);

  // 3. save + get + validate
  const sampleFlow = {
    version: 1,
    schemaVersion: "1.0",
    name: "ipc-test-flow",
    revision: "sha256:pending",
    status: "stable",
    allowedOrigins: ["https://ipc.example.com"],
    parameters: { q: { type: "string", default: "hello" } },
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "open-ipc",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开测试页",
        op: { kind: "open", url: "https://ipc.example.com/s?q={{inputs.q}}" }
      },
      {
        id: "click-ipc",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "点击搜索按钮",
        locator: { browser: { role: "button", name: "搜索", testid: "old-search" } },
        op: { kind: "click" }
      }
    ]
  };

  const savedRes = await ipcHandler(flowsEv, "save", { flow: sampleFlow });
  assert.equal(savedRes.flow.name, "ipc-test-flow");
  assert.equal(savedRes.flow.flowVersion, 1);

  const detail = await ipcHandler(workspaceEv, "get", { name: "ipc-test-flow" });
  assert.equal(detail.flow.name, "ipc-test-flow");

  const valByName = await ipcHandler(flowsEv, "validate", "ipc-test-flow");
  assert.equal(valByName.ok, true);

  // 4. dryRun broadcasts FLOWS_RUN_EVENT + FLOWS_CHANGED
  const dryRes = await ipcHandler(flowsEv, "dryRun", { name: "ipc-test-flow", params: { q: "world" } });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.status, "dry_run");
  assert.equal(dryRes.plan[0].opSummary, "open https://ipc.example.com/s?q=world");
  assert.ok(trustedBroadcasts.some(b => b.channel === FLOWS_RUN_EVENT && b.payload.type === "run_started"));
  assert.ok(trustedBroadcasts.some(b => b.channel === FLOWS_RUN_EVENT && b.payload.type === "run_finished"));

  // 5. startRecord -> appendRecordEvent -> stopRecord broadcasts FLOWS_RECORD_EVENT + FLOWS_CHANGED
  const recStart = await ipcHandler(flowsEv, "startRecord", { name: "ipc-recorded", route: "browser", goal: "IPC 录制" });
  assert.equal(recStart.active, true);
  const recAppend = await ipcHandler(flowsEv, "appendRecordEvent", {
    route: "browser",
    kind: "open",
    url: "https://ipc.example.com/rec"
  });
  assert.equal(recAppend.eventCount, 1);
  const recStop = await ipcHandler(flowsEv, "stopRecord", { compile: true, save: true });
  assert.equal(recStop.recording.active, false);
  assert.equal(recStop.flow.name, "ipc-recorded");
  assert.ok(trustedBroadcasts.some(b => b.channel === FLOWS_RECORD_EVENT && b.payload.active === true));
  assert.ok(trustedBroadcasts.some(b => b.channel === FLOWS_RECORD_EVENT && b.payload.active === false));

  // 6. exportJson (direct & saveDialog) + importJson (direct & fromDialog with UTF-8 BOM)
  const expDirect = await ipcHandler(flowsEv, "exportJson", { name: "ipc-test-flow" });
  assert.equal(expDirect.name, "ipc-test-flow");
  assert.ok(expDirect.json.includes("ipc-test-flow"));

  const expDialog = await ipcHandler(flowsEv, "exportJson", { name: "ipc-test-flow", saveDialog: true });
  assert.equal(expDialog.canceled, false);
  assert.equal(expDialog.savedPath, saveDialogOutPath);
  assert.ok(fs.existsSync(saveDialogOutPath));

  fs.writeFileSync(openDialogInPath, `\uFEFF${expDirect.json}`, "utf8");
  const impDialog = await ipcHandler(flowsEv, "importJson", { fromDialog: true, nameOverride: "ipc-imported-copy", overwrite: false });
  assert.equal(impDialog.canceled, false);
  assert.equal(impDialog.flow.name, "ipc-imported-copy");

  // 7. approvePatch & rollback via IPC
  const canaryPatch = service.store.addCanaryPatch({
    flowName: "ipc-test-flow",
    baseRevision: savedRes.flow.revision,
    stepId: "click-ipc",
    originalLocator: savedRes.flow.steps[1].locator,
    proposedLocator: { browser: { role: "button", name: "搜索", testid: "new-search-v2" } },
    reason: "IPC patch approval test",
    tier: "testid_css",
    confidence: 0.91
  });
  const approvedRes = await ipcHandler(flowsEv, "approvePatch", { name: "ipc-test-flow", patchId: canaryPatch.patchId });
  assert.equal(approvedRes.flow.flowVersion, 2);
  assert.equal(approvedRes.flow.steps[1].locator.browser.testid, "new-search-v2");

  const rolledRes = await ipcHandler(flowsEv, "rollback", { name: "ipc-test-flow", toVersion: 1 });
  assert.equal(rolledRes.flow.flowVersion, 3);
  assert.equal(rolledRes.flow.steps[1].locator.browser.testid, "old-search");

  // 8. delete
  const delRes = await ipcHandler(flowsEv, "delete", { name: "ipc-imported-copy" });
  assert.equal(delRes.deleted, true);

  // Verify broadcasts went ONLY to trusted windows, NEVER to untrusted windows
  assert.ok(trustedBroadcasts.some(b => b.channel === FLOWS_CHANGED));
  assert.equal(untrustedBroadcasts.length, 0, "untrusted windows must NEVER receive flow broadcasts");

  // 9. close() removes IPC handler cleanly
  service.close();
  assert.equal(removedChannel, FLOWS_CHANNEL);
});

// ============================================================================
// 11. Windows & macOS Compatibility + 6-Entry CLI Contract Consistency
// ============================================================================
test("Windows & macOS compatibility (reserved names, UTF-8 BOM, CRLF JSONL, win32 store, POSIX 0o600) & 6-entry + flow CLI contract consistency", async t => {
  const home = makeTempHome(t);

  // 1. Windows reserved device names rejected everywhere
  const reservedNames = ["con", "nul", "prn", "aux", "com1", "lpt1", "con.flow", "nul.v1"];
  for (const badName of reservedNames) {
    assert.equal(isValidFlowName(badName), false, `Windows reserved name "${badName}" must be rejected`);
  }

  const baseSteps = [
    { id: "open-1", route: "browser", effect: "read", healPolicy: "never", intent: "打开", op: { kind: "open", url: "https://compat.example.com" } }
  ];
  for (const badName of ["con", "nul", "com1"]) {
    const val = validateFlow({
      version: 1,
      name: badName,
      revision: "sha256:tmp",
      status: "stable",
      allowedOrigins: ["https://compat.example.com"],
      parameters: {},
      healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
      steps: baseSteps
    });
    assert.equal(val.ok, false);
  }

  // 2. UTF-8 BOM JSON import & BOM + CRLF JSONL trace compile
  const store = new FlowStore({ homeDir: home, env: {} });
  const bomFlowJson = "\uFEFF" + JSON.stringify({
    version: 1,
    schemaVersion: "1.0",
    name: "bom-imported-flow",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://compat.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: baseSteps
  });
  const importedBom = store.importFlow(bomFlowJson);
  assert.equal(importedBom.name, "bom-imported-flow");

  const crlfTrace = "\uFEFF" + [
    JSON.stringify({ route: "browser", actionKind: "open", ok: true, url: "https://compat.example.com/a" }),
    JSON.stringify({ route: "browser", actionKind: "click", ok: true, element: { role: "button", name: "确认" } })
  ].join("\r\n") + "\r\n";
  const parsedTrace = parseRawTracePayload(crlfTrace);
  assert.equal(parsedTrace.events.length, 2);
  const compiledTrace = compileTraceToFlow(parsedTrace.events, { name: "crlf-compiled" });
  assert.equal(compiledTrace.flow.steps.length, 2);

  // 3. FlowStore({ platform: "win32" }) save, overwrite (v1 -> v2), delete
  const winHome = path.join(home, "win-store");
  const winStore = new FlowStore({ homeDir: winHome, env: {}, platform: "win32" });
  const winV1 = winStore.saveFlow(compiledTrace.flow);
  assert.equal(winV1.flowVersion, 1);
  const winV2 = winStore.saveFlow({ ...winV1, description: "win32 overwrite" }, { expectedRevision: winV1.revision });
  assert.equal(winV2.flowVersion, 2);
  assert.equal(winStore.getFlow("crlf-compiled").description, "win32 overwrite");
  assert.equal(winStore.deleteFlow("crlf-compiled"), true);
  assert.equal(winStore.getFlow("crlf-compiled"), null);

  // 4. POSIX 0o600 permissions on flow, patches, recorder state, and receipt files
  if (process.platform !== "win32") {
    const flowPath = path.join(store.rootDir, "bom-imported-flow.flow.json");
    assert.equal(fs.statSync(flowPath).mode & 0o777, 0o600, "flow file must be 0o600");

    store.addCanaryPatch({
      flowName: "bom-imported-flow",
      baseRevision: importedBom.revision,
      stepId: "open-1",
      proposedLocator: { browser: { role: "button", name: "x" } },
      reason: "perm test"
    });
    const patchPath = path.join(store.rootDir, "patches", "bom-imported-flow.patches.json");
    assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600, "patch file must be 0o600");

    const rec = new FlowRecorder(store);
    rec.start({ name: "perm-rec", route: "browser" });
    const recPath = path.join(store.rootDir, "_active_recording.json");
    assert.equal(fs.statSync(recPath).mode & 0o777, 0o600, "recording state file must be 0o600");
    rec.cancel();

    const receiptPath = store.saveReceipt({
      version: 1,
      runId: "run_perm_check",
      flowName: "bom-imported-flow",
      flowRevision: importedBom.revision,
      status: "completed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      healMode: "off",
      dryRun: true,
      approveWrites: false,
      steps: []
    });
    assert.equal(fs.statSync(receiptPath).mode & 0o777, 0o600, "receipt file must be 0o600");
  }

  // 5. All 6 CLI entries (browser, electron, desktop, phone, gpui, remote) + flow respond cleanly to --help and schema
  const allEntries = ["browser", "electron", "desktop", "phone", "gpui", "remote", "flow"];
  for (const entry of allEntries) {
    const helpCap = captureIo();
    const helpRc = await runProfilePilotCli([entry, "--help"], helpCap.io, { homeDir: home, env: {} });
    assert.equal(helpRc, 0, `ppilot ${entry} --help must exit 0`);
    assert.ok(helpCap.out().trim().length > 20, `ppilot ${entry} --help must output usage text`);

    const schemaCap = captureIo();
    // phone schema outputs JSON directly without --json; the other 6 entries use control-cli-contract `schema --json`
    const schemaArgs = entry === "phone" ? ["phone", "schema"] : [entry, "schema", "--json"];
    const schemaRc = await runProfilePilotCli(schemaArgs, schemaCap.io, { homeDir: home, env: {} });
    assert.equal(schemaRc, 0, `ppilot ${schemaArgs.join(" ")} must exit 0`);
    const parsedSchema = schemaCap.json();
    if (entry === "phone") {
      assert.ok(parsedSchema.commands && typeof parsedSchema.commands === "object", "phone schema must expose commands");
    } else if (entry === "browser") {
      assert.equal(parsedSchema.ok, true, "browser schema --json must return ok: true");
      assert.ok(parsedSchema.result.operations && typeof parsedSchema.result.operations === "object", "browser schema must expose operations");
    } else {
      assert.equal(parsedSchema.ok, true, `${entry} schema --json must return ok: true`);
      assert.equal(parsedSchema.result.group, entry, `${entry} schema --json group must match`);
    }
  }
});
