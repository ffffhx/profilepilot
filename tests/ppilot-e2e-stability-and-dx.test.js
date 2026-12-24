require("./helpers/native-dom-source.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const { randomUUID, webcrypto } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { buildSync } = require("esbuild");
const { loadCli } = require("./cli-test-build.cjs");

const { NativeControlService } = loadCli("src/main/native-control/service.ts");
const { runBrowserCli } = loadCli("src/main/browser-cli.ts");
const { parseDebugArgs } = loadCli("src/main/browser-debug/arguments.ts");
const { BrowserDebugSession } = loadCli("src/main/browser-debug/session.ts");
const { parseBatchYamlOrJson, normalizeBatchPlan } = loadCli("src/main/native-control/batch.ts");
const { BrowserTabRecorder } = loadCli("src/main/native-control/recorder.ts");
const { BROWSER_SERVICE_VERSION } = loadCli("src/main/browser-service/connection.ts");
const { NativePage } = require("../src/main/tasks/native-page.ts");

function makeExtensionHarness(options = {}) {
  const storage = {};
  const groups = new Map();
  const windows = new Map([[1, { id: 1, state: "normal", focused: true }]]);
  const tabs = new Map([
    [7, { id: 7, windowId: 1, groupId: -1, url: "https://fixture.test/7", title: "Tab 7", active: true, status: "complete", width: 1280, height: 800 }],
    [8, { id: 8, windowId: 1, groupId: -1, url: "https://fixture.test/8", title: "Tab 8", active: false, status: "complete", width: 1280, height: 800 }]
  ]);
  const calls = [];
  let nextTab = 20;
  let nextGroup = 100;
  let nextWindow = 2;
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const area = {
    get: async (key) => ({ [key]: storage[key] }),
    set: async (value) => Object.assign(storage, structuredClone(value)),
    remove: async (keys) => { for (const k of [].concat(keys)) delete storage[k]; }
  };
  let sendCommandImpl = options.sendCommand || (async (target, method, params) => {
    if (method === "Page.captureScreenshot") return { data: Buffer.from("png-data").toString("base64") };
    if (method === "Runtime.evaluate") return { result: { value: true } };
    return {};
  });
  const chrome = {
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw new Error("No tab with id");
        return { ...tabs.get(id) };
      },
      query: async (q = {}) => [...tabs.values()].filter((t) =>
        (q.groupId === undefined || t.groupId === q.groupId) &&
        (q.windowId === undefined || t.windowId === q.windowId) &&
        (q.active === undefined || t.active === q.active)
      ),
      create: async (p) => {
        calls.push({ kind: "tabs.create", params: p });
        const windowId = p.windowId ?? 1;
        const tab = { id: nextTab++, windowId, groupId: -1, active: Boolean(p.active), url: p.url || "about:blank", title: "", status: "complete", width: 1280, height: 800 };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      update: async (id, p) => {
        calls.push({ kind: "tabs.update", id, params: p });
        const tab = tabs.get(id);
        if (!tab) throw new Error("No tab");
        if (p.active === true) {
          for (const other of tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === id;
        }
        Object.assign(tab, p);
        return { ...tab };
      },
      remove: async (id) => {
        calls.push({ kind: "tabs.remove", id });
        const tab = tabs.get(id);
        const prevGroup = tab?.groupId;
        tabs.delete(id);
        if (prevGroup >= 0 && ![...tabs.values()].some((t) => t.groupId === prevGroup)) {
          const g = groups.get(prevGroup);
          groups.delete(prevGroup);
          if (g) chrome.tabGroups.onRemoved.emit?.(g);
        }
        chrome.tabs.onRemoved.emit?.(id);
      },
      group: async (p) => {
        const groupId = p.groupId ?? nextGroup++;
        if (!groups.has(groupId)) {
          groups.set(groupId, { id: groupId, windowId: p.createProperties?.windowId ?? 1, color: "grey", title: "", collapsed: false });
        }
        for (const id of [].concat(p.tabIds)) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = groupId;
        }
        return groupId;
      },
      ungroup: async (tabIds) => {
        for (const id of [].concat(tabIds)) {
          const tab = tabs.get(id);
          if (!tab) continue;
          const prev = tab.groupId;
          tab.groupId = -1;
          if (prev >= 0 && ![...tabs.values()].some((t) => t.groupId === prev)) {
            const g = groups.get(prev);
            groups.delete(prev);
            if (g) chrome.tabGroups.onRemoved.emit?.(g);
          }
        }
      },
      captureVisibleTab: async (windowId, opts) => {
        calls.push({ kind: "captureVisibleTab", windowId, opts });
        return "data:image/jpeg;base64,/9j/fake";
      },
      onUpdated: event(), onReplaced: event(), onCreated: event(), onRemoved: event()
    },
    tabGroups: {
      get: async (id) => { if (!groups.has(id)) throw new Error("missing"); return { ...groups.get(id) }; },
      query: async () => [...groups.values()].map((g) => ({ ...g })),
      update: async (id, p) => { Object.assign(groups.get(id), p); return { ...groups.get(id) }; },
      onRemoved: event()
    },
    windows: {
      get: async (id) => { if (!windows.has(id)) throw new Error("missing window"); return { ...windows.get(id) }; },
      getLastFocused: async () => ({ ...windows.get(1) }),
      update: async (id, p) => { calls.push({ kind: "windows.update", id, params: p }); Object.assign(windows.get(id), p); return { ...windows.get(id) }; },
      create: async (p) => {
        calls.push({ kind: "windows.create", params: p });
        const winId = nextWindow++;
        const tab = { id: nextTab++, windowId: winId, groupId: -1, active: true, url: p.url || "about:blank", title: "", status: "complete", width: p.width || 1280, height: p.height || 800 };
        tabs.set(tab.id, tab);
        const win = { id: winId, state: "normal", focused: Boolean(p.focused), width: tab.width, height: tab.height, tabs: [{ ...tab }] };
        windows.set(winId, win);
        return { ...win };
      },
      remove: async (id) => { windows.delete(id); }
    },
    scripting: { executeScript: async () => [{ result: { active: true, removed: 0 } }] },
    runtime: { id: "fixture", getURL: (f) => `chrome-extension://fixture/${f}`, getManifest: () => ({ version: "0.2.21" }), onMessage: event(), onInstalled: event(), onStartup: event() },
    storage: { local: area, session: area, onChanged: event() },
    alarms: { create: async () => {}, onAlarm: event() },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method, params) => {
        calls.push({ kind: "cdp", target, method, params });
        return sendCommandImpl(target, method, params);
      },
      onEvent: event(),
      onDetach: event()
    }
  };
  const context = vm.createContext({ chrome, URL, crypto: webcrypto, WebSocket: { OPEN: 1 }, setTimeout, clearTimeout, setInterval, clearInterval });
  vm.runInContext(
    fs.readFileSync("extensions/profilepilot/background.js", "utf8") +
      `\nglobalThis.api = { handle, state, flush: () => syncTaskGroups(), configure: () => { config = { profileId: 'native:Default' }; }, getTaskGroups: () => [...taskGroups.entries()], getIsolatedWindows: () => [...isolatedWindows], getInFlightCaptures: () => inFlightCaptures.size, setCooldown: (tabId, until) => captureCooldownUntil.set(tabId, until) };`,
    context
  );
  context.api.configure();
  return {
    ...context.api,
    chrome,
    tabs,
    groups,
    windows,
    calls,
    setSendCommand(fn) { sendCommandImpl = fn; }
  };
}

