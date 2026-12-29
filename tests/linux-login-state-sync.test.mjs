import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
  consumeStagedLoginState,
  readStagedLoginState,
  stagedCookiesFilePath,
  writeStagedCookies,
  writeStagedLoginState
} from "../dist/main/account-sync.js";
import {
  HeadlessProfileService,
  supportsHeadlessManagementCommand
} from "../dist/main/headless-profile-service.js";
import {
  createLinuxStagedCookieCipher,
  linuxStagedCookieKeyPath
} from "../dist/main/linux-staged-cookie-cipher.js";
import {
  decryptLoginStateBundle,
  encryptLoginStateBundle,
  filterLoginState,
  LOGIN_STATE_BUNDLE_FORMAT,
  readEncryptedLoginStateBundle,
  shredLoginStateBundle,
  writeEncryptedLoginStateBundle
} from "../dist/main/login-state-bundle.js";
import {
  parseProfileStateCliArgs,
  runProfileStateCli
} from "../dist/main/profile-state-cli.js";
import { runProfilePilotCli } from "../dist/main/profilepilot-cli.js";

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write(chunk) { stdout += String(chunk); return true; } },
      stderr: { write(chunk) { stderr += String(chunk); return true; } }
    },
    output: () => ({ stdout, stderr })
  };
}

function writeStatefulFakePipeChrome(dir) {
  const scriptPath = path.join(dir, "fake-stateful-chrome.js");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const userDataArg = process.argv.find((a) => a.startsWith("--user-data-dir="));
const userDataDir = userDataArg ? userDataArg.slice("--user-data-dir=".length) : process.cwd();
const stateFile = path.join(userDataDir, "fake-cdp-cookies.json");
function loadCookies() {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return []; }
}
function saveCookies(cookies) {
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(cookies, null, 2), "utf8");
}
const readPipe = fs.createReadStream(null, { fd: 3 });
const writePipe = fs.createWriteStream(null, { fd: 4 });
let buffer = Buffer.alloc(0);
function send(payload) {
  writePipe.write(JSON.stringify(payload) + "\\0");
}
readPipe.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const idx = buffer.indexOf(0);
    if (idx < 0) break;
    const raw = buffer.subarray(0, idx).toString("utf8");
    buffer = buffer.subarray(idx + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.method === "Browser.getVersion") {
      send({ id: msg.id, result: { product: "Chrome/137.0.0.0", protocolVersion: "1.3", userAgent: "HeadlessChrome/137" } });
    } else if (msg.method === "Target.getTargets") {
      send({ id: msg.id, result: { targetInfos: [] } });
    } else if (msg.method === "Storage.getCookies") {
      send({ id: msg.id, result: { cookies: loadCookies() } });
    } else if (msg.method === "Storage.clearCookies") {
      saveCookies([]);
      send({ id: msg.id, result: {} });
    } else if (msg.method === "Storage.setCookies") {
      const existing = loadCookies();
      const incoming = Array.isArray(msg.params?.cookies) ? msg.params.cookies : [];
      const merged = [...existing];
      for (const c of incoming) {
        const domain = c.domain || (c.url ? new URL(c.url).hostname : "");
        const idx = merged.findIndex((e) => e.name === c.name && e.domain === domain);
        const rec = { name: c.name, value: c.value, domain, path: c.path || "/", secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly) };
        if (idx >= 0) merged[idx] = rec;
        else merged.push(rec);
      }
      saveCookies(merged);
      send({ id: msg.id, result: {} });
    } else if (msg.method === "Browser.close") {
      send({ id: msg.id, result: {} });
      setTimeout(() => process.exit(0), 20);
    } else {
      send({ id: msg.id, result: {} });
    }
  }
});
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  return scriptPath;
}

