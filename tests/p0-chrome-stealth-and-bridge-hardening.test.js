const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const { randomUUID, webcrypto } = require("node:crypto");

const { loadCli } = require("./cli-test-build.cjs");
const { sanitizeGatewayChromeLaunchArgs } = require("../dist/main/chrome-launch.js");
const { executeProfilePilotManagementCommand } = require("../dist/main/profilepilot-management-server.js");
const { formatProfileCliSuccess } = require("../dist/main/profile-cli-format.js");
const { isHighRiskOAuthUrl, browserOAuthRoutingHint, browserRouting } = require("../dist/main/control-routing.js");
const { inspectNativeDevToolsActivePort } = require("../dist/main/native-control/devtools-port-diagnostics.js");
const { createBrowserDoctor } = require("../dist/main/control-doctor.js");
const { NativeExtensionUi } = require("../dist/main/native-control/extension-ui.js");
const { NativeControlService } = require("../dist/main/native-control/service.js");
const { nativeControlError } = require("../dist/main/native-control/errors.js");
const { NativeBrowserBridge } = require("../dist/main/tasks/native-bridge.js");
const { BrowserServiceHost } = require("../dist/main/browser-service/host.js");
const { NATIVE_REQUIRED_CAPABILITIES } = require("../dist/main/tasks/native-compatibility.js");

const nativeControlSource = fs.readFileSync("tests/native-control.test.js", "utf8");
const workerSource = nativeControlSource.slice(
  nativeControlSource.indexOf("async function worker()"),
  nativeControlSource.indexOf("test('full-access")
);
const createWorker = new Function("fs", "vm", `${workerSource}; return worker;`)(fs, vm);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// 1. Clean Gateway Launch Flags & Subtractive Hygiene
// ============================================================================

test("sanitizeGatewayChromeLaunchArgs removes detectable anti-feature flags and suppresses AutomationControlled by default", () => {
  const input = [
    "--user-data-dir=/tmp/pp-clean",
    "--no-first-run",
    "--remote-debugging-port=9222",
    "--remote-debugging-port",
    "9223",
    "--disable-popup-blocking",
    "--disable-ipc-flooding-protection",
    "--enable-automation",
    "--disable-features=ThirdPartyStoragePartitioning",
    "--disable-features=AutoDeElevate,ThirdPartyStoragePartitioning,CalculateNativeWinOcclusion"
  ];

  const cleaned = sanitizeGatewayChromeLaunchArgs(input, { env: {} });
  assert.ok(cleaned.includes("--user-data-dir=/tmp/pp-clean"));
  assert.ok(cleaned.includes("--no-first-run"));
  assert.ok(cleaned.includes("--disable-blink-features=AutomationControlled"));
  assert.equal(cleaned.includes("--disable-popup-blocking"), false);
  assert.equal(cleaned.includes("--disable-ipc-flooding-protection"), false);
  assert.equal(cleaned.includes("--enable-automation"), false);
  assert.equal(cleaned.some((arg) => arg.startsWith("--remote-debugging-port")), false);
  assert.equal(cleaned.some((arg) => arg.includes("ThirdPartyStoragePartitioning")), false);
  assert.ok(cleaned.includes("--disable-features=AutoDeElevate,CalculateNativeWinOcclusion"));

  // Explicit opt-out via option or env preserves raw Chromium AutomationControlled behavior
  const optOutOption = sanitizeGatewayChromeLaunchArgs(["--no-first-run"], {
    suppressAutomationControlled: false,
    env: {}
  });
  assert.equal(optOutOption.includes("--disable-blink-features=AutomationControlled"), false);

  const optOutEnv = sanitizeGatewayChromeLaunchArgs(["--no-first-run"], {
    env: { PROFILEPILOT_GATEWAY_KEEP_AUTOMATION_CONTROLLED: "1" }
  });
  assert.equal(optOutEnv.includes("--disable-blink-features=AutomationControlled"), false);
});

