const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID } = require("node:crypto");

const build = process.env.PP_CONTROL_BUILD || path.resolve("dist");
const {
  buildSettleTrackerInstallScript,
  buildSettledWaitScript,
  buildSelectorWaitStateScript,
  normalizeSettledWaitOptions,
  DEFAULT_SETTLED_QUIET_MS,
  DEFAULT_SETTLED_MAX_MS
} = require(path.join(build, "shared/browser-settled-wait"));
const {
  buildInlineActionErrors,
  buildInlineErrorDrainScript,
  sanitizeInlineMessage,
  sanitizeInlineUrl
} = require(path.join(build, "shared/browser-inline-errors"));
const {
  checkClickHitTestInPage,
  validateFormElementInPage,
  formValidationErrorCode
} = require(path.join(build, "shared/browser-action-guards"));
const { BrowserEngine } = require(path.join(build, "main/browser-engine/engine"));
const { NativeControlService } = require(path.join(build, "main/native-control/service"));
const { NATIVE_REQUIRED_CAPABILITIES } = require(path.join(build, "main/tasks/native-compatibility"));
const { controlRecovery } = require(path.join(build, "shared/control-recovery"));
const { DesktopService } = require(path.join(build, "main/desktop/service"));
const { runDesktopCli } = require(path.join(build, "main/desktop/cli"));
const { desktopActionSchema } = require(path.join(build, "main/desktop/schema"));
const {
  verifyDesktopWindowIdentity,
  evaluateDesktopEchoReadback,
  isSensitiveDesktopElement,
  splitEchoPacedChunks
} = require(path.join(build, "main/desktop/input-verification"));
const { runBrowserCli } = require(path.join(build, "main/browser-cli"));

/**
 * Lightweight browser-window sandbox for testing in-page settle, visibility,
 * occlusion, and form validation scripts deterministically without launching Chrome.
 */
function createDomSandbox({ fetchImpl, readyState = "complete" } = {}) {
  const listeners = new Map();
  const observers = [];
  const docListeners = new Map();
  let scrollX = 0;
  let scrollY = 0;

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
      observers.push(this);
    }
    observe() { this.connected = true; }
    disconnect() { this.connected = false; }
    trigger(records) { if (this.connected) this.cb(records); }
  }

  class FakeXMLHttpRequest {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.responseURL = "";
      this._headers = {};
      this._listeners = new Map();
    }
    open(method, url) { this._method = method; this._url = url; this.responseURL = url; }
    setRequestHeader(k, v) { this._headers[k.toLowerCase()] = v; }
    getResponseHeader(k) { return this._respHeaders?.[k.toLowerCase()] ?? null; }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this._listeners.get(type) || [];
      this._listeners.set(type, list.filter((f) => f !== fn));
    }
    _emit(type) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn.call(this);
    }
    send() {
      if (this._onSend) this._onSend(this);
    }
  }

  const sandbox = {
    console: { error: () => {} },
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Promise,
    Error,
    RegExp,
    JSON,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MutationObserver: FakeMutationObserver,
    XMLHttpRequest: FakeXMLHttpRequest,
    fetch: fetchImpl || (async () => ({ status: 200, statusText: "OK", url: "https://app.test/api" })),
    get scrollX() { return scrollX; },
    get scrollY() { return scrollY; },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter((f) => f !== fn));
    },
    document: {
      readyState,
      documentElement: { nodeType: 1 },
      addEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        list.push(fn);
        docListeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = docListeners.get(type) || [];
        docListeners.set(type, list.filter((f) => f !== fn));
      }
    }
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  return {
    sandbox,
    context,
    evalScript: (code) => vm.runInContext(code, context),
    emitMutation: (target = { nodeType: 1 }) => {
      for (const obs of observers) obs.trigger([{ target, addedNodes: [], removedNodes: [] }]);
    },
    setScroll: (x, y) => {
      scrollX = x;
      scrollY = y;
      for (const fn of [...(listeners.get("scroll") || [])]) fn();
    },
    emitWindowEvent: (type, ev) => {
      for (const fn of [...(listeners.get(type) || [])]) fn(ev);
    }
  };
}

// ============================================================================
// 1. Event-Driven Bounded `settled` Wait Heuristic + Extension `visible: true`
// ============================================================================

