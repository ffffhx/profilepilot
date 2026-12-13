const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");

const {
  validateFlow,
  scanFlowSecrets,
  computeFlowRevision,
  isOriginAllowed
} = require("../dist/main/flow/schema.js");
const { FlowStore, resolveFlowsDir } = require("../dist/main/flow/store.js");
const { compileTraceToFlow, parseRawTracePayload } = require("../dist/main/flow/compiler.js");
const { locateElementInObservation } = require("../dist/main/flow/locator.js");
const { detectBusinessErrorBanner } = require("../dist/main/flow/healer.js");
const { runFlow, createProfilePilotFlowAdapter } = require("../dist/main/flow/runner.js");
const { runFlowCli } = require("../dist/main/flow/cli.js");
const { runProfilePilotCli } = require("../dist/main/profilepilot-cli.js");

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-flow-test-"));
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

function sampleInvoiceFlow(overrides = {}) {
  return {
    version: 1,
    name: "cloud-invoice-export",
    revision: "sha256:placeholder",
    status: "stable",
    allowedOrigins: ["https://console.example-cloud.com"],
    parameters: {
      billingMonth: { type: "string", pattern: "^20\\d{2}-(0[1-9]|1[0-2])$", required: true }
    },
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "open-billing",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开指定月份账单页面",
        op: { kind: "open", url: "https://console.example-cloud.com/billing?month={{billingMonth}}" },
        postcondition: { urlMatches: "/billing\\?month={{billingMonth}}", textAppears: "账单明细" }
      },
      {
        id: "dismiss-promo",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        optional: true,
        intent: "关闭可选公告弹窗",
        locator: {
          browser: { role: "button", name: "不再提示", semantics: { isDialogClose: true } }
        },
        op: { kind: "click" }
      },
      {
        id: "wait-otp",
        route: "phone",
        effect: "read",
        healPolicy: "never",
        optional: true,
        whenPresent: { route: "browser", textAppears: "请输入短信验证码" },
        intent: "从手机读取短信验证码并绑定内存槽位",
        op: { kind: "sms.wait_code", device: "iphone-1", senderPattern: "ExampleCloud", timeoutSec: 30, bindSecretSlot: "otp_code" }
      },
      {
        id: "fill-otp",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        optional: true,
        whenPresent: { route: "browser", textAppears: "请输入短信验证码" },
        intent: "填入短信验证码",
        locator: {
          browser: { role: "textbox", name: "验证码", attributes: { "data-testid": "otp-input" } }
        },
        op: { kind: "fill", value: "{{secret:otp_code}}" }
      },
      {
        id: "click-export-pdf",
        route: "browser",
        effect: "reversible_write",
        healPolicy: "read-only",
        intent: "点击导出 PDF 发票按钮",
        locator: {
          browser: {
            role: "button",
            name: "导出 PDF",
            attributes: { "data-testid": "export-pdf-btn" },
            semantics: { isDownload: true }
          }
        },
        op: { kind: "click" },
        postcondition: { downloadRegistered: true }
      }
    ],
    ...overrides
  };
}

