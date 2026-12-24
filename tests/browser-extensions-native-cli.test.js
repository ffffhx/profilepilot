const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadCli } = require("./cli-test-build.cjs");

const EXT_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const EXT_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+XioAAAAASUVORK5CYII=";
const SAMPLE_JPEG_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

const { runBrowserCli } = loadCli("src/main/browser-cli.ts");
const { runProfilePilotCli } = loadCli("src/main/profilepilot-cli.ts");
const {
  startProfilePilotManagementServer,
  executeProfilePilotManagementCommand
} = loadCli("src/main/profilepilot-management-server.ts");

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

function makeFixture(overrides = {}) {
  const calls = [];
  let mutationCount = 0;
  let canPair = overrides.canPair ?? true;

  const profiles = overrides.profiles || [
    {
      id: "native:Default",
      name: "Default",
      source: "native",
      running: true,
      cdpPort: null,
      fixedCdpPort: null,
      path: "/tmp/chrome/Default",
      projectTag: null,
      agentAccessDisabled: false,
      hideAutomation: false,
      createdAt: null,
      lastLaunchedAt: null
    },
    {
      id: "isolated:work-1",
      name: "Work",
      source: "isolated",
      running: true,
      cdpPort: 9223,
      fixedCdpPort: 9223,
      path: "/tmp/pp/work-1",
      projectTag: null,
      agentAccessDisabled: false,
      hideAutomation: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastLaunchedAt: "2026-01-02T00:00:00.000Z"
    },
    {
      id: "isolated:idle-2",
      name: "Idle",
      source: "isolated",
      running: false,
      cdpPort: null,
      fixedCdpPort: 9224,
      path: "/tmp/pp/idle-2",
      projectTag: null,
      agentAccessDisabled: false,
      hideAutomation: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastLaunchedAt: null
    }
  ];

  const extensionsByProfile = {
    "native:Default": [
      {
        id: EXT_A,
        name: "Alpha Helper",
        version: "1.2.0",
        description: "Test extension A",
        enabled: true,
        fromWebStore: true,
        installType: "web_store",
        storeUrl: `https://chromewebstore.google.com/detail/${EXT_A}`,
        path: "/tmp/chrome/Default/Extensions/" + EXT_A + "/1.2.0_0",
        hasLocalData: true,
        dataPaths: [{ label: "Local Extension Settings", relativePath: `Local Extension Settings/${EXT_A}`, path: `/tmp/chrome/Default/Local Extension Settings/${EXT_A}` }],
        canCopyLocally: true,
        canPersistInstall: true
      },
      {
        id: EXT_B,
        name: "Beta Dev",
        version: "2.0.0",
        description: null,
        enabled: false,
        fromWebStore: false,
        installType: "local",
        storeUrl: null,
        path: "/tmp/unpacked/beta",
        hasLocalData: false,
        dataPaths: [],
        canCopyLocally: true,
        canPersistInstall: false
      }
    ],
    "isolated:work-1": [
      {
        id: EXT_A,
        name: "Alpha Helper",
        version: "1.0.0",
        description: "Old version",
        enabled: true,
        fromWebStore: true,
        installType: "web_store",
        storeUrl: `https://chromewebstore.google.com/detail/${EXT_A}`,
        path: "/tmp/pp/work-1/Default/Extensions/" + EXT_A + "/1.0.0_0",
        hasLocalData: false,
        dataPaths: [],
        canCopyLocally: true,
        canPersistInstall: true
      }
    ],
    "isolated:idle-2": [
      {
        id: EXT_A,
        name: "Alpha Helper",
        version: "1.2.0",
        description: "Test extension A",
        enabled: true,
        fromWebStore: true,
        installType: "web_store",
        storeUrl: `https://chromewebstore.google.com/detail/${EXT_A}`,
        path: "/tmp/pp/idle-2/Default/Extensions/" + EXT_A + "/1.2.0_0",
        hasLocalData: false,
        dataPaths: [],
        canCopyLocally: true,
        canPersistInstall: true
      }
    ]
  };

  const nativeBrowsers = overrides.nativeBrowsers || [
    {
      profileId: "native:Default",
      connected: true,
      ownership: "user",
      extensionVersion: "0.2.20",
      capabilities: ["liveView", "multiSession"],
      tabTitle: "Dashboard",
      url: "https://example.test/dashboard"
    },
    {
      profileId: "native:Profile 2",
      connected: true,
      ownership: "agent",
      ownerSessionId: "sess-1",
      extensionVersion: "0.2.20",
      capabilities: ["multiSession"]
    }
  ];

  const profileManager = {
    async getState() {
      return { profiles, defaultProfile: null };
    },
    async setDefaultProfile() {},
    async createProfile() { throw new Error("unused"); },
    async renameProfile() { throw new Error("unused"); },
    async configureProfileBrowser() { throw new Error("unused"); },
    async launchProfile() { throw new Error("unused"); },
    async launchProfileWithCdp() { throw new Error("unused"); },
    async closeProfile() { throw new Error("unused"); },
    async deleteProfile() { throw new Error("unused"); },
    async launchProfileWithUrls(profileId, urls) {
      calls.push({ method: "launchProfileWithUrls", profileId, urls });
    },
    async scanProfileExtensions(profileId) {
      calls.push({ method: "scanProfileExtensions", profileId });
      const profile = profiles.find((p) => p.id === profileId);
      return {
        profileId,
        profileName: profile ? profile.name : profileId,
        profilePath: profile ? profile.path : "",
        extensions: extensionsByProfile[profileId] || []
      };
    },
    async inspectExtensionMigrationDiff(request) {
      calls.push({ method: "inspectExtensionMigrationDiff", request });
      const sourceExts = extensionsByProfile[request.sourceProfileId] || [];
      const selected = request.extensionIds.length
        ? sourceExts.filter((e) => request.extensionIds.includes(e.id))
        : sourceExts;
      const items = selected.map((ext) => ({
        id: ext.id,
        name: ext.name,
        sourceVersion: ext.version,
        targetVersion: ext.id === EXT_A ? "1.0.0" : null,
        status: ext.id === EXT_A ? "version_changed" : "missing",
        reason: ext.id === EXT_A ? "版本不同，本次会更新持久安装记录" : "目标缺少，本次会登记为启动时自动加载",
        willCopyLocally: ext.id === EXT_A,
        willLoadViaCdp: ext.id === EXT_B,
        willOpenInstallPage: false
      }));
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        includeData: Boolean(request.includeData),
        items,
        targetOnlyItems: [],
        summary: {
          missingCount: items.filter((i) => i.status === "missing").length,
          changedCount: items.filter((i) => i.status === "version_changed").length,
          sameCount: 0,
          needsInstallPageCount: 0,
          cdpLoadCount: items.filter((i) => i.willLoadViaCdp).length,
          manualLoadCount: 0,
          unsupportedCount: 0,
          targetOnlyCount: 0
        }
      };
    },
    async migrateExtensions(request) {
      calls.push({ method: "migrateExtensions", request });
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        selectedCount: request.extensionIds.length,
        copiedExtensions: request.extensionIds.includes(EXT_A)
          ? [{ id: EXT_A, name: "Alpha Helper", version: "1.2.0", path: "/tmp/pp/work-1/Extensions/" + EXT_A, fromWebStore: true }]
          : [],
        loadedLocalExtensions: request.extensionIds.includes(EXT_B)
          ? [{ id: EXT_B, loadedId: EXT_B, name: "Beta Dev", version: "2.0.0", path: "/tmp/unpacked/beta", via: "cdp_runtime" }]
          : [],
        dataCopies: request.includeData
          ? [{ id: EXT_A, name: "Alpha Helper", relativePath: `Local Extension Settings/${EXT_A}` }]
          : [],
        webStoreInstallUrls: [],
        manualLoadExtensions: [],
        skippedExtensions: [],
        openedInstallPages: Boolean(request.openInstallPages),
        reopenedTarget: false,
        reopenedSource: false,
        restoredTargetTabs: 0,
        restoredSourceTabs: 0,
        state: { profiles, hugeStateMarker: "SHOULD_NOT_LEAK_TO_CLI" }
      };
    },
    async deleteProfileExtension(profileId, extensionId) {
      calls.push({ method: "deleteProfileExtension", profileId, extensionId });
      const profile = profiles.find((p) => p.id === profileId);
      if (profile?.running) {
        const err = new Error("删除插件前请先关闭这个 Profile，然后刷新列表。");
        err.code = "PROFILE_RUNNING";
        throw err;
      }
      const list = extensionsByProfile[profileId] || [];
      const idx = list.findIndex((e) => e.id === extensionId);
      const removed = list.splice(idx, 1)[0];
      return {
        profileId,
        profileName: profile.name,
        extensionId,
        extensionName: removed.name,
        deletedPaths: [`${profile.path}/Extensions/${extensionId}`],
        scan: { profileId, profileName: profile.name, profilePath: profile.path, extensions: list },
        state: { profiles, hugeStateMarker: "SHOULD_NOT_LEAK_TO_CLI" }
      };
    }
  };

  const browserConnection = {
    snapshot() {
      calls.push({ method: "native.snapshot" });
      return {
        nativeBrowsers,
        nativeInstallations: [],
        nativeService: { status: "connected" }
      };
    },
    canPair(profileId) {
      return typeof canPair === "function" ? canPair(profileId) : Boolean(canPair);
    },
    async pair(profileId) {
      calls.push({ method: "native.pair", profileId });
      return {
        code: "PP1.SUPER_SECRET_PAIRING_TOKEN_DO_NOT_LOG",
        expiresAt: "2026-12-24T12:00:00.000Z"
      };
    },
    async authorize(profileId, profileName) {
      calls.push({ method: "native.authorize", profileId, profileName });
      return {
        url: "http://127.0.0.1:49999/profilepilot-connect/0123456789abcdef0123456789abcdef0123456789abcdef",
        expiresAt: "2026-12-24T12:05:00.000Z"
      };
    },
    async beginInstallation(url) {
      calls.push({ method: "native.beginInstallation", url });
    },
    async disconnect(profileId) {
      calls.push({ method: "native.disconnect", profileId });
    },
    async request(profileId, method, params, timeoutMs) {
      calls.push({ method: "native.request", profileId, rpcMethod: method, params, timeoutMs });
      if (overrides.nativeLiveView) return overrides.nativeLiveView;
      return {
        port: 0,
        capturedAt: "2026-12-24T08:30:00.000Z",
        tabCount: 2,
        tabs: [
          { targetId: "tab-1", title: "Native Tab", url: "https://example.test", faviconUrl: null, primary: true },
          { targetId: "tab-2", title: "Docs", url: "https://example.test/docs", faviconUrl: null, primary: false }
        ],
        primaryTitle: "Native Tab",
        primaryUrl: "https://example.test",
        screenshot: SAMPLE_JPEG_DATA_URL,
        screenshotError: null,
        error: null
      };
    },
    onMutation() {
      mutationCount += 1;
    }
  };

  const captureCdpLiveView = async (port, options) => {
    calls.push({ method: "captureCdpLiveView", port, options });
    if (overrides.cdpLiveView) return overrides.cdpLiveView(port, options);
    return {
      port,
      capturedAt: "2026-12-24T08:31:00.000Z",
      tabCount: 1,
      tabs: [
        { targetId: options?.targetId || "page-1", title: "Work Page", url: "https://work.test", faviconUrl: null, primary: true }
      ],
      primaryTitle: "Work Page",
      primaryUrl: "https://work.test",
      screenshot: options?.screenshot === false ? null : SAMPLE_JPEG_DATA_URL,
      screenshotError: null,
      error: null
    };
  };

  const serverOptions = {
    profileManager,
    getBrowserConnectionService: () => (overrides.noBrowserConnection ? undefined : browserConnection),
    captureCdpLiveView,
    onMutation: () => { mutationCount += 1; }
  };

  const request = async (command) => {
    try {
      const data = await executeProfilePilotManagementCommand(command, serverOptions);
      return { version: 1, id: "test-req", ok: true, data };
    } catch (error) {
      return {
        version: 1,
        id: "test-req",
        ok: false,
        error: {
          code: error.code || "PROFILEPILOT_MANAGEMENT_ERROR",
          message: error.message || String(error),
          ...(error.details !== undefined ? { details: error.details } : {})
        }
      };
    }
  };

  return {
    calls,
    serverOptions,
    request,
    setCanPair: (value) => { canPair = value; },
    get mutationCount() { return mutationCount; }
  };
}