test("settled wait settles quickly on quiet page and waits for DOM mutations, scroll, and action-triggered fetch while ignoring SSE/setInterval/pre-existing requests", async () => {
  assert.equal(DEFAULT_SETTLED_QUIET_MS, 120);
  assert.equal(DEFAULT_SETTLED_MAX_MS, 2000);

  // 1a. Quiet page settles around quietMs (far below old fixed 500ms sleep)
  {
    const dom = createDomSandbox();
    const res = await dom.evalScript(buildSettledWaitScript(normalizeSettledWaitOptions({ quietMs: 60, maxWaitMs: 1000 })));
    assert.equal(res.settled, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.reason, "quiet");
    assert.ok(res.elapsedMs >= 50 && res.elapsedMs < 350, `expected fast settle (~60ms), got ${res.elapsedMs}ms`);
  }

  // 1b. DOM mutations + scroll settle extend quiet window until activity stops
  {
    const dom = createDomSandbox();
    const waitPromise = dom.evalScript(buildSettledWaitScript(normalizeSettledWaitOptions({ quietMs: 80, maxWaitMs: 1500 })));
    setTimeout(() => dom.emitMutation(), 30);
    setTimeout(() => dom.setScroll(0, 240), 70);
    const res = await waitPromise;
    assert.equal(res.settled, true);
    assert.ok(res.mutationCount >= 1);
    assert.ok(res.scrollEvents >= 1);
    assert.ok(res.elapsedMs >= 130, `expected settle after scroll+quiet, got ${res.elapsedMs}ms`);
  }

  // 1c. Action-triggered fetch delays settle until completion, while SSE fetch + setInterval heartbeat + pre-existing long poll do NOT hang
  {
    let resolvePreExisting;
    let resolveActionFetch;
    let resolveSse;
    const dom = createDomSandbox({
      fetchImpl: (url) => {
        if (String(url).includes("/long-poll")) return new Promise((r) => { resolvePreExisting = r; });
        if (String(url).includes("/sse")) return new Promise((r) => { resolveSse = r; });
        return new Promise((r) => { resolveActionFetch = r; });
      }
    });
    // Install tracker
    dom.evalScript(buildSettleTrackerInstallScript());
    // Start a pre-existing long-polling request BEFORE the action window
    const preExistingPromise = dom.sandbox.fetch("https://app.test/long-poll");
    await new Promise((r) => setTimeout(r, 40));

    // Mark action window
    const mark = dom.evalScript(buildSettleTrackerInstallScript());

    // Start a periodic heartbeat timer (setInterval) and an SSE fetch (Accept: text/event-stream)
    const heartbeat = setInterval(() => {}, 25);
    const ssePromise = dom.sandbox.fetch("https://app.test/sse", { headers: { Accept: "text/event-stream" } });
    // Start an action-triggered API fetch
    const apiPromise = dom.sandbox.fetch("https://app.test/api/save", { method: "POST" });

    try {
      const waitPromise = dom.evalScript(
        buildSettledWaitScript(normalizeSettledWaitOptions({ quietMs: 60, maxWaitMs: 1500, actionStartedAt: mark.actionStartedAt }))
      );
      // Resolve action fetch after 90ms; pre-existing long-poll & SSE stay open!
      setTimeout(() => resolveActionFetch({ status: 200, statusText: "OK", url: "https://app.test/api/save" }), 90);
      const res = await waitPromise;
      assert.equal(res.settled, true, "SSE, setInterval, and pre-existing long-poll must not block settle");
      assert.equal(res.timedOut, false);
      assert.equal(res.completedRequests, 1);
      assert.equal(res.pendingRequests, 0);
      assert.ok(res.elapsedMs >= 130 && res.elapsedMs < 900, `elapsed=${res.elapsedMs}ms`);
    } finally {
      clearInterval(heartbeat);
      resolvePreExisting?.({ status: 200 });
      resolveSse?.({ status: 200 });
      await Promise.allSettled([preExistingPromise, ssePromise, apiPromise]);
    }
  }

  // 1d. Continuous mutations hit maxWaitMs strictly without hanging
  {
    const dom = createDomSandbox();
    const storm = setInterval(() => dom.emitMutation(), 15);
    try {
      const res = await dom.evalScript(buildSettledWaitScript(normalizeSettledWaitOptions({ quietMs: 80, maxWaitMs: 160 })));
      assert.equal(res.settled, false);
      assert.equal(res.timedOut, true);
      assert.equal(res.reason, "max-wait-reached");
      assert.ok(res.elapsedMs >= 140 && res.elapsedMs < 600);
    } finally {
      clearInterval(storm);
    }
  }
});

