const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  agentBrowserProfileLeaseDir,
  isProcessAlive,
  isStaleMutex,
  readLeaseMutexOwnerSync,
  releaseLeaseMutexSync,
  withLeaseMutexSync
} = require("../dist/main/agent-browser-lease.js");
const {
  browserGatewayDaemonIdentityPath,
  browserGatewayRoot,
  browserGatewaySocketPath,
  clearBrowserGatewayDaemonIdentity,
  gatewayHttpHeaders,
  readBrowserGatewayInternalSecret,
  readOrCreateBrowserGatewayDaemonIdentity
} = require("../dist/main/browser-gateway-client.js");
const { BrowserGatewayDaemon } = require("../dist/main/browser-gateway-daemon.js");
const { engineRoot } = require("../dist/main/browser-engine/service.js");
const { listElectronTargets, runElectronCli } = require("../dist/main/electron-cli.js");
const { runRemoteCli } = require("../dist/main/remote-control-cli.js");
const { RemoteSessionStore } = require("../dist/main/remote-control-client.js");
const { siteAdaptersDirectory } = require("../dist/main/site-adapters/catalog.js");
const { findActiveProfilePilotNotice, profilePilotNoticePaths } = require("../dist/main/agent-browser-wrapper.js");
const {
  PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS,
  PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS,
  profilePilotManagementCommandTimeoutMs,
  profilePilotManagementServerTimeoutMs
} = require("../dist/main/profilepilot-management-protocol.js");
const { startProfilePilotManagementServer } = require("../dist/main/profilepilot-management-server.js");
const { requestProfilePilotManagement } = require("../dist/main/profilepilot-cli.js");

function makeTempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: chunk => { stdout += String(chunk); return true; } },
      stderr: { write: chunk => { stderr += String(chunk); return true; } }
    },
    get stdout() { return stdout; },
    get stderr() { return stderr; }
  };
}

// ============================================================================
// Fix #2.1: resolveProfilePilotHome bypass removal across all entrypoints
// ============================================================================

