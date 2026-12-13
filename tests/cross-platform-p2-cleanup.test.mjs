import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { loadCli } = require("./cli-test-build.cjs");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function capture() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (v) => { out += String(v); } },
      stderr: { write: (v) => { err += String(v); } }
    },
    out: () => out,
    err: () => err,
    json: () => JSON.parse(out || err)
  };
}

// ---------------------------------------------------------------------------
// 1. macOS native/desktop-mac.swift fixes & compiled helper smoke test
// ---------------------------------------------------------------------------

test("desktop-mac.swift fixes RunLoop activation, per-screen backingScaleFactor, timeout race, and safe collapse/expand", () => {
  const source = fs.readFileSync(path.join(repoRoot, "native", "desktop-mac.swift"), "utf8");

  // 1) activateWindow drives RunLoop and verifies live frontmost state
  assert.match(source, /private func pumpRunLoop\(for interval: TimeInterval\)/);
  assert.match(source, /RunLoop\.current\.run\(mode: \.default, before:/);
  assert.match(source, /private func isProcessFrontmost\(_ pid: pid_t\) -> Bool/);
  assert.match(source, /private func activateWindow\(_ target: TargetWindow\) throws[\s\S]*?pumpRunLoop\(for: 0\.01\)/);

  // 2) ScreenCaptureKit uses target window's screen backingScaleFactor instead of NSScreen.main
  assert.doesNotMatch(source, /NSScreen\.main\?\.backingScaleFactor/);
  assert.match(source, /private func backingScaleFactor\(for windowBounds: CGRect\) -> CGFloat/);
  assert.match(source, /CGDisplayBounds\(displayID\)/);
  assert.match(source, /let scale = backingScaleFactor\(for: windowBounds\)/);

  // 3) Timeout result uses lock-protected box and cancels Task on timeout (no data race)
  assert.match(source, /private final class LockedBox<Value>: @unchecked Sendable/);
  assert.match(source, /let resultBox = LockedBox<CGImage\?>\(nil\)/);
  assert.match(source, /if semaphore\.wait\(timeout: \.now\(\) \+ \.milliseconds\(4500\)\) == \.timedOut \{[\s\S]*?task\.cancel\(\)/);

  // 4) collapse/expand never blindly falls back to kAXPressAction without checking current state
  assert.match(source, /private func axExpandedState\(_ element: AXUIElement, role: String\? = nil\) -> Bool\?/);
  assert.match(source, /"expandCollapseStatus": expandedVal != nil \? "readable" : "unsupported"/);
  assert.match(source, /guard let currentlyOpen = axExpandedState\(ax\) else \{[\s\S]*?DESKTOP_ACTION_UNSUPPORTED/);
  assert.match(source, /if currentlyOpen != wantOpen \{[\s\S]*?kAXPressAction/);
});

test("compiled macOS desktop helper answers read-only diagnostics without foreground side effects", { skip: process.platform !== "darwin" }, async () => {
  const bin = path.join(repoRoot, "dist", "native", "profilepilot-desktop-mac");
  assert.ok(fs.existsSync(bin), "profilepilot-desktop-mac binary must exist after npm run build");

  const child = spawn(bin, ["--input-marker", "0123456789abcdef"], {
    stdio: ["pipe", "pipe", "pipe"]
  });

  const reply = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("desktop-mac diagnostics timed out"));
    }, 5000);
    child.stdout.on("data", chunk => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        resolve(JSON.parse(buffer.slice(0, newline)));
      }
    });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.stdin.write(JSON.stringify({ id: "diag-1", operation: "diagnostics", params: {} }) + "\n");
  });

  assert.equal(reply.id, "diag-1");
  assert.equal(reply.ok, true);
  assert.equal(reply.result.platform, "darwin");
  assert.equal(typeof reply.result.interactiveDesktop, "boolean");

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("desktop-mac cancel timed out")); }, 3000);
    child.once("exit", code => { clearTimeout(timer); resolve(code); });
    child.stdin.write(JSON.stringify({ operation: "cancel" }) + "\n");
    child.stdin.end();
  });
  assert.equal(exitCode, 0);
});

// ---------------------------------------------------------------------------
// 2. Android PhoneServer.java & adb-forwarding.ts fixes
// ---------------------------------------------------------------------------