// ============================================================================
// Item 1 (P0): Background tab screenshot / observe --output crash protection
// ============================================================================
test("P0-1: blocks unsafe background/discarded/zero-size/fullpage/stacked captures without crashing Chrome", async () => {
  const ext = makeExtensionHarness();
  await ext.handle("claim", { sessionId: "bg-1", tabId: 8 });

  // 1a. Background tab with captureBeyondViewport: true must be refused BEFORE CDP
  await assert.rejects(
    ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png", captureBeyondViewport: true } }),
    (err) => err.code === "NATIVE_RENDER_UNAVAILABLE" && /captureBeyondViewport/.test(err.message)
  );
  assert.equal(ext.calls.filter((c) => c.kind === "cdp" && c.method === "Page.captureScreenshot").length, 0);

  // 1b. Zero-size tab is refused safely
  ext.tabs.get(8).width = 0;
  await assert.rejects(
    ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png" } }),
    (err) => err.code === "NATIVE_RENDER_UNAVAILABLE" && /视口尺寸为 0/.test(err.message)
  );
  ext.tabs.get(8).width = 1280;

  // 1c. Discarded/frozen tab is refused safely before CDP
  ext.tabs.get(8).discarded = true;
  await assert.rejects(
    ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png" } }),
    /休眠/
  );
  assert.equal(ext.calls.filter((c) => c.kind === "cdp" && c.method === "Page.captureScreenshot").length, 0);
  ext.tabs.get(8).discarded = false;

  // 1d. Stacked in-flight capture is blocked when previous capture IPC hasn't settled
  let resolveFirst;
  ext.setSendCommand((_target, method) => {
    if (method === "Page.captureScreenshot") {
      return new Promise((resolve) => { resolveFirst = resolve; });
    }
    return {};
  });
  const firstCapture = ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ext.getInFlightCaptures(), 1);
  await assert.rejects(
    ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png" } }),
    (err) => err.code === "NATIVE_RENDER_UNAVAILABLE" && /阻止叠加截图/.test(err.message)
  );
  resolveFirst({ data: "ok-frame" });
  assert.deepEqual(await firstCapture, { data: "ok-frame" });
  assert.equal(ext.getInFlightCaptures(), 0);

  // 1e. Background cooldown protects Chrome after timeout
  ext.setCooldown(8, Date.now() + 5000);
  await assert.rejects(
    ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png" } }),
    (err) => err.code === "NATIVE_RENDER_UNAVAILABLE" && /冷却保护期/.test(err.message)
  );
  ext.setCooldown(8, 0);

  // 1f. Explicit opt-in safeActivate activates target tab without focusing OS window and restores previous active tab
  ext.setSendCommand(async (_target, method) => method === "Page.captureScreenshot" ? { data: "activated-png" } : {});
  assert.equal(ext.tabs.get(7).active, true);
  assert.equal(ext.tabs.get(8).active, false);
  const activated = await ext.handle("cdp", { sessionId: "bg-1", method: "Page.captureScreenshot", params: { format: "png", safeActivate: true } });
  assert.equal(activated.data, "activated-png");
  assert.equal(ext.tabs.get(7).active, true, "previous active user tab must be restored after safeActivate capture");
  assert.equal(ext.tabs.get(8).active, false);
  assert.equal(ext.calls.some((c) => c.kind === "windows.update"), false, "safeActivate must never steal OS window focus");

  // 1g. liveView refuses captureVisibleTab when window is minimized
  ext.windows.get(1).state = "minimized";
  const lv = await ext.handle("liveView", {});
  assert.equal(lv.screenshot, null);
  assert.match(lv.screenshotError, /最小化/);
  assert.equal(ext.calls.filter((c) => c.kind === "captureVisibleTab").length, 0);
});

