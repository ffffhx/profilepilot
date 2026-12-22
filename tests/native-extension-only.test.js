const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { loadTsModule } = require("./helpers/load-ts-module.js");

const logic = loadTsModule("src/shared/native-extension-only.ts");

const connected = (profileId, extra = {}) => ({ profileId, connected: true, ownership: "user", taskTabs: true, extensionVersion: "1.0.0", capabilities: [], ...extra });
const disconnected = (profileId) => ({ profileId, connected: false, ownership: "user" });
const denied = { status: "permission_denied", errorCode: "EPERM" };

test("a connected extension is listed even when the system profile list is unreadable", () => {
  const rows = logic.extensionOnlyNativeProfiles([], [connected("native:Profile 1")], denied);
  assert.deepEqual(rows.map(row => [row.profileId, row.dirName, row.state.connected]), [["native:Profile 1", "Profile 1", true]]);
});

test("profiles read from disk are not duplicated by extension reports", () => {
  const rows = logic.extensionOnlyNativeProfiles(
    [{ id: "native:Default", source: "native" }, { id: "isolated:a", source: "isolated" }],
    [connected("native:Default"), connected("native:Profile 2")],
    { status: "ok", errorCode: null }
  );
  assert.deepEqual(rows.map(row => row.profileId), ["native:Profile 2"]);
});

test("duplicate reports collapse into one row and a live connection wins", () => {
  const rows = logic.extensionOnlyNativeProfiles([], [disconnected("native:Work"), connected("native:Work"), disconnected("native:Work")], denied);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state.connected, true);
});

test("disconnected pairings only surface while the profile list cannot be read", () => {
  const states = [disconnected("native:Old")];
  assert.deepEqual(logic.extensionOnlyNativeProfiles([], states, { status: "ok", errorCode: null }), []);
  assert.deepEqual(logic.extensionOnlyNativeProfiles([], states, { status: "missing", errorCode: null }), []);
  assert.deepEqual(logic.extensionOnlyNativeProfiles([], states, undefined), []);
  for (const status of ["permission_denied", "read_error", "invalid"]) {
    assert.equal(logic.extensionOnlyNativeProfiles([], states, { status, errorCode: null }).length, 1, status);
  }
});

test("malformed or non-native profile ids are ignored", () => {
  const rows = logic.extensionOnlyNativeProfiles([], [
    connected("native:../escape"), connected("native:a/b"), connected("native:a\\b"), connected("native:.."),
    connected("native:"), connected("isolated:x"), { connected: true }, null
  ].filter(Boolean), denied);
  assert.deepEqual(rows, []);
});

test("permission notice is macOS-specific on darwin and generic elsewhere", () => {
  const mac = logic.nativeProfileListReadNotice(denied, "darwin");
  assert.match(mac.title, /macOS/);
  assert.match(mac.message, /隐私与安全性 → 完全磁盘访问权限/);
  assert.match(mac.message, /可选/);
  assert.match(mac.message, /退出并重新打开 ProfilePilot/);
  assert.match(mac.message, /不提供启动、同步或删除/);

  const win = logic.nativeProfileListReadNotice({ status: "permission_denied", errorCode: "EACCES" }, "win32");
  assert.doesNotMatch(`${win.title}${win.message}`, /macOS|系统设置|隐私与安全性/);
  assert.match(win.title, /无权读取/);
});

test("normal and empty reads produce no notice; other failures say what happened", () => {
  assert.equal(logic.nativeProfileListReadNotice({ status: "ok", errorCode: null }, "darwin"), null);
  assert.equal(logic.nativeProfileListReadNotice({ status: "missing", errorCode: null }, "darwin"), null);
  assert.equal(logic.nativeProfileListReadNotice(undefined, "darwin"), null);
  const io = logic.nativeProfileListReadNotice({ status: "read_error", errorCode: "EIO" }, "darwin");
  assert.match(io.title, /读取 Chrome 的 Profile 清单失败/);
  assert.match(io.message, /EIO/);
  assert.doesNotMatch(io.message, /隐私与安全性/);
  assert.match(logic.nativeProfileListReadNotice({ status: "invalid", errorCode: null }, "darwin").title, /无法识别/);
});

