const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");

const {
  isValidVaultAlias,
  isValidOnePasswordRef,
  classifySecretLength,
  redactSecretText,
  VaultError
} = require("../dist/main/vault/types.js");
const {
  decodeBase32,
  generateTotp,
  generateTotpFromKeyBuffer
} = require("../dist/main/vault/totp.js");
const {
  MacOsKeychainBackend,
  WindowsDpapiBackend,
  OnePasswordBackend,
  DPAPI_PROTECT_PS_SCRIPT,
  DPAPI_UNPROTECT_PS_SCRIPT
} = require("../dist/main/vault/backends.js");
const { VaultStore } = require("../dist/main/vault/store.js");
const { runVaultCli } = require("../dist/main/vault/cli.js");
const { runProfilePilotCli } = require("../dist/main/profilepilot-cli.js");

function makeTempDir(t, prefix = "ppilot-vault-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk) => { stdout += String(chunk); } },
      stderr: { write: (chunk) => { stderr += String(chunk); } }
    },
    out: () => stdout,
    err: () => stderr
  };
}

function createInMemoryBackend(provider = "keychain") {
  const map = new Map();
  return {
    provider,
    map,
    async isAvailable() {
      return { provider, available: true, detail: `mock-${provider}` };
    },
    async set(alias, secretBuf) {
      map.set(alias, Buffer.from(secretBuf));
    },
    async get(alias) {
      const val = map.get(alias);
      return val ? Buffer.from(val) : null;
    },
    async delete(alias) {
      return map.delete(alias);
    }
  };
}

// ============================================================================
// 1. Alias & 1Password Reference Schema Validation (Injection / Traversal Guard)
// ============================================================================
test("vault alias validation rejects traversal, shell metacharacters, and reserved names", () => {
  for (const good of ["github-pwd", "prod_api.token", "A1", "corp.sso-2fa_01"]) {
    assert.equal(isValidVaultAlias(good), true, `expected valid alias: ${good}`);
  }
  const badAliases = [
    "",
    ".",
    "..",
    "../secret",
    "a/b",
    "a\\b",
    "foo..bar",
    "-leading-dash",
    ".leading-dot",
    "has space",
    "foo;rm",
    "$(whoami)",
    "`id`",
    "a|b",
    "a&b",
    "a\nb",
    "CON",
    "nul.txt",
    "COM1",
    "a".repeat(65)
  ];
  for (const bad of badAliases) {
    assert.equal(isValidVaultAlias(bad), false, `expected invalid alias: ${JSON.stringify(bad)}`);
  }
});

test("1Password reference validation enforces op://vault/item/field without injection", () => {
  assert.equal(isValidOnePasswordRef("op://Private/GitHub/password"), true);
  assert.equal(isValidOnePasswordRef("op://Eng Vault/Prod DB/Credentials/api_token"), true);
  for (const bad of [
    "",
    "https://example.com/a/b/c",
    "op://Private/OnlyTwo",
    "op://Private/Item/Sec/Field/Extra",
    "op://Private/../Item/password",
    "op://Private/Item/password;id",
    "op://Private/Item/$(cat /etc/passwd)",
    "op://Private/Item/`whoami`",
    "op://Private/Item/pass\nword"
  ]) {
    assert.equal(isValidOnePasswordRef(bad), false, `expected invalid opRef: ${JSON.stringify(bad)}`);
  }
});

