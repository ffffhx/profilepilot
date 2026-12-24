const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { removeFixtureDir } = require("./helpers/fixture-home.cjs");
const { listProcesses, testFileOf } = require("../scripts/test-run-watchdog.cjs");

test("the runner's process argument identifies its test file on POSIX and Windows", () => {
  assert.equal(testFileOf("/usr/bin/node --test-reporter=spec tests/phone-cli-timeout.test.js"), "tests/phone-cli-timeout.test.js");
  assert.equal(testFileOf('"C:\\Program Files\\nodejs\\node.exe" tests\\phones.test.js'), "tests\\phones.test.js");
  assert.equal(testFileOf("/usr/bin/node scripts/run-tests.mjs --test-concurrency=4"), null);
});

test("a test file that never finishes is named and the whole run is stopped", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pp-watchdog-"));
  try {
    writeFileSync(path.join(dir, "finishes.test.js"), 'require("node:test")("finishes", () => {});\n');
    // Blocked while loading, before any test is registered: nothing in the
    // runner's own output would ever mention this file.
    writeFileSync(path.join(dir, "stuck-while-loading.test.js"),
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);\nrequire("node:test")("never registered", () => {});\n');
    // Tests pass, but an open server keeps the process alive.
    writeFileSync(path.join(dir, "stuck-after-tests.test.js"),
      'require("node:test")("leaves a server open", () => { require("node:net").createServer().listen(0, "127.0.0.1"); });\n');
    const env = { ...process.env, PROFILEPILOT_TEST_DIR: dir, PROFILEPILOT_TEST_RUN_TIMEOUT_MS: "4000" };
    // Without this the nested runner believes it is one of this run's test files.
    delete env.NODE_TEST_CONTEXT;
    const started = Date.now();
    const result = spawnSync(process.execPath, [path.resolve(__dirname, "../scripts/run-tests.mjs")], {
      env, encoding: "utf8", timeout: 90_000, windowsHide: true
    });
    assert.equal(result.status, 124, result.stderr);
    assert.ok(Date.now() - started < 80_000, "the run must stop at its limit, not at the caller's timeout");
    assert.match(result.stderr, /Still running: \S*stuck-while-loading\.test\.js/);
    assert.match(result.stderr, /Still running: \S*stuck-after-tests\.test\.js/);
    assert.doesNotMatch(result.stderr, /Still running: \S*finishes\.test\.js/);
    assert.match(result.stdout, /finishes/);
    assert.deepEqual(listProcesses().filter(entry => entry.command.includes(dir)), [], "stuck test processes must not outlive the run");
  } finally {
    removeFixtureDir(dir);
  }
});