test("X01: browser extension scan/list lists user extensions in JSON and human format", async () => {
  const f = makeFixture();
  const outJson = makeIo();
  const code1 = await runProfilePilotCli(["browser", "extension", "scan", "native:Default", "--json"], outJson.io, { request: f.request });
  assert.equal(code1, 0, outJson.stderr);
  const parsed = JSON.parse(outJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.profileId, "native:Default");
  assert.equal(parsed.result.count, 2);
  assert.equal(parsed.result.extensions[0].id, EXT_A);

  const outList = makeIo();
  const code2 = await runProfilePilotCli(["browser", "extension", "list", "Work"], outList.io, { request: f.request });
  assert.equal(code2, 0, outList.stderr);
  assert.match(outList.stdout, /Work \(isolated:work-1\)/);
  assert.match(outList.stdout, /Alpha Helper/);
});

test("X02: browser extension diff supports repeatable/comma --id, flags, and rejects invalid IDs", async () => {
  const f = makeFixture();
  const out = makeIo();
  const code = await runProfilePilotCli(
    ["browser", "extension", "diff", "native:Default", "Work", "--id", EXT_A, "--id", EXT_B, "--include-data", "--open-install-pages", "--json"],
    out.io,
    { request: f.request }
  );
  assert.equal(code, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.summary.changedCount, 1);
  assert.equal(parsed.result.summary.missingCount, 1);
  const diffCall = f.calls.find((c) => c.method === "inspectExtensionMigrationDiff");
  assert.deepEqual(diffCall.request.extensionIds, [EXT_A, EXT_B]);
  assert.equal(diffCall.request.includeData, true);
  assert.equal(diffCall.request.openInstallPages, true);

  const invalid = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "diff", "native:Default", "Work", "--id", "not-valid", "--json"], invalid.io, { request: f.request }),
    64
  );
  assert.equal(JSON.parse(invalid.stderr).code, "BROWSER_CLI_INVALID_ARGUMENTS");

  const same = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "diff", "Work", "isolated:work-1", "--json"], same.io, { request: f.request }),
    1
  );
  assert.equal(JSON.parse(same.stderr).code, "INVALID_MIGRATION_PROFILES");
});

