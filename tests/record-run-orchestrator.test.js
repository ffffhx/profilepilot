const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");
const { buildSync } = require("esbuild");

const { BrowserTabRecorder, buildFfmpegArgs } = require("../dist/main/native-control/recorder");
const {
  runOrchestratedRecording,
  bindProcessCancellation
} = require("../dist/main/native-control/record-run-orchestrator");
const {
  CLICK_FEEDBACK_API_KEY,
  CLICK_FEEDBACK_HOST_ID,
  ClickFeedbackController,
  buildClickFeedbackInstallScript,
  buildClickFeedbackPulseScript,
  buildClickFeedbackRemoveScript
} = require("../dist/main/browser-media/click-feedback");
const {
  RECORD_QUALITY_PRESETS,
  buildPresetFfmpegArgs,
  parseRecordQualityOption,
  resolveRecordQualityConfig
} = require("../dist/main/browser-media/record-quality");
const { parseRecordCliArgs, parseGatewayRecordSteps } = require("../dist/main/browser-media/record-cli-args");
const { BrowserEngine } = require("../dist/main/browser-engine/engine");
const { normalizeCommonInput } = require("../dist/main/browser-engine/common-input");
const { getCommandSchema, browserCommandHelp } = require("../dist/shared/browser-command-contract");
const { loadCli } = require("./cli-test-build.cjs");
const { BROWSER_SERVICE_VERSION } = loadCli("src/main/browser-service/connection.ts");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8AARAwMjDAGACwBA/9f8Q9ZAAAAAElFTkSuQmCC";

function createMockRecorderEnv(t, { failStart = false } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-record-run-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const cdpCalls = [];
  const transport = {
    check() {},
    async send(method, params) {
      cdpCalls.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        const idx = cdpCalls.filter((c) => c.method === "Page.addScriptToEvaluateOnNewDocument").length;
        return { identifier: `doc-script-${idx}` };
      }
      if (method === "Page.startScreencast" && failStart) {
        throw new Error("mock_screencast_start_failed");
      }
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes("pulseAt(")) {
        return { result: { value: true } };
      }
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes(CLICK_FEEDBACK_HOST_ID)) {
        return { result: { value: { removed: true, count: 2 } } };
      }
      return {};
    }
  };
  const recorder = new BrowserTabRecorder(transport, tmpDir);
  return { tmpDir, cdpCalls, transport, recorder };
}

