const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { buildSync } = require("esbuild");
const { loadCli } = require("./cli-test-build.cjs");

const { NativeControlService, DEFAULT_CLAIM_TTL_MS } = loadCli("src/main/native-control/service.ts");
const { NATIVE_REQUIRED_CAPABILITIES } = loadCli("src/main/tasks/native-compatibility.ts");
const { BROWSER_SERVICE_VERSION } = loadCli("src/main/browser-service/connection.ts");
const { writeScreenshotOutput, screenshotExtensionFromMimeType } = loadCli("src/main/screenshot-output.ts");
const { runDesktopCli } = loadCli("src/main/desktop/cli.ts");
const { runGpuiCli } = loadCli("src/main/gpui/cli.ts");
const { parseProfilePilotCliArgs, runProfilePilotCli } = loadCli("src/main/profilepilot-cli.ts");
const {
  shouldLaunchBrowserInBackground,
  buildMacOpenArgs,
  toAppleScriptString
} = loadCli("src/main/chrome-launch.ts");

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3ioAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (text) => { stdout += text; } },
      stderr: { write: (text) => { stderr += text; } }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

function makeExtensionHarness() {
  const storage = {};
  const groups = new Map();
  const tabs = new Map([
    [7, { id: 7, windowId: 1, groupId: -1, url: "https://example.test/a", title: "Tab A", active: true, status: "complete" }],
    [8, { id: 8, windowId: 1, groupId: -1, url: "https://example.test/b", title: "Tab B", active: false, status: "complete" }]
  ]);
  const calls = [];
  let nextGroup = 100;
  let nextTab = 20;
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const area = {
    get: async (key) => ({ [key]: storage[key] }),
    set: async (value) => Object.assign(storage, structuredClone(value)),
    remove: async (keys) => { for (const key of [].concat(keys)) delete storage[key]; }
  };
  const chrome = {
    tabs: {
      get: async (id) => {
        if (!tabs.has(id)) throw new Error(`Tab ${id} not found`);
        return { ...tabs.get(id) };
      },
      query: async (q = {}) => [...tabs.values()].filter((tab) =>
        (q.groupId === undefined || tab.groupId === q.groupId) &&
        (q.active === undefined || tab.active === q.active)
      ),
      group: async (p) => {
        const groupId = p.groupId ?? nextGroup++;
        if (!groups.has(groupId)) {
          groups.set(groupId, { id: groupId, windowId: p.createProperties?.windowId ?? 1, color: "grey", title: "", collapsed: false });
        }
        for (const id of [].concat(p.tabIds)) {
          const tab = tabs.get(id);
          const previous = tab.groupId;
          tab.groupId = groupId;
          if (previous >= 0 && previous !== groupId && ![...tabs.values()].some((t) => t.groupId === previous)) {
            const removed = groups.get(previous);
            groups.delete(previous);
            if (removed) chrome.tabGroups.onRemoved.emit?.(removed);
          }
        }
        return groupId;
      },
      ungroup: async (tabIds) => {
        for (const id of [].concat(tabIds)) {
          const tab = tabs.get(id);
          if (!tab) continue;
          const previous = tab.groupId;
          tab.groupId = -1;
          if (previous >= 0 && ![...tabs.values()].some((t) => t.groupId === previous)) {
            const removed = groups.get(previous);
            groups.delete(previous);
            if (removed) chrome.tabGroups.onRemoved.emit?.(removed);
          }
        }
      },
      create: async (p) => {
        const tab = { id: nextTab++, windowId: 1, groupId: -1, status: "complete", active: Boolean(p.active), url: p.url || "about:blank", title: p.url || "New Tab" };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      remove: async (id) => {
        const tab = tabs.get(id);
        if (!tab) return;
        const previous = tab.groupId;
        tabs.delete(id);
        if (previous >= 0 && ![...tabs.values()].some((t) => t.groupId === previous)) {
          const removed = groups.get(previous);
          groups.delete(previous);
          if (removed) chrome.tabGroups.onRemoved.emit?.(removed);
        }
        chrome.tabs.onRemoved.emit?.(id);
      },
      update: async (id, patch) => {
        const tab = tabs.get(id);
        Object.assign(tab, patch);
        return { ...tab };
      },
      onUpdated: event(),
      onReplaced: event(),
      onCreated: event(),
      onRemoved: event()
    },
    tabGroups: {
      get: async (id) => {
        if (!groups.has(id)) throw new Error("missing group");
        return { ...groups.get(id) };
      },
      query: async () => [...groups.values()].map((g) => ({ ...g })),
      update: async (id, patch) => {
        const g = groups.get(id);
        if (!g) throw new Error("missing group");
        Object.assign(g, patch);
        return { ...g };
      },
      onRemoved: event()
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method) => {
        if (method === "Runtime.evaluate") return { result: { value: { ok: true } } };
        return {};
      },
      onEvent: event(),
      onDetach: event()
    },
    cookies: {
      getAll: async () => [{ name: "sid", value: "abc", domain: "example.test", path: "/" }],
      set: async (details) => {
        calls.push({ method: "cookies.set", details });
        return { ...details };
      }
    },
    history: {
      search: async () => [{ id: "h1", url: "https://example.test", lastVisitTime: 100 }]
    },
    windows: { getLastFocused: async () => ({ id: 1 }) },
    runtime: {
      id: "ext-fix5",
      getManifest: () => ({ version: "0.2.14" }),
      getURL: (p) => `chrome-extension://ext-fix5/${p}`,
      reload: () => { calls.push({ method: "runtime.reload" }); },
      onInstalled: event(),
      onStartup: event(),
      onMessage: event()
    },
    storage: { local: area, session: area, onChanged: event() },
    alarms: { onAlarm: event(), create: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    downloads: { onCreated: event(), onChanged: event() },
    contextMenus: { removeAll: async () => {}, create: () => {}, onClicked: event() },
    sidePanel: { open: async () => {} }
  };

  let latestState = null;
  let stateListener = null;
  class FakeWS {
    static OPEN = 1;
    constructor() { this.readyState = 1; }
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "state") {
        latestState = msg.state;
        stateListener?.(msg.state);
      }
    }
    addEventListener() {}
    close() { this.readyState = 3; }
  }
  const src = fs.readFileSync(path.resolve("extensions/profilepilot/background.js"), "utf8");
  const ctx = vm.createContext({
    chrome,
    WebSocket: FakeWS,
    URL,
    crypto: { randomUUID },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  });
  vm.runInContext(
    src +
      "\n;globalThis.__test = { handle, state, setConfig: (c) => { config = c; }, setSocket: (s) => { socket = s; }, flushGroups: () => groupQueue };",
    ctx
  );
  ctx.__test.setConfig({ port: 9999, profileId: "native:Default", token: "t" });
  ctx.__test.setSocket(new FakeWS());
  return {
    tabs,
    groups,
    calls,
    chrome,
    handle: (method, params) => ctx.__test.handle(method, params),
    state: () => ctx.__test.state(),
    flush: () => ctx.__test.flushGroups(),
    getLatestState: () => latestState,
    onState: (fn) => { stateListener = fn; }
  };
}

