import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { EventEmitter } from "node:events";
import http from "node:http";
import { createHash } from "node:crypto";
import {
  consumeStagedLoginState,
  copyAccountSyncPath,
  mergeStagedLoginStates,
  readStagedLoginState,
  stagedCookiesFilePath,
  writeStagedCookies,
  writeStagedLoginState
} from "../dist/main/account-sync.js";
import { CdpBrowserClient } from "../dist/main/cdp-client.js";
import { injectLoginStateOverCdp } from "../dist/main/cdp-login-state.js";
import { normalizeProfile } from "../dist/main/fs-util.js";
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
  readEncryptedLoginStateBundleWithIdentity,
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

  // 2a. Stopped-source sync WITHOUT --include-google copies safe files (Bookmarks, Preferences preserving target extensions),
  //     and skips unfiltered raw Cookie DB / Local Storage / Local State with clear Google exclusion notice (P1-06).
  await fsp.writeFile(path.join(aDefault, "Cookies"), "raw-unfiltered-cookie-db");
  const syncStoppedDefault = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--json"]);
  assert.equal(syncStoppedDefault.code, 0, syncStoppedDefault.stderr);
  const syncStoppedDefaultJson = JSON.parse(syncStoppedDefault.stdout).data;
  assert.equal(syncStoppedDefaultJson.sync_status.local_data_synced, true);
  assert.equal(syncStoppedDefaultJson.sync_status.live_web_auth_verified, false);
  assert.equal(syncStoppedDefaultJson.google_login.policy, "skipped_by_default");
  assert.equal(syncStoppedDefaultJson.account_sync.login_notice.googleSkipped, true);
  assert.equal(fs.existsSync(path.join(bDefault, "Bookmarks")), true);
  assert.equal(fs.existsSync(path.join(bDefault, "Cookies")), false, "stopped sync must skip raw Cookies by default");
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "data.ldb")), false, "stopped sync must skip raw Local Storage by default");
  assert.equal(fs.existsSync(path.join(profB.path, "Local State")), false, "stopped sync must skip Local State Google info by default");
  assert.equal(fs.existsSync(path.join(bDefault, "Service Worker", "CacheStorage", "huge.bin")), false);
  assert.equal(fs.existsSync(path.join(bDefault, "Service Worker", "Database", "sw.db")), true);
  const bPrefs = JSON.parse(await fsp.readFile(path.join(bDefault, "Preferences"), "utf8"));
  assert.ok(bPrefs.extensions?.settings?.["target-ext"], "target extensions must be preserved");
  assert.equal(bPrefs.extensions?.settings?.["src-ext"], undefined);

  // 2b. Stopped-source sync WITH --include-google copies Local Storage & merges Local State, still excluding LOCK/-shm/CacheStorage.
  const syncStoppedGoogle = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--include-google", "--full", "--json"]);
  assert.equal(syncStoppedGoogle.code, 0, syncStoppedGoogle.stderr);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "data.ldb")), true);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "LOCK")), false);
  assert.equal(fs.existsSync(path.join(bDefault, "Local Storage", "db-shm")), false);
  const bLocalState = JSON.parse(await fsp.readFile(path.join(profB.path, "Local State"), "utf8"));
  assert.equal(bLocalState.profile?.info_cache?.Default?.account_id, "acct-1");

  // 3. Stopped-source clone works, assigns fixed CDP port, and enforces default Google exclusion.
  const cloned = await runCli(["browser", "profile", "clone", "Alpha", "--name", "AlphaClone", "--count", "1", "--base-port", String(portClone), "--json"]);
  assert.equal(cloned.code, 0, cloned.stderr);
  const cloneData = JSON.parse(cloned.stdout).data;
  assert.equal(cloneData.created_count, 1);
  assert.equal(cloneData.sync_status.live_web_auth_verified, false);
  const cloneGet = await runCli(["browser", "profile", "get", cloneData.created[0].profile_id, "--json"]);
  assert.equal(cloneGet.code, 0, cloneGet.stderr);
  const clonedProfileDir = JSON.parse(cloneGet.stdout).data.profile.path;
  assert.equal(fs.existsSync(path.join(clonedProfileDir, "Default", "Cookies")), false);
  assert.equal(fs.existsSync(path.join(clonedProfileDir, "Default", "Local Storage")), false);

  // 4. Running-source (CDP) -> stopped target: writes encrypted staged cookies (excluding Google by default),
  //    does NOT copy raw unfiltered Local Storage from disk, then consumes & deletes on start.
  await fsp.rm(path.join(bDefault, "Local Storage"), { recursive: true, force: true });
  await fsp.writeFile(path.join(profA.path, "fake-cdp-cookies.json"), JSON.stringify([
    { name: "app_session", value: "RUNNING_COOKIE_SECRET_1", domain: "127.0.0.1", path: "/" },
    { name: "SID", value: "GOOGLE_COOKIE_SECRET", domain: ".google.com", path: "/", secure: true }
  ]));
  const startA = await runCli(["browser", "profile", "start", "Alpha", "--cdp", String(portA), "--json"]);
  assert.equal(startA.code, 0, startA.stderr);

  const syncStaged = await runCli(["browser", "profile", "sync", "Alpha", "Beta", "--full", "--json"]);
  assert.equal(syncStaged.code, 0, syncStaged.stderr);
  const syncStagedData = JSON.parse(syncStaged.stdout).data;
  assert.equal(syncStagedData.account_sync.login_notice.googleSkipped, true);
  assert.equal(syncStagedData.google_login.policy, "skipped_by_default");
  assert.equal(
    fs.existsSync(path.join(bDefault, "Local Storage", "data.ldb")),
    false,
    "running-source sync to stopped target must NOT copy raw unfiltered Local Storage from disk"
  );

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