test("Gateway and Extension wait --settled and Extension batch wait.selector visible:true work end-to-end", async (t) => {
  // Gateway wait --settled
  {
    const engine = new BrowserEngine();
    const dom = createDomSandbox();
    const frame = {
      isDetached: () => false,
      url: () => "https://example.test/page",
      evaluate: async (expr) => dom.evalScript(expr)
    };
    const page = { isClosed: () => false, mainFrame: () => frame, title: async () => "Test" };
    engine.connectionStage = "connected";
    engine.browser = { isConnected: () => true };
    engine.context = { setDefaultTimeout() {} };
    engine.transport = { isOpen: () => true, request: async () => ({}) };
    engine.page = page;
    engine.frame = frame;

    const res = await engine.execute({
      session: "gw-settle",
      json: true,
      timeout: 5000,
      args: ["wait", "--settled", "--quiet-ms", "50", "--max-ms", "800"]
    });
    assert.equal(res.waited, true);
    assert.equal(res.settled, true);
    assert.equal(res.quietMs, 50);
    assert.equal(res.maxWaitMs, 800);
  }

  // Gateway CLI trailing --json hoisting with wait --settled
  {
    const calls = [];
    const io = { stdout: { write() {} }, stderr: { write() {} } };
    const code = await runBrowserCli(
      ["--session", "s1", "--cdp", "9223", "wait", "--settled", "--quiet-ms", "80", "--max-ms", "1500", "--json"],
      io,
      {},
      {
        executable: () => "/tmp/fake",
        gateway: async (args) => { calls.push(args); return 0; }
      }
    );
    assert.equal(code, 0);
    assert.deepEqual(calls[0], ["--session", "s1", "--cdp", "9223", "--json", "wait", "--settled", "--quiet-ms", "80", "--max-ms", "1500"]);
  }

  // Extension standalone wait --settled + batch wait.selector visible:true
  {
    const dom = createDomSandbox();
    let visibleCalls = 0;
    const state = {
      profileId: "native:Default",
      connected: true,
      ownership: "agent",
      ownerSessionId: "s-ext-wait",
      tabId: 11,
      taskTabs: true,
      extensionVersion: "0.2.15",
      capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession"],
      controlGeneration: "gen-1",
      sessions: [{ sessionId: "s-ext-wait", ownership: "agent", pausedByBrowser: false, tabId: 11, tabs: [11], controlGeneration: "gen-1" }]
    };
    const bridge = {
      states: () => [state],
      onEvent: () => () => {},
      request: async (_profile, method, params) => {
        if (method === "claim") return { ok: true, tabId: 11 };
        if (method === "cdp" && params.method === "Runtime.evaluate") {
          const expr = params.params.expression;
          if (expr.includes("querySelectorAll")) {
            visibleCalls++;
            // Simulate hidden on first poll, visible on second poll
            const isHidden = visibleCalls === 1;
            const fakeDoc = {
              querySelectorAll: () => [
                {
                  isConnected: true,
                  closest: () => null,
                  getBoundingClientRect: () => (isHidden ? { width: 0, height: 0 } : { width: 120, height: 40 })
                }
              ]
            };
            const val = vm.runInNewContext(expr, {
              document: fakeDoc,
              getComputedStyle: () => (isHidden ? { display: "none", visibility: "visible", opacity: "1" } : { display: "block", visibility: "visible", opacity: "1" }),
              Number,
              Array,
              String
            });
            return { result: { value: val } };
          }
          const val = await dom.evalScript(expr);
          return { result: { value: val } };
        }
        return {};
      }
    };
    const service = new NativeControlService(bridge, os.tmpdir());
    t.after(() => service.close());

    await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s-ext-wait", params: { tabId: 11 } });

    // Standalone Extension wait --settled
    const waitRes = await service.request({
      requestId: randomUUID(),
      method: "wait",
      profileId: "native:Default",
      sessionId: "s-ext-wait",
      params: { settled: true, quietMs: 50, maxWaitMs: 800 }
    });
    assert.equal(waitRes.waited, true);
    assert.equal(waitRes.settled, true);
    assert.equal(waitRes.reason, "quiet");

    // Batch wait.selector with visible: true ignores hidden element on poll #1 and succeeds when visible on poll #2
    const batchRes = await service.request({
      requestId: randomUUID(),
      method: "batch",
      profileId: "native:Default",
      sessionId: "s-ext-wait",
      params: {
        bail: true,
        steps: [
          { op: "wait", selector: ".modal-ready", visible: true, timeoutMs: 2000 },
          { op: "wait", settled: true, quietMs: 40, maxWaitMs: 500 }
        ]
      }
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.failed, 0);
    assert.equal(visibleCalls, 2);
    assert.equal(batchRes.steps[0].result.visible, true);
    assert.equal(batchRes.steps[0].result.state, "visible");
    assert.equal(batchRes.steps[1].result.settled, true);
  }

  // Selector wait script handles detached & hidden states accurately
  {
    const hiddenEl = { isConnected: true, closest: () => null, getBoundingClientRect: () => ({ width: 100, height: 20 }) };
    const hiddenCheck = vm.runInNewContext(buildSelectorWaitStateScript(".spinner", "hidden"), {
      document: { querySelectorAll: () => [hiddenEl] },
      getComputedStyle: () => ({ display: "none", visibility: "visible", opacity: "1" }),
      Number, Array, String
    });
    assert.equal(hiddenCheck.matched, true);
  }
});

// ============================================================================
// 2. Inline Post-Action Errors (`inlineErrors`) & Secret Redaction
// ============================================================================

test("inlineErrors sanitizes URLs and messages with zero raw auth tokens and caps entries", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const cleanUrl = sanitizeInlineUrl(`https://alice:superpass@api.example.com/v1/orders?page=2&access_token=tok_secret_99&api_key=k123#id_token=abc`);
  assert.doesNotMatch(cleanUrl, /superpass|tok_secret_99|k123|abc/);
  assert.match(cleanUrl, /api\.example\.com\/v1\/orders/);
  assert.match(cleanUrl, /page=2/);

  const cleanMsg = sanitizeInlineMessage(
    `Auth failed: Bearer secret_bearer_xyz Authorization: Basic dXNlcjpwYXNz jwt=${jwt} sk-1234567890abcdef123456 ghp_abcdef1234567890abcdef token=my_tok_77`
  );
  for (const leaked of ["secret_bearer_xyz", "dXNlcjpwYXNz", jwt, "sk-1234567890abcdef123456", "ghp_abcdef1234567890abcdef", "my_tok_77"]) {
    assert.equal(cleanMsg.includes(leaked), false, `secret leaked in sanitized message: ${leaked}`);
  }

  // Empty input returns undefined
  assert.equal(buildInlineActionErrors({ pageErrors: [], httpErrors: [] }), undefined);

  // Bounded top-N summary
  const summary = buildInlineActionErrors({
    maxEntries: 2,
    pageErrors: [
      { kind: "pageerror", message: "TypeError: cannot read x with Bearer tok_12345", url: "https://app.test/a.js?token=zzz", line: 42 },
      { kind: "console", message: "Console err 2" },
      { kind: "console", message: "Console err 3" }
    ],
    httpErrors: [
      { status: 500, method: "POST", url: "https://api.test/submit?api_key=secret1", message: "Internal Server Error" },
      { status: 403, method: "GET", url: "https://api.test/me", message: "Forbidden" },
      { status: 404, method: "GET", url: "https://api.test/missing", message: "Not Found" }
    ]
  });
  assert.equal(summary.pageErrorCount, 3);
  assert.equal(summary.httpErrorCount, 3);
  assert.equal(summary.pageErrors.length, 2);
  assert.equal(summary.httpErrors.length, 2);
  assert.equal(summary.truncated, true);
  const serialized = JSON.stringify(summary);
  assert.doesNotMatch(serialized, /tok_12345|zzz|secret1/);
});