test("Android PhoneServer.java uses buffered bounded line reading, capped response encoding, and non-silent error handling", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "android-phone/app/src/main/java/io/github/profilepilot/phone/PhoneServer.java"),
    "utf8"
  );
  assert.match(source, /new BufferedInputStream\(socket\.getInputStream\(\), INPUT_BUFFER_BYTES\)/);
  assert.match(source, /static final int MAX_LINE_BYTES = 8192/);
  assert.match(source, /static final int MAX_RESPONSE_BYTES = 8 \* 1024 \* 1024/);
  assert.match(source, /static byte\[\] encodeBoundedResponse\(JSONObject response, int maxBytes\)/);
  assert.match(source, /PHONE_RESPONSE_TOO_LARGE/);
  assert.match(source, /PHONE_SERVER_BUSY/);
  assert.doesNotMatch(source, /catch\s*\(\s*Exception\s+ignored\s*\)/);
  assert.match(source, /logWarning\("Phone request failed: " \+ error\.getClass\(\)\.getSimpleName\(\)\)/);
});

test("AdbForwarding cleans up adb-forwards.json when device is unplugged and closes concurrent spawn/cleanup races", async (t) => {
  const { AdbForwarding } = loadCli("src/main/phones/adb-forwarding.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-adb-fwd-p2-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const journal = path.join(root, "adb-forwards.json");
  const leaseA = randomUUID();
  const leaseB = randomUUID();

  // Case A: device unplugged on reverse and forward cleans up journal instead of leaking forever
  let mode = "online";
  const calls = [];
  const maps = new Map();
  const adb = {
    run: async (args) => {
      calls.push(args);
      if (mode === "unplugged") {
        if (args[0] === "-s") throw new Error(`error: device '${args[1]}' not found`);
        if (args[0] === "forward" && args[1] === "--list") return "";
      }
      if (mode === "unplugged-host-present") {
        if (args[0] === "-s" && args[3] === "--list") throw new Error(`error: device '${args[1]}' not found`);
        if (args[0] === "forward" && args[1] === "--list") return "PHONE tcp:18100 tcp:9000\n";
        if (args[0] === "-s" && args[3] === "--remove") throw new Error("error: listener 'tcp:18100' not found");
      }
      if (mode === "offline") throw new Error("device offline");
      if (args[3] === "--list") return [...maps].map(([k, v]) => `PHONE ${k} ${v}`).join("\n");
      if (args[3] === "--remove") maps.delete(args[4]);
      return "";
    },
    spawn: (args, opts) => {
      calls.push(args);
      const local = args[4];
      maps.set(local, args[5]);
      return { done: Promise.resolve({ code: 0, signal: null }), end() {}, write: async () => {}, abort() {} };
    }
  };

  const fwd = new AdbForwarding(adb, journal);
  await fwd.spawn(leaseA, 1, "PHONE", ["reverse", "tcp:18101", "tcp:9001"], { stdout() {}, stderr() {} }).done;
  await fwd.spawn(leaseA, 1, "PHONE", ["forward", "tcp:18100", "tcp:9000"], { stdout() {}, stderr() {} }).done;
  assert.equal(JSON.parse(fs.readFileSync(journal, "utf8")).length, 2);

  // Unplugged: both reverse and forward entries are removed from journal
  mode = "unplugged";
  await fwd.cleanup(leaseA);
  assert.deepEqual(fwd.owners(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), []);

  // Unplugged with stale host listing returning listener-not-found on remove also cleans up
  mode = "online";
  await fwd.spawn(leaseA, 2, "PHONE", ["forward", "tcp:18100", "tcp:9000"], { stdout() {}, stderr() {} }).done;
  mode = "unplugged-host-present";
  await fwd.cleanup(leaseA);
  assert.deepEqual(fwd.owners(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), []);

  // Transient offline error still retains ownership for retry
  mode = "online";
  await fwd.spawn(leaseA, 3, "PHONE", ["reverse", "tcp:18102", "tcp:9002"], { stdout() {}, stderr() {} }).done;
  mode = "offline";
  await assert.rejects(fwd.cleanup(leaseA), /保留所有权/);
  assert.equal(fwd.owners().length, 1);
  mode = "online";
  await fwd.cleanup(leaseA);
  assert.equal(fwd.owners().length, 0);

  // Case B: concurrent spawn race window on same local endpoint + cleanup waiting for in-flight spawn
  let releaseSpawn;
  const slowAdb = {
    run: async (args) => {
      if (args[3] === "--list") return "PHONE tcp:18200 tcp:9200\n";
      return "";
    },
    spawn: () => ({
      done: new Promise(resolve => { releaseSpawn = () => resolve({ code: 0, signal: null }); }),
      end() {},
      write: async () => {},
      abort() {}
    })
  };
  const raceFwd = new AdbForwarding(slowAdb, journal);
  const first = raceFwd.spawn(leaseB, 1, "PHONE", ["forward", "tcp:18200", "tcp:9200"], { stdout() {}, stderr() {} });
  // Second concurrent spawn on same key must throw synchronously before first resolves!
  assert.throws(
    () => raceFwd.spawn(leaseA, 1, "PHONE", ["forward", "tcp:18200", "tcp:9999"], { stdout() {}, stderr() {} }),
    /端口已有映射/
  );
  // Start cleanup while first spawn is still in-flight; cleanup must wait and then remove it!
  const cleanupPromise = raceFwd.cleanup(leaseB);
  releaseSpawn();
  await first.done;
  await cleanupPromise;
  assert.deepEqual(raceFwd.owners(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(journal, "utf8")), []);
});

// ---------------------------------------------------------------------------
// 3. Cross-platform boundaries: launcher.ts, browser-engine/service.ts, lock.ts
// ---------------------------------------------------------------------------

test("browser-service/launcher.ts compares Windows roots case-insensitively (C:\\ vs c:\\)", () => {
  const { sameCanonicalRoot, normalizeRootForComparison } = loadCli("src/main/browser-service/launcher.ts");
  assert.equal(
    sameCanonicalRoot("C:\\Users\\Alice\\AppData\\Local\\ProfilePilot\\browser-tasks", "c:\\users\\alice\\appdata\\local\\profilepilot\\browser-tasks\\", "win32"),
    true
  );
  assert.equal(
    sameCanonicalRoot("C:\\Users\\Alice\\browser-tasks", "c:/Users/Alice/browser-tasks", "win32"),
    true
  );
  assert.equal(
    sameCanonicalRoot("C:\\Users\\Alice\\browser-tasks", "D:\\Users\\Alice\\browser-tasks", "win32"),
    false
  );
  assert.equal(normalizeRootForComparison("C:\\", "win32"), "c:\\");
  assert.equal(sameCanonicalRoot("/tmp/ProfilePilot", "/tmp/profilepilot", "linux"), false);
  assert.equal(sameCanonicalRoot("/tmp/ProfilePilot/", "/tmp/ProfilePilot", "linux"), true);
});

test("browser-engine/service.ts treats EPERM/EACCES from process.kill(pid, 0) as alive and ESRCH as dead", () => {
  const { isEngineProcessAlive } = require("../dist/main/browser-engine/service.js");
  const makeKill = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(isEngineProcessAlive(process.pid), true);
  assert.equal(isEngineProcessAlive(12345, makeKill("EPERM")), true);
  assert.equal(isEngineProcessAlive(12345, makeKill("EACCES")), true);
  assert.equal(isEngineProcessAlive(12345, makeKill("ESRCH")), false);
  assert.equal(isEngineProcessAlive(0), false);
  assert.equal(isEngineProcessAlive(-5), false);
});

test("browser-service/lock.ts applies 30s mtime fallback for empty/corrupted .recovery marker", (t) => {
  const { acquireBrowserServiceLock } = loadCli("src/main/browser-service/lock.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-lock-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const lockFile = path.join(root, "browser-service.lock");
  const recoveryFile = `${lockFile}.recovery`;

  // Stale dead-PID lock + fresh empty .recovery (written < 30s ago) must NOT be stolen
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483647, id: "dead-owner" }));
  fs.writeFileSync(recoveryFile, "");
  assert.equal(acquireBrowserServiceLock(root), undefined);
  assert.equal(fs.existsSync(recoveryFile), true);

  // Live-PID .recovery must NOT be stolen even if old
  fs.writeFileSync(recoveryFile, JSON.stringify({ pid: process.pid, id: "live-recovery" }));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(recoveryFile, oldTime, oldTime);
  assert.equal(acquireBrowserServiceLock(root), undefined);

  // Corrupted/empty .recovery older than 30s MUST be reclaimed so lock never deadlocks permanently
  fs.writeFileSync(recoveryFile, "{corrupt");
  fs.utimesSync(recoveryFile, oldTime, oldTime);
  const release = acquireBrowserServiceLock(root);
  assert.equal(typeof release, "function");
  assert.equal(fs.existsSync(recoveryFile), false);
  release();
  assert.equal(fs.existsSync(lockFile), false);
});

