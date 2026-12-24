const assert = require("node:assert/strict");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadCli } = require("./cli-test-build.cjs");
const { runBrowserCli } = loadCli("src/main/browser-cli.ts");
const { runElectronCli } = loadCli("src/main/electron-cli.ts");
const { parseBatchYamlOrJson, normalizeBatchPlan, loadBatchPlanFromInput } = loadCli("src/main/native-control/batch.ts");
const { BrowserEngine } = require("../dist/main/browser-engine/engine");

function browserFixture() {
  const calls = [];
  let stdout = "";
  let stderr = "";
  return {
    calls,
    io: {
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } }
    },
    output: () => ({ stdout, stderr }),
    runtime: {
      executable: () => "/private/bundled-driver",
      extension: async args => { calls.push({ connection: "extension", args }); return 0; },
      gateway: async (args, env) => { calls.push({ connection: "gateway", args, env }); return 0; }
    }
  };
}

function electronFixture() {
  const calls = [];
  let stdout = "";
  let stderr = "";
  return {
    calls,
    io: {
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } }
    },
    output: () => ({ stdout, stderr }),
    runtime: {
      targets: () => [{ id: "local-app:test", name: "TestApp", port: 49337 }],
      browser: (args, io, env) => {
        if (args.includes("--help") || args.includes("schema") || args.includes("help")) {
          return runBrowserCli(args, io, env, browserFixture().runtime);
        }
        calls.push({ args, env });
        return Promise.resolve(0);
      }
    }
  };
}

function createConnectedEngine(handlers = {}) {
  const engine = new BrowserEngine();
  const log = [];
  const frame = {
    isDetached: () => false,
    url: () => handlers.url || "https://example.test/report",
    locator: selector => ({
      waitFor: async opts => {
        log.push({ kind: "locator.waitFor", selector, opts });
        if (handlers.onLocatorWait) return handlers.onLocatorWait(selector, opts);
      }
    }),
    getByText: text => ({
      first: () => ({
        waitFor: async opts => {
          log.push({ kind: "text.waitFor", text, opts });
          if (handlers.onTextWait) return handlers.onTextWait(text, opts);
        }
      })
    }),
    evaluate: async expr => {
      log.push({ kind: "evaluate", expr });
      if (handlers.onEvaluate) return handlers.onEvaluate(expr);
      return 42;
    }
  };
  const page = {
    isClosed: () => false,
    mainFrame: () => frame,
    title: async () => "Report Page",
    ariaSnapshot: async () => '- heading "打分详情" [ref=e1]',
    getByRef: ref => ({ ref }),
    waitForTimeout: async ms => { log.push({ kind: "waitForTimeout", ms }); }
  };
  engine.connectionStage = "connected";
  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout() {} };
  engine.transport = { isOpen: () => true, request: async () => ({}) };
  engine.page = page;
  engine.frame = frame;
  return { engine, log };
}