test("X03-X04: browser extension migrate supports --dry-run preview and real execution without leaking AppState", async () => {
  const f = makeFixture();
  const dry = makeIo();
  const dryCode = await runProfilePilotCli(
    ["browser", "extension", "migrate", "native:Default", "Work", "--dry-run", "--json"],
    dry.io,
    { request: f.request }
  );
  assert.equal(dryCode, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.result.dryRun, true);
  assert.equal(dryJson.result.changed, false);
  assert.equal(dryJson.result.diff.items.length, 2);
  assert.equal(f.calls.some((c) => c.method === "migrateExtensions"), false);
  assert.equal(f.mutationCount, 0);

  const exec = makeIo();
  const execCode = await runProfilePilotCli(
    ["browser", "extension", "migrate", "native:Default", "Work", "--id", `${EXT_A},${EXT_B}`, "--include-data", "--all", "--json"],
    exec.io,
    { request: f.request }
  );
  assert.equal(execCode, 0, exec.stderr);
  const execJson = JSON.parse(exec.stdout);
  assert.equal(execJson.result.dryRun, false);
  assert.equal(execJson.result.changed, true);
  assert.equal(execJson.result.copiedExtensions.length, 1);
  assert.equal(execJson.result.loadedLocalExtensions.length, 1);
  assert.equal(execJson.result.dataCopies.length, 1);
  assert.equal("state" in execJson.result, false, "must strip huge AppState");
  assert.equal(exec.stdout.includes("SHOULD_NOT_LEAK_TO_CLI"), false);
  assert.equal(f.mutationCount, 1);
  const migrateCall = f.calls.find((c) => c.method === "migrateExtensions");
  assert.equal(migrateCall.request.onlyChanged, false);
  assert.equal(migrateCall.request.includeData, true);
});