test("Gateway and Extension act/action attach compact inlineErrors when errors fire during action window", async (t) => {
  // Gateway: Playwright page emits pageerror, console error, and HTTP 500 during act
  {
    const engine = new BrowserEngine();
    const pageListeners = new Map();
    const frame = {
      isDetached: () => false,
      url: () => "https://app.test/checkout",
      evaluate: async () => undefined
    };
    const page = {
      isClosed: () => false,
      mainFrame: () => frame,
      url: () => "https://app.test/checkout",
      title: async () => "Checkout",
      ariaSnapshot: async () => '- button "Pay" [ref=s1]',
      on: (ev, fn) => {
        const list = pageListeners.get(ev) || [];
        list.push(fn);
        pageListeners.set(ev, list);
      },
      off: (ev, fn) => {
        const list = pageListeners.get(ev) || [];
        pageListeners.set(ev, list.filter((f) => f !== fn));
      },
      getByRef: () => ({
        isVisible: async () => true,
        boundingBox: async () => ({ x: 10, y: 10, width: 80, height: 30 }),
        click: async () => {
          for (const fn of pageListeners.get("pageerror") || []) {
            fn(new Error("Uncaught crash Bearer top_secret_999"));
          }
          for (const fn of pageListeners.get("console") || []) {
            fn({ type: () => "error", text: () => "React boundary failed", location: () => ({ url: "https://app.test/app.js", lineNumber: 12 }) });
          }
          for (const fn of pageListeners.get("response") || []) {
            fn({
              status: () => 500,
              statusText: () => "Internal Server Error",
              url: () => "https://api.test/pay?access_token=leak_me_not",
              request: () => ({ method: () => "POST" })
            });
          }
        }
      })
    };
    engine.connectionStage = "connected";
    engine.browser = { isConnected: () => true };
    engine.context = { setDefaultTimeout() {} };
    engine.transport = { isOpen: () => true, request: async () => ({}) };
    engine.page = page;
    engine.frame = frame;

    const obs = await engine.execute({ session: "gw-err", json: true, timeout: 5000, args: ["observe"] });
    const acted = await engine.execute({
      session: "gw-err",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: ["act", "--params", JSON.stringify({ kind: "click", observationVersion: obs.version, ref: obs.fast.candidates[0].ref })]
    });
    assert.equal(acted.actionOutcome, "completed");
    assert.ok(acted.inlineErrors, "expected inlineErrors on act response");
    assert.equal(acted.inlineErrors.pageErrorCount, 2);
    assert.equal(acted.inlineErrors.httpErrorCount, 1);
    assert.equal(acted.inlineErrors.httpErrors[0].status, 500);
    assert.doesNotMatch(JSON.stringify(acted.inlineErrors), /top_secret_999|leak_me_not/);
  }

  // Extension: in-page tracker captures console.error + HTTP 502 during action window
  {
    const dom = createDomSandbox({
      fetchImpl: async (url) => ({ status: 502, statusText: "Bad Gateway", url })
    });
    const state = {
      profileId: "native:Default",
      connected: true,
      ownership: "agent",
      ownerSessionId: "s-ext-err",
      tabId: 12,
      taskTabs: true,
      extensionVersion: "0.2.15",
      capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession"],
      controlGeneration: "gen-1",
      sessions: [{ sessionId: "s-ext-err", ownership: "agent", pausedByBrowser: false, tabId: 12, tabs: [12], controlGeneration: "gen-1" }]
    };
    const bridge = {
      states: () => [state],
      onEvent: () => () => {},
      request: async (_profile, method, params) => {
        if (method === "claim") return { ok: true, tabId: 12 };
        if (method === "cdp" && params.method === "Runtime.evaluate") {
          return { result: { value: await dom.evalScript(params.params.expression) } };
        }
        return {};
      }
    };
    const service = new NativeControlService(bridge, os.tmpdir());
    t.after(() => service.close());
    let obsSeq = 0;
    service.browser.observe = async () => ({
      version: `obs-${++obsSeq}`,
      at: new Date().toISOString(),
      url: "https://app.test/form",
      title: "Form",
      fingerprint: "fp",
      snapshot: "- button \"Submit\" [ref=e1]",
      account: "unknown",
      fast: { document: "doc1", guard: "g1", candidates: [{ ref: "e1", role: "button", label: "Submit", kind: "click" }] }
    });
    service.browser.checkRefVisibility = async () => ({ connected: true, visible: true });
    service.browser.execute = async () => {
      dom.sandbox.console.error("Failed with Bearer ext_secret_token_42");
      await dom.sandbox.fetch("https://api.test/submit?token=raw_ext_tok", { method: "POST" });
      return "操作已执行";
    };

    await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s-ext-err", params: { tabId: 12 } });
    const obs = await service.request({ requestId: randomUUID(), method: "observe", profileId: "native:Default", sessionId: "s-ext-err", params: {} });
    const acted = await service.request({
      requestId: randomUUID(),
      method: "act",
      profileId: "native:Default",
      sessionId: "s-ext-err",
      params: { kind: "click", observationVersion: obs.version, ref: "e1" }
    });
    assert.equal(acted.actionOutcome, "completed");
    assert.ok(acted.inlineErrors, "expected inlineErrors on Extension act response");
    assert.equal(acted.inlineErrors.pageErrorCount, 1);
    assert.equal(acted.inlineErrors.httpErrorCount, 1);
    assert.equal(acted.inlineErrors.httpErrors[0].status, 502);
    assert.doesNotMatch(JSON.stringify(acted.inlineErrors), /ext_secret_token_42|raw_ext_tok/);
    // Also verify buildInlineErrorDrainScript drains clean after seq
    const drainedAfter = dom.evalScript(buildInlineErrorDrainScript(9999));
    assert.equal(drainedAfter.pageErrors.length, 0);
    assert.equal(drainedAfter.httpErrors.length, 0);
  }
});

