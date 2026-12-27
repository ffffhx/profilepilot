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
const { browserCliHelp } = require("../dist/main/browser-cli.js");
const {
  formatHumanSuccess,
  parseProfilePilotCliArgs,
  runProfilePilotCli
} = require("../dist/main/profilepilot-cli.js");

function makeProfile(overrides = {}) {
  return {
    id: "isolated:work",
    name: "Work",
    source: "isolated",
    dirName: "work",
    path: "/tmp/profiles/work",
    userDataDir: "/tmp/profiles/work",
    profileDataPath: "/tmp/profiles/work/Default",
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
    agentActivity: null,
    ...overrides
  };
}

function createFakeManager(options = {}) {
  let next = 1;
  const calls = [];
  let profiles = [
    makeProfile({ id: "native:Default", name: "系统默认 Profile", source: "native", dirName: "Default", isDefault: true, deletable: false }),
    makeProfile({ id: "native:Profile 1", name: "Work Chrome", source: "native", dirName: "Profile 1", deletable: true }),
    makeProfile({ id: "isolated:alpha", name: "Alpha", source: "isolated", dirName: "alpha" }),
    makeProfile({ id: "isolated:beta", name: "Beta", source: "isolated", dirName: "beta" })
  ];
  const state = () => ({ profiles });

  return {
    calls,
    setProfiles(nextProfiles) { profiles = nextProfiles; },
    async getState() { return state(); },
    async setDefaultProfile() {},
    async createProfile(input) {
      const name = typeof input === "string" ? input : input.name;
      const id = `created-${next++}`;
      const dirName = `created-${id}`;
      profiles.push(makeProfile({ id: `isolated:${id}`, name, dirName }));
      return { id, name, dirName, createdAt: new Date().toISOString(), lastLaunchedAt: null };
    },
    async renameProfile(id, name) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, name } : p));
    },
    async configureProfileBrowser(id, hideAutomation) {
      profiles = profiles.map((p) => (p.id === id ? { ...p, hideAutomation } : p));
    },
    async launchProfile(id) {
      calls.push({ op: "launchProfile", id });
      const autoPort = options.autoCdpPorts?.[id] ?? null;
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: true, cdpPort: autoPort } : p));
    },
    async launchProfileWithCdp(id, portInput) {
      calls.push({ op: "launchProfileWithCdp", id, portInput });
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: true, cdpPort: portInput ?? p.fixedCdpPort ?? 9223 } : p));
    },
    async closeProfile(id) {
      calls.push({ op: "closeProfile", id });
      profiles = profiles.map((p) => (p.id === id ? { ...p, running: false, cdpPort: null } : p));
    },
    async deleteProfile(id) {
      const deletedProfile = profiles.find((p) => p.id === id);
      profiles = profiles.filter((p) => p.id !== id);
      return { deletedProfile, trashPath: `/Trash/${deletedProfile.dirName}`, state: state() };
    },
    async cloneProfiles(request) {
      calls.push({ op: "cloneProfiles", request });
      const created = [];
      let port = request.basePort ?? 9223;
      for (let i = 0; i < request.count; i += 1) {
        const id = `clone-${next++}`;
        const name = `${request.namePrefix || "Clone"}-${i + 1}`;
        const profileId = `isolated:${id}`;
        const launched = Boolean(request.launchAfter);
        profiles.push(makeProfile({
          id: profileId,
          name,
          dirName: id,
          clonedFromProfileId: request.sourceProfileId,
          fixedCdpPort: port,
          running: launched,
          cdpPort: launched ? port : null
        }));
        created.push({ profileId, name, port, launched });
        port += 1;
      }
      return { sourceProfileId: request.sourceProfileId, created, state: state() };
    },
    async inspectAccountSyncDiff(request) {
      calls.push({ op: "inspectAccountSyncDiff", request });
      const items = options.syncDiffItems || [
        { label: "Cookies", relativePath: "Cookies", status: "changed", reason: "源和目标不同，本次会同步" },
        { label: "书签", relativePath: "Bookmarks", status: "same", reason: "已一致，本次无需同步" }
      ];
      const changedCount = items.filter((i) => i.status === "changed").length;
      const targetMissingCount = items.filter((i) => i.status === "target_missing").length;
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        items,
        summary: {
          changedCount,
          sameCount: items.filter((i) => i.status === "same").length,
          sourceMissingCount: items.filter((i) => i.status === "source_missing").length,
          targetMissingCount,
          syncableCount: changedCount + targetMissingCount
        }
      };
    },
    async syncAccount(request) {
      calls.push({ op: "syncAccount", request });
      const copiedItems = options.syncCopiedItems ?? [{ label: "Cookies", relativePath: "Cookies" }];
      const skippedItems = [{ label: "插件安装状态", relativePath: "Preferences / Secure Preferences", reason: "保留目标插件" }];
      if (request.launchTarget) {
        profiles = profiles.map((p) => (p.id === request.targetProfileId ? { ...p, running: true } : p));
      }
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        copiedItems,
        skippedItems,
        launchedTarget: Boolean(request.launchTarget),
        restoredTargetTabs: 0,
        state: state()
      };
    },
    async scanProfileExtensions(profileId) {
      calls.push({ op: "scanProfileExtensions", profileId });
      return { profileId, extensions: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Demo Ext" }] };
    },
    async inspectExtensionMigrationDiff(request) {
      calls.push({ op: "inspectExtensionMigrationDiff", request });
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        items: [],
        targetOnlyItems: [],
        summary: { missingCount: 1, changedCount: 0, sameCount: 0, needsInstallPageCount: 0, cdpLoadCount: 1, manualLoadCount: 0, unsupportedCount: 0, targetOnlyCount: 0 }
      };
    },
    async migrateExtensions(request) {
      calls.push({ op: "migrateExtensions", request });
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        copiedExtensions: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Demo Ext" }],
        loadedLocalExtensions: [{ id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Demo Ext" }],
        skippedExtensions: [],
        manualLoadExtensions: [],
        openedInstallPages: []
      };
    }
  };
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write(chunk) { stdout += String(chunk); } },
      stderr: { write(chunk) { stderr += String(chunk); } }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