test("X05-X06: browser extension delete enforces (--yes | --dry-run) on both CLI and server", async () => {
  const f = makeFixture();

  // Missing both --yes and --dry-run -> rejected on CLI
  const noConfirm = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "delete", "Idle", EXT_A, "--json"], noConfirm.io, { request: f.request }),
    64
  );
  assert.equal(JSON.parse(noConfirm.stderr).code, "EXTENSION_DELETE_CONFIRMATION_REQUIRED");
  assert.equal(f.calls.some((c) => c.method === "deleteProfileExtension"), false);

  // Both --yes and --dry-run -> rejected
  const bothFlags = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "delete", "Idle", EXT_A, "--yes", "--dry-run", "--json"], bothFlags.io, { request: f.request }),
    64
  );

  // Direct protocol call without confirmed/dryRun -> rejected by server
  const directRes = await f.request({ action: "browser.extension.delete", selector: "Idle", extensionId: EXT_A });
  assert.equal(directRes.ok, false);
  assert.equal(directRes.error.code, "EXTENSION_DELETE_CONFIRMATION_REQUIRED");

  // Dry-run on running profile reports blockedReason without mutating
  const dryRunning = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "delete", "Work", EXT_A, "--dry-run", "--json"], dryRunning.io, { request: f.request }),
    0
  );
  const dryRunningJson = JSON.parse(dryRunning.stdout);
  assert.equal(dryRunningJson.result.dryRun, true);
  assert.equal(dryRunningJson.result.profileRunning, true);
  assert.ok(dryRunningJson.result.blockedReason);
  assert.equal(f.calls.some((c) => c.method === "deleteProfileExtension"), false);

  // Execute with --yes on stopped profile
  const del = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "extension", "delete", "Idle", EXT_A, "--yes", "--json"], del.io, { request: f.request }),
    0,
    del.stderr
  );
  const delJson = JSON.parse(del.stdout);
  assert.equal(delJson.result.changed, true);
  assert.equal(delJson.result.extensionId, EXT_A);
  assert.equal(delJson.result.remainingCount, 0);
  assert.equal("state" in delJson.result, false);
  assert.equal(f.mutationCount, 1);
});