function makeIntegratedService(t, serviceOptions = {}) {
  const ext = makeExtensionHarness();
  const profileState = {
    profileId: "native:Default",
    connected: true,
    ownership: "user",
    ownerSessionId: undefined,
    pausedByBrowser: false,
    taskTabs: true,
    controlGeneration: "gen-0",
    extensionVersion: "0.2.14",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession", "taskGroups", "debugCapture"],
    sessions: []
  };
  let listener;
  const bridgeCalls = [];
  ext.onState((s) => {
    profileState.ownership = s.ownership;
    profileState.ownerSessionId = s.sessionId;
    profileState.pausedByBrowser = s.pausedByBrowser === true;
    profileState.tabId = s.tabId;
    profileState.controlGeneration = s.controlGeneration;
    profileState.installationMode = s.installationMode;
    profileState.sessions = Array.isArray(s.sessions) ? s.sessions : [];
    listener?.({ type: "state", profileId: "native:Default", state: { ...profileState } });
  });
  const bridge = {
    states: () => [{ ...profileState }],
    onEvent: (fn) => { listener = fn; return () => { listener = undefined; }; },
    request: async (profileId, method, params = {}) => {
      bridgeCalls.push({ profileId, method, params });
      const res = await ext.handle(method, params);
      const st = await ext.state();
      profileState.ownership = st.ownership;
      profileState.ownerSessionId = st.sessionId;
      profileState.pausedByBrowser = st.pausedByBrowser === true;
      profileState.tabId = st.tabId;
      profileState.controlGeneration = st.controlGeneration;
      profileState.installationMode = st.installationMode;
      profileState.sessions = Array.isArray(st.sessions) ? st.sessions : [];
      listener?.({ type: "state", profileId: "native:Default", state: { ...profileState } });
      return res;
    }
  };
  const service = new NativeControlService(bridge, os.tmpdir(), serviceOptions);
  t.after(() => service.close());
  return { service, ext, profileState, bridge, bridgeCalls };
}