test("CLI parser supports clone, import, sync, and account-sync with browser/legacy parity and validation", () => {
  const cases = [
    ["clone", "native:Default", "--name", "Agent", "--count", "2", "--base-port", "9300", "--include-extensions", "--launch", "--dry-run", "--json"],
    ["import", "native:Default", "--name=Imported", "--base-port=9400", "--include-extensions", "--dry-run", "--json"],
    ["import", "--all", "--name-prefix", "Sys", "--launch", "--json"],
    ["sync", "native:Default", "isolated:alpha", "--all", "--include-extensions", "--launch", "--dry-run", "--json"],
    ["account-sync", "--from", "native:Default", "--to", "isolated:alpha", "--only-extensions", "--json"]
  ];
  for (const args of cases) {
    assert.deepEqual(
      parseProfilePilotCliArgs(["browser", "profile", ...args]),
      parseProfilePilotCliArgs(["profile", ...args])
    );
  }

  assert.deepEqual(
    parseProfilePilotCliArgs(["browser", "profile", "account-sync", "native:Default", "isolated:alpha", "--json"]),
    parseProfilePilotCliArgs(["browser", "profile", "sync", "native:Default", "isolated:alpha", "--json"])
  );

  assert.throws(() => parseProfilePilotCliArgs(["profile", "clone"]), /clone 需要源/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "clone", "native:Default", "--count", "25"]), /1-20/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "clone", "native:Default", "--base-port", "80"]), /1024-65535/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "import"]), /import 需要/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "import", "native:Default", "--all"]), /不能同时/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "sync", "native:Default"]), /sync 需要目标/);
});