test("X07: browser native status/snapshot returns live native bridge state", async () => {
  const f = makeFixture();
  const out = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "status", "--json"], out.io, { request: f.request }),
    0,
    out.stderr
  );
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.nativeService.status, "connected");
  assert.equal(parsed.result.nativeBrowsers.length, 2);

  const snapHuman = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "snapshot"], snapHuman.io, { request: f.request }),
    0,
    snapHuman.stderr
  );
  assert.match(snapHuman.stdout, /native:Default/);
});

test("X08: browser native pair is secret-safe, writes 0600 exclusive file, never leaks code, cleans up on error", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-native-pair-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const f = makeFixture();
  const explicitFile = path.join(tmpDir, "pair-secret.json");
  const out = makeIo();
  const code = await runProfilePilotCli(
    ["browser", "native", "pair", "native:Default", "--output", explicitFile, "--json"],
    out.io,
    { request: f.request, homeDir: tmpDir }
  );
  assert.equal(code, 0, out.stderr);
  assert.equal(out.stdout.includes("SUPER_SECRET_PAIRING_TOKEN"), false, "raw pairing code must never appear in stdout");
  assert.equal(out.stderr.includes("SUPER_SECRET_PAIRING_TOKEN"), false, "raw pairing code must never appear in stderr");
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.result.outputPath, explicitFile);
  assert.equal(parsed.result.autoSaved, false);
  assert.equal(parsed.result.redacted, true);
  assert.equal("code" in parsed.result, false);

  const saved = JSON.parse(fs.readFileSync(explicitFile, "utf8"));
  assert.equal(saved.code, "PP1.SUPER_SECRET_PAIRING_TOKEN_DO_NOT_LOG");
  assert.equal(saved.profileId, "native:Default");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(explicitFile).mode & 0o777, 0o600);
  }

  // Existing file must be refused without calling pair again
  const prevPairCalls = f.calls.filter((c) => c.method === "native.pair").length;
  const overwrite = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "pair", "native:Default", "--output", explicitFile, "--json"], overwrite.io, { request: f.request, homeDir: tmpDir }),
    1
  );
  assert.equal(JSON.parse(overwrite.stderr).code, "NATIVE_PAIR_OUTPUT_EXISTS");
  assert.equal(f.calls.filter((c) => c.method === "native.pair").length, prevPairCalls);

  // Auto-save when --output omitted still redacts stdout
  const autoOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "pair", "native:Default", "--json"], autoOut.io, { request: f.request, homeDir: tmpDir }),
    0,
    autoOut.stderr
  );
  assert.equal(autoOut.stdout.includes("SUPER_SECRET_PAIRING_TOKEN"), false);
  const autoParsed = JSON.parse(autoOut.stdout);
  assert.equal(autoParsed.result.autoSaved, true);
  assert.ok(fs.existsSync(autoParsed.result.outputPath));
  assert.equal(JSON.parse(fs.readFileSync(autoParsed.result.outputPath, "utf8")).code, "PP1.SUPER_SECRET_PAIRING_TOKEN_DO_NOT_LOG");

  // When canPair is false, backend rejects and CLI cleans up the newly opened file
  f.setCanPair(false);
  const failedFile = path.join(tmpDir, "should-not-exist.json");
  const failOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "pair", "native:Default", "--output", failedFile, "--json"], failOut.io, { request: f.request, homeDir: tmpDir }),
    1
  );
  assert.equal(JSON.parse(failOut.stderr).code, "NATIVE_BROWSER_TASK_RUNNING");
  assert.equal(fs.existsSync(failedFile), false, "failed pair must clean up empty output file");

  // Non-native profile rejected
  f.setCanPair(true);
  const isoOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "pair", "Work", "--json"], isoOut.io, { request: f.request, homeDir: tmpDir }),
    1
  );
  assert.equal(JSON.parse(isoOut.stderr).code, "NATIVE_PROFILE_REQUIRED");
});

