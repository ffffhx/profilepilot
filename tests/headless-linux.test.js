const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const chromeLaunch = require("../dist/main/chrome-launch.js");
const { BrowserGatewayDaemon } = require("../dist/main/browser-gateway-daemon.js");
const {
  requestBrowserGateway,
  resolveBrowserGatewayDaemonScriptPath
} = require("../dist/main/browser-gateway-client.js");
const {
  parseProfilePilotCliArgs,
  runProfilePilotCli
} = require("../dist/main/profilepilot-cli.js");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function writeFakePipeChrome(dir) {
  const scriptPath = path.join(dir, "fake-pipe-chrome.js");
  const argsFile = path.join(dir, "launched-args.json");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const argsFile = process.env.FAKE_CHROME_ARGS_FILE;
if (argsFile) {
  fs.writeFileSync(argsFile, JSON.stringify({ argv: process.argv.slice(2), display: process.env.DISPLAY || null }), "utf8");
}
const readPipe = fs.createReadStream(null, { fd: 3 });
const writePipe = fs.createWriteStream(null, { fd: 4 });
let buffer = Buffer.alloc(0);
function send(payload) {
  writePipe.write(JSON.stringify(payload) + "\\0");
}
readPipe.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const idx = buffer.indexOf(0);
    if (idx < 0) break;
    const raw = buffer.subarray(0, idx).toString("utf8");
    buffer = buffer.subarray(idx + 1);
    if (!raw) continue;
    const message = JSON.parse(raw);
    if (message.method === "Browser.getVersion") {
      send({ id: message.id, result: { product: "Chrome/137.0.0.0", protocolVersion: "1.3", userAgent: "HeadlessChrome/137" } });
    } else if (message.method === "Target.getTargets") {
      send({ id: message.id, result: { targetInfos: [{ targetId: "page-1", type: "page", title: "Linux Smoke", url: "https://example.test/", attached: false }] } });
    } else if (message.method === "Target.attachToTarget") {
      send({ id: message.id, result: { sessionId: "session-1" } });
    } else if (message.method === "Target.activateTarget") {
      send({ id: message.id, result: {} });
    } else if (message.method === "Browser.close") {
      send({ id: message.id, result: {} });
      setTimeout(() => process.exit(0), 20);
    } else {
      send({ id: message.id, result: {} });
    }
  }
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  return { scriptPath, argsFile };
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk) => { stderr += String(chunk); return true; } }
    },
    output: () => ({ stdout, stderr })
  };
}

test("Linux browser discovery resolves PATH binaries, chromium-browser, standard fallback paths, and Xvfb", () => {
  const pathFiles = new Set(["/usr/local/bin/chromium-browser"]);
  assert.equal(
    chromeLaunch.resolveBrowserExecutable(
      "chrome",
      { PATH: "/usr/local/bin:/usr/bin" },
      "linux",
      "/home/dev",
      (p) => pathFiles.has(p)
    ),
    "/usr/local/bin/chromium-browser"
  );

  // Even with empty/minimal PATH, standard Linux fallback locations are discovered.
  const fallbackFiles = new Set(["/opt/google/chrome/google-chrome"]);
  assert.equal(
    chromeLaunch.resolveBrowserExecutable(
      "chrome",
      { PATH: "" },
      "linux",
      "/home/dev",
      (p) => fallbackFiles.has(p)
    ),
    "/opt/google/chrome/google-chrome"
  );

  const snapFiles = new Set(["/snap/bin/chromium"]);
  assert.equal(
    chromeLaunch.resolveBrowserExecutable(
      "chromium",
      { PATH: "/usr/bin" },
      "linux",
      "/home/dev",
      (p) => snapFiles.has(p)
    ),
    "/snap/bin/chromium"
  );

  assert.equal(typeof chromeLaunch.resolveXvfbExecutable, "function");
  assert.equal(
    chromeLaunch.resolveXvfbExecutable(
      { PATH: "" },
      "linux",
      (p) => p === "/usr/bin/Xvfb"
    ),
    "/usr/bin/Xvfb"
  );
});