test("overlay verification scripts do not pass detectable --disable-popup-blocking", () => {
  for (const file of [
    "scripts/e2e-overlay-smoke.mjs",
    "scripts/e2e-overlay-stress.mjs",
    "scripts/overlay-doctor.mjs",
    "scripts/bench-overlay.mjs"
  ]) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(content.includes("--disable-popup-blocking"), false, `${file} must not pass --disable-popup-blocking`);
  }
});

// ============================================================================
// 2. DBSC/ABE Transparency & High-Risk OAuth/Google Routing Hints
// ============================================================================

test("profile clone, import, and sync expose dbscWarning, abeLimited, and oauthRoutingHint across platforms", async () => {
  const profiles = [
    {
      id: "native:Default",
      name: "Default",
      source: "native",
      dirName: "Default",
      path: "/tmp/chrome/Default",
      userDataDir: "/tmp/chrome",
      profileDataPath: "/tmp/chrome/Default",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastLaunchedAt: null,
      userName: null,
      isDefault: true,
      deletable: false,
      running: false,
      windowActivation: "not_running",
      pids: [],
      cdpPort: null,
      cdpUrl: null,
      fixedCdpPort: null,
      bifrostProxy: null,
      upstreamProxy: null,
      directConnection: false,
      listeningPorts: [],
      pinnedToMini: false,
      quickLaunchShortcut: null,
      clonedFromProfileId: null,
      clonedFromName: null,
      cloneCount: 0,
      projectTag: null,
      agentAccessDisabled: false,
      hideAutomation: false,
      cdpClients: [],
      gatewayControl: null,
      agentBrowserOccupancy: null,
      livePrimaryUrl: null,
      liveTabCount: null,
      cdpContention: null,
      agentActivity: null
    },
    {
      id: "isolated:alpha",
      name: "Alpha",
      source: "isolated",
      dirName: "alpha",
      path: "/tmp/profiles/alpha",
      userDataDir: "/tmp/profiles/alpha",
      profileDataPath: "/tmp/profiles/alpha/Default",
      createdAt: "2026-01-01T00:00:00.000Z",
      lastLaunchedAt: null,
      userName: null,
      isDefault: false,
      deletable: true,
      running: false,
      windowActivation: "not_running",
      pids: [],
      cdpPort: null,
      cdpUrl: null,
      fixedCdpPort: 9223,
      bifrostProxy: null,
      upstreamProxy: null,
      directConnection: false,
      listeningPorts: [],
      pinnedToMini: false,
      quickLaunchShortcut: null,
      clonedFromProfileId: null,
      clonedFromName: null,
      cloneCount: 0,
      projectTag: null,
      agentAccessDisabled: false,
      hideAutomation: false,
      cdpClients: [],
      gatewayControl: null,
      agentBrowserOccupancy: null,
      livePrimaryUrl: null,
      liveTabCount: null,
      cdpContention: null,
      agentActivity: null
    }
  ];

  const fakeManager = {
    async getState() { return { profiles }; },
    async setDefaultProfile() {},
    async createProfile() { throw new Error("unused"); },
    async renameProfile() {},
    async configureProfileBrowser() {},
    async launchProfile() {},
    async launchProfileWithCdp() {},
    async closeProfile() {},
    async deleteProfile() { throw new Error("unused"); },
    async inspectAccountSyncDiff() {
      return {
        summary: { changedCount: 1, sameCount: 0, sourceMissingCount: 0, targetMissingCount: 0, syncableCount: 1 },
        items: [{ label: "Cookies", relativePath: "Network/Cookies", status: "changed", reason: "updated" }]
      };
    }
  };

  const ctxMac = {
    profileManager: fakeManager,
    platform: "darwin",
    getNativeBrowserStates: () => [{ profileId: "native:Default", connected: true, ownership: "user" }]
  };
  const ctxWin = {
    profileManager: fakeManager,
    platform: "win32",
    getNativeBrowserStates: () => [{ profileId: "native:Default", connected: false, ownership: "user" }]
  };

  for (const [label, command] of [
    ["clone", { action: "profile.clone", source: "native:Default", dryRun: true }],
    ["import", { action: "profile.import", source: "native:Default", dryRun: true }],
    ["sync", { action: "profile.sync", source: "native:Default", target: "isolated:alpha", dryRun: true }]
  ]) {
    const macRes = await executeProfilePilotManagementCommand(command, ctxMac);
    assert.equal(macRes.abeLimited, false, `${label} macOS abeLimited should be false (DBSC applies, not Windows ABE)`);
    assert.match(macRes.dbscWarning, /DBSC/i);
    assert.match(macRes.dbscWarning, /native:Default/);
    assert.equal(macRes.oauthRoutingHint.recommendedProfile, "native:Default");
    assert.equal(macRes.oauthRoutingHint.recommendedConnection, "extension");
    assert.equal(macRes.oauthRoutingHint.nativeDefaultConnected, true);
    assert.equal(macRes.sync_status.recommended_profile, "native:Default");

    const winRes = await executeProfilePilotManagementCommand(command, ctxWin);
    assert.equal(winRes.abeLimited, true, `${label} Windows abeLimited should be true`);
    assert.match(winRes.dbscWarning, /ABE/i);
    assert.equal(winRes.oauthRoutingHint.nativeDefaultConnected, false);

    const formatted = formatProfileCliSuccess({ ok: true, id: "1", version: 1, data: macRes }, command.action);
    assert.match(formatted, /DBSC/i);
    assert.match(formatted, /native:Default/);
  }
});