test("record-quality preset resolver supports hd/standard and preserves legacy numeric quality", () => {
  const fail = (msg) => { throw new Error(msg); };
  assert.deepEqual(parseRecordQualityOption("hd", fail), { qualityPreset: "hd" });
  assert.deepEqual(parseRecordQualityOption("HD", fail), { qualityPreset: "hd" });
  assert.deepEqual(parseRecordQualityOption("standard", fail), { qualityPreset: "standard" });
  assert.deepEqual(parseRecordQualityOption("85", fail), { quality: 85 });
  assert.deepEqual(parseRecordQualityOption(75, fail), { quality: 75 });
  assert.throws(() => parseRecordQualityOption("ultra", fail), /standard、hd/);
  assert.throws(() => parseRecordQualityOption("5", fail), /10–100/);
  assert.throws(() => parseRecordQualityOption("105", fail), /10–100/);

  const std = resolveRecordQualityConfig({});
  assert.deepEqual(std, {
    qualityPreset: "standard",
    captureFormat: "jpeg",
    crisp: false,
    fps: 12,
    quality: 90,
    maxWidth: 1440,
    maxHeight: 900
  });

  const hd = resolveRecordQualityConfig({ qualityPreset: "hd" });
  assert.deepEqual(hd, {
    qualityPreset: "hd",
    captureFormat: "png",
    crisp: true,
    fps: RECORD_QUALITY_PRESETS.hd.fps,
    quality: RECORD_QUALITY_PRESETS.hd.quality,
    maxWidth: 1920,
    maxHeight: 1080
  });

  // Explicit overrides take precedence over HD defaults.
  const hdCustom = resolveRecordQualityConfig({ qualityPreset: "hd", fps: 24, maxWidth: 2560, maxHeight: 1440 });
  assert.equal(hdCustom.fps, 24);
  assert.equal(hdCustom.maxWidth, 2560);
  assert.equal(hdCustom.maxHeight, 1440);
  assert.equal(hdCustom.captureFormat, "png");

  // Fix-A-Protect-B: standard preset matches legacy buildFfmpegArgs identically.
  assert.deepEqual(
    buildPresetFfmpegArgs("/tmp/in.ffconcat", "/tmp/out.mp4", "mp4", 12, "standard"),
    buildFfmpegArgs("/tmp/in.ffconcat", "/tmp/out.mp4", "mp4", 12)
  );
  const hdMp4 = buildPresetFfmpegArgs("/tmp/in.ffconcat", "/tmp/out.mp4", "mp4", 20, "hd");
  assert.ok(hdMp4.includes("-crf") && hdMp4.includes("15"));
  assert.ok(hdMp4.includes("-maxrate") && hdMp4.includes("8M"));
  assert.ok(hdMp4.includes("yuv420p") && hdMp4.includes("+faststart"));
  assert.ok(hdMp4.some((arg) => arg.includes("flags=lanczos")));

  const hdGif = buildPresetFfmpegArgs("/tmp/in.ffconcat", "/tmp/out.gif", "gif", 20, "hd");
  assert.ok(hdGif.some((arg) => arg.includes("min(1280,")));
});

