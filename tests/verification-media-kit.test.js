const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const test = require("node:test");
const { buildSync } = require("esbuild");

const {
  splitSelectorList,
  normalizeRedlineSpec,
  loadRedlineSpecFromInputs,
  parseContextPadding,
  placeCalloutRect,
  rectsOverlap,
  computePaddedClip,
  buildRedlineInjectScript,
  buildRedlineCleanupScript
} = require("../dist/main/browser-media/redline");
const {
  RECORD_CURSOR_HOST_ID,
  RECORD_CURSOR_API_KEY,
  buildCursorOverlayInstallScript,
  buildCursorMoveScript,
  buildCursorClickScript,
  buildCursorRemoveScript
} = require("../dist/main/browser-media/cursor-overlay");
const { BrowserTabRecorder, buildFfmpegArgs } = require("../dist/main/native-control/recorder");
const { BrowserEngine } = require("../dist/main/browser-engine/engine");
const { normalizeCommonInput } = require("../dist/main/browser-engine/common-input");
const { getCommandSchema, browserCommandHelp } = require("../dist/shared/browser-command-contract");
const { loadCli } = require("./cli-test-build.cjs");
const { BROWSER_SERVICE_VERSION } = loadCli("src/main/browser-service/connection.ts");

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8AARAwMjDAGACwBA/9f8Q9ZAAAAAElFTkSuQmCC";

