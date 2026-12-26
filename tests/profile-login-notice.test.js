const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { ProfileManager } = require("../dist/main/profile-manager.js");
const { loginFailure, loginProgress, loginSummary, needsLoginNotice } = require("../dist/shared/login-notice.js");

const source = { id: "native:Test", source: "native", browserKind: "chrome", name: "Source", running: false };
const target = { id: "isolated:Test", source: "isolated", name: "Target", running: false, cdpPort: null };

test("native Chrome notices do not change other platforms, browsers or managed sources", () => {
  assert.ok(needsLoginNotice("darwin", source, target));
  assert.ok(!needsLoginNotice("win32", source, target));
  assert.ok(!needsLoginNotice("linux", source, target));
  assert.ok(!needsLoginNotice("darwin", { ...source, browserKind: "edge" }, target));
  assert.ok(!needsLoginNotice("darwin", target, target));
  assert.ok(!needsLoginNotice("darwin", source, source));
  assert.equal(loginSummary([undefined, undefined]), "");
  const failure = loginFailure("unavailable");
  assert.equal(loginSummary([failure, failure]), failure.message);
  assert.match(loginSummary([loginProgress(false), failure]), /暂存.*登录没有带过去/);
});

// Only synthetic settings and status doubles. Never open a browser or load a real profile.
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pp-notice-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const from = path.join(dir, "from"), to = path.join(dir, "to");
  await fs.mkdir(from); await fs.mkdir(to);
  await fs.writeFile(path.join(from, "Bookmarks"), "test-only");
  const manager = Object.create(ProfileManager.prototype);
  const destination = { ...target };
  manager.getState = async () => ({ profiles: [source, destination] });
  manager.resolveAccountSyncLocation = async profile => ({
    profilePath: profile.id === source.id ? from : to,
    userDataPath: dir, profileDirName: "Test"
  });
  manager.inspectAccountSyncDiff = async () => ({ items: [{ relativePath: "Bookmarks", status: "changed" }] });
  manager.recordAccountSync = async () => {};
  manager.dataDir = dir;
  const sync = () => manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id });
  return { manager, destination, sync, to };
}

const mac = { skip: process.platform !== "darwin" };
test("missing extension and unavailable export do not masquerade as successful login", mac, async t => {
  const { manager, sync, to } = await fixture(t);
  for (const [code, reason] of [[null, "unavailable"], ["NATIVE_DISCONNECTED", "disconnected"], ["OTHER", "export_failed"]]) {
    manager.customExportExtensionCookies = async () => {
      if (!code) return null;
      throw Object.assign(Error("private diagnostic"), { code });
    };
    const outcome = await sync();
    assert.equal(await fs.readFile(path.join(to, "Bookmarks"), "utf8"), "test-only");
    assert.deepEqual(outcome.loginNotice, loginFailure(reason));
    assert.doesNotMatch(outcome.loginNotice.message, /private diagnostic/);
  }
});

test("a completed local clone carries its own missing-login notice", mac, async t => {
  const { manager, to } = await fixture(t);
  manager.customExportExtensionCookies = async () => null;
  manager.createProfile = async () => ({ id: "Test" });
  manager.reserveAvailableFixedCdpPort = async () => 12345;
  const result = await manager.cloneProfiles({ sourceProfileId: source.id, count: 1 });
  assert.equal(result.created.length, 1);
  assert.deepEqual(result.created[0].loginNotice, loginFailure("unavailable"));
  assert.equal(await fs.readFile(path.join(to, "Bookmarks"), "utf8"), "test-only");
});

test("a stopped target only reports pending, not a verified login", mac, async t => {
  const { manager, sync } = await fixture(t);
  manager.exportCookiesFromSourceProtocol = async () => ({ via: "extension", cookies: [{}] });
  assert.deepEqual((await sync()).loginNotice, loginProgress(false));
  manager.cookieCipher = { isEncryptionAvailable: () => true, encryptString: () => { throw Error("private diagnostic"); } };
  await assert.rejects(sync(), { code: "LOGIN_STAGING_FAILED", message: loginFailure("staging_failed").message });
});

test("an empty result is not evidence of a transferred login", mac, async t => {
  const { manager, destination, sync } = await fixture(t);
  Object.assign(destination, { running: true, cdpPort: 12345 });
  manager.inspectAccountSyncDiff = async () => ({ items: [] });
  manager.exportCookiesFromSourceProtocol = async () => ({ via: "extension", cookies: [] });
  assert.deepEqual((await sync()).loginNotice, loginFailure("empty"));
});

test("a completed action is unverified, an application error is redacted", mac, async t => {
  const { manager, destination, sync } = await fixture(t);
  Object.assign(destination, { running: true, cdpPort: 12345 });
  manager.inspectAccountSyncDiff = async () => ({ items: [] });
  manager.exportCookiesFromSourceProtocol = async () => ({ via: "extension", cookies: [{}] });
  manager.injectCookiesOverCdp = async () => {};
  assert.deepEqual((await sync()).loginNotice, loginProgress(true));
  manager.injectCookiesOverCdp = async () => { throw Error("private diagnostic"); };
  await assert.rejects(sync(), { code: "LOGIN_APPLY_FAILED", message: loginFailure("apply_failed").message });
});