// ============================================================================
// Fix #5.1: Close lock-free bypass for extension.reload & cookies.import
// ============================================================================
test("Fix #5.1: extension.reload and cookies.import reject sessionless calls while read-only history/cookies.export remain accessible", async (t) => {
  const { service, bridgeCalls } = makeIntegratedService(t);

  // Sessionless mutating calls must be rejected before reaching the extension bridge
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "extension.reload", profileId: "native:Default" }),
    (err) => err.code === "NATIVE_SESSION_CONFLICT" && /extension\.reload/.test(err.message)
  );
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "cookies.import",
      profileId: "native:Default",
      params: { cookies: [{ url: "https://example.test/", name: "a", value: "b" }] }
    }),
    (err) => err.code === "NATIVE_SESSION_CONFLICT" && /cookies\.import/.test(err.message)
  );
  assert.equal(bridgeCalls.filter((c) => c.method === "extension.reload" || c.method === "cookies.import").length, 0);

  // Unknown sessionId is also rejected
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "cookies.import",
      profileId: "native:Default",
      sessionId: "non-existent",
      params: { cookies: [{ url: "https://example.test/", name: "a", value: "b" }] }
    }),
    (err) => err.code === "NATIVE_SESSION_CONFLICT"
  );

  // Read-only sessionless history & cookies.export still succeed
  const exported = await service.request({
    requestId: randomUUID(),
    method: "cookies.export",
    profileId: "native:Default",
    params: {}
  });
  assert.equal(exported.cookies[0].name, "sid");
  const history = await service.request({
    requestId: randomUUID(),
    method: "history",
    profileId: "native:Default",
    params: {}
  });
  assert.equal(history[0].id, "h1");
});

test("cookies.import leaves Google sign-in out unless asked, and refuses Google-only input instead of reporting success", async (t) => {
  const { service, bridgeCalls } = makeIntegratedService(t);
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s1", params: { tabId: 7 } });
  // Fake values only.
  const google = [
    { domain: ".google.com", name: "SID", value: "fake-g1" },
    { url: "https://accounts.google.com/", name: "__Host-GAPS", value: "fake-g2" },
    { domain: ".youtube.com", name: "LOGIN_INFO", value: "fake-g3" }
  ];
  const others = [
    { domain: ".github.com", name: "user_session", value: "fake-1" },
    { url: "https://example.test/", name: "token", value: "fake-2" }
  ];
  const importCookies = (params) => service.request({
    requestId: randomUUID(), method: "cookies.import", profileId: "native:Default", sessionId: "s1", params
  });
  const sent = () => bridgeCalls.filter((call) => call.method === "cookies.import");
  const namesOf = (cookies) => cookies.map((cookie) => cookie.name);

  // Other sites are untouched and nothing is said about Google.
  const plain = await importCookies({ cookies: others });
  assert.deepEqual(namesOf(sent().at(-1).params.cookies), namesOf(others));
  assert.equal("googleSkipped" in plain, false);

  // Mixed input: Google is left out by default and the result says so.
  const mixed = await importCookies({ cookies: [...google, ...others] });
  assert.deepEqual(namesOf(sent().at(-1).params.cookies), namesOf(others));
  assert.equal(mixed.imported, others.length);
  assert.equal(mixed.googleSkipped, google.length);
  assert.match(mixed.googleNotice, /3 个 Google 账号的登录 Cookie 没有导入，其他照常导入.*可能让来源资料的 Google 被登出.*没有用真实账号验证过.*includeGoogleLogin: true/);

  // Google only: never a silent skip reported as success.
  const before = sent().length;
  await assert.rejects(importCookies({ cookies: google }), (error) =>
    error.code === "NATIVE_GOOGLE_LOGIN_CONFIRMATION_REQUIRED" && error.recovery.actionOutcome === "not-executed" &&
    /全部是 Google 账号的登录，没有导入.*可能.*includeGoogleLogin: true/.test(error.message));
  assert.equal(sent().length, before);

  // An explicit request carries everything.
  const asked = await importCookies({ cookies: [...google, ...others], includeGoogleLogin: true });
  assert.deepEqual(namesOf(sent().at(-1).params.cookies), namesOf([...google, ...others]));
  assert.equal(asked.imported, google.length + others.length);
  assert.equal("googleSkipped" in asked, false);
  const onlyGoogle = await importCookies({ cookies: google, includeGoogleLogin: true });
  assert.equal(onlyGoogle.imported, google.length);
});