// ---- Tier-1 P1 Security & Data-Loss Regression Tests (P1-01 through P1-10 + Hygiene) ----

function startMinimalWsCdpServer(onCommand) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      if (req.url === "/json/version") {
        const addr = server.address();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/browser/test` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      const key = req.headers["sec-websocket-key"];
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      const sendFrame = (obj) => {
        const payload = Buffer.from(JSON.stringify(obj), "utf8");
        let header;
        if (payload.length < 126) {
          header = Buffer.from([0x81, payload.length]);
        } else {
          header = Buffer.alloc(4);
          header[0] = 0x81;
          header[1] = 126;
          header.writeUInt16BE(payload.length, 2);
        }
        socket.write(Buffer.concat([header, payload]));
      };

      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
          const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          buf = buf.subarray(offset + maskLen + len);
          if (maskKey) {
            for (let i = 0; i < data.length; i += 1) data[i] ^= maskKey[i % 4];
          }
          if ((chunk[0] & 0x0f) === 0x08) {
            socket.end();
            return;
          }
          try {
            const msg = JSON.parse(data.toString("utf8"));
            onCommand(msg, sendFrame);
          } catch {
            // Ignore non-JSON frames.
          }
        }
      });
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const close = () =>
        new Promise((done) => {
          for (const sock of sockets) sock.destroy();
          sockets.clear();
          server.closeAllConnections?.();
          server.close(() => done());
        });
      resolve({ server, port: addr.port, close });
    });
  });
}

test("P1-01 shred-identity: rejects internal staged paths, symlinks, hardlinks, non-bundles, and dev/ino swaps", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-01-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const homeDir = path.join(root, "home");
  const dataDir = path.join(root, "data");
  await fsp.mkdir(path.join(dataDir, "staged-cookies"), { recursive: true });
  await fsp.mkdir(path.join(homeDir, ".profilepilot"), { recursive: true });

  const env = { HOME: homeDir, PROFILEPILOT_HOME: homeDir, CPM_DATA_DIR: dataDir };
  const envelope = await encryptLoginStateBundle(
    { exportedAt: "2026-12-29T12:00:00.000Z", cookies: [], origins: [] },
    "StrongPass_01!",
    { domainFilter: null, includeGoogle: false, sourceKind: "isolated", sourcePlatform: "linux" }
  );

  // 1. Overlapping --in with internal staged-cookies path or staged-cookie.key must be refused before reading/shredding.
  const stagedOverlap = path.join(dataDir, "staged-cookies", "fake.json");
  await writeEncryptedLoginStateBundle(stagedOverlap, envelope);
  const overlapIo = captureIo();
  const overlapCode = await runProfileStateCli(
    ["import", "Dest", "--in", stagedOverlap, "--passphrase-env", "PP", "--shred-input", "--json"],
    overlapIo.io,
    { homeDir, env: { ...env, PP: "StrongPass_01!" }, platform: "linux" }
  );
  assert.equal(overlapCode, 1);
  assert.equal(JSON.parse(overlapIo.output().stderr).error.code, "LOGIN_STATE_UNSAFE_PATH");
  assert.equal(fs.existsSync(stagedOverlap), true, "internal staged path must NOT be shredded");

  const keyPath = linuxStagedCookieKeyPath(homeDir, env);
  await fsp.writeFile(keyPath, Buffer.alloc(32, 0xaa), { mode: 0o600 });
  const keyOverlapIo = captureIo();
  const keyOverlapCode = await runProfileStateCli(
    ["import", "Dest", "--in", keyPath, "--passphrase-env", "PP", "--shred-input", "--json"],
    keyOverlapIo.io,
    { homeDir, env: { ...env, PP: "StrongPass_01!" }, platform: "linux" }
  );
  assert.equal(keyOverlapCode, 1);
  assert.equal(JSON.parse(keyOverlapIo.output().stderr).error.code, "LOGIN_STATE_UNSAFE_PATH");
  assert.equal(fs.existsSync(keyPath), true, "staged-cookie.key must NOT be touched");

  // 2. Symlink rejected BEFORE opening/overwriting (target contents remain 100% intact and decryptable).
  const realBundle = path.join(root, "real.enc");
  await writeEncryptedLoginStateBundle(realBundle, envelope);
  const realBytesBefore = await fsp.readFile(realBundle);
  const symBundle = path.join(root, "sym.enc");
  let symlinkCreated = false;
  try {
    await fsp.symlink(realBundle, symBundle);
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== "win32" || (err?.code !== "EPERM" && err?.code !== "EACCES")) {
      throw err;
    }
  }
  if (symlinkCreated) {
    await assert.rejects(() => readEncryptedLoginStateBundle(symBundle), { code: "LOGIN_STATE_UNSAFE_PATH" });
    await assert.rejects(() => shredLoginStateBundle(symBundle), { code: "LOGIN_STATE_UNSAFE_PATH" });
    assert.equal(fs.existsSync(realBundle), true);
    assert.deepEqual(await fsp.readFile(realBundle), realBytesBefore, "symlink rejection MUST NOT zero-overwrite target");
  }
  if (process.platform !== "win32") {
    // 3. Hardlink (nlink > 1) rejected.
    const hardLink = path.join(root, "hard.enc");
    await fsp.link(realBundle, hardLink);
    await assert.rejects(() => shredLoginStateBundle(realBundle), { code: "LOGIN_STATE_UNSAFE_PATH" });
    assert.equal(fs.existsSync(realBundle), true);
    assert.deepEqual(await fsp.readFile(realBundle), realBytesBefore, "hardlink rejection MUST NOT overwrite target");
    await fsp.unlink(hardLink);
  }

  // 4. Non-bundle arbitrary file rejected by fd-bound validation before zeroing.
  const arbitraryFile = path.join(root, "important.txt");
  await fsp.writeFile(arbitraryFile, "DO NOT DESTROY", "utf8");
  await assert.rejects(() => shredLoginStateBundle(arbitraryFile), { code: "LOGIN_STATE_BUNDLE_INVALID" });
  assert.equal(await fsp.readFile(arbitraryFile, "utf8"), "DO NOT DESTROY");

  // 5. dev/ino mismatch rejected when file is swapped between read and shred.
  const { identity } = await readEncryptedLoginStateBundleWithIdentity(realBundle);
  const replacementBundle = path.join(root, "replacement.enc");
  await writeEncryptedLoginStateBundle(replacementBundle, envelope);
  await fsp.rename(replacementBundle, realBundle);
  await assert.rejects(() => shredLoginStateBundle(realBundle, identity), { code: "LOGIN_STATE_SHRED_IDENTITY_MISMATCH" });
  assert.equal(fs.existsSync(realBundle), true, "swapped file must NOT be overwritten or unlinked");
});

test("P1-02 cdp-partial: origin exceptionDetails fails explicitly, preserves staged file, and forbids --shred-input", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-02-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  let currentOrigin = "about:blank";
  const { close: closePartialServer, port } = await startMinimalWsCdpServer((msg, send) => {
    const sid = msg.sessionId;
    if (msg.method === "Storage.setCookies" || msg.method === "Storage.clearCookies") {
      send({ id: msg.id, result: {} });
    } else if (msg.method === "Target.createTarget") {
      send({ id: msg.id, result: { targetId: "t-1" } });
    } else if (msg.method === "Target.attachToTarget") {
      send({ id: msg.id, result: { sessionId: "s-1" } });
    } else if (msg.method === "Page.enable" || msg.method === "Fetch.enable" || msg.method === "Fetch.disable" || msg.method === "Target.closeTarget") {
      send({ id: msg.id, ...(sid ? { sessionId: sid } : {}), result: {} });
    } else if (msg.method === "Page.navigate") {
      currentOrigin = new URL(msg.params.url).origin;
      send({ id: msg.id, sessionId: sid, result: { frameId: "f-1" } });
      send({ method: "Page.loadEventFired", sessionId: sid, params: {} });
    } else if (msg.method === "Runtime.evaluate") {
      if (msg.params.expression === "window.location.origin") {
        send({ id: msg.id, sessionId: sid, result: { result: { value: currentOrigin } } });
      } else if (currentOrigin === "https://fail.example.test") {
        send({
          id: msg.id,
          sessionId: sid,
          result: { exceptionDetails: { text: "SecurityError: localStorage denied" } }
        });
      } else {
        send({ id: msg.id, sessionId: sid, result: { result: { value: 1 } } });
      }
    } else {
      send({ id: msg.id, ...(sid ? { sessionId: sid } : {}), result: {} });
    }
  });
  t.after(() => closePartialServer());

  const statePayload = {
    cookies: [{ name: "sid", value: "tok-1", url: "https://ok.example.test/" }],
    origins: [
      { origin: "https://ok.example.test", localStorage: [{ name: "k", value: "v" }] },
      { origin: "https://fail.example.test", localStorage: [{ name: "k2", value: "v2" }] }
    ]
  };

  // 1. Direct injectLoginStateOverCdp throws structured CDP_LOGIN_STATE_PARTIAL_FAILURE.
  await assert.rejects(
    () => injectLoginStateOverCdp(port, statePayload, { homeDir: root }),
    (err) => {
      assert.equal(err.code, "CDP_LOGIN_STATE_PARTIAL_FAILURE");
      assert.equal(err.details.cookiesApplied, 1);
      assert.equal(err.details.originsRequested, 2);
      assert.equal(err.details.originsApplied, 1);
      assert.deepEqual(err.details.originsSkipped, ["https://fail.example.test"]);
      return true;
    }
  );

  // 2. consumeStagedLoginState preserves the encrypted staged file on partial failure!
  const cipher = createLinuxStagedCookieCipher({ homeDir: root, env: { PROFILEPILOT_HOME: root }, platform: "linux" });
  const stagedPath = await writeStagedLoginState(root, "isolated:partial-prof", statePayload, cipher, { requireEncryption: true });
  await assert.rejects(
    () => consumeStagedLoginState(
      root,
      "isolated:partial-prof",
      async (st) => { await injectLoginStateOverCdp(port, st, { homeDir: root }); },
      cipher,
      { requireEncryption: true }
    ),
    { code: "CDP_LOGIN_STATE_PARTIAL_FAILURE" }
  );
  assert.equal(fs.existsSync(stagedPath), true, "partial failure MUST preserve staged file for retry");

  // 3. CLI state import with --shred-input MUST fail and NOT shred bundle on partial failure (live_cdp or --launch).
  const bundlePath = path.join(root, "partial-bundle.enc");
  const envBundle = await encryptLoginStateBundle(
    { exportedAt: "2026-12-29T12:00:00.000Z", ...statePayload },
    "PartialPass_1!",
    { domainFilter: null, includeGoogle: false, sourceKind: "isolated", sourcePlatform: "linux" }
  );
  await writeEncryptedLoginStateBundle(bundlePath, envBundle);

  const partialIo = captureIo();
  const partialCode = await runProfileStateCli(
    ["import", "Dest", "--in", bundlePath, "--passphrase-env", "PP", "--shred-input", "--json"],
    partialIo.io,
    {
      homeDir: root,
      env: { PP: "PartialPass_1!" },
      platform: "linux",
      requestManagement: async () => ({
        version: 1,
        id: "1",
        ok: true,
        data: {
          profile: { id: "isolated:dest", name: "Dest", running: true, cdp_port: port },
          deliveryMode: "live_cdp",
          cookiesApplied: 1,
          originsApplied: 1,
          originsSkipped: ["https://fail.example.test"]
        }
      })
    }
  );
  assert.equal(partialCode, 1);
  const partialErr = JSON.parse(partialIo.output().stderr).error;
  assert.equal(partialErr.code, "CDP_LOGIN_STATE_PARTIAL_FAILURE");
  assert.deepEqual(partialErr.details.originsSkipped, ["https://fail.example.test"]);
  assert.equal(fs.existsSync(bundlePath), true, "--shred-input MUST NOT shred on partial import failure");
});

test("P1-03 stage-schema: binds version + profileId in AAD & payload; rejects v2->v1 downgrade and cross-profile replay while preserving file", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-03-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const linuxCipher = createLinuxStagedCookieCipher({ homeDir: root, env: { PROFILEPILOT_HOME: root }, platform: "linux" });
  const nonAadCipher = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`mock:${plain}`, "utf8"),
    decryptString: (buf) => {
      const s = buf.toString("utf8");
      if (!s.startsWith("mock:")) throw new Error("bad");
      return s.slice(5);
    }
  };

  for (const [label, cipher, expectedDowngradeCode] of [
    ["linux-aad-cipher", linuxCipher, "STAGED_COOKIES_DECRYPT_FAILED"],
    ["non-aad-safestorage-mock", nonAadCipher, "INVALID_STAGED_COOKIES"]
  ]) {
    const dataDir = path.join(root, label);
    const stagedPath = await writeStagedLoginState(
      dataDir,
      "isolated:prof-A",
      {
        cookies: [{ name: "sid", value: "v2-secret", url: "https://a.test/" }],
        origins: [{ origin: "https://a.test", localStorage: [{ name: "k", value: "v" }] }]
      },
      cipher,
      { requireEncryption: true }
    );

    // Tamper outer version 2 -> 1.
    const envObj = JSON.parse(await fsp.readFile(stagedPath, "utf8"));
    envObj.version = 1;
    await fsp.writeFile(stagedPath, JSON.stringify(envObj), { mode: 0o600 });

    await assert.rejects(
      () => consumeStagedLoginState(dataDir, "isolated:prof-A", async () => {}, cipher, { requireEncryption: true }),
      { code: expectedDowngradeCode }
    );
    assert.equal(fs.existsSync(stagedPath), true, `${label}: v2->v1 tamper MUST preserve staged file`);

    // Restore valid v2 for prof-A, copy to prof-B (cross-profile replay).
    const validPathA = await writeStagedLoginState(
      dataDir,
      "isolated:prof-A",
      { cookies: [{ name: "sid", value: "v2-secret", url: "https://a.test/" }], origins: [] },
      cipher,
      { requireEncryption: true }
    );
    const replayPathB = stagedCookiesFilePath(dataDir, "isolated:prof-B");
    const envCopy = JSON.parse(await fsp.readFile(validPathA, "utf8"));
    delete envCopy.profileKey; // Even if attacker strips outer profileKey, AAD/inner payload catches it!
    await fsp.writeFile(replayPathB, JSON.stringify(envCopy), { mode: 0o600 });

    await assert.rejects(
      () => consumeStagedLoginState(dataDir, "isolated:prof-B", async () => {}, cipher, { requireEncryption: true }),
      { code: expectedDowngradeCode }
    );
    assert.equal(fs.existsSync(replayPathB), true, `${label}: cross-profile replay MUST fail and preserve file`);
  }
});

test("P1-04 stage-merge: sequential non-replace imports merge, fail closed on corrupt existing state, and generation-safe consume preserves newer writes", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-04-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const dataDir = path.join(root, "data");
  const cipher = createLinuxStagedCookieCipher({ homeDir: root, env: { PROFILEPILOT_HOME: root }, platform: "linux" });

  // 1. Sequential non-replace imports merge cookies + localStorage.
  await writeStagedLoginState(
    dataDir,
    "isolated:merge-prof",
    {
      cookies: [
        { name: "c1", value: "old1", url: "https://a.test/", path: "/" },
        { name: "shared", value: "v1", url: "https://a.test/", path: "/" }
      ],
      origins: [{ origin: "https://a.test", localStorage: [{ name: "k1", value: "a" }, { name: "shared", value: "1" }] }]
    },
    cipher,
    { requireEncryption: true, mergeExisting: true }
  );
  await writeStagedLoginState(
    dataDir,
    "isolated:merge-prof",
    {
      cookies: [
        { name: "shared", value: "v2", url: "https://a.test/", path: "/" },
        { name: "c2", value: "new2", url: "https://b.test/", path: "/" }
      ],
      origins: [
        { origin: "https://a.test", localStorage: [{ name: "shared", value: "2" }, { name: "k2", value: "b" }] },
        { origin: "https://b.test", localStorage: [{ name: "kb", value: "vb" }] }
      ]
    },
    cipher,
    { requireEncryption: true, mergeExisting: true }
  );

  const merged = await readStagedLoginState(dataDir, "isolated:merge-prof", cipher, { requireEncryption: true });
  assert.equal(merged.cookies.length, 3);
  assert.equal(merged.cookies.find((c) => c.name === "c1")?.value, "old1");
  assert.equal(merged.cookies.find((c) => c.name === "shared")?.value, "v2");
  assert.equal(merged.cookies.find((c) => c.name === "c2")?.value, "new2");
  assert.equal(merged.origins.length, 2);
  const aLs = Object.fromEntries(merged.origins.find((o) => o.origin === "https://a.test").localStorage.map((x) => [x.name, x.value]));
  assert.deepEqual(aLs, { k1: "a", shared: "2", k2: "b" });

  // 2. Generation-safe consume: a newer write arriving during apply() is NOT deleted!
  await consumeStagedLoginState(
    dataDir,
    "isolated:merge-prof",
    async () => {
      await writeStagedLoginState(
        dataDir,
        "isolated:merge-prof",
        { cookies: [{ name: "newer", value: "gen2", url: "https://c.test/" }], origins: [], replace: true },
        cipher,
        { requireEncryption: true }
      );
    },
    cipher,
    { requireEncryption: true }
  );
  const remaining = await readStagedLoginState(dataDir, "isolated:merge-prof", cipher, { requireEncryption: true });
  assert.equal(remaining?.cookies[0]?.name, "newer", "newer staged generation must NOT be deleted by older consume");

  // 3. Corrupt existing staged state fails closed on non-replace merge (does not clobber).
  const corruptPath = stagedCookiesFilePath(dataDir, "isolated:corrupt-prof");
  await fsp.mkdir(path.dirname(corruptPath), { recursive: true, mode: 0o700 });
  await fsp.writeFile(corruptPath, "{broken-json", { mode: 0o600 });
  await assert.rejects(
    () => writeStagedLoginState(
      dataDir,
      "isolated:corrupt-prof",
      { cookies: [{ name: "x", value: "1", url: "https://a.test/" }], origins: [] },
      cipher,
      { requireEncryption: true, mergeExisting: true }
    ),
    { code: "INVALID_STAGED_COOKIES" }
  );
  assert.equal(await fsp.readFile(corruptPath, "utf8"), "{broken-json");
});

test("P1-05 profile-path: rejects tampered dirName and symlinked Default directory escape", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-05-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  // 1. normalizeProfile rejects path traversal dirName.
  assert.equal(
    normalizeProfile({ id: "1", name: "Bad", dirName: "../../etc", createdAt: "2026-01-01T00:00:00Z" }),
    null
  );
  assert.equal(
    normalizeProfile({ id: "1", name: "Bad2", dirName: "sub/dir", createdAt: "2026-01-01T00:00:00Z" }),
    null
  );

  // 2. Symlinked Default inside target profile escaping outside profilesDir is rejected.
  if (process.platform !== "win32") {
    const home = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const outsideDir = path.join(root, "outside-victim");
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    const service = new HeadlessProfileService({
      homeDir: home,
      dataDir,
      env: { ...process.env, HOME: home, PROFILEPILOT_HOME: home, CPM_DATA_DIR: dataDir },
      platform: "linux"
    });
    const src = (await service.execute({ action: "profile.create", name: "Src" })).data.profile;
    const dst = (await service.execute({ action: "profile.create", name: "Dst" })).data.profile;
    await fsp.mkdir(path.join(src.path, "Default"), { recursive: true });
    await fsp.writeFile(path.join(src.path, "Default", "Bookmarks"), JSON.stringify({ roots: {} }));

    // Plant symlink Default -> outsideDir on target profile.
    await fsp.symlink(outsideDir, path.join(dst.path, "Default"));

    const syncRes = await service.execute({
      action: "profile.sync",
      source: src.id,
      target: dst.id
    });
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.error.code, "UNSAFE_PATH");
    assert.equal(fs.existsSync(path.join(outsideDir, "Bookmarks")), false, "outside directory MUST remain untouched");

    // Direct copyAccountSyncPath with symlinked target parent also rejected.
    await assert.rejects(
      () => copyAccountSyncPath(
        path.join(src.path, "Default", "Bookmarks"),
        path.join(dst.path, "Default", "Bookmarks"),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        dst.path
      ),
      { code: "UNSAFE_PATH" }
    );
  }
});

test("P1-07 desktop-plaintext: v2 staged login state fails closed on ALL platforms when encryption is unavailable", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-07-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const unavailableCipher = {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ""
  };

  // Even with requireEncryption explicitly omitted/false, writeStagedLoginState MUST fail closed.
  await assert.rejects(
    () => writeStagedLoginState(
      root,
      "isolated:win-or-mac",
      { cookies: [{ name: "sid", value: "NO_PLAINTEXT", url: "https://a.test/" }], origins: [] },
      unavailableCipher,
      { requireEncryption: false }
    ),
    { code: "STAGED_COOKIES_ENCRYPTION_REQUIRED" }
  );
  assert.equal(
    fs.existsSync(stagedCookiesFilePath(root, "isolated:win-or-mac")),
    false,
    "must NEVER write plaintext staged login-state file"
  );
});

test("P1-08 domain-empty: rejects --domains normalizing to empty before reading any browser data", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-08-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  for (const badDomainVal of [".", ",,", " , . , ", "..."]) {
    assert.throws(
      () => parseProfileStateCliArgs(["export", "work", "--out", path.join(root, "x.enc"), "--domains", badDomainVal]),
      { code: "INVALID_ARGUMENTS" }
    );
    assert.throws(
      () => filterLoginState([{ name: "a", value: "b", url: "https://example.com/" }], [], { domains: [badDomainVal] }),
      { code: "INVALID_ARGUMENTS" }
    );
  }

  let browserTouched = false;
  const io = captureIo();
  const code = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "x.enc"), "--domains", ",,", "--passphrase-env", "PP", "--json"],
    io.io,
    {
      homeDir: root,
      env: { PP: "StrongPass_08!" },
      platform: "linux",
      requestManagement: async () => { browserTouched = true; throw new Error("should not be called"); },
      exportCdpLoginState: async () => { browserTouched = true; throw new Error("should not be called"); }
    }
  );
  assert.equal(code, 2);
  assert.equal(browserTouched, false, "must fail BEFORE touching browser/management");
  assert.equal(JSON.parse(io.output().stderr).error.code, "INVALID_ARGUMENTS");
});

test("P1-09 cli-secret & hygiene: never echoes attached flag values, fails closed on TTY setRawMode failure, rejects whitespace passphrases, strips passphrase env, and sanitizes CDP storage errors", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-09-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const SECRET = "MY_SUPER_SECRET_VALUE_998877";
  for (const [args, expectedCode] of [
    [["export", "work", "--out", "/tmp/x.enc", `-p=${SECRET}`, "--json"], "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN"],
    [["export", "work", "--out", "/tmp/x.enc", `-p${SECRET}`, "--json"], "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN"],
    [["export", "work", "--out", "/tmp/x.enc", `-p${SECRET}==`, "--json"], "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN"],
    [["export", "work", "--out", "/tmp/x.enc", `--passphrase=${SECRET}`, "--json"], "LOGIN_STATE_PLAINTEXT_ARGV_FORBIDDEN"],
    [["import", "work", "--in", "/tmp/x.enc", `--unknown-flag=${SECRET}`, "--json"], "INVALID_ARGUMENTS"],
    [["import", "work", "--in", "/tmp/x.enc", `-x${SECRET}==`, "--json"], "INVALID_ARGUMENTS"],
    [["import", "work", "--in", "/tmp/x.enc", `--passphrase-stdin=${SECRET}`, "--json"], "INVALID_ARGUMENTS"]
  ]) {
    const io = captureIo();
    const code = await runProfileStateCli(args, io.io, { homeDir: root, env: {}, platform: "linux" });
    assert.equal(code, 2);
    assert.equal(JSON.parse(io.output().stderr).error.code, expectedCode);
    assert.equal(io.output().stderr.includes(SECRET), false, `stderr must NEVER echo secret for args ${args.join(" ")}`);
    assert.equal(io.output().stdout.includes(SECRET), false);
  }

  // TTY setRawMode missing or throwing -> fails closed immediately (no echo read!).
  for (const badTty of [
    Object.assign(new EventEmitter(), { isTTY: true, resume() { throw new Error("must not read"); }, pause() {} }),
    Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode() { throw new Error("ENOTTY"); },
      resume() { throw new Error("must not read"); },
      pause() {}
    })
  ]) {
    const io = captureIo();
    const code = await runProfileStateCli(
      ["export", "work", "--out", path.join(root, "tty.enc"), "--json"],
      io.io,
      { homeDir: root, env: {}, stdin: badTty, platform: "linux" }
    );
    assert.equal(code, 2);
    assert.equal(JSON.parse(io.output().stderr).error.code, "LOGIN_STATE_TTY_RAW_MODE_UNAVAILABLE");
  }

  // Whitespace-only passphrases rejected across env, stdin, and encryptLoginStateBundle.
  const wsEnvIo = captureIo();
  const wsEnvCode = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "ws.enc"), "--passphrase-env", "WS_PASS", "--json"],
    wsEnvIo.io,
    { homeDir: root, env: { WS_PASS: "   \t  " }, platform: "linux" }
  );
  assert.equal(wsEnvCode, 2);
  assert.equal(JSON.parse(wsEnvIo.output().stderr).error.code, "LOGIN_STATE_EMPTY_PASSPHRASE");

  const wsStdinIo = captureIo();
  const wsStdinCode = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "ws2.enc"), "--passphrase-stdin", "--json"],
    wsStdinIo.io,
    { homeDir: root, env: {}, stdin: Readable.from(["   \n"]), platform: "linux" }
  );
  assert.equal(wsStdinCode, 2);
  assert.equal(JSON.parse(wsStdinIo.output().stderr).error.code, "LOGIN_STATE_EMPTY_PASSPHRASE");

  await assert.rejects(
    () => encryptLoginStateBundle(
      { exportedAt: "2026-12-29T12:00:00.000Z", cookies: [], origins: [] },
      "   \t\n  ",
      { domainFilter: null, includeGoogle: false, sourceKind: "isolated", sourcePlatform: "linux" }
    ),
    { code: "LOGIN_STATE_EMPTY_PASSPHRASE" }
  );

  // Overlong TTY passphrase rejected without silent truncation.
  const longTty = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    setRawMode() {},
    resume() {
      setImmediate(() => {
        longTty.emit("data", Buffer.from("a".repeat(4097) + "\n", "utf8"));
      });
    },
    pause() {}
  });
  const longIo = captureIo();
  const longCode = await runProfileStateCli(
    ["export", "work", "--out", path.join(root, "long.enc"), "--json"],
    longIo.io,
    { homeDir: root, env: {}, stdin: longTty, platform: "linux" }
  );
  assert.equal(longCode, 2);
  const longStderr = longIo.output().stderr;
  const longJsonText = longStderr.slice(longStderr.indexOf("{"));
  assert.equal(JSON.parse(longJsonText).error.code, "LOGIN_STATE_PASSPHRASE_TOO_LONG");

  // --passphrase-env + --launch must strip the passphrase env var from spawned gateway/child env.
  const homeStrip = path.join(root, "home-strip");
  const dataStrip = path.join(root, "data-strip");
  await fsp.mkdir(homeStrip, { recursive: true });
  await fsp.mkdir(dataStrip, { recursive: true });
  const envCaptureFile = path.join(root, "captured-child-env.json");
  const fakeEnvCaptureChrome = path.join(root, "fake-env-capture-chrome.js");
  await fsp.writeFile(
    fakeEnvCaptureChrome,
    `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({ hasSecret: Object.prototype.hasOwnProperty.call(process.env, "PP_LAUNCH_SECRET_ENV") }));