test("click-feedback script and controller use CSP-safe Shadow DOM, pulse coordinates, and clean up cleanly", async () => {
  const installSrc = buildClickFeedbackInstallScript({ accentColor: "#00d4ff", durationMs: 420 });
  assert.match(installSrc, new RegExp(CLICK_FEEDBACK_HOST_ID));
  assert.match(installSrc, new RegExp(CLICK_FEEDBACK_API_KEY));
  assert.match(installSrc, /attachShadow/);
  assert.match(installSrc, /adoptedStyleSheets/);
  assert.match(installSrc, /pointer-events:\s*none\s*!important/);
  assert.match(installSrc, /profilepilotOverlay\s*=\s*"click-feedback"/);
  assert.match(installSrc, /getBoundingClientRect/, "must resolve bounds fallback for synthetic el.click()");
  assert.match(buildClickFeedbackPulseScript(310, 420), /pulseAt\(310, 420\)/);
  assert.match(buildClickFeedbackRemoveScript(), /destroy/);

  const calls = [];
  const controller = new ClickFeedbackController({
    check() {},
    async send(method, params) {
      calls.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "cf-script-1" };
      if (method === "Runtime.evaluate" && String(params.expression).includes("pulseAt(")) {
        return { result: { value: true } };
      }
      if (method === "Runtime.evaluate" && String(params.expression).includes("destroy")) {
        return { result: { value: { removed: true, count: 3 } } };
      }
      return {};
    }
  });

  assert.equal(await controller.install(), true);
  assert.equal(controller.isInstalled(), true);
  assert.equal(await controller.pulseAt(100, 200), true);
  assert.equal(await controller.pulseAt(Number.NaN, 200), false);

  const torn = await controller.cleanup();
  assert.equal(torn.cleaned, true);
  assert.equal(torn.clicksTriggered, 3);
  assert.equal(controller.isInstalled(), false);
  assert.ok(calls.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument" && c.params.identifier === "cf-script-1"));
  assert.ok(calls.some((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes("destroy")));
  // Idempotent second cleanup
  const tornAgain = await controller.cleanup();
  assert.equal(tornAgain.cleaned, true);
});

test("record run happy path emits structured receipt (source frames, duration, output path, HD args, click-feedback, cleanup)", async (t) => {
  const { tmpDir, cdpCalls, transport, recorder } = createMockRecorderEnv(t);
  const outMp4 = path.join(tmpDir, "out", "demo-hd.mp4");
  const encodeCalls = [];
  let closed = false;

  const receipt = await runOrchestratedRecording({
    recorder,
    clickFeedbackTransport: transport,
    outputPath: outMp4,
    qualityPreset: "hd",
    clickFeedback: true,
    onSessionClose: async () => { closed = true; },
    ffmpegProbe: () => ({ available: true, binary: "mock-ffmpeg" }),
    encodeRunner: async (binary, args) => {
      encodeCalls.push({ binary, args });
      const target = args[args.length - 1];
      fs.writeFileSync(target, Buffer.from("mock-mp4-hd-bytes"));
      return { ok: true, stderr: "" };
    },
    steps: [
      {
        label: "open",
        execute: async () => {
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 100.0 } });
          return { ok: true, result: { url: "https://example.com" } };
        }
      },
      {
        label: "click",
        execute: async ({ pulseClick }) => {
          await pulseClick(240, 360);
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 2, data: TINY_PNG_BASE64, metadata: { timestamp: 100.5 } });
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 3, data: TINY_PNG_BASE64, metadata: { timestamp: 101.0 } });
          return { ok: true, result: { clicked: "@e1" }, clickCoords: { x: 240, y: 360 } };
        }
      }
    ]
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.sourceFrameCount, 3);
  assert.equal(receipt.recording.sourceFrameCount, 3);
  assert.equal(receipt.recording.qualityPreset, "hd");
  assert.equal(receipt.recording.captureFormat, "png");
  assert.equal(receipt.recording.fps, 20);
  assert.equal(receipt.recording.maxWidth, 1920);
  assert.equal(receipt.recording.maxHeight, 1080);
  assert.equal(receipt.outputPath, outMp4);
  assert.equal(fs.existsSync(outMp4), true);
  assert.equal(receipt.outputDurationMs, 1050); // 500ms + 500ms + 50ms (1/20s)
  assert.equal(receipt.steps.passed, 2);
  assert.equal(receipt.steps.failed, 0);
  assert.equal(receipt.clickFeedback.enabled, true);
  assert.ok(receipt.clickFeedback.clicksTriggered >= 1);
  assert.equal(receipt.clickFeedback.cleaned, true);
  assert.equal(receipt.cleanup.sessionClosed, true);
  assert.equal(receipt.cleanup.overlayCleaned, true);
  assert.equal(receipt.cleanup.clickFeedbackCleaned, true);
  assert.equal(receipt.cleanup.tempFramesRemoved, true);
  assert.deepEqual(receipt.cleanup.errors, []);
  assert.equal(closed, true);
  assert.equal(recorder.isActive(), false);
  assert.ok(receipt.cleanup.tempFramesDir && !fs.existsSync(receipt.cleanup.tempFramesDir), "temp framesDir must be removed");

  // HD preset propagated both to Page.startScreencast and ffmpeg args
  assert.ok(cdpCalls.some((c) => c.method === "Page.startScreencast" && c.params.format === "png" && c.params.maxWidth === 1920));
  assert.equal(encodeCalls.length, 1);
  assert.ok(encodeCalls[0].args.includes("15") && encodeCalls[0].args.includes("8M"));
  assert.ok(cdpCalls.some((c) => c.method === "Runtime.evaluate" && String(c.params?.expression).includes("pulseAt(240, 360)")));
});

