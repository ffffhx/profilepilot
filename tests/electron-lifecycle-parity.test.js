const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { loadCli } = require("./cli-test-build.cjs");

const { executeLocalAppManagementCommand } = loadCli("src/main/local-apps/management.ts");
const { LocalAppsService } = loadCli("src/main/local-apps/service.ts");
const { runElectronCli } = loadCli("src/main/electron-cli.ts");
const { runProfilePilotCli } = loadCli("src/main/profilepilot-cli.ts");
const { executeProfilePilotManagementCommand } = loadCli("src/main/profilepilot-management-server.ts");

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: s => { stdout += s; } },
      stderr: { write: s => { stderr += s; } }
    },
    stdout: () => stdout,
    stderr: () => stderr,
    json: () => JSON.parse(stdout || stderr)
  };
}

const ok = data => ({ version: 1, id: "test", ok: true, data });

function makeRequest(service, options = {}) {
  return async command => {
    try {
      const data = await executeProfilePilotManagementCommand(command, {
        getLocalAppsService: () => service,
        onMutation: options.onMutation
      });
      return ok(data);
    } catch (error) {
      return {
        version: 1,
        id: "test",
        ok: false,
        error: {
          code: error.code || "PROFILEPILOT_MANAGEMENT_ERROR",
          message: error.message || String(error)
        }
      };
    }
  };
}

test("register supports launch, attach (auto agentPort), service mode, and --dry-run on a real LocalAppsService", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-electron-parity-reg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const service = new LocalAppsService(path.join(dir, "store"));
  let mutations = 0;
  const request = makeRequest(service, { onMutation: () => { mutations++; } });

  // 1) --dry-run validates service mode without mutating store or firing onMutation
  const servicePayload = {
    name: "API Service",
    mode: "service",
    cwd: projectDir,
    command: "node server.js",
    cdpPort: null,
    servicePort: 47632,
    serviceProcess: path.join(projectDir, "server.js"),
    logPath: path.join(projectDir, "service.log"),
    environment: "API_SECRET=top-secret"
  };
  const dryOut = capture();
  assert.equal(
    await runProfilePilotCli(["electron", "register", "--params-stdin", "--dry-run", "--json"], dryOut.io, {
      stdin: Readable.from([JSON.stringify(servicePayload)]),
      request
    }),
    0
  );
  const dryResult = dryOut.json();
  assert.equal(dryResult.ok, true);
  assert.equal(dryResult.result.dryRun, true);
  assert.equal(dryResult.result.valid, true);
  assert.equal(dryResult.result.app.mode, "service");
  assert.equal(service.snapshot().length, 0);
  assert.equal(mutations, 0);

  // 2) Real service-mode register via --params-stdin (also verifies profilepilot-cli forwards stdin)
  const svcOut = capture();
  assert.equal(
    await runProfilePilotCli(["electron", "register", "--params-stdin", "--json"], svcOut.io, {
      stdin: Readable.from([JSON.stringify(servicePayload)]),
      request
    }),
    0
  );
  const svcJson = svcOut.json();
  assert.equal(svcJson.ok, true);
  assert.equal(svcJson.result.status, "registered");
  assert.equal(svcJson.result.app.mode, "service");
  assert.equal(svcJson.result.app.port, null);
  assert.equal(svcJson.routing.state, "unsupported");
  assert.deepEqual(svcJson.routing.nextCommand.argv, ["ppilot", "electron", "logs", svcJson.result.app.id]);
  assert.doesNotMatch(svcOut.stdout(), /top-secret/);
  assert.equal(mutations, 1);

  // 3) Attach mode omitting cwd, command, and agentPort (auto-allocate)
  const attachOut = capture();
  assert.equal(
    await runElectronCli(["register", "--params", JSON.stringify({ name: "Attach Auto", mode: "attach", cdpPort: 44101 })], attachOut.io, {}, { request }),
    0
  );
  assert.equal(attachOut.json().result.app.port, null);
  assert.equal(mutations, 2);

  // 4) Launch mode omitting agentPort (auto-allocate)
  const launchFile = path.join(dir, "launch.json");
  fs.writeFileSync(launchFile, JSON.stringify({
    name: "Launch Auto",
    mode: "launch",
    cwd: projectDir,
    command: "npx electron --remote-debugging-port={cdpPort} .",
    cdpPort: 44201
  }));
  const launchOut = capture();
  assert.equal(await runElectronCli(["register", "--params-file", launchFile], launchOut.io, {}, { request }), 0);
  assert.equal(launchOut.json().result.app.mode, "launch");
  assert.equal(mutations, 3);

  // 5) --dry-run catches port conflict against existing registered app
  const conflictOut = capture();
  assert.equal(
    await runElectronCli(["register", "--params", JSON.stringify({ name: "Conflict", mode: "attach", cdpPort: 44101 }), "--dry-run"], conflictOut.io, {}, { request }),
    1
  );
  assert.equal(conflictOut.json().code, "LOCAL_APP_INVALID_ARGUMENTS");
  assert.equal(service.snapshot().length, 3);

  // 6) Invalid mode-specific combinations rejected before transport (exit 64)
  for (const invalid of [
    { name: "Bad Service", mode: "service", cwd: projectDir, command: "node a.js" },
    { name: "Service With CDP", mode: "service", cwd: projectDir, command: "node a.js", servicePort: 47633, serviceProcess: path.join(projectDir, "a.js"), cdpPort: 44300 },
    { name: "Attach No Ports", mode: "attach" },
    { name: "Launch With ServicePort", mode: "launch", cwd: projectDir, command: "npm run dev", cdpPort: 44301, servicePort: 47634 }
  ]) {
    const bad = capture();
    assert.equal(await runElectronCli(["register", "--params", JSON.stringify(invalid)], bad.io, {}, { request }), 64, invalid.name);
    assert.equal(bad.json().code, "ELECTRON_CLI_INVALID_ARGUMENTS");
  }
});

