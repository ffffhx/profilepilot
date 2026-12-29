const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { ProfileManager } = require("../dist/main/profile-manager.js");
const { isGoogleLoginCookie } = require("../dist/main/account-sync.js");
const { googleLoginIncluded, googleLoginSkipped, googleSyncDefault, googleSyncOptIn, loginFailure, loginProgress, loginSummary, needsLoginNotice } = require("../dist/shared/login-notice.js");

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

// Made-up cookies in the shape the extension exports; no value comes from a real session.
const googleCookies = [
  { name: "SID", value: "fake-g1", domain: ".google.com", path: "/", secure: true },
  { name: "__Host-GAPS", value: "fake-g2", domain: "accounts.google.com", hostOnly: true, path: "/", secure: true },
  { name: "NID", value: "fake-g3", domain: ".google.co.jp", path: "/", secure: true },
  { name: "LOGIN_INFO", value: "fake-g4", domain: ".youtube.com", path: "/", secure: true }
];
const otherCookies = [
  { name: "user_session", value: "fake-1", domain: "github.com", hostOnly: true, path: "/", secure: true },
  { name: "session", value: "fake-2", domain: ".feishu.cn", path: "/", secure: true },
  { name: "figma.session", value: "fake-3", domain: ".figma.com", path: "/", secure: true },
  { name: "sid", value: "fake-4", domain: ".notgoogle.com", path: "/" },
  { name: "sid", value: "fake-5", domain: "google.example.com", hostOnly: true, path: "/" }
];
const names = cookies => cookies.map(cookie => `${cookie.name}=${cookie.value}`).sort();
const staged = async manager => JSON.parse(
  await fs.readFile(path.join(manager.dataDir, "staged-cookies", "Test.json"), "utf8")).cookies;
const fromClone = [undefined, undefined, undefined, { skipGoogleLogin: true }];

test("only Google sign-in hosts count as Google login cookies", () => {
  for (const domain of [".google.com", "accounts.google.com", "mail.google.com", ".google.co.jp", ".google.com.hk", ".google.de", ".youtube.com"]) {
    assert.ok(isGoogleLoginCookie({ domain }), domain);
  }
  assert.ok(isGoogleLoginCookie({ url: "https://accounts.google.com/" }));
  for (const domain of ["github.com", ".feishu.cn", ".figma.com", ".notgoogle.com", "google.example.com", ".googleusercontent.com"]) {
    assert.ok(!isGoogleLoginCookie({ domain }), domain);
  }
  assert.ok(!isGoogleLoginCookie({ url: "https://github.com/" }));
  assert.ok(!isGoogleLoginCookie({ url: "not a url" }));
});

test("a clone leaves Google login behind, keeps other sites and says so", mac, async t => {
  const { manager, to } = await fixture(t);
  manager.customExportExtensionCookies = async () => [...googleCookies, ...otherCookies];
  manager.createProfile = async () => ({ id: "Test" });
  manager.reserveAvailableFixedCdpPort = async () => 12345;
  const result = await manager.cloneProfiles({ sourceProfileId: source.id, count: 1 });
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  const notice = result.created[0].loginNotice;
  assert.deepEqual(notice, googleLoginSkipped(loginProgress(false)));
  assert.equal(notice.status, "pending");
  assert.equal(notice.googleSkipped, true);
  assert.match(notice.message, /暂存.*Google 账号的登录没有带过去.*在副本里单独登录 Google/);
  assert.equal(await fs.readFile(path.join(to, "Bookmarks"), "utf8"), "test-only");
});

test("refreshing or resetting a clone also leaves Google login behind", mac, async t => {
  const { manager } = await fixture(t);
  const calls = [];
  manager.syncAccount = async (...args) => { calls.push(args[4]); return { copiedItems: [] }; };
  manager.loadRegistry = async () => ({ profiles: [{ id: "Test", name: "Target", clonedFromProfileId: source.id }] });
  await manager.refreshClones(source.id);
  await manager.resetClone(target.id);
  assert.deepEqual(calls.map(options => options.skipGoogleLogin), [true, true]);
});