test("Fix #5.1: cookies.import requires active agent ownership and extension.reload blocks concurrent active sessions before cleanly reloading sole owner", async (t) => {
  const { service, ext, bridgeCalls } = makeIntegratedService(t);

  // Claim session s1 and s2 concurrently on disjoint tabs
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s1", params: { tabId: 7 } });
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s2", params: { newTab: true } });

  // Active agent-owned session can import cookies
  const imported = await service.request({
    requestId: randomUUID(),
    method: "cookies.import",
    profileId: "native:Default",
    sessionId: "s1",
    params: { cookies: [{ url: "https://example.test/", name: "token", value: "ok" }] }
  });
  assert.equal(imported.imported, 1);

  // Paused / handed-off session CANNOT import cookies
  await service.request({ requestId: randomUUID(), method: "control", profileId: "native:Default", sessionId: "s1", params: { action: "handoff" } });
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "cookies.import",
      profileId: "native:Default",
      sessionId: "s1",
      params: { cookies: [{ url: "https://example.test/", name: "evil", value: "1" }] }
    }),
    (err) => err.code === "NATIVE_USER_IN_CONTROL"
  );

  // extension.reload by s2 is blocked while s1 still holds a session on the same profile
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "extension.reload", profileId: "native:Default", sessionId: "s2" }),
    (err) => err.code === "NATIVE_SESSION_CONFLICT" && /其他活跃任务/.test(err.message)
  );
  assert.equal(bridgeCalls.filter((c) => c.method === "extension.reload").length, 0);

  // Release s1; now s2 is the sole active session on native:Default
  await service.request({ requestId: randomUUID(), method: "control", profileId: "native:Default", sessionId: "s1", params: { action: "release" } });
  const s2Status = (await service.request({ requestId: randomUUID(), method: "status" })).sessions[0];
  const s2CreatedTabId = s2Status.tabId;
  assert.ok(ext.tabs.has(s2CreatedTabId));

  // Temporary installation rejects reload without dropping s2
  ext.chrome.storage.onChanged.emit?.({ profilepilotInstallation: { newValue: { mode: "temporary" } } }, "local");
  await ext.state();
  await service.request({ requestId: randomUUID(), method: "tabs", profileId: "native:Default", sessionId: "s2" });
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "extension.reload", profileId: "native:Default", sessionId: "s2" }),
    /临时安装/
  );
  assert.equal(service.ownsSession("native:Default", "s2"), true);

  // Switch back to persistent installation and reload as sole owner -> releases s2 (closing created tab) and triggers reload
  ext.chrome.storage.onChanged.emit?.({ profilepilotInstallation: { newValue: undefined } }, "local");
  await service.request({ requestId: randomUUID(), method: "tabs", profileId: "native:Default", sessionId: "s2" });
  const reloaded = await service.request({
    requestId: randomUUID(),
    method: "extension.reload",
    profileId: "native:Default",
    sessionId: "s2"
  });
  await ext.flush();
  assert.equal(reloaded.reloading, true);
  assert.equal(service.hasSessions(), false);
  assert.equal(ext.tabs.has(s2CreatedTabId), false, "sole owner created tab should be closed before reload");
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(ext.calls.some((c) => c.method === "runtime.reload"), true);
});

// ============================================================================
// Fix #5.2 & #5.3: Default TTL, sliding renewal, and orphan tab/group cleanup
// ============================================================================
test("Fix #5.2: claim without --ttl assigns DEFAULT_CLAIM_TTL_MS, renews on activity, and auto-reaps crashed sessions", async (t) => {
  let clock = 5_000_000;
  const { service } = makeIntegratedService(t, { now: () => clock });

  const claimed = await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "default-ttl-task",
    params: { tabId: 7 }
  });
  assert.equal(claimed.ttlMs, DEFAULT_CLAIM_TTL_MS);
  assert.equal(claimed.expiresAt, new Date(clock + DEFAULT_CLAIM_TTL_MS).toISOString());

  // Activity halfway through the default TTL slides expiresAt forward for long tasks
  clock += Math.floor(DEFAULT_CLAIM_TTL_MS / 2);
  await service.request({
    requestId: randomUUID(),
    method: "cdp",
    profileId: "native:Default",
    sessionId: "default-ttl-task",
    params: { method: "Runtime.evaluate", params: { expression: "1" } }
  });
  const renewed = (await service.request({ requestId: randomUUID(), method: "status" })).sessions[0];
  assert.equal(renewed.ttlMs, DEFAULT_CLAIM_TTL_MS);
  assert.equal(renewed.expiresAt, new Date(clock + DEFAULT_CLAIM_TTL_MS).toISOString());

  // Still alive past original deadline because activity slid the window
  clock += Math.floor(DEFAULT_CLAIM_TTL_MS * 0.75);
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "rival", params: { tabId: 7 } }),
    (err) => err.code === "NATIVE_SESSION_CONFLICT"
  );

  // Idle past full default TTL -> automatically reaped and rival can claim
  clock += Math.floor(DEFAULT_CLAIM_TTL_MS * 0.3);
  const reclaimed = await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "rival",
    params: { tabId: 7 }
  });
  assert.equal(reclaimed.sessionId, "rival");
  assert.equal(reclaimed.ttlMs, DEFAULT_CLAIM_TTL_MS);
});