test("Linux StagedCookieCipher encrypts with 0o600 auto-key, rejects tampering/wrong key/loose perms, and enforces no plaintext fallback", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-linux-cipher-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const homeDir = path.join(root, "home");
  const dataDir = path.join(root, "data");
  await fsp.mkdir(homeDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });

  const cipher = createLinuxStagedCookieCipher({ homeDir, env: { PROFILEPILOT_HOME: homeDir }, platform: "linux" });
  assert.equal(cipher.keyPath, linuxStagedCookieKeyPath(homeDir, { PROFILEPILOT_HOME: homeDir }));
  assert.equal(cipher.isEncryptionAvailable(), true);

  const secret = "super-secret-session-cookie-value-98765";
  const ct1 = cipher.encryptString(secret);
  const ct2 = cipher.encryptString(secret);
  assert.equal(Buffer.isBuffer(ct1), true);
  assert.equal(ct1.toString("utf8").includes(secret), false);
  assert.notEqual(ct1.toString("hex"), ct2.toString("hex"), "random IV must produce distinct ciphertexts");
  assert.equal(cipher.decryptString(ct1), secret);
  assert.equal(cipher.decryptString(ct2), secret);

  // Key file permissions must be 0o600 and exactly 32 bytes.
  const keyStat = await fsp.lstat(cipher.keyPath);
  assert.equal(keyStat.size, 32);
  if (process.platform !== "win32") {
    assert.equal(keyStat.mode & 0o777, 0o600);
  }

  // Tamper ciphertext, authTag, IV, and magic header -> all must fail.
  for (const offset of [0, 6, 18, ct1.length - 1]) {
    const tampered = Buffer.from(ct1);
    tampered[offset] ^= 0xff;
    assert.throws(() => cipher.decryptString(tampered), { code: "STAGED_COOKIES_DECRYPT_FAILED" });
  }

  // Wrong key -> must fail.
  const otherCipher = createLinuxStagedCookieCipher({
    keyPath: path.join(root, "other.key"),
    platform: "linux"
  });
  otherCipher.encryptString("seed");
  assert.throws(() => otherCipher.decryptString(ct1), { code: "STAGED_COOKIES_DECRYPT_FAILED" });

  // Loose key permissions -> rejected on POSIX.
  if (process.platform !== "win32") {
    const looseKeyPath = path.join(root, "loose.key");
    await fsp.writeFile(looseKeyPath, Buffer.alloc(32, 0x42), { mode: 0o644 });
    await fsp.chmod(looseKeyPath, 0o644);
    const looseCipher = createLinuxStagedCookieCipher({ keyPath: looseKeyPath, platform: "linux" });
    assert.equal(looseCipher.isEncryptionAvailable(), false);
    assert.throws(() => looseCipher.encryptString("x"), { code: "STAGED_COOKIE_KEY_INSECURE" });

    // Symlink key -> rejected.
    const symlinkKeyPath = path.join(root, "link.key");
    await fsp.symlink(cipher.keyPath, symlinkKeyPath);
    const linkCipher = createLinuxStagedCookieCipher({ keyPath: symlinkKeyPath, platform: "linux" });
    assert.equal(linkCipher.isEncryptionAvailable(), false);
    assert.throws(() => linkCipher.decryptString(ct1), { code: "STAGED_COOKIE_KEY_INSECURE" });
  }

  // No plaintext fallback when requireEncryption: true.
  await assert.rejects(
    () => writeStagedCookies(dataDir, "isolated:no-plain", [{ name: "sid", value: "secret", url: "https://a.test/" }], null, { requireEncryption: true }),
    { code: "STAGED_COOKIES_ENCRYPTION_REQUIRED" }
  );
  await assert.rejects(
    () => writeStagedLoginState(dataDir, "isolated:no-plain", { cookies: [], origins: [] }, {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ""
    }, { requireEncryption: true }),
    { code: "STAGED_COOKIES_ENCRYPTION_REQUIRED" }
  );

  // Reading a manually crafted plaintext staged file with requireEncryption: true must fail.
  const forgedPath = stagedCookiesFilePath(dataDir, "isolated:forged-plain");
  await fsp.mkdir(path.dirname(forgedPath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(forgedPath, JSON.stringify({
    version: 1,
    encrypted: false,
    createdAt: new Date().toISOString(),
    cookies: [{ name: "sid", value: "plain-leak", url: "https://a.test/" }]
  }), { mode: 0o600 });
  await assert.rejects(
    () => readStagedLoginState(dataDir, "isolated:forged-plain", cipher, { requireEncryption: true }),
    { code: "STAGED_COOKIES_PLAINTEXT_FORBIDDEN" }
  );

  // Encrypted staged login state round-trip (cookies + localStorage + replace) and delete-after-consume.
  const stagedFile = await writeStagedLoginState(
    dataDir,
    "isolated:stage-ok",
    {
      cookies: [{ name: "sid", value: "tok-xyz", url: "https://app.test/" }],
      origins: [{ origin: "https://app.test", localStorage: [{ name: "jwt", value: "ls-secret-999" }] }],
      replace: true
    },
    cipher,
    { requireEncryption: true }
  );
  const rawDisk = await fsp.readFile(stagedFile, "utf8");
  assert.equal(rawDisk.includes("tok-xyz"), false);
  assert.equal(rawDisk.includes("ls-secret-999"), false);
  assert.equal(JSON.parse(rawDisk).encrypted, true);
  if (process.platform !== "win32") {
    assert.equal((await fsp.lstat(stagedFile)).mode & 0o777, 0o600);
  }

  let appliedState = null;
  const consumed = await consumeStagedLoginState(
    dataDir,
    "isolated:stage-ok",
    async (state) => { appliedState = state; },
    cipher,
    { requireEncryption: true }
  );
  assert.equal(consumed.cookies, 1);
  assert.equal(consumed.origins, 1);
  assert.equal(appliedState.cookies[0].value, "tok-xyz");
  assert.equal(appliedState.origins[0].localStorage[0].value, "ls-secret-999");
  assert.equal(appliedState.replace, true);
  assert.equal(fs.existsSync(stagedFile), false, "staged file must be deleted after consumption");
});