test("a running clone gets the other sites applied without Google", mac, async t => {
  const { manager, destination } = await fixture(t);
  Object.assign(destination, { running: true, cdpPort: 12345 });
  manager.inspectAccountSyncDiff = async () => ({ items: [] });
  manager.customExportExtensionCookies = async () => [...googleCookies, ...otherCookies];
  let applied = [];
  manager.injectCookiesOverCdp = async (_port, cookies) => { applied = cookies; };
  const outcome = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id }, ...fromClone);
  assert.deepEqual(names(applied), names(otherCookies));
  assert.deepEqual(outcome.loginNotice, googleLoginSkipped(loginProgress(true)));
  assert.match(outcome.loginNotice.message, /尚未验证.*Google 账号的登录没有带过去/);
});

test("a source with nothing but Google is reported as Google left behind, not as an empty export", mac, async t => {
  const { manager, destination } = await fixture(t);
  Object.assign(destination, { running: true, cdpPort: 12345 });
  manager.inspectAccountSyncDiff = async () => ({ items: [] });
  manager.customExportExtensionCookies = async () => googleCookies;
  manager.injectCookiesOverCdp = async () => { throw Error("nothing should be applied"); };
  const { loginNotice } = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id }, ...fromClone);
  assert.equal(loginNotice.status, "not_transferred");
  assert.equal(loginNotice.googleSkipped, true);
  assert.match(loginNotice.message, /^Google 账号的登录没有带过去/);
  assert.doesNotMatch(loginNotice.message, /扩展没有返回/);
});

test("a clone without Google cookies reports nothing about Google", mac, async t => {
  const { manager } = await fixture(t);
  manager.customExportExtensionCookies = async () => otherCookies;
  const outcome = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id }, ...fromClone);
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  assert.deepEqual(outcome.loginNotice, loginProgress(false));
});

test("an account sync the user asks for leaves Google behind by default, keeps other sites and says why", mac, async t => {
  const { manager, sync, to } = await fixture(t);
  manager.customExportExtensionCookies = async () => [...googleCookies, ...otherCookies];
  const outcome = await sync();
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  assert.deepEqual(outcome.loginNotice, googleLoginSkipped(loginProgress(false), "sync"));
  assert.equal(outcome.loginNotice.googleSkipped, true);
  assert.equal(outcome.loginNotice.googleIncluded, undefined);
  assert.match(outcome.loginNotice.message, /暂存.*同步默认不带 Google 登录.*可能让来源资料的 Google 被登出.*明确选择带上 Google 登录后重新同步/);
  assert.doesNotMatch(outcome.loginNotice.message, /克隆/);
  assert.equal(await fs.readFile(path.join(to, "Bookmarks"), "utf8"), "test-only");
});

test("an account sync carries Google only when the request asks for it, and warns", mac, async t => {
  const { manager } = await fixture(t);
  manager.customExportExtensionCookies = async () => [...googleCookies, ...otherCookies];
  const request = { sourceProfileId: source.id, targetProfileId: target.id };
  for (const includeGoogleLogin of [false, undefined, "true", 1]) {
    await manager.syncAccount({ ...request, includeGoogleLogin });
    assert.deepEqual(names(await staged(manager)), names(otherCookies), String(includeGoogleLogin));
  }
  const outcome = await manager.syncAccount({ ...request, includeGoogleLogin: true });
  assert.deepEqual(names(await staged(manager)), names([...googleCookies, ...otherCookies]));
  assert.deepEqual(outcome.loginNotice, googleLoginIncluded(loginProgress(false)));
  assert.equal(outcome.loginNotice.googleIncluded, true);
  assert.equal(outcome.loginNotice.googleSkipped, undefined);
  assert.match(outcome.loginNotice.message, /暂存.*已按你的选择带上 Google 账号的登录.*可能因此被登出/);
});