test("Fix #2.1: browser-gateway-client, daemon, engine, electron, remote, and site-adapters honor PROFILEPILOT_HOME without os.homedir() bypass", async t => {
  const base = makeTempDir(t, "pp-fix2-home-");
  const customHome = path.join(base, "custom-home");
  const fakeHome = path.join(base, "fake-agent-home");
  fs.mkdirSync(path.join(customHome, ".profilepilot", "gateway"), { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });

  // Seed gateway secret, managed-profiles.json (for electron), remote session, and notice
  fs.writeFileSync(path.join(customHome, ".profilepilot", "gateway", "internal.secret"), "secret-from-custom-home\n");
  fs.writeFileSync(
    path.join(customHome, ".profilepilot", "gateway", "managed-profiles.json"),
    JSON.stringify({
      profiles: [
        { profileId: "local-app:demo", profileName: "Demo Electron", publicPort: 19333, electronCdpPort: 19444 }
      ]
    })
  );
  const remoteStore = new RemoteSessionStore(customHome);
  await remoteStore.save({
    session: "a".repeat(32),
    leaseToken: "b".repeat(64),
    deviceId: "dev-1",
    name: "Remote PC",
    expiresAt: Date.now() + 60_000,
    leaseSeconds: 60
  });
  for (const noticeFile of profilePilotNoticePaths(customHome, "session-home-test")) {
    fs.mkdirSync(path.dirname(noticeFile), { recursive: true });
    fs.writeFileSync(
      noticeFile,
      JSON.stringify({
        version: 1,
        code: "AGENT_USER_IN_CONTROL",
        reason: "user_takeover",
        ownership: "agentDelegatedToUser",
        hardStop: true,
        session: "session-home-test",
        message: "Taken over",
        at: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      })
    );
  }

  const prevHome = process.env.HOME;
  const prevProfilePilotHome = process.env.PROFILEPILOT_HOME;
  const prevGatewayHome = process.env.PROFILEPILOT_GATEWAY_HOME;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfilePilotHome === undefined) delete process.env.PROFILEPILOT_HOME; else process.env.PROFILEPILOT_HOME = prevProfilePilotHome;
    if (prevGatewayHome === undefined) delete process.env.PROFILEPILOT_GATEWAY_HOME; else process.env.PROFILEPILOT_GATEWAY_HOME = prevGatewayHome;
  });
  process.env.HOME = fakeHome;
  process.env.PROFILEPILOT_HOME = customHome;
  delete process.env.PROFILEPILOT_GATEWAY_HOME;

  // 1. browser-gateway-client
  assert.equal(browserGatewayRoot(), path.join(customHome, ".profilepilot", "gateway"));
  if (process.platform !== "win32") {
    assert.equal(browserGatewaySocketPath(), path.join(customHome, ".profilepilot", "gateway", "control.sock"));
  }
  assert.equal(
    browserGatewayDaemonIdentityPath("sess-1"),
    path.join(customHome, ".profilepilot", "gateway", "agent-daemons", "sess-1.id")
  );
  const daemonId = readOrCreateBrowserGatewayDaemonIdentity("sess-1");
  assert.ok(daemonId.startsWith("daemon-"));
  assert.equal(fs.existsSync(path.join(customHome, ".profilepilot", "gateway", "agent-daemons", "sess-1.id")), true);
  clearBrowserGatewayDaemonIdentity("sess-1");
  assert.equal(fs.existsSync(path.join(customHome, ".profilepilot", "gateway", "agent-daemons", "sess-1.id")), false);
  assert.equal(readBrowserGatewayInternalSecret(), "secret-from-custom-home");
  assert.deepEqual(gatewayHttpHeaders(), { "x-profilepilot-internal": "secret-from-custom-home" });

  // 2. browser-gateway-daemon constructor
  const daemon = new BrowserGatewayDaemon();
  assert.equal(daemon.homeDir, customHome);
  assert.equal(daemon.root, path.join(customHome, ".profilepilot", "gateway"));

  // 3. browser-engine/service.ts
  assert.equal(
    engineRoot({ HOME: fakeHome, PROFILEPILOT_HOME: customHome }),
    path.join(customHome, ".agent-browser")
  );

  // 4. agent-browser-wrapper.ts
  const notice = findActiveProfilePilotNotice(["--session", "session-home-test", "snapshot"], {
    HOME: fakeHome,
    PROFILEPILOT_HOME: customHome
  });
  assert.ok(notice);
  assert.equal(notice.notice.session, "session-home-test");

  // 5. electron-cli.ts
  const targets = listElectronTargets(undefined, { HOME: fakeHome, PROFILEPILOT_HOME: customHome });
  assert.deepEqual(targets, [{ id: "local-app:demo", name: "Demo Electron", port: 19333 }]);
  const electronIo = captureIo();
  const electronExit = await runElectronCli(["list", "--json"], electronIo.io, {
    HOME: fakeHome,
    PROFILEPILOT_HOME: customHome
  });
  assert.equal(electronExit, 0);
  assert.deepEqual(JSON.parse(electronIo.stdout).apps, [{ id: "local-app:demo", name: "Demo Electron", port: 19333 }]);

  // 6. remote-control-cli.ts & RemoteSessionStore
  const remoteIo = captureIo();
  const remoteExit = await runRemoteCli(["sessions", "--json"], remoteIo.io, {
    env: { HOME: fakeHome, PROFILEPILOT_HOME: customHome }
  });
  assert.equal(remoteExit, 0);
  const remotePayload = JSON.parse(remoteIo.stdout);
  assert.equal(remotePayload.sessions.length, 1);
  assert.equal(remotePayload.sessions[0].deviceId, "dev-1");

  // 7. site-adapters/catalog.ts
  assert.equal(siteAdaptersDirectory(), path.join(customHome, ".profilepilot", "site-adapters"));
});