test("redline spec parser splits complex CSS selectors, parses JSON/file specs, and validates bounds", (t) => {
  assert.deepEqual(
    splitSelectorList('.hero-title, :is(.cta, .cta-alt), [data-label="a,b"], #footer'),
    [".hero-title", ":is(.cta, .cta-alt)", '[data-label="a,b"]', "#footer"]
  );

  const fail = (msg) => { throw new Error(msg); };
  const fromList = normalizeRedlineSpec(".a, .b, .c", fail);
  assert.equal(fromList.targets.length, 3);
  assert.equal(fromList.autoGaps, true);

  const fromJson = normalizeRedlineSpec(JSON.stringify({
    title: "Hero Audit",
    container: ".hero",
    contextPadding: 64,
    targets: [{ selector: ".title", label: "Title", color: "#0ea5e9", props: ["font", "color"] }],
    gaps: [{ from: ".title", to: ".cta" }]
  }), fail);
  assert.equal(fromJson.title, "Hero Audit");
  assert.equal(fromJson.container, ".hero");
  assert.equal(fromJson.contextPadding, 64);
  assert.equal(fromJson.gaps.length, 1);
  assert.equal(fromJson.autoGaps, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-redline-spec-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const specFile = path.join(tmpDir, "spec.json");
  fs.writeFileSync(specFile, JSON.stringify({ targets: [".x", ".y"] }));
  const loaded = loadRedlineSpecFromInputs({
    specFile,
    container: ".wrap",
    contextPadding: 48,
    title: "Override Title"
  }, fail);
  assert.equal(loaded.targets.length, 2);
  assert.equal(loaded.container, ".wrap");
  assert.equal(loaded.contextPadding, 48);
  assert.equal(loaded.title, "Override Title");

  assert.equal(parseContextPadding("48", fail), 48);
  assert.throws(() => parseContextPadding("-1", fail), /0–600/);
  assert.throws(() => parseContextPadding("999", fail), /0–600/);
  assert.throws(() => normalizeRedlineSpec("{bad-json", fail), /JSON/);
});

test("redline callout placement avoids overlapping targets and sibling pills, and clip respects padding", () => {
  const bounds = { x: 0, y: 0, width: 1280, height: 720 };
  const targets = [
    { x: 200, y: 180, width: 220, height: 40 },
    { x: 200, y: 236, width: 220, height: 40 },
    { x: 200, y: 292, width: 220, height: 40 },
    { x: 450, y: 236, width: 140, height: 40 }
  ];
  const occupied = [...targets];
  const placed = [];
  for (const target of targets) {
    const cand = placeCalloutRect(target, 210, 56, occupied, bounds);
    for (const prev of occupied) {
      assert.equal(rectsOverlap(cand, prev, 4), false, `callout ${JSON.stringify(cand)} must not overlap ${JSON.stringify(prev)}`);
    }
    occupied.push(cand);
    placed.push(cand);
  }
  assert.equal(placed.length, 4);

  const clip = computePaddedClip({ x: 20, y: 10, width: 300, height: 200 }, 48, { width: 1280, height: 720 });
  assert.deepEqual(clip, { x: 0, y: 0, width: 368, height: 258 });

  const injectSrc = buildRedlineInjectScript("pp-test-rl", { targets: [{ selector: ".btn" }] });
  assert.match(injectSrc, /attachShadow/);
  assert.match(injectSrc, /adoptedStyleSheets/);
  assert.match(injectSrc, /getBoundingClientRect/);
  assert.match(injectSrc, /getComputedStyle/);
  const cleanupSrc = buildRedlineCleanupScript("pp-test-rl");
  assert.match(cleanupSrc, /pp-test-rl/);
});

test("cursor overlay scripts use CSP-safe Shadow DOM and clean teardown", () => {
  const install = buildCursorOverlayInstallScript({ cursor: true, ripple: true });
  assert.match(install, new RegExp(RECORD_CURSOR_HOST_ID));
  assert.match(install, new RegExp(RECORD_CURSOR_API_KEY));
  assert.match(install, /attachShadow/);
  assert.match(install, /adoptedStyleSheets/);
  assert.match(install, /pp-rc-ripple-outer/);
  assert.doesNotMatch(install, /requestAnimationFrame/, "cursor glide must use timer steps so background tabs never hang");
  assert.match(buildCursorMoveScript(120, 240, 200), /moveTo\(120, 240, 200\)/);
  assert.match(buildCursorClickScript(120, 240, 200), /clickAt\(120, 240, 200\)/);
  assert.match(buildCursorRemoveScript(), /destroy/);
});

test("BrowserTabRecorder injects and cleans cursor+ripple overlay on start/stop/error and builds crisp MP4 & compact GIF args", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-recorder-unit-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cdpCalls = [];
  const recorder = new BrowserTabRecorder(
    {
      check() {},
      async send(method, params) {
        cdpCalls.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "doc-script-1" };
        return {};
      }
    },
    tmpDir,
    { ...process.env, PROFILEPILOT_FFMPEG_BIN: path.join(tmpDir, "missing-ffmpeg") }
  );

  const started = await recorder.start({
    format: "mp4",
    outputPath: path.join(tmpDir, "demo.mp4"),
    cursor: true,
    ripple: true,
    gif: true,
    crisp: true,
    fps: 15
  });
  assert.equal(started.recording, true);
  assert.equal(started.cursor, true);
  assert.equal(started.ripple, true);
  assert.equal(started.gif, true);
  assert.equal(started.crisp, true);
  assert.equal(started.captureFormat, "png");
  assert.equal(started.unredacted, true);
  assert.equal(recorder.hasPointerOverlay(), true);
  assert.ok(cdpCalls.some(c => c.method === "Page.addScriptToEvaluateOnNewDocument"));
  assert.ok(cdpCalls.some(c => c.method === "Page.startScreencast" && c.params.format === "png" && c.params.maxWidth === 1920));

  await recorder.animatePointerTo(100, 120);
  await recorder.animateClickAt(200, 240);
  assert.ok(cdpCalls.some(c => c.method === "Runtime.evaluate" && String(c.params.expression).includes("moveTo(100, 120")));
  assert.ok(cdpCalls.some(c => c.method === "Runtime.evaluate" && String(c.params.expression).includes("clickAt(200, 240")));

  recorder.onCdpEvent("Page.screencastFrame", {
    sessionId: 1,
    data: TINY_PNG_BASE64,
    metadata: { timestamp: 1000.0 }
  });
  recorder.onCdpEvent("Page.screencastFrame", {
    sessionId: 2,
    data: TINY_PNG_BASE64,
    metadata: { timestamp: 1000.2 }
  });

  const stopped = await recorder.stop();
  assert.equal(stopped.recording, false);
  assert.equal(stopped.degraded, true);
  assert.equal(stopped.reason, "ffmpeg_not_found");
  assert.equal(stopped.overlayCleaned, true);
  assert.equal(stopped.frameCount, 2);
  assert.ok(cdpCalls.some(c => c.method === "Page.stopScreencast"));
  assert.ok(cdpCalls.some(c => c.method === "Page.removeScriptToEvaluateOnNewDocument" && c.params.identifier === "doc-script-1"));
  assert.ok(cdpCalls.some(c => c.method === "Runtime.evaluate" && String(c.params.expression).includes(RECORD_CURSOR_HOST_ID) && String(c.params.expression).includes("destroy")));

  // Verify mid-start failure cleans up injected overlay and leaves recorder inactive.
  const failCalls = [];
  const failingRecorder = new BrowserTabRecorder(
    {
      check() {},
      async send(method, params) {
        failCalls.push({ method, params });
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "doc-script-fail" };
        if (method === "Page.startScreencast") throw new Error("screencast_failed");
        return {};
      }
    },
    tmpDir
  );
  await assert.rejects(failingRecorder.start({ cursor: true, ripple: true }), /screencast_failed/);
  assert.equal(failingRecorder.isActive(), false);
  assert.ok(failCalls.some(c => c.method === "Page.removeScriptToEvaluateOnNewDocument" && c.params.identifier === "doc-script-fail"));
  assert.ok(failCalls.some(c => c.method === "Runtime.evaluate" && String(c.params.expression).includes("destroy")));

  // Verify ffmpeg arguments for crisp H.264 yuv420p MP4 and compact GIF.
  const mp4Args = buildFfmpegArgs("/tmp/f.ffconcat", "/tmp/out.mp4", "mp4", 15);
  assert.ok(mp4Args.includes("libx264"));
  assert.ok(mp4Args.includes("yuv420p"));
  assert.ok(mp4Args.includes("+faststart"));
  assert.ok(mp4Args.includes("18"));

  const gifArgs = buildFfmpegArgs("/tmp/f.ffconcat", "/tmp/out.gif", "gif", 15);
  assert.ok(gifArgs.some(a => a.includes("palettegen") && a.includes("paletteuse") && a.includes("960")));
});