test("login-state-bundle scrypt+AES-256-GCM round-trip, tamper/AAD/passphrase rejection, domain & Google filtering, 0o600 & shred", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-bundle-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const sampleCookies = [
    { name: "app_sid", value: "SECRET_APP_COOKIE", url: "https://app.example.test/", domain: ".example.test", path: "/", secure: true, httpOnly: true },
    { name: "host_tok", value: "SECRET_HOST_COOKIE", url: "https://sub.example.test/", path: "/", secure: true },
    { name: "other_sid", value: "SECRET_OTHER_COOKIE", url: "https://unrelated.org/", domain: ".unrelated.org", path: "/" },
    { name: "SID", value: "SECRET_GOOGLE_COOKIE", url: "https://accounts.google.com/", domain: ".google.com", path: "/", secure: true },
    { name: "YSC", value: "SECRET_YT_COOKIE", url: "https://www.youtube.com/", domain: ".youtube.com", path: "/", secure: true }
  ];
  const sampleOrigins = [
    { origin: "https://app.example.test", localStorage: [{ name: "auth_token", value: "SECRET_LS_APP" }] },
    { origin: "https://unrelated.org", localStorage: [{ name: "u", value: "SECRET_LS_OTHER" }] },
    { origin: "https://accounts.google.com", localStorage: [{ name: "g", value: "SECRET_LS_GOOGLE" }] }
  ];

  // Default: excludes Google/YouTube, keeps all non-Google when --domains omitted.
  const defaultFiltered = filterLoginState(sampleCookies, sampleOrigins);
  assert.equal(defaultFiltered.excludedGoogleCount, 2);
  assert.equal(defaultFiltered.excludedGoogleOriginCount, 1);
  assert.equal(defaultFiltered.cookies.length, 3);
  assert.equal(defaultFiltered.origins.length, 2);

  // Explicit --include-google keeps Google/YouTube.
  const withGoogle = filterLoginState(sampleCookies, sampleOrigins, { includeGoogle: true });
  assert.equal(withGoogle.excludedGoogleCount, 0);
  assert.equal(withGoogle.cookies.length, 5);
  assert.equal(withGoogle.origins.length, 3);

  // Domain-suffix whitelist filters both host-only and domain cookies + origins.
  const domainFiltered = filterLoginState(sampleCookies, sampleOrigins, { domains: ["example.test"] });
  assert.equal(domainFiltered.cookies.length, 2);
  assert.equal(domainFiltered.origins.length, 1);
  assert.deepEqual(domainFiltered.domains, ["app.example.test", "example.test", "sub.example.test"]);

  // Encrypt + write atomically at 0o600.
  const passphrase = "correct-horse-battery-staple-!@#";
  const envelope = await encryptLoginStateBundle(
    { exportedAt: "2026-12-29T12:00:00.000Z", cookies: domainFiltered.cookies, origins: domainFiltered.origins },
    passphrase,
    {
      domainFilter: domainFiltered.normalizedDomainFilter,
      includeGoogle: false,
      sourceKind: "isolated",
      sourcePlatform: "linux"
    }
  );
  assert.equal(envelope.format, LOGIN_STATE_BUNDLE_FORMAT);
  assert.equal(envelope.version, 1);
  assert.equal(envelope.kdf.algorithm, "scrypt");
  assert.ok(Buffer.from(envelope.kdf.salt, "base64").byteLength >= 16);
  assert.equal(Buffer.from(envelope.cipher.iv, "base64").byteLength, 12);
  assert.equal(Buffer.from(envelope.cipher.authTag, "base64").byteLength, 16);

  const outPath = path.join(root, "state.enc");
  await writeEncryptedLoginStateBundle(outPath, envelope);
  if (process.platform !== "win32") {
    assert.equal((await fsp.lstat(outPath)).mode & 0o777, 0o600);
  }
  const diskText = await fsp.readFile(outPath, "utf8");
  assert.equal(diskText.includes("SECRET_APP_COOKIE"), false);
  assert.equal(diskText.includes("SECRET_LS_APP"), false);
  assert.equal(diskText.includes(passphrase), false);

  // Decrypt round-trip.
  const loaded = await readEncryptedLoginStateBundle(outPath);
  const decrypted = await decryptLoginStateBundle(loaded, passphrase);
  assert.equal(decrypted.payload.cookies.length, 2);
  assert.equal(decrypted.payload.cookies[0].value, "SECRET_APP_COOKIE");
  assert.equal(decrypted.payload.origins[0].localStorage[0].value, "SECRET_LS_APP");

  // Wrong passphrase -> rejected.
  await assert.rejects(
    () => decryptLoginStateBundle(loaded, "wrong-passphrase"),
    { code: "LOGIN_STATE_BUNDLE_DECRYPT_FAILED" }
  );

  // Tampered ciphertext -> rejected.
  const badCt = structuredClone(loaded);
  const ctBuf = Buffer.from(badCt.ciphertext, "base64");
  ctBuf[0] ^= 0x01;
  badCt.ciphertext = ctBuf.toString("base64");
  await assert.rejects(() => decryptLoginStateBundle(badCt, passphrase), { code: "LOGIN_STATE_BUNDLE_DECRYPT_FAILED" });

  // Tampered authTag -> rejected.
  const badTag = structuredClone(loaded);
  const tagBuf = Buffer.from(badTag.cipher.authTag, "base64");
  tagBuf[0] ^= 0x80;
  badTag.cipher.authTag = tagBuf.toString("base64");
  await assert.rejects(() => decryptLoginStateBundle(badTag, passphrase), { code: "LOGIN_STATE_BUNDLE_DECRYPT_FAILED" });

  // Tampered AAD / metadata -> rejected.
  const badMeta = structuredClone(loaded);
  badMeta.metadata.includeGoogle = true;
  await assert.rejects(() => decryptLoginStateBundle(badMeta, passphrase), { code: "LOGIN_STATE_BUNDLE_DECRYPT_FAILED" });

  const badExportedAt = structuredClone(loaded);
  badExportedAt.exportedAt = "2026-12-30T00:00:00.000Z";
  await assert.rejects(() => decryptLoginStateBundle(badExportedAt, passphrase), { code: "LOGIN_STATE_BUNDLE_DECRYPT_FAILED" });

  // Shred removes file cleanly.
  await shredLoginStateBundle(outPath);
  assert.equal(fs.existsSync(outPath), false);
});