test("CLI help clearly differentiates create vs clone, import, and sync across all help entrypoints", async () => {
  const profileHelp = captureIo();
  assert.equal(await runProfilePilotCli(["browser", "profile", "--help"], profileHelp.io), 0);
  assert.match(profileHelp.stdout, /create.*空/);
  assert.match(profileHelp.stdout, /clone/);
  assert.match(profileHelp.stdout, /import/);
  assert.match(profileHelp.stdout, /sync.*account-sync/);
  assert.match(profileHelp.stdout, /live_web_auth_verified/);
  assert.match(profileHelp.stdout, /effective_launch_mode/);

  const topHelp = captureIo();
  assert.equal(await runProfilePilotCli(["--help"], topHelp.io), 0);
  assert.match(topHelp.stdout, /profile clone/);
  assert.match(topHelp.stdout, /profile import/);
  assert.match(topHelp.stdout, /profile sync/);
  assert.match(topHelp.stdout, /create 仅建空目录/);

  assert.match(browserCliHelp, /profile clone/);
  assert.match(browserCliHelp, /profile import/);
  assert.match(browserCliHelp, /profile sync/);
});

test("clone / import / sync keep login notices separate from successful local copies", async () => {
  const { loginFailure, loginProgress } = require("../dist/shared/login-notice.js");
  const manager = createFakeManager();
  const context = { profileManager: manager, platform: "darwin" };
  const clone = manager.cloneProfiles.bind(manager);
  const sync = manager.syncAccount.bind(manager);
  const missing = loginFailure("unavailable");
  const pending = loginProgress(false);
  manager.cloneProfiles = async request => {
    const result = await clone(request);
    result.created[0].loginNotice = missing;
    if (result.created[1]) result.created[1].loginNotice = pending;
    return result;
  };
  const source = "native:Default";
  for (const action of ["profile.clone", "profile.import"]) {
    const data = await executeProfilePilotManagementCommand({ action, source, count: 2 }, context);
    assert.equal(data.sync_status.local_data_synced, true);
    assert.equal(data.sync_status.live_web_auth_verified, false);
    assert.deepEqual((data.created ?? data.items)[0].login_notice, missing);
    const text = formatHumanSuccess({ ok: true, data }, action);
    assert.match(text, /登录没有带过去/);
    if (data.created) {
      assert.deepEqual(data.created[1].login_notice, pending);
      assert.match(text, /暂存/);
    }
  }
  for (const notice of [missing, pending, loginFailure("empty"), loginProgress(true)]) {
    manager.syncAccount = async request => ({ ...(await sync(request)), loginNotice: notice });
    const action = "profile.sync";
    const data = await executeProfilePilotManagementCommand({ action, source, target: "isolated:alpha" }, context);
    assert.deepEqual(data.account_sync.login_notice, notice);
    assert.equal(data.sync_status.live_web_auth_verified, false);
    assert.ok(formatHumanSuccess({ ok: true, data }, action).includes(notice.message));
  }
});

test("clone and import output tells the user Google login was left behind", async () => {
  const { googleLoginSkipped, loginProgress } = require("../dist/shared/login-notice.js");
  const manager = createFakeManager();
  const clone = manager.cloneProfiles.bind(manager);
  const skipped = googleLoginSkipped(loginProgress(true));
  manager.cloneProfiles = async request => {
    const result = await clone(request);
    result.created[0].loginNotice = skipped;
    return result;
  };
  for (const action of ["profile.clone", "profile.import"]) {
    const data = await executeProfilePilotManagementCommand(
      { action, source: "native:Default", count: 1 }, { profileManager: manager, platform: "darwin" });
    assert.equal((data.created ?? data.items)[0].login_notice.googleSkipped, true);
    assert.match(data.sync_status.summary, /Google 账号的登录没有带过去/);
    const text = formatHumanSuccess({ ok: true, data }, action);
    assert.match(text, /登录数据已处理，尚未验证网站登录状态/);
    assert.match(text, /Google 账号的登录没有带过去.*请在副本里单独登录 Google/);
  }
});