test("record run step failure bails cleanly, closes session, cleans overlays & temp frames, and emits receipt", async (t) => {
  const { tmpDir, transport, recorder } = createMockRecorderEnv(t);
  const outMp4 = path.join(tmpDir, "step-fail.mp4");
  let step3Ran = false;
  let closed = false;

  const receipt = await runOrchestratedRecording({
    recorder,
    clickFeedbackTransport: transport,
    outputPath: outMp4,
    bail: true,
    onSessionClose: async () => { closed = true; },
    ffmpegProbe: () => ({ available: true, binary: "mock-ffmpeg" }),
    encodeRunner: async (_bin, args) => {
      fs.writeFileSync(args[args.length - 1], Buffer.from("evidence-video"));
      return { ok: true, stderr: "" };
    },
    steps: [
      {
        label: "open",
        execute: async () => {
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 10.0 } });
          return { ok: true };
        }
      },
      {
        label: "click-missing",
        execute: async () => {
          throw Object.assign(new Error("Element @e99 not found"), { code: "NATIVE_ELEMENT_NOT_FOUND" });
        }
      },
      {
        label: "never-reached",
        execute: async () => { step3Ran = true; }
      }
    ]
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, "step_failed");
  assert.equal(step3Ran, false);
  assert.equal(receipt.steps.completed, 2);
  assert.equal(receipt.steps.passed, 1);
  assert.equal(receipt.steps.failed, 1);
  assert.equal(receipt.error?.stage, "steps");
  assert.equal(receipt.error?.code, "NATIVE_ELEMENT_NOT_FOUND");
  assert.equal(receipt.sourceFrameCount, 1);
  assert.equal(receipt.outputPath, outMp4);
  assert.equal(closed, true);
  assert.equal(recorder.isActive(), false);
  assert.equal(receipt.cleanup.sessionClosed, true);
  assert.equal(receipt.cleanup.clickFeedbackCleaned, true);
  assert.equal(receipt.cleanup.tempFramesRemoved, true);
  assert.ok(!fs.existsSync(receipt.cleanup.tempFramesDir), "temp framesDir must be removed after step failure");
});

test("record run cancellation (in-flight AbortSignal & SIGINT binder) aborts immediately and leaves zero orphans", async (t) => {
  const { tmpDir, transport, recorder } = createMockRecorderEnv(t);
  const controller = new AbortController();
  let encodeCalled = false;
  let closed = false;

  const receipt = await runOrchestratedRecording({
    recorder,
    clickFeedbackTransport: transport,
    outputPath: path.join(tmpDir, "cancelled.mp4"),
    signal: controller.signal,
    onSessionClose: async () => { closed = true; },
    ffmpegProbe: () => ({ available: true, binary: "mock-ffmpeg" }),
    encodeRunner: async () => {
      encodeCalled = true;
      return { ok: true, stderr: "" };
    },
    steps: [
      {
        label: "step-1",
        execute: async () => {
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 50.0 } });
        }
      },
      {
        label: "slow-step-cancelled",
        execute: () => new Promise((resolve) => {
          setTimeout(() => controller.abort(), 20);
          setTimeout(resolve, 5000);
        })
      }
    ]
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.error?.stage, "cancel");
  assert.equal(receipt.error?.code, "RECORD_CANCELLED");
  assert.equal(encodeCalled, false, "cancelled run must not spend time encoding");
  assert.equal(receipt.outputPath, null);
  assert.equal(receipt.sourceFrameCount, 1);
  assert.equal(closed, true);
  assert.equal(recorder.isActive(), false);
  assert.equal(receipt.cleanup.sessionClosed, true);
  assert.equal(receipt.cleanup.clickFeedbackCleaned, true);
  assert.equal(receipt.cleanup.tempFramesRemoved, true);
  assert.ok(!fs.existsSync(receipt.cleanup.tempFramesDir), "cancelled run must remove temp framesDir");

  // Verify bindProcessCancellation translates SIGINT into AbortSignal and detaches on dispose
  const fakeProc = new EventEmitter();
  const bound = bindProcessCancellation(fakeProc);
  assert.equal(bound.signal.aborted, false);
  fakeProc.emit("SIGINT", "SIGINT");
  assert.equal(bound.signal.aborted, true);
  bound.dispose();
  assert.equal(fakeProc.listenerCount("SIGINT"), 0);
  assert.equal(fakeProc.listenerCount("SIGTERM"), 0);
});

