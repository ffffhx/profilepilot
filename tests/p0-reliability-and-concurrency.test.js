const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { randomUUID, webcrypto } = require("node:crypto");

const { resolveProfilePilotHome, resolveProfilePilotHomeDir, resolveProfilePilotDataDir } = require("../dist/main/profilepilot-home.js");
const { profilePilotManagementRoot, profilePilotManagementSocketPath } = require("../dist/main/profilepilot-management-protocol.js");
const { defaultDataDir } = require("../dist/main/fs-util.js");
const { browserServiceRoot } = require("../dist/main/browser-service/connection.js");
const {
  nativeControlError,
  nativeFailurePayload,
  createSandboxSocketEpermError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE
} = require("../dist/main/native-control/errors.js");
const { parseControlRecovery } = require("../dist/shared/control-recovery.js");
const { runBrowserCli } = require("../dist/main/browser-cli.js");
const { runProfilePilotCli } = require("../dist/main/profilepilot-cli.js");
const { parseClaimTtlMs } = require("../dist/main/native-control/cli.js");
const { NativeControlService } = require("../dist/main/native-control/service.js");
const { browserReadiness } = require("../dist/main/control-doctor.js");
const { NATIVE_REQUIRED_CAPABILITIES } = require("../dist/main/tasks/native-compatibility.js");