test("schema validation & private 0o600 local store enforce security invariants and optimistic locking", t => {
  const home = makeTempHome(t);
  const resolved = resolveFlowsDir({ homeDir: home, env: {} });
  assert.equal(resolved, path.join(home, ".profilepilot", "flows"));

  const store = new FlowStore({ homeDir: home, env: {} });
  const saved = store.saveFlow(sampleInvoiceFlow());
  assert.equal(saved.flowVersion, 1);
  assert.match(saved.revision, /^sha256:[a-f0-9]{64}$/);
  assert.equal(saved.revision, computeFlowRevision(saved));

  const savedFile = path.join(store.rootDir, "cloud-invoice-export.flow.json");
  assert.ok(fs.existsSync(savedFile));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(savedFile).mode & 0o777, 0o600, "flow file must have 0o600 permissions on POSIX");
  }

  // Optimistic locking detects stale revision
  assert.throws(
    () => store.saveFlow({ ...saved, description: "stale update" }, { expectedRevision: "sha256:stale" }),
    { code: "FLOW_REVISION_CONFLICT" }
  );

  // Blind coordinate fields in locator are rejected
  const withCoords = sampleInvoiceFlow({
    steps: [{
      id: "bad-coord",
      route: "browser",
      effect: "read",
      healPolicy: "never",
      intent: "盲坐标点击",
      locator: { browser: { role: "button", name: "Go", x: 100, y: 200 } },
      op: { kind: "click" }
    }]
  });
  assert.equal(validateFlow(withCoords).ok, false);

  // irreversible_critical cannot have healPolicy="read-only"
  const badIrreversible = sampleInvoiceFlow({
    steps: [{
      id: "pay-now",
      route: "browser",
      effect: "irreversible_critical",
      healPolicy: "read-only",
      intent: "确认付款",
      locator: { browser: { role: "button", name: "确认付款" } },
      op: { kind: "click" }
    }]
  });
  const irrRes = validateFlow(badIrreversible);
  assert.equal(irrRes.ok, false);
  assert.ok(irrRes.errors.some(e => e.code === "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN"));

  // Plaintext secrets (JWT, API key, password literal, 6-digit OTP, URL token) rejected
  const secretFlow = sampleInvoiceFlow({
    steps: [
      {
        id: "open-secret-url",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "打开带 token 的链接",
        op: { kind: "open", url: "https://console.example-cloud.com/auth?access_token=live_super_secret_token_999" }
      },
      {
        id: "fill-pwd",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "输入密码",
        locator: { browser: { role: "textbox", name: "密码", attributes: { type: "password" } } },
        op: { kind: "fill", value: "MyP@ssw0rd123!" }
      },
      {
        id: "fill-jwt",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "填入令牌",
        locator: { browser: { role: "textbox", name: "Token" } },
        op: { kind: "fill", value: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U" }
      },
      {
        id: "fill-otp",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "输入短信验证码",
        locator: { browser: { role: "textbox", name: "短信验证码" } },
        op: { kind: "fill", value: "847291" }
      }
    ]
  });
  const findings = scanFlowSecrets(secretFlow);
  assert.equal(findings.length, 4);
  const secretValidation = validateFlow(secretFlow);
  assert.equal(secretValidation.ok, false);
  const serializedErr = JSON.stringify(secretValidation.errors);
  assert.equal(serializedErr.includes("MyP@ssw0rd123!"), false, "error message must never echo raw password");
  assert.equal(serializedErr.includes("847291"), false, "error message must never echo raw OTP");

  // Origin check prevents prefix/subdomain spoofing
  assert.equal(isOriginAllowed("https://console.example-cloud.com/a", ["https://console.example-cloud.com"]), true);
  assert.equal(isOriginAllowed("https://console.example-cloud.com.evil.com/a", ["https://console.example-cloud.com"]), false);

  // Symlink protection on POSIX
  if (process.platform !== "win32") {
    const linkTarget = path.join(home, "outside.json");
    fs.writeFileSync(linkTarget, "{}");
    const symPath = path.join(store.rootDir, "symlinked.flow.json");
    fs.symlinkSync(linkTarget, symPath);
    assert.throws(() => store.getFlow("symlinked"), { code: "FLOW_STORAGE_UNSAFE" });
  }
});