test("record run encoding failure surfaces stderr, removes partial file & temp frames by default, and supports keepTempOnError", async (t) => {
  const { tmpDir, transport, recorder } = createMockRecorderEnv(t);
  const outMp4 = path.join(tmpDir, "encode-fail.mp4");
  let closed = false;

  const receipt = await runOrchestratedRecording({
    recorder,
    clickFeedbackTransport: transport,
    outputPath: outMp4,
    qualityPreset: "hd",
    onSessionClose: async () => { closed = true; },
    ffmpegProbe: () => ({ available: true, binary: "mock-ffmpeg" }),
    encodeRunner: async (_bin, args) => {
      // Simulate ffmpeg writing corrupt partial output before failing
      fs.writeFileSync(args[args.length - 1], Buffer.from("corrupt-partial"));
      return { ok: false, stderr: "Invalid data found when processing input: mock codec error" };
    },
    steps: [
      {
        label: "capture",
        execute: async () => {
          recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 20.0 } });
        }
      }
    ]
  });

  assert.equal(receipt.ok, false);
  assert.equal(receipt.status, "encode_failed");
  assert.equal(receipt.error?.stage, "encode");
  assert.equal(receipt.error?.code, "RECORD_ENCODE_FAILED");
  assert.match(receipt.recording.encodeError || "", /mock codec error/);
  assert.equal(receipt.outputPath, null);
  assert.equal(fs.existsSync(outMp4), false, "partial corrupt output file must be removed");
  assert.equal(receipt.sourceFrameCount, 1);
  assert.equal(closed, true);
  assert.equal(recorder.isActive(), false);
  assert.equal(receipt.cleanup.tempFramesRemoved, true);
  assert.ok(!fs.existsSync(receipt.cleanup.tempFramesDir), "temp framesDir must be removed on encode failure by default");

  // Missing ffmpeg also surfaces encode_failed cleanly without leaking temp files
  const env2 = createMockRecorderEnv(t);
  const missingFfmpeg = await runOrchestratedRecording({
    recorder: env2.recorder,
    clickFeedbackTransport: env2.transport,
    outputPath: path.join(env2.tmpDir, "missing-bin.mp4"),
    ffmpegProbe: () => ({ available: false, binary: "missing-ffmpeg" }),
    steps: [
      {
        label: "capture",
        execute: async () => {
          env2.recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 1.0 } });
        }
      }
    ]
  });
  assert.equal(missingFfmpeg.ok, false);
  assert.equal(missingFfmpeg.status, "encode_failed");
  assert.equal(missingFfmpeg.recording.reason, "ffmpeg_not_found");
  assert.equal(missingFfmpeg.cleanup.tempFramesRemoved, true);
  assert.ok(!fs.existsSync(missingFfmpeg.cleanup.tempFramesDir));

  // Opt-in keepTempOnError preserves framesDir for post-mortem inspection
  const env3 = createMockRecorderEnv(t);
  const kept = await runOrchestratedRecording({
    recorder: env3.recorder,
    clickFeedbackTransport: env3.transport,
    outputPath: path.join(env3.tmpDir, "kept.mp4"),
    keepTempOnError: true,
    ffmpegProbe: () => ({ available: false, binary: "missing-ffmpeg" }),
    steps: [
      {
        label: "capture",
        execute: async () => {
          env3.recorder.onCdpEvent("Page.screencastFrame", { sessionId: 1, data: TINY_PNG_BASE64, metadata: { timestamp: 2.0 } });
        }
      }
    ]
  });
  assert.equal(kept.status, "encode_failed");
  assert.equal(kept.cleanup.tempFramesRemoved, false);
  assert.ok(kept.cleanup.tempFramesDir && fs.existsSync(kept.cleanup.tempFramesDir));
});

