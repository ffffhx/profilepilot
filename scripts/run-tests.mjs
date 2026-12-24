import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import discovery from "./test-files.cjs";
import watchdog from "./test-run-watchdog.cjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Relative paths share the child's fixed cwd and avoid Windows' 32 KiB
// CreateProcess command-line limit as the test suite grows.
// PROFILEPILOT_TEST_DIR lets the watchdog's own test run this script on fixtures.
const testDir = process.env.PROFILEPILOT_TEST_DIR ? path.resolve(process.env.PROFILEPILOT_TEST_DIR) : path.join(root, "tests");
const files = discovery.discoverTestFiles(testDir).map(file => path.relative(root, file));
if (!files.length) throw new Error("No test files found.");

// Electron downloads its binary lazily on first require. Resolve it once here,
// before tests run concurrently, so parallel test processes do not race to
// extract the same archive (EEXIST on macOS). A failure is left to the tests
// that need Electron to report.
try { createRequire(path.join(root, "package.json"))("electron"); } catch (error) {
  console.warn(`[run-tests] Electron binary unavailable: ${error instanceof Error ? error.message : String(error)}`);
}

// macOS's default per-user TMPDIR is long enough that Unix sockets created by
// tests exceed the 104-byte path limit (listen EINVAL). Use a short private
// directory instead and remove it afterwards.
let shortTmp = null;
if (process.platform === "darwin" && os.tmpdir().length > 32) {
  shortTmp = mkdtempSync("/tmp/pp-tests-");
}

const child = spawn(process.execPath, ["--test", ...process.argv.slice(2), ...files], {
  cwd: root,
  env: shortTmp ? { ...process.env, TMPDIR: shortTmp } : process.env,
  stdio: "inherit",
  windowsHide: true
});

// A healthy run takes about five minutes. One test file that never finishes
// would otherwise hold the job until the CI limit (six hours by default) with
// no hint of which file it was.
const configuredLimit = Number(process.env.PROFILEPILOT_TEST_RUN_TIMEOUT_MS);
const limitMs = Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : 15 * 60_000;
let timedOut = false;
const limit = setTimeout(() => {
  timedOut = true;
  console.error(`[run-tests] The test run did not finish within ${Math.round(limitMs / 1000)} seconds and is being stopped.`);
  const processes = watchdog.listProcesses();
  const running = watchdog.runningTestFiles(child.pid, processes);
  if (!running.length) console.error("[run-tests] Could not tell which test files were still running.");
  for (const { pid, file } of running) {
    console.error(`[run-tests] Still running: ${file} (pid ${pid})`);
    const stack = watchdog.sampleProcess(pid);
    if (stack) console.error(stack.replace(/^/gm, "[run-tests]   "));
  }
  watchdog.killProcessTree(child.pid, processes);
}, limitMs);

const cleanup = () => { clearTimeout(limit); if (shortTmp) rmSync(shortTmp, { recursive: true, force: true }); };
child.once("error", (error) => { console.error(error); cleanup(); process.exitCode = 1; });
// 124 is the conventional exit status for a command stopped by a time limit.
child.once("exit", (code) => { cleanup(); process.exitCode = timedOut ? 124 : code ?? 1; });