test("P0-1b: NativePage stops immediately on crash-guard NATIVE_RENDER_UNAVAILABLE without blind retries", async () => {
  let captureCalls = 0;
  const guardErr = Object.assign(new Error("该标签页上一次截图仍在 Chrome 内部执行中，已阻止叠加截图请求以防止 Chrome 崩溃。"), {
    code: "NATIVE_RENDER_UNAVAILABLE"
  });
  const page = new NativePage(async (_task, method) => {
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: "https://example.test", loaderId: "1" } } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
    if (method === "Runtime.evaluate") {
      return { result: { value: { url: "https://example.test", document: "1", width: 800, height: 600, x: 0, y: 0, scale: 1, scrollWidth: 800, scrollHeight: 600, revision: 0, roots: [1], animating: false } } };
    }
    if (method === "Page.captureScreenshot") {
      captureCalls++;
      throw guardErr;
    }
    return {};
  });
  const task = { profileId: "native:Default", sessionId: "s-guard" };
  await assert.rejects(page.captureScreenshot(task, {}, true), (err) => err === guardErr);
  assert.equal(captureCalls, 1, "must fail fast on first crash-guard refusal instead of retrying 3x");
});

// ============================================================================
// Item 2 (P0): Tab group auto-cleanup + zombie session auto-reaping
// ============================================================================
test("P0-2: complete/release --close-created-tabs leaves zero stale groups and tabs.cleanup cleans failed/paused groups", async () => {
  const ext = makeExtensionHarness();

  // Session creates a new tab and completes with --close-created-tabs
  await ext.handle("claim", { sessionId: "clean-1", newTab: true });
  await ext.flush();
  const s1Tab = (await ext.state()).sessions.find((s) => s.sessionId === "clean-1").tabId;
  assert.equal(ext.groups.size, 1);

  await ext.handle("control", { sessionId: "clean-1", action: "complete", closeCreatedTabs: true });
  assert.equal(ext.tabs.has(s1Tab), false);
  assert.equal(ext.groups.size, 0, "tab group must be completely removed on complete --close-created-tabs");
  assert.equal(ext.getTaskGroups().length, 0, "stale taskGroups record must be deleted");

  // Simulate leftover orphan "ProfilePilot · 执行异常 1" and "ProfilePilot · 已暂停 1" groups from crashed runs
  await ext.handle("claim", { sessionId: "failed-run", newTab: true });
  await ext.flush();
  const failedTab = (await ext.state()).sessions.find((s) => s.sessionId === "failed-run").tabId;
  await ext.handle("control", { sessionId: "failed-run", action: "complete", groupPhase: "failed" });
  await ext.flush();
  const failedGroup = [...ext.groups.values()][0];
  assert.match(failedGroup.title, /执行异常/);

  const cleaned = await ext.handle("tabs.cleanup", { closeCreatedTabs: true });
  assert.ok(cleaned.closedTabIds.includes(failedTab));
  assert.equal(ext.tabs.has(failedTab), false);
  assert.equal(ext.groups.size, 0, "orphan 执行异常 group must be cleaned by tabs.cleanup");
});