test("update edits full registration fields with --dry-run, guards, and redaction while configure stays narrow", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-electron-parity-upd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "proj");
  fs.mkdirSync(projectDir, { recursive: true });
  const service = new LocalAppsService(path.join(dir, "store"));
  const id = await service.save({
    name: "Notes App",
    mode: "launch",
    cwd: projectDir,
    command: "npm run dev",
    environment: "OLD_SECRET=abc",
    cdpPort: 45101,
    inspectPort: null,
    agentPort: 45102
  });
  await service.save({
    name: "Other App",
    mode: "attach",
    cwd: "",
    command: "",
    environment: "",
    cdpPort: 45201,
    inspectPort: null,
    agentPort: 45202
  });
  let mutations = 0;
  const request = makeRequest(service, { onMutation: () => { mutations++; } });

  // 1) --dry-run validates partial patch without modifying config or firing onMutation
  const dryOut = capture();
  assert.equal(
    await runElectronCli(["update", "Notes App", "--params", JSON.stringify({ name: "Notes Pro", agentPort: 45109, environment: "NEW_SECRET=xyz" }), "--dry-run"], dryOut.io, {}, { request }),
    0
  );
  assert.equal(dryOut.json().result.dryRun, true);
  assert.deepEqual([...dryOut.json().result.updatedFields].sort(), ["agentPort", "environment", "name"]);
  assert.doesNotMatch(dryOut.stdout(), /NEW_SECRET|OLD_SECRET|npm run dev/);
  assert.equal(service.get(id).name, "Notes App");
  assert.equal(mutations, 0);

  // 2) Duplicate name rejected
  const dupOut = capture();
  assert.equal(
    await runElectronCli(["update", id, "--params", JSON.stringify({ name: "Other App" })], dupOut.io, {}, { request }),
    1
  );
  assert.equal(dupOut.json().code, "LOCAL_APP_ALREADY_REGISTERED");
  assert.equal(mutations, 0);

  // 3) Real update persists merged config without leaking credentials/raw ports
  const updOut = capture();
  assert.equal(
    await runElectronCli(["--json", "update", `local-app:${id}`, "--params", JSON.stringify({
      name: "Notes Pro",
      inspectPort: 45103,
      agentPort: 45109,
      environment: "NEW_SECRET=xyz"
    })], updOut.io, {}, { request }),
    0
  );
  assert.equal(updOut.json().result.status, "updated");
  assert.equal(updOut.json().result.app.name, "Notes Pro");
  assert.equal(updOut.json().result.app.port, 45109);
  assert.doesNotMatch(updOut.stdout(), /NEW_SECRET|45101|45103|npm run dev/);
  assert.equal(service.get(id).name, "Notes Pro");
  assert.equal(service.get(id).command, "npm run dev");
  assert.equal(service.get(id).inspectPort, 45103);
  assert.equal(service.get(id).environment, "NEW_SECRET=xyz");
  assert.equal(mutations, 1);

  // 4) Mode switch launch -> service clears CDP/agent ports and sets service config
  const switchOut = capture();
  assert.equal(
    await runElectronCli(["update", id, "--params", JSON.stringify({
      mode: "service",
      servicePort: 47701,
      serviceProcess: path.join(projectDir, "worker.js"),
      logPath: path.join(projectDir, "worker.log")
    })], switchOut.io, {}, { request }),
    0
  );
  assert.equal(switchOut.json().result.app.mode, "service");
  assert.equal(service.get(id).cdpPort, null);
  assert.equal(service.get(id).agentPort, null);
  assert.equal(service.get(id).servicePort, 47701);
  assert.equal(mutations, 2);

  // 5) Sibling-branch protection: configure STILL rejects non-(command/cwd) fields
  const cfgReject = capture();
  assert.equal(
    await runElectronCli(["configure", id, "--params", JSON.stringify({ name: "Disallowed" })], cfgReject.io, {}, { request }),
    64
  );
  assert.equal(cfgReject.json().code, "ELECTRON_CLI_INVALID_ARGUMENTS");

  // 6) Empty patch rejected
  const emptyOut = capture();
  assert.equal(await runElectronCli(["update", id, "--params", "{}"], emptyOut.io, {}, { request }), 64);
});