test("Fix #5.3: expireSession closes claim --new-tab orphan tabs and dissolves tab groups while preserving borrowed user tabs", async (t) => {
  let clock = 10_000_000;
  const { service, ext } = makeIntegratedService(t, { now: () => clock, defaultClaimTtlMs: 5_000 });

  // Session A creates a brand-new tab via claim --new-tab and opens an extra newTab
  await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "orphan-creator",
    params: { newTab: true }
  });
  await ext.flush();
  const creatorTab1 = (await service.request({ requestId: randomUUID(), method: "status" })).sessions[0].tabId;
  const createdExtra = await service.request({
    requestId: randomUUID(),
    method: "newTab",
    profileId: "native:Default",
    sessionId: "orphan-creator",
    params: { url: "https://example.test/extra" }
  });
  const creatorTab2 = createdExtra.tabId;
  await ext.flush();
  assert.ok(ext.tabs.has(creatorTab1));
  assert.ok(ext.tabs.has(creatorTab2));
  assert.ok(ext.tabs.get(creatorTab1).groupId >= 0);

  // Session B borrows existing user tab 7 (must NOT be closed on expiry, only ungrouped)
  clock += 2_000;
  await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "borrowed-user-tab",
    params: { tabId: 7 }
  });
  await ext.flush();
  assert.ok(ext.tabs.get(7).groupId >= 0);

  // Advance clock so orphan-creator expires (5000ms idle), while borrowed-user-tab is still alive (3000ms idle)
  clock += 3_000;
  const midStatus = await service.request({ requestId: randomUUID(), method: "status" });
  await ext.flush();
  assert.deepEqual(midStatus.sessions.map((s) => s.sessionId), ["borrowed-user-tab"]);
  assert.equal(ext.tabs.has(creatorTab1), false, "claim --new-tab orphan tab must be closed on TTL expiry");
  assert.equal(ext.tabs.has(creatorTab2), false, "session-created newTab must be closed on TTL expiry");
  assert.equal(ext.tabs.has(7), true, "active session's borrowed tab must remain intact");

  // Advance clock so borrowed-user-tab also expires -> user tab 7 stays open and is ungrouped, group dissolved
  clock += 5_000;
  const finalStatus = await service.request({ requestId: randomUUID(), method: "status" });
  await ext.flush();
  assert.deepEqual(finalStatus.sessions, []);
  assert.equal(ext.tabs.has(7), true, "borrowed user tab must NEVER be closed on TTL expiry");
  assert.equal(ext.tabs.get(7).groupId, -1, "borrowed user tab must be ungrouped on TTL expiry");
  assert.equal(ext.groups.size, 0, "empty task tab groups must be dissolved after expiry cleanup");
});

test("Fix #5.3: expireSession is idempotent under concurrency and fault-tolerant when extension release fails", async (t) => {
  let clock = 20_000_000;
  let releaseCalls = 0;
  let releaseGate;
  const releaseStarted = new Promise((resolve) => {
    releaseGate = { resolveStarted: resolve };
  });
  const releaseFinish = new Promise((resolve) => {
    releaseGate.resolveFinish = resolve;
  });

  const state = {
    profileId: "native:Default",
    connected: true,
    ownership: "user",
    ownerSessionId: undefined,
    pausedByBrowser: false,
    taskTabs: true,
    controlGeneration: "gen-0",
    extensionVersion: "0.2.14",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES]
  };
  let failRelease = false;
  const bridge = {
    states: () => [{ ...state }],
    onEvent: () => () => {},
    request: async (_profileId, method, params = {}) => {
      if (method === "claim") {
        state.ownership = "agent";
        state.ownerSessionId = params.sessionId;
        return {};
      }
      if (method === "control" && params.action === "release") {
        releaseCalls++;
        assert.equal(params.closeCreatedTabs, true);
        assert.equal(params.ungroup, true);
        if (failRelease) throw new Error("simulated extension transport error");
        releaseGate.resolveStarted();
        await releaseFinish;
        state.ownership = "user";
        state.ownerSessionId = undefined;
        return { closedTabIds: [20], ungroupedTabIds: [] };
      }
      return {};
    }
  };
  const service = new NativeControlService(bridge, os.tmpdir(), { now: () => clock, defaultClaimTtlMs: 1_000 });
  t.after(() => service.close());

  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "race-1", params: { newTab: true } });
  clock += 1_500;

  // Trigger two concurrent requests right after expiry: release must run only once, and claim waits for cleanup
  const statusReq = service.request({ requestId: randomUUID(), method: "status" });
  await releaseStarted;
  const claimReq = service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "race-2", params: { newTab: true } });
  releaseGate.resolveFinish();
  const [statusResult, claimResult] = await Promise.all([statusReq, claimReq]);
  assert.equal(releaseCalls, 1, "concurrent TTL reaping must be idempotent and call release exactly once");
  assert.equal(claimResult.sessionId, "race-2");
  assert.ok(Array.isArray(statusResult.sessions));

  // Fault-tolerance: even if extension release throws, local lock is still reaped cleanly
  failRelease = true;
  clock += 1_500;
  const afterError = await service.request({ requestId: randomUUID(), method: "status" });
  assert.deepEqual(afterError.sessions, []);
  assert.equal(service.hasSessions(), false);
});