test("P0-2b: zombie session expired while disconnected is auto-released on extension reconnect", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-zombie-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = 1_000_000;
  let connected = true;
  const listeners = new Set();
  const releaseCalls = [];
  const state = () => ({
    profileId: "native:Default",
    connected,
    taskTabs: true,
    extensionVersion: "0.2.21",
    capabilities: ["tabs", "cdp", "cdpSessions", "history", "downloads", "sidePanel", "multiSession", "debugCapture"],
    ownership: "agent",
    sessions: connected ? [{ sessionId: "zombie-s", tabId: 20, tabs: [20], ownership: "agent", controlGeneration: "g:1" }] : []
  });
  const bridge = {
    states: () => [state()],
    onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    request: async (_profileId, method, params) => {
      if (method === "control" && params.action === "release") releaseCalls.push(params);
      return {};
    }
  };
  const service = new NativeControlService(bridge, root, { now: () => clock, defaultClaimTtlMs: 5_000 });
  t.after(() => service.close());

  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "zombie-s", params: { newTab: true } });
  // Extension disconnects before TTL expires
  connected = false;
  for (const fn of listeners) fn({ type: "disconnected", profileId: "native:Default" });
  // Advance past TTL -> local session expires and queues extension release
  clock += 10_000;
  const statusAfter = await service.request({ requestId: randomUUID(), method: "status" });
  assert.equal(statusAfter.sessions.length, 0);
  assert.equal(releaseCalls.length, 0, "cannot release while disconnected");

  // Extension reconnects -> queued release is flushed automatically!
  connected = true;
  for (const fn of listeners) fn({ type: "state", profileId: "native:Default", state: state() });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0].sessionId, "zombie-s");
  assert.equal(releaseCalls[0].closeCreatedTabs, true);
  assert.equal(releaseCalls[0].ungroup, true);
});

// ============================================================================
// Item 3 (P1): First-class network capture + route delay/fault injection
// ============================================================================
test("P1-3: network --match/--include-headers/--include-body and route --delay/--status/--body/clear", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-net-route-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const debug = new BrowserDebugSession(
    {
      check() {},
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId, at: Date.now() });
        if (method === "Network.getResponseBody") {
          return { body: JSON.stringify({ ok: true, item: params.requestId }), base64Encoded: false };
        }
        return {};
      }
    },
    root
  );
  debug.bindTarget("tab-1");
  await debug.start();

  // Emit network request with x-tt-logid response header and POST body
  debug.event({
    method: "Network.requestWillBeSent",
    params: {
      requestId: "req-1",
      request: { url: "https://app.test/api/v2/items?page=1", method: "POST", headers: { "Content-Type": "application/json" }, postData: '{"q":"eval"}' },
      timestamp: 1,
      wallTime: 100,
      type: "Fetch"
    }
  });
  debug.event({
    method: "Network.responseReceived",
    params: {
      requestId: "req-1",
      response: { status: 200, statusText: "OK", mimeType: "application/json", headers: { "x-tt-logid": "20261219LOGID001", "content-type": "application/json" } },
      timestamp: 1.2
    }
  });
  debug.event({ method: "Network.loadingFinished", params: { requestId: "req-1", timestamp: 1.3, encodedDataLength: 32 } });

  // Query with --match glob and --full (headers + body)
  const listed = await debug.command("network", { match: "*/api/v2/items*", full: true });
  assert.equal(listed.requests.length, 1);
  assert.equal(listed.requests[0].status, 200);
  assert.equal(listed.requests[0].logId, "20261219LOGID001");
  assert.equal(listed.requests[0].responseHeaders["x-tt-logid"], "20261219LOGID001");
  assert.equal(listed.requests[0].requestBody, '{"q":"eval"}');
  assert.equal(JSON.parse(listed.requests[0].responseBody).item, "req-1");

  // Slow-network delay injection (--delay without --body -> delays then Fetch.continueRequest)
  await debug.command("route", { match: "*/api/slow*", delayMs: 60 });
  const t0 = Date.now();
  debug.event({ method: "Fetch.requestPaused", params: { requestId: "slow-1", request: { url: "https://app.test/api/slow/data" }, resourceType: "Fetch" } });
  await new Promise((r) => setTimeout(r, 110));
  const cont = calls.find((c) => c.method === "Fetch.continueRequest" && c.params.requestId === "slow-1");
  assert.ok(cont, "delay-only route must continue the real request after delay");
  assert.ok(cont.at - t0 >= 50, `expected >=50ms delay, got ${cont.at - t0}ms`);

  // Fault injection (409 JSON mock + 501 status-only mock)
  await debug.command("route", { match: "*/api/conflict*", status: 409, body: '{"error":"already exists"}', headers: '{"x-tt-logid":"mock-409"}' });
  debug.event({ method: "Fetch.requestPaused", params: { requestId: "c-1", request: { url: "https://app.test/api/conflict" }, resourceType: "Fetch" } });
  await new Promise((r) => setImmediate(r));
  const fulfill409 = calls.find((c) => c.method === "Fetch.fulfillRequest" && c.params.requestId === "c-1");
  assert.equal(fulfill409.params.responseCode, 409);
  assert.equal(Buffer.from(fulfill409.params.body, "base64").toString("utf8"), '{"error":"already exists"}');
  assert.ok(fulfill409.params.responseHeaders.some((h) => h.name === "x-tt-logid" && h.value === "mock-409"));

  await debug.command("route", { match: "*/api/not-impl*", status: 501 });
  debug.event({ method: "Fetch.requestPaused", params: { requestId: "ni-1", request: { url: "https://app.test/api/not-impl" }, resourceType: "Fetch" } });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.find((c) => c.method === "Fetch.fulfillRequest" && c.params.requestId === "ni-1").params.responseCode, 501);

  // route list & route clear
  assert.equal((await debug.command("route", { action: "list" })).routes.length, 3);
  await debug.command("route", { action: "clear" });
  assert.equal((await debug.command("route", { action: "list" })).routes.length, 0);
  assert.equal(calls.at(-1).method, "Fetch.disable");

  // CLI argument parser checks
  assert.deepEqual(parseDebugArgs("route", ["--match", "*/api/*", "--delay", "2500", "--status", "403", "--body", '{"denied":true}']), {
    action: "route",
    match: "*/api/*",
    url: "*/api/*",
    delayMs: 2500,
    status: 403,
    body: '{"denied":true}'
  });
  assert.deepEqual(parseDebugArgs("route", ["clear"]), { action: "unroute" });
  assert.deepEqual(parseDebugArgs("network", ["--match", "*eval*", "--full"]), { action: "requests", match: "*eval*", full: true });
});