test("profile sync leaves Google behind by default, carries it only with --include-google, and says which", async () => {
  const { googleLoginIncluded, googleLoginSkipped, loginProgress } = require("../dist/shared/login-notice.js");
  const cli = (...flags) => parseProfilePilotCliArgs(["browser", "profile", "sync", "native:Default", "isolated:alpha", ...flags]).command;
  assert.equal(cli("--json").includeGoogleLogin, undefined);
  assert.equal(cli("--include-google", "--json").includeGoogleLogin, true);
  assert.throws(() => cli("--only-extensions", "--include-google"), /--include-google 只对账号数据同步有效/);

  const manager = createFakeManager();
  const sync = manager.syncAccount.bind(manager);
  const run = (command, platform = "darwin") => executeProfilePilotManagementCommand(
    { action: "profile.sync", source: "native:Default", target: "isolated:alpha", ...command }, { profileManager: manager, platform });
  const lastRequest = () => manager.calls.filter(call => call.op === "syncAccount").at(-1).request;

  manager.syncAccount = async request => ({ ...(await sync(request)), loginNotice: googleLoginSkipped(loginProgress(true), "sync") });
  let data = await run({});
  assert.equal("includeGoogleLogin" in lastRequest(), false);
  assert.equal(data.google_login.policy, "skipped_by_default");
  assert.match(data.google_login.note, /同步默认不带 Google 账号的登录.*可能.*没有用真实账号验证过.*其他网站照旧同步.*--include-google/);
  assert.equal(data.account_sync.login_notice.googleSkipped, true);
  assert.match(formatHumanSuccess({ ok: true, data }, "profile.sync"), /本地数据同步完成.*Google 账号的登录没有带过去：同步默认不带 Google 登录/);

  manager.syncAccount = async request => ({ ...(await sync(request)), loginNotice: googleLoginIncluded(loginProgress(true)) });
  data = await run({ includeGoogleLogin: true });
  assert.equal(lastRequest().includeGoogleLogin, true);
  assert.equal(data.google_login.policy, "included_on_request");
  assert.match(data.google_login.note, /已按 --include-google 带上.*可能让来源资料的 Google 被登出/);
  assert.equal(data.account_sync.login_notice.googleIncluded, true);
  assert.match(data.sync_status.summary, /已按你的选择带上 Google 账号的登录/);

  // A preview states the default without touching anything.
  const before = manager.calls.filter(call => call.op === "syncAccount").length;
  data = await run({ dryRun: true });
  assert.equal(manager.calls.filter(call => call.op === "syncAccount").length, before);
  assert.equal(data.google_login.policy, "skipped_by_default");
  assert.match(data.sync_status.summary, /Dry run only.*同步默认不带 Google 账号的登录.*--include-google/);
  assert.match(formatHumanSuccess({ ok: true, data }, "profile.sync"), /同步默认不带 Google 账号的登录/);

  // Outside macOS system Chrome nothing is filtered, and the result says so instead of implying a skip.
  manager.syncAccount = sync;
  data = await run({}, "win32");
  assert.equal(data.google_login.policy, "not_filtered");
  assert.match(data.google_login.note, /不在默认跳过 Google 的范围内/);
  data = await run({ source: "isolated:beta" });
  assert.equal(data.google_login.policy, "not_filtered");
  data = await run({ source: "isolated:beta", dryRun: true });
  assert.doesNotMatch(data.sync_status.summary, /Google/);

  data = await run({ onlyExtensions: true });
  assert.equal("google_login" in data, false);
  await assert.rejects(run({ onlyExtensions: true, includeGoogleLogin: true }),
    error => error.code === "PROFILE_SYNC_GOOGLE_OPTION_INVALID");

  const help = captureIo();
  assert.equal(await runProfilePilotCli(["browser", "profile", "--help"], help.io), 0);
  assert.match(help.stdout, /profile sync .*\[--include-google\]/);
  assert.match(help.stdout, /同步默认不带 Google 账号的登录.*可能.*没有用真实账号验证过.*其他网站照旧同步.*--include-google/);
  assert.match(browserCliHelp, /profile sync .*\[--include-google\]/);
});