test("X09: browser native authorize triggers launch + beginInstallation and hides onboarding ticket URL", async () => {
  const f = makeFixture();
  const out = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "authorize", "native:Default", "--json"], out.io, { request: f.request }),
    0,
    out.stderr
  );
  assert.equal(out.stdout.includes("profilepilot-connect"), false, "onboarding ticket URL must not leak in CLI stdout");
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.result.profileId, "native:Default");
  assert.equal(parsed.result.launched, true);
  assert.equal(parsed.result.expiresAt, "2026-12-24T12:05:00.000Z");
  assert.equal(f.calls.some((c) => c.method === "launchProfileWithUrls"), true);
  assert.equal(f.calls.some((c) => c.method === "native.beginInstallation"), true);

  // --no-launch skips launching Chrome
  const f2 = makeFixture();
  const noLaunchOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "authorize", "native:Default", "--no-launch", "--json"], noLaunchOut.io, { request: f2.request }),
    0,
    noLaunchOut.stderr
  );
  assert.equal(JSON.parse(noLaunchOut.stdout).result.launched, false);
  assert.equal(f2.calls.some((c) => c.method === "launchProfileWithUrls"), false);
  assert.equal(f2.calls.some((c) => c.method === "native.beginInstallation"), true);
});

test("X10: browser native disconnect enforces (--yes | --dry-run) and supports extension-only native IDs", async () => {
  const f = makeFixture();

  const missing = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "disconnect", "native:Default", "--json"], missing.io, { request: f.request }),
    64
  );
  assert.equal(JSON.parse(missing.stderr).code, "NATIVE_DISCONNECT_CONFIRMATION_REQUIRED");

  const both = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "disconnect", "native:Default", "--yes", "--dry-run", "--json"], both.io, { request: f.request }),
    64
  );

  // Direct server enforcement
  const direct = await f.request({ action: "browser.native.disconnect", selector: "native:Default" });
  assert.equal(direct.ok, false);
  assert.equal(direct.error.code, "NATIVE_DISCONNECT_CONFIRMATION_REQUIRED");

  // Dry-run preview on extension-only profile ("native:Profile 2" is in nativeBrowsers but not disk profiles)
  const dry = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "disconnect", "native:Profile 2", "--dry-run", "--json"], dry.io, { request: f.request }),
    0,
    dry.stderr
  );
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.result.dryRun, true);
  assert.equal(dryJson.result.connected, true);
  assert.equal(dryJson.result.ownerSessionId, "sess-1");
  assert.equal(f.calls.some((c) => c.method === "native.disconnect"), false);

  // Confirmed disconnect
  const yesOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "disconnect", "native:Default", "--yes", "--json"], yesOut.io, { request: f.request }),
    0,
    yesOut.stderr
  );
  const yesJson = JSON.parse(yesOut.stdout);
  assert.equal(yesJson.result.disconnected, true);
  assert.equal(yesJson.result.changed, true);
  assert.equal(f.calls.some((c) => c.method === "native.disconnect" && c.profileId === "native:Default"), true);
});