// ============================================================================
// Feat #3.1: macOS true background launch (open -gna), AppleScript escaping, CLI passthrough
// ============================================================================
test("Feat #3.1: shouldLaunchBrowserInBackground and buildMacOpenArgs use open -gna for background/automation and preserve explicit foreground", () => {
  const cleanEnv = {};
  // Normal interactive launch defaults to foreground (-na)
  assert.equal(shouldLaunchBrowserInBackground(["--user-data-dir=/tmp/p", "--no-first-run"], undefined, cleanEnv), false);
  assert.deepEqual(
    buildMacOpenArgs("Google Chrome", ["--user-data-dir=/tmp/p"], undefined, cleanEnv),
    ["-na", "Google Chrome", "--args", "--user-data-dir=/tmp/p"]
  );

  // Explicit background: true -> open -gna
  assert.equal(shouldLaunchBrowserInBackground(["--user-data-dir=/tmp/p"], { background: true }, cleanEnv), true);
  assert.deepEqual(
    buildMacOpenArgs("Google Chrome", ["--user-data-dir=/tmp/p"], { background: true }, cleanEnv),
    ["-gna", "Google Chrome", "--args", "--user-data-dir=/tmp/p"]
  );

  // Automation args default to background (-gna) to avoid stealing foreground focus
  for (const autoArg of [
    "--remote-debugging-port=9222",
    "--remote-debugging-pipe",
    "--headless=new",
    "--enable-unsafe-extension-debugging",
    "--no-startup-window",
    "--disable-blink-features=AutomationControlled"
  ]) {
    assert.equal(shouldLaunchBrowserInBackground(["--no-first-run", autoArg], undefined, cleanEnv), true, autoArg);
    assert.equal(buildMacOpenArgs("Google Chrome", [autoArg], undefined, cleanEnv)[0], "-gna", autoArg);
  }

  // Automation env vars default to background (-gna), while explicit background: false still forces foreground (-na)
  for (const env of [{ CODEX_THREAD_ID: "t1" }, { CLAUDE_CODE_SESSION_ID: "c1" }, { CI: "true" }, { PROFILEPILOT_LAUNCH_BACKGROUND: "1" }]) {
    assert.equal(shouldLaunchBrowserInBackground(["--no-first-run"], undefined, env), true);
    assert.equal(shouldLaunchBrowserInBackground(["--no-first-run"], { background: false }, env), false);
    assert.equal(buildMacOpenArgs("Microsoft Edge", ["--no-first-run"], { background: false }, env)[0], "-na");
  }

  // PROFILEPILOT_LAUNCH_BACKGROUND=0 overrides automation env/args unless options.background is explicitly set
  assert.equal(
    shouldLaunchBrowserInBackground(["--remote-debugging-port=9222"], undefined, { PROFILEPILOT_LAUNCH_BACKGROUND: "0", CI: "true" }),
    false
  );
  assert.equal(
    shouldLaunchBrowserInBackground(["--no-first-run"], { background: true }, { PROFILEPILOT_LAUNCH_BACKGROUND: "0" }),
    true
  );
});

test("Feat #3.1: launchChrome and launchBrowser pass open -gna / -na on macOS and stay compatible on Windows", async (t) => {
  const fsUtil = require("../dist/main/fs-util");
  const portable = require("../dist/main/portable-command");
  const chromeLaunch = require("../dist/main/chrome-launch");

  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  t.after(() => Object.defineProperty(process, "platform", origPlatform));

  const execCalls = [];
  const spawnCalls = [];
  t.mock.method(fsUtil, "execFileAsync", async (cmd, args) => {
    execCalls.push({ cmd, args });
    return { stdout: "", stderr: "" };
  });
  t.mock.method(portable, "spawnPortableCommand", (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    return { once() {}, unref() {} };
  });

  // macOS: launchChrome background vs foreground
  Object.defineProperty(process, "platform", { ...origPlatform, value: "darwin" });
  await chromeLaunch.launchChrome(["--user-data-dir=/tmp/bg"], { background: true, env: {} });
  assert.deepEqual(execCalls.at(-1), {
    cmd: "open",
    args: ["-gna", "Google Chrome", "--args", "--user-data-dir=/tmp/bg"]
  });
  await chromeLaunch.launchChrome(["--user-data-dir=/tmp/fg"], { background: false, env: {} });
  assert.deepEqual(execCalls.at(-1), {
    cmd: "open",
    args: ["-na", "Google Chrome", "--args", "--user-data-dir=/tmp/fg"]
  });

  // macOS: launchBrowser with chrome & explicit background option. This path
  // first checks that Chrome is installed; answer for the app bundle here so
  // the test does not depend on the host (a Windows runner has no /Applications).
  const nodeFs = require("node:fs");
  const hostExistsSync = nodeFs.existsSync;
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  t.mock.method(nodeFs, "existsSync", (candidate) => candidate === macChrome || hostExistsSync(candidate));
  await chromeLaunch.launchBrowser(["--user-data-dir=/tmp/bg2"], "chrome", { background: true, env: {} });
  assert.deepEqual(execCalls.at(-1), {
    cmd: "open",
    args: ["-gna", "Google Chrome", "--args", "--user-data-dir=/tmp/bg2"]
  });

  // Windows: launchChrome / launchBrowser with background option spawns detached binary cleanly (never calls macOS open)
  Object.defineProperty(process, "platform", { ...origPlatform, value: "win32" });
  const beforeExec = execCalls.length;
  await chromeLaunch.launchChrome(["--user-data-dir=C:\\tmp\\win"], {
    background: true,
    env: { CHROME_BINARY: "C:\\Chrome\\chrome.exe" }
  });
  assert.equal(execCalls.length, beforeExec);
  assert.equal(spawnCalls.at(-1).cmd, "C:\\Chrome\\chrome.exe");
  assert.deepEqual(spawnCalls.at(-1).args, ["--user-data-dir=C:\\tmp\\win"]);
});