test("trace compiler distills noisy control-trace, prunes retries/dead-ends, merges fills, parameterizes & sanitizes secrets", () => {
  const rawTraceEvents = [
    { operationId: "op-1", route: "browser", method: "observe", ok: true },
    {
      operationId: "op-2",
      route: "browser",
      actionKind: "open",
      ok: true,
      url: "https://console.example-cloud.com/billing?month=2026-12",
      afterUrl: "https://console.example-cloud.com/billing?month=2026-12",
      afterTextAppears: "账单明细"
    },
    // Failed attempt + superseded attempt via recoveryOf
    {
      operationId: "op-3-fail",
      route: "browser",
      actionKind: "click",
      ok: false,
      actionOutcome: "not-executed",
      element: { role: "button", name: "导出 PDF" }
    },
    {
      operationId: "op-3-stale",
      route: "browser",
      actionKind: "click",
      ok: true,
      element: { role: "button", name: "旧筛选" }
    },
    // Dead-end URL backtrack detour: click wrong page -> back to billing
    {
      operationId: "op-detour-1",
      route: "browser",
      actionKind: "click",
      ok: true,
      afterUrl: "https://console.example-cloud.com/wrong-page",
      element: { role: "link", name: "误点菜单" }
    },
    {
      operationId: "op-detour-back",
      route: "browser",
      actionKind: "back",
      ok: true,
      afterUrl: "https://console.example-cloud.com/billing?month=2026-12"
    },
    // Abandoned temp tab branch
    { operationId: "op-tab-1", route: "browser", actionKind: "newTab", tabId: "tmp-tab", ok: true },
    { operationId: "op-tab-2", route: "browser", actionKind: "click", tabId: "tmp-tab", ok: true, element: { role: "link", name: "帮助" } },
    { operationId: "op-tab-3", route: "browser", actionKind: "closeTab", tabId: "tmp-tab", ok: true },
    // Consecutive fills on the same input should collapse to final value
    {
      operationId: "op-fill-1",
      recoveryOf: "op-3-stale",
      route: "browser",
      actionKind: "fill",
      ok: true,
      value: "2026-1",
      element: { role: "textbox", name: "账期备注", attributes: { "data-testid": "memo-input", class: "css-1a2b3c4d stable-input" } }
    },
    {
      operationId: "op-fill-2",
      route: "browser",
      actionKind: "fill",
      ok: true,
      value: "2026-12 财务归档",
      element: { role: "textbox", name: "账期备注", attributes: { "data-testid": "memo-input", class: "css-9f8e7d6c stable-input" } }
    },
    // Plaintext password input must be automatically sanitized to {{secret:password}}
    {
      operationId: "op-pwd",
      route: "browser",
      actionKind: "fill",
      ok: true,
      value: "SuperSecretPass99!",
      element: { role: "textbox", name: "二次校验密码", attributes: { type: "password", "data-testid": "pwd-input" } }
    },
    // Destructive submit button must be auto-classified as irreversible_critical with healPolicy="never"
    {
      operationId: "op-submit",
      route: "browser",
      actionKind: "click",
      ok: true,
      element: { role: "button", name: "确认付款", attributes: { "data-testid": "pay-btn" } }
    }
  ];

  // Verify JSONL parsing compatibility too
  const jsonl = rawTraceEvents.map(ev => JSON.stringify(ev)).join("\n");
  const parsedJsonl = parseRawTracePayload(jsonl);
  assert.equal(parsedJsonl.events.length, rawTraceEvents.length);

  const compiled = compileTraceToFlow(parsedJsonl.events, {
    name: "distilled-billing",
    goal: "归档并支付月度账单",
    params: { billingMonth: "2026-12" }
  });

  assert.equal(compiled.stats.keptSteps, 4);
  assert.equal(compiled.stats.prunedFailed, 1);
  assert.equal(compiled.stats.prunedRetries, 1);
  assert.equal(compiled.stats.prunedNoise, 1);
  assert.ok(compiled.stats.prunedDeadEnds >= 5);
  assert.equal(compiled.stats.mergedFills, 1);
  assert.equal(compiled.stats.sanitizedSecrets.length, 1);

  // Parameterization replaced 2026-12 with {{billingMonth}}
  assert.equal(compiled.flow.steps[0].op.url, "https://console.example-cloud.com/billing?month={{billingMonth}}");
  assert.equal(compiled.flow.steps[1].op.value, "{{billingMonth}} 财务归档");
  assert.equal(compiled.flow.parameters.billingMonth.pattern, "^20\\d{2}-(0[1-9]|1[0-2])$");

  // Dynamic hash CSS classes stripped
  assert.equal(compiled.flow.steps[1].locator.browser.attributes.class, "stable-input");

  // Secret sanitized: zero plaintext in compiled flow JSON
  const serialized = JSON.stringify(compiled.flow);
  assert.equal(serialized.includes("SuperSecretPass99!"), false);
  assert.equal(compiled.flow.steps[2].op.value, "{{secret:password}}");
  assert.equal(compiled.flow.parameters.password.secret, true);

  // Irreversible button classified strictly
  assert.equal(compiled.flow.steps[3].effect, "irreversible_critical");
  assert.equal(compiled.flow.steps[3].healPolicy, "never");

  // Strict secret mode rejects compilation outright
  assert.throws(
    () => compileTraceToFlow(rawTraceEvents, { name: "strict-flow", secretMode: "reject" }),
    { code: "FLOW_COMPILE_SECRET_DETECTED" }
  );
});