test("Linux Chrome launch flags default to --headless=new and switch cleanly for --headed/$DISPLAY/Xvfb/root", () => {
  assert.equal(typeof chromeLaunch.resolveLinuxDisplayMode, "function");
  assert.equal(typeof chromeLaunch.buildLinuxChromeLaunchArgs, "function");

  // Default on headless Linux: --headless=new + container-safe flags
  const defaultHeadless = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof", "--no-first-run"],
    { platform: "linux", env: {}, uid: 1000 }
  );
  assert.equal(defaultHeadless.display.mode, "headless");
  assert.equal(defaultHeadless.display.needsXvfb, false);
  assert.ok(defaultHeadless.args.includes("--headless=new"));
  assert.ok(defaultHeadless.args.includes("--disable-gpu"));
  assert.ok(defaultHeadless.args.includes("--disable-dev-shm-usage"));
  assert.ok(!defaultHeadless.args.includes("--no-sandbox"));

  // Headed with $DISPLAY: omits --headless=new and does not need Xvfb
  const headedWithDisplay = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof", "--headless=new"],
    { platform: "linux", headed: true, env: { DISPLAY: ":99" }, uid: 1000 }
  );
  assert.equal(headedWithDisplay.display.mode, "headed");
  assert.equal(headedWithDisplay.display.display, ":99");
  assert.equal(headedWithDisplay.display.needsXvfb, false);
  assert.ok(!headedWithDisplay.args.some((arg) => arg.startsWith("--headless")));
  assert.ok(headedWithDisplay.args.includes("--disable-dev-shm-usage"));

  // Headed without $DISPLAY or $WAYLAND_DISPLAY: requires Xvfb
  const headedNoDisplay = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof"],
    { platform: "linux", headed: true, env: {}, uid: 1000 }
  );
  assert.equal(headedNoDisplay.display.mode, "headed");
  assert.equal(headedNoDisplay.display.needsXvfb, true);
  assert.ok(!headedNoDisplay.args.some((arg) => arg.startsWith("--headless")));

  // Explicit --xvfb requests Xvfb headed mode
  const explicitXvfb = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof"],
    { platform: "linux", xvfb: true, env: {}, uid: 1000 }
  );
  assert.equal(explicitXvfb.display.mode, "headed");
  assert.equal(explicitXvfb.display.needsXvfb, true);

  // Root user or PROFILEPILOT_CHROME_NO_SANDBOX=1 adds --no-sandbox
  const rootLaunch = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof"],
    { platform: "linux", env: {}, uid: 0 }
  );
  assert.ok(rootLaunch.args.includes("--no-sandbox"));

  const envNoSandbox = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof"],
    { platform: "linux", env: { PROFILEPILOT_CHROME_NO_SANDBOX: "1" }, uid: 1000 }
  );
  assert.ok(envNoSandbox.args.includes("--no-sandbox"));

  // macOS/Windows args remain untouched
  const macArgs = chromeLaunch.buildLinuxChromeLaunchArgs(
    ["--user-data-dir=/tmp/prof"],
    { platform: "darwin", env: {}, uid: 501 }
  );
  assert.deepEqual(macArgs.args, ["--user-data-dir=/tmp/prof"]);
  assert.equal(macArgs.display.reason, "non-linux");
});