test("start, stop, restart CLI dispatch cleanly and protect occupied Agent sessions", async () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const events = [];
  let running = false;
  let agent = { connected: false };
  const makeRow = () => ({
    id,
    name: "Managed Electron",
    mode: "launch",
    cwd: "/app",
    command: "npm run dev",
    environment: "SECRET=1",
    cdpPort: 46101,
    inspectPort: null,
    agentPort: 46102,
    managed: running,
    controls: { start: !running, stop: running, restart: running },
    runtime: { status: running ? "running" : "stopped", pid: running ? 999 : null, startedAt: null, exitCode: null, error: "" },
    debug: { renderer: running, main: false, targets: [] },
    agent
  });
  const mockService = {
    snapshot: () => [makeRow()],
    list: async () => [makeRow()],
    get: () => makeRow(),
    save: async () => id,
    connect: async () => ({ status: "connected" }),
    syncAgents: async () => {},
    start: async target => { events.push(["start", target]); running = true; },
    stop: async target => { events.push(["stop", target]); running = false; },
    restart: async target => { events.push(["restart", target]); running = true; }
  };
  let mutations = 0;
  const request = makeRequest(mockService, { onMutation: () => { mutations++; } });

  for (const verb of ["start", "restart", "stop"]) {
    const out = capture();
    assert.equal(await runProfilePilotCli(["electron", verb, "Managed Electron", "--json"], out.io, { request }), 0);
    assert.equal(out.json().result.status, verb);
  }
  assert.deepEqual(events, [["start", id], ["restart", id], ["stop", id]]);
  assert.equal(mutations, 3);

  // Occupied Agent session blocks stop and restart without touching lifecycle
  running = true;
  agent = { connected: true, sessionId: "active-task", ownership: "agent", connectionActive: true };
  for (const verb of ["stop", "restart"]) {
    const blocked = capture();
    assert.equal(await runElectronCli([verb, id], blocked.io, {}, { request }), 1);
    assert.equal(blocked.json().code, "LOCAL_APP_BUSY");
    assert.equal(blocked.json().recovery.nextStep, "wait-for-owner");
  }
  assert.equal(events.length, 3);
  assert.equal(mutations, 3);
});