function loadRenderer(storeOverrides) {
  const store = { selectedId: null, busy: false, busyState: null, openProfileMenuId: null, liveView: {}, liveActiveTab: {}, profileReadiness: {}, profileReadinessLoading: {}, ...storeOverrides };
  const stubs = {
    "src/renderer/experimental-features": { experimentalProxyRoutingEnabled: () => false },
    "../state": { store, dateFormatter: { format: value => value.toISOString() } },
    "src/renderer/state": { store, dateFormatter: { format: value => value.toISOString() } },
    "src/renderer/render/render-root": { render: () => {} },
    "src/renderer/state-actions": { loadState: async () => {} }
  };
  return loadTsModule("src/renderer/render/profiles.ts", { cache: new Map(), stubs });
}

function nativeProfile(overrides = {}) {
  return {
    id: "native:Default", source: "native", browserKind: "chrome", name: "系统默认 Profile", dirName: "Default",
    path: "/tmp/chrome/Default", userDataDir: "/tmp/chrome", profileDataPath: "/tmp/chrome/Default", createdAt: null,
    lastLaunchedAt: null, userName: null, isDefault: true, deletable: false, running: false, windowActivation: "not_running",
    pids: [], browserPids: [], cdpPort: null, cdpUrl: null, fixedCdpPort: null, bifrostProxy: null, upstreamProxy: null,
    directConnection: false, listeningPorts: [], pinnedToMini: false, quickLaunchShortcut: null, clonedFromProfileId: null,
    clonedFromName: null, cloneCount: 0, projectTag: null, agentAccessDisabled: false, cdpClients: [], gatewayControl: null,
    agentBrowserOccupancy: null, livePrimaryUrl: null, liveTabCount: null, cdpContention: null, agentActivity: null,
    ...overrides
  };
}