test("X11: browser native live-view writes image to --out, returns compact metadata, and validates capability", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-native-lv-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const f = makeFixture();
  const imgPath = path.join(tmpDir, "nested", "native.png");
  const out = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "live-view", "native:Default", "--out", imgPath, "--json"], out.io, { request: f.request }),
    0,
    out.stderr
  );
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.result.profileId, "native:Default");
  assert.equal(parsed.result.tabCount, 2);
  assert.equal(parsed.result.hasScreenshot, true);
  assert.equal(parsed.result.outputPath, imgPath);
  assert.equal(parsed.result.mimeType, "image/png");
  assert.equal("screenshot" in parsed.result, false, "must not dump raw base64 in stdout");
  assert.equal(out.stdout.includes(SAMPLE_PNG_BASE64), false);
  assert.deepEqual(fs.readFileSync(imgPath), Buffer.from(SAMPLE_PNG_BASE64, "base64"));

  // Extension without liveView capability rejected
  const unsupported = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "live-view", "native:Profile 2", "--json"], unsupported.io, { request: f.request }),
    1
  );
  assert.equal(JSON.parse(unsupported.stderr).code, "NATIVE_LIVE_VIEW_UNSUPPORTED");

  // Missing screenshot with --out fails without creating empty file
  const fNoShot = makeFixture({
    nativeLiveView: {
      port: 0,
      capturedAt: "2026-12-24T08:30:00.000Z",
      tabCount: 1,
      tabs: [],
      primaryTitle: null,
      primaryUrl: null,
      screenshot: null,
      screenshotError: "标签页休眠中",
      error: null
    }
  });
  const missingImg = path.join(tmpDir, "missing.png");
  const noShotOut = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "native", "live-view", "native:Default", "--out", missingImg, "--json"], noShotOut.io, { request: fNoShot.request }),
    1
  );
  assert.equal(JSON.parse(noShotOut.stderr).code, "LIVE_VIEW_SCREENSHOT_UNAVAILABLE");
  assert.equal(fs.existsSync(missingImg), false);
});

test("X12: browser live-view supports PORT, isolated profile, --out, --target, --no-screenshot, and errors", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-cdp-lv-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const f = makeFixture();
  const portImg = path.join(tmpDir, "cdp-port.png");
  const outPort = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "live-view", "9223", "--out", portImg, "--target", "tab-42", "--json"], outPort.io, { request: f.request }),
    0,
    outPort.stderr
  );
  const portJson = JSON.parse(outPort.stdout);
  assert.equal(portJson.result.port, 9223);
  assert.equal(portJson.result.profileId, "isolated:work-1");
  assert.equal(portJson.result.outputPath, portImg);
  assert.equal(outPort.stdout.includes(SAMPLE_PNG_BASE64), false);
  assert.deepEqual(fs.readFileSync(portImg), Buffer.from(SAMPLE_PNG_BASE64, "base64"));
  const cdpCall = f.calls.find((c) => c.method === "captureCdpLiveView");
  assert.equal(cdpCall.options.targetId, "tab-42");

  // Profile selector with --no-screenshot
  const outNoShot = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "live-view", "Work", "--no-screenshot", "--json"], outNoShot.io, { request: f.request }),
    0,
    outNoShot.stderr
  );
  const noShotJson = JSON.parse(outNoShot.stdout);
  assert.equal(noShotJson.result.hasScreenshot, false);
  assert.equal(noShotJson.result.tabCount, 1);

  // --no-screenshot + --out invalid
  const conflict = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "live-view", "Work", "--no-screenshot", "--out", portImg, "--json"], conflict.io, { request: f.request }),
    64
  );

  // Stopped isolated profile with no CDP port
  const stopped = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "live-view", "Idle", "--json"], stopped.io, { request: f.request }),
    1
  );
  assert.equal(JSON.parse(stopped.stderr).code, "PROFILE_CDP_NOT_RUNNING");

  // Native profile seamlessly resolves native liveView when connected
  const nativeFallback = makeIo();
  assert.equal(
    await runProfilePilotCli(["browser", "live-view", "native:Default", "--json"], nativeFallback.io, { request: f.request }),
    0,
    nativeFallback.stderr
  );
  assert.equal(JSON.parse(nativeFallback.stdout).result.source, "native");
});