test("high-risk OAuth/Google routing prefers live native:Default when available", () => {
  assert.equal(isHighRiskOAuthUrl("https://accounts.google.com/v3/signin"), true);
  assert.equal(isHighRiskOAuthUrl("https://mail.google.com/mail/u/0/"), true);
  assert.equal(isHighRiskOAuthUrl("https://login.microsoftonline.com/common/oauth2/authorize"), true);
  assert.equal(isHighRiskOAuthUrl("https://example.com/blog"), false);

  const connectedRoute = browserRouting({
    url: "https://accounts.google.com/o/oauth2/v2/auth",
    profiles: [{ profileId: "native:Default", connected: true }],
    sessionId: "oauth-task"
  });
  assert.equal(connectedRoute.state, "available");
  assert.equal(connectedRoute.preferredProfile, "native:Default");
  assert.equal(connectedRoute.preferredConnection, "extension");
  assert.equal(connectedRoute.oauthRoutingHint.highRiskOAuth, true);
  assert.match(connectedRoute.nextCommand.posix, /native:Default/);

  const offlineRoute = browserRouting({
    url: "https://accounts.google.com/ServiceLogin",
    profiles: [{ profileId: "native:Default", connected: false }]
  });
  assert.equal(offlineRoute.state, "prepare-required");
  assert.match(offlineRoute.nextCommand.posix, /connect --profile native:Default/);

  const hint = browserOAuthRoutingHint({ url: "https://accounts.google.com/", nativeDefaultConnected: true });
  assert.equal(hint.recommendedProfile, "native:Default");
});

// ============================================================================
// 3. Chrome Extension Bridge Self-Healing, rAF Keepalive, Tab-Close Hygiene & Binding Guard
// ============================================================================

