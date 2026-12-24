const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  executeProfilePilotManagementCommand,
  startProfilePilotManagementServer
} = require("../dist/main/profilepilot-management-server.js");
const { profilePilotManagementCommandTimeoutMs } = require("../dist/main/profilepilot-management-protocol.js");
const { sanitizeProfileAdvancedMetadata } = require("../dist/main/profile-advanced-protocol.js");
const { parseBrowserCliRoute } = require("../dist/main/browser-cli.js");
const {
  formatHumanSuccess,
  parseProfilePilotCliArgs,
  runProfilePilotCli
} = require("../dist/main/profilepilot-cli.js");

function makeProfile(overrides = {}) {
  return {
    id: "isolated:alpha",
    name: "Alpha",
    source: "isolated",
    dirName: "alpha",
    path: "/tmp/profiles/alpha",
    userDataDir: "/tmp/profiles/alpha",
    profileDataPath: "/tmp/profiles/alpha/Default",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastLaunchedAt: "2026-01-02T00:00:00.000Z",
    userName: "alice@example.com",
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
    agentActivity: null,
    ...overrides
  };
}

function createFakeManager() {
  const calls = [];
  const oldIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const recentIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

  let profiles = [
    makeProfile({
      id: "native:Default",
      name: "System Default",
      source: "native",
      dirName: "Default",
      isDefault: true,
      deletable: false,
      running: true,
      windowActivation: "foreground",
      pids: [1001],
      cdpPort: null,
      fixedCdpPort: null,
      cloneCount: 2
    }),
    makeProfile({
      id: "isolated:alpha",
      name: "Alpha",
      running: true,
      windowActivation: "background",
      pids: [2001],
      cdpPort: 9223,
      cdpUrl: "http://127.0.0.1:9223",
      fixedCdpPort: 9223,
      livePrimaryUrl: "https://console.example.com/dashboard",
      liveTabCount: 2,
      cdpClients: [
        { pid: 4410, label: "agent-browser", agent: "Codex", session: "cx-1", title: "Inspect console" },
        { pid: 4411, label: "agent-browser", agent: "Claude Code", session: "cc-2", title: "Other task" }
      ],
      gatewayControl: {
        publicPort: 9223,
        ownership: "agent",
        sessionStatus: "active",
        agentHealth: "online",
        driverState: "connected",
        reconnectAttempt: null,
        reconnectDeadlineAt: null,
        connectionActive: true,
        ownerSessionId: "cx-1",
        daemonInstanceId: "d1",
        daemonPid: 4410,
        driverKind: "agent-browser",
        driverLabel: "agent-browser",
        agent: "Codex",
        project: "profilepilot",
        branch: "main",
        agentTarget: { targetId: "t1", title: "Console", url: "https://console.example.com/dashboard" },
        pendingUserAction: null,
        updatedAt: "2026-06-01T00:00:00.000Z"
      }
    }),
    makeProfile({
      id: "isolated:clone-1",
      name: "Clone 1",
      dirName: "clone-1",
      clonedFromProfileId: "native:Default",
      clonedFromName: "System Default",
      fixedCdpPort: 9224,
      running: false,
      createdAt: oldIso,
      lastLaunchedAt: oldIso
    }),
    makeProfile({
      id: "isolated:clone-2",
      name: "Clone 2",
      dirName: "clone-2",
      clonedFromProfileId: "native:Default",
      clonedFromName: "System Default",
      fixedCdpPort: 9225,
      running: false,
      createdAt: recentIso,
      lastLaunchedAt: recentIso
    })
  ];

  let externalInstances = [
    {
      userDataDir: "/tmp/external-chrome-1",
      label: "External Chrome 1",
      browser: "Google Chrome",
      pid: 7788,
      startedAt: "2026-06-01T00:00:00.000Z",
      cdpPort: 9333,
      cdpUrl: "http://127.0.0.1:9333",
      headless: false,
      cdpClients: []
    }
  ];

  let miniProfileIds = [];
  let mainProfileOrder = [];
  let miniProfileOrder = [];
  let defaultProfile = null;
  let takeoverHistory = [
    { profileId: "isolated:alpha", profileName: "Alpha", session: "cx-1", agent: "Codex", at: "2026-06-01T01:00:00.000Z" },
    { profileId: "isolated:clone-1", profileName: "Clone 1", session: "cc-9", agent: "Claude Code", at: "2026-06-01T00:30:00.000Z" }
  ];
  let bifrostSnapshot = {
    installed: true,
    running: true,
    version: "1.2.3",
    binaryPath: "/usr/local/bin/bifrost",
    mainPort: 9900,
    ports: [{ port: 19900, host: "127.0.0.1", name: "profilepilot:alpha", status: "active" }],
    localRules: ["local-ppe", "local-boe"],
    mainRules: [{ name: "local-ppe", ruleCount: 3 }],
    error: null,
    upstreamHealth: {
      "http://alice:TopSecretPass99!@127.0.0.1:7897": true
    },
    systemProxy: {
      mode: "proxy",
      routes: [{ protocol: "http", kind: "http", endpoint: "http://alice:TopSecretPass99!@127.0.0.1:7897" }]
    }
  };

  const state = () => ({
    defaultProfile,
    profiles,
    externalInstances,
    miniProfileIds,
    mainProfileOrder,
    miniProfileOrder
  });

  return {
    calls,
    state,
    async getState() { return state(); },
    async setDefaultProfile(id) {
      defaultProfile = id === null ? null : { id, name: profiles.find((p) => p.id === id).name };
    },
    async createProfile(input) {
      const name = typeof input === "string" ? input : input.name;
      const id = "created-1";
      profiles.push(makeProfile({ id: `isolated:${id}`, name, dirName: id }));
      return { id, name, dirName: id, createdAt: new Date().toISOString(), lastLaunchedAt: null };
    },
    async renameProfile(id, name) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, name } : p));
    },
    async configureProfileBrowser(id, hideAutomation) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, hideAutomation } : p));
    },
    async launchProfile(id) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: true } : p));
    },
    async launchProfileWithCdp(id, port) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: true, cdpPort: port ?? p.fixedCdpPort ?? 9223 } : p));
    },
    async closeProfile(id) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: false, cdpPort: null } : p));
    },
    async deleteProfile(id) {
      const deletedProfile = profiles.find((p) => p.id === id);
      profiles = profiles.filter((p) => p.id !== id);
      return { deletedProfile, trashPath: `/Trash/${id}`, state: state() };
    },
    async getBifrostSnapshot() {
      calls.push({ op: "getBifrostSnapshot" });
      return bifrostSnapshot;
    },
    async disableBifrostRule(ruleName) {
      calls.push({ op: "disableBifrostRule", ruleName });
      bifrostSnapshot = {
        ...bifrostSnapshot,
        mainRules: (bifrostSnapshot.mainRules || []).filter((r) => r.name !== ruleName)
      };
    },
    async setProfileProxy(id, config) {
      calls.push({ op: "setProfileProxy", id, config });
      profiles = profiles.map((p) => {
        if (p.id !== id) return p;
        if (!config) return { ...p, bifrostProxy: null, upstreamProxy: null, directConnection: false };
        if (config.kind === "direct") return { ...p, bifrostProxy: null, upstreamProxy: null, directConnection: true };
        if (config.kind === "upstream") return { ...p, bifrostProxy: null, upstreamProxy: { server: config.server, bypassList: config.bypassList ?? null }, directConnection: false };
        return {
          ...p,
          bifrostProxy: {
            listenerPort: config.listenerPort,
            rules: config.rules,
            groupRules: config.groupRules,
            disabledRules: config.disabledRules,
            disabledGroupRules: config.disabledGroupRules
          },
          upstreamProxy: null,
          directConnection: false
        };
      });
    },
    async setProfileAgentSettings(id, settings) {
      calls.push({ op: "setProfileAgentSettings", id, settings });
      profiles = profiles.map((p) => (p.id === id ? { ...p, agentAccessDisabled: settings.agentAccessDisabled === true } : p));
    },
    async setProfileTag(id, tag) {
      calls.push({ op: "setProfileTag", id, tag });
      profiles = profiles.map((p) => (p.id === id ? { ...p, projectTag: tag || null } : p));
    },
    async setMiniProfilePinned(id, pinned) {
      calls.push({ op: "setMiniProfilePinned", id, pinned });
      miniProfileIds = pinned
        ? (miniProfileIds.includes(id) ? miniProfileIds : [...miniProfileIds, id])
        : miniProfileIds.filter((item) => item !== id);
      profiles = profiles.map((p) => (p.id === id ? { ...p, pinnedToMini: pinned } : p));
    },
    async setMainProfileOrder(ids) {
      calls.push({ op: "setMainProfileOrder", ids });
      mainProfileOrder = [...ids];
    },
    async setMiniProfileOrder(ids) {
      calls.push({ op: "setMiniProfileOrder", ids });
      miniProfileOrder = [...ids];
    },
    async setQuickLaunchShortcut(id, shortcut) {
      calls.push({ op: "setQuickLaunchShortcut", id, shortcut });
      profiles = profiles.map((p) => (p.id === id ? { ...p, quickLaunchShortcut: shortcut } : p));
    },
    async suggestCdpPort(preferredPort) {
      calls.push({ op: "suggestCdpPort", preferredPort });
      const pref = preferredPort ?? 9223;
      const occupied = pref === 9223;
      return {
        preferredPort: pref,
        port: occupied ? 9226 : pref,
        preferredAvailable: !occupied,
        preferredOwner: occupied ? "Profile Alpha" : null,
        signal: occupied ? { code: "CDP_PORT_UNAVAILABLE", message: "端口被占用", hardStop: true } : null
      };
    },
    async focusProfile(id) {
      calls.push({ op: "focusProfile", id });
    },
    async isProfileFrontmost(id) {
      calls.push({ op: "isProfileFrontmost", id });
      return profiles.find((p) => p.id === id)?.windowActivation === "foreground";
    },
    async connectRunningSystemChrome(id) {
      calls.push({ op: "connectRunningSystemChrome", id });
    },
    async focusExternalInstance(userDataDir) {
      calls.push({ op: "focusExternalInstance", userDataDir });
    },
    async closeExternalInstance(userDataDir) {
      calls.push({ op: "closeExternalInstance", userDataDir });
      externalInstances = externalInstances.filter((item) => item.userDataDir !== userDataDir);
    },
    async disconnectCdpClient(id, pid) {
      calls.push({ op: "disconnectCdpClient", id, pid });
      profiles = profiles.map((p) => (p.id === id ? { ...p, cdpClients: p.cdpClients.filter((c) => c.pid !== pid) } : p));
    },
    async takeoverAgentConnections(id, options) {
      calls.push({ op: "takeoverAgentConnections", id, options });
      const profile = profiles.find((p) => p.id === id);
      const targets = (profile?.cdpClients || [])
        .filter((c) => !options?.session || c.session === options.session)
        .filter((c) => !options?.pids?.length || options.pids.includes(c.pid));
      const event = { profileId: id, profileName: profile?.name || id, session: options?.session || targets[0]?.session, agent: "Codex", at: "2026-06-02T00:00:00.000Z" };
      takeoverHistory = [event, ...takeoverHistory];
      return {
        profileId: id,
        profileName: profile?.name || id,
        session: options?.session,
        targetCount: targets.length,
        successCount: targets.length,
        failureCount: 0,
        allStopped: targets.length > 0,
        takeovers: targets.length ? [event] : [],
        failures: []
      };
    },
    async resumeAgentConnections(id, options) {
      calls.push({ op: "resumeAgentConnections", id, options });
      return { targetCount: 1, successCount: 1, failures: [] };
    },
    async getTakeoverHistory() {
      calls.push({ op: "getTakeoverHistory" });
      return [...takeoverHistory];
    },
    async inspectAccountSyncDiff(request) {
      calls.push({ op: "inspectAccountSyncDiff", request });
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        items: [
          { label: "Cookies", relativePath: "Cookies", status: "changed", reason: "源和目标不同" },
          { label: "Bookmarks", relativePath: "Bookmarks", status: "same", reason: "已一致" }
        ],
        summary: { changedCount: 1, sameCount: 1, sourceMissingCount: 0, targetMissingCount: 0, syncableCount: 1 }
      };
    },
    async refreshClones(sourceProfileId) {
      calls.push({ op: "refreshClones", sourceProfileId });
      return {
        sourceProfileId,
        refreshedCount: 2,
        skippedCount: 0,
        refreshed: [
          { profileId: "isolated:clone-1", name: "Clone 1", copiedCount: 3 },
          { profileId: "isolated:clone-2", name: "Clone 2", copiedCount: 1 }
        ],
        state: state()
      };
    },
    async resetClone(profileId) {
      calls.push({ op: "resetClone", profileId });
      return {
        sourceProfileId: "native:Default",
        targetProfileId: profileId,
        copiedItems: [{ label: "Cookies", relativePath: "Cookies" }],
        skippedItems: [],
        launchedTarget: false,
        restoredTargetTabs: 0,
        state: state()
      };
    },
    async recycleIdleClones(days) {
      calls.push({ op: "recycleIdleClones", days });
      const deleted = [{ profileId: "isolated:clone-1", name: "Clone 1" }];
      profiles = profiles.filter((p) => p.id !== "isolated:clone-1");
      return { days, deleted, state: state() };
    },
    async launchClones(sourceProfileId) {
      calls.push({ op: "launchClones", sourceProfileId });
      return {
        sourceProfileId,
        launched: [{ profileId: "isolated:clone-1", name: "Clone 1", port: 9224 }],
        failed: [{ profileId: "isolated:clone-2", name: "Clone 2", reason: "端口冲突" }],
        state: state()
      };
    }
  };
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (s) => { stdout += String(s); } },
      stderr: { write: (s) => { stderr += String(s); } }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