test("Feat #3.1: toAppleScriptString escapes CR, LF, tab, quotes, and backslashes", () => {
  assert.equal(toAppleScriptString('plain "quote" \\ path'), '"plain \\"quote\\" \\\\ path"');
  assert.equal(toAppleScriptString("line1\nline2\r\nline3\tend"), '"line1\\nline2\\r\\nline3\\tend"');
  const injected = toAppleScriptString('https://a.test/\r\ndo shell script "id"\n');
  assert.equal(injected.includes("\n"), false);
  assert.equal(injected.includes("\r"), false);
  assert.equal(injected, '"https://a.test/\\r\\ndo shell script \\"id\\"\\n"');
});

test("Feat #3.1: profile start CLI supports --background passthrough in any flag position", async () => {
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "isolated:work", "--background"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:work", background: true }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["browser", "profile", "start", "--background", "isolated:work", "--json"]), {
    json: true,
    command: { action: "profile.start", selector: "isolated:work", background: true }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "--cdp", "9227", "--background", "isolated:work"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:work", cdp: true, cdpPort: 9227, background: true }
  });
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:work", "--background", "--background"]), /重复/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:work", "--background=true"]), /用法/);

  const helpOut = makeIo();
  assert.equal(await runProfilePilotCli(["--help"], helpOut.io), 0);
  assert.match(helpOut.stdout, /profile start <名称\|ID> \[--cdp \[端口\]\] \[--background\] \[--json\]/);
});

// ============================================================================
// Feat #3.2: Shared writeScreenshotOutput helper + desktop / gpui / native-control CLIs
// ============================================================================
test("Feat #3.2: writeScreenshotOutput auto-saves with wx, supports data URLs and MIME extensions, and blocks explicit overwrites by default", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-shot-helper-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  assert.equal(screenshotExtensionFromMimeType("image/png"), "png");
  assert.equal(screenshotExtensionFromMimeType("image/jpeg"), "jpg");
  assert.equal(screenshotExtensionFromMimeType("image/webp"), "webp");
  assert.equal(screenshotExtensionFromMimeType(undefined, "jpg"), "jpg");

  // Auto-save with data URL
  const autoRes = await writeScreenshotOutput({
    data: `data:image/png;base64,${PNG_1X1_BASE64}`,
    scope: "gpui",
    homeDir: home
  });
  assert.equal(autoRes.autoSaved, true);
  assert.equal(autoRes.bytes, PNG_1X1_BYTES.length);
  assert.ok(autoRes.path.startsWith(path.join(home, ".profilepilot", "gpui", "artifacts")));
  assert.ok(autoRes.path.endsWith(".png"));
  assert.deepEqual(fs.readFileSync(autoRes.path), PNG_1X1_BYTES);

  // Explicit path succeeds once and rejects second write with EEXIST (wx overwrite guard)
  const explicitPath = path.join(home, "explicit.png");
  const first = await writeScreenshotOutput({ data: PNG_1X1_BASE64, outputPath: explicitPath });
  assert.equal(first.autoSaved, false);
  assert.equal(first.path, explicitPath);
  assert.deepEqual(fs.readFileSync(explicitPath), PNG_1X1_BYTES);

  await assert.rejects(
    writeScreenshotOutput({ data: PNG_1X1_BASE64, outputPath: explicitPath }),
    { code: "EEXIST" }
  );
});

test("Feat #3.2: desktop CLI auto-saves screenshot via shared helper and enforces wx on explicit --output", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-desktop-shot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const request = async () => ({
    ok: true,
    data: { version: "v1", image: { data: PNG_1X1_BASE64, mimeType: "image/png", width: 1, height: 1 } }
  });

  // Auto-save when --output is omitted
  const autoOut = makeIo();
  const autoCode = await runDesktopCli(["screenshot", "--session", "task", "--json"], request, autoOut.io, undefined, home);
  assert.equal(autoCode, 0, autoOut.stderr);
  assert.equal(autoOut.stdout.includes(PNG_1X1_BASE64), false, "base64 must not be printed to stdout");
  const autoParsed = JSON.parse(autoOut.stdout);
  assert.equal(autoParsed.result.image.data, undefined);
  assert.ok(autoParsed.result.image.path.startsWith(path.join(home, ".profilepilot", "desktop", "artifacts")));
  assert.ok(autoParsed.result.image.path.endsWith(".png"));
  assert.deepEqual(fs.readFileSync(autoParsed.result.image.path), PNG_1X1_BYTES);

  // Explicit --output enforces wx (refuses to overwrite existing file)
  const target = path.join(home, "desk.png");
  const out1 = makeIo();
  assert.equal(await runDesktopCli(["screenshot", "--session", "task", "--output", target, "--json"], request, out1.io, undefined, home), 0);
  const out2 = makeIo();
  assert.equal(await runDesktopCli(["screenshot", "--session", "task", "--output", target, "--json"], request, out2.io, undefined, home), 2);
});