test("Fix #2.1: symlinked .profilepilot under deep agent HOME canonicalizes across gateway, engine, electron, and remote", async t => {
  if (process.platform === "win32") return;
  const base = makeTempDir(t, "pp-fix2-sym-");
  const realHome = path.join(base, "real-home");
  const deepHome = path.join(base, "nested", "antigravity-profiles", "ultra", "home");
  fs.mkdirSync(path.join(realHome, ".profilepilot", "gateway"), { recursive: true });
  fs.writeFileSync(
    path.join(realHome, ".profilepilot", "gateway", "managed-profiles.json"),
    JSON.stringify({
      profiles: [{ profileId: "local-app:sym", profileName: "Sym App", publicPort: 19555, electronCdpPort: 19666 }]
    })
  );
  fs.mkdirSync(deepHome, { recursive: true });
  fs.symlinkSync(path.join(realHome, ".profilepilot"), path.join(deepHome, ".profilepilot"));

  const env = { HOME: deepHome };
  assert.equal(browserGatewayRoot(undefined, env), path.join(realHome, ".profilepilot", "gateway"));
  assert.equal(browserGatewaySocketPath(undefined, env), path.join(realHome, ".profilepilot", "gateway", "control.sock"));
  assert.equal(engineRoot(env), path.join(realHome, ".agent-browser"));
  assert.deepEqual(listElectronTargets(undefined, env), [{ id: "local-app:sym", name: "Sym App", port: 19555 }]);
  assert.equal(new RemoteSessionStore(undefined, env).directory, path.join(realHome, ".profilepilot", "remote", "sessions"));
});

// ============================================================================
// Fix #2.2: Lease mutex PID + nonce ownership, EPERM compatibility & race safety
// ============================================================================

test("Fix #2.2: mutex writes pid/nonce metadata, never reclaims live holder after 5s, and treats EPERM/EACCES as alive", t => {
  const home = makeTempDir(t, "pp-fix2-mutex-");
  const port = 19222;
  const leaseDir = agentBrowserProfileLeaseDir(home);
  const lockPath = path.join(leaseDir, `cdp-${port}.lock`);
  fs.mkdirSync(lockPath, { recursive: true });

  // 1. Live holder older than 5 seconds (e.g. 60 seconds old) must NEVER be considered stale
  const oldTime = Date.now() - 60_000;
  fs.writeFileSync(
    path.join(lockPath, "owner.json"),
    JSON.stringify({ pid: process.pid, nonce: "live-owner-nonce", createdAt: oldTime })
  );
  assert.equal(isStaleMutex(lockPath, { staleMs: 5_000 }), false);
  assert.throws(
    () => withLeaseMutexSync(home, port, () => "should-not-run", { staleMs: 5_000, waitMs: 40, pollMs: 5 }),
    /Profile lease mutex timeout/
  );
  // Original owner lock must still be untouched
  assert.equal(readLeaseMutexOwnerSync(lockPath)?.nonce, "live-owner-nonce");

  // 2. Cross-platform EPERM / EACCES from process.kill(pid, 0) must be treated as alive
  for (const code of ["EPERM", "EACCES"]) {
    t.mock.method(process, "kill", () => {
      throw Object.assign(new Error(`kill ${code}`), { code });
    });
    assert.equal(isProcessAlive(424242), true, `process.kill ${code} must be treated as alive`);
    t.mock.restoreAll();
  }
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  assert.equal(isProcessAlive(424242), false, "process.kill ESRCH must be treated as dead");
  t.mock.restoreAll();

  // 3. Dead holder PID IS reclaimed safely and replaced by caller's own owner metadata
  fs.writeFileSync(
    path.join(lockPath, "owner.json"),
    JSON.stringify({ pid: 99999998, nonce: "dead-owner-nonce", createdAt: Date.now() })
  );
  let observedInside = null;
  const result = withLeaseMutexSync(
    home,
    port,
    () => {
      observedInside = readLeaseMutexOwnerSync(lockPath);
      return "acquired";
    },
    {
      staleMs: 5_000,
      waitMs: 500,
      pollMs: 5,
      isPidAlive: pid => pid === process.pid,
      createNonce: () => "new-live-nonce"
    }
  );
  assert.equal(result, "acquired");
  assert.equal(observedInside?.pid, process.pid);
  assert.equal(observedInside?.nonce, "new-live-nonce");
  assert.equal(fs.existsSync(lockPath), false, "lock directory must be removed after release");
});