test("Extension batch parses JSON, YAML, and rejects empty steps or nested batch", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pp-ext-batch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const jsonPlanPath = path.join(dir, "plan.json");
  const jsonPayload = {
    bail: true,
    steps: [
      { op: "wait", selector: "[data-testid=report]", timeoutMs: 8000 },
      { op: "wait", text: "打分详情", timeoutMs: 8000 },
      { op: "observe" }
    ]
  };
  writeFileSync(jsonPlanPath, "\uFEFF" + JSON.stringify(jsonPayload), "utf8");
  const loadedJson = loadBatchPlanFromInput({ file: jsonPlanPath });
  assert.equal(loadedJson.bail, true);
  assert.equal(loadedJson.steps.length, 3);
  assert.deepEqual(loadedJson.steps[0], { op: "wait", selector: "[data-testid=report]", timeoutMs: 8000 });
  assert.deepEqual(loadedJson.steps[1], { op: "wait", text: "打分详情", timeoutMs: 8000 });
  assert.deepEqual(loadedJson.steps[2], { op: "observe" });

  // Override bail with continue-on-error (bail: false)
  const continued = loadBatchPlanFromInput({ inline: JSON.stringify(jsonPayload.steps), bail: false });
  assert.equal(continued.bail, false);
  assert.equal(continued.steps.length, 3);

  // YAML mapping with comments and nested scalar list
  const yamlPlanPath = path.join(dir, "plan.yaml");
  writeFileSync(yamlPlanPath, [
    "# Extension YAML batch plan",
    "bail: false",
    "steps:",
    '  - op: wait',
    '    selector: "[data-testid=report]"',
    "    timeoutMs: 8000",
    "  - op: wait",
    '    text: "打分详情"',
    "    timeoutMs: 8000",
    "  - op: assert",
    "    text:",
    '      - "打分详情"',
    "  - op: observe"
  ].join("\n"), "utf8");
  const loadedYaml = loadBatchPlanFromInput({ file: yamlPlanPath });
  assert.equal(loadedYaml.bail, false);
  assert.equal(loadedYaml.steps.length, 4);
  assert.equal(loadedYaml.steps[0].selector, "[data-testid=report]");
  assert.equal(loadedYaml.steps[0].timeoutMs, 8000);
  assert.deepEqual(loadedYaml.steps[2].text, ["打分详情"]);

  // Top-level YAML list
  const topList = normalizeBatchPlan(parseBatchYamlOrJson("- op: wait\n  ms: 100\n- op: observe\n"));
  assert.equal(topList.bail, true);
  assert.equal(topList.steps.length, 2);

  // Empty steps rejected
  for (const empty of [{ steps: [] }, [], parseBatchYamlOrJson("steps: []")]) {
    assert.throws(() => normalizeBatchPlan(empty), error => error.code === "NATIVE_INVALID_REQUEST");
  }

  // Nested batch op rejected
  assert.throws(
    () => normalizeBatchPlan({ bail: true, steps: [{ op: "batch", steps: [{ op: "observe" }] }] }),
    error => error.code === "NATIVE_INVALID_REQUEST"
  );

  // Gateway-style array row rejected by Extension parser
  assert.throws(
    () => normalizeBatchPlan([["wait", "--text", "打分详情"]]),
    error => error.code === "NATIVE_INVALID_REQUEST"
  );
});

