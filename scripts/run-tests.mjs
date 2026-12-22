import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import discovery from "./test-files.cjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Relative paths share the child's fixed cwd and avoid Windows' 32 KiB
// CreateProcess command-line limit as the test suite grows.
const files = discovery.discoverTestFiles(path.join(root, "tests")).map(file => path.relative(root, file));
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
const cleanup = () => { if (shortTmp) rmSync(shortTmp, { recursive: true, force: true }); };
child.once("error", (error) => { console.error(error); cleanup(); process.exitCode = 1; });
child.once("exit", (code) => { cleanup(); process.exitCode = code ?? 1; });