test("profile.clone supports non-destructive dry-run, live execution, and sync status transparency", async () => {
  const manager = createFakeManager();
  let mutations = 0;

  const dryWin = await executeProfilePilotManagementCommand(
    { action: "profile.clone", source: "native:Default", count: 2, namePrefix: "Agent", includeExtensions: true, dryRun: true },
    { profileManager: manager, platform: "win32", onMutation: () => { mutations += 1; } }
  );
  assert.equal(dryWin.dry_run, true);
  assert.equal(dryWin.changed, false);
  assert.equal(dryWin.clone_mode, "windows-native-template");
  assert.deepEqual(dryWin.planned_names, ["Agent-1", "Agent-2"]);
  assert.equal(dryWin.source_extension_count, 1);
  assert.equal(dryWin.sync_status.local_data_synced, false);
  assert.equal(dryWin.sync_status.live_web_auth_verified, false);
  assert.equal(mutations, 0);
  assert.equal(manager.calls.some((c) => c.op === "cloneProfiles"), false);

  const cloned = await executeProfilePilotManagementCommand(
    { action: "profile.clone", source: "isolated:alpha", count: 2, namePrefix: "Worker", basePort: 9300, launchAfter: true },
    { profileManager: manager, platform: "darwin", onMutation: () => { mutations += 1; } }
  );
  assert.equal(cloned.dry_run, false);
  assert.equal(cloned.changed, true);
  assert.equal(cloned.clone_mode, "account-copy");
  assert.equal(cloned.created_count, 2);
  assert.equal(cloned.created[0].port, 9300);
  assert.equal(cloned.created[0].launched, true);
  assert.equal(cloned.sync_status.local_data_synced, true);
  assert.equal(cloned.sync_status.live_web_auth_verified, false);
  assert.equal(cloned.sync_status.verification_required, true);
  assert.equal(mutations, 1);

  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.clone", source: "isolated:alpha", count: 0 }, { profileManager: manager }),
    { code: "INVALID_CLONE_COUNT" }
  );
});

test("profile.import enforces native sources, supports --all and --dry-run, and reuses desktop clone pipeline", async () => {
  const manager = createFakeManager();
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.import", source: "isolated:alpha" }, { profileManager: manager }),
    { code: "PROFILE_IMPORT_NATIVE_REQUIRED" }
  );

  const previewAll = await executeProfilePilotManagementCommand(
    { action: "profile.import", allNative: true, namePrefix: "Imp", dryRun: true },
    { profileManager: manager, platform: "darwin" }
  );
  assert.equal(previewAll.dry_run, true);
  assert.equal(previewAll.planned_count, 2);
  assert.equal(previewAll.sync_status.local_data_synced, false);
  assert.equal(previewAll.sync_status.live_web_auth_verified, false);
  assert.equal(manager.calls.some((c) => c.op === "cloneProfiles"), false);

  const imported = await executeProfilePilotManagementCommand(
    { action: "profile.import", allNative: true, basePort: 9500 },
    { profileManager: manager, platform: "darwin" }
  );
  assert.equal(imported.imported_count, 2);
  assert.deepEqual(imported.items.map((item) => item.port), [9500, 9501]);
  assert.equal(imported.sync_status.local_data_synced, true);
  assert.equal(imported.sync_status.live_web_auth_verified, false);
  assert.equal(imported.sync_status.verification_required, true);
});

