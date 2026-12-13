const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const test = require("node:test");

const {
  executeProfilePilotManagementCommand,
  startProfilePilotManagementServer
} = require("../dist/main/profilepilot-management-server.js");
const {
  createDoctorReport,
  parseProfilePilotCliArgs,
  requestProfilePilotManagement
} = require("../dist/main/profilepilot-cli.js");

test("browser profile commands retain the management API and legacy aliases", () => {
  for (const args of [
    ['list', '--json'], ['get', 'native:Default'], ['create', '--name', '中文 Profile'],
    ['rename', 'isolated:test', '新名称'], ['configure', 'isolated:test', '--hide-automation', 'on'],
    ['start', 'isolated:test'], ['start', 'isolated:test', '--cdp'], ['start', 'isolated:test', '--cdp', '9225'],
    ['stop', 'isolated:test'], ['delete', 'isolated:test', '--yes', '--json']
  ]) {
    assert.deepEqual(parseProfilePilotCliArgs(['browser', 'profile', ...args]), parseProfilePilotCliArgs(['profile', ...args]));
  }
  assert.equal(parseProfilePilotCliArgs(['browser', 'profile', 'delete', 'isolated:test']).command.confirmed, false);
});

test("default Profile commands use the UI setting and retain missing targets", async () => {
  const state = { profiles: [{ id: 'native:Default', name: 'Daily', source: 'native' }, { id: 'isolated:work', name: 'Work', source: 'isolated' }], defaultProfile: null };
  const manager = { getState: async () => state, setDefaultProfile: async id => { state.defaultProfile = id === null ? null : { id, name: state.profiles.find(p => p.id === id).name }; } };
  const execute = args => executeProfilePilotManagementCommand(parseProfilePilotCliArgs(['browser', 'profile', 'default', ...args]).command, { profileManager: manager });
  assert.equal((await execute([])).saved, null);
  assert.equal((await execute(['native:Default'])).saved.id, 'native:Default', 'system Profiles support setting an Agent default');
  let listing = await executeProfilePilotManagementCommand({ action: 'profile.list' }, { profileManager: manager });
  assert.equal(listing.profiles[0].is_agent_default, true);
  await execute(['Work']);
  listing = await executeProfilePilotManagementCommand({ action: 'profile.list' }, { profileManager: manager });
  assert.deepEqual(listing.profiles.map(p => p.is_agent_default), [false, true]);
  state.profiles.pop();
  assert.equal((await execute([])).saved.id, 'isolated:work');
  assert.equal((await execute([])).profile, null);
  assert.equal((await execute(['--clear'])).saved, null);
});

test("profile readiness distinguishes a legacy extension and refreshes after upgrade", async () => {
  const { nativeProfileAvailability, NATIVE_REQUIRED_CAPABILITIES } = require('../dist/main/tasks/native-compatibility');
  const manager = fakeProfileManager();
  let state = { connected: true, taskTabs: true, extensionVersion: '0.1.0' };
  const options = { profileManager: manager, getTaskService: () => ({ profileAvailability: id => id === 'native:Default' ? nativeProfileAvailability(state) : undefined }) };
  const first = await executeProfilePilotManagementCommand({ action: 'profile.list' }, options);
  assert.equal(first.profiles[0].task_ready, false);
  assert.equal(first.profiles[0].task_unavailable_code, 'NATIVE_EXTENSION_UPDATE_REQUIRED');
  assert.match(first.profiles[0].task_unavailable_reason, /0\.2\.0/);
  assert.equal(first.profiles[1].task_ready, undefined);
  state = { connected: true, taskTabs: true, extensionVersion: '0.2.0', capabilities: [...NATIVE_REQUIRED_CAPABILITIES] };
  const upgraded = await executeProfilePilotManagementCommand({ action: 'profile.get', selector: 'native:Default' }, options);
  assert.equal(upgraded.profile.task_ready, true);
  assert.equal(upgraded.profile.task_unavailable_reason, undefined);
  state.connected = false;
  const disconnected = await executeProfilePilotManagementCommand({ action: 'profile.get', selector: 'native:Default' }, options);
  assert.equal(disconnected.profile.task_unavailable_code, 'NATIVE_EXTENSION_DISCONNECTED');
});