test("CLI parser preserves browser/profile parity, bifrost alias, and Gateway --cdp bifrost isolation", () => {
  const cases = [
    ["proxy", "get", "isolated:alpha"],
    ["proxy", "set", "isolated:alpha", "--mode", "direct", "--dry-run"],
    ["proxy", "clear", "isolated:alpha"],
    ["bifrost", "status"],
    ["bifrost", "disable-rule", "local-ppe", "--dry-run"],
    ["agent-access", "isolated:alpha", "block"],
    ["tag", "isolated:alpha", "project-x"],
    ["pin", "isolated:alpha"],
    ["unpin", "isolated:alpha"],
    ["order", "main", "isolated:alpha", "native:Default"],
    ["shortcut", "isolated:alpha", "CommandOrControl+Alt+1"],
    ["readiness", "isolated:alpha", "--port", "9223", "--proxy-kind", "bifrost", "--require-bifrost-rule", "local-ppe"],
    ["suggest-port", "9223"],
    ["focus", "isolated:alpha"],
    ["frontmost", "isolated:alpha"],
    ["connect-system", "native:Default"],
    ["external", "list"],
    ["external", "focus", "/tmp/external-chrome-1"],
    ["external", "close", "/tmp/external-chrome-1", "--yes"],
    ["cdp", "clients", "isolated:alpha"],
    ["cdp", "disconnect", "isolated:alpha", "4410", "--yes"],
    ["takeover", "isolated:alpha", "--session", "cx-1", "--pid", "4410", "--reason", "user_stop"],
    ["resume", "isolated:alpha", "--session", "cx-1"],
    ["takeover-history", "--profile", "isolated:alpha", "--limit", "5"],
    ["sync-diff", "native:Default", "isolated:alpha", "--all"],
    ["clones", "list", "native:Default"],
    ["clones", "refresh", "native:Default", "--dry-run"],
    ["clones", "reset", "isolated:clone-1", "--yes"],
    ["clones", "recycle", "--days", "14", "--yes"],
    ["clones", "launch", "native:Default", "--dry-run"]
  ];

  for (const args of cases) {
    assert.deepEqual(
      parseProfilePilotCliArgs(["browser", "profile", ...args, "--json"]),
      parseProfilePilotCliArgs(["profile", ...args, "--json"])
    );
  }

  // ppilot browser bifrost ... maps to profile.bifrost.*
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "bifrost", "status", "--json"]).command,
    { action: "profile.bifrost.snapshot" }
  );
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "bifrost", "disable-rule", "local-ppe", "--dry-run", "--json"]).command,
    { action: "profile.bifrost.disable_rule", ruleName: "local-ppe", dryRun: true }
  );

  // Sibling protection: ppilot browser --cdp 9223 --session TASK bifrost still routes to Gateway!
  const gatewayRoute = parseBrowserCliRoute(["--cdp", "9223", "--session", "TASK", "bifrost", "--clear"]);
  assert.equal(gatewayRoute.connection, "gateway");
  assert.equal(gatewayRoute.port, 9223);
  assert.equal(gatewayRoute.args[gatewayRoute.commandIndex], "bifrost");

  // Flat aliases match nested forms
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "disconnect-cdp", "isolated:alpha", "4410", "--yes"]).command,
    parseProfilePilotCliArgs(["browser", "profile", "cdp", "disconnect", "isolated:alpha", "4410", "--yes"]).command
  );
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "refresh-clones", "native:Default"]).command,
    parseProfilePilotCliArgs(["browser", "profile", "clones", "refresh", "native:Default"]).command
  );
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "reset-clone", "isolated:clone-1", "--yes"]).command,
    parseProfilePilotCliArgs(["browser", "profile", "clones", "reset", "isolated:clone-1", "--yes"]).command
  );
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "recycle-clones", "--days", "7", "--yes"]).command,
    parseProfilePilotCliArgs(["browser", "profile", "clones", "recycle", "--days", "7", "--yes"]).command
  );
  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "launch-clones", "native:Default"]).command,
    parseProfilePilotCliArgs(["browser", "profile", "clones", "launch", "native:Default"]).command
  );

  // Fleet commands receive extended 180s timeout
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "profile.clones.refresh" }, 35_000), 180_000);
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "profile.clones.reset" }, 35_000), 180_000);
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "profile.clones.recycle" }, 35_000), 180_000);
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "profile.clones.launch" }, 35_000), 180_000);
});