test("profile.sync distinguishes local data sync from live web auth, enforces target safety, and supports dry-run & extensions", async () => {
  const manager = createFakeManager();

  // Safety: never overwrite native profile or sync profile onto itself.
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "isolated:alpha", target: "native:Default" }, { profileManager: manager }),
    { code: "PROFILE_CLI_MANAGED_ONLY" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "isolated:alpha", target: "isolated:alpha" }, { profileManager: manager }),
    { code: "INVALID_ACCOUNT_SYNC_PROFILES" }
  );

  const dry = await executeProfilePilotManagementCommand(
    { action: "profile.sync", source: "native:Default", target: "isolated:alpha", includeExtensions: true, dryRun: true },
    { profileManager: manager }
  );
  assert.equal(dry.dry_run, true);
  assert.equal(dry.changed, false);
  assert.equal(dry.account_sync.summary.syncable_count, 1);
  assert.equal(dry.extension_sync.summary.actionable_count, 1);
  assert.equal(dry.sync_status.local_data_synced, false);
  assert.equal(dry.sync_status.local_data_state, "preview_changes_pending");
  assert.equal(dry.sync_status.live_web_auth_verified, false);
  assert.equal(manager.calls.some((c) => c.op === "syncAccount"), false);

  const live = await executeProfilePilotManagementCommand(
    { action: "profile.sync", source: "native:Default", target: "isolated:alpha", onlyChanged: false, includeExtensions: true, launchTarget: true },
    { profileManager: manager }
  );
  assert.equal(live.dry_run, false);
  assert.equal(live.changed, true);
  assert.equal(live.account_sync.copied_count, 1);
  assert.equal(live.extension_sync.copied_count, 1);
  assert.equal(live.sync_status.local_data_synced, true);
  assert.equal(live.sync_status.local_data_state, "synced");
  assert.equal(live.sync_status.live_web_auth_verified, false);
  assert.equal(live.sync_status.verification_required, true);

  const extOnly = await executeProfilePilotManagementCommand(
    { action: "profile.sync", source: "native:Default", target: "isolated:beta", onlyExtensions: true },
    { profileManager: manager }
  );
  assert.equal(extOnly.account_sync, null);
  assert.equal(extOnly.extension_sync.copied_count, 1);
  assert.equal(extOnly.sync_status.local_data_synced, false);
  assert.equal(extOnly.sync_status.local_data_state, "skipped_extensions_only");
  assert.equal(extOnly.sync_status.live_web_auth_verified, false);
});