test("Real management socket E2E: supports >1 MiB live-view response and redacts pairing tokens in logs", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pp-mgmt-e2e-"));
  const mgmtRoot = path.join(tmpHome, "mgmt");
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // Generate >1.2 MiB base64 payload to prove PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES works over real socket
  const largeImageBytes = Buffer.alloc(950_000, 0xab);
  const largeDataUrl = `data:image/jpeg;base64,${largeImageBytes.toString("base64")}`;
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: mgmtRoot, CPM_DATA_DIR: path.join(tmpHome, "data") };

  const f = makeFixture({
    cdpLiveView: (port) => ({
      port,
      capturedAt: "2026-12-24T09:00:00.000Z",
      tabCount: 1,
      tabs: [{ targetId: "p1", title: "Large", url: "https://large.test", faviconUrl: null, primary: true }],
      primaryTitle: "Large",
      primaryUrl: "https://large.test",
      screenshot: largeDataUrl,
      screenshotError: null,
      error: null
    })
  });

  const server = await startProfilePilotManagementServer({
    ...f.serverOptions,
    homeDir: tmpHome,
    env
  });
  t.after(() => server.close());

  // Large live-view over real socket
  const largeOutFile = path.join(tmpHome, "large.jpg");
  const lvOut = makeIo();
  const lvCode = await runProfilePilotCli(
    ["browser", "live-view", "9223", "--out", largeOutFile, "--json"],
    lvOut.io,
    { homeDir: tmpHome, env }
  );
  assert.equal(lvCode, 0, lvOut.stderr);
  assert.equal(fs.readFileSync(largeOutFile).length, largeImageBytes.length);

  // Pair over real socket and verify diagnostic logs never contain pairing secret
  const pairFile = path.join(tmpHome, "e2e-pair.json");
  const pairOut = makeIo();
  const pairCode = await runProfilePilotCli(
    ["browser", "native", "pair", "native:Default", "--output", pairFile, "--json"],
    pairOut.io,
    { homeDir: tmpHome, env }
  );
  assert.equal(pairCode, 0, pairOut.stderr);
  assert.equal(pairOut.stdout.includes("SUPER_SECRET_PAIRING_TOKEN"), false);
  assert.equal(JSON.parse(fs.readFileSync(pairFile, "utf8")).code, "PP1.SUPER_SECRET_PAIRING_TOKEN_DO_NOT_LOG");

  // Scan diagnostic logs if written and verify zero leakage of raw token
  const logDir = path.join(tmpHome, "data", "logs");
  if (fs.existsSync(logDir)) {
    for (const entry of fs.readdirSync(logDir)) {
      const text = fs.readFileSync(path.join(logDir, entry), "utf8");
      assert.equal(text.includes("SUPER_SECRET_PAIRING_TOKEN"), false, `secret leaked in log ${entry}`);
    }
  }
});

test("Sibling-branch backward compatibility: Gateway --cdp extension and Extension tabs remain untouched", async () => {
  const gatewayCalls = [];
  const extensionCalls = [];
  const runtime = {
    executable: () => "/fake/driver",
    gateway: async (args) => { gatewayCalls.push(args); return 0; },
    extension: async (args) => { extensionCalls.push(args); return 0; },
    request: async () => { throw new Error("management request should not be called for Gateway/Extension routes"); }
  };

  // Gateway --cdp extension must still go to Gateway wrapper
  const gw = makeIo();
  assert.equal(
    await runBrowserCli(["--session", "task-1", "--cdp", "9223", "extension", "list"], gw.io, {}, runtime),
    0,
    gw.stderr
  );
  assert.deepEqual(gatewayCalls, [["--session", "task-1", "--cdp", "9223", "profilepilot", "extension", "list"]]);

  // Gateway --connection gateway extension must still go to Gateway wrapper
  const gw2 = makeIo();
  assert.equal(
    await runBrowserCli(["--connection", "gateway", "--session", "task-1", "extension", "list"], gw2.io, {}, runtime),
    0,
    gw2.stderr
  );
  assert.equal(gatewayCalls.length, 2);

  // Regular extension tabs still goes to native-control extension CLI
  const ext = makeIo();
  assert.equal(
    await runBrowserCli(["--profile", "native:Default", "tabs"], ext.io, {}, runtime),
    0,
    ext.stderr
  );
  assert.deepEqual(extensionCalls, [["--profile", "native:Default", "tabs"]]);

  // Help outputs all exit 0 cleanly
  for (const helpArgs of [
    ["extension", "--help"],
    ["native", "--help"],
    ["live-view", "--help"]
  ]) {
    const h = makeIo();
    assert.equal(await runBrowserCli(helpArgs, h.io, {}, runtime), 0, helpArgs.join(" "));
    assert.equal(h.stderr, "");
    assert.ok(h.stdout.length > 40);
  }
});