test("Chrome Extension Bridge recovers from silent chrome.debugger rejection (#stuck -> #releasing -> reattach) without onDetach", async (t) => {
  const w = await createWorker();
  t.after(w.close);
  await w.handle("claim", { sessionId: "one", tabId: 7 });

  const phases = [];
  const origSend = w.socket.send.bind(w.socket);
  w.socket.send = (text) => {
    const parsed = JSON.parse(text);
    if (parsed.type === "debuggerDiagnostic" && parsed.diagnostic?.phase) {
      phases.push(parsed.diagnostic.phase);
    }
    return origSend(text);
  };

  let guardInjections = 0;
  w.chrome.scripting.executeScript = async () => {
    guardInjections++;
    return [{ result: { active: true, removed: 1, lastRemovedAt: Date.now() } }];
  };

  // Simulate third-party extension (e.g., 1Password / translator) injecting a chrome-extension:// iframe
  // causing Chrome to silently reject chrome.debugger.sendCommand WITHOUT firing chrome.debugger.onDetach.
  let sendAttempts = 0;
  w.chrome.debugger.sendCommand = async (_target, method) => {
    sendAttempts++;
    if (sendAttempts === 1) {
      throw new Error("Cannot access a chrome-extension:// URL of different extension");
    }
    return { result: { value: `ok:${method}` } };
  };

  await assert.rejects(
    w.handle("cdp", { sessionId: "one", method: "Runtime.evaluate", params: { expression: "1+1" } }),
    (error) => error.code === "NATIVE_DEBUGGER_RECOVERED"
  );

  // Verify full #stuck -> #releasing -> attaching -> recovered state machine transitions
  assert.ok(phases.includes("stuck"), `expected stuck phase in ${JSON.stringify(phases)}`);
  assert.ok(phases.includes("releasing"), `expected releasing phase in ${JSON.stringify(phases)}`);
  assert.ok(phases.includes("attaching"), `expected attaching phase in ${JSON.stringify(phases)}`);
  assert.ok(phases.includes("recovered"), `expected recovered phase in ${JSON.stringify(phases)}`);
  assert.ok(phases.indexOf("stuck") < phases.indexOf("releasing"));
  assert.ok(phases.indexOf("releasing") < phases.indexOf("attaching"));
  assert.ok(phases.indexOf("attaching") < phases.indexOf("recovered"));

  const afterState = await w.state();
  assert.equal(afterState.ownership, "agent");
  assert.equal(afterState.debuggerState, "attached");
  assert.equal(afterState.controlIssue, undefined);
  assert.ok(guardInjections >= 1, "frame-guard sweep should run during self-healing reattach");
  assert.ok(w.calls.some((c) => c[0] === "detach"), "must detach wedged debugger during #releasing");
  assert.equal(sendAttempts, 1, "must never automatically replay the rejected command");

  // Subsequent command succeeds cleanly on the recovered debugger
  const res = await w.handle("cdp", { sessionId: "one", method: "Runtime.evaluate", params: { expression: "1+1" } });
  assert.equal(res.result.value, "ok:Runtime.evaluate");
});

test("background input wait triggers lightweight rAF keepalive nudge when stalled and cancels cleanly on settle", async (t) => {
  const w = await createWorker();
  t.after(w.close);
  await w.handle("claim", { sessionId: "one", tabId: 8 });

  const methods = [];
  let finishInput;
  w.chrome.debugger.sendCommand = (_target, method, params) => {
    methods.push({ method, expression: params?.expression });
    if (method === "Input.dispatchMouseEvent") {
      return new Promise((resolve) => { finishInput = resolve; });
    }
    return Promise.resolve({ result: { value: true } });
  };

  const pending = w.handle("cdp", {
    sessionId: "one",
    method: "Input.dispatchMouseEvent",
    params: { type: "mousePressed", x: 10, y: 10 }
  });

  // Wait past the 250ms deferred rAF nudge delay
  await sleep(340);
  assert.ok(
    methods.some((m) => m.method === "Runtime.evaluate" && /requestAnimationFrame/.test(m.expression || "")),
    `expected lightweight rAF nudge during stalled background input wait; saw ${JSON.stringify(methods)}`
  );

  finishInput({ ok: true });
  const result = await pending;
  assert.deepEqual(result, { ok: true });

  const countAfterSettle = methods.filter((m) => m.method === "Runtime.evaluate").length;
  await sleep(480);
  assert.equal(
    methods.filter((m) => m.method === "Runtime.evaluate").length,
    countAfterSettle,
    "rAF keepalive must stop immediately after input settles"
  );
});