test("profile.start and profile.get transparently report effective launch mode (migrated-extension auto-CDP + already-running preservation + sibling branches)", async () => {
  const manager = createFakeManager({ autoCdpPorts: { "isolated:alpha": 9229 } });

  // Stopped profile reports effective_launch_mode = "stopped"
  const beforeGet = await executeProfilePilotManagementCommand({ action: "profile.get", selector: "isolated:alpha" }, { profileManager: manager });
  assert.equal(beforeGet.profile.effective_launch_mode, "stopped");

  // Branch A1: standard start auto-enables CDP due to migrated extensions
  const autoCdp = await executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:alpha" }, { profileManager: manager });
  assert.equal(autoCdp.changed, true);
  assert.equal(autoCdp.requested_launch_mode, "standard");
  assert.equal(autoCdp.effective_launch_mode, "cdp");
  assert.equal(autoCdp.launch_mode_reason, "migrated_extensions_auto_cdp");
  assert.equal(autoCdp.cdp_auto_enabled, true);
  assert.match(autoCdp.launch_mode_note, /9229/);
  assert.equal(autoCdp.profile.effective_launch_mode, "cdp");
  const autoCdpHuman = formatHumanSuccess({ version: 1, id: "1", ok: true, data: autoCdp }, "profile.start");
  assert.match(autoCdpHuman, /9229/);

  // Branch A2: already-running CDP profile stays in CDP mode when standard start is called
  const preservedCdp = await executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:alpha" }, { profileManager: manager });
  assert.equal(preservedCdp.changed, false);
  assert.equal(preservedCdp.requested_launch_mode, "standard");
  assert.equal(preservedCdp.effective_launch_mode, "cdp");
  assert.equal(preservedCdp.launch_mode_reason, "already_running_preserved");
  assert.equal(preservedCdp.cdp_auto_enabled, false);
  assert.match(preservedCdp.launch_mode_note, /already running in CDP mode/i);

  // Sibling Branch B1: ordinary standard start stays standard without note
  const standardStart = await executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:beta" }, { profileManager: manager });
  assert.equal(standardStart.changed, true);
  assert.equal(standardStart.requested_launch_mode, "standard");
  assert.equal(standardStart.effective_launch_mode, "standard");
  assert.equal(standardStart.launch_mode_reason, "requested_standard");
  assert.equal(standardStart.cdp_auto_enabled, false);
  assert.equal(standardStart.launch_mode_note, null);

  // Sibling Branch B2: --cdp on running standard profile still throws PROFILE_CDP_RESTART_REQUIRED
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:beta", cdp: true }, { profileManager: manager }),
    { code: "PROFILE_CDP_RESTART_REQUIRED" }
  );

  // Sibling Branch B3: stop + explicit --cdp start works and reports requested_cdp
  const stopped = await executeProfilePilotManagementCommand({ action: "profile.stop", selector: "isolated:beta" }, { profileManager: manager });
  assert.equal(stopped.profile.effective_launch_mode, "stopped");
  const explicitCdp = await executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:beta", cdp: true, cdpPort: 9244 }, { profileManager: manager });
  assert.equal(explicitCdp.requested_launch_mode, "cdp");
  assert.equal(explicitCdp.effective_launch_mode, "cdp");
  assert.equal(explicitCdp.launch_mode_reason, "requested_cdp");
  assert.equal(explicitCdp.cdp_auto_enabled, false);
  assert.equal(explicitCdp.profile.cdp_port, 9244);

  // Sibling Branch B4: existing create/stop/delete continue working
  const created = await executeProfilePilotManagementCommand({ action: "profile.create", name: "Clean Empty" }, { profileManager: manager });
  assert.equal(created.profile.effective_launch_mode, "stopped");
  assert.equal(created.profile.manageable, true);
});

test("protocol timeout budgets allocate extended time for clone, import, and sync", () => {
  assert.ok(profilePilotManagementCommandTimeoutMs({ action: "profile.clone" }) >= 180_000);
  assert.ok(profilePilotManagementCommandTimeoutMs({ action: "profile.import" }) >= 180_000);
  assert.ok(profilePilotManagementCommandTimeoutMs({ action: "profile.sync" }) >= 180_000);
});

test("end-to-end CLI over local management socket handles clone, import, and sync --dry-run JSON output", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-cs-"));
  const managementRoot = path.join(root, "m");
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: managementRoot };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const manager = createFakeManager();
  const handle = await startProfilePilotManagementServer({ profileManager: manager, homeDir: root, env });
  t.after(() => handle.close());

  const syncDry = captureIo();
  assert.equal(await runProfilePilotCli(["browser", "profile", "sync", "native:Default", "isolated:alpha", "--dry-run", "--json"], syncDry.io, { homeDir: root, env }), 0);
  const syncPayload = JSON.parse(syncDry.stdout);
  assert.equal(syncPayload.ok, true);
  assert.equal(syncPayload.data.dry_run, true);
  assert.equal(syncPayload.data.sync_status.local_data_synced, false);
  assert.equal(syncPayload.data.sync_status.live_web_auth_verified, false);

  const importErr = captureIo();
  assert.equal(await runProfilePilotCli(["browser", "profile", "import", "isolated:alpha", "--json"], importErr.io, { homeDir: root, env }), 1);
  const errPayload = JSON.parse(importErr.stderr);
  assert.equal(errPayload.ok, false);
  assert.equal(errPayload.error.code, "PROFILE_IMPORT_NATIVE_REQUIRED");
});