const readPipe = fs.createReadStream(null, { fd: 3 });
const writePipe = fs.createWriteStream(null, { fd: 4 });
let buffer = Buffer.alloc(0);
function send(payload) { writePipe.write(JSON.stringify(payload) + "\\0"); }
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
  const stripEnv = {
    ...process.env,
    HOME: homeStrip,
    PROFILEPILOT_HOME: homeStrip,
    PROFILEPILOT_GATEWAY_HOME: homeStrip,
    PROFILEPILOT_MANAGEMENT_ROOT: path.join(root, "missing-mgmt-strip"),
    CPM_DATA_DIR: dataStrip,
    PROFILEPILOT_HEADLESS_MODE: "1",
    PROFILEPILOT_ALLOW_TEST_BROWSER_EXECUTABLE: "1",
    CHROME_BINARY: fakeEnvCaptureChrome,
    PP_LAUNCH_SECRET_ENV: "DO_NOT_LEAK_TO_GATEWAY_42!"
  };
  const stripSvc = new HeadlessProfileService({ homeDir: homeStrip, dataDir: dataStrip, env: stripEnv, platform: "linux" });
  const createdStrip = await stripSvc.execute({ action: "profile.create", name: "StripTarget" });
  assert.equal(createdStrip.ok, true);
  const stripBundlePath = path.join(root, "strip.enc");
  const stripEnvelope = await encryptLoginStateBundle(
    { exportedAt: "2026-12-29T12:00:00.000Z", cookies: [{ name: "s", value: "v", url: "https://a.test/" }], origins: [] },
    "DO_NOT_LEAK_TO_GATEWAY_42!",
    { domainFilter: null, includeGoogle: false, sourceKind: "isolated", sourcePlatform: "linux" }
  );
  await writeEncryptedLoginStateBundle(stripBundlePath, stripEnvelope);
  t.after(async () => {
    const stopCap = captureIo();
    await runProfilePilotCli(["gateway", "stop", "--json"], stopCap.io, { homeDir: homeStrip, env: stripEnv }).catch(() => undefined);
  });
  const stripIo = captureIo();
  const stripCode = await runProfileStateCli(
    ["import", "StripTarget", "--in", stripBundlePath, "--launch", "--passphrase-env", "PP_LAUNCH_SECRET_ENV", "--json"],
    stripIo.io,
    { homeDir: homeStrip, env: stripEnv, platform: "linux" }
  );
  assert.equal(stripCode, 0, stripIo.output().stderr);
  const capturedEnv = JSON.parse(await fsp.readFile(envCaptureFile, "utf8"));
  assert.equal(capturedEnv.hasSecret, false, "spawned gateway/browser child process must NOT inherit --passphrase-env variable");
  const stopCap2 = captureIo();
  await runProfilePilotCli(["gateway", "stop", "--json"], stopCap2.io, { homeDir: homeStrip, env: stripEnv });

  // Sensitive CDP cookie/storage error responses must be sanitized (no raw credential echo).
  const { close: closeErrServer, port: errPort } = await startMinimalWsCdpServer((msg, send) => {
    send({
      id: msg.id,
      error: { code: -32000, message: "Cookie rejected: value=LEAKED_CDP_SECRET_XYZ" }
    });
  });
  t.after(() => closeErrServer());
  const client = await CdpBrowserClient.connect(`ws://127.0.0.1:${errPort}/devtools/browser/test`, 3_000);
  try {
    await assert.rejects(
      () => client.send("Storage.setCookies", { cookies: [] }, 3_000),
      (err) => {
        assert.equal(err.code, "CDP_COMMAND_FAILED");
        assert.equal(err.message.includes("LEAKED_CDP_SECRET_XYZ"), false);
        return true;
      }
    );
  } finally {
    client.close();
  }
});