// ============================================================================
// 3. Click Occlusion Attribution & Stable Form Pre-Action Error Codes
// ============================================================================

test("click occlusion scrolls to center and re-checks, and returns structured interceptingElement on persistent occlusion", async () => {
  // 3a. Scroll-to-center clears sticky header occlusion
  {
    let scrolled = false;
    const stickyHeader = {
      tagName: "HEADER",
      id: "sticky-nav",
      getAttribute: (k) => (k === "class" ? "nav-fixed" : k === "role" ? "banner" : null),
      innerText: "Top Navigation",
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 1280, height: 64 })
    };
    const button = {
      tagName: "BUTTON",
      contains: () => false,
      offsetHeight: 36,
      scrollIntoView: () => { scrolled = true; },
      getBoundingClientRect: () => (scrolled ? { x: 100, y: 360, width: 120, height: 36 } : { x: 100, y: 10, width: 120, height: 36 })
    };
    const result = vm.runInNewContext(`(${checkClickHitTestInPage.toString()})(btn)`, {
      btn: button,
      window: { innerWidth: 1280, innerHeight: 720 },
      document: {
        elementFromPoint: (_x, y) => (y < 64 ? stickyHeader : button)
      },
      Math, Number, String, Boolean
    });
    assert.equal(result.occluded, false);
    assert.equal(result.scrolledToCenter, true);
  }

  // 3b. Persistent modal overlay returns structured interceptingElement and BROWSER_CLICK_INTERCEPTED in Gateway
  {
    const overlay = {
      tagName: "DIV",
      id: "cookie-modal",
      getAttribute: (k) => (k === "class" ? "modal-backdrop fixed" : k === "role" ? "dialog" : k === "aria-label" ? "Cookie Notice" : null),
      innerText: "Accept cookies to continue",
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 1280, height: 720 })
    };
    const button = {
      tagName: "BUTTON",
      contains: () => false,
      offsetHeight: 36,
      scrollIntoView: () => {},
      getBoundingClientRect: () => ({ x: 200, y: 300, width: 100, height: 40 })
    };

    const engine = new BrowserEngine();
    let clicked = false;
    const frame = {
      isDetached: () => false,
      url: () => "https://app.test",
      locator: () => ({
        count: async () => 1,
        evaluate: async (fn, arg) => {
          if (fn === validateFormElementInPage) return { ok: true };
          if (fn === checkClickHitTestInPage) {
            return vm.runInNewContext(`(${checkClickHitTestInPage.toString()})(btn)`, {
              btn: button,
              window: { innerWidth: 1280, innerHeight: 720 },
              document: { elementFromPoint: () => overlay },
              Math, Number, String, Boolean
            });
          }
          return fn(button, arg);
        },
        click: async () => { clicked = true; }
      })
    };
    const page = { isClosed: () => false, mainFrame: () => frame, title: async () => "Test", evaluate: async () => "visible" };
    engine.connectionStage = "connected";
    engine.browser = { isConnected: () => true };
    engine.context = { setDefaultTimeout() {} };
    engine.transport = { isOpen: () => true, request: async () => ({}) };
    engine.page = page;
    engine.frame = frame;

    await assert.rejects(
      engine.execute({ session: "occ", json: true, timeout: 5000, observeAfterAction: false, args: ["click", "#submit"] }),
      (err) => {
        assert.equal(err.code, "BROWSER_CLICK_INTERCEPTED");
        assert.equal(err.details?.scrolledToCenter, true);
        assert.equal(err.details?.interceptingElement?.tag, "div");
        assert.equal(err.details?.interceptingElement?.id, "cookie-modal");
        assert.equal(err.details?.interceptingElement?.role, "dialog");
        assert.match(err.details?.interceptingElement?.text, /Accept cookies/);
        assert.deepEqual({ ...err.details?.interceptingElement?.box }, { x: 0, y: 0, width: 1280, height: 720 });
        return true;
      }
    );
    assert.equal(clicked, false, "occluded click must not dispatch blind pointer click");
    assert.equal(controlRecovery("BROWSER_CLICK_INTERCEPTED").actionOutcome, "not-executed");
  }
});