test("management commands provide safe CRUD for ProfilePilot-owned Profiles", async () => {
  const manager = fakeProfileManager();

  const listed = await executeProfilePilotManagementCommand({ action: "profile.list" }, { profileManager: manager });
  assert.deepEqual(listed.profiles.map((profile) => [profile.name, profile.manageable]), [
    ["系统默认 Profile", false],
    ["朋友试用", true]
  ]);

  const created = await executeProfilePilotManagementCommand(
    { action: "profile.create", name: "PPE 验证" },
    { profileManager: manager }
  );
  assert.equal(created.profile.name, "PPE 验证");
  assert.equal(created.profile.manageable, true);

  const id = created.profile.id;
  const renamed = await executeProfilePilotManagementCommand(
    { action: "profile.rename", selector: id, name: "PPE 回归" },
    { profileManager: manager }
  );
  assert.equal(renamed.profile.name, "PPE 回归");

  const started = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: id },
    { profileManager: manager }
  );
  assert.equal(started.changed, true);
  assert.equal(started.profile.running, true);
  const startedAgain = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: id },
    { profileManager: manager }
  );
  assert.equal(startedAgain.changed, false);

  const stopped = await executeProfilePilotManagementCommand(
    { action: "profile.stop", selector: id },
    { profileManager: manager }
  );
  assert.equal(stopped.profile.running, false);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.delete", selector: id, confirmed: false },
      { profileManager: manager }
    ),
    (error) => error.code === "PROFILE_DELETE_CONFIRMATION_REQUIRED"
  );
  const deleted = await executeProfilePilotManagementCommand(
    { action: "profile.delete", selector: id, confirmed: true },
    { profileManager: manager }
  );
  assert.equal(deleted.deleted_profile.id, id);
  assert.equal(deleted.recoverable, true);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.rename", selector: "native:Default", name: "Nope" },
      { profileManager: manager }
    ),
    (error) => error.code === "PROFILE_CLI_MANAGED_ONLY"
  );
});

test("management server authenticates a local CLI request and cleans up its socket", async () => {
  // macOS limits Unix-domain socket paths to roughly 100 bytes; keep the fixture root short.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ppm-"));
  const home = path.join(root, "home");
  const managementRoot = path.join(root, "control");
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: managementRoot };
  fs.mkdirSync(home, { recursive: true });
  const handle = await startProfilePilotManagementServer({
    profileManager: fakeProfileManager(),
    homeDir: home,
    env,
    appVersion: "test-version"
  });
  try {
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(handle.socketPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(managementRoot, "secret")).mode & 0o777, 0o600);
    }
    const unauthorized = await rawManagementRequest(handle.socketPath, {
      version: 1,
      id: "unauthorized",
      token: "0".repeat(64),
      command: { action: "ping" }
    });
    assert.equal(unauthorized.ok, false);
    assert.equal(unauthorized.error.code, "MANAGEMENT_UNAUTHORIZED");
    const response = await requestProfilePilotManagement({ action: "ping" }, home, env);
    assert.equal(response.ok, true);
    assert.equal(response.data.app_version, "test-version");
    assert.equal(response.data.protocol_version, 1);
  } finally {
    await handle.close();
    if (process.platform !== "win32") assert.equal(fs.existsSync(handle.socketPath), false);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI parser exposes stable profile management commands and explicit delete confirmation", () => {
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "list", "--json"]), {
    json: true,
    command: { action: "profile.list" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "create", "--name", "PPE 验证", "--json"]), {
    json: true,
    command: { action: "profile.create", name: "PPE 验证" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "delete", "isolated:one"]), {
    json: false,
    command: { action: "profile.delete", selector: "isolated:one", confirmed: false }
  });
  assert.equal(
    parseProfilePilotCliArgs(["profile", "delete", "isolated:one", "--yes"]).command.confirmed,
    true
  );
  assert.throws(() => parseProfilePilotCliArgs(["profile", "rename", "only-one-value"]), /rename 需要/);
  const before = Date.now() - 2 * 60 * 60 * 1000;
  const logs = parseProfilePilotCliArgs(["logs", "--level", "error", "--since", "2h", "--limit", "50", "--json"]);
  const after = Date.now() - 2 * 60 * 60 * 1000;
  assert.equal(logs.local, "logs");
  assert.equal(logs.json, true);
  assert.deepEqual(logs.levels, ["error"]);
  assert.ok(logs.since >= before && logs.since <= after);
  assert.equal(logs.limit, 50);
  assert.equal(logs.follow, false);
  assert.deepEqual(parseProfilePilotCliArgs(["doctor", "--json"]), { local: "doctor", json: true });
  assert.throws(() => parseProfilePilotCliArgs(["logs", "--level", "fatal"]), /--level/);
});