// ============================================================================
// Item 4 (P1): CLI ergonomics (screenshot <path>/--out, click, fill, batch)
// ============================================================================
test("P1-4: YAML/JSON batch parser, screenshot <path>/--out, click/fill shortcuts, and batch execution", async (t) => {
  // Parser unit test (YAML & JSON)
  const yaml = `
# E2E smoke sequence
bail: true
steps:
  - op: open
    url: https://example.test/dashboard
  - op: wait
    ms: 10
  - op: fill
    ref: "@e2"
    text: "hello world"
  - op: assert
    noConsoleErrors: true
    noHorizontalOverflow: true
    text:
      - Dashboard
      - Ready
`;
  const plan = normalizeBatchPlan(parseBatchYamlOrJson(yaml));
  assert.equal(plan.bail, true);
  assert.equal(plan.steps.length, 4);
  assert.equal(plan.steps[0].op, "open");
  assert.deepEqual(plan.steps[3].text, ["Dashboard", "Ready"]);

  // Real bundled CLI test for screenshot <path>, screenshot --out, click, fill, route, batch, assert, record, claim --new-window
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-dx-cli-"));
  const cli = path.join(root, "ppilot.cjs");
  fs.writeFileSync(
    cli,
    buildSync({ entryPoints: [path.resolve("src/main/profilepilot-cli.ts")], bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent" }).outputFiles[0].contents
  );
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=";
  const received = [];
  let reply = (cmd) => cmd;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const cmd = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(cmd);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          result: req.url === "/native-service" ? { service: "browser", version: BROWSER_SERVICE_VERSION, pid: process.pid, root } : reply(cmd)
        })
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(root, "native-control.json"), JSON.stringify({ version: 1, port: server.address().port, token: "b".repeat(64), pid: process.pid, service: "browser", serviceVersion: BROWSER_SERVICE_VERSION }));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (args, stdinText) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "browser", "--root", root, ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => stdout += d);
    child.stderr.setEncoding("utf8").on("data", (d) => stderr += d);
    child.stdin.end(stdinText);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

  // screenshot positional & --out
  reply = () => ({ data: png, capturedAt: "2026-12-19T00:00:00Z", stable: true });
  const posPng = path.join(root, "pos.png");
  const outPng = path.join(root, "out.png");
  const rPos = await run(["--session", "s1", "screenshot", posPng]);
  assert.equal(rPos.code, 0, rPos.stderr);
  assert.equal(JSON.parse(rPos.stdout).path, posPng);
  assert.deepEqual(fs.readFileSync(posPng), Buffer.from(png, "base64"));

  const rOut = await run(["--session", "s1", "screenshot", "--out", outPng]);
  assert.equal(rOut.code, 0, rOut.stderr);
  assert.equal(JSON.parse(rOut.stdout).path, outPng);

  // click & fill shortcuts map to action with useLatestVersion: true and stripped @
  reply = (cmd) => cmd;
  const rClick = await run(["--session", "s1", "click", "@e3"]);
  assert.equal(rClick.code, 0, rClick.stderr);
  const clickCmd = JSON.parse(rClick.stdout).result;
  assert.equal(clickCmd.method, "action");
  assert.deepEqual(clickCmd.params, { kind: "click", ref: "e3", useLatestVersion: true });

  const rFill = await run(["--session", "s1", "fill", "@e4", "search text"]);
  assert.equal(rFill.code, 0, rFill.stderr);
  const fillCmd = JSON.parse(rFill.stdout).result;
  assert.equal(fillCmd.method, "action");
  assert.deepEqual(fillCmd.params, { kind: "fill", ref: "e4", value: "search text", useLatestVersion: true });

  // batch --file YAML returns exit code 0 on pass and 1 on failed step
  const yamlPath = path.join(root, "flow.yaml");
  fs.writeFileSync(yamlPath, yaml);
  reply = () => ({ ok: true, steps: [{ index: 0, op: "open", ok: true }], passed: 1, failed: 0, summary: { console: { errors: 0 }, pageErrors: { total: 0 }, network: { failed: 0 } } });
  const rBatchOk = await run(["--session", "s1", "batch", "--file", yamlPath]);
  assert.equal(rBatchOk.code, 0, rBatchOk.stderr);
  assert.equal(JSON.parse(rBatchOk.stdout).ok, true);

  reply = () => ({ ok: false, steps: [{ index: 0, op: "assert", ok: false, error: "overflow" }], passed: 0, failed: 1, summary: {} });
  const rBatchFail = await run(["--session", "s1", "batch", "--file", yamlPath]);
  assert.equal(rBatchFail.code, 1);
  assert.equal(JSON.parse(rBatchFail.stdout).ok, false);

  // assert returns exit code 1 + NATIVE_ASSERTION_FAILED when passed === false
  reply = () => ({ passed: false, checks: [{ name: "no-horizontal-overflow", passed: false, reason: "overflow 40px" }], failures: [{ name: "no-horizontal-overflow", passed: false, reason: "overflow 40px" }], debugCaptureActive: true });
  const rAssertFail = await run(["--session", "s1", "assert", "--no-horizontal-overflow", "--no-console-errors", "--text", "Hello"]);
  assert.equal(rAssertFail.code, 1);
  const assertErr = JSON.parse(rAssertFail.stderr);
  assert.equal(assertErr.code, "NATIVE_ASSERTION_FAILED");
  assert.equal(assertErr.partialResult.failures.length, 1);

  // claim --new-window passes newWindow: true and rejects conflicting --tab
  reply = (cmd) => cmd;
  const rWin = await run(["--profile", "native:Default", "--session", "w1", "claim", "--new-window", "--window-width", "1280", "--window-height", "720"]);
  assert.equal(rWin.code, 0, rWin.stderr);
  assert.equal(JSON.parse(rWin.stdout).result.params.newWindow, true);
  assert.equal(JSON.parse(rWin.stdout).result.params.windowWidth, 1280);

  const rConflict = await run(["--profile", "native:Default", "--session", "w2", "claim", "--new-window", "--tab", "7"]);
  assert.equal(rConflict.code, 64);

  // Schema & narrow help cover all new commands
  for (const cmd of ["click", "fill", "batch", "route", "network", "assert", "record", "claim", "screenshot"]) {
    const out = { s: "" };
    const code = await runBrowserCli(["--connection", "extension", "schema", cmd, "--json"], { stdout: { write: (x) => out.s += x }, stderr: { write() {} } });
    assert.equal(code, 0, cmd);
    assert.equal(JSON.parse(out.s).result.command, cmd);
  }
});