test("deterministic pre-action form validation fails closed with stable codes (not_editable, read_only, disabled, option_not_found, ambiguous)", async () => {
  // Unit-level page validator checks
  const makeEl = (props) => ({
    tagName: "INPUT",
    disabled: false,
    readOnly: false,
    isContentEditable: false,
    type: "text",
    matches: () => false,
    getAttribute: (name) => props.attrs?.[name] ?? null,
    ...props
  });

  // 1. not_editable
  {
    const res = validateFormElementInPage(makeEl({ tagName: "DIV" }), { verb: "fill" });
    assert.equal(res.ok, false);
    assert.equal(res.validationCode, "not_editable");
  }
  // 2. read_only
  {
    const res = validateFormElementInPage(makeEl({ tagName: "INPUT", readOnly: true }), { verb: "fill" });
    assert.equal(res.ok, false);
    assert.equal(res.validationCode, "read_only");
  }
  // 3. disabled
  {
    const res = validateFormElementInPage(makeEl({ tagName: "BUTTON", disabled: true }), { verb: "click" });
    assert.equal(res.ok, false);
    assert.equal(res.validationCode, "disabled");
  }
  // 4. option_not_found
  {
    const selectEl = makeEl({
      tagName: "SELECT",
      options: [
        { value: "us", label: "United States", disabled: false, matches: () => false },
        { value: "cn", label: "China", disabled: true, matches: () => true }
      ]
    });
    const res = validateFormElementInPage(selectEl, { verb: "select", values: ["cn"] });
    assert.equal(res.ok, false);
    assert.equal(res.validationCode, "option_not_found");
    assert.deepEqual(res.availableOptions, [{ value: "us", label: "United States" }]);
  }
  // 5. ambiguous option label
  {
    const selectEl = makeEl({
      tagName: "SELECT",
      options: [
        { value: "a1", label: "Standard", disabled: false, matches: () => false },
        { value: "a2", label: "Standard", disabled: false, matches: () => false }
      ]
    });
    const res = validateFormElementInPage(selectEl, { verb: "select", values: ["Standard"] });
    assert.equal(res.ok, false);
    assert.equal(res.validationCode, "ambiguous");
    assert.equal(res.matchCount, 2);
  }

  // Gateway engine integration: ambiguous multi-element selector + read_only fail BEFORE calling locator.fill
  {
    const engine = new BrowserEngine();
    let fillCalls = 0;
    const frame = {
      isDetached: () => false,
      url: () => "https://app.test/form",
      locator: (sel) => ({
        count: async () => (sel === ".dup-input" ? 3 : 1),
        evaluate: async (fn, arg) => {
          if (sel === "#ro") return fn(makeEl({ tagName: "INPUT", readOnly: true }), arg);
          return fn(makeEl({ tagName: "INPUT" }), arg);
        },
        fill: async () => { fillCalls++; }
      })
    };
    const page = { isClosed: () => false, mainFrame: () => frame, title: async () => "Form" };
    engine.connectionStage = "connected";
    engine.browser = { isConnected: () => true };
    engine.context = { setDefaultTimeout() {} };
    engine.transport = { isOpen: () => true, request: async () => ({}) };
    engine.page = page;
    engine.frame = frame;

    await assert.rejects(
      engine.execute({ session: "form-v", json: true, timeout: 5000, observeAfterAction: false, args: ["fill", ".dup-input", "hello"] }),
      (err) => err.code === formValidationErrorCode("ambiguous") && err.details?.validationCode === "ambiguous" && err.details?.matchCount === 3
    );
    await assert.rejects(
      engine.execute({ session: "form-v", json: true, timeout: 5000, observeAfterAction: false, args: ["fill", "#ro", "hello"] }),
      (err) => err.code === formValidationErrorCode("read_only") && err.details?.validationCode === "read_only"
    );
    assert.equal(fillCalls, 0);
    for (const vcode of ["not_editable", "read_only", "disabled", "option_not_found", "ambiguous"]) {
      const rec = controlRecovery(formValidationErrorCode(vcode));
      assert.equal(rec.stage, "validation");
      assert.equal(rec.actionOutcome, "not-executed");
    }
  }
});

// ============================================================================
// 4. Desktop Exact-Window Identity & Echo-Paced Typing Closed-Loop Verification
// ============================================================================