test("cross-platform MALB locator supports browser, desktop, phone and fails closed on ambiguity", () => {
  // 1. Requires fresh observation.version
  const noVersion = locateElementInObservation(
    "browser",
    { browser: { role: "button", name: "保存" } },
    { route: "browser", version: "", elements: [{ ref: "@e1", role: "button", name: "保存" }] }
  );
  assert.equal(noVersion.ok, false);
  assert.equal(noVersion.code, "FLOW_OBSERVATION_VERSION_REQUIRED");

  // 2. Rejects blind coordinates
  const blindCoords = locateElementInObservation(
    "browser",
    { browser: { role: "button", name: "保存", x: 10, y: 20 } },
    { route: "browser", version: "v1", elements: [{ ref: "@e1", role: "button", name: "保存" }] }
  );
  assert.equal(blindCoords.ok, false);
  assert.equal(blindCoords.code, "FLOW_BLIND_COORDINATES_FORBIDDEN");

  // 3. Browser unique multi-anchor match (and rejects cross-origin spoof)
  const browserMatch = locateElementInObservation(
    "browser",
    {
      browser: {
        role: "button",
        name: "导出 PDF",
        attributes: { "data-testid": "export-pdf-btn" },
        semantics: { isDownload: true },
        frameOrigin: "https://console.example-cloud.com"
      }
    },
    {
      route: "browser",
      version: "obs-42",
      url: "https://console.example-cloud.com/billing",
      elements: [
        {
          ref: "@e1",
          role: "button",
          name: "导出 PDF",
          attributes: { "data-testid": "export-pdf-btn" },
          semantics: { isDownload: true },
          frameOrigin: "https://evil-iframe.example"
        },
        {
          ref: "@e2",
          role: "button",
          name: "导出 PDF",
          attributes: { "data-testid": "export-pdf-btn" },
          semantics: { isDownload: true },
          frameOrigin: "https://console.example-cloud.com"
        }
      ]
    }
  );
  assert.equal(browserMatch.ok, true);
  assert.equal(browserMatch.ref, "@e2");
  assert.equal(browserMatch.version, "obs-42");

  // 4. Desktop (AX/UIA) match
  const desktopMatch = locateElementInObservation(
    "desktop",
    {
      desktop: {
        processName: "Finder",
        windowTitleRegex: "选择文件",
        automationId: "open-btn",
        role: "AXButton",
        title: "打开"
      }
    },
    {
      route: "desktop",
      version: "a".repeat(32),
      processName: "Finder",
      windowTitle: "选择文件 - 发票",
      elements: [
        { ref: "e1", role: "AXButton", title: "取消", automationId: "cancel-btn" },
        { ref: "e2", role: "AXButton", title: "打开", automationId: "open-btn" }
      ]
    }
  );
  assert.equal(desktopMatch.ok, true);
  assert.equal(desktopMatch.ref, "e2");

  // 5. Phone native selector match
  const phoneMatch = locateElementInObservation(
    "phone",
    {
      phone: {
        packageName: "com.example.bank",
        resourceId: "com.example.bank:id/btn_confirm",
        text: "确认授权"
      }
    },
    {
      route: "phone",
      version: "gen-7",
      elements: [
        { ref: "p1", packageName: "com.example.bank", resourceId: "com.example.bank:id/btn_cancel", text: "取消" },
        { ref: "p2", packageName: "com.example.bank", resourceId: "com.example.bank:id/btn_confirm", text: "确认授权" }
      ]
    }
  );
  assert.equal(phoneMatch.ok, true);
  assert.equal(phoneMatch.ref, "p2");

  // 6. Ambiguity rejection: two identical "删除" buttons -> FLOW_LOCATOR_AMBIGUOUS
  const ambiguous = locateElementInObservation(
    "browser",
    { browser: { role: "button", name: "删除" } },
    {
      route: "browser",
      version: "obs-99",
      elements: [
        { ref: "@e10", role: "button", name: "删除" },
        { ref: "@e11", role: "button", name: "删除" }
      ]
    }
  );
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "FLOW_LOCATOR_AMBIGUOUS");
  assert.equal(ambiguous.topCandidates.length, 2);
});