test("browser Profiles panel shows a read-only row with live connection state and keeps normal rows intact", () => {
  const renderer = loadRenderer({
    state: { platform: "darwin", profiles: [], externalInstances: [], nativeProfileListRead: denied },
    nativeExtensionBrowsers: [connected("native:Profile 1"), connected("native:Default")],
    nativeExtensionService: { status: "connected" },
    nativeExtensionError: null
  });
  const html = renderer.renderProfilesPanel([nativeProfile()], []);
  const rows = html.split("<tr").slice(1);
  const extensionRow = rows.find(row => row.includes('data-extension-only="native:Profile 1"'));
  assert.ok(extensionRow, "extension-only row is rendered");
  assert.equal(rows.filter(row => row.includes("data-extension-only")).length, 1, "Default is not duplicated");
  assert.match(extensionRow, /仅扩展连接/);
  assert.match(extensionRow, />已连接</);
  assert.match(extensionRow, /只读/);
  assert.doesNotMatch(extensionRow, /data-action=|<button|data-profile-row|\/tmp\//);
  assert.match(html, /macOS 未允许读取 Chrome 的 Profile 清单/);

  const normalRow = rows.find(row => row.includes('data-id="native:Default"'));
  assert.match(normalRow, /data-action="select"/);
  assert.match(normalRow, /<button/);
});

test("browser Profiles panel shows a disconnected pairing truthfully and nothing when the connection check failed", () => {
  const renderer = loadRenderer({
    state: { platform: "win32", profiles: [], externalInstances: [], nativeProfileListRead: { status: "permission_denied", errorCode: "EACCES" } },
    nativeExtensionBrowsers: [disconnected("native:Profile 3")],
    nativeExtensionService: { status: "connected" },
    nativeExtensionError: null
  });
  const html = renderer.renderProfilesPanel([], []);
  assert.match(html, /data-extension-only="native:Profile 3"/);
  assert.match(html, /扩展未连接/);
  assert.doesNotMatch(html, /macOS|隐私与安全性/);

  const failed = loadRenderer({
    state: { platform: "darwin", profiles: [], externalInstances: [], nativeProfileListRead: denied },
    nativeExtensionBrowsers: [connected("native:Profile 1")],
    nativeExtensionError: "检测失败"
  });
  assert.deepEqual(failed.currentExtensionOnlyNativeProfiles([]), []);
});

test("Agent settings list extension-only profiles for status and unpairing, never for new authorization", () => {
  const { nativeBrowserSettings } = loadTsModule("src/renderer/native-browser-settings.ts");
  const html = nativeBrowserSettings([], [connected("native:Profile 1")], undefined, undefined, [], { status: "connected" }, denied);
  assert.match(html, /data-extension-only="native:Profile 1"/);
  assert.match(html, /data-disconnect-native="native:Profile 1"/);
  assert.match(html, /未读取到本机 Profile 信息/);
  assert.doesNotMatch(html, /<option value="native:Profile 1"/);
});

test("Local State reads are classified instead of silently returning an empty list", async (t) => {
  const chrome = loadTsModule("src/main/chrome-launch.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-local-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const missing = await chrome.scanNativeChromeProfilesWithStatus(path.join(root, "absent"));
  assert.deepEqual(missing, { profiles: [], metadata: { status: "missing", errorCode: null } });

  const invalidDir = path.join(root, "invalid");
  fs.mkdirSync(invalidDir);
  fs.writeFileSync(path.join(invalidDir, "Local State"), "{not json");
  assert.deepEqual((await chrome.scanNativeChromeProfilesWithStatus(invalidDir)).metadata, { status: "invalid", errorCode: null });

  const okDir = path.join(root, "ok");
  fs.mkdirSync(okDir);
  fs.writeFileSync(path.join(okDir, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Person 1" }, "Profile 1": { name: "Work" }, "../bad": { name: "x" } } } }));
  const ok = await chrome.scanNativeChromeProfilesWithStatus(okDir);
  assert.equal(ok.metadata.status, "ok");
  assert.deepEqual(ok.profiles.map(profile => profile.dirName), ["Default", "Profile 1"]);
  assert.deepEqual((await chrome.scanChromeProfilesInDir(okDir)).map(profile => profile.dirName), ["Default", "Profile 1"]);

  const emptyDir = path.join(root, "empty");
  fs.mkdirSync(emptyDir);
  fs.writeFileSync(path.join(emptyDir, "Local State"), JSON.stringify({ profile: {} }));
  assert.deepEqual(await chrome.scanNativeChromeProfilesWithStatus(emptyDir), { profiles: [], metadata: { status: "ok", errorCode: null } });

  const ioDir = path.join(root, "io");
  fs.mkdirSync(path.join(ioDir, "Local State"), { recursive: true }); // reading a directory fails with EISDIR
  const io = await chrome.scanNativeChromeProfilesWithStatus(ioDir);
  assert.equal(io.metadata.status, "read_error");
  assert.equal(typeof io.metadata.errorCode, "string");
  assert.deepEqual(io.profiles, []);

  const canDropPermissions = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  if (canDropPermissions) {
    const deniedDir = path.join(root, "denied");
    fs.mkdirSync(deniedDir);
    const file = path.join(deniedDir, "Local State");
    fs.writeFileSync(file, JSON.stringify({ profile: { info_cache: { Default: {} } } }));
    fs.chmodSync(file, 0o000);
    let result;
    try { result = await chrome.scanNativeChromeProfilesWithStatus(deniedDir); }
    finally { fs.chmodSync(file, 0o600); }
    assert.equal(result.metadata.status, "permission_denied");
    assert.match(result.metadata.errorCode, /^(EACCES|EPERM)$/);
    assert.deepEqual(result.profiles, []);
  }
});

test("ppilot profile list explains an unreadable system profile list without changing normal output", () => {
  const cli = loadTsModule("src/main/profilepilot-cli.ts");
  const profiles = [{ id: "isolated:a", name: "Work", running: false, agent_access: "allowed" }];
  const normal = cli.formatHumanSuccess({ ok: true, data: { profiles } }, "profile.list");
  assert.doesNotMatch(normal, /注意/);
  const deniedText = cli.formatHumanSuccess({ ok: true, data: { profiles, native_profile_metadata: { status: "permission_denied", error_code: "EPERM" } } }, "profile.list");
  assert.match(deniedText, /无读取权限/);
  assert.match(deniedText, /ppilot browser status/);
  const listed = cli.formatHumanSuccess({ ok: true, data: { profiles, native_profile_metadata: { status: "permission_denied", error_code: "EPERM" },
    extension_only_profiles: [{ id: "native:Profile 1", name: "Profile 1", source: "native", connection: "extension", connected: true, manageable: false }] } }, "profile.list");
  assert.match(listed, /已连接\s+仅扩展连接\s+Profile 1\s+native:Profile 1/);
  assert.match(listed, /上面列出的是扩展上报的连接/);
  assert.match(listed, /只读，可用 ppilot browser --profile 使用/);
  const offline = cli.formatHumanSuccess({ ok: true, data: { profiles: [], extension_only_profiles: [{ id: "native:Old", name: "Old", connected: false }] } }, "profile.list");
  assert.match(offline, /未连接.*native:Old.*扩展当前未连接/);
  assert.doesNotMatch(offline, /可用 ppilot browser/);
  if (process.platform === "darwin") assert.match(listed, /完全磁盘访问权限/);
  else assert.doesNotMatch(listed, /完全磁盘访问权限|系统设置/);
  const onlyExtension = cli.formatHumanSuccess({ ok: true, data: { profiles: [], extension_only_profiles: [{ id: "native:Default", name: "Default", connected: true }] } }, "profile.list");
  assert.doesNotMatch(onlyExtension, /没有可用 Profile/);
  assert.match(onlyExtension, /native:Default/);
  const empty = cli.formatHumanSuccess({ ok: true, data: { profiles: [], native_profile_metadata: { status: "read_error", error_code: "EIO" } } }, "profile.list");
  assert.match(empty, /没有可用 Profile。\n注意：.*读取失败 EIO/);
});

test("profile.list reports connected system profiles separately from manageable profiles", async () => {
  const { executeProfilePilotManagementCommand } = loadTsModule("src/main/profilepilot-management-server.ts", {
    stubs: { electron: { app: { getAppMetrics: () => [], getPath: () => "" } } }
  });
  const isolated = nativeProfile({ id: "isolated:a", source: "isolated", name: "Work", isDefault: false });
  const state = { profiles: [isolated], defaultProfile: null, nativeProfileListRead: denied };
  const run = (options = {}) => executeProfilePilotManagementCommand({ action: "profile.list" }, {
    profileManager: { getState: async () => state }, getNativeBrowserStates: () => [connected("native:Profile 1")], ...options
  });
  const result = await run();
  assert.deepEqual(result.profiles.map(profile => profile.id), ["isolated:a"], "agent selection never sees extension-only rows");
  assert.deepEqual(result.extension_only_profiles, [{ id: "native:Profile 1", name: "Profile 1", source: "native", connection: "extension", connected: true, manageable: false, metadata_available: false }]);
  assert.deepEqual(result.native_profile_metadata, { status: "permission_denied", error_code: "EPERM" });

  state.nativeProfileListRead = { status: "ok", errorCode: null };
  state.profiles = [isolated, nativeProfile({ id: "native:Profile 1", dirName: "Profile 1", isDefault: false })];
  const readable = await run();
  assert.equal(readable.extension_only_profiles, undefined, "a profile read from disk is not duplicated");
  assert.equal(readable.native_profile_metadata, undefined);
  const failing = await run({ getNativeBrowserStates: () => { throw new Error("service unavailable"); } });
  assert.equal(failing.extension_only_profiles, undefined);
});