test("desktop verification helpers handle exact-window match, sensitive/password fields, unreadable AXValue, and surrogate-safe chunking", () => {
  const win = { id: "a".repeat(32), title: "Notes - Draft", process: "Notes", pid: 4321, className: "NSWindow", enabled: true, minimized: false };

  // Exact match passes
  const ok = verifyDesktopWindowIdentity(win, [win], { expected: { process: "notes", title: "Notes - Draft" }, requireInteractive: true });
  assert.equal(ok.ok, true);

  // Title mismatch blocked
  const badTitle = verifyDesktopWindowIdentity(win, [{ ...win, title: "Other Window" }], { expected: { title: "Notes - Draft" }, requireInteractive: true });
  assert.equal(badTitle.ok, false);
  assert.deepEqual(badTitle.mismatchFields, ["title"]);

  // Minimized blocked for interactive input
  const minimized = verifyDesktopWindowIdentity(win, [{ ...win, minimized: true }], { requireInteractive: true });
  assert.equal(minimized.ok, false);
  assert.ok(minimized.mismatchFields.includes("minimized"));

  // Surrogate-safe chunking never splits emoji
  const textWithEmoji = "Hello🙂".repeat(10); // 60 codepoints
  const chunks = splitEchoPacedChunks(textWithEmoji, 12);
  assert.equal(chunks.join(""), textWithEmoji);
  for (const chunk of chunks) {
    assert.equal(/[\uD800-\uDFFF]/.test(chunk.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false, "must never produce unpaired surrogates");
  }

  // Password/redacted element is skipped and NEVER echoes secret value
  const secretEl = { reference: "e1", name: "Password", role: "AXSecureTextField", text: "", actions: ["focus"], password: true, textStatus: "redacted" };
  assert.equal(isSensitiveDesktopElement(secretEl), true);
  const secRes = evaluateDesktopEchoReadback({ kind: "type_text", expectedChunk: "TopSecret!99", fullExpected: "TopSecret!99", afterElement: secretEl, mode: "single_readback" });
  assert.equal(secRes.status, "skipped_sensitive");
  assert.equal(secRes.secretRedacted, true);
  assert.doesNotMatch(JSON.stringify(secRes), /TopSecret!99/);
});

test("DesktopService enforces exact-window identity check and echo-paced typing verification cleanly across readable, password, and unreadable controls", async (t) => {
  const windowId = "a".repeat(32);
  const baseWindow = { id: windowId, title: "Editor — Untitled", process: "TextEdit", pid: 7777, className: "NSWindow", enabled: true, minimized: false };

  function createFakeDesktopService({ liveWindowsRef, elementsRef, onAction }) {
    let obsCounter = 0;
    const actionPayloads = [];
    const driver = {
      inputMarker: "deadbeef",
      stopConfirmed: true,
      close: () => {},
      request: async (method, params) => {
        if (method === "windows") return { windows: liveWindowsRef() };
        if (method === "window.observe") {
          return {
            windowId,
            version: `${String(++obsCounter).padStart(32, "b")}`,
            truncated: false,
            image: null,
            elements: elementsRef()
          };
        }
        if (method === "window.action") {
          actionPayloads.push(params);
          if (onAction) onAction(params);
          return { executed: true, requiresObservation: true };
        }
        return {};
      }
    };
    const service = new DesktopService({
      platform: "darwin",
      available: () => true,
      driver: () => driver,
      allowUnobservedTestDriver: true
    });
    t.after(() => service.close());
    return { service, actionPayloads };
  }

  // 4a. Exact-window mismatch blocks dispatch BEFORE window.action is ever called
  {
    let liveWindows = [baseWindow];
    const { service, actionPayloads } = createFakeDesktopService({
      liveWindowsRef: () => liveWindows,
      elementsRef: () => [{ reference: "e1", name: "Input", role: "AXTextField", text: "", actions: ["focus"], password: false, textStatus: "readable" }]
    });
    await service.execute({ action: "desktop", method: "claim", session: "win-check", windowId });
    const obs = await service.execute({ action: "desktop", method: "observe", session: "win-check" });

    // Window title changes before action dispatch
    liveWindows = [{ ...baseWindow, title: "Different Dialog" }];
    await assert.rejects(
      service.execute({
        action: "desktop",
        method: "action",
        session: "win-check",
        requestId: randomUUID(),
        observeAfter: false,
        params: {
          version: obs.version,
          kind: "type_text",
          ref: "e1",
          value: "hello",
          verifyWindow: true,
          expectedWindow: { title: "Editor — Untitled", process: "TextEdit" }
        }
      }),
      (err) => err.code === "DESKTOP_WINDOW_MISMATCH" && err.details?.mismatchFields?.includes("title")
    );
    assert.equal(actionPayloads.length, 0, "mismatched window must NEVER receive input");
    assert.equal(controlRecovery("DESKTOP_WINDOW_MISMATCH").actionOutcome, "not-executed");
  }

  // 4b. Multi-chunk echo-paced typing verifies each chunk and strips verification fields from driver payload
  {
    let fieldText = "";
    const { service, actionPayloads } = createFakeDesktopService({
      liveWindowsRef: () => [baseWindow],
      elementsRef: () => [{ reference: "e1", name: "Editor", role: "AXTextArea", text: fieldText, actions: ["focus"], password: false, textStatus: "readable" }],
      onAction: (params) => { fieldText += params.value || ""; }
    });
    await service.execute({ action: "desktop", method: "claim", session: "echo-ok", windowId });
    const obs = await service.execute({ action: "desktop", method: "observe", session: "echo-ok" });

    const longText = "Hello世界🙂_".repeat(6); // 54 codepoints -> 2 paced chunks (32 + 22)
    const res = await service.execute({
      action: "desktop",
      method: "action",
      session: "echo-ok",
      requestId: randomUUID(),
      observeAfter: true,
      params: {
        version: obs.version,
        kind: "type_text",
        ref: "e1",
        value: longText,
        verifyWindow: true,
        verifyEcho: true,
        echoPaceMs: 0
      }
    });
    assert.equal(actionPayloads.length, 2);
    // Verification metadata fields MUST be stripped before reaching native driver!
    assert.equal("verifyWindow" in actionPayloads[0], false);
    assert.equal("verifyEcho" in actionPayloads[0], false);
    assert.equal("echoPaceMs" in actionPayloads[0], false);
    assert.equal(fieldText, longText);
    assert.equal(res.windowVerification.verified, true);
    assert.equal(res.echoVerification.status, "verified");
    assert.equal(res.echoVerification.verified, true);
    assert.equal(res.echoVerification.mode, "echo_paced");
    assert.equal(res.echoVerification.chunksSent, 2);
    assert.equal(res.echoVerification.totalChunks, 2);
    assert.equal(res.observationStatus, "available");
  }

  // 4c. Password field skips echo readback cleanly and NEVER leaks secret value
  {
    const { service, actionPayloads } = createFakeDesktopService({
      liveWindowsRef: () => [baseWindow],
      elementsRef: () => [{ reference: "e2", name: "", role: "AXSecureTextField", text: "", actions: ["focus"], password: true, textStatus: "redacted" }]
    });
    await service.execute({ action: "desktop", method: "claim", session: "echo-pw", windowId });
    const obs = await service.execute({ action: "desktop", method: "observe", session: "echo-pw" });
    const secret = "SuperSecretPassword!2026";
    const res = await service.execute({
      action: "desktop",
      method: "action",
      session: "echo-pw",
      requestId: randomUUID(),
      observeAfter: false,
      params: { version: obs.version, kind: "type_text", ref: "e2", value: secret, verifyEcho: true }
    });
    assert.equal(actionPayloads.length, 1);
    assert.equal(res.echoVerification.status, "skipped_sensitive");
    assert.equal(res.echoVerification.secretRedacted, true);
    assert.doesNotMatch(JSON.stringify(res), /SuperSecretPassword!2026/);
  }

  // 4d. Unreadable AXValue app (e.g. Electron/Terminal) falls back cleanly without failing typing
  {
    const { service, actionPayloads } = createFakeDesktopService({
      liveWindowsRef: () => [baseWindow],
      elementsRef: () => [{ reference: "e3", name: "Terminal", role: "AXGroup", text: "", actions: ["focus"], password: false, textStatus: "unsupported" }]
    });
    await service.execute({ action: "desktop", method: "claim", session: "echo-unreadable", windowId });
    const obs = await service.execute({ action: "desktop", method: "observe", session: "echo-unreadable" });
    const res = await service.execute({
      action: "desktop",
      method: "action",
      session: "echo-unreadable",
      requestId: randomUUID(),
      observeAfter: false,
      params: { version: obs.version, kind: "type_text", ref: "e3", value: "ls -la", verifyEcho: true }
    });
    assert.equal(actionPayloads.length, 1);
    assert.equal(res.echoVerification.status, "unverifiable");
    assert.equal(res.echoVerification.reason, "ax_value_unavailable");
  }

  // 4e. Echo mismatch halts remaining chunks immediately (never replays)
  {
    const { service, actionPayloads } = createFakeDesktopService({
      liveWindowsRef: () => [baseWindow],
      elementsRef: () => [{ reference: "e1", name: "Editor", role: "AXTextArea", text: "WRONG_FOCUS", actions: ["focus"], password: false, textStatus: "readable" }]
    });
    await service.execute({ action: "desktop", method: "claim", session: "echo-mismatch", windowId });
    const obs = await service.execute({ action: "desktop", method: "observe", session: "echo-mismatch" });
    const longText = "a".repeat(50);
    const res = await service.execute({
      action: "desktop",
      method: "action",
      session: "echo-mismatch",
      requestId: randomUUID(),
      observeAfter: true,
      params: { version: obs.version, kind: "type_text", ref: "e1", value: longText, verifyEcho: true, echoPaceMs: 0 }
    });
    assert.equal(actionPayloads.length, 1, "must halt after first mismatched chunk without sending chunk 2");
    assert.equal(res.echoVerification.status, "mismatch");
    assert.equal(res.echoVerification.verified, false);
    assert.equal(res.echoVerification.chunksSent, 1);
    assert.equal(res.echoVerification.totalChunks, 2);
  }
});

test("desktop CLI flags --verify-window, --verify-echo, --expected-app, --expected-window-title merge into validated action schema", async () => {
  const version = "c".repeat(32);
  let capturedCommand;
  let stdout = "";
  const exit = await runDesktopCli(
    [
      "action",
      "--session", "cli-verify",
      "--json",
      "--no-observe",
      "--verify-window",
      "--verify-echo",
      "--expected-app", "TextEdit",
      "--expected-window-title", "Draft.txt",
      "--params", JSON.stringify({ version, kind: "type_text", ref: "e1", value: "hi" })
    ],
    async (cmd) => {
      capturedCommand = cmd;
      return { ok: true, data: { executed: true } };
    },
    { stdout: { write: (s) => { stdout += s; } }, stderr: { write() {} } }
  );
  assert.equal(exit, 0);
  assert.equal(capturedCommand.params.verifyWindow, true);
  assert.equal(capturedCommand.params.verifyEcho, true);
  assert.deepEqual(capturedCommand.params.expectedWindow, { process: "TextEdit", title: "Draft.txt" });
  assert.equal(JSON.parse(stdout).ok, true);

  // Schema rejects verifyEcho on non-typing actions (e.g. click)
  assert.equal(desktopActionSchema.safeParse({ version, kind: "click", ref: "e1", verifyEcho: true }).success, false);
});