// ============================================================================
// Item 5 (P2): Tab-isolated screen recording + one-click E2E assert
// ============================================================================
// The recorder spawns ffmpeg directly, without a shell. POSIX can run a script
// that way; Windows cannot, so the stand-in there is a small compiled program.
function writeMockFfmpeg(root) {
  if (process.platform === "win32") {
    const source = path.join(root, "mock-ffmpeg.cs");
    const executable = path.join(root, "mock-ffmpeg.exe");
    fs.writeFileSync(source, `using System;
using System.IO;
static class MockFfmpeg {
  static int Main(string[] args) {
    if (args.Length == 0) return 2;
    if (args[0] == "-version") { Console.WriteLine("ffmpeg version mock"); return 0; }
    File.WriteAllText(args[args.Length - 1], "MOCK-MP4-DATA");
    return 0;
  }
}
`);
    const compiler = path.join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
    execFileSync(compiler, ["/nologo", "/target:exe", `/out:${executable}`, source], { windowsHide: true, encoding: "utf8", timeout: 20000 });
    return executable;
  }
  const script = path.join(root, "mock-ffmpeg.sh");
  fs.writeFileSync(
    script,
    `#!/bin/sh
if [ "$1" = "-version" ]; then echo "ffmpeg version mock"; exit 0; fi
eval out=\\\${$#}
printf 'MOCK-MP4-DATA' > "$out"
exit 0
`,
    { mode: 0o755 }
  );
  return script;
}