test("chrome.tabs.onRemoved immediately releases tab ownership locks so subsequent sessions are never wedged", async (t) => {
  const w = await createWorker();
  t.after(w.close);
  await w.handle("claim", { sessionId: "agent-1", tabId: 7 });
  await w.handle("claim", { sessionId: "agent-2", tabId: 8 });

  // User manually closes peer session agent-2's claimed tab 8
  w.tabs.delete(8);
  w.chrome.tabs.onRemoved.fire(8);
  await sleep(20);

  let state = await w.state();
  assert.equal(state.sessions.some((s) => s.sessionId === "agent-2"), false, "peer session whose only tab closed must be released immediately");

  // User manually closes primary session agent-1's claimed tab 7
  w.tabs.delete(7);
  w.chrome.tabs.onRemoved.fire(7);
  await sleep(20);

  state = await w.state();
  assert.equal(state.ownership, "user");
  assert.equal(state.tabId, undefined);
  assert.equal(state.tabClosedByUser, true);
  assert.equal(state.debuggerState, "detached");

  // A new session can claim a new tab immediately without being wedged by NATIVE_SESSION_CONFLICT,
  // and handing off + resuming that replacement session must also succeed cleanly.
  await w.handle("claim", { sessionId: "agent-3", newTab: true });
  state = await w.state();
  const agent3 = state.sessions.find((s) => s.sessionId === "agent-3");
  assert.ok(agent3, "agent-3 must be active in sessions list");
  assert.equal(agent3.ownership, "agent");
  assert.equal(agent3.debuggerState, "attached");

  await w.handle("control", { sessionId: "agent-3", action: "handoff" });
  const handedOff = (await w.state()).sessions.find((s) => s.sessionId === "agent-3");
  assert.equal(handedOff.ownership, "user");
  await w.handle("control", {
    sessionId: "agent-3",
    action: "resume",
    controlGeneration: handedOff.controlGeneration
  });
  const resumed = (await w.state()).sessions.find((s) => s.sessionId === "agent-3");
  assert.equal(resumed.ownership, "agent");
  assert.equal(resumed.debuggerState, "attached");
});

test("profile binding guard prevents secondary profile from overwriting disconnected primary binding in extension and bridge", async (t) => {
  // 1) Extension-side connect guard
  const w = await createWorker();
  t.after(w.close);
  const secondaryCode = "PP1." + Buffer.from(JSON.stringify({
    version: 1,
    port: 12345,
    profileId: "native:Profile 2",
    token: "b".repeat(64)
  })).toString("base64url");

  const blockedReply = await w.ui({ method: "connect", code: secondaryCode });
  assert.match(String(blockedReply?.error || ""), /已绑定主 Profile/);
  assert.equal((await w.state()).profileId, "native:fixture");

  // Explicit replaceBinding: true succeeds when user intentionally confirms replacement
  const replaced = await w.ui({ method: "connect", code: secondaryCode, replaceBinding: true });
  assert.equal(replaced.error, undefined);
  assert.equal((replaced.result || replaced).profileId, "native:Profile 2");

  // 2) Bridge + NativeControlService primary binding guard
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-primary-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let savedTokens = { "native:Default": "1".repeat(64) };
  const bridge = new NativeBrowserBridge(root, {
    read: () => ({ ...savedTokens }),
    write: (next) => { savedTokens = { ...next }; }
  });
  await bridge.start();
  t.after(() => bridge.close());

  assert.equal(bridge.primaryProfileId(), "native:Default");

  // Pair a secondary profile while primary (native:Default) is disconnected
  const pairInfo = await bridge.pair("native:Profile 1");
  const decoded = JSON.parse(Buffer.from(pairInfo.code.slice(4), "base64url").toString("utf8"));
  const fakePeer = {
    onText: null,
    onClose: null,
    sent: [],
    sendText(text) { this.sent.push(text); },
    close() {}
  };
  bridge.authenticate(fakePeer, { type: "hello", profileId: "native:Profile 1", token: decoded.token });

  // Primary binding MUST remain native:Default (not overwritten by secondary Profile 1)
  assert.equal(bridge.primaryProfileId(), "native:Default");

  // NativeControlService without explicit --profile refuses silent fallback to secondary Profile 1
  const service = new NativeControlService(bridge, root);
  t.after(() => service.close());
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "tabs" }),
    (error) => error.code === "NATIVE_DISCONNECTED" && /主 Profile（native:Default）当前未连接/.test(error.message)
  );
  const status = await service.request({ requestId: randomUUID(), method: "status" });
  assert.equal(status.primaryProfileId, "native:Default");
  assert.equal(status.strictBackgroundDefault, true);
});