test("BrowserEngine screenshot redline + crop cleans overlay even on screenshot error, and record integrates with pointer/click", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-engine-media-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const engine = new BrowserEngine();
  const evalCalls = [];
  const screenshotCalls = [];
  const cdpCalls = [];
  let shouldThrowScreenshot = false;

  const frame = { isDetached: () => false, evaluate: async () => ({}) };
  const page = {
    isClosed: () => false,
    waitForTimeout: async () => {},
    mouse: {
      click: async () => {},
      move: async () => {},
      dblclick: async () => {},
      down: async () => {},
      up: async () => {},
      wheel: async () => {}
    },
    evaluate: async (fnOrExpr) => {
      const text = typeof fnOrExpr === "string" ? fnOrExpr : fnOrExpr.toString();
      evalCalls.push(text);
      if (text.includes("data-profilepilot-overlay") || text.includes("profilepilotOverlay = \"redline\"")) {
        return {
          overlayId: "mock-rl",
          targetCount: 2,
          missingSelectors: [],
          measurements: [
            { index: 0, selector: ".title", label: ".title", tag: "h1", color: "#f43f5e", rect: { x: 40, y: 40, width: 200, height: 32 }, styles: { fontSize: "24px", fontWeight: "700", lineHeight: "32px", color: "#0f172a", backgroundColor: "transparent", borderRadius: "0", border: "none", padding: "0", margin: "0", fontFamily: "Inter" }, callout: { x: 40, y: 80, width: 180, height: 48 } },
            { index: 1, selector: ".cta", label: ".cta", tag: "button", color: "#0ea5e9", rect: { x: 40, y: 100, width: 120, height: 40 }, styles: { fontSize: "14px", fontWeight: "600", lineHeight: "20px", color: "#ffffff", backgroundColor: "#2563eb", borderRadius: "8px", border: "none", padding: "10 16px", margin: "0", fontFamily: "Inter" }, callout: { x: 200, y: 100, width: 180, height: 48 } }
          ],
          gaps: [{ fromIndex: 0, toIndex: 1, fromLabel: ".title", toLabel: ".cta", axis: "vertical", distancePx: 28, label: "28px" }],
          viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0, scrollWidth: 1280, scrollHeight: 720 },
          suggestedClip: { x: 10, y: 10, width: 420, height: 220 }
        };
      }
      if (text.includes("scrollIntoView")) {
        return {
          rect: { x: 50, y: 50, width: 200, height: 100 },
          clip: { x: 18, y: 18, width: 264, height: 164 },
          viewport: { width: 1280, height: 720, scrollX: 0, scrollY: 0 }
        };
      }
      return true;
    },
    screenshot: async (opts = {}) => {
      screenshotCalls.push(opts);
      if (shouldThrowScreenshot) throw new Error("mock_screenshot_boom");
      const bytes = Buffer.from(TINY_PNG_BASE64, "base64");
      if (opts.path) fs.writeFileSync(opts.path, bytes);
      return bytes;
    }
  };

  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout() {} };
  engine.page = page;
  engine.frame = frame;
  engine.selectedTargetId = "target-1";
  engine.artifactsDir = tmpDir;
  engine.transport = {
    isOpen: () => true,
    attachDebug: async () => "rec-cdp-session-1",
    request: async (method, params, sessionId) => {
      cdpCalls.push({ method, params, sessionId });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "engine-rec-doc-1" };
      return {};
    }
  };

  // 1. Redline screenshot happy path
  const redlinePath = path.join(tmpDir, "redline.png");
  const rlResult = await engine.execute({
    session: "media-test",
    json: true,
    timeout: 5000,
    args: ["screenshot", "--out", redlinePath, "--redline", ".title, .cta", "--container", ".card", "--context-padding", "48", "--redline-title", "Card Spec"]
  });
  assert.equal(rlResult.path, redlinePath);
  assert.deepEqual(rlResult.clip, { x: 10, y: 10, width: 420, height: 220 });
  assert.equal(rlResult.redline.targetCount, 2);
  assert.equal(rlResult.redline.gaps[0].distancePx, 28);
  assert.equal(rlResult.redline.overlayRemoved, true);
  assert.deepEqual(screenshotCalls.at(-1).clip, { x: 10, y: 10, width: 420, height: 220 });
  assert.ok(evalCalls.some(c => c.includes("getElementById") && c.includes(".remove()")), "redline overlay must be removed after capture");

  // 2. Redline screenshot failure still removes overlay in finally
  evalCalls.length = 0;
  shouldThrowScreenshot = true;
  await assert.rejects(
    engine.execute({
      session: "media-test",
      json: true,
      timeout: 5000,
      args: ["screenshot", "--out", path.join(tmpDir, "fail.png"), "--redline", ".title"]
    }),
    /mock_screenshot_boom/
  );
  assert.ok(evalCalls.some(c => c.includes("getElementById") && c.includes(".remove()")), "redline overlay must be removed even on screenshot error");
  shouldThrowScreenshot = false;

  // 3. Plain element crop with context padding
  const cropPath = path.join(tmpDir, "crop.png");
  const cropRes = await engine.execute({
    session: "media-test",
    json: true,
    timeout: 5000,
    args: ["screenshot", "--out", cropPath, "--selector", ".card", "--context-padding", "32"]
  });
  assert.equal(cropRes.path, cropPath);
  assert.deepEqual(cropRes.clip, { x: 18, y: 18, width: 264, height: 164 });

  // 4. Gateway record start -> pointer click triggers cursor+ripple -> record stop detaches session
  const idleStatus = await engine.execute({ session: "media-test", json: true, timeout: 5000, args: ["record", "status"] });
  assert.equal(idleStatus.active, false);

  const recStart = await engine.execute({
    session: "media-test",
    json: true,
    timeout: 5000,
    args: ["record", "start", "--out", path.join(tmpDir, "flow.mp4"), "--cursor", "--ripple", "--gif", "--fps", "12"]
  });
  assert.equal(recStart.recording, true);
  assert.equal(recStart.cursor, true);
  assert.equal(recStart.ripple, true);
  assert.equal(recStart.gif, true);

  await engine.execute({
    session: "media-test",
    json: true,
    timeout: 5000,
    observeAfterAction: false,
    args: ["pointer", "click", "150", "220"]
  });
  assert.ok(cdpCalls.some(c => c.method === "Runtime.evaluate" && String(c.params?.expression).includes("clickAt(150, 220")));

  const recStop = await engine.execute({
    session: "media-test",
    json: true,
    timeout: 5000,
    args: ["record", "stop", "--format", "frames"]
  });
  assert.equal(recStop.recording, false);
  assert.equal(recStop.overlayCleaned, true);
  assert.equal(recStop.format, "frames");
  assert.equal(recStop.frameCount, 1);
  assert.ok(cdpCalls.some(c => c.method === "Target.detachFromTarget" && c.params?.sessionId === "rec-cdp-session-1"));
});