test("remove and delete enforce --yes destructive guard, support --dry-run, and preserve project files", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-electron-parity-rm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectDir = path.join(dir, "project-files");
  fs.mkdirSync(projectDir, { recursive: true });
  const sentinelFile = path.join(projectDir, "keep-me.txt");
  fs.writeFileSync(sentinelFile, "important");

  const service = new LocalAppsService(path.join(dir, "store"));
  const id1 = await service.save({
    name: "Removable One",
    mode: "launch",
    cwd: projectDir,
    command: "npm run dev",
    environment: "",
    cdpPort: 46201,
    inspectPort: null,
    agentPort: 46202
  });
  const id2 = await service.save({
    name: "Removable Two",
    mode: "attach",
    cwd: "",
    command: "",
    environment: "",
    cdpPort: 46203,
    inspectPort: null,
    agentPort: 46204
  });
  let mutations = 0;
  const request = makeRequest(service, { onMutation: () => { mutations++; } });

  // 1) Missing --yes is rejected with structured confirmation recovery
  const noYes = capture();
  assert.equal(await runElectronCli(["remove", "Removable One"], noYes.io, {}, { request }), 1);
  assert.equal(noYes.json().code, "LOCAL_APP_REMOVE_CONFIRMATION_REQUIRED");
  assert.equal(noYes.json().recovery.stage, "validation");
  assert.equal(noYes.json().recovery.actionOutcome, "not-executed");
  assert.equal(noYes.json().recovery.nextStep, "fix-input");
  assert.equal(service.snapshot().length, 2);
  assert.equal(mutations, 0);

  // 2) Conflicting --yes + --dry-run rejected before transport (exit 64)
  const conflict = capture();
  assert.equal(await runElectronCli(["remove", "Removable One", "--yes", "--dry-run"], conflict.io, {}, { request }), 64);

  // 3) --dry-run previews removal without mutating
  const dry = capture();
  assert.equal(await runElectronCli(["remove", "Removable One", "--dry-run", "--json"], dry.io, {}, { request }), 0);
  assert.equal(dry.json().result.dryRun, true);
  assert.equal(dry.json().result.removable, true);
  assert.deepEqual(dry.json().result.blockers, []);
  assert.equal(dry.json().result.preservedFiles, true);
  assert.equal(service.snapshot().length, 2);
  assert.equal(mutations, 0);

  // 4) remove --yes deletes registration, preserves project files, omits routing
  const removed = capture();
  assert.equal(await runElectronCli(["remove", `local-app:${id1}`, "--yes", "--json"], removed.io, {}, { request }), 0);
  assert.equal(removed.json().result.status, "removed");
  assert.equal(removed.json().result.removed, true);
  assert.equal(removed.json().result.preservedFiles, true);
  assert.equal(removed.json().routing, undefined);
  assert.equal(fs.readFileSync(sentinelFile, "utf8"), "important");
  assert.equal(service.snapshot().length, 1);
  assert.equal(mutations, 1);

  // 5) delete alias with --yes removes second entry
  const deleted = capture();
  assert.equal(await runElectronCli(["delete", "Removable Two", "--yes"], deleted.io, {}, { request }), 0);
  assert.equal(deleted.json().result.removed, true);
  assert.equal(service.snapshot().length, 0);
  assert.equal(mutations, 2);

  // 6) Busy/managed app reports blockers in --dry-run and rejects --yes
  const busyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const busyRow = {
    id: busyId,
    name: "Busy App",
    mode: "launch",
    managed: true,
    controls: { start: false, stop: true, restart: true },
    runtime: { status: "running", pid: 77, startedAt: null, exitCode: null, error: "" },
    debug: { renderer: true, main: false, targets: [] },
    agent: { connected: true, sessionId: "owner-1", ownership: "agent" }
  };
  let removeCalled = false;
  const busyService = {
    snapshot: () => [busyRow],
    list: async () => [busyRow],
    get: () => busyRow,
    save: async () => busyId,
    connect: async () => ({ status: "connected" }),
    syncAgents: async () => {},
    remove: async () => { removeCalled = true; }
  };
  const busyDry = await executeLocalAppManagementCommand({ action: "local-app", method: "remove", selector: busyId, dryRun: true }, busyService);
  assert.equal(busyDry.removable, false);
  assert.equal(busyDry.blockers.length, 2);
  await assert.rejects(
    executeLocalAppManagementCommand({ action: "local-app", method: "remove", selector: busyId, confirmed: true }, busyService),
    error => error.code === "LOCAL_APP_BUSY"
  );
  assert.equal(removeCalled, false);
});

