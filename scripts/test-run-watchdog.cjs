// Stops a test run that never finishes and reports which test files were still
// running. `node --test` waits forever for a file whose process is blocked or
// kept alive by an open handle, and `--test-timeout` does not end that process.
const { execFileSync } = require("node:child_process");

function listProcesses(platform = process.platform) {
  try {
    if (platform === "win32") {
      const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"],
      { encoding: "utf8", timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      const rows = JSON.parse(text);
      return (Array.isArray(rows) ? rows : [rows]).map(row => ({
        pid: Number(row.ProcessId), ppid: Number(row.ParentProcessId), command: String(row.CommandLine || "")
      }));
    }
    const text = execFileSync("ps", ["-axwwo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    return text.split("\n").flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
    });
  } catch {
    return [];
  }
}

// Children before parents, so killing in this order never leaves a child behind.
function descendantsOf(rootPid, processes) {
  const found = [];
  const visit = (pid) => {
    for (const child of processes.filter(entry => entry.ppid === pid)) { visit(child.pid); found.push(child); }
  };
  visit(rootPid);
  return found;
}

function testFileOf(command) {
  return /([^\s"']+\.test\.[cm]?js)["']?\s*$/.exec(command)?.[1] ?? null;
}

// The runner starts one process per test file and passes the file as its last argument.
function runningTestFiles(runnerPid, processes = listProcesses()) {
  return processes
    .filter(entry => entry.ppid === runnerPid)
    .flatMap(entry => { const file = testFileOf(entry.command); return file ? [{ pid: entry.pid, file }] : []; });
}

// macOS only: the innermost native frames of the main thread show whether the
// process is blocked in a synchronous wait or idle in its event loop.
function sampleProcess(pid, frames = 14) {
  if (process.platform !== "darwin") return null;
  try {
    const text = execFileSync("/usr/bin/sample", [String(pid), "1", "-mayDie"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const lines = text.split("\n");
    const isThread = line => /^\s+\d+ Thread_/.test(line);
    const start = lines.findIndex(isThread);
    if (start < 0) return null;
    let end = lines.findIndex((line, index) => index > start && (isThread(line) || !line.trim()));
    if (end < 0) end = lines.length;
    return [lines[start], ...lines.slice(Math.max(start + 1, end - frames), end)]
      .map(line => line.replace(/^[\s+!:|]+/, "").slice(0, 160)).join("\n");
  } catch {
    return null;
  }
}

function killProcessTree(rootPid, processes = listProcesses()) {
  if (process.platform === "win32") {
    try { execFileSync("taskkill", ["/PID", String(rootPid), "/T", "/F"], { stdio: "ignore", timeout: 30_000, windowsHide: true }); } catch { /* Already gone. */ }
    return;
  }
  for (const entry of [...descendantsOf(rootPid, processes), { pid: rootPid }]) {
    try { process.kill(entry.pid, "SIGKILL"); } catch { /* Already gone. */ }
  }
}

module.exports = { descendantsOf, killProcessTree, listProcesses, runningTestFiles, sampleProcess, testFileOf };