test("common-input resolves screenshot and record paths in caller cwd, and schemas/skills document verification media", () => {
  const cwd = "/tmp/fake-caller-dir";
  assert.deepEqual(
    normalizeCommonInput(["screenshot", "shots/out.png", "--redline-spec-file", "specs/redline.json", "--redline", ".a, .b"], cwd),
    ["screenshot", path.resolve(cwd, "shots/out.png"), "--redline-spec-file", path.resolve(cwd, "specs/redline.json"), "--redline", ".a, .b"]
  );
  assert.deepEqual(
    normalizeCommonInput(["record", "start", "videos/demo.mp4", "--cursor", "--ripple", "--gif", "videos/demo.gif"], cwd),
    ["record", "start", path.resolve(cwd, "videos/demo.mp4"), "--cursor", "--ripple", "--gif", path.resolve(cwd, "videos/demo.gif")]
  );
  assert.deepEqual(
    normalizeCommonInput(["record", "start", "--out", "videos/demo.mp4", "--gif", "--crisp"], cwd),
    ["record", "start", "--out", path.resolve(cwd, "videos/demo.mp4"), "--gif", "--crisp"]
  );

  // Command contracts & narrow help for both extension and gateway
  for (const conn of ["extension", "gateway"]) {
    assert.ok(getCommandSchema(conn, "screenshot").usage.includes("--redline"));
    assert.ok(getCommandSchema(conn, "screenshot").usage.includes("--context-padding"));
    assert.ok(getCommandSchema(conn, "record").usage.includes("--cursor"));
    assert.ok(getCommandSchema(conn, "record").usage.includes("--ripple"));
    assert.ok(getCommandSchema(conn, "record").usage.includes("--gif"));
    assert.match(browserCommandHelp(conn, "screenshot"), /--redline/);
    assert.match(browserCommandHelp(conn, "record"), /--cursor/);
  }

  // Skill docs stay in sync with new verification media kit
  const skillRoot = path.resolve(__dirname, "..", "skills", "profilepilot");
  for (const rel of ["SKILL.md", "references/browser-extension.md", "references/agent-browser.md"]) {
    const content = fs.readFileSync(path.join(skillRoot, rel), "utf8");
    assert.match(content, /--redline/, `${rel} must document --redline`);
    assert.match(content, /--context-padding/, `${rel} must document --context-padding`);
    assert.match(content, /--cursor/, `${rel} must document --cursor`);
    assert.match(content, /--ripple/, `${rel} must document --ripple`);
    assert.match(content, /--gif/, `${rel} must document --gif`);
  }
});