test("asking for Google when the source has none reports nothing about Google", mac, async t => {
  const { manager } = await fixture(t);
  manager.customExportExtensionCookies = async () => otherCookies;
  const outcome = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id, includeGoogleLogin: true });
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  assert.deepEqual(outcome.loginNotice, loginProgress(false));
});

test("a sync whose source has nothing but Google says Google was left out instead of reporting plain success", mac, async t => {
  const { manager, destination } = await fixture(t);
  Object.assign(destination, { running: true, cdpPort: 12345 });
  manager.inspectAccountSyncDiff = async () => ({ items: [] });
  manager.customExportExtensionCookies = async () => googleCookies;
  manager.injectCookiesOverCdp = async () => { throw Error("nothing should be applied"); };
  const { loginNotice } = await manager.syncAccount({ sourceProfileId: source.id, targetProfileId: target.id });
  assert.equal(loginNotice.status, "not_transferred");
  assert.equal(loginNotice.googleSkipped, true);
  assert.match(loginNotice.message, /^Google 账号的登录没有带过去：同步默认不带 Google 登录/);
  assert.doesNotMatch(loginNotice.message, /扩展没有返回/);
});

test("a clone never carries Google, even if the request asks for it", mac, async t => {
  const { manager } = await fixture(t);
  manager.customExportExtensionCookies = async () => [...googleCookies, ...otherCookies];
  const outcome = await manager.syncAccount(
    { sourceProfileId: source.id, targetProfileId: target.id, includeGoogleLogin: true }, ...fromClone);
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  assert.deepEqual(outcome.loginNotice, googleLoginSkipped(loginProgress(false)));
  assert.match(outcome.loginNotice.message, /克隆不带 Google 登录/);
});

test("a sync between managed profiles also excludes Google cookies by default unless requested", mac, async t => {
  const { manager } = await fixture(t);
  const managed = { id: "isolated:Other", source: "isolated", name: "Managed", running: true, cdpPort: 23456 };
  manager.getState = async () => ({ profiles: [managed, { ...target }] });
  manager.resolveAccountSyncLocation = (resolve => async profile =>
    resolve(profile.id === managed.id ? source : profile))(manager.resolveAccountSyncLocation);
  manager.customExportCdpCookies = async () => [...googleCookies, ...otherCookies];
  const outcomeDefault = await manager.syncAccount({ sourceProfileId: managed.id, targetProfileId: target.id });
  assert.deepEqual(names(await staged(manager)), names(otherCookies));
  assert.equal(outcomeDefault.loginNotice, undefined);
  const outcomeIncluded = await manager.syncAccount({ sourceProfileId: managed.id, targetProfileId: target.id, includeGoogleLogin: true });
  assert.deepEqual(names(await staged(manager)), names([...googleCookies, ...otherCookies]));
  assert.equal(outcomeIncluded.loginNotice, undefined);
});

test("the Google wording says the risk is possible and unverified, never proven", () => {
  for (const text of [googleSyncDefault, googleSyncOptIn]) {
    assert.match(text, /可能让来源资料的 Google 被登出/);
    assert.match(text, /推断，没有用真实账号验证过/);
    assert.doesNotMatch(text, /已证实|已验证|一定会|必然/);
  }
  assert.match(googleSyncDefault, /同步默认不带 Google 账号的登录.*其他网站照旧同步/);
  const skipped = googleLoginSkipped(loginProgress(true), "sync");
  assert.match(skipped.message, /尚未验证.*同步默认不带 Google 登录.*在目标里单独登录 Google/);
  assert.notEqual(skipped.message, googleLoginSkipped(loginProgress(true)).message);
  const failure = loginFailure("disconnected");
  assert.deepEqual(googleLoginSkipped(failure, "sync"), failure);
  assert.deepEqual(googleLoginIncluded(failure), failure);
});

test("the Google notice only extends an outcome where login data moved", () => {
  const failure = loginFailure("disconnected");
  assert.deepEqual(googleLoginSkipped(failure), failure);
  assert.match(loginSummary([googleLoginSkipped(loginProgress(true)), failure]), /Google 账号的登录没有带过去.*登录没有带过去：来源资料的扩展未连接/);
});