test("proxy & Bifrost commands redact upstream credentials across responses, readiness, metadata, and stdout", async () => {
  const manager = createFakeManager();
  const secretPass = "TopSecretPass99!";
  const secretUser = "alice";
  const secretServer = `http://${secretUser}:${secretPass}@127.0.0.1:7897`;

  // Metadata sanitizer must strip credentials before diagnostic logging
  const cmd = parseProfilePilotCliArgs([
    "browser", "profile", "proxy", "set", "isolated:alpha",
    "--mode", "upstream", "--server", secretServer, "--bypass", "localhost,*.internal"
  ]).command;
  const meta = sanitizeProfileAdvancedMetadata(cmd);
  assert.equal(meta.endpoint, "http://127.0.0.1:7897");
  assert.equal(meta.has_credentials, true);
  assert.equal(JSON.stringify(meta).includes(secretPass), false);
  assert.equal(JSON.stringify(meta).includes(secretUser), false);

  // Dry run previews redacted endpoint and detects restart_required for running profile
  const dryRes = await executeProfilePilotManagementCommand({ ...cmd, dryRun: true }, { profileManager: manager });
  assert.equal(dryRes.dry_run, true);
  assert.equal(dryRes.restart_required, true);
  assert.equal(dryRes.planned_proxy.upstream.server, "http://127.0.0.1:7897");
  assert.equal(dryRes.planned_proxy.upstream.has_credentials, true);
  assert.equal(JSON.stringify(dryRes).includes(secretPass), false);

  // Apply upstream proxy: manager receives full credentials, response + human output redact them
  const applied = await executeProfilePilotManagementCommand(cmd, { profileManager: manager });
  assert.equal(applied.changed, true);
  assert.equal(applied.proxy.kind, "upstream");
  assert.equal(applied.proxy.upstream.server, "http://127.0.0.1:7897");
  assert.equal(applied.proxy.upstream.has_credentials, true);
  assert.equal(JSON.stringify(applied).includes(secretPass), false);
  const humanSet = formatHumanSuccess({ ok: true, data: applied }, "profile.proxy.set");
  assert.equal(humanSet.includes(secretPass), false);
  assert.match(humanSet, /已脱敏/);
  // Verify manager got normalized credentials so auth forwarder works
  const setCall = manager.calls.find((c) => c.op === "setProfileProxy");
  assert.equal(setCall.config.server.includes("alice"), true);

  // profile.proxy.get redacts stored credentials
  const got = await executeProfilePilotManagementCommand(
    { action: "profile.proxy.get", selector: "isolated:alpha" },
    { profileManager: manager }
  );
  assert.equal(got.proxy.upstream.server, "http://127.0.0.1:7897");
  assert.equal(got.proxy.upstream.has_credentials, true);
  assert.equal(JSON.stringify(got).includes(secretPass), false);

  // profile.readiness matches raw upstreamHealth accurately (pass) AND redacts expected URL in receipt!
  const readiness = await executeProfilePilotManagementCommand(
    { action: "profile.readiness", selector: "isolated:alpha", expectation: { expectedProxyKind: "upstream" } },
    { profileManager: manager }
  );
  const proxyCheck = readiness.readiness.checks.find((c) => c.id === "proxy");
  assert.equal(proxyCheck.code, "UPSTREAM_PROXY_READY");
  assert.equal(proxyCheck.status, "pass");
  assert.equal(proxyCheck.expected, "http://127.0.0.1:7897");
  assert.equal(JSON.stringify(readiness).includes(secretPass), false);

  // profile.bifrost.snapshot redacts upstreamHealth keys and systemProxy endpoints
  const snap = await executeProfilePilotManagementCommand(
    { action: "profile.bifrost.snapshot" },
    { profileManager: manager }
  );
  assert.equal(snap.bifrost.upstreamHealth["http://127.0.0.1:7897"], true);
  assert.equal(snap.bifrost.systemProxy.routes[0].endpoint, "http://127.0.0.1:7897");
  assert.equal(JSON.stringify(snap).includes(secretPass), false);

  // Bifrost proxy mode + hot-update dry-run + disable-rule
  const bfRes = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs([
      "browser", "profile", "proxy", "set", "isolated:alpha",
      "--mode", "bifrost", "--port", "19900", "--rule", "local-ppe,local-boe", "--disable-rule", "local-boe"
    ]).command,
    { profileManager: manager }
  );
  assert.equal(bfRes.proxy.kind, "bifrost");
  assert.equal(bfRes.proxy.bifrost.listener_port, 19900);
  assert.deepEqual(bfRes.proxy.bifrost.rules, ["local-ppe", "local-boe"]);
  assert.deepEqual(bfRes.proxy.bifrost.disabled_rules, ["local-boe"]);

  // Hot-update dry-run on same port reports hot_update_supported=true, restart_required=false
  const hotDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs([
      "browser", "profile", "proxy", "set", "isolated:alpha",
      "--mode", "bifrost", "--port", "19900", "--rule", "local-ppe", "--dry-run"
    ]).command,
    { profileManager: manager }
  );
  assert.equal(hotDry.hot_update_supported, true);
  assert.equal(hotDry.restart_required, false);

  // Direct and clear modes
  const direct = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "proxy", "set", "isolated:alpha", "--direct"]).command,
    { profileManager: manager }
  );
  assert.equal(direct.proxy.kind, "direct");
  const cleared = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "proxy", "clear", "isolated:alpha"]).command,
    { profileManager: manager }
  );
  assert.equal(cleared.proxy.kind, "system");

  // Disable bifrost rule dry-run & live
  const disableDry = await executeProfilePilotManagementCommand(
    { action: "profile.bifrost.disable_rule", ruleName: "local-ppe", dryRun: true },
    { profileManager: manager }
  );
  assert.equal(disableDry.dry_run, true);
  assert.equal(disableDry.currently_active, true);
  assert.equal(manager.calls.some((c) => c.op === "disableBifrostRule"), false);

  const disabled = await executeProfilePilotManagementCommand(
    { action: "profile.bifrost.disable_rule", ruleName: "local-ppe" },
    { profileManager: manager }
  );
  assert.equal(disabled.changed, true);
  assert.equal(disabled.bifrost.mainRules.length, 0);
  assert.equal(JSON.stringify(disabled).includes(secretPass), false);

  // Native profile rejected for proxy set
  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.proxy.set", selector: "native:Default", config: { kind: "direct" } },
      { profileManager: manager }
    ),
    (err) => err.code === "PROFILE_CLI_MANAGED_ONLY"
  );
});