test("Fix #2.2: legacy lock dir without owner.json waits until staleMs, and late Process A never deletes Process B live lock", t => {
  const home = makeTempDir(t, "pp-fix2-mutex-nonce-");
  const port = 19223;
  const leaseDir = agentBrowserProfileLeaseDir(home);
  const lockPath = path.join(leaseDir, `cdp-${port}.lock`);
  fs.mkdirSync(lockPath, { recursive: true });

  // Legacy empty lock dir that is fresh (< staleMs) is NOT stale
  const statNow = fs.statSync(lockPath).mtimeMs;
  assert.equal(isStaleMutex(lockPath, { staleMs: 5_000, now: () => statNow + 1_000 }), false);
  // Once >= staleMs, legacy lock dir IS stale and reclaimable
  assert.equal(isStaleMutex(lockPath, { staleMs: 5_000, now: () => statNow + 6_000 }), true);
  fs.rmSync(lockPath, { recursive: true, force: true });

  // Simulate Process A acquiring lock with nonce-A, then while Process A is paused,
  // lockPath gets replaced by Process B's live lock (nonce-B). Process A's finally MUST NOT delete nonce-B!
  const replacedResult = withLeaseMutexSync(
    home,
    port,
    () => {
      assert.equal(readLeaseMutexOwnerSync(lockPath)?.nonce, "nonce-A");
      fs.rmSync(lockPath, { recursive: true, force: true });
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(
        path.join(lockPath, "owner.json"),
        JSON.stringify({ pid: process.pid + 1, nonce: "nonce-B", createdAt: Date.now() })
      );
      return "process-A-finished";
    },
    { createNonce: () => "nonce-A" }
  );
  assert.equal(replacedResult, "process-A-finished");
  assert.equal(fs.existsSync(lockPath), true, "Process B live lock directory must survive Process A finally");
  assert.equal(readLeaseMutexOwnerSync(lockPath)?.nonce, "nonce-B");

  // Direct release with wrong nonce or wrong PID returns false and preserves lock
  assert.equal(releaseLeaseMutexSync(lockPath, process.pid, "nonce-A"), false);
  assert.equal(releaseLeaseMutexSync(lockPath, process.pid, "nonce-B"), false);
  assert.equal(fs.existsSync(lockPath), true);
  // Direct release with exact matching PID + nonce succeeds
  assert.equal(releaseLeaseMutexSync(lockPath, process.pid + 1, "nonce-B"), true);
  assert.equal(fs.existsSync(lockPath), false);
});