test("runner enforces parameterized replay, optional/whenPresent, sms.wait_code in-memory secretSlots (zero disk leak)", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });
  const flow = store.saveFlow(sampleInvoiceFlow());

  const executedActions = [];
  const secretOtp = "654321";

  // Verify real management adapter maps sms.wait_code to phone/sms-wait
  const mgmtCalls = [];
  const realAdapter = createProfilePilotFlowAdapter({
    request: async cmd => {
      mgmtCalls.push(cmd);
      return {
        version: 1,
        id: "sms-1",
        ok: true,
        data: {
          matched: true,
          message: { messageId: "m1", sender: "ExampleCloud", message: `您的验证码是 ${secretOtp}，5分钟内有效`, code: secretOtp }
        }
      };
    },
    browserExecutor: {
      observe: async () => ({
        route: "browser",
        version: "obs-1",
        url: "https://console.example-cloud.com/billing?month=2026-12",
        text: "账单明细 请输入短信验证码",
        elements: [
          { ref: "@e5", role: "textbox", name: "验证码", attributes: { "data-testid": "otp-input" } },
          { ref: "@e6", role: "button", name: "导出 PDF", attributes: { "data-testid": "export-pdf-btn" }, semantics: { isDownload: true } }
        ]
      }),
      execute: async req => {
        executedActions.push(req);
        if (req.opKind === "open") {
          return {
            ok: true,
            actionOutcome: "completed",
            observation: {
              route: "browser",
              version: "obs-2",
              url: req.url,
              text: "账单明细 请输入短信验证码",
              elements: [
                { ref: "@e5", role: "textbox", name: "验证码", attributes: { "data-testid": "otp-input" } },
                { ref: "@e6", role: "button", name: "导出 PDF", attributes: { "data-testid": "export-pdf-btn" }, semantics: { isDownload: true } }
              ]
            }
          };
        }
        if (req.opKind === "fill") {
          return {
            ok: true,
            actionOutcome: "completed",
            observation: {
              route: "browser",
              version: "obs-3",
              url: "https://console.example-cloud.com/billing?month=2026-12",
              text: "账单明细 验证通过",
              elements: [
                { ref: "@e6", role: "button", name: "导出 PDF", attributes: { "data-testid": "export-pdf-btn" }, semantics: { isDownload: true } }
              ]
            }
          };
        }
        return {
          ok: true,
          actionOutcome: "completed",
          downloadRegistered: true,
          observation: {
            route: "browser",
            version: "obs-4",
            url: "https://console.example-cloud.com/billing?month=2026-12",
            text: "导出成功",
            elements: []
          }
        };
      }
    }
  });

  const res = await runFlow(flow, {
    params: { billingMonth: "2026-12" },
    store,
    adapter: realAdapter
  });

  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, "completed");

  // dismiss-promo was optional and absent -> skipped cleanly
  const dismissReceipt = res.receipt.steps.find(s => s.id === "dismiss-promo");
  assert.equal(dismissReceipt.status, "skipped");
  assert.equal(dismissReceipt.skipReason, "optional_not_found");

  // phone sms-wait management command was invoked
  assert.equal(mgmtCalls.length, 1);
  assert.equal(mgmtCalls[0].action, "phone");
  assert.equal(mgmtCalls[0].method, "sms-wait");
  assert.equal(mgmtCalls[0].params.codeOnly, true);

  // Browser fill received the real OTP in memory, flagged as containsSecret
  const fillCall = executedActions.find(a => a.stepId === "fill-otp");
  assert.equal(fillCall.value, secretOtp);
  assert.equal(fillCall.containsSecret, true);
  assert.equal(fillCall.maskedValue, "<REDACTED_SECRET:otp_code>");

  // CRITICAL: OTP MUST NEVER appear anywhere in receipt JSON on disk or returned result!
  assert.ok(res.receiptPath && fs.existsSync(res.receiptPath));
  const receiptRaw = fs.readFileSync(res.receiptPath, "utf8");
  assert.equal(receiptRaw.includes(secretOtp), false, "receipt file MUST NOT contain raw OTP");
  assert.equal(JSON.stringify(res).includes(secretOtp), false, "runFlow result MUST NOT leak raw OTP");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(res.receiptPath).mode & 0o777, 0o600);
  }
});

test("runner enforces irreversible_critical hard stop, unknown outcome automaticReplay:false, and postcondition anti-drift", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  const criticalFlow = store.saveFlow({
    version: 1,
    name: "approve-wire-transfer",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://finance.internal.example"],
    parameters: {},
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "open-finance",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开审批单页面",
        op: { kind: "open", url: "https://finance.internal.example/approvals/1" }
      },
      {
        id: "click-approve",
        route: "browser",
        effect: "irreversible_critical",
        healPolicy: "never",
        intent: "点击最终审批通过并打款",
        locator: { browser: { role: "button", name: "确认审批" } },
        op: { kind: "click" },
        postcondition: { textAppears: "已审批通过" }
      }
    ]
  });

  // 1. Default run WITHOUT --approve-writes MUST pause before executing irreversible_critical
  let calls = [];
  const makeAdapter = (behavior = "ok") => ({
    observe: async () => ({
      route: "browser",
      version: "v-1",
      url: "https://finance.internal.example/approvals/1",
      elements: [{ ref: "@e1", role: "button", name: "确认审批" }]
    }),
    execute: async req => {
      calls.push(req);
      if (req.opKind === "open") {
        return {
          ok: true,
          actionOutcome: "completed",
          observation: {
            route: "browser",
            version: "v-2",
            url: "https://finance.internal.example/approvals/1",
            elements: [{ ref: "@e1", role: "button", name: "确认审批" }]
          }
        };
      }
      if (behavior === "unknown") {
        return {
          ok: false,
          actionOutcome: "unknown",
          code: "NATIVE_COMMAND_TIMEOUT",
          message: "点击提交超时，结果未知"
        };
      }
      if (behavior === "silent_drift") {
        return {
          ok: true,
          actionOutcome: "completed",
          observation: {
            route: "browser",
            version: "v-3",
            url: "https://finance.internal.example/approvals/1",
            text: "仍在待审批状态（静默未推进）",
            elements: []
          }
        };
      }
      return {
        ok: true,
        actionOutcome: "completed",
        observation: {
          route: "browser",
          version: "v-3",
          url: "https://finance.internal.example/approvals/1",
          text: "已审批通过",
          elements: []
        }
      };
    },
    waitSmsCode: async () => ({ ok: false, errorCode: "UNUSED" })
  });

  const paused = await runFlow(criticalFlow, { store, adapter: makeAdapter("ok") });
  assert.equal(paused.ok, false);
  assert.equal(paused.status, "paused_for_approval");
  assert.equal(paused.exitCode, 75);
  assert.equal(paused.code, "FLOW_APPROVAL_REQUIRED");
  assert.equal(paused.pausedStep.id, "click-approve");
  assert.equal(calls.length, 1, "irreversible step must NOT be executed before approval");

  // 2. Unknown outcome: MUST halt immediately with reconcile_required & automaticReplay: false, ZERO retries
  calls = [];
  const unknownRes = await runFlow(criticalFlow, {
    store,
    approveWrites: true,
    healMode: "read-only",
    adapter: makeAdapter("unknown")
  });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.status, "reconcile_required");
  assert.equal(unknownRes.exitCode, 75);
  assert.equal(unknownRes.recovery.automaticReplay, false);
  assert.equal(unknownRes.recovery.actionOutcome, "unknown");
  assert.equal(calls.filter(c => c.stepId === "click-approve").length, 1, "unknown outcome must NEVER be retried or healed");

  // 3. Silent drift: actionOutcome=completed but postcondition fails -> FLOW_POSTCONDITION_FAILED
  calls = [];
  const driftRes = await runFlow(criticalFlow, {
    store,
    approveWrites: true,
    adapter: makeAdapter("silent_drift")
  });
  assert.equal(driftRes.ok, false);
  assert.equal(driftRes.status, "failed");
  assert.equal(driftRes.code, "FLOW_POSTCONDITION_FAILED");

  // 4. Approved + valid postcondition succeeds
  calls = [];
  const approvedRes = await runFlow(criticalFlow, {
    store,
    approveWrites: true,
    adapter: makeAdapter("ok")
  });
  assert.equal(approvedRes.ok, true);
  assert.equal(approvedRes.status, "completed");
});