test("preview and show delegate through management service, write --out JPEG, and reject unavailable preview --out", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-electron-parity-prev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const row = {
    id,
    name: "Preview App",
    mode: "launch",
    agentPort: 46302,
    managed: true,
    controls: { start: false, stop: true, restart: true },
    runtime: { status: "running", pid: 1234, startedAt: null, exitCode: null, error: "" },
    debug: { renderer: true, main: false, targets: [] },
    agent: { connected: true }
  };
  let previewPayload = {
    screenshot: "data:image/jpeg;base64," + Buffer.from("fake-jpeg-bytes").toString("base64"),
    title: "Main Window",
    capturedAt: "2026-12-24T00:00:00.000Z"
  };
  let shownIds = [];
  let mutations = 0;
  const mockService = {
    snapshot: () => [row],
    list: async () => [row],
    get: () => row,
    save: async () => id,
    connect: async () => ({ status: "connected" }),
    syncAgents: async () => {},
    preview: async () => previewPayload,
    showWindow: async target => { shownIds.push(target); }
  };
  const request = makeRequest(mockService, { onMutation: () => { mutations++; } });

  // 1) preview JSON mode
  const prevJson = capture();
  assert.equal(await runElectronCli(["preview", "Preview App", "--json"], prevJson.io, {}, { request }), 0);
  assert.equal(prevJson.json().result.preview.title, "Main Window");
  assert.match(prevJson.json().result.preview.screenshot, /^data:image\/jpeg;base64,/);

  // 2) preview --out writes decoded JPEG file and omits raw base64 from stdout
  const outFile = path.join(dir, "nested", "app-preview.jpg");
  const prevFile = capture();
  assert.equal(await runElectronCli(["preview", id, "--out", outFile], prevFile.io, {}, { request }), 0);
  const meta = prevFile.json().result;
  assert.equal(meta.outputPath, path.resolve(outFile));
  assert.equal(meta.hasScreenshot, true);
  assert.equal(meta.bytes, Buffer.byteLength("fake-jpeg-bytes"));
  assert.equal(fs.readFileSync(outFile, "utf8"), "fake-jpeg-bytes");
  assert.doesNotMatch(prevFile.stdout(), /data:image\/jpeg/);

  // 3) preview --out fails cleanly when screenshot is unavailable (never writes empty file)
  previewPayload = { screenshot: null, title: "", capturedAt: "2026-12-24T00:00:00.000Z", error: "窗口尚未打开" };
  const missingFile = path.join(dir, "should-not-exist.jpg");
  const prevFail = capture();
  assert.equal(await runElectronCli(["preview", id, "--out", missingFile], prevFail.io, {}, { request }), 1);
  assert.equal(prevFail.json().code, "LOCAL_APP_PREVIEW_UNAVAILABLE");
  assert.equal(fs.existsSync(missingFile), false);

  // 4) show dispatches showWindow without firing onMutation
  const showOut = capture();
  assert.equal(await runElectronCli(["show", "Preview App", "--json"], showOut.io, {}, { request }), 0);
  assert.equal(showOut.json().result.status, "shown");
  assert.deepEqual(shownIds, [id]);
  assert.equal(mutations, 0);
});

test("schema discovery exposes full E05-15 command set while preserving Gateway sibling routing", async () => {
  const noRequest = async () => { throw new Error("Discovery must not call transport"); };

  const allSchema = capture();
  assert.equal(await runElectronCli(["schema"], allSchema.io, {}, { request: noRequest }), 0);
  const commands = allSchema.json().result.commands;
  for (const name of ["list", "inspect", "doctor", "logs", "start", "stop", "restart", "connect", "configure", "update", "register", "remove", "delete", "preview", "show"]) {
    assert.ok(commands[name], `schema missing ${name}`);
  }
  assert.deepEqual(commands.register.input.properties.mode.enum, ["launch", "attach", "service"]);
  assert.equal(commands.register.input.properties.cdpPort.minimum, 1024);
  assert.equal(commands.update.input.additionalProperties, false);
  assert.equal(commands.update.input.minProperties, 1);

  // Sibling branch: Gateway page command with --cdp still delegates cleanly to browser driver
  const calls = [];
  const gwOut = capture();
  assert.equal(
    await runElectronCli(["--session", "s1", "--cdp", "49337", "snapshot", "-i"], gwOut.io, {}, {
      targets: () => [{ id: "local-app:1", name: "App", port: 49337 }],
      browser: async args => { calls.push(args); return 0; },
      request: noRequest
    }),
    0
  );
  assert.deepEqual(calls, [["--connection", "gateway", "--session", "s1", "--cdp", "49337", "snapshot", "-i"]]);
});