test("Fix #2.2: multi-process concurrency race under withLeaseMutexSync preserves strict mutual exclusion", async t => {
  const home = makeTempDir(t, "pp-fix2-mutex-race-");
  const counterFile = path.join(home, "counter.txt");
  fs.writeFileSync(counterFile, "0");
  const leaseModule = path.resolve(__dirname, "../dist/main/agent-browser-lease.js");
  const workerScript = `
    const fs = require("node:fs");
    const { withLeaseMutexSync } = require(${JSON.stringify(leaseModule)});
    const home = process.argv[1];
    const counterFile = process.argv[2];
    const iterations = Number(process.argv[3]);
    for (let i = 0; i < iterations; i++) {
      withLeaseMutexSync(home, 19224, () => {
        const current = Number(fs.readFileSync(counterFile, "utf8").trim());
        fs.writeFileSync(counterFile, String(current + 1));
      }, { waitMs: 10000, pollMs: 5 });
    }
  `;

  const workers = 6;
  const iterations = 15;
  await Promise.all(
    Array.from({ length: workers }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", workerScript, home, counterFile, String(iterations)], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stderr = "";
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.once("error", reject);
      child.once("exit", code => code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${stderr}`)));
    }))
  );

  assert.equal(Number(fs.readFileSync(counterFile, "utf8").trim()), workers * iterations);
  assert.equal(fs.existsSync(path.join(agentBrowserProfileLeaseDir(home), "cdp-19224.lock")), false);
});

// ============================================================================
// Fix #2.3: Management Server & CLI timeout alignment for iPhone long commands
// ============================================================================

test("Fix #2.3: management protocol timeout mapping aligns client and server for 180s/360s/720s iPhone commands", () => {
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "ping" }), PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS);
  assert.equal(profilePilotManagementServerTimeoutMs({ action: "ping" }), PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS);

  for (const method of ["iphone-setup", "iphone-prepare-wda", "iphone-install-signed"]) {
    const cmd = { action: "phone", method };
    assert.equal(profilePilotManagementCommandTimeoutMs(cmd), 180_000, `${method} client timeout`);
    assert.equal(profilePilotManagementCommandTimeoutMs(cmd, 125_000), 180_000, `${method} phone CLI timeout must not clamp to 125s`);
    assert.ok(profilePilotManagementServerTimeoutMs(cmd) >= 180_000, `${method} server timeout must cover 180s`);
  }

  for (const method of ["iphone-signing-setup", "iphone-sign-sideloadly"]) {
    const cmd = { action: "phone", method };
    assert.equal(profilePilotManagementCommandTimeoutMs(cmd), 360_000, `${method} client timeout`);
    assert.equal(profilePilotManagementCommandTimeoutMs(cmd, 125_000), 360_000, `${method} phone CLI timeout must not clamp to 125s`);
    assert.ok(profilePilotManagementServerTimeoutMs(cmd) >= 360_000, `${method} server timeout must cover 360s`);
  }

  const renewCmd = { action: "phone", method: "iphone-renew-wda" };
  assert.equal(profilePilotManagementCommandTimeoutMs(renewCmd), 720_000);
  assert.equal(profilePilotManagementCommandTimeoutMs(renewCmd, 125_000), 720_000);
  assert.ok(profilePilotManagementServerTimeoutMs(renewCmd) >= 720_000);

  const followSetupCmd = { action: "phone", method: "follow-command", params: { op: "setup" } };
  assert.equal(profilePilotManagementCommandTimeoutMs(followSetupCmd), 360_000);
  assert.ok(profilePilotManagementServerTimeoutMs(followSetupCmd) >= 360_000);

  // Regular phone command respects phone CLI's 125s default
  assert.equal(profilePilotManagementCommandTimeoutMs({ action: "phone", method: "list" }, 125_000), 125_000);
});

test("Fix #2.3: Management Server extends socket timeout for long iPhone commands instead of dropping at base timeout", async t => {
  const home = makeTempDir(t, "pp-fix2-mgmt-timeout-");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const slowDelayMs = 180;
  const udid = "00008110-0011223344556677";

  const mockProfileManager = {
    async getState() { await sleep(slowDelayMs); return { profiles: [], defaultProfileId: null }; },
    setDefaultProfile: async () => {},
    createProfile: async () => {},
    renameProfile: async () => {},
    configureProfileBrowser: async () => {},
    launchProfile: async () => {},
    launchProfileWithCdp: async () => {},
    closeProfile: async () => {},
    deleteProfile: async () => {}
  };
  const mockPhoneService = {
    iphones: {
      tools: {
        setup: async () => { await sleep(slowDelayMs); return { ok: "setup" }; },
        prepareWda: async () => { await sleep(slowDelayMs); return { ok: "prepare-wda" }; },
        installSigned: async () => { await sleep(slowDelayMs); return { ok: "install-signed" }; }
      },
      signing: {
        setup: async () => { await sleep(slowDelayMs); return { ok: "signing-setup" }; },
        repair: async () => { await sleep(slowDelayMs); return { ok: "sign-sideloadly" }; },
        renew: async () => { await sleep(slowDelayMs); return { ok: "renew-wda" }; }
      },
      maintain: async (_udid, fn) => fn()
    }
  };

  const server = await startProfilePilotManagementServer({
    homeDir: home,
    requestTimeoutMs: 70,
    profileManager: mockProfileManager,
    getPhoneService: () => mockPhoneService
  });
  t.after(() => server.close());

  // 1. Ordinary slow command (profile.list) gets dropped by the 70ms base server timeout
  await assert.rejects(
    () => requestProfilePilotManagement({ action: "profile.list" }, home, process.env, 5_000),
    error => Boolean(error)
  );

  // 2. All long iPhone commands extend the server socket timeout and succeed without ECONNRESET
  const longCommands = [
    [{ action: "phone", method: "iphone-setup", params: {} }, "setup"],
    [{ action: "phone", method: "iphone-prepare-wda", params: {} }, "prepare-wda"],
    [{ action: "phone", method: "iphone-install-signed", params: { udid, ipa: "/tmp/demo.ipa" } }, "install-signed"],
    [{ action: "phone", method: "iphone-signing-setup", params: {} }, "signing-setup"],
    [{ action: "phone", method: "iphone-sign-sideloadly", params: { udid } }, "sign-sideloadly"],
    [{ action: "phone", method: "iphone-renew-wda", params: { udid } }, "renew-wda"]
  ];

  for (const [command, expected] of longCommands) {
    const response = await requestProfilePilotManagement(command, home, process.env, 5_000);
    assert.equal(response.ok, true, `${command.method} must succeed without premature server timeout`);
    assert.deepEqual(response.data, { ok: expected });
  }
});