test("Gateway wait supports selector --state and --text, and batch handles bail/continue/validation", async () => {
  // 1. Selector wait + text wait + observe in one Gateway batch
  {
    const { engine, log } = createConnectedEngine();
    const res = await engine.execute({
      session: "gw-test",
      json: true,
      timeout: 8000,
      args: [
        "batch",
        "--commands-json",
        JSON.stringify([
          ["wait", "[data-testid=report]", "--state", "visible"],
          ["wait", "--text", "打分详情"],
          ["observe"]
        ]),
        "--bail"
      ]
    });
    assert.equal(res.failed, false);
    assert.equal(res.results.length, 3);
    assert.equal(res.results[0].success, true);
    assert.deepEqual(res.results[0].data, { waited: true });
    assert.equal(res.results[1].success, true);
    assert.deepEqual(res.results[1].data, { waited: true });
    assert.equal(res.results[2].success, true);
    assert.ok(res.results[2].data.version);
    assert.deepEqual(log[0], { kind: "locator.waitFor", selector: "[data-testid=report]", opts: { state: "visible" } });
    assert.deepEqual(log[1], { kind: "text.waitFor", text: "打分详情", opts: { state: "visible" } });
  }

  // 2. Standalone Gateway wait: selector default state + --text
  {
    const { engine, log } = createConnectedEngine();
    assert.deepEqual(
      await engine.execute({ session: "gw-test", json: true, timeout: 8000, args: ["wait", "[data-testid=report]"] }),
      { waited: true }
    );
    assert.deepEqual(
      await engine.execute({ session: "gw-test", json: true, timeout: 8000, args: ["wait", "--text", "打分详情"] }),
      { waited: true }
    );
    assert.deepEqual(log[0], { kind: "locator.waitFor", selector: "[data-testid=report]", opts: { state: "visible" } });
    assert.deepEqual(log[1], { kind: "text.waitFor", text: "打分详情", opts: { state: "visible" } });
  }

  // 3. Gateway batch bail-on-timeout stops immediately after failed step
  {
    const { engine, log } = createConnectedEngine({
      onLocatorWait: async () => { throw new Error("Timeout 8000ms exceeded waiting for locator"); }
    });
    const res = await engine.execute({
      session: "gw-test",
      json: true,
      timeout: 8000,
      args: [
        "batch",
        "--commands-json",
        JSON.stringify([
          ["wait", "[data-testid=missing]", "--state", "visible"],
          ["eval", "1 + 1"]
        ]),
        "--bail"
      ]
    });
    assert.equal(res.failed, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].command, "wait");
    assert.equal(res.results[0].success, false);
    assert.match(res.results[0].error, /Timeout 8000ms/);
    assert.equal(log.some(entry => entry.kind === "evaluate"), false, "second step must not execute after --bail");
  }

  // 4. Gateway batch continue-with-failure (without --bail) runs remaining steps and reports failed: true
  {
    const { engine, log } = createConnectedEngine({
      onTextWait: async () => { throw new Error("Timeout 8000ms exceeded waiting for text"); },
      onEvaluate: async () => "continued-ok"
    });
    const res = await engine.execute({
      session: "gw-test",
      json: true,
      timeout: 8000,
      args: [
        "batch",
        "--commands-json",
        JSON.stringify([
          ["wait", "--text", "不存在的文本"],
          ["eval", "'continued-ok'"]
        ])
      ]
    });
    assert.equal(res.failed, true);
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].success, false);
    assert.match(res.results[0].error, /Timeout 8000ms/);
    assert.equal(res.results[1].success, true);
    assert.deepEqual(res.results[1].data, { result: "continued-ok" });
    assert.equal(log.some(entry => entry.kind === "evaluate"), true);
  }

  // 5. Gateway batch rejects object rows and nested batch before executing any command
  {
    const { engine, log } = createConnectedEngine();
    for (const invalidPayload of [
      JSON.stringify([{ op: "wait", selector: "[data-testid=report]", timeoutMs: 8000 }]),
      JSON.stringify({ bail: true, steps: [{ op: "observe" }] }),
      JSON.stringify([]),
      JSON.stringify([["wait", "--text", "打分详情"], ["batch", "eval 1"]])
    ]) {
      await assert.rejects(
        engine.execute({
          session: "gw-test",
          json: true,
          timeout: 8000,
          args: ["batch", "--commands-json", invalidPayload, "--bail"]
        }),
        error => error.code === "BROWSER_INVALID_ARGUMENTS"
      );
    }
    assert.equal(log.length, 0, "prevalidation must reject before touching the page");
  }
});