test("agent-access, tag, pin/unpin, order (main/mini), shortcut, suggest-port, focus, frontmost, connect-system", async () => {
  const manager = createFakeManager();
  const shortcutHookCalls = [];

  // Agent access read + block + allow
  const accessBefore = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "agent-access", "isolated:alpha"]).command,
    { profileManager: manager }
  );
  assert.equal(accessBefore.agent_access, "allowed");
  const blocked = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "agent-access", "isolated:alpha", "block"]).command,
    { profileManager: manager }
  );
  assert.equal(blocked.changed, true);
  assert.equal(blocked.agent_access, "blocked");
  const allowed = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "agent-settings", "isolated:alpha", "--allow"]).command,
    { profileManager: manager }
  );
  assert.equal(allowed.agent_access, "allowed");

  // Tag set, read, clear
  const tagged = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "tag", "isolated:alpha", "checkout-qa"]).command,
    { profileManager: manager }
  );
  assert.equal(tagged.project_tag, "checkout-qa");
  const tagCleared = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "tag", "isolated:alpha", "--clear"]).command,
    { profileManager: manager }
  );
  assert.equal(tagCleared.project_tag, null);

  // Pin & unpin (works on native profiles too)
  const pinned = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "pin", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(pinned.pinned, true);
  assert.deepEqual(pinned.mini_profile_ids, ["native:Default"]);
  const unpinned = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "unpin", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(unpinned.pinned, false);

  // Main and Mini order set, get, clear
  const mainOrder = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "order", "main", "Alpha", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.deepEqual(mainOrder.order, ["isolated:alpha", "native:Default"]);
  const miniOrder = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "order", "set", "--scope", "mini", "native:Default", "Alpha"]).command,
    { profileManager: manager }
  );
  assert.deepEqual(miniOrder.order, ["native:Default", "isolated:alpha"]);
  const allOrders = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "order"]).command,
    { profileManager: manager }
  );
  assert.deepEqual(allOrders.main_profile_order, ["isolated:alpha", "native:Default"]);
  assert.deepEqual(allOrders.mini_profile_order, ["native:Default", "isolated:alpha"]);
  const clearedOrder = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "order", "main", "--clear"]).command,
    { profileManager: manager }
  );
  assert.deepEqual(clearedOrder.order, []);

  // Shortcut set, hook delegation, invalid rejection, clear
  const setShortcut = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "shortcut", "isolated:alpha", "Ctrl+Alt+1"]).command,
    {
      profileManager: manager,
      setQuickLaunchShortcut: async (id, shortcut) => {
        shortcutHookCalls.push({ id, shortcut });
        await manager.setQuickLaunchShortcut(id, shortcut);
      }
    }
  );
  assert.equal(setShortcut.quick_launch_shortcut, "Control+Alt+1");
  assert.deepEqual(shortcutHookCalls, [{ id: "isolated:alpha", shortcut: "Control+Alt+1" }]);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      parseProfilePilotCliArgs(["browser", "profile", "shortcut", "isolated:alpha", "A"]).command,
      { profileManager: manager }
    ),
    (err) => err.code === "QUICK_LAUNCH_INVALID"
  );

  const clearedShortcut = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "shortcut", "isolated:alpha", "--clear"]).command,
    { profileManager: manager }
  );
  assert.equal(clearedShortcut.quick_launch_shortcut, null);

  // Suggest port, focus, frontmost, connect-system
  const port = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "suggest-port", "9223"]).command,
    { profileManager: manager }
  );
  assert.equal(port.preferred_port, 9223);
  assert.equal(port.preferred_available, false);
  assert.equal(port.port, 9226);

  const focused = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "focus", "isolated:alpha"]).command,
    { profileManager: manager }
  );
  assert.equal(focused.focused, true);

  const frontmostNative = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "frontmost", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(frontmostNative.frontmost, true);
  assert.equal(frontmostNative.window_activation, "foreground");

  const connected = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "connect-system", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(connected.connected, true);
});