function makeIo() {
  let stdout = "", stderr = "";
  return {
    io: {
      stdout: { write(chunk) { stdout += String(chunk); return true; } },
      stderr: { write(chunk) { stderr += String(chunk); return true; } }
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
    [8, { id: 8, windowId: 1, groupId: -1, url: "https://example.test/b", title: "Tab B", active: false, status: "complete" }],
    [9, { id: 9, windowId: 1, groupId: -1, url: "https://example.test/c", title: "Tab C", active: false, status: "complete" }]
  ]);
  let nextGroup = 100;
  let nextTab = 20;
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const area = {
    get: async key => ({ [key]: storage[key] }),
    set: async value => Object.assign(storage, structuredClone(value)),
    remove: async keys => { for (const key of [].concat(keys)) delete storage[key]; }
  };
  const chrome = {
    tabs: {
      get: async id => {
        if (!tabs.has(id)) throw new Error(`Tab ${id} not found`);
        return { ...tabs.get(id) };
      },
      query: async (q = {}) => [...tabs.values()].filter(t =>
        (q.groupId === undefined || t.groupId === q.groupId) &&
        (q.active === undefined || t.active === q.active)
      ),
      group: async p => {
        const groupId = p.groupId ?? nextGroup++;
        if (!groups.has(groupId)) {
          groups.set(groupId, { id: groupId, windowId: p.createProperties?.windowId ?? 1, color: "grey", title: "", collapsed: false });
        }
        for (const id of [].concat(p.tabIds)) {
          const tab = tabs.get(id);
          const previous = tab.groupId;
          tab.groupId = groupId;
          if (previous >= 0 && previous !== groupId && ![...tabs.values()].some(t => t.groupId === previous)) {
            const removed = groups.get(previous);
            groups.delete(previous);
            if (removed) chrome.tabGroups.onRemoved.emit?.(removed);
          }
        }
        return groupId;
      },
      ungroup: async tabIds => {
        for (const id of [].concat(tabIds)) {
          const tab = tabs.get(id);
          if (!tab) continue;
          const previous = tab.groupId;
          tab.groupId = -1;
          if (previous >= 0 && ![...tabs.values()].some(t => t.groupId === previous)) {
            const removed = groups.get(previous);
            groups.delete(previous);
            if (removed) chrome.tabGroups.onRemoved.emit?.(removed);
          }
        }
      },
      create: async p => {
        const tab = { id: nextTab++, windowId: 1, groupId: -1, status: "complete", active: Boolean(p.active), url: p.url || "about:blank", title: p.url || "New Tab" };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      remove: async id => {
        const tab = tabs.get(id);
        if (!tab) return;
        const previous = tab.groupId;
        tabs.delete(id);
        if (previous >= 0 && ![...tabs.values()].some(t => t.groupId === previous)) {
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
      get: async id => {
        if (!groups.has(id)) throw new Error("missing group");
        return { ...groups.get(id) };
      },
      query: async () => [...groups.values()].map(g => ({ ...g })),
      update: async (id, patch) => {
        Object.assign(groups.get(id), patch);
        return { ...groups.get(id) };
      },
      onRemoved: event()
    },
    windows: { update: async () => ({}) },
    scripting: { executeScript: async () => [] },
    runtime: {
      id: "fixture",
      getURL: file => `chrome-extension://fixture/${file}`,
      getManifest: () => ({ version: "0.2.20" }),
      onMessage: event(),
      onInstalled: event(),
      onStartup: event()
    },
    storage: { local: area, session: area, onChanged: event() },
    alarms: { create: async () => {}, onAlarm: event() },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (target, method) => ({ tabId: target.tabId, method }),
      onEvent: event(),
      onDetach: event()
    }
  };
  const context = vm.createContext({
    chrome,
    URL,
    crypto: webcrypto,
    WebSocket: { OPEN: 1 },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../extensions/profilepilot/background.js"), "utf8") + `
      globalThis.api = {
        handle,
        state,
        flush: () => syncTaskGroups(),
        configure: () => { config = { profileId: 'native:Default' }; authenticated = true; socket = { readyState: 1, send: () => {} }; }
      };
    `,
    context
  );
  context.api.configure();
  return { ...context.api, chrome, tabs, groups };
}

function makeIntegratedService(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-p0-service-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ext = makeExtensionHarness();
  let listener;
  let currentState = {
    profileId: "native:Default",
    connected: true,
    taskTabs: true,
    extensionVersion: "0.2.20",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "cookies", "dialogs", "multiSession"],
    ownership: "user",
    pausedByBrowser: false,
    controlGeneration: "init:0",
    sessions: []
  };
  const syncState = async () => {
    const s = await ext.state();
    currentState = {
      ...s,
      profileId: "native:Default",
      connected: true,
      ownerSessionId: s.sessionId
    };
    listener?.({ type: "state", profileId: "native:Default", state: currentState });
  };
  const bridge = {
    states: () => [currentState],
    onEvent: fn => { listener = fn; return () => { listener = undefined; }; },
    request: async (_profileId, method, params = {}) => {
      if (options.onRequest) await options.onRequest(method, params);
      const raw = await ext.handle(method, params);
      const result = raw === undefined ? undefined : JSON.parse(JSON.stringify(raw));
      await syncState();
      return result;
    }
  };
  const service = new NativeControlService(bridge, root, { now: options.now });
  t.after(() => service.close());
  return { service, ext, bridge, syncState, getState: () => currentState };
}

// ============================================================================
// P0-1: PROFILEPILOT_HOME & real UID home fallback when $HOME is overridden
// ============================================================================
test("P0-1: resolveProfilePilotHome prioritizes PROFILEPILOT_HOME and falls back to real UID home when $HOME lacks .profilepilot", () => {
  // Resolved up front: on Windows the resolver turns these into drive-qualified
  // paths, and the fake filesystem below must be keyed the same way.
  const fakeHome = path.resolve("/tmp/fake-agy-home");
  const realHome = path.resolve("/Users/real-owner");
  const existing = new Set([path.join(realHome, ".profilepilot")]);
  const exists = target => existing.has(target);

  // 1. Overridden $HOME without .profilepilot falls back to real UID home
  const fallback = resolveProfilePilotHome({
    env: { HOME: fakeHome },
    platform: "darwin",
    systemHomeDir: () => realHome,
    exists
  });
  assert.equal(fallback.homeDir, realHome);
  assert.equal(fallback.profilePilotDir, path.join(realHome, ".profilepilot"));
  assert.equal(fallback.source, "passwd-fallback");

  // 2. PROFILEPILOT_HOME pointing to a home dir overrides everything
  const envHomeOverride = resolveProfilePilotHome({
    env: { HOME: fakeHome, PROFILEPILOT_HOME: "/custom/pp-root" },
    platform: "darwin",
    systemHomeDir: () => realHome,
    exists
  });
  assert.equal(envHomeOverride.homeDir, path.resolve("/custom/pp-root"));
  assert.equal(envHomeOverride.profilePilotDir, path.join(path.resolve("/custom/pp-root"), ".profilepilot"));
  assert.equal(envHomeOverride.source, "env");

  // 3. PROFILEPILOT_HOME pointing directly to a .profilepilot dir is normalized
  const envDotDirOverride = resolveProfilePilotHome({
    env: { HOME: fakeHome, PROFILEPILOT_HOME: "/custom/pp-root/.profilepilot" },
    platform: "darwin",
    systemHomeDir: () => realHome,
    exists
  });
  assert.equal(envDotDirOverride.homeDir, path.resolve("/custom/pp-root"));
  assert.equal(envDotDirOverride.profilePilotDir, path.resolve("/custom/pp-root/.profilepilot"));
  assert.equal(envDotDirOverride.source, "env");

  // 4. When $HOME already has .profilepilot, keep $HOME
  existing.add(path.join(fakeHome, ".profilepilot"));
  const direct = resolveProfilePilotHome({
    env: { HOME: fakeHome },
    platform: "darwin",
    systemHomeDir: () => realHome,
    exists
  });
  assert.equal(direct.homeDir, path.resolve(fakeHome));
  assert.equal(direct.source, "home");

  // 5. Explicit homeDir preserves isolated test roots when PROFILEPILOT_HOME is unset
  const explicit = resolveProfilePilotHome({
    homeDir: "/tmp/isolated-test-home",
    env: { HOME: fakeHome },
    platform: "darwin",
    systemHomeDir: () => realHome,
    exists
  });
  assert.equal(explicit.homeDir, path.resolve("/tmp/isolated-test-home"));
  assert.equal(explicit.source, "explicit");
});

test("P0-1: management socket, data dir, and browser service root honor PROFILEPILOT_HOME", () => {
  const customRoot = path.join(os.tmpdir(), "pp-custom-home-test");
  const env = { HOME: "/tmp/nonexistent-fake-home", PROFILEPILOT_HOME: customRoot };
  assert.equal(resolveProfilePilotHomeDir(undefined, env), path.resolve(customRoot));
  assert.equal(resolveProfilePilotDataDir(undefined, env), path.join(path.resolve(customRoot), ".profilepilot"));
  assert.equal(profilePilotManagementRoot(undefined, env), path.join(path.resolve(customRoot), ".profilepilot", "management"));
  if (process.platform !== "win32") {
    assert.equal(profilePilotManagementSocketPath(undefined, env), path.join(path.resolve(customRoot), ".profilepilot", "management", "control.sock"));
  }
  if (process.platform === "darwin") {
    assert.equal(defaultDataDir(env), path.join(path.resolve(customRoot), "Library", "Application Support", "ProfilePilot"));
    assert.equal(browserServiceRoot(env), path.join(path.resolve(customRoot), "Library", "Application Support", "ProfilePilot", "browser-tasks"));
  }
});

test("P0-1: symlinked .profilepilot inside a deep agent profile HOME canonicalizes to the real host home", t => {
  if (process.platform === "win32") return;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pp-symlink-home-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const realHome = path.join(base, "real-home");
  const deepAgentHome = path.join(base, "nested", "antigravity-profiles", "ultra", "home");
  fs.mkdirSync(path.join(realHome, ".profilepilot", "management"), { recursive: true });
  fs.writeFileSync(path.join(realHome, ".profilepilot", "management", "secret"), "test-secret\n");
  fs.mkdirSync(deepAgentHome, { recursive: true });
  fs.symlinkSync(path.join(realHome, ".profilepilot"), path.join(deepAgentHome, ".profilepilot"));

  const resolved = resolveProfilePilotHome({ env: { HOME: deepAgentHome }, platform: process.platform });
  assert.equal(resolved.homeDir, realHome);
  assert.equal(resolved.profilePilotDir, path.join(realHome, ".profilepilot"));
  assert.equal(
    profilePilotManagementSocketPath(undefined, { HOME: deepAgentHome }),
    path.join(realHome, ".profilepilot", "management", "control.sock")
  );
});

// ============================================================================
// P0-2: SANDBOX_SOCKET_EPERM precise error code on EPERM / EACCES
// ============================================================================
test("P0-2: EPERM and EACCES map to SANDBOX_SOCKET_EPERM with exitCode 69, retryable:false, actionOutcome:not-executed and clear nextStep", () => {
  for (const errno of ["EPERM", "EACCES"]) {
    const raw = Object.assign(new Error(`connect ${errno} 127.0.0.1:60256`), { code: errno, syscall: "connect" });
    const parsed = nativeControlError(raw);
    assert.equal(parsed.code, SANDBOX_SOCKET_EPERM_CODE);
    assert.equal(parsed.exitCode, SANDBOX_SOCKET_EPERM_EXIT_CODE);
    assert.equal(parsed.retryable, false);
    assert.equal(parsed.actionOutcome, "not-executed");
    assert.match(parsed.nextStep, /sandbox/i);
    assert.match(parsed.nextStep, /stop retrying/i);
    assert.equal(parsed.recovery.cause, "SANDBOX_SOCKET_EPERM");
    assert.equal(parsed.recovery.actionOutcome, "not-executed");
    assert.equal(parsed.recovery.nextStep, "run-outside-sandbox");
    assert.ok(parseControlRecovery(parsed.recovery), "recovery must pass strict ControlRecovery schema validation");

    const payload = nativeFailurePayload(raw);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "SANDBOX_SOCKET_EPERM");
    assert.equal(payload.retryable, false);
    assert.equal(payload.actionOutcome, "not-executed");
    assert.equal(payload.nextStep, parsed.nextStep);
  }

  // Wrapped message without errno code still classifies cleanly
  const wrappedText = new Error("本地浏览器连接失败：connect EPERM 127.0.0.1:60256");
  assert.equal(nativeControlError(wrappedText).code, "SANDBOX_SOCKET_EPERM");
  assert.equal(nativeControlError(wrappedText).exitCode, 69);
});

test("P0-2: browser CLI and management CLI emit SANDBOX_SOCKET_EPERM and exit 69 on EPERM/EACCES", async () => {
  // Browser extension route
  const browserOut = makeIo();
  const browserExit = await runBrowserCli(["status", "--json"], browserOut.io, process.env, {
    extension: async () => {
      throw Object.assign(new Error("connect EPERM 127.0.0.1:60256"), { code: "EPERM" });
    }
  });
  assert.equal(browserExit, 69);
  const browserJson = JSON.parse(browserOut.stderr.trim());
  assert.equal(browserJson.ok, false);
  assert.equal(browserJson.code, "SANDBOX_SOCKET_EPERM");
  assert.equal(browserJson.retryable, false);
  assert.equal(browserJson.actionOutcome, "not-executed");
  assert.match(browserJson.nextStep, /sandbox/i);

  // Management route (control.sock EACCES)
  const mgmtOut = makeIo();
  const mgmtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pp-eperm-mgmt-"));
  const origConnect = require("node:net").createConnection;
  try {
    fs.writeFileSync(path.join(mgmtRoot, "secret"), "test-secret");
    const mgmtExit = await runProfilePilotCli(["status", "--json"], mgmtOut.io, {
      env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: mgmtRoot },
      homeDir: mgmtRoot
    });
    // Without mocking socket, missing control.sock yields ENOENT -> PROFILEPILOT_APP_NOT_RUNNING (69).
    // Now verify createSandboxSocketEpermError path via socket error interception:
    assert.equal(mgmtExit, 69);

    const epermOut = makeIo();
    require("node:net").createConnection = () => {
      const { EventEmitter } = require("node:events");
      const fake = new EventEmitter();
      fake.setEncoding = () => {};
      fake.setTimeout = () => {};
      fake.destroy = () => {};
      setImmediate(() => fake.emit("error", Object.assign(new Error("connect EACCES control.sock"), { code: "EACCES" })));
      return fake;
    };
    const epermExit = await runProfilePilotCli(["status", "--json"], epermOut.io, {
      env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: mgmtRoot },
      homeDir: mgmtRoot
    });
    assert.equal(epermExit, 69);
    const epermJson = JSON.parse(epermOut.stderr.trim());
    assert.equal(epermJson.ok, false);
    assert.equal(epermJson.code, "SANDBOX_SOCKET_EPERM");
    assert.equal(epermJson.retryable, false);
    assert.equal(epermJson.actionOutcome, "not-executed");
    assert.match(epermJson.nextStep, /sandbox/i);
    assert.equal(epermJson.error.code, "SANDBOX_SOCKET_EPERM");
    assert.equal(epermJson.error.retryable, false);
    assert.equal(epermJson.error.actionOutcome, "not-executed");
  } finally {
    require("node:net").createConnection = origConnect;
    fs.rmSync(mgmtRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// P0-3: closeTab, complete --close-created-tabs/--ungroup, tabs cleanup, claim --ttl
// ============================================================================
test("P0-3: CLI schema, help, and TTL parser expose closeTab, tabs cleanup, complete cleanup flags, and claim --ttl", async () => {
  // TTL parser
  assert.equal(parseClaimTtlMs("300"), 300_000);
  assert.equal(parseClaimTtlMs("45s"), 45_000);
  assert.equal(parseClaimTtlMs("5m"), 300_000);
  assert.equal(parseClaimTtlMs("1h"), 3_600_000);
  assert.equal(parseClaimTtlMs("500ms"), 500);
  assert.throws(() => parseClaimTtlMs("0"), /--ttl/);
  assert.throws(() => parseClaimTtlMs("-10s"), /--ttl/);
  assert.throws(() => parseClaimTtlMs("abc"), /--ttl/);
  assert.throws(() => parseClaimTtlMs("25h"), /--ttl/);

  // Schema checks
  for (const cmd of ["closeTab", "tabs.cleanup", "claim", "complete", "release", "tabs"]) {
    const out = makeIo();
    const code = await runBrowserCli(["--connection", "extension", "schema", cmd, "--json"], out.io);
    assert.equal(code, 0);
    const parsed = JSON.parse(out.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.result.command, cmd);
    assert.ok(parsed.result.operation.usage);
  }

  // Help includes new options/commands
  const helpOut = makeIo();
  const helpCode = await runBrowserCli(["--connection", "extension", "--help"], helpOut.io);
  assert.equal(helpCode, 0);
  assert.match(helpOut.stdout, /closeTab --tab ID/);
  assert.match(helpOut.stdout, /tabs cleanup \[--close-created-tabs\] \[--ungroup\]/);
  assert.match(helpOut.stdout, /--ttl DURATION/);
  assert.match(helpOut.stdout, /complete \[--close-created-tabs\] \[--ungroup\]/);
});

test("P0-3: closeTab, complete --close-created-tabs/--ungroup, tabs cleanup, and auto-collapse work end-to-end", async t => {
  const { service, ext } = makeIntegratedService(t);

  // Claim borrowed tab 7, create tab 20, close tab 20 via closeTab
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s1", params: { tabId: 7 } });
  const created = await service.request({ requestId: randomUUID(), method: "newTab", profileId: "native:Default", sessionId: "s1", params: { url: "https://example.test/temp1" } });
  assert.equal(created.tabId, 20);
  assert.ok(ext.tabs.has(20));

  const closed = await service.request({ requestId: randomUUID(), method: "closeTab", profileId: "native:Default", sessionId: "s1", params: { tabId: 20 } });
  assert.equal(closed.closed, true);
  assert.equal(closed.tabId, 20);
  assert.equal(ext.tabs.has(20), false);

  // Create another temp tab 21, then complete --close-created-tabs -> tab 21 closed, borrowed tab 7 kept
  const created2 = await service.request({ requestId: randomUUID(), method: "newTab", profileId: "native:Default", sessionId: "s1", params: { url: "https://example.test/temp2" } });
  assert.equal(created2.tabId, 21);
  await ext.flush();

  const completed = await service.request({
    requestId: randomUUID(),
    method: "control",
    profileId: "native:Default",
    sessionId: "s1",
    params: { action: "complete", closeCreatedTabs: true }
  });
  await ext.flush();
  assert.deepEqual(completed.closedTabIds, [21]);
  assert.equal(ext.tabs.has(21), false, "created tab must be closed by --close-created-tabs");
  assert.equal(ext.tabs.has(7), true, "borrowed user tab must remain open");
  assert.equal(ext.tabs.get(7).groupId, -1, "borrowed user tab must be ungrouped on completion");

  // Session s2 creates a new tab (22) and completes with --ungroup -> tab stays open and ungrouped
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s2", params: { newTab: true } });
  await ext.flush();
  const s2Tab = (await service.request({ requestId: randomUUID(), method: "status" })).sessions[0].tabId;
  assert.ok(ext.tabs.get(s2Tab).groupId >= 0);
  const completedUngroup = await service.request({
    requestId: randomUUID(),
    method: "control",
    profileId: "native:Default",
    sessionId: "s2",
    params: { action: "complete", ungroup: true }
  });
  await ext.flush();
  assert.deepEqual(completedUngroup.ungroupedTabIds, [s2Tab]);
  assert.equal(ext.tabs.has(s2Tab), true);
  assert.equal(ext.tabs.get(s2Tab).groupId, -1);

  // Orphan cleanup: s3 leaves a finished created tab (23) in a completed group while s4 is actively running on tab 24
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s3", params: { newTab: true } });
  await ext.flush();
  const s3Tab = (await service.request({ requestId: randomUUID(), method: "status" })).sessions[0].tabId;
  await service.request({ requestId: randomUUID(), method: "control", profileId: "native:Default", sessionId: "s3", params: { action: "complete" } });
  await ext.flush();
  assert.ok(ext.tabs.get(s3Tab).groupId >= 0, "orphan completed tab should be grouped before cleanup");

  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "s4", params: { newTab: true } });
  await ext.flush();
  const s4Tab = (await service.request({ requestId: randomUUID(), method: "status" })).sessions.find(s => s.sessionId === "s4").tabId;

  const cleaned = await service.request({
    requestId: randomUUID(),
    method: "tabs.cleanup",
    profileId: "native:Default",
    params: { closeCreatedTabs: true }
  });
  await ext.flush();
  assert.ok(cleaned.closedTabIds.includes(s3Tab), "orphan finished created tab should be closed");
  assert.equal(ext.tabs.has(s3Tab), false);
  assert.equal(ext.tabs.has(s4Tab), true, "active session tab must never be touched by tabs cleanup");

  await service.request({ requestId: randomUUID(), method: "control", profileId: "native:Default", sessionId: "s4", params: { action: "complete", closeCreatedTabs: true } });

  // Auto-collapse when >= 6 completed tabs accumulate with no active session
  for (let i = 0; i < 6; i++) {
    const sid = `auto-collapse-${i}`;
    await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: sid, params: { newTab: true } });
    await ext.flush();
    await service.request({ requestId: randomUUID(), method: "control", profileId: "native:Default", sessionId: sid, params: { action: "complete" } });
    await ext.flush();
  }
  const completedGroup = [...ext.groups.values()].find(g => /已完成 6/.test(g.title));
  assert.ok(completedGroup, "expected a completed group with 6 tabs");
  assert.equal(completedGroup.collapsed, true, "completed group with >= 6 tabs should auto-collapse");
});

test("P0-3: claim --ttl automatically reaps idle sessions and frees the tab for subsequent sessions", async t => {
  let clock = 1_000_000;
  const { service } = makeIntegratedService(t, { now: () => clock });

  const claimed = await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "ttl-owner",
    params: { tabId: 7, ttlMs: 5_000 }
  });
  assert.equal(claimed.ttlMs, 5_000);
  assert.ok(claimed.expiresAt);

  // Activity at t+3000 refreshes idle window
  clock += 3_000;
  await service.request({
    requestId: randomUUID(),
    method: "cdp",
    profileId: "native:Default",
    sessionId: "ttl-owner",
    params: { method: "Runtime.evaluate", params: { expression: "1+1" } }
  });

  // At t+6000 (only 3000ms idle since last activity), lock is still held
  clock += 3_000;
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "ttl-challenger", params: { tabId: 7 } }),
    err => err.code === "NATIVE_SESSION_CONFLICT"
  );

  // Advance 5000ms past last activity -> idle TTL expires and reaps ttl-owner automatically
  clock += 5_000;
  const reclaimed = await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "ttl-challenger",
    params: { tabId: 7 }
  });
  assert.equal(reclaimed.sessionId, "ttl-challenger");
  const status = await service.request({ requestId: randomUUID(), method: "status" });
  assert.deepEqual(status.sessions.map(s => s.sessionId), ["ttl-challenger"]);
});

test("P0-3: claim --ttl real timer reaps idle session automatically without waiting for another request", async t => {
  const { service } = makeIntegratedService(t);
  await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "short-ttl",
    params: { tabId: 8, ttlMs: 40 }
  });
  assert.equal(service.hasSessions(), true);
  const deadline = Date.now() + 1_500;
  while (service.hasSessions() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(service.hasSessions(), false, "idle session with 40ms TTL must be auto-reaped by timer");
});

// ============================================================================
// P0-4: Lock-free read-only commands + Tab / Tab Group concurrent isolation
// ============================================================================
test("P0-4: tabs, status, and doctor stay lock-free while another session holds a tab or is in user takeover", async t => {
  const { service } = makeIntegratedService(t);

  await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "session-a",
    params: { tabId: 7, task: "Task A" }
  });

  // Session B calling tabs WITH its own unclaimed --session MUST succeed (no NATIVE_SESSION_CONFLICT)
  const tabsForB = await service.request({
    requestId: randomUUID(),
    method: "tabs",
    profileId: "native:Default",
    sessionId: "session-b"
  });
  assert.ok(Array.isArray(tabsForB));
  assert.equal(tabsForB.find(tab => tab.id === "7").ownerSessionId, "session-a");
  assert.equal(tabsForB.find(tab => tab.id === "8").ownerSessionId, null);

  // Status & browserReadiness (doctor) stay lock-free and report readyToClaim: true for Session B
  const status = await service.request({ requestId: randomUUID(), method: "status", sessionId: "session-b" });
  assert.equal(status.sessions.length, 1);
  const readiness = browserReadiness(status, "0.2.20", "native:Default", "session-b")[0];
  assert.equal(readiness.readyToClaim, true);
  assert.equal(readiness.multiSession, true);

  // Even after Session A hands off to user (NATIVE_USER_IN_CONTROL), read-only tabs/status remain lock-free
  await service.request({
    requestId: randomUUID(),
    method: "control",
    profileId: "native:Default",
    sessionId: "session-a",
    params: { action: "handoff" }
  });
  const tabsDuringTakeover = await service.request({
    requestId: randomUUID(),
    method: "tabs",
    profileId: "native:Default",
    sessionId: "session-b"
  });
  assert.ok(tabsDuringTakeover.length >= 3);
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "cdp",
      profileId: "native:Default",
      sessionId: "session-a",
      params: { method: "Runtime.evaluate", params: { expression: "1" } }
    }),
    err => err.code === "NATIVE_USER_IN_CONTROL"
  );
});

test("P0-4: two independent sessions concurrently operate different tabs while same-tab contention is strictly protected", async t => {
  let releaseSlowClaim;
  const slowClaimGate = new Promise(resolve => { releaseSlowClaim = resolve; });
  let slowClaimActive = false;

  const { service } = makeIntegratedService(t, {
    onRequest: async (method, params) => {
      if (method === "claim" && params.sessionId === "race-a") {
        slowClaimActive = true;
        await slowClaimGate;
      }
    }
  });

  // 1. Concurrent claim race on the SAME tab 7 -> second is rejected synchronously before extension round-trip
  const raceA = service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "race-a", params: { tabId: 7 } });
  assert.equal(slowClaimActive, true);
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "race-b", params: { tabId: 7 } }),
    err => err.code === "NATIVE_SESSION_CONFLICT"
  );
  releaseSlowClaim();
  await raceA;

  // 2. Independent session B claims tab 8 concurrently and both execute CDP on their own tabs
  await service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "worker-b", params: { tabId: 8 } });
  const [resA, resB] = await Promise.all([
    service.request({ requestId: randomUUID(), method: "cdp", profileId: "native:Default", sessionId: "race-a", params: { method: "Runtime.evaluate", params: { expression: "'a'" } } }),
    service.request({ requestId: randomUUID(), method: "cdp", profileId: "native:Default", sessionId: "worker-b", params: { method: "Runtime.evaluate", params: { expression: "'b'" } } })
  ]);
  assert.equal(resA.tabId, 7);
  assert.equal(resB.tabId, 8);

  // 3. Session B cannot switch to or close Session A's tab 7
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "switch", profileId: "native:Default", sessionId: "worker-b", params: { tabId: 7 } }),
    err => err.code === "NATIVE_SESSION_CONFLICT"
  );
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "closeTab", profileId: "native:Default", sessionId: "worker-b", params: { tabId: 7 } }),
    /未授权/
  );
});