// ============================================================================
// 2. RFC 6238 Official Test Vectors (SHA-1, SHA-256, SHA-512)
// ============================================================================
test("RFC 6238 Appendix B official test vectors pass for SHA-1, SHA-256, and SHA-512", () => {
  const keySha1 = Buffer.from("12345678901234567890", "ascii");
  const keySha256 = Buffer.from("12345678901234567890123456789012", "ascii");
  const keySha512 = Buffer.from("1234567890123456789012345678901234567890123456789012345678901234", "ascii");

  const vectors = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"]
  ];

  for (const [sec, expectedSha1, expectedSha256, expectedSha512] of vectors) {
    const ms = sec * 1000;
    assert.equal(
      generateTotpFromKeyBuffer(keySha1, { algorithm: "sha1", digits: 8, period: 30, timestampMs: ms }).code,
      expectedSha1,
      `SHA-1 vector failed at t=${sec}`
    );
    assert.equal(
      generateTotpFromKeyBuffer(keySha256, { algorithm: "sha256", digits: 8, period: 30, timestampMs: ms }).code,
      expectedSha256,
      `SHA-256 vector failed at t=${sec}`
    );
    assert.equal(
      generateTotpFromKeyBuffer(keySha512, { algorithm: "sha512", digits: 8, period: 30, timestampMs: ms }).code,
      expectedSha512,
      `SHA-512 vector failed at t=${sec}`
    );
  }
});

test("TOTP Base32 decoding, 6-digit codes, otpauth:// URI parsing, and secret-free error messages", () => {
  // Base32("12345678901234567890") = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const base32Secret = "gezd-gnbv gy3t-qojq GEZD GNBV GY3T QOJQ";
  assert.equal(decodeBase32(base32Secret).toString("ascii"), "12345678901234567890");
  // At t=59, 8-digit SHA-1 is 94287082 -> 6-digit is 287082
  const res6 = generateTotp(base32Secret, { algorithm: "sha1", digits: 6, period: 30, timestampMs: 59_000 });
  assert.equal(res6.code, "287082");
  assert.equal(res6.remainingSeconds, 1);

  const uri = "otpauth://totp/Example:alice@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm=SHA1&digits=8&period=30";
  const fromUri = generateTotp(uri, { timestampMs: 1111111109_000 });
  assert.equal(fromUri.code, "07081804");

  const badSecret = "NOT-VALID-BASE32-SECRET-99999!!!";
  assert.throws(
    () => generateTotp(badSecret),
    (err) => {
      assert.ok(err instanceof VaultError);
      assert.equal(err.code, "VAULT_INVALID_TOTP_SECRET");
      assert.equal(err.message.includes(badSecret), false, "error must never echo raw TOTP secret");
      return true;
    }
  );

  // RFC 4648 §6 rejects invalid 5-pad length ("MZX=====")
  assert.throws(
    () => decodeBase32("MZX====="),
    (err) => err instanceof VaultError && err.code === "VAULT_INVALID_TOTP_SECRET"
  );
});

test("ppilot vault set preserves 8-digit otpauth:// URI params when no CLI TOTP override flags are passed", async (t) => {
  const tmp = makeTempDir(t, "ppilot-otpauth-test-");
  const mockKeychain = createInMemoryBackend("keychain");
  const store = new VaultStore({ vaultDir: tmp, platform: "darwin", backends: { keychain: mockKeychain } });
  const uri = "otpauth://totp/Example?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&algorithm=SHA1&period=30";
  const cap = captureIo();
  const code = await runVaultCli(["set", "otp8", "--kind", "totp", "--stdin", "--json"], cap.io, {
    store,
    platform: "darwin",
    stdin: Readable.from([`${uri}\n`])
  });
  assert.equal(code, 0, cap.err());
  const out = JSON.parse(cap.out());
  assert.deepEqual(out.entry.totp, { algorithm: "sha1", digits: 8, period: 30 });
  const resolved = await store.resolveSecretForExecution("otp8", { nowMs: 59_000 });
  assert.equal(resolved.valueBuffer.toString("utf8"), "94287082");
  resolved.valueBuffer.fill(0);
});