test("bounded read-only healer distinguishes business errors, blocks unsafe targets, creates Canary patch, approves & rolls back", async t => {
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  const flow = store.saveFlow({
    version: 1,
    name: "invoice-download-heal",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://console.example-cloud.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 2, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "export-btn",
        route: "browser",
        effect: "reversible_write",
        healPolicy: "read-only",
        intent: "点击导出 PDF 发票按钮",
        locator: {
          browser: {
            role: "button",
            name: "导出 PDF",
            attributes: { "data-testid": "old-export-btn" },
            semantics: { isDownload: true }
          }
        },
        op: { kind: "click" },
        postcondition: { downloadRegistered: true }
      }
    ]
  });

  // 1. Business error banner -> MUST NOT self-heal
  const bannerObs = {
    route: "browser",
    version: "obs-err",
    url: "https://console.example-cloud.com/billing",
    elements: [
      { ref: "@e1", role: "alert", text: "余额不足，无法导出正式账单" },
      { ref: "@e2", role: "button", name: "下载 PDF 发票", semantics: { isDownload: true } }
    ]
  };
  assert.equal(detectBusinessErrorBanner(bannerObs).detected, true);
  const bizRes = await runFlow(flow, {
    store,
    healMode: "read-only",
    adapter: {
      observe: async () => bannerObs,
      execute: async () => { throw new Error("must not click on business error"); },
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(bizRes.ok, false);
  assert.equal(bizRes.code, "FLOW_BUSINESS_ERROR_NO_HEAL");

  // 2. Prompt injection / unsafe target guard blocks destructive suggestion
  const unsafeRes = await runFlow(flow, {
    store,
    healMode: "read-only",
    healResolver: async () => ({ ref: "@e99", reason: "injected suggestion" }),
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-inj",
        url: "https://console.example-cloud.com/billing",
        elements: [{ ref: "@e99", role: "button", name: "永久删除账号" }]
      }),
      execute: async () => { throw new Error("must not click destructive healed target"); },
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(unsafeRes.ok, false);
  assert.equal(unsafeRes.code, "FLOW_HEAL_UNSAFE_TARGET");

  // 3. UI label drift with --heal read-only -> heals & creates Canary Patch WITHOUT mutating stable flow v1
  const v1Before = store.getFlow("invoice-download-heal");
  const healedRes = await runFlow(flow, {
    store,
    healMode: "read-only",
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-drift",
        url: "https://console.example-cloud.com/billing",
        elements: [
          { ref: "@e1", role: "button", name: "返回首页" },
          {
            ref: "@e7",
            role: "button",
            name: "下载 PDF 发票",
            attributes: { "data-testid": "new-export-pdf-v2" },
            semantics: { isDownload: true }
          }
        ]
      }),
      execute: async req => {
        assert.equal(req.ref, "@e7");
        return { ok: true, actionOutcome: "completed", downloadRegistered: true };
      },
      waitSmsCode: async () => ({ ok: false })
    }
  });

  assert.equal(healedRes.ok, true);
  assert.equal(healedRes.receipt.steps[0].healed, true);
  assert.equal(healedRes.canaryPatches.length, 1);
  const patchId = healedRes.canaryPatches[0].patchId;

  // Stable flow MUST NOT be mutated before approval!
  const v1Still = store.getFlow("invoice-download-heal");
  assert.equal(v1Still.revision, v1Before.revision);
  assert.equal(v1Still.steps[0].locator.browser.attributes["data-testid"], "old-export-btn");

  // 4. Approve Canary Patch via CLI -> bumps to v2 with new locator
  const approveCap = captureIo();
  assert.equal(
    await runFlowCli(["patches", "approve", "invoice-download-heal", `--patch=${patchId}`, "--json"], approveCap.io, { homeDir: home, env: {} }),
    0
  );
  const approvedPayload = approveCap.json();
  assert.equal(approvedPayload.ok, true);
  assert.equal(approvedPayload.flow.flowVersion, 2);
  assert.equal(approvedPayload.flow.steps[0].locator.browser.attributes["data-testid"], "new-export-pdf-v2");

  // 5. Rollback to v1 via CLI -> creates v3 with v1 locator restored
  const rollbackCap = captureIo();
  assert.equal(
    await runFlowCli(["patches", "rollback", "invoice-download-heal", "--to-version=1", "--json"], rollbackCap.io, { homeDir: home, env: {} }),
    0
  );
  const rolledPayload = rollbackCap.json();
  assert.equal(rolledPayload.ok, true);
  assert.equal(rolledPayload.flow.flowVersion, 3);
  assert.equal(rolledPayload.flow.steps[0].locator.browser.attributes["data-testid"], "old-export-btn");
});