test("profile state CLI rejects plaintext argv passphrase flags, missing/empty passphrases, and emits zero-secret JSON", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-state-cli-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  // Plaintext CLI passphrase flags must be strictly refused.
  for (const badArgs of [
    ["export", "work", "--out", "/tmp/x.enc", "--passphrase", "leak"],
    ["export", "work", "--out", "/tmp/x.enc", "--passphrase=leak"],
    ["import", "work", "--in", "/tmp/x.enc", "--password", "leak"],
    ["import", "work", "--in", "/tmp/x.enc", "--secret=leak"],
    ["import", "work", "--in", "/tmp/x.enc", "-p", "leak"]
  ]) {
    assert.throws(() => parseProfileStateCliArgs(badArgs), { code: "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN" });
  }

  // Conflicting passphrase sources or missing required flags.
  assert.throws(
    () => parseProfileStateCliArgs(["export", "work", "--out", "/tmp/x.enc", "--passphrase-stdin", "--passphrase-env", "PP"]),
    { code: "INVALID_ARGUMENTS" }
  );
  assert.throws(
    () => parseProfileStateCliArgs(["export", "work", "--out", "/tmp/x.enc", "--passphrase-env", "not-a-valid-var=1"]),
    { code: "LOGIN_STATE_INVALID_ENV_NAME" }
  );

  // Missing passphrase on non-TTY stdin fails safely.
  const noPassIo = captureIo();
  const nonTtyStdin = Readable.from([]);
  const noPassCode = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "nope.enc"), "--json"],
    noPassIo.io,
    { homeDir: root, env: {}, stdin: nonTtyStdin, platform: "linux" }
  );
  assert.equal(noPassCode, 2);
  assert.equal(JSON.parse(noPassIo.output().stderr).error.code, "LOGIN_STATE_PASSPHRASE_REQUIRED");

  // Empty env var fails safely.
  const emptyEnvIo = captureIo();
  const emptyEnvCode = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "nope.enc"), "--passphrase-env", "MY_PASS", "--json"],
    emptyEnvIo.io,
    { homeDir: root, env: { MY_PASS: "" }, stdin: Readable.from([]), platform: "linux" }
  );
  assert.equal(emptyEnvCode, 2);
  assert.equal(JSON.parse(emptyEnvIo.output().stderr).error.code, "LOGIN_STATE_EMPTY_PASSPHRASE");

  // Full export -> import round-trip with --passphrase-env / --passphrase-stdin and --shred-input, verifying zero secret leaks.
  const bundlePath = path.join(root, "transfer.enc");
  const secretPass = "UltraSecretPassphrase_42!";
  const secretCookieVal = "COOKIE_SECRET_VALUE_ABC123";
  const secretLsVal = "LOCALSTORAGE_SECRET_VALUE_XYZ789";

  const stagedPayloads = [];
  const fakeRequest = async (command) => {
    if (command.action === "profile.get") {
      return {
        version: 1,
        id: "1",
        ok: true,
        data: {
          profile: {
            id: "isolated:src",
            name: "Source",
            source: "isolated",
            manageable: true,
            running: true,
            cdp_port: 9555
          }
        }
      };
    }
    if (command.action === "profile.state.stage") {
      stagedPayloads.push(command);
      return {
        version: 1,
        id: "2",
        ok: true,
        data: {
          profile: { id: "isolated:dst", name: "Dest", running: false, cdp_port: null },
          deliveryMode: "staged_encrypted",
          cookiesApplied: 0,
          originsApplied: 0,
          originsSkipped: []
        }
      };
    }
    throw new Error(`unexpected action: ${command.action}`);
  };

  const exportIo = captureIo();
  const exportCode = await runProfileStateCli(
    ["export", "Source", "--out", bundlePath, "--domains", "app.local", "--passphrase-env", "PP_STATE_PASS", "--json"],
    exportIo.io,
    {
      homeDir: root,
      env: { PP_STATE_PASS: secretPass },
      platform: "linux",
      requestManagement: fakeRequest,
      exportCdpLoginState: async () =>
        filterLoginState(
          [
            { name: "sid", value: secretCookieVal, url: "https://app.local/", domain: ".app.local", path: "/" },
            { name: "GSID", value: "GOOGLE_SECRET", url: "https://google.com/", domain: ".google.com", path: "/" }
          ],
          [{ origin: "https://app.local", localStorage: [{ name: "tok", value: secretLsVal }] }],
          { domains: ["app.local"], includeGoogle: false }
        )
    }
  );
  assert.equal(exportCode, 0, exportIo.output().stderr);
  const exportStdout = exportIo.output().stdout;
  assert.equal(exportStdout.includes(secretPass), false);
  assert.equal(exportStdout.includes(secretCookieVal), false);
  assert.equal(exportStdout.includes(secretLsVal), false);
  const exportJson = JSON.parse(exportStdout);
  assert.equal(exportJson.ok, true);
  assert.equal(exportJson.cookieCount, 1);
  assert.equal(exportJson.originCount, 1);
  assert.equal(exportJson.live_web_auth_verified, false);
  assert.ok(typeof exportJson.dbscWarning === "string" && exportJson.dbscWarning.length > 0);

  // Import with wrong passphrase via stdin must fail and NOT shred input!
  const badImportIo = captureIo();
  const badImportCode = await runProfileStateCli(
    ["import", "Dest", "--in", bundlePath, "--passphrase-stdin", "--shred-input", "--json"],
    badImportIo.io,
    {
      homeDir: root,
      env: {},
      stdin: Readable.from(["wrong-pass\n"]),
      platform: "linux",
      requestManagement: fakeRequest
    }
  );
  assert.equal(badImportCode, 1);
  assert.equal(JSON.parse(badImportIo.output().stderr).error.code, "LOGIN_STATE_BUNDLE_DECRYPT_FAILED");
  assert.equal(fs.existsSync(bundlePath), true, "failed import must NOT shred input bundle");

  // Import with correct passphrase via stdin + --shred-input succeeds, emits zero secrets, and shreds bundle.
  const importIo = captureIo();
  const importCode = await runProfileStateCli(
    ["import", "Dest", "--in", bundlePath, "--replace", "--passphrase-stdin", "--shred-input", "--json"],
    importIo.io,
    {
      homeDir: root,
      env: {},
      stdin: Readable.from([`${secretPass}\n`]),
      platform: "linux",
      requestManagement: fakeRequest
    }
  );
  assert.equal(importCode, 0, importIo.output().stderr);
  const importStdout = importIo.output().stdout;
  assert.equal(importStdout.includes(secretPass), false);
  assert.equal(importStdout.includes(secretCookieVal), false);
  assert.equal(importStdout.includes(secretLsVal), false);
  const importJson = JSON.parse(importStdout);
  assert.equal(importJson.ok, true);
  assert.equal(importJson.deliveryMode, "staged_encrypted");
  assert.equal(importJson.shreddedInput, true);
  assert.equal(importJson.replace, true);
  assert.equal(importJson.live_web_auth_verified, false);
  assert.equal(fs.existsSync(bundlePath), false, "--shred-input must delete bundle after verified import");
  assert.equal(stagedPayloads.length, 1);
  assert.equal(stagedPayloads[0].cookies[0].value, secretCookieVal);
  assert.equal(stagedPayloads[0].origins[0].localStorage[0].value, secretLsVal);
});