test("Extension CLI parses screenshot --redline and record --cursor/--ripple/--gif flags cleanly", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ext-media-cli-"));
  const cli = path.join(root, "ppilot.cjs");
  fs.writeFileSync(cli, buildSync({
    entryPoints: [path.resolve("src/main/profilepilot-cli.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    logLevel: "silent"
  }).outputFiles[0].contents);

  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const command = JSON.parse(Buffer.concat(chunks));
      requests.push(command);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/native-service") {
        res.end(JSON.stringify({ ok: true, result: { service: "browser", version: BROWSER_SERVICE_VERSION, pid: process.pid, root } }));
        return;
      }
      if (command.method === "screenshot") {
        res.end(JSON.stringify({ ok: true, result: { data: TINY_PNG_BASE64, capturedAt: "2026-12-21T00:00:00Z", stable: true, clip: { x: 0, y: 0, width: 100, height: 100 }, redline: { targetCount: 2, measurements: [], gaps: [], overlayRemoved: true } } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: command.params }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(root, "native-control.json"), JSON.stringify({
    version: 1, port: server.address().port, token: "b".repeat(64), pid: process.pid, service: "browser", serviceVersion: BROWSER_SERVICE_VERSION
  }));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (args) => new Promise(resolve => {
    const child = spawn(process.execPath, [cli, "browser", "--root", root, ...args], {
      env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "mgmt") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", d => stdout += d);
    child.stderr.setEncoding("utf8").on("data", d => stderr += d);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });

  const outPng = path.join(root, "rl.png");
  const shotRes = await run([
    "--session", "s1", "screenshot", "--out", outPng,
    "--redline", ".title, .cta", "--container", ".card", "--context-padding", "48", "--redline-title", "Spec"
  ]);
  assert.equal(shotRes.code, 0, shotRes.stderr);
  const parsedShot = JSON.parse(shotRes.stdout);
  assert.equal(parsedShot.path, outPng);
  assert.equal(parsedShot.redline.targetCount, 2);
  const shotReq = requests.find(r => r.method === "screenshot");
  assert.equal(shotReq.params.container, ".card");
  assert.equal(shotReq.params.contextPadding, 48);
  assert.equal(shotReq.params.redline.targets.length, 2);
  assert.equal(shotReq.params.redline.title, "Spec");

  const recOut = path.join(root, "demo.mp4");
  const gifOut = path.join(root, "demo.gif");
  const recRes = await run([
    "--session", "s1", "record", "start", "--out", recOut, "--cursor", "--ripple", "--gif", gifOut, "--crisp", "--fps", "15"
  ]);
  assert.equal(recRes.code, 0, recRes.stderr);
  const parsedRec = JSON.parse(recRes.stdout).result;
  assert.equal(parsedRec.action, "start");
  assert.equal(parsedRec.cursor, true);
  assert.equal(parsedRec.ripple, true);
  assert.equal(parsedRec.gif, true);
  assert.equal(parsedRec.gifPath, gifOut);
  assert.equal(parsedRec.crisp, true);
  assert.equal(parsedRec.fps, 15);

  const badConflict = await run(["--session", "s1", "record", "start", "--cursor", "--no-cursor"]);
  assert.equal(badConflict.code, 64);
  const badPad = await run(["--session", "s1", "screenshot", "--context-padding", "-10"]);
  assert.equal(badPad.code, 64);
});