// ---------------------------------------------------------------------------
// 4. Unified --flag=VALUE across all 6 CLI entrypoints + top-level ppilot CLI
// ---------------------------------------------------------------------------

test("all 6 CLI entrypoints consistently accept --flag=VALUE and reject =VALUE on booleans", async (t) => {
  const { main: runExtensionCli } = loadCli("src/main/native-control/cli.ts");
  const { parseDebugArgs } = loadCli("src/main/browser-debug/arguments.ts");
  const { parseBrowserDoctorArgs } = loadCli("src/main/control-doctor.ts");
  const { runElectronCli } = loadCli("src/main/electron-cli.ts");
  const { runDesktopCli } = loadCli("src/main/desktop/cli.ts");
  const { runGpuiCli } = loadCli("src/main/gpui/cli.ts");
  const { runPhoneCli } = loadCli("src/main/phones/cli.ts");
  const { runIphoneCli } = loadCli("src/main/phones/iphone-cli.ts");
  const { runPhoneSmsCli } = loadCli("src/main/phones/sms-cli.ts");
  const { runInternetPhoneCli } = loadCli("src/main/phones/internet-cli.ts");
  const { runScreenCameraCli } = loadCli("src/main/phones/screen-camera-cli.ts");
  const { runGameFollowCli } = loadCli("src/main/phones/game-follow-cli.ts");
  const { parseRemoteCliArgs } = loadCli("src/main/remote-control-cli.ts");
  const { parseProfilePilotCliArgs } = loadCli("src/main/profilepilot-cli.ts");

  // 1) browser (native-control/cli.ts, browser-debug/arguments.ts, control-doctor.ts)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ext-cli-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  let stdoutBuf = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { stdoutBuf += String(chunk); return true; };
  try {
    await runExtensionCli(["service", "status", `--root=${tmpRoot}`]);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.deepEqual(JSON.parse(stdoutBuf), { ok: true, result: { service: "browser", running: false } });

  await assert.rejects(
    runExtensionCli(["claim", "--profile=native:Default", "--new-tab=true"]),
    /布尔开关/
  );
  await assert.rejects(
    runExtensionCli(["tabs", "--json=true"]),
    /布尔开关/
  );

  const dbg = parseDebugArgs("network", ["requests", "--filter=https://a.test?x=1", "--limit=25", "--type=fetch,xhr", "--failed"]);
  assert.equal(dbg.action, "requests");
  assert.equal(dbg.filter, "https://a.test?x=1");
  assert.equal(dbg.limit, 25);
  assert.equal(dbg.type, "fetch,xhr");
  assert.equal(dbg.failed, true);
  assert.throws(() => parseDebugArgs("network", ["requests", "--failed=true"]), /does not accept/);

  const doc = parseBrowserDoctorArgs(["doctor", "--profile=native:Default", "--session=t1", `--root=${tmpRoot}`, "--timeout=5000"]);
  assert.equal(doc.profileId, "native:Default");
  assert.equal(doc.sessionId, "t1");
  assert.equal(doc.timeoutMs, 5000);
  assert.throws(() => parseBrowserDoctorArgs(["doctor", "--json=true"]), /布尔开关/);

  // 2) electron (electron-cli.ts)
  const electronCalls = [];
  const e1 = capture();
  assert.equal(
    await runElectronCli(["--session=e-sess", "inspect", "my-app", "--json"], e1.io, {}, {
      request: async (cmd) => {
        electronCalls.push(cmd);
        return { version: 1, id: "1", ok: true, data: { app: { id: "local-app:1", name: "my-app" } } };
      }
    }),
    0
  );
  assert.deepEqual(electronCalls[0], { action: "local-app", method: "inspect", selector: "my-app" });

  const e2 = capture();
  assert.equal(
    await runElectronCli(["logs", "my-app", "--tail=42", "--grep=port=3000", "--json"], e2.io, {}, {
      request: async (cmd) => {
        electronCalls.push(cmd);
        return { version: 1, id: "2", ok: true, data: { logs: "ok" } };
      }
    }),
    0
  );
  assert.deepEqual(electronCalls[1], { action: "local-app", method: "logs", selector: "my-app", tailLines: 42, grep: "port=3000" });

  const e3 = capture();
  assert.equal(
    await runElectronCli(["configure", "my-app", '--params={"command":"npm run dev"}'], e3.io, {}, {
      request: async (cmd) => {
        electronCalls.push(cmd);
        return { version: 1, id: "3", ok: true, data: { status: "configured" } };
      }
    }),
    0
  );
  assert.deepEqual(electronCalls[2].input, { command: "npm run dev" });

  const eBad = capture();
  assert.equal(await runElectronCli(["list", "--all=true"], eBad.io, {}, { request: async () => ({ version: 1, id: "4", ok: true, data: {} }) }), 64);

  // 3) desktop (desktop/cli.ts)
  const desktopCalls = [];
  const d1 = capture();
  assert.equal(
    await runDesktopCli(
      ["--session=d-sess", "wait", "--name=Save", "--text=", "--timeout-ms=500", "--interval-ms=100", "--json"],
      async (cmd) => { desktopCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { matched: true } }; },
      d1.io
    ),
    0
  );
  assert.equal(desktopCalls[0].session, "d-sess");
  assert.equal(desktopCalls[0].condition.name, "Save");
  assert.equal(desktopCalls[0].condition.text, "");
  assert.equal(desktopCalls[0].timeoutMs, 500);

  // 4) phone (phones/cli.ts + iphone-cli.ts + sms-cli.ts + internet/camera/follow sub-CLIs)
  const phoneCalls = [];
  const p1 = capture();
  assert.equal(
    await runPhoneCli(
      ["--device=pixel-8", "--backend=basic", "readiness", "--json"],
      async (cmd) => { phoneCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { readyToStart: true } }; },
      p1.io
    ),
    0
  );
  assert.deepEqual(phoneCalls[0], { action: "phone", method: "readiness", params: { id: "pixel-8", backend: "basic" } });

  const pBad = capture();
  assert.equal(await runPhoneCli(["readiness", "--device=pixel-8", "--json=true"], async () => ({ version: 1, id: "1", ok: true, data: {} }), pBad.io), 2);

  const ip1 = capture();
  const ipCalls = [];
  assert.equal(
    await runIphoneCli(
      ["add", "--endpoint=http://127.0.0.1:8100", "--name=TestPhone", "--json"],
      async (cmd) => { ipCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { id: "iphone-1" } }; },
      ip1.io
    ),
    0
  );
  assert.deepEqual(ipCalls[0], { action: "phone", method: "iphone-add", params: { endpoint: "http://127.0.0.1:8100", name: "TestPhone" } });

  const ipBad = capture();
  assert.equal(await runIphoneCli(["usb-start", "--udid=", "--wait"], async () => ({ version: 1, id: "1", ok: true, data: {} }), ipBad.io), 2);
  const ipBad2 = capture();
  assert.equal(await runIphoneCli(["usb-start", "--udid=abc", "--wait=true"], async () => ({ version: 1, id: "1", ok: true, data: {} }), ipBad2.io), 2);

  const sms1 = capture();
  const smsCalls = [];
  assert.equal(
    await runPhoneSmsCli(
      ["list", "--device=mac-messages", "--limit=5", "--sender=Bank", "--code-only", "--json"],
      async (cmd) => { smsCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { messages: [] } }; },
      sms1.io
    ),
    0
  );
  assert.equal(smsCalls[0].params.device, "mac-messages");
  assert.equal(smsCalls[0].params.limit, 5);
  assert.equal(smsCalls[0].params.codeOnly, true);

  const netCalls = [];
  const net1 = capture();
  assert.equal(
    await runInternetPhoneCli(
      ["install-status", "--device=internet-1", "--job=job-42", "--json"],
      async (cmd) => { netCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { status: "done" } }; },
      net1.io
    ),
    0
  );
  assert.deepEqual(netCalls[0], { action: "phone", method: "internet-install-status", params: { id: "internet-1", jobId: "job-42" } });

  const camCalls = [];
  const cam1 = capture();
  assert.equal(
    await runScreenCameraCli(
      ["probe", "--device=pixel-8", "--json"],
      async (cmd) => { camCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { supported: true } }; },
      cam1.io
    ),
    0
  );
  assert.deepEqual(camCalls[0], { action: "phone", method: "camera-probe", params: { id: "pixel-8" } });

  const followCalls = [];
  const fl1 = capture();
  const followRunId = randomUUID();
  assert.equal(
    await runGameFollowCli(
      ["stop", `--run-id=${followRunId}`],
      async (cmd) => { followCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { stopped: true } }; },
      fl1.io
    ),
    0
  );
  assert.deepEqual(followCalls[0], { action: "phone", method: "follow-command", params: { op: "stop", runId: followRunId } });

  // 5) gpui (gpui/cli.ts)
  const gpuiCalls = [];
  const g1 = capture();
  assert.equal(
    await runGpuiCli(
      ["--session=g-sess", "call", "--tool=get_element", '--params={"id":"btn=1"}', "--json"],
      async (cmd) => { gpuiCalls.push(cmd); return { version: 1, id: "1", ok: true, data: { result: {} } }; },
      g1.io
    ),
    0
  );
  assert.equal(gpuiCalls[0].session, "g-sess");
  assert.deepEqual(gpuiCalls[0].params, { id: "btn=1" });

  // 6) remote (remote-control-cli.ts)
  const rConn = parseRemoteCliArgs(["connect", "dev-1", "--lease-seconds=600", "--json"]);
  assert.equal(rConn.kind, "connect");
  assert.equal(rConn.deviceId, "dev-1");
  assert.equal(rConn.leaseSeconds, 600);
  assert.equal(rConn.json, true);

  const sid = "a".repeat(32);
  const rid = "b".repeat(32);
  const rNav = parseRemoteCliArgs([
    "browser", "navigate",
    `--session=${sid}`,
    "--browser=br-1",
    "--url=https://example.com/search?a=1&b=2",
    `--request-id=${rid}`,
    "--no-observe"
  ]);
  assert.equal(rNav.session, sid);
  assert.equal(rNav.params.browserId, "br-1");
  assert.equal(rNav.params.url, "https://example.com/search?a=1&b=2");
  assert.equal(rNav.requestId, rid);
  assert.equal(rNav.observeAfter, false);

  const rAct = parseRemoteCliArgs([
    "window", "action",
    `--session=${sid}`,
    '--params={"kind":"invoke","ref":"e1"}'
  ]);
  assert.equal(rAct.paramsInline, '{"kind":"invoke","ref":"e1"}');

  assert.throws(() => parseRemoteCliArgs(["devices", "--json=true"]), /布尔开关/);
  assert.throws(() => parseRemoteCliArgs(["status", "--session="]), /需要值/);

  // Top-level ppilot doctor & profile create/configure --flag=VALUE
  const topDoc = parseProfilePilotCliArgs(["doctor", "--route=browser", "--profile=native:Default", "--session=t1", "--json"]);
  assert.equal(topDoc.local, "doctor");
  assert.equal(topDoc.route, "browser");
  assert.equal(topDoc.profileId, "native:Default");
  assert.equal(topDoc.sessionId, "t1");

  const topCreate = parseProfilePilotCliArgs(["profile", "create", "--name=Work=1", "--browser=edge", "--json"]);
  assert.equal(topCreate.command.name, "Work=1");
  assert.equal(topCreate.command.browserKind, "edge");

  const topCfg = parseProfilePilotCliArgs(["profile", "configure", "Work", "--hide-automation=on"]);
  assert.equal(topCfg.command.hideAutomation, true);
});