test("external instances, CDP clients, takeover/resume/history, sync-diff, and clone fleet with --dry-run/--yes guards", async () => {
  const manager = createFakeManager();

  // External list, focus, guarded close
  const extList = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "external", "list"]).command,
    { profileManager: manager }
  );
  assert.equal(extList.count, 1);
  assert.equal(extList.external_instances[0].pid, 7788);

  const extFocus = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "external", "focus", "/tmp/external-chrome-1"]).command,
    { profileManager: manager }
  );
  assert.equal(extFocus.focused, true);

  const extCloseDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "external", "close", "/tmp/external-chrome-1", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(extCloseDry.dry_run, true);
  assert.equal(extCloseDry.instance.pid, 7788);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      parseProfilePilotCliArgs(["browser", "profile", "external", "close", "/tmp/external-chrome-1"]).command,
      { profileManager: manager }
    ),
    (err) => err.code === "EXTERNAL_INSTANCE_CLOSE_CONFIRMATION_REQUIRED"
  );

  const extClosed = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "external", "close", "/tmp/external-chrome-1", "--yes"]).command,
    { profileManager: manager }
  );
  assert.equal(extClosed.closed, true);

  // CDP clients list + guarded disconnect
  const cdpClients = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "cdp", "clients", "isolated:alpha"]).command,
    { profileManager: manager }
  );
  assert.equal(cdpClients.count, 2);

  const discDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "cdp", "disconnect", "isolated:alpha", "4410", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(discDry.dry_run, true);
  assert.equal(discDry.client.pid, 4410);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      parseProfilePilotCliArgs(["browser", "profile", "cdp", "disconnect", "isolated:alpha", "4410"]).command,
      { profileManager: manager }
    ),
    (err) => err.code === "CDP_CLIENT_DISCONNECT_CONFIRMATION_REQUIRED"
  );

  const disconnected = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "cdp", "disconnect", "isolated:alpha", "4410", "--yes"]).command,
    { profileManager: manager }
  );
  assert.equal(disconnected.disconnected_pid, 4410);

  // Takeover dry-run, live takeover, resume, history with profile filter & limit
  const toDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "takeover", "isolated:alpha", "--session", "cc-2", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(toDry.dry_run, true);
  assert.equal(toDry.target_count, 1);

  const takenOver = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "takeover", "isolated:alpha", "--session", "cc-2"]).command,
    { profileManager: manager }
  );
  assert.equal(takenOver.success_count, 1);
  assert.equal(takenOver.all_stopped, true);

  const resumed = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "resume", "isolated:alpha", "--session", "cc-2"]).command,
    { profileManager: manager }
  );
  assert.equal(resumed.all_resumed, true);

  const hist = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "takeover-history", "--profile", "isolated:alpha", "--limit", "1"]).command,
    { profileManager: manager }
  );
  assert.equal(hist.count, 1);
  assert.equal(hist.total, 2);
  assert.equal(hist.history[0].profileId, "isolated:alpha");

  // Sync diff
  const diff = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "sync-diff", "native:Default", "isolated:alpha"]).command,
    { profileManager: manager }
  );
  assert.equal(diff.diff.summary.changed_count, 1);
  assert.equal(diff.diff.summary.syncable_count, 1);

  // Clone fleet: list, refresh, guarded reset, guarded recycle, launch
  const clones = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "list", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(clones.count, 2);

  const refreshDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "refresh", "native:Default", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(refreshDry.dry_run, true);
  assert.equal(refreshDry.planned_count, 2);

  const refreshed = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "refresh", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(refreshed.refreshed_count, 2);

  const resetDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "reset", "isolated:clone-1", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(resetDry.dry_run, true);
  assert.equal(resetDry.diff.summary.syncable_count, 1);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      parseProfilePilotCliArgs(["browser", "profile", "clones", "reset", "isolated:clone-1"]).command,
      { profileManager: manager }
    ),
    (err) => err.code === "CLONE_RESET_CONFIRMATION_REQUIRED"
  );

  const resetDone = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "reset", "isolated:clone-1", "--yes"]).command,
    { profileManager: manager }
  );
  assert.equal(resetDone.copied_count, 1);

  const launchDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "launch", "native:Default", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(launchDry.dry_run, true);
  assert.equal(launchDry.planned_count, 2);

  const launched = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "launch", "native:Default"]).command,
    { profileManager: manager }
  );
  assert.equal(launched.launched_count, 1);
  assert.equal(launched.failed_count, 1);

  const recycleDry = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "recycle", "--days", "14", "--dry-run"]).command,
    { profileManager: manager }
  );
  assert.equal(recycleDry.dry_run, true);
  assert.equal(recycleDry.candidate_count, 1);
  assert.equal(recycleDry.candidates[0].id, "isolated:clone-1");

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      parseProfilePilotCliArgs(["browser", "profile", "clones", "recycle", "--days", "14"]).command,
      { profileManager: manager }
    ),
    (err) => err.code === "CLONE_RECYCLE_CONFIRMATION_REQUIRED"
  );

  const recycled = await executeProfilePilotManagementCommand(
    parseProfilePilotCliArgs(["browser", "profile", "clones", "recycle", "--days", "14", "--yes"]).command,
    { profileManager: manager }
  );
  assert.equal(recycled.deleted_count, 1);
  assert.equal(recycled.deleted[0].profile_id, "isolated:clone-1");
});

