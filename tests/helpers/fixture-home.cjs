// Shared fixture helpers for tests that need a throwaway home or temp directory.
const { mkdtempSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after } = require("node:test");

// Production resolves the user's home from HOME on POSIX and USERPROFILE on
// Windows. A fixture that sets only one of them reads and writes the real
// user directory on the other platform.
exports.fixtureHomeEnv = (home, extra = {}) => ({ HOME: home, USERPROFILE: home, ...extra });

// Windows refuses to delete a file that is still open and releases handles
// shortly after close, so removal retries instead of failing on the first try.
exports.removeFixtureDir = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const pending = [];
after(() => {
  for (const dir of pending.splice(0).reverse()) exports.removeFixtureDir(dir);
});

// The directory is removed once every test in the file has finished. Test-level
// hooks run in registration order, so removing it from the test's own hook would
// run before a later-registered close() and fail on Windows.
exports.fixtureTempDir = prefix => {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  pending.push(dir);
  return dir;
};