test("P2-5: tab-isolated BrowserTabRecorder degrades cleanly without ffmpeg and encodes with ffmpeg", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-rec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cdpCalls = [];
  const transport = {
    check() {},
    async send(method, params) {
      cdpCalls.push({ method, params });
      return {};
    }
  };
  const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString("base64");

  // 5a. Without ffmpeg: degrades cleanly, keeps frames + manifest.json + installHint
  const recNoFfmpeg = new BrowserTabRecorder(transport, root, { ...process.env, PROFILEPILOT_FFMPEG_BIN: "/nonexistent/ffmpeg-missing" });
  const started = await recNoFfmpeg.start({ format: "mp4", fps: 5, tabId: 42 });
  assert.equal(started.recording, true);
  assert.equal(started.tabIsolated, true);
  assert.equal(started.ffmpegAvailable, false);
  assert.ok(cdpCalls.some((c) => c.method === "Page.startScreencast"));

  recNoFfmpeg.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: tinyJpeg, metadata: { timestamp: 100.0 } });
  recNoFfmpeg.onCdpEvent("Page.screencastFrame", { sessionId: 2, data: tinyJpeg, metadata: { timestamp: 100.2 } });
  assert.equal(cdpCalls.filter((c) => c.method === "Page.screencastFrameAck").length, 2);

  const stoppedDegraded = await recNoFfmpeg.stop();
  assert.equal(stoppedDegraded.recording, false);
  assert.equal(stoppedDegraded.degraded, true);
  assert.equal(stoppedDegraded.reason, "ffmpeg_not_found");
  assert.equal(stoppedDegraded.frameCount, 2);
  assert.ok(fs.existsSync(stoppedDegraded.manifestPath));
  assert.ok(stoppedDegraded.installHint.includes("ffmpeg"));

  // 5b. With mock ffmpeg binary: produces target mp4 and removes temporary framesDir
  const mockFfmpeg = writeMockFfmpeg(root);
  const outMp4 = path.join(root, "capture.mp4");
  const recWithFfmpeg = new BrowserTabRecorder(transport, root, { ...process.env, PROFILEPILOT_FFMPEG_BIN: mockFfmpeg });
  await recWithFfmpeg.start({ format: "mp4", outputPath: outMp4, tabId: 42 });
  recWithFfmpeg.onCdpEvent("Page.screencastFrame", { sessionId: 3, data: tinyJpeg, metadata: { timestamp: 200.0 } });
  const stoppedEncoded = await recWithFfmpeg.stop();
  assert.equal(stoppedEncoded.recording, false);
  assert.equal(stoppedEncoded.encoder, "ffmpeg");
  assert.equal(stoppedEncoded.path, outMp4);
  assert.equal(fs.readFileSync(outMp4, "utf8"), "MOCK-MP4-DATA");
});