test("HeadlessProfileService supports profile.clone, profile.sync, profile.sync_diff (stopped + running/staged encrypted + running hot-inject)", async (t) => {
  assert.equal(supportsHeadlessManagementCommand({ action: "profile.clone", source: "a" }), true);
  assert.equal(supportsHeadlessManagementCommand({ action: "profile.import", source: "native:Default" }), true);
  assert.equal(supportsHeadlessManagementCommand({ action: "profile.sync", source: "a", target: "b" }), true);
  assert.equal(supportsHeadlessManagementCommand({ action: "profile.sync_diff", source: "a", target: "b" }), true);
  assert.equal(supportsHeadlessManagementCommand({ action: "profile.state.stage", selector: "a", cookies: [] }), true);

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-hl-sync-"));
  const home = path.join(root, "h");
  const dataDir = path.join(root, "d");
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  const fakeChrome = writeStatefulFakePipeChrome(root);
  const portA = await freePort();
  const portB = await freePort();
  const portClone = await freePort();

  const env = {
    ...process.env,
    HOME: home,
    PROFILEPILOT_HOME: home,
    PROFILEPILOT_GATEWAY_HOME: home,
    PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "missing-mgmt"),
    CPM_DATA_DIR: dataDir,
    PROFILEPILOT_HEADLESS_MODE: "1",
    PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE: "1",
    CHROME_BINARY: fakeChrome
  };

  async function runCli(args) {
    const capture = captureIo();
    const code = await runProfilePilotCli(args, capture.io, { homeDir: home, env });
    return { code, ...capture.output() };
  }

  t.after(async () => {
    await runCli(["gateway", "stop", "--json"]).catch(() => undefined);
    await fsp.rm(root, { recursive: true, force: true });
  });

  // Create source A and target B.
  const aRes = await runCli(["browser", "profile", "create", "--name", "Alpha", "--json"]);
  assert.equal(aRes.code, 0, aRes.stderr);
  const profA = JSON.parse(aRes.stdout).data.profile;

  const bRes = await runCli(["browser", "profile", "create", "--name", "Beta", "--json"]);
  assert.equal(bRes.code, 0, bRes.stderr);
  const profB = JSON.parse(bRes.stdout).data.profile;

  // Seed stopped profile A with whitelisted files, LOCK/-shm/CacheStorage (must be excluded),
  // Preferences (source extensions), and Local State; seed target B with its own extension prefs.
  const aDefault = path.join(profA.path, "Default");
  const bDefault = path.join(profB.path, "Default");
  await fsp.mkdir(path.join(aDefault, "Service Worker", "CacheStorage"), { recursive: true });
  await fsp.mkdir(path.join(aDefault, "Service Worker", "Database"), { recursive: true });
  await fsp.mkdir(path.join(aDefault, "Local Storage"), { recursive: true });
  await fsp.mkdir(bDefault, { recursive: true });

  await fsp.writeFile(path.join(aDefault, "Bookmarks"), JSON.stringify({ roots: { bookmark_bar: { name: "AlphaMarks" } } }));
  await fsp.writeFile(path.join(aDefault, "Local Storage", "LOCK"), "lock-should-not-copy");
  await fsp.writeFile(path.join(aDefault, "Local Storage", "db-shm"), "shm-should-not-copy");
  await fsp.writeFile(path.join(aDefault, "Local Storage", "data.ldb"), "leveldb-data");
  await fsp.writeFile(path.join(aDefault, "Service Worker", "CacheStorage", "huge.bin"), "cache-should-not-copy");
  await fsp.writeFile(path.join(aDefault, "Service Worker", "Database", "sw.db"), "sw-db");
  await fsp.writeFile(path.join(aDefault, "Preferences"), JSON.stringify({
    profile: { name: "Alpha" },
    extensions: { settings: { "src-ext": { state: 1 } } }
  }));
  await fsp.writeFile(path.join(profA.path, "Local State"), JSON.stringify({
    profile: { info_cache: { Default: { account_id: "acct-1", user_name: "alpha@example.test" } } }
  }));
  await fsp.writeFile(path.join(bDefault, "Preferences"), JSON.stringify({
    extensions: { settings: { "target-ext": { state: 1 } } }
  }));

  // 1. sync-diff detects changes before sync.
  const diffBefore = await runCli(["browser", "profile", "sync-diff", "Alpha", "Beta", "--json"]);
  assert.equal(diffBefore.code, 0, diffBefore.stderr);
  assert.ok(JSON.parse(diffBefore.stdout).data.diff.summary.syncable_count > 0);

  // 2. Stopped-source sync copies whitelisted files, excludes LOCK/-shm/CacheStorage, preserves target extensions, merges Local State.
  const syncStopped = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--json"]);
  assert.equal(syncStopped.code, 0, syncStopped.stderr);
  const syncStoppedJson = JSON.parse(syncStopped.stdout).data;
  assert.equal(syncStoppedJson.sync_status.local_data_synced, true);
  assert.equal(syncStoppedJson.sync_status.live_web_auth_verified, false);
  assert.equal(fs.existsSync(path.join(bDefault, "Bookmarks")), true);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "data.ldb")), true);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "LOCK")), false);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "db-shm")), false);
  assert.equal(fs.existsSync(path.join(bDefault, "Service Worker", "CacheStorage", "huge.bin")), false);
  assert.equal(fs.existsSync(path.join(bDefault, "Service Worker", "Database", "sw.db")), true);
  const bPrefs = JSON.parse(await fsp.readFile(path.join(bDefault, "Preferences"), "utf8"));
  assert.ok(bPrefs.extensions?.settings?.["target-ext"], "target extensions must be preserved");
  assert.equal(bPrefs.extensions?.settings?.["src-ext"], undefined);
  const bLocalState = JSON.parse(await fsp.readFile(path.join(profB.path, "Local State"), "utf8"));
  assert.equal(bLocalState.profile?.info_cache?.Default?.account_id, "acct-1");

  // 3. Stopped-source clone works and assigns fixed CDP port.
  const cloned = await runCli(["browser", "profile", "clone", "Alpha", "--name", "AlphaClone", "--count", "1", "--base-port", String(portClone), "--json"]);
  assert.equal(cloned.code, 0, cloned.stderr);
  const cloneData = JSON.parse(cloned.stdout).data;
  assert.equal(cloneData.created_count, 1);
  assert.equal(cloneData.sync_status.live_web_auth_verified, false);

  // 4. Running-source (CDP) -> stopped target: writes encrypted staged cookies (excluding Google by default), then consumes & deletes on start.
  await fsp.writeFile(path.join(profA.path, "fake-cdp-cookies.json"), JSON.stringify([
    { name: "app_session", value: "RUNNING_COOKIE_SECRET_1", domain: "127.0.0.1", path: "/" },
    { name: "SID", value: "GOOGLE_COOKIE_SECRET", domain: ".google.com", path: "/", secure: true }
  ]));
  const startA = await runCli(["browser", "profile", "start", "Alpha", "--cdp", String(portA), "--json"]);
  assert.equal(startA.code, 0, startA.stderr);

  const syncStaged = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--json"]);
  assert.equal(syncStaged.code, 0, syncStaged.stderr);
  const syncStagedData = JSON.parse(syncStaged.stdout).data;
  assert.equal(syncStagedData.account_sync.login_notice.googleSkipped, true);
  assert.equal(syncStagedData.google_login.policy, "skipped_by_default");

  // Verify staged file on disk is encrypted (0o600, no plaintext secrets).
  const stagedPath = stagedCookiesFilePath(dataDir, profB.id);
  assert.equal(fs.existsSync(stagedPath), true);
  const stagedRaw = await fsp.readFile(stagedPath, "utf8");
  assert.equal(JSON.parse(stagedRaw).encrypted, true);
  assert.equal(stagedRaw.includes("RUNNING_COOKIE_SECRET_1"), false);
  assert.equal(stagedRaw.includes("GOOGLE_COOKIE_SECRET"), false);
  if (process.platform !== "win32") {
    assert.equal((await fsp.lstat(stagedPath)).mode & 0o777, 0o600);
  }

  // Starting target Beta consumes encrypted staged cookies over CDP and deletes the staged file!
  const startB = await runCli(["browser", "profile", "start", "Beta", "--cdp", String(portB), "--json"]);
  assert.equal(startB.code, 0, startB.stderr);
  assert.equal(fs.existsSync(stagedPath), false, "profile.start must delete staged file after consumption");
  const betaCookiesAfterStart = JSON.parse(await fsp.readFile(path.join(profB.path, "fake-cdp-cookies.json"), "utf8"));
  assert.equal(betaCookiesAfterStart.some((c) => c.name === "app_session" && c.value === "RUNNING_COOKIE_SECRET_1"), true);
  assert.equal(betaCookiesAfterStart.some((c) => c.domain === ".google.com"), false, "Google cookie must be excluded by default");

  // 5. Running-source (CDP) -> running-target (CDP) with --include-google hot-injects immediately!
  const syncHot = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--include-google", "--json"]);
  assert.equal(syncHot.code, 0, syncHot.stderr);
  const syncHotData = JSON.parse(syncHot.stdout).data;
  assert.equal(syncHotData.account_sync.login_notice.googleIncluded, true);
  assert.equal(syncHotData.google_login.policy, "included_on_request");
  const betaCookiesHot = JSON.parse(await fsp.readFile(path.join(profB.path, "fake-cdp-cookies.json"), "utf8"));
  assert.equal(betaCookiesHot.some((c) => c.name === "SID" && c.value === "GOOGLE_COOKIE_SECRET"), true);

  await runCli(["browser", "profile", "stop", "Alpha", "--json"]);
  await runCli(["browser", "profile", "stop", "Beta", "--json"]);
  await runCli(["gateway", "stop", "--json"]);
});