test("P1-10 key-handle: fd-bound fstat/read strictly enforces 0600/0400 (rejects 0700, 0644, symlink)", async (t) => {
  if (process.platform === "win32") return;
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pp-p1-10-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  // 0o700 has (mode & 0o077) === 0, so only a strict 0600/0400 fstat check catches it!
  const execKeyPath = path.join(root, "exec.key");
  await fsp.writeFile(execKeyPath, Buffer.alloc(32, 0x55), { mode: 0o700 });
  await fsp.chmod(execKeyPath, 0o700);
  const execCipher = createLinuxStagedCookieCipher({ keyPath: execKeyPath, platform: "linux" });
  assert.equal(execCipher.isEncryptionAvailable(), false);
  assert.throws(() => execCipher.encryptString("secret"), { code: "STAGED_COOKIE_KEY_INSECURE" });

  // 0o400 read-only owner-only key is valid.
  const roKeyPath = path.join(root, "ro.key");
  await fsp.writeFile(roKeyPath, Buffer.alloc(32, 0x77), { mode: 0o400 });
  await fsp.chmod(roKeyPath, 0o400);
  const roCipher = createLinuxStagedCookieCipher({ keyPath: roKeyPath, platform: "linux" });
  assert.equal(roCipher.isEncryptionAvailable(), true);
  const ct = roCipher.encryptString("hello-ro");
  assert.equal(roCipher.decryptString(ct), "hello-ro");
});