test("Feat #3.2: gpui CLI auto-saves PNG screenshots without --output and enforces wx on explicit --output", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-gpui-shot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const request = async () => ({
    ok: true,
    data: {
      result: {
        content: [
          { type: "text", text: "captured" },
          { type: "image", mimeType: "image/png", data: PNG_1X1_BASE64 }
        ]
      }
    }
  });

  // Auto-save without --output strips base64 from stdout and writes PNG to artifacts dir
  const autoOut = makeIo();
  const autoCode = await runGpuiCli(["call", "--session", "task", "--tool", "screenshot", "--json"], request, autoOut.io, undefined, home);
  assert.equal(autoCode, 0, autoOut.stderr);
  assert.equal(autoOut.stdout.includes(PNG_1X1_BASE64), false, "GPUI screenshot base64 must not bloat stdout");
  const parsed = JSON.parse(autoOut.stdout);
  const imageBlock = parsed.result.content.find((b) => b.type === "image");
  assert.equal(imageBlock.data, undefined);
  assert.ok(imageBlock.path.startsWith(path.join(home, ".profilepilot", "gpui", "artifacts")));
  assert.ok(imageBlock.path.endsWith(".png"));
  assert.deepEqual(fs.readFileSync(imageBlock.path), PNG_1X1_BYTES);

  // Explicit --output writes once and refuses overwrite (wx)
  const explicitPath = path.join(home, "gpui.png");
  const out1 = makeIo();
  assert.equal(await runGpuiCli(["call", "--session", "task", "--tool", "screenshot", "--output", explicitPath, "--json"], request, out1.io, undefined, home), 0);
  assert.deepEqual(fs.readFileSync(explicitPath), PNG_1X1_BYTES);
  const out2 = makeIo();
  assert.equal(await runGpuiCli(["call", "--session", "task", "--tool", "screenshot", "--output", explicitPath, "--json"], request, out2.io, undefined, home), 2);
});

test("Feat #3.2: native-control (browser extension) CLI auto-saves screenshot and observe-with-screenshot without dumping base64 to stdout", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ppilot-native-shot-"));
  const cli = path.join(root, "ppilot.cjs");
  fs.writeFileSync(
    cli,
    buildSync({
      entryPoints: [path.resolve("src/main/profilepilot-cli.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      logLevel: "silent"
    }).outputFiles[0].contents
  );
  let reply = () => ({});
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const cmd = JSON.parse(Buffer.concat(chunks));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        ok: true,
        result: req.url === "/native-service"
          ? { service: "browser", version: BROWSER_SERVICE_VERSION, pid: process.pid, root }
          : reply(cmd)
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(
    path.join(root, "native-control.json"),
    JSON.stringify({ version: 1, port: server.address().port, token: "b".repeat(64), pid: process.pid, service: "browser", serviceVersion: BROWSER_SERVICE_VERSION })
  );
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--task-kind", "verification", "browser", "--root", root, ...args], {
      env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "management") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

  // 1) screenshot WITHOUT --output auto-saves PNG into <root>/artifacts/ and strips base64 from stdout
  reply = () => ({ data: PNG_1X1_BASE64, capturedAt: "2026-12-13T00:00:00.000Z", stable: true });
  const shot = await run(["--session", "s1", "screenshot"]);
  assert.equal(shot.code, 0, shot.stderr);
  assert.equal(shot.stdout.includes(PNG_1X1_BASE64), false, "browser screenshot base64 must not be dumped to stdout");
  const shotParsed = JSON.parse(shot.stdout);
  assert.equal(shotParsed.ok, true);
  assert.ok(shotParsed.path.startsWith(path.join(root, "artifacts")));
  assert.ok(shotParsed.path.endsWith(".png"));
  assert.deepEqual(fs.readFileSync(shotParsed.path), PNG_1X1_BYTES);

  // 2) observe with screenshot:true WITHOUT --output also auto-saves PNG and strips screenshotDataUrl
  reply = () => ({
    version: "obs-1",
    snapshot: "Hello",
    screenshotDataUrl: `data:image/png;base64,${PNG_1X1_BASE64}`
  });
  const obs = await run(["--session", "s1", "observe", "--params", '{"screenshot":true}']);
  assert.equal(obs.code, 0, obs.stderr);
  assert.equal(obs.stdout.includes(PNG_1X1_BASE64), false, "observe screenshotDataUrl base64 must not be dumped to stdout");
  const obsParsed = JSON.parse(obs.stdout);
  assert.equal(obsParsed.result.screenshotDataUrl, undefined);
  assert.ok(obsParsed.result.screenshotPath.startsWith(path.join(root, "artifacts")));
  assert.deepEqual(fs.readFileSync(obsParsed.result.screenshotPath), PNG_1X1_BYTES);
});