test("BrowserEngine gateway record run orchestrates steps, click-feedback, HD preset, and detaches session on success and failure", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-engine-record-run-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cdpCalls = [];
  const engine = new BrowserEngine();
  const page = {
    isClosed: () => false,
    waitForTimeout: async () => {},
    mouse: { click: async () => {}, move: async () => {} },
    screenshot: async () => Buffer.from(TINY_PNG_BASE64, "base64")
  };
  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout() {} };
  engine.page = page;
  engine.frame = { isDetached: () => false, evaluate: async () => ({}) };
  engine.selectedTargetId = "target-run-1";
  engine.artifactsDir = tmpDir;
  engine.transport = {
    isOpen: () => true,
    attachDebug: async () => "rec-run-cdp-1",
    request: async (method, params, sessionId) => {
      cdpCalls.push({ method, params, sessionId });
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "eng-cf-1" };
      if (method === "Runtime.evaluate" && String(params?.expression || "").includes(CLICK_FEEDBACK_HOST_ID)) {
        return { result: { value: { removed: true, count: 1 } } };
      }
      return {};
    }
  };

  // Run with format=frames so test does not depend on host ffmpeg binary
  const res = await engine.execute({
    session: "run-test",
    json: true,
    timeout: 5000,
    args: [
      "record", "run",
      "--format", "frames",
      "--quality", "hd",
      "--steps", JSON.stringify([["pointer", "click", "120", "180"]])
    ]
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, "completed");
  assert.equal(res.recording.qualityPreset, "hd");
  assert.equal(res.recording.captureFormat, "png");
  assert.equal(res.sourceFrameCount, 1);
  assert.equal(res.clickFeedback.enabled, true);
  assert.equal(res.clickFeedback.cleaned, true);
  assert.equal(res.cleanup.sessionClosed, true);
  assert.ok(cdpCalls.some((c) => c.method === "Page.startScreencast" && c.params.format === "png" && c.params.maxWidth === 1920));
  assert.ok(cdpCalls.some((c) => c.method === "Target.detachFromTarget" && c.params.sessionId === "rec-run-cdp-1"));

  // Fix-A-Protect-B: existing record start --quality 85 -> record stop flow remains intact
  const legacyStart = await engine.execute({
    session: "run-test",
    json: true,
    timeout: 5000,
    args: ["record", "start", "--format", "frames", "--quality", "85", "--fps", "10"]
  });
  assert.equal(legacyStart.recording, true);
  assert.equal(legacyStart.quality, 85);
  assert.equal(legacyStart.fps, 10);
  assert.equal(legacyStart.captureFormat, "jpeg");
  const legacyStop = await engine.execute({
    session: "run-test",
    json: true,
    timeout: 5000,
    args: ["record", "stop", "--format", "frames"]
  });
  assert.equal(legacyStop.recording, false);
  assert.equal(legacyStop.frameCount, 1);
});