test("Linux window focus and Gateway handoff/reveal degrade gracefully without throwing", async () => {
  assert.equal(typeof chromeLaunch.isWindowFocusSupported, "function");
  assert.equal(chromeLaunch.isWindowFocusSupported("darwin"), true);
  assert.equal(chromeLaunch.isWindowFocusSupported("win32"), true);
  assert.equal(chromeLaunch.isWindowFocusSupported("linux"), false);

  const focused = await chromeLaunch.focusProfileWindow([process.pid], undefined, { platform: "linux" });
  assert.equal(focused, false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lin-gw-"));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  const { scriptPath } = writeFakePipeChrome(root);
  const port = await freePort();
  const daemon = new BrowserGatewayDaemon(home, {
    platform: "linux",
    allowTestBrowserExecutable: true
  });
  await daemon.start();
  try {
    await requestBrowserGateway({
      action: "launch-profile",
      profileId: "isolated:linux-handoff",
      profileName: "Linux Handoff",
      publicPort: port,
      executable: process.execPath,
      args: [scriptPath]
    }, { homeDir: home });
    await requestBrowserGateway({
      action: "acquire",
      publicPort: port,
      sessionId: "cx-linux-handoff",
      daemonInstanceId: "daemon-linux-handoff"
    }, { homeDir: home });
    await requestBrowserGateway({
      action: "raw-cdp",
      publicPort: port,
      sessionId: "cx-linux-handoff",
      daemonInstanceId: "daemon-linux-handoff",
      method: "Target.activateTarget",
      params: { targetId: "page-1" }
    }, { homeDir: home });

    const activated = await requestBrowserGateway({
      action: "activate-agent-target",
      publicPort: port
    }, { homeDir: home });
    assert.equal(activated.ok, true);
    assert.equal(activated.profileFocused, false);
    assert.equal(activated.focusError, null);
    assert.equal(activated.focusSkipped, "linux_window_focus_unavailable");

    const handoff = await requestBrowserGateway({
      action: "control",
      sessionId: "cx-linux-handoff",
      command: "takeover",
      pendingUserAction: "完成 SSO 登录",
      revealAgentTarget: true
    }, { homeDir: home });
    assert.equal(handoff.ok, true);
    assert.equal(handoff.profile.ownership, "user");
    assert.equal(handoff.profileFocused, false);
    assert.equal(handoff.revealError, null);
    assert.equal(handoff.focusSkipped, "linux_window_focus_unavailable");
  } finally {
    await daemon.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolveBrowserGatewayDaemonScriptPath prefers bundled .cjs and falls back to .js", () => {
  assert.equal(typeof resolveBrowserGatewayDaemonScriptPath, "function");
  // The resolver joins with the host separator, so expectations do too.
  const bundled = path.join("/opt/ppilot/lib", "browser-gateway-daemon.cjs");
  assert.equal(resolveBrowserGatewayDaemonScriptPath("/opt/ppilot/lib", {}, (p) => p === bundled), bundled);
  const compiled = path.join("/opt/ppilot/dist/main", "browser-gateway-daemon.js");
  assert.equal(resolveBrowserGatewayDaemonScriptPath("/opt/ppilot/dist/main", {}, (p) => p === compiled), compiled);
});

test("Non-Electron headless Linux CLI manages gateway daemon and persistent profiles end-to-end", async () => {
  const parsedHeaded = parseProfilePilotCliArgs([
    "browser", "profile", "start", "work", "--cdp", "9231", "--headed", "--xvfb", "--no-sandbox", "--json"
  ]);
  assert.equal(parsedHeaded.command.action, "profile.start");
  assert.equal(parsedHeaded.command.cdp, true);
  assert.equal(parsedHeaded.command.cdpPort, 9231);
  assert.equal(parsedHeaded.command.headed, true);
  assert.equal(parsedHeaded.command.xvfb, true);
  assert.equal(parsedHeaded.command.noSandbox, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lin-cli-"));
  const home = path.join(root, "h");
  const dataDir = path.join(root, "d");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const { scriptPath, argsFile } = writeFakePipeChrome(root);
  const cdpPort = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    PROFILEPILOT_HOME: home,
    PROFILEPILOT_GATEWAY_HOME: home,
    PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "missing-mgmt"),
    CPM_DATA_DIR: dataDir,
    PROFILEPILOT_HEADLESS_MODE: "1",
    PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE: "1",
    CHROME_BINARY: scriptPath,
    FAKE_CHROME_ARGS_FILE: argsFile
  };

  async function runCli(args) {
    const capture = captureIo();
    const code = await runProfilePilotCli(args, capture.io, { homeDir: home, env });
    return { code, ...capture.output() };
  }

  try {
    // 1. Gateway start / ping / status
    const gwStart = await runCli(["gateway", "start", "--json"]);
    assert.equal(gwStart.code, 0, gwStart.stderr);
    const gwStartJson = JSON.parse(gwStart.stdout);
    assert.equal(gwStartJson.ok, true);
    assert.equal(gwStartJson.running, true);
    assert.ok(Number.isInteger(gwStartJson.pid));

    const gwPing = await runCli(["gateway", "ping", "--json"]);
    assert.equal(gwPing.code, 0, gwPing.stderr);
    assert.equal(JSON.parse(gwPing.stdout).ok, true);

    // 2. Status in headless mode succeeds without Electron desktop app
    const statusRes = await runCli(["status", "--json"]);
    assert.equal(statusRes.code, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.data.mode, "headless-linux");
    assert.equal(statusJson.data.gateway.running, true);

    // 3. Profile CRUD without Electron
    const created = await runCli(["browser", "profile", "create", "--name", "Linux Work", "--json"]);
    assert.equal(created.code, 0, created.stderr);
    const createdProfile = JSON.parse(created.stdout).data.profile;
    assert.equal(createdProfile.name, "Linux Work");
    assert.equal(createdProfile.manageable, true);

    const listed = await runCli(["browser", "profile", "list", "--json"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout).data.profiles.some((p) => p.id === createdProfile.id), true);

    const renamed = await runCli(["browser", "profile", "rename", createdProfile.id, "Linux SSO", "--json"]);
    assert.equal(renamed.code, 0, renamed.stderr);
    assert.equal(JSON.parse(renamed.stdout).data.profile.name, "Linux SSO");

    const configured = await runCli(["browser", "profile", "configure", "Linux SSO", "--hide-automation", "on", "--json"]);
    assert.equal(configured.code, 0, configured.stderr);
    assert.equal(JSON.parse(configured.stdout).data.profile.hide_automation, true);

    const defaulted = await runCli(["browser", "profile", "default", "Linux SSO", "--json"]);
    assert.equal(defaulted.code, 0, defaulted.stderr);
    assert.equal(JSON.parse(defaulted.stdout).data.saved.id, createdProfile.id);

    // 4. Start profile with CDP via gateway daemon directly (no Electron)
    const started = await runCli(["browser", "profile", "start", "Linux SSO", "--cdp", String(cdpPort), "--json"]);
    assert.equal(started.code, 0, started.stderr);
    const startedProfile = JSON.parse(started.stdout).data.profile;
    assert.equal(startedProfile.running, true);
    assert.equal(startedProfile.cdp_port, cdpPort);

    // Wait briefly for the spawned fake Chrome process to flush its startup argv file
    const argsDeadline = Date.now() + 2_000;
    while (!fs.existsSync(argsFile) && Date.now() < argsDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const launched = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.ok(launched.argv.some((arg) => arg.startsWith("--user-data-dir=")));
    assert.ok(launched.argv.includes("--headless=new"));
    assert.ok(launched.argv.includes("--disable-blink-features=AutomationControlled"));
    assert.ok(launched.argv.includes("--disable-dev-shm-usage"));

    // Verify real CDP round-trip over the headless Gateway pipe
    const acquired = await requestBrowserGateway({
      action: "acquire",
      publicPort: cdpPort,
      sessionId: "cx-linux-e2e",
      daemonInstanceId: "daemon-linux-e2e"
    }, { homeDir: home });
    assert.equal(acquired.ok, true);
    const targetsRes = await requestBrowserGateway({
      action: "raw-cdp",
      publicPort: cdpPort,
      sessionId: "cx-linux-e2e",
      daemonInstanceId: "daemon-linux-e2e",
      method: "Target.getTargets"
    }, { homeDir: home });
    assert.equal(targetsRes.ok, true);
    assert.equal(targetsRes.result.targetInfos[0].title, "Linux Smoke");

    // 5. Stop profile
    const stopped = await runCli(["browser", "profile", "stop", "Linux SSO", "--json"]);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.equal(JSON.parse(stopped.stdout).data.profile.running, false);

    // 6. Delete profile requires --yes, succeeds with --yes
    const delDenied = await runCli(["browser", "profile", "delete", "Linux SSO", "--json"]);
    assert.notEqual(delDenied.code, 0);

    const deleted = await runCli(["browser", "profile", "delete", "Linux SSO", "--yes", "--json"]);
    assert.equal(deleted.code, 0, deleted.stderr);
    assert.equal(JSON.parse(deleted.stdout).data.deleted_profile.id, createdProfile.id);

    // 7. Stop gateway daemon cleanly
    const gwStop = await runCli(["gateway", "stop", "--json"]);
    assert.equal(gwStop.code, 0, gwStop.stderr);
    assert.equal(JSON.parse(gwStop.stdout).ok, true);
  } finally {
    await runCli(["gateway", "stop", "--json"]).catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Headless Linux CLI supports --headed with $DISPLAY, reports XVFB_NOT_FOUND when display/Xvfb absent, and doctor reports headless checks", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lin-hd-"));
  const home = path.join(root, "h");
  const dataDir = path.join(root, "d");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const { scriptPath, argsFile } = writeFakePipeChrome(root);
  const cdpPort = await freePort();
  const baseEnv = {
    ...process.env,
    HOME: home,
    PROFILEPILOT_HOME: home,
    PROFILEPILOT_GATEWAY_HOME: home,
    PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "missing-mgmt"),
    PROFILEPILOT_LOG_ROOT: path.join(root, "logs"),
    CPM_DATA_DIR: dataDir,
    PROFILEPILOT_HEADLESS_MODE: "1",
    PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE: "1",
    CHROME_BINARY: scriptPath,
    FAKE_CHROME_ARGS_FILE: argsFile
  };

  async function runCli(args, env = baseEnv) {
    const capture = captureIo();
    const code = await runProfilePilotCli(args, capture.io, { homeDir: home, env });
    return { code, ...capture.output() };
  }

  try {
    // doctor in headless Linux mode emits linux-* checks
    const doc = await runCli(["doctor", "--json"]);
    assert.equal(doc.code, 0, doc.stderr);
    const report = JSON.parse(doc.stdout);
    assert.ok(report.checks.some((c) => c.id === "linux-headless-mode" && c.status === "ok"));
    assert.ok(report.checks.some((c) => c.id === "linux-chrome" && c.status === "ok"));

    const created = await runCli(["browser", "profile", "create", "--name", "SSO Profile", "--json"]);
    assert.equal(created.code, 0, created.stderr);

    // --headed without $DISPLAY and with empty PATH (no Xvfb) -> clean XVFB_NOT_FOUND
    const noDisplayEnv = { ...baseEnv, DISPLAY: "", WAYLAND_DISPLAY: "", XVFB_BINARY: "" };
    // Override PATH only if /usr/bin/Xvfb doesn't exist on host (macOS has no /usr/bin/Xvfb)
    if (!fs.existsSync("/usr/bin/Xvfb") && !fs.existsSync("/usr/local/bin/Xvfb") && !fs.existsSync("/opt/X11/bin/Xvfb")) {
      const noXvfb = await runCli(["browser", "profile", "start", "SSO Profile", "--cdp", String(cdpPort), "--headed", "--json"], { ...noDisplayEnv, PATH: "" });
      assert.notEqual(noXvfb.code, 0);
      assert.equal(JSON.parse(noXvfb.stderr).error.code, "XVFB_NOT_FOUND");
    }

    // --headed WITH DISPLAY=:42 omits --headless=new and passes DISPLAY=:42 to Chrome
    const headedEnv = { ...baseEnv, DISPLAY: ":42" };
    const started = await runCli(["browser", "profile", "start", "SSO Profile", "--cdp", String(cdpPort), "--headed", "--json"], headedEnv);
    assert.equal(started.code, 0, started.stderr);
    const startedData = JSON.parse(started.stdout).data.profile;
    assert.equal(startedData.display_mode, "headed");
    assert.equal(startedData.display, ":42");

    const argsDeadline = Date.now() + 2_000;
    while (!fs.existsSync(argsFile) && Date.now() < argsDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const launched = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.equal(launched.display, ":42");
    assert.ok(!launched.argv.some((arg) => arg.startsWith("--headless")));

    await runCli(["browser", "profile", "stop", "SSO Profile", "--json"]);
    await runCli(["gateway", "stop", "--json"]);
  } finally {
    await runCli(["gateway", "stop", "--json"]).catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