test("P2-5b: NativeControlService assert and batch execute end-to-end with debug summary", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-svc-assert-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const listeners = new Set();
  let consoleErrEmitted = false;
  const state = {
    profileId: "native:Default",
    connected: true,
    taskTabs: true,
    extensionVersion: "0.2.21",
    capabilities: ["tabs", "cdp", "cdpSessions", "history", "downloads", "sidePanel", "multiSession", "debugCapture"],
    ownership: "agent",
    sessions: [{ sessionId: "e2e-1", tabId: 7, tabs: [7], ownership: "agent", controlGeneration: "g:1" }]
  };
  const bridge = {
    states: () => [state],
    onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    request: async (_profileId, method, params) => {
      if (method === "claim") return {};
      if (method === "open") {
        if (!consoleErrEmitted) {
          consoleErrEmitted = true;
          for (const fn of listeners) {
            fn({ type: "cdp", profileId: "native:Default", sessionId: "e2e-1", tabId: 7, method: "Runtime.consoleAPICalled", params: { type: "error", args: [{ type: "string", value: "Uncaught API 500" }] } });
          }
        }
        return {};
      }
      if (method === "cdp" && params.method === "Runtime.evaluate") {
        const expr = String(params.params?.expression || "");
        if (expr.includes("checkOverflow")) {
          return {
            result: {
              value: {
                url: "https://app.test/page",
                title: "Eval Page",
                text: "Welcome to Eval Page",
                overflow: { scrollWidth: 1400, innerWidth: 1280, overflowPx: 120, offenders: [{ tag: "div.wide", right: 1400, width: 1400, overflowPx: 120 }] },
                selectors: { ".root": { count: 1 } }
              }
            }
          };
        }
        return { result: { value: true } };
      }
      if (method === "cdp" && params.method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: "https://app.test/page", loaderId: "1" } } };
      }
      if (method === "cdp" && params.method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      return {};
    }
  };
  const service = new NativeControlService(bridge, root);
  t.after(() => service.close());
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "e2e-1", params: { tabId: 7 } });
  await service.request({ requestId: randomUUID(), method: "debug", profileId: "native:Default", sessionId: "e2e-1", params: { action: "start" } });

  // Passing text/title/url/selector assertions
  const passRes = await service.request({
    requestId: randomUUID(),
    method: "assert",
    profileId: "native:Default",
    sessionId: "e2e-1",
    params: { text: ["Welcome"], notText: ["Fatal Crash"], url: "*app.test/page*", title: "Eval", selector: [".root"], noConsoleErrors: true }
  });
  assert.equal(passRes.passed, true);

  // Failing horizontal overflow + console error after emitting error
  for (const fn of listeners) {
    fn({ type: "cdp", profileId: "native:Default", sessionId: "e2e-1", tabId: 7, method: "Runtime.consoleAPICalled", params: { type: "error", args: [{ type: "string", value: "Boom console error" }] } });
  }
  const failRes = await service.request({
    requestId: randomUUID(),
    method: "assert",
    profileId: "native:Default",
    sessionId: "e2e-1",
    params: { noConsoleErrors: true, noHorizontalOverflow: true }
  });
  assert.equal(failRes.passed, false);
  assert.equal(failRes.failures.length, 2);
  assert.equal(failRes.failures[1].actual.overflowPx, 120);

  // Batch execution runs wait + assert and returns structured summary
  const batchRes = await service.request({
    requestId: randomUUID(),
    method: "batch",
    profileId: "native:Default",
    sessionId: "e2e-1",
    params: {
      bail: false,
      steps: [
        { op: "wait", ms: 5 },
        { op: "assert", text: "Welcome" },
        { op: "assert", noHorizontalOverflow: true }
      ]
    }
  });
  assert.equal(batchRes.ok, false);
  assert.equal(batchRes.passed, 2);
  assert.equal(batchRes.failed, 1);
  assert.ok(batchRes.summary.console);
  assert.ok(batchRes.summary.network);
});

// ============================================================================
// Item 6 (P2): Multi-agent Focus Mutex + claim --new-window background isolation
// ============================================================================
test("P2-6: claim --new-window creates isolated background window and focus lock serializes concurrent activation", async (t) => {
  const ext = makeExtensionHarness();

  // Two parallel sessions each claim an isolated background window
  await ext.handle("claim", { sessionId: "agent-a", newWindow: true, windowWidth: 1200, windowHeight: 800 });
  await ext.handle("claim", { sessionId: "agent-b", newWindow: true, windowWidth: 1200, windowHeight: 800 });
  await ext.flush();

  const st = await ext.state();
  const sA = st.sessions.find((s) => s.sessionId === "agent-a");
  const sB = st.sessions.find((s) => s.sessionId === "agent-b");
  assert.ok(sA.isolatedWindowId && sB.isolatedWindowId);
  assert.notEqual(sA.isolatedWindowId, sB.isolatedWindowId, "each --new-window agent must get its own window");
  assert.notEqual(sA.isolatedWindowId, 1, "must not reuse user's main window 1");
  const winCreates = ext.calls.filter((c) => c.kind === "windows.create");
  assert.equal(winCreates.length, 2);
  assert.ok(winCreates.every((c) => c.params.focused === false), "isolated windows must be created in background without stealing focus");

  // Completing with --close-created-tabs cleans up isolated window tracking
  await ext.handle("control", { sessionId: "agent-a", action: "complete", closeCreatedTabs: true });
  await ext.handle("control", { sessionId: "agent-b", action: "complete", closeCreatedTabs: true });
  assert.equal(ext.getIsolatedWindows().length, 0);

  // Service-level Focus Mutex serializes concurrent allowActivate captures across parallel sessions
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-focus-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let activeFocusOps = 0;
  let maxConcurrentFocusOps = 0;
  const service = new NativeControlService(
    {
      states: () => [],
      onEvent: () => () => {},
      request: async () => ({})
    },
    root
  );
  t.after(() => service.close());

  const runLocked = (sid) =>
    service.withFocusLock("native:Default", sid, async () => {
      activeFocusOps++;
      maxConcurrentFocusOps = Math.max(maxConcurrentFocusOps, activeFocusOps);
      await new Promise((r) => setTimeout(r, 25));
      activeFocusOps--;
      return sid;
    });
  const order = await Promise.all([runLocked("s1"), runLocked("s2"), runLocked("s3")]);
  assert.deepEqual(order, ["s1", "s2", "s3"], "focus lock must preserve FIFO ordering");
  assert.equal(maxConcurrentFocusOps, 1, "at most one session may hold the focus lock at any instant");
});