test("end-to-end management socket round-trip for advanced profile, bifrost, help, and sibling compatibility", async () => {
  const manager = createFakeManager();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-adv-"));
  const home = path.join(root, "h");
  const control = path.join(root, "c");
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: control };

  const server = await startProfilePilotManagementServer({
    profileManager: manager,
    homeDir: home,
    env,
    appVersion: "test-adv"
  });

  try {
    // 1. Help text includes advanced sections (both browser profile --help and browser bifrost --help)
    const helpOut = captureIo();
    assert.equal(await runProfilePilotCli(["browser", "profile", "--help"], helpOut.io, { homeDir: home, env }), 0);
    assert.match(helpOut.stdout, /proxy set/);
    assert.match(helpOut.stdout, /clones recycle/);
    assert.match(helpOut.stdout, /takeover-history/);

    const bfHelp = captureIo();
    assert.equal(await runProfilePilotCli(["browser", "bifrost", "--help"], bfHelp.io, { homeDir: home, env }), 0);
    assert.match(bfHelp.stdout, /ppilot browser bifrost status/);

    // 2. Real socket call: ppilot browser bifrost status --json (redacted!)
    const bfOut = captureIo();
    assert.equal(await runProfilePilotCli(["browser", "bifrost", "status", "--json"], bfOut.io, { homeDir: home, env }), 0);
    const bfJson = JSON.parse(bfOut.stdout);
    assert.equal(bfJson.ok, true);
    assert.equal(bfJson.data.bifrost.running, true);
    assert.equal(bfOut.stdout.includes("TopSecretPass99!"), false);

    // 3. Real socket call: ppilot browser profile readiness isolated:alpha --json
    const readyOut = captureIo();
    assert.equal(await runProfilePilotCli(["browser", "profile", "readiness", "isolated:alpha", "--target-url", "console.example.com", "--json"], readyOut.io, { homeDir: home, env }), 0);
    const readyJson = JSON.parse(readyOut.stdout);
    assert.equal(readyJson.ok, true);
    assert.equal(readyJson.data.readiness.overall, "ready");

    // 4. Real socket call: guarded destructive failure returns exit 1 with clear error code
    const unconfirmed = captureIo();
    assert.equal(await runProfilePilotCli(["browser", "profile", "clones", "recycle", "--days", "14", "--json"], unconfirmed.io, { homeDir: home, env }), 1);
    assert.equal(JSON.parse(unconfirmed.stderr).error.code, "CLONE_RECYCLE_CONFIRMATION_REQUIRED");

    // 5. Sibling compatibility: existing profile list & get still work identically
    const listOut = captureIo();
    assert.equal(await runProfilePilotCli(["profile", "list", "--json"], listOut.io, { homeDir: home, env }), 0);
    const listJson = JSON.parse(listOut.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.data.profiles.length, 4);
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