test("Gateway batch & wait --help and schema work locally while protecting Extension contract", async () => {
  // Gateway batch --help
  const gwBatchHelp = browserFixture();
  assert.equal(await runBrowserCli(["--connection", "gateway", "batch", "--help"], gwBatchHelp.io, {}, gwBatchHelp.runtime), 0);
  assert.equal(gwBatchHelp.calls.length, 0);
  assert.match(gwBatchHelp.output().stdout, /batch --stdin/);
  assert.match(gwBatchHelp.output().stdout, /--bail/);
  assert.match(gwBatchHelp.output().stdout, /连接：gateway/);

  // Gateway wait --help
  const gwWaitHelp = browserFixture();
  assert.equal(await runBrowserCli(["--connection", "gateway", "wait", "--help"], gwWaitHelp.io, {}, gwWaitHelp.runtime), 0);
  assert.equal(gwWaitHelp.calls.length, 0);
  assert.match(gwWaitHelp.output().stdout, /wait SELECTOR/);
  assert.match(gwWaitHelp.output().stdout, /--state/);
  assert.match(gwWaitHelp.output().stdout, /--text/);
  assert.match(gwWaitHelp.output().stdout, /连接：gateway/);

  // Gateway schema batch & schema wait
  for (const cmd of ["batch", "wait"]) {
    const f = browserFixture();
    assert.equal(await runBrowserCli(["--connection", "gateway", "schema", cmd], f.io, {}, f.runtime), 0);
    assert.equal(f.calls.length, 0);
    const payload = JSON.parse(f.output().stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.connection, "gateway");
    assert.equal(payload.result.command, cmd);
    assert.ok(payload.result.operation.usage.startsWith(cmd));
  }

  // Electron inherits Gateway batch --help and wait --help
  for (const cmd of ["batch", "wait"]) {
    const e = electronFixture();
    assert.equal(await runElectronCli([cmd, "--help"], e.io, {}, e.runtime), 0);
    assert.equal(e.calls.length, 0);
    assert.match(e.output().stdout, new RegExp(`ppilot electron.*${cmd}`));
  }

  // Gateway trailing --json hoisting for batch & wait, while preserving literal --json after --text
  {
    const f1 = browserFixture();
    assert.equal(
      await runBrowserCli(["--session", "task", "--cdp", "9223", "batch", "--stdin", "--bail", "--json"], f1.io, {}, f1.runtime),
      0
    );
    assert.deepEqual(f1.calls[0].args, ["--session", "task", "--cdp", "9223", "--json", "batch", "--stdin", "--bail"]);

    const f2 = browserFixture();
    assert.equal(
      await runBrowserCli(["--session", "task", "--cdp", "9223", "wait", "[data-testid=report]", "--state", "visible", "--json"], f2.io, {}, f2.runtime),
      0
    );
    assert.deepEqual(f2.calls[0].args, ["--session", "task", "--cdp", "9223", "--json", "wait", "[data-testid=report]", "--state", "visible"]);

    const f3 = browserFixture();
    assert.equal(
      await runBrowserCli(["--session", "task", "--cdp", "9223", "wait", "--text", "--json"], f3.io, {}, f3.runtime),
      0
    );
    assert.deepEqual(f3.calls[0].args, ["--session", "task", "--cdp", "9223", "wait", "--text", "--json"]);
  }

  // Protect B: Extension batch --help remains Extension-specific and Extension wait --help / schema expose Extension wait contract
  {
    const extBatch = browserFixture();
    assert.equal(await runBrowserCli(["batch", "--help"], extBatch.io, {}, extBatch.runtime), 0);
    assert.equal(extBatch.calls.length, 0);
    assert.match(extBatch.output().stdout, /--file PATH/);
    assert.match(extBatch.output().stdout, /连接：extension/);

    const extWaitSchema = browserFixture();
    assert.equal(await runBrowserCli(["schema", "wait"], extWaitSchema.io, {}, extWaitSchema.runtime), 0);
    assert.equal(extWaitSchema.calls.length, 0);
    const extWaitPayload = JSON.parse(extWaitSchema.output().stdout);
    assert.equal(extWaitPayload.ok, true);
    assert.equal(extWaitPayload.result.connection, "extension");
    assert.equal(extWaitPayload.result.command, "wait");
    assert.match(extWaitPayload.result.operation.usage, /--settled/);

    const extWaitHelp = browserFixture();
    assert.equal(await runBrowserCli(["wait", "--help"], extWaitHelp.io, {}, extWaitHelp.runtime), 0);
    assert.equal(extWaitHelp.calls.length, 0);
    assert.match(extWaitHelp.output().stdout, /--settled/);
    assert.match(extWaitHelp.output().stdout, /连接：extension/);
  }
});

test("Both SKILL.md files stay in sync on dual-path Extension vs Gateway batch/wait templates", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const files = [
    path.join(repoRoot, "skills/profilepilot/SKILL.md"),
    path.join(repoRoot, "plugins/profilepilot/skills/profilepilot/SKILL.md")
  ];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    assert.match(content, /batch --file plan\.json/, `${file}: missing Extension batch template`);
    assert.match(content, /\{"bail":true,"steps":\[\{"op":"wait","selector":"\[data-testid=report\]","timeoutMs":8000\},\{"op":"wait","text":"打分详情","timeoutMs":8000\},\{"op":"observe"\}\]\}/, `${file}: missing Extension JSON example`);
    assert.match(content, /result\.failed/, `${file}: missing Extension numeric result.failed rule`);
    assert.match(content, /steps\[\]\.ok/, `${file}: missing Extension steps[].ok rule`);
    assert.match(content, /--json batch --stdin --bail/, `${file}: missing Gateway batch template`);
    assert.match(content, /\[\["wait","\[data-testid=report\]","--state","visible"\],\["wait","--text","打分详情"\],\["observe"\]\]/, `${file}: missing Gateway array example`);
    assert.match(content, /data\.failed/, `${file}: missing Gateway boolean data.failed rule`);
    assert.match(content, /results\[\]\.success/, `${file}: missing Gateway results[].success rule`);
  }
});