// ============================================================================
// 3. macOS Keychain Adapter Contract (Strictly Mocked — Zero Real Keychain!)
// ============================================================================
test("MacOsKeychainBackend passes secrets ONLY over stdin to security -i, never on argv", async () => {
  const calls = [];
  const stored = new Map();
  const secretValue = "S3cr3t! \"quoted\" 'single' $var\nline2 中文🔐";

  const mockRunner = async (req) => {
    calls.push({
      command: req.command,
      args: [...req.args],
      stdinText: Buffer.isBuffer(req.stdin) ? req.stdin.toString("utf8") : req.stdin
    });
    if (req.args[0] === "-i") {
      const line = String(calls[calls.length - 1].stdinText).trim();
      const match = /^add-generic-password -U -a ([^\s]+) -s ([^\s]+) -w ([^\s]+)$/.exec(line);
      assert.ok(match, `unexpected security -i stdin command: ${line}`);
      stored.set(`${match[2]}:${match[1]}`, match[3]);
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
    }
    if (req.args[0] === "find-generic-password") {
      const account = req.args[req.args.indexOf("-a") + 1];
      const service = req.args[req.args.indexOf("-s") + 1];
      const val = stored.get(`${service}:${account}`);
      if (!val) return { exitCode: 44, stdout: Buffer.alloc(0), stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." };
      return { exitCode: 0, stdout: Buffer.from(`${val}\n`, "utf8"), stderr: "" };
    }
    if (req.args[0] === "delete-generic-password") {
      const account = req.args[req.args.indexOf("-a") + 1];
      const service = req.args[req.args.indexOf("-s") + 1];
      const existed = stored.delete(`${service}:${account}`);
      return existed
        ? { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" }
        : { exitCode: 44, stdout: Buffer.alloc(0), stderr: "could not be found" };
    }
    throw new Error(`Unexpected security args: ${req.args.join(" ")}`);
  };

  const backend = new MacOsKeychainBackend({
    platform: "darwin",
    fileExists: () => true,
    runCommand: mockRunner
  });

  assert.equal((await backend.isAvailable()).available, true);
  await backend.set("github-pwd", Buffer.from(secretValue, "utf8"));

  // CRITICAL SECURITY INVARIANT: argv on set MUST be strictly ["-i"], zero secret bytes in argv!
  assert.deepEqual(calls[0].args, ["-i"]);
  assert.equal(calls[0].args.join(" ").includes(secretValue), false);
  assert.equal(calls[0].stdinText.includes("ppv1:"), true);

  const got = await backend.get("github-pwd");
  assert.equal(got.toString("utf8"), secretValue);
  assert.equal(calls[1].args.join(" ").includes(secretValue), false);

  assert.equal(await backend.delete("github-pwd"), true);
  assert.equal(await backend.delete("github-pwd"), false);
  assert.equal(await backend.get("github-pwd"), null);
});

test("MacOsKeychainBackend scrubs secret text from backend error messages", async () => {
  const secretValue = "TopSecretKeychainLeakTest999";
  const backend = new MacOsKeychainBackend({
    platform: "darwin",
    fileExists: () => true,
    runCommand: async () => ({
      exitCode: 1,
      stdout: Buffer.alloc(0),
      stderr: `security: SecKeychainItemCreateFromContent failed for ${secretValue} ppv1:${Buffer.from(secretValue).toString("base64")}`
    })
  });
  await assert.rejects(
    () => backend.set("leak-test", Buffer.from(secretValue, "utf8")),
    (err) => {
      assert.equal(err.message.includes(secretValue), false);
      assert.equal(err.message.includes(Buffer.from(secretValue).toString("base64")), false);
      return true;
    }
  );
});

// ============================================================================
// 4. Windows DPAPI Adapter Contract (Strictly Mocked — Zero Plaintext on Disk/Argv!)
// ============================================================================
test("WindowsDpapiBackend uses static CurrentUser PowerShell script with stdin-only secret transfer and encrypted blob on disk", async (t) => {
  const tmp = makeTempDir(t, "ppilot-dpapi-test-");
  const secretValue = "WinDpapiSuperSecret!@#2026";
  const calls = [];

  const mockRunner = async (req) => {
    const stdinText = Buffer.isBuffer(req.stdin) ? req.stdin.toString("utf8") : String(req.stdin ?? "");
    calls.push({ command: req.command, args: [...req.args], stdinText });
    const encIdx = req.args.indexOf("-EncodedCommand");
    assert.ok(encIdx >= 0, "must pass static PowerShell via -EncodedCommand");
    const decodedScript = Buffer.from(req.args[encIdx + 1], "base64").toString("utf16le");
    // CRITICAL: secret NEVER in argv or decoded PowerShell script!
    assert.equal(decodedScript.includes(secretValue), false);
    assert.equal(req.args.join(" ").includes(secretValue), false);
    assert.ok(decodedScript.includes("DataProtectionScope]::CurrentUser"));

    if (decodedScript === DPAPI_PROTECT_PS_SCRIPT) {
      // Simulate DPAPI ciphertext transformation (XOR + base64)
      const cipher = Buffer.from(stdinText, "utf8").map((b) => b ^ 0x5a).toString("base64");
      return { exitCode: 0, stdout: Buffer.from(cipher, "utf8"), stderr: "" };
    }
    if (decodedScript === DPAPI_UNPROTECT_PS_SCRIPT) {
      const plain = Buffer.from(stdinText.trim(), "base64").map((b) => b ^ 0x5a);
      return { exitCode: 0, stdout: plain, stderr: "" };
    }
    throw new Error("Unexpected PowerShell script");
  };

  const backend = new WindowsDpapiBackend({
    vaultDir: tmp,
    platform: "win32",
    fileExists: () => true,
    runCommand: mockRunner
  });

  assert.equal((await backend.isAvailable()).available, true);
  await backend.set("win-token", Buffer.from(secretValue, "utf8"));

  // Verify on-disk blob contains ZERO plaintext!
  const blobPath = path.join(tmp, "dpapi", "win-token.dpapi.bin");
  assert.equal(fs.existsSync(blobPath), true);
  const diskText = fs.readFileSync(blobPath, "utf8");
  assert.equal(diskText.includes(secretValue), false);

  const decrypted = await backend.get("win-token");
  assert.equal(decrypted.toString("utf8"), secretValue);

  assert.equal(await backend.delete("win-token"), true);
  assert.equal(fs.existsSync(blobPath), false);
  assert.equal(await backend.get("win-token"), null);
});

// ============================================================================
// 5. 1Password CLI Adapter Contract (Strictly Mocked — Never Queries Private Vaults!)
// ============================================================================
test("OnePasswordBackend providers check runs ONLY op --version and resolves op:// references on demand", async () => {
  const calls = [];
  const mockOpSecret = "op-resolved-token-778899";
  const backend = new OnePasswordBackend({
    runCommand: async (req) => {
      calls.push({ command: req.command, args: [...req.args] });
      if (req.args.length === 1 && req.args[0] === "--version") {
        return { exitCode: 0, stdout: Buffer.from("2.30.0\n", "utf8"), stderr: "" };
      }
      if (req.args[0] === "read" && req.args[1] === "--no-newline") {
        return { exitCode: 0, stdout: Buffer.from(mockOpSecret, "utf8"), stderr: "" };
      }
      throw new Error(`Forbidden op invocation: ${req.args.join(" ")}`);
    }
  });

  const avail = await backend.isAvailable();
  assert.equal(avail.available, true);
  assert.match(avail.detail, /2\.30\.0/);
  assert.deepEqual(calls, [{ command: "op", args: ["--version"] }]);

  const resolved = await backend.get("corp-api", {
    alias: "corp-api",
    provider: "1password",
    kind: "token",
    opRef: "op://Work/API/credential",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z"
  });
  assert.equal(resolved.toString("utf8"), mockOpSecret);
  assert.deepEqual(calls[1], { command: "op", args: ["read", "--no-newline", "op://Work/API/credential"] });
});

// ============================================================================
// 6. Full Vault CLI (`ppilot vault`) Zero-Leak, Permissions & Guardrails
// ============================================================================
test("ppilot vault CLI refuses raw --value/argv secrets and enforces 0600 on --value-file", async (t) => {
  const tmp = makeTempDir(t);
  const mockKeychain = createInMemoryBackend("keychain");
  const mockOp = new OnePasswordBackend({
    runCommand: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: "not installed" })
  });
  const store = new VaultStore({
    vaultDir: tmp,
    platform: "darwin",
    backends: { keychain: mockKeychain, "1password": mockOp }
  });

  const rawSecret = "NeverEverInArgvSecret!123";

  // 1. Refuse --value, -v, --password, and extra positional
  for (const badArgs of [
    ["set", "my-pass", "--value", rawSecret, "--json"],
    ["set", "my-pass", `--value=${rawSecret}`, "--json"],
    ["set", "my-pass", "-v", rawSecret, "--json"],
    ["set", "my-pass", "--password", rawSecret, "--json"],
    ["set", "my-pass", rawSecret, "--stdin", "--json"]
  ]) {
    const cap = captureIo();
    const code = await runVaultCli(badArgs, cap.io, { store, platform: "darwin" });
    assert.equal(code, 64, `expected exit 64 for ${badArgs.join(" ")}`);
    const parsed = JSON.parse(cap.err());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "VAULT_PLAINTEXT_ARGV_FORBIDDEN");
    assert.equal(cap.out().includes(rawSecret), false);
    assert.equal(cap.err().includes(rawSecret), false);
  }

  // 2. Refuse insecure POSIX permissions (0644) and symlinks on --value-file
  const insecureFile = path.join(tmp, "insecure.secret");
  fs.writeFileSync(insecureFile, `${rawSecret}\n`, { mode: 0o644 });
  if (process.platform !== "win32") fs.chmodSync(insecureFile, 0o644);
  {
    const cap = captureIo();
    const code = await runVaultCli(["set", "my-pass", "--value-file", insecureFile, "--json"], cap.io, {
      store,
      platform: "darwin",
      hostPlatform: "darwin",
      ...(process.platform === "win32"
        ? { lstatFn: async () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o100644, size: rawSecret.length + 1 }) }
        : {})
    });
    assert.equal(code, 64);
    assert.equal(JSON.parse(cap.err()).code, "VAULT_INSECURE_FILE_PERMISSIONS");
    assert.equal(cap.err().includes(rawSecret), false);
  }

  const secureFile = path.join(tmp, "secure.secret");
  fs.writeFileSync(secureFile, `${rawSecret}\n`, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(secureFile, 0o600);
  const symlinkFile = path.join(tmp, "link.secret");
  fs.symlinkSync(secureFile, symlinkFile);
  {
    const cap = captureIo();
    const code = await runVaultCli(["set", "my-pass", "--value-file", symlinkFile, "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 64);
    assert.equal(JSON.parse(cap.err()).code, "VAULT_INSECURE_FILE_PERMISSIONS");
  }

  // 3. Accept valid --value-file (0600 on POSIX, regular non-symlink on Windows) and NEVER emit secret anywhere
  {
    const cap = captureIo();
    const code = await runVaultCli(["set", "my-pass", "--kind", "password", "--value-file", secureFile, "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 0, cap.err());
    const res = JSON.parse(cap.out());
    assert.equal(res.ok, true);
    assert.equal(res.entry.alias, "my-pass");
    assert.equal(res.entry.provider, "keychain");
    assert.equal(res.entry.kind, "password");
    assert.equal(cap.out().includes(rawSecret), false);
    assert.equal(cap.err().includes(rawSecret), false);
    assert.equal(fs.readFileSync(store.indexPath, "utf8").includes(rawSecret), false);
  }

  // 4. Protect sibling Windows NTFS path: hostPlatform="win32" accepts 0666 regular files while still refusing symlinks
  {
    const cap = captureIo();
    const code = await runVaultCli(["set", "win-pass", "--kind", "password", "--value-file", insecureFile, "--json"], cap.io, {
      store,
      platform: "darwin",
      hostPlatform: "win32",
      lstatFn: async () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o100666, size: rawSecret.length + 1 })
    });
    assert.equal(code, 0, cap.err());
    assert.equal(cap.out().includes(rawSecret), false);
  }
});

test("ppilot vault set(--stdin), list, check, providers, bind-1password, delete(--dry-run/--yes) never leak plaintext", async (t) => {
  const tmp = makeTempDir(t);
  const mockKeychain = createInMemoryBackend("keychain");
  const mockOpCalls = [];
  const opResolvedVal = "OpSecretValue#998877";
  const totpSeed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const mockOp = new OnePasswordBackend({
    runCommand: async (req) => {
      mockOpCalls.push(req.args);
      if (req.args[0] === "--version") return { exitCode: 0, stdout: Buffer.from("2.30.0\n"), stderr: "" };
      if (req.args[0] === "read") return { exitCode: 0, stdout: Buffer.from(opResolvedVal), stderr: "" };
      throw new Error("unexpected op call");
    }
  });
  const store = new VaultStore({
    vaultDir: tmp,
    platform: "darwin",
    backends: { keychain: mockKeychain, "1password": mockOp }
  });

  // 1. set TOTP via --stdin
  {
    const cap = captureIo();
    const code = await runVaultCli(
      ["set", "github-2fa", "--kind", "totp", "--stdin", "--totp-algo", "sha1", "--totp-digits", "6", "--totp-period", "30", "--json"],
      cap.io,
      { store, platform: "darwin", stdin: Readable.from([`${totpSeed}\n`]) }
    );
    assert.equal(code, 0, cap.err());
    const out = JSON.parse(cap.out());
    assert.equal(out.entry.alias, "github-2fa");
    assert.equal(out.entry.kind, "totp");
    assert.deepEqual(out.entry.totp, { algorithm: "sha1", digits: 6, period: 30 });
    assert.equal(cap.out().includes(totpSeed), false);
  }

  // 2. bind-1password (does NOT invoke op read)
  {
    const cap = captureIo();
    const code = await runVaultCli(
      ["bind-1password", "corp-sso", "--ref", "op://Corp/SSO/password", "--kind", "password", "--json"],
      cap.io,
      { store, platform: "darwin" }
    );
    assert.equal(code, 0, cap.err());
    const out = JSON.parse(cap.out());
    assert.equal(out.entry.provider, "1password");
    assert.equal(out.entry.opRef, "op://Corp/SSO/password");
    assert.equal(mockOpCalls.length, 0, "bind-1password must not query 1Password");
  }

  // 3. providers (runs ONLY op --version, never queries vaults)
  {
    const cap = captureIo();
    const code = await runVaultCli(["providers", "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 0, cap.err());
    const out = JSON.parse(cap.out());
    assert.equal(out.defaultNativeProvider, "keychain");
    assert.equal(out.providers.keychain.available, true);
    assert.equal(out.providers["1password"].available, true);
    assert.deepEqual(mockOpCalls, [["--version"]]);
  }

  // 4. list (metadata only, zero secrets)
  {
    const cap = captureIo();
    const code = await runVaultCli(["list", "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 0);
    const out = JSON.parse(cap.out());
    assert.equal(out.count, 2);
    assert.deepEqual(out.items.map((x) => x.alias), ["corp-sso", "github-2fa"]);
    assert.equal(cap.out().includes(totpSeed), false);
    assert.equal(cap.out().includes(opResolvedVal), false);
  }

  // 5. check (verifies existence & resolvability, zero plaintext / zero TOTP code)
  {
    const cap = captureIo();
    const code = await runVaultCli(["check", "corp-sso", "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 0, cap.err());
    const out = JSON.parse(cap.out());
    assert.equal(out.ok, true);
    assert.equal(out.alias, "corp-sso");
    assert.equal(out.provider, "1password");
    assert.equal(out.resolvable, true);
    assert.equal(cap.out().includes(opResolvedVal), false);
  }
  {
    const cap = captureIo();
    const code = await runVaultCli(["check", "github-2fa", "--json"], cap.io, { store, platform: "darwin" });
    assert.equal(code, 0, cap.err());
    const out = JSON.parse(cap.out());
    assert.equal(out.ok, true);
    assert.equal(out.kind, "totp");
    assert.equal(out.resolvable, true);
    assert.equal(cap.out().includes(totpSeed), false);
    assert.equal("code" in out, false, "vault check must never return a TOTP code");
  }

  // 6. delete requires --yes unless --dry-run
  {
    const cap = captureIo();
    assert.equal(await runVaultCli(["delete", "github-2fa", "--json"], cap.io, { store, platform: "darwin" }), 64);
    assert.equal(JSON.parse(cap.err()).code, "VAULT_CONFIRMATION_REQUIRED");
  }
  {
    const cap = captureIo();
    assert.equal(await runVaultCli(["delete", "github-2fa", "--dry-run", "--json"], cap.io, { store, platform: "darwin" }), 0);
    const out = JSON.parse(cap.out());
    assert.equal(out.dryRun, true);
    assert.equal(out.deleted, false);
    assert.equal(out.exists, true);
  }
  {
    const cap = captureIo();
    assert.equal(await runVaultCli(["delete", "github-2fa", "--yes", "--json"], cap.io, { store, platform: "darwin" }), 0);
    const out = JSON.parse(cap.out());
    assert.equal(out.deleted, true);
    assert.equal(mockKeychain.map.has("github-2fa"), false);
  }

  // 7. Deleting a 1Password binding removes local metadata only (never touches remote op vault)
  const opCallsBeforeDelete = mockOpCalls.length;
  {
    const cap = captureIo();
    assert.equal(await runVaultCli(["delete", "corp-sso", "--yes", "--json"], cap.io, { store, platform: "darwin" }), 0);
    assert.equal(mockOpCalls.length, opCallsBeforeDelete);
  }

  // 8. Top-level CLI routes `ppilot vault --help` cleanly
  {
    const cap = captureIo();
    assert.equal(await runProfilePilotCli(["vault", "--help"], cap.io), 0);
    assert.match(cap.out(), /ppilot vault/);
    assert.match(cap.out(), /bind-1password/);
  }
});

test("lengthClass buckets and redactSecretText protect exact length and values", () => {
  assert.equal(classifySecretLength(0), "empty");
  assert.equal(classifySecretLength(6), "short");
  assert.equal(classifySecretLength(12), "medium");
  assert.equal(classifySecretLength(40), "long");
  assert.equal(classifySecretLength(128), "very_long");

  const secret = "MyUltraSecret!2026";
  const redacted = redactSecretText(`Error typing ${secret} (Bearer tok12345)`, [secret]);
  assert.equal(redacted.includes(secret), false);
  assert.equal(redacted.includes("tok12345"), false);
});

test("bundled profilepilot-cli.cjs enforces vault --value refusal and exposes vault/fill-secret help", (t) => {
  const { execFileSync, spawnSync } = require("node:child_process");
  const cliCjs = path.resolve(__dirname, "..", "dist", "main", "profilepilot-cli.cjs");
  if (!fs.existsSync(cliCjs)) return;

  const tmp = makeTempDir(t, "ppilot-cjs-vault-");
  const env = { ...process.env, PROFILEPILOT_VAULT_DIR: tmp, HOME: tmp };

  const helpOut = execFileSync(process.execPath, [cliCjs, "vault", "--help"], { encoding: "utf8", env });
  assert.match(helpOut, /ppilot vault/);
  assert.match(helpOut, /bind-1password/);

  const rawLeak = "BundledArgvForbidden999!";
  const refused = spawnSync(process.execPath, [cliCjs, "vault", "set", "demo", "--value", rawLeak, "--json"], {
    encoding: "utf8",
    env
  });
  assert.equal(refused.status, 64);
  assert.equal(refused.stdout.includes(rawLeak), false);
  assert.equal(refused.stderr.includes(rawLeak), false);
  assert.equal(JSON.parse(refused.stderr).code, "VAULT_PLAINTEXT_ARGV_FORBIDDEN");

  const listOut = execFileSync(process.execPath, [cliCjs, "vault", "list", "--json"], { encoding: "utf8", env });
  const listJson = JSON.parse(listOut);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.count, 0);

  const extHelp = execFileSync(process.execPath, [cliCjs, "browser", "fill-secret", "--help"], { encoding: "utf8", env });
  assert.match(extHelp, /fill-secret REF --secret ALIAS/);
  const gwHelp = execFileSync(process.execPath, [cliCjs, "browser", "--connection", "gateway", "fill-secret", "--help"], { encoding: "utf8", env });
  assert.match(gwHelp, /fill-secret REF --secret ALIAS/);
});