// ============================================================================
// 4. Server-Side --strict-background Enforcement & macOS TCC Diagnostics
// ============================================================================

test("NativeControlService enforces --strict-background by default and allows explicit --allow-activate override", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-strict-bg-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const bridgeCalls = [];
  const state = {
    profileId: "native:Default",
    connected: true,
    taskTabs: true,
    extensionVersion: "0.2.20",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession"],
    ownership: "agent",
    ownerSessionId: "bg-sess",
    tabId: 10,
    sessions: [{ sessionId: "bg-sess", tabId: 10, tabs: [10], ownership: "agent", pausedByBrowser: false }]
  };
  const bridge = {
    states: () => [state],
    primaryProfileId: () => "native:Default",
    onEvent: () => () => {},
    async request(_profileId, method, params) {
      bridgeCalls.push({ method, params });
      if (method === "claim") return {};
      if (method === "cdp") return { ok: true, method: params.method, params: params.params };
      if (method === "newTab") return { tabId: 11 };
      return {};
    }
  };

  const service = new NativeControlService(bridge, root);
  t.after(() => service.close());

  // Claim rejects unapproved foreground: true
  await assert.rejects(
    service.request({ requestId: randomUUID(), method: "claim", profileId: "native:Default", sessionId: "bad-fg", params: { foreground: true } }),
    (error) => error.code === "NATIVE_STRICT_BACKGROUND_BLOCKED"
  );

  // Default claim enables strictBackground: true
  const claimed = await service.request({
    requestId: randomUUID(),
    method: "claim",
    profileId: "native:Default",
    sessionId: "bg-sess",
    params: { newTab: true }
  });
  assert.equal(claimed.strictBackground, true);

  // Unapproved Page.bringToFront and Target.activateTarget are blocked server-side with exit code 64
  for (const forbidden of ["Page.bringToFront", "Target.activateTarget"]) {
    await assert.rejects(
      service.request({
        requestId: randomUUID(),
        method: "cdp",
        sessionId: "bg-sess",
        params: { method: forbidden, params: {} }
      }),
      (error) => {
        assert.equal(error.code, "NATIVE_STRICT_BACKGROUND_BLOCKED");
        assert.equal(nativeControlError(error).exitCode, 64);
        assert.equal(error.recovery?.actionOutcome, "not-executed");
        return true;
      }
    );
  }

  // Unapproved raw safeActivate / foreground on screenshot is blocked
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "screenshot",
      sessionId: "bg-sess",
      params: { safeActivate: true }
    }),
    (error) => error.code === "NATIVE_STRICT_BACKGROUND_BLOCKED"
  );

  // Unapproved raw cdp Page.captureScreenshot with nested safeActivate is also blocked
  await assert.rejects(
    service.request({
      requestId: randomUUID(),
      method: "cdp",
      sessionId: "bg-sess",
      params: { method: "Page.captureScreenshot", params: { safeActivate: true } }
    }),
    (error) => error.code === "NATIVE_STRICT_BACKGROUND_BLOCKED"
  );

  // Explicit allowActivate: true permits Page.captureScreenshot with safeActivate
  const allowedShot = await service.request({
    requestId: randomUUID(),
    method: "cdp",
    sessionId: "bg-sess",
    params: { method: "Page.captureScreenshot", params: { safeActivate: true }, allowActivate: true }
  });
  assert.equal(allowedShot.ok, true);

  // Target.createTarget has focus stripped and background forced to true
  await service.request({
    requestId: randomUUID(),
    method: "cdp",
    sessionId: "bg-sess",
    params: { method: "Target.createTarget", params: { url: "https://example.com", focus: true, background: false } }
  });
  const createCall = bridgeCalls.find((c) => c.method === "cdp" && c.params.method === "Target.createTarget");
  assert.equal(createCall.params.params.background, true);
  assert.equal(createCall.params.params.focus, undefined);

  // Explicit allowActivate: true is permitted
  const allowed = await service.request({
    requestId: randomUUID(),
    method: "cdp",
    sessionId: "bg-sess",
    params: { method: "Page.bringToFront", params: {}, allowActivate: true }
  });
  assert.equal(allowed.ok, true);
});