test("doctor reports an offline app together with local diagnostic state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "profilepilot-doctor-"));
  const home = path.join(root, "home");
  const env = {
    ...process.env,
    PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "missing-management"),
    PROFILEPILOT_LOG_ROOT: path.join(root, "logs")
  };
  fs.mkdirSync(home, { recursive: true });
  try {
    const report = await createDoctorReport(home, env);
    assert.equal(report.status, "warning");
    assert.equal(report.app.running, false);
    assert.match(report.app.error, /未运行/);
    assert.equal(report.logs.recent_errors, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fakeProfileManager() {
  let next = 1;
  let profiles = [
    fakeProfile({ id: "native:Default", name: "系统默认 Profile", source: "native", dirName: "Default" }),
    fakeProfile({ id: "isolated:friend", name: "朋友试用", source: "isolated", dirName: "friend" })
  ];
  const state = () => ({ profiles });
  return {
    async getState() {
      return state();
    },
    async createProfile(name) {
      const id = `created-${next++}`;
      const dirName = `created-${id}`;
      profiles.push(fakeProfile({ id: `isolated:${id}`, name, source: "isolated", dirName }));
      return { id, name, dirName, createdAt: new Date().toISOString(), lastLaunchedAt: null };
    },
    async renameProfile(id, name) {
      profiles = profiles.map((profile) => profile.id === id ? { ...profile, name } : profile);
    },
    async configureProfileBrowser(id, hideAutomation) {
      profiles = profiles.map((profile) => profile.id === id ? { ...profile, hideAutomation } : profile);
    },
    async launchProfile(id) {
      profiles = profiles.map((profile) => profile.id === id ? { ...profile, running: true } : profile);
    },
    async launchProfileWithCdp(id, portInput) {
      profiles = profiles.map((profile) => {
        if (profile.id !== id) return profile;
        const cdpPort = portInput ?? profile.fixedCdpPort ?? 9223;
        return { ...profile, running: true, cdpPort };
      });
    },
    async closeProfile(id) {
      profiles = profiles.map((profile) => profile.id === id ? { ...profile, running: false, cdpPort: null } : profile);
    },
    async deleteProfile(id) {
      const deletedProfile = profiles.find((profile) => profile.id === id);
      profiles = profiles.filter((profile) => profile.id !== id);
      return { deletedProfile, trashPath: `/Trash/${deletedProfile.dirName}`, state: state() };
    }
  };
}

test("CLI saves a per-Profile automation setting without restarting or changing other Profiles", async () => {
  const manager = fakeProfileManager();
  await manager.launchProfile("isolated:friend");
  const parsed = parseProfilePilotCliArgs(["profile", "configure", "isolated:friend", "--hide-automation", "on", "--json"]);
  const changed = await executeProfilePilotManagementCommand(parsed.command, { profileManager: manager });
  assert.equal(changed.profile.hide_automation, true);
  assert.equal(changed.profile.running, true);
  assert.equal(changed.profile.agent_access, "allowed");
  assert.equal(changed.restart_required, true);
  const unchanged = await executeProfilePilotManagementCommand(parsed.command, { profileManager: manager });
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.restart_required, false);
  const listed = await executeProfilePilotManagementCommand({ action: "profile.list" }, { profileManager: manager });
  assert.equal(listed.profiles[0].hide_automation, false);
  const off = parseProfilePilotCliArgs(["profile", "configure", "isolated:friend", "--hide-automation", "off"]);
  const disabled = await executeProfilePilotManagementCommand(off.command, { profileManager: manager });
  assert.equal(disabled.profile.hide_automation, false);
  await assert.rejects(() => executeProfilePilotManagementCommand({ ...parsed.command, selector: "native:Default" }, { profileManager: manager }), { code: "PROFILE_CLI_MANAGED_ONLY" });
  await assert.rejects(() => executeProfilePilotManagementCommand({ ...parsed.command, hideAutomation: "true" }, { profileManager: manager }), { code: "PROFILE_BROWSER_SETTINGS_INVALID" });
  assert.throws(() => parseProfilePilotCliArgs(["profile", "configure", "isolated:friend", "--hide-automation", "maybe"]), /on\|off/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "configure", "isolated:friend"]), /configure/);
});