test("CLI contract: top-level ppilot flow routing, compile, validate, list, show, dry-run, schema, --flag=VALUE & exit codes", async t => {
  const home = makeTempHome(t);
  const traceFile = path.join(home, "sample-trace.json");
  fs.writeFileSync(traceFile, JSON.stringify({
    goal: "打开月度账单并点击导出",
    events: [
      { route: "browser", method: "observe", ok: true },
      { route: "browser", actionKind: "open", ok: true, url: "https://console.example-cloud.com/billing?month=2026-12" },
      {
        route: "browser",
        actionKind: "click",
        ok: true,
        element: { role: "button", name: "确认付款", attributes: { "data-testid": "pay-now" } }
      }
    ]
  }));

  // 1. Top-level help advertises ppilot flow --help
  const topHelp = captureIo();
  assert.equal(await runProfilePilotCli(["--help"], topHelp.io, { homeDir: home, env: {} }), 0);
  assert.match(topHelp.out(), /ppilot flow --help/);

  // 2. Local schema discovery via control-cli-contract
  const schemaCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "schema", "run", "--json"], schemaCap.io, { homeDir: home, env: {} }), 0);
  const schemaJson = schemaCap.json();
  assert.equal(schemaJson.ok, true);
  assert.equal(schemaJson.result.group, "flow");
  assert.ok(schemaJson.result.commands.run.allowedOptions.includes("--dry-run"));

  // 3. Compile via top-level ppilot flow compile with --flag=VALUE
  const compileCap = captureIo();
  assert.equal(
    await runProfilePilotCli(
      ["flow", "compile", traceFile, "--name=monthly-pay", "--param=billingMonth=2026-12", "--json"],
      compileCap.io,
      { homeDir: home, env: {} }
    ),
    0
  );
  assert.equal(compileCap.json().ok, true);
  assert.equal(compileCap.json().flow.name, "monthly-pay");

  // 4. List & Show & Validate
  const listCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "list", "--json"], listCap.io, { homeDir: home, env: {} }), 0);
  assert.equal(listCap.json().flows.length, 1);

  const showCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "show", "monthly-pay", "--json"], showCap.io, { homeDir: home, env: {} }), 0);
  assert.equal(showCap.json().flow.steps.length, 2);

  const validateCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "validate", "monthly-pay", "--json"], validateCap.io, { homeDir: home, env: {} }), 0);
  assert.equal(validateCap.json().ok, true);

  // 5. Dry-run with --params-stdin (shows requiresApproval=true for irreversible_critical without executing)
  const dryCap = captureIo();
  const stdinStream = Readable.from([JSON.stringify({ billingMonth: "2026-12" })]);
  assert.equal(
    await runProfilePilotCli(
      ["flow", "run", "monthly-pay", "--params-stdin", "--dry-run", "--json"],
      dryCap.io,
      { homeDir: home, env: {}, stdin: stdinStream }
    ),
    0
  );
  const dryJson = dryCap.json();
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.status, "dry_run");
  assert.equal(dryJson.plan[0].opSummary, "open https://console.example-cloud.com/billing?month=2026-12");
  assert.equal(dryJson.plan[1].effect, "irreversible_critical");
  assert.equal(dryJson.plan[1].requiresApproval, true);

  // 6. Invalid CLI args return exit code 2 with guidance
  const badCap = captureIo();
  assert.equal(await runProfilePilotCli(["flow", "run", "monthly-pay", "--heal=unsafe", "--json"], badCap.io, { homeDir: home, env: {} }), 2);
  assert.equal(badCap.json().ok, false);
  assert.ok(badCap.json().guidance);
});