test("Extension CLI parses record run, --quality hd|standard|N, --click-feedback, exit codes, and contracts stay in sync", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-ext-record-run-cli-"));
  const cli = path.join(root, "ppilot.cjs");
  fs.writeFileSync(
    cli,
    buildSync({
      entryPoints: [path.resolve("src/main/profilepilot-cli.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      logLevel: "silent"
    }).outputFiles[0].contents
  );

  const requests = [];
  let nextRunReceipt = { ok: true, status: "completed", sourceFrameCount: 2, outputDurationMs: 400, outputPath: path.join(root, "run.mp4"), cleanup: { sessionClosed: true } };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const command = JSON.parse(Buffer.concat(chunks));
      requests.push(command);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/native-service") {
        res.end(JSON.stringify({ ok: true, result: { service: "browser", version: BROWSER_SERVICE_VERSION, pid: process.pid, root } }));
        return;
      }
      if (command.method === "record" && command.params?.action === "run") {
        res.end(JSON.stringify({ ok: true, result: { ...nextRunReceipt, echoedParams: command.params } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: command.params }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(
    path.join(root, "native-control.json"),
    JSON.stringify({
      version: 1,
      port: server.address().port,
      token: "c".repeat(64),
      pid: process.pid,
      service: "browser",
      serviceVersion: BROWSER_SERVICE_VERSION
    })
  );
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, "browser", "--root", root, ...args], {
        env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "mgmt") },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  // 1. Happy path `record run` with HD preset & steps
  const outPath = path.join(root, "run.mp4");
  const okRun = await run([
    "--session", "s1", "record", "run",
    "--out", outPath,
    "--quality", "hd",
    "--click-feedback",
    "--steps", JSON.stringify([{ op: "wait", ms: 10 }])
  ]);
  assert.equal(okRun.code, 0, okRun.stderr);
  const okPayload = JSON.parse(okRun.stdout);
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.result.echoedParams.action, "run");
  assert.equal(okPayload.result.echoedParams.qualityPreset, "hd");
  assert.equal(okPayload.result.echoedParams.clickFeedback, true);
  assert.equal(okPayload.result.echoedParams.outputPath, outPath);
  assert.equal(okPayload.result.echoedParams.steps.length, 1);

  // 2. Step failure returns exit code 1 with full structured receipt
  nextRunReceipt = { ok: false, status: "step_failed", sourceFrameCount: 1, outputDurationMs: 100, outputPath: null, cleanup: { sessionClosed: true } };
  const failRun = await run(["--session", "s1", "record", "run", "--steps", JSON.stringify([{ op: "wait", ms: 10 }])]);
  assert.equal(failRun.code, 1);
  assert.equal(JSON.parse(failRun.stdout).result.status, "step_failed");

  // 3. Cancellation returns exit code 130 with full structured receipt
  nextRunReceipt = { ok: false, status: "cancelled", sourceFrameCount: 0, outputDurationMs: 0, outputPath: null, cleanup: { sessionClosed: true } };
  const cancelRun = await run(["--session", "s1", "record", "run", "--steps", JSON.stringify([{ op: "wait", ms: 10 }])]);
  assert.equal(cancelRun.code, 130);
  assert.equal(JSON.parse(cancelRun.stdout).result.status, "cancelled");

  // 4. Conflicting click-feedback flags exit 64
  const badFlags = await run(["--session", "s1", "record", "start", "--click-feedback", "--no-click-feedback"]);
  assert.equal(badFlags.code, 64);

  // 5. Existing numeric `--quality 85` remains 100% compatible
  const legacyStart = await run(["--session", "s1", "record", "start", "--quality", "85", "--fps", "12"]);
  assert.equal(legacyStart.code, 0, legacyStart.stderr);
  const legacyParsed = JSON.parse(legacyStart.stdout).result;
  assert.equal(legacyParsed.quality, 85);
  assert.equal(legacyParsed.qualityPreset, undefined);

  // 6. Common-input path normalization & shared parser/contracts
  const cwd = "/tmp/fake-stage3-cwd";
  assert.deepEqual(
    normalizeCommonInput(["record", "run", "out.mp4", "--file", "flow.json", "--quality", "hd", "--click-feedback"], cwd),
    ["record", "run", path.resolve(cwd, "out.mp4"), "--file", path.resolve(cwd, "flow.json"), "--quality", "hd", "--click-feedback"]
  );
  const parsedArgs = parseRecordCliArgs(["run", "--out", "a.mp4", "--steps", '[["wait","10"]]'], { onError: (m) => { throw new Error(m); } });
  const gwSteps = parseGatewayRecordSteps(parsedArgs, (m) => { throw new Error(m); });
  assert.deepEqual(gwSteps.commands, [["wait", "10"]]);

  for (const conn of ["extension", "gateway"]) {
    assert.ok(getCommandSchema(conn, "record").usage.includes("run"));
    assert.ok(getCommandSchema(conn, "record").usage.includes("--quality standard|hd|N"));
    assert.ok(getCommandSchema(conn, "record").usage.includes("--click-feedback"));
    assert.match(browserCommandHelp(conn, "record"), /record run/);
  }
});