test("BrowserServiceHost enforces strict-background on focus and strips unapproved preparePointer foreground", async () => {
  const forwarded = [];
  const bridge = {
    configureService() {},
    configureInstallation() {},
    configureUi() {},
    onEvent: () => () => {},
    states: () => [],
    installationStates: () => [],
    isDirectSession: () => false,
    async request(profileId, command, params) {
      forwarded.push({ profileId, command, params });
      return { ok: true };
    }
  };
  const host = new BrowserServiceHost(bridge, os.tmpdir(), {}, () => {});
  host.clients.set("client-1", { destroyed: false, writableEnded: false, writableLength: 0, write() {}, destroy() {} });
  host.desktopSessions.set("client-1", new Map());

  await assert.rejects(
    host.invoke("request", ["native:Default", "focus", { sessionId: "pp-task-1" }], "client-1"),
    (error) => error.code === "NATIVE_STRICT_BACKGROUND_BLOCKED"
  );
  await assert.rejects(
    host.invoke("request", ["native:Default", "cdp", { sessionId: "pp-task-1", method: "Page.captureScreenshot", params: { safeActivate: true } }], "client-1"),
    (error) => error.code === "NATIVE_STRICT_BACKGROUND_BLOCKED"
  );
  await host.invoke("request", ["native:Default", "cdp", { sessionId: "pp-task-1", method: "Page.captureScreenshot", params: { safeActivate: true }, allowActivate: true }], "client-1");
  assert.equal(forwarded.at(-1).command, "cdp");
  await host.invoke("request", ["native:Default", "preparePointer", { sessionId: "pp-task-1", foreground: true }], "client-1");
  assert.equal(forwarded.at(-1).params.foreground, undefined);

  await host.invoke("request", ["native:Default", "focus", { sessionId: "pp-task-1", allowActivate: true }], "client-1");
  assert.equal(forwarded.at(-1).command, "focus");
  host.close();
});