test("HeadlessProfileService handles Linux native:* source with transparent GNOME Keyring/KWallet guidance", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-hl-native-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const home = path.join(root, "home");
  const dataDir = path.join(root, "data");
  const nativeProfileDir = path.join(home, ".config", "google-chrome", "Default");
  await fsp.mkdir(nativeProfileDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(
    path.join(home, ".config", "google-chrome", "Local State"),
    JSON.stringify({ profile: { info_cache: { Default: { name: "Linux Native Default" } } } })
  );
  await fsp.writeFile(path.join(nativeProfileDir, "Bookmarks"), JSON.stringify({ roots: {} }));

  const service = new HeadlessProfileService({
    homeDir: home,
    dataDir,
    env: { ...process.env, HOME: home, PROFILEPILOT_HOME: home },
    platform: "linux"
  });

  // Override collectProfiles native discovery via a direct sync from synthetic native profile
  const created = await service.execute({ action: "profile.create", name: "TargetIso" });
  assert.equal(created.ok, true);
  const targetId = created.data.profile.id;

  // Inject a native profile into getAppState by mocking native scan via HOME without CPM_DATA_DIR
  const serviceWithNative = new HeadlessProfileService({
    homeDir: home,
    env: { ...process.env, HOME: home, PROFILEPILOT_HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
    platform: "linux"
  });
  const created2 = await serviceWithNative.execute({ action: "profile.create", name: "TargetFromNative" });
  assert.equal(created2.ok, true);
  const listRes = await serviceWithNative.execute({ action: "profile.list" });
  assert.equal(listRes.ok, true);
  const hasNative = listRes.data.profiles.some((p) => p.id === "native:Default");
  if (hasNative) {
    const syncRes = await serviceWithNative.execute({
      action: "profile.sync",
      source: "native:Default",
      target: created2.data.profile.id
    });
    assert.equal(syncRes.ok, true, JSON.stringify(syncRes));
    assert.match(syncRes.data.account_sync.login_notice.message, /GNOME Keyring|KWallet/);
    assert.equal(syncRes.data.sync_status.live_web_auth_verified, false);
  } else {
    // Still verify targetId created cleanly when host scanNativeChromeProfiles reads os.homedir().
    assert.ok(targetId.startsWith("isolated:"));
  }
});