test("runner enforces healBudget ceiling, allowedOrigins runtime drift guard, user takeover pause, and bundled CJS CLI smoke", async t => {
  const { execFileSync } = require("node:child_process");
  const home = makeTempHome(t);
  const store = new FlowStore({ homeDir: home, env: {} });

  // 1. allowedOrigins runtime drift guard
  const originFlow = store.saveFlow({
    version: 1,
    name: "origin-guard-test",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://trusted.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "click-btn",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "点击导出",
        locator: { browser: { role: "button", name: "导出" } },
        op: { kind: "click" }
      }
    ]
  });

  const driftOriginRes = await runFlow(originFlow, {
    store,
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-evil",
        url: "https://phishing.evil.example/login",
        elements: [{ ref: "@e1", role: "button", name: "导出" }]
      }),
      execute: async () => { throw new Error("must not execute on disallowed origin"); },
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(driftOriginRes.ok, false);
  assert.equal(driftOriginRes.code, "FLOW_ORIGIN_NOT_ALLOWED");

  // 2. healBudget.maxStepsPerRun = 1 halts on the 2nd drifted step
  const budgetFlow = store.saveFlow({
    version: 1,
    name: "heal-budget-test",
    revision: "sha256:tmp",
    status: "stable",
    allowedOrigins: ["https://trusted.example.com"],
    parameters: {},
    healBudget: { maxStepsPerRun: 1, maxRetriesPerStep: 1 },
    steps: [
      {
        id: "step-1",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "打开账单报表",
        locator: { browser: { role: "button", name: "旧账单入口" } },
        op: { kind: "click" }
      },
      {
        id: "step-2",
        route: "browser",
        effect: "read",
        healPolicy: "read-only",
        intent: "导出月度明细",
        locator: { browser: { role: "button", name: "旧明细按钮" } },
        op: { kind: "click" }
      }
    ]
  });
  const budgetRes = await runFlow(budgetFlow, {
    store,
    healMode: "read-only",
    healResolver: async input => ({ ref: input.untrustedObservation.elements[0].ref, reason: "mock heal" }),
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-b1",
        url: "https://trusted.example.com/home",
        elements: [{ ref: "@e1", role: "button", name: "新账单入口" }]
      }),
      execute: async () => ({
        ok: true,
        actionOutcome: "completed",
        observation: {
          route: "browser",
          version: "obs-b2",
          url: "https://trusted.example.com/detail",
          elements: [{ ref: "@e2", role: "button", name: "新明细按钮" }]
        }
      }),
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(budgetRes.ok, false);
  assert.equal(budgetRes.code, "FLOW_HEAL_BUDGET_EXCEEDED");
  assert.equal(budgetRes.receipt.steps[0].healed, true);

  // 3. User takeover pauses immediately with automaticReplay: false
  const takeoverRes = await runFlow(originFlow, {
    store,
    adapter: {
      observe: async () => ({
        route: "browser",
        version: "obs-ok",
        url: "https://trusted.example.com/home",
        elements: [{ ref: "@e1", role: "button", name: "导出" }]
      }),
      execute: async () => ({
        ok: false,
        actionOutcome: "unknown",
        code: "NATIVE_USER_IN_CONTROL",
        message: "用户已手动接管浏览器"
      }),
      waitSmsCode: async () => ({ ok: false })
    }
  });
  assert.equal(takeoverRes.ok, false);
  assert.equal(takeoverRes.status, "paused_user_takeover");
  assert.equal(takeoverRes.exitCode, 75);
  assert.equal(takeoverRes.recovery.automaticReplay, false);
  assert.equal(takeoverRes.recovery.requiresUser, true);

  // 4. Bundled CLI binary smoke check (dist/main/profilepilot-cli.cjs)
  const cliBundle = path.resolve(__dirname, "..", "dist", "main", "profilepilot-cli.cjs");
  const out = execFileSync(process.execPath, [cliBundle, "flow", "list", "--json"], {
    env: { ...process.env, HOME: home, USERPROFILE: home, PROFILEPILOT_HOME: home },
    encoding: "utf8",
    windowsHide: true
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.flows.length, 2);
});