test("doctor and extension-ui connect clearly distinguish DevToolsActivePort missing vs macOS TCC EPERM/EACCES", async (t) => {
  // 1. Missing (ENOENT)
  const missing = await inspectNativeDevToolsActivePort({
    userDataDir: "/tmp/chrome-test",
    platform: "darwin",
    readFile: async () => { throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }); }
  });
  assert.equal(missing.status, "missing");
  assert.equal(missing.code, "DEVTOOLS_ACTIVE_PORT_MISSING");
  assert.equal(missing.tccDenied, false);
  assert.match(missing.remediation, /chrome:\/\/inspect\/#remote-debugging/);

  // 2. macOS TCC EPERM / EACCES
  for (const errno of ["EPERM", "EACCES"]) {
    const denied = await inspectNativeDevToolsActivePort({
      userDataDir: "/Users/test/Library/Application Support/Google/Chrome",
      platform: "darwin",
      readFile: async () => { throw Object.assign(new Error(`${errno}: operation not permitted`), { code: errno }); }
    });
    assert.equal(denied.status, "permission_denied");
    assert.equal(denied.code, "MACOS_TCC_PERMISSION_DENIED");
    assert.equal(denied.errno, errno);
    assert.equal(denied.tccDenied, true);
    assert.match(denied.message, new RegExp(errno));
    assert.match(denied.remediation, /完全磁盘访问权限/);
  }

  // 3. Valid DevToolsActivePort
  const ready = await inspectNativeDevToolsActivePort({
    userDataDir: "/tmp/chrome-ready",
    platform: "darwin",
    readFile: async () => "9222\n/devtools/browser/abc-123\n"
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.code, "DEVTOOLS_ACTIVE_PORT_READY");
  assert.equal(ready.endpoint, "ws://127.0.0.1:9222/devtools/browser/abc-123");

  // 4. extension-ui connect surfaces distinct error codes (NATIVE_TCC_PERMISSION_DENIED vs NATIVE_EXTENSION_UI_NOT_READY)
  const extState = {
    profileId: "native:Default",
    ownerSessionId: "s1",
    connected: true,
    ownership: "agent",
    capabilities: ["extensionUi", ...NATIVE_REQUIRED_CAPABILITIES]
  };
  const bridge = { states: () => [extState], onEvent: () => () => {}, request: async () => ({}) };
  const extId = "a".repeat(32);

  const uiTcc = new NativeExtensionUi(bridge, {
    inspectDevToolsPort: async () => ({
      status: "permission_denied",
      code: "MACOS_TCC_PERMISSION_DENIED",
      path: "/tmp/DevToolsActivePort",
      errno: "EPERM",
      tccDenied: true,
      message: "macOS TCC 权限拒绝读取 Chrome DevToolsActivePort（EPERM）。",
      remediation: "请授予完全磁盘访问权限。"
    })
  });
  await assert.rejects(
    uiTcc.start("native:Default", "s1", extId),
    (error) => {
      assert.equal(error.code, "NATIVE_TCC_PERMISSION_DENIED");
      assert.equal(nativeControlError(error).exitCode, 69);
      assert.match(error.message, /EPERM/);
      return true;
    }
  );

  const uiMissing = new NativeExtensionUi(bridge, {
    inspectDevToolsPort: async () => missing
  });
  await assert.rejects(
    uiMissing.start("native:Default", "s1", extId),
    (error) => {
      assert.equal(error.code, "NATIVE_EXTENSION_UI_NOT_READY");
      assert.match(error.message, /chrome:\/\/inspect\/#remote-debugging/);
      return true;
    }
  );

  // 5. createBrowserDoctor includes devToolsActivePort check and highRiskOAuth routing hint
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-doctor-tcc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const cmd = JSON.parse(body);
    res.end(JSON.stringify({
      ok: true,
      result: cmd.method === "ping"
        ? { pid: process.pid }
        : {
            profiles: [{
              profileId: "native:Default",
              connected: true,
              taskTabs: true,
              extensionVersion: "0.2.20",
              capabilities: [...NATIVE_REQUIRED_CAPABILITIES]
            }],
            sessions: []
          }
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  fs.writeFileSync(
    path.join(root, "native-control.json"),
    JSON.stringify({ version: 1, pid: process.pid, port: server.address().port, token: "c".repeat(64) })
  );

  const doctorTcc = await createBrowserDoctor({
    root,
    inspectDevToolsPort: async () => ({
      status: "permission_denied",
      code: "MACOS_TCC_PERMISSION_DENIED",
      path: "/Users/test/Library/Application Support/Google/Chrome/DevToolsActivePort",
      errno: "EPERM",
      tccDenied: true,
      message: "macOS TCC 权限拒绝读取 Chrome DevToolsActivePort（EPERM）。",
      remediation: "打开系统设置授予完全磁盘访问权限。"
    })
  });
  assert.equal(doctorTcc.devToolsActivePort.code, "MACOS_TCC_PERMISSION_DENIED");
  assert.equal(doctorTcc.devToolsActivePort.tccDenied, true);
  assert.equal(doctorTcc.checks.find((c) => c.id === "devtools-active-port").code, "MACOS_TCC_PERMISSION_DENIED");
  assert.equal(doctorTcc.routingHints.highRiskOAuth.recommendedProfile, "native:Default");
  assert.equal(doctorTcc.routingHints.highRiskOAuth.nativeDefaultConnected, true);

  const doctorMissing = await createBrowserDoctor({
    root,
    inspectDevToolsPort: async () => missing
  });
  assert.equal(doctorMissing.devToolsActivePort.code, "DEVTOOLS_ACTIVE_PORT_MISSING");
  assert.equal(doctorMissing.checks.find((c) => c.id === "devtools-active-port").code, "DEVTOOLS_ACTIVE_PORT_MISSING");
});