test("CLI supports starting an isolated Profile with CDP and guards running-mode mismatches", async () => {
  assert.deepEqual(parseProfilePilotCliArgs(["browser", "profile", "start", "isolated:friend", "--cdp", "--json"]), {
    json: true,
    command: { action: "profile.start", selector: "isolated:friend", cdp: true }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp", "9225"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9225 }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp=9226"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9226 }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "--cdp", "isolated:friend"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:friend", cdp: true }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "start", "--cdp", "9227", "isolated:friend"]), {
    json: false,
    command: { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9227 }
  });
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp", "80"]), /1024-65535/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp", "abc"]), /1024-65535/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp="]), /1024-65535/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "isolated:friend", "--cdp", "--cdp"]), /重复/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "start", "--cdp"]), /需要 Profile/);

  const manager = fakeProfileManager();
  const started = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: "isolated:friend", cdp: true },
    { profileManager: manager }
  );
  assert.equal(started.changed, true);
  assert.equal(started.profile.running, true);
  assert.equal(started.profile.cdp_port, 9223);

  const startedAgain = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: "isolated:friend", cdp: true },
    { profileManager: manager }
  );
  assert.equal(startedAgain.changed, false);
  assert.equal(startedAgain.profile.cdp_port, 9223);

  const samePort = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9223 },
    { profileManager: manager }
  );
  assert.equal(samePort.changed, false);

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9229 },
      { profileManager: manager }
    ),
    { code: "PROFILE_CDP_PORT_MISMATCH" }
  );

  await executeProfilePilotManagementCommand({ action: "profile.stop", selector: "isolated:friend" }, { profileManager: manager });
  const customPort = await executeProfilePilotManagementCommand(
    { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 9229 },
    { profileManager: manager }
  );
  assert.equal(customPort.changed, true);
  assert.equal(customPort.profile.cdp_port, 9229);

  await executeProfilePilotManagementCommand({ action: "profile.stop", selector: "isolated:friend" }, { profileManager: manager });
  await executeProfilePilotManagementCommand({ action: "profile.start", selector: "isolated:friend" }, { profileManager: manager });
  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "isolated:friend", cdp: true },
      { profileManager: manager }
    ),
    { code: "PROFILE_CDP_RESTART_REQUIRED" }
  );

  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "native:Default", cdp: true },
      { profileManager: manager }
    ),
    { code: "PROFILE_CLI_MANAGED_ONLY" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "isolated:friend", cdp: "yes" },
      { profileManager: manager }
    ),
    { code: "PROFILE_START_OPTIONS_INVALID" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "isolated:friend", cdp: false, cdpPort: 9225 },
      { profileManager: manager }
    ),
    { code: "PROFILE_START_OPTIONS_INVALID" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand(
      { action: "profile.start", selector: "isolated:friend", cdp: true, cdpPort: 80 },
      { profileManager: manager }
    ),
    { code: "INVALID_CDP_PORT" }
  );
});

function rawManagementRequest(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let output = "";
    socket.setEncoding("utf8");
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline !== -1) {
        socket.destroy();
        resolve(JSON.parse(output.slice(0, newline)));
      }
    });
  });
}

function fakeProfile(input) {
  return {
    ...input,
    running: false,
    cdpPort: null,
    fixedCdpPort: null,
    bifrostProxy: null,
    upstreamProxy: null,
    directConnection: false,
    projectTag: null,
    agentAccessDisabled: false,
    agentBrowserOccupancy: null,
    createdAt: "2026-08-16T00:00:00.000Z",
    lastLaunchedAt: null
  };
}
