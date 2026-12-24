const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { VaultStore } = require("../dist/main/vault/store.js");
const { dispatchRealKeystrokes, focusEditableElementInPage } = require("../dist/main/vault/keystroke.js");
const { generateTotp } = require("../dist/main/vault/totp.js");
const { NativeControlService, publicNativeObservation } = require("../dist/main/native-control/service.js");
const { BrowserEngine } = require("../dist/main/browser-engine/engine.js");
const { runBrowserCli } = require("../dist/main/browser-cli.js");
const { validateFlow, renderFlowTemplate } = require("../dist/main/flow/schema.js");
const { FlowStore } = require("../dist/main/flow/store.js");
const { runFlow } = require("../dist/main/flow/runner.js");
const { createProfilePilotBrowserExecutor } = require("../dist/main/flow/browser-adapter.js");

function makeTempDir(t, prefix = "ppilot-vault-int-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockVaultStore(dir, initialEntries = {}) {
  const secrets = new Map();
  const mockKeychain = {
    provider: "keychain",
    async isAvailable() { return { provider: "keychain", available: true }; },
    async set(alias, buf) { secrets.set(alias, Buffer.from(buf)); },
    async get(alias) { return secrets.has(alias) ? Buffer.from(secrets.get(alias)) : null; },
    async delete(alias) { return secrets.delete(alias); }
  };
  const store = new VaultStore({
    vaultDir: dir,
    platform: "darwin",
    backends: { keychain: mockKeychain }
  });
  const seed = async () => {
    for (const [alias, spec] of Object.entries(initialEntries)) {
      await store.set(alias, Buffer.from(spec.value, "utf8"), {
        kind: spec.kind || "password",
        ...(spec.totp ? { totp: spec.totp } : {})
      });
    }
  };
  return { store, seed, secrets };
}

// ============================================================================
// 1. Real Keystroke Dispatcher (`Input.dispatchKeyEvent` keyDown/char/keyUp)
// ============================================================================
test("dispatchRealKeystrokes emits keyDown/char/keyUp sequence with modifiers, --clear, and --submit", async () => {
  const events = [];
  await dispatchRealKeystrokes(
    async (method, params) => {
      assert.equal(method, "Input.dispatchKeyEvent");
      events.push(params);
    },
    "Ab!9",
    { clear: true, submit: true, platform: "darwin" }
  );

  // Clear: Meta+a keyDown/keyUp + Backspace keyDown/keyUp (4 events)
  assert.equal(events[0].type, "keyDown");
  assert.equal(events[0].key, "a");
  assert.equal(events[0].modifiers, 4); // Meta on darwin
  assert.equal(events[1].type, "keyUp");
  assert.equal(events[2].type, "keyDown");
  assert.equal(events[2].key, "Backspace");
  assert.equal(events[3].type, "keyUp");

  // Characters: each of "A", "b", "!", "9" -> keyDown (no text), char (with text), keyUp (no text)
  const charEvents = events.slice(4, 4 + 4 * 3);
  assert.equal(charEvents.length, 12);
  // 'A' -> Shift modifier (8)
  assert.equal(charEvents[0].type, "keyDown");
  assert.equal(charEvents[0].key, "A");
  assert.equal(charEvents[0].modifiers, 8);
  assert.equal(charEvents[0].text, undefined);
  assert.equal(charEvents[1].type, "char");
  assert.equal(charEvents[1].text, "A");
  assert.equal(charEvents[2].type, "keyUp");
  assert.equal(charEvents[2].text, undefined);

  // '!' -> Shift + Digit1
  assert.equal(charEvents[6].type, "keyDown");
  assert.equal(charEvents[6].code, "Digit1");
  assert.equal(charEvents[6].modifiers, 8);
  assert.equal(charEvents[7].type, "char");
  assert.equal(charEvents[7].text, "!");

  // Submit: Enter keyDown -> char(\r) -> keyUp
  const submitEvents = events.slice(16);
  assert.equal(submitEvents.length, 3);
  assert.equal(submitEvents[0].type, "keyDown");
  assert.equal(submitEvents[0].key, "Enter");
  assert.equal(submitEvents[1].type, "char");
  assert.equal(submitEvents[1].text, "\r");
  assert.equal(submitEvents[2].type, "keyUp");
  assert.equal(submitEvents[2].key, "Enter");
});

// ============================================================================
// 2. Extension Channel `fill-secret` (Mocked NativeBridge + VM DOM + VaultStore)
// ============================================================================
test("Extension NativeControlService fill-secret resolves secret internally, dispatches real keystrokes, redacts password values in observe, and rejects non-editable targets", async (t) => {
  const tmp = makeTempDir(t, "ppilot-ext-secret-");
  const secretPassword = "ExtPassword!2026#Safe";
  const totpSeed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const { store, seed } = createMockVaultStore(path.join(tmp, "vault"), {
    "github-pwd": { value: secretPassword, kind: "password" },
    "github-2fa": { value: totpSeed, kind: "totp", totp: { algorithm: "sha1", digits: 6, period: 30 } }
  });
  await seed();

  // Simulated browser DOM with a password input and a non-editable button
  const nodes = [];
  const dispatchedKeys = [];
  const focusEmulationCalls = [];

  class MockEl {
    constructor(tag, label, attrs = {}) {
      this.tagName = tag;
      this.label = label;
      this.type = attrs.type || (tag === "INPUT" ? "text" : "");
      this.attrs = attrs;
      this.isConnected = true;
      this.disabled = Boolean(attrs.disabled);
      this.readOnly = Boolean(attrs.readOnly);
      this.isContentEditable = Boolean(attrs.contenteditable);
      this.innerText = label;
      this.textContent = label;
      this._value = attrs.value || "";
      this.style = { cursor: "auto", display: "block", visibility: "visible", opacity: "1" };
    }
    get value() { return this._value; }
    set value(v) { this._value = v; }
    getAttribute(name) {
      if (name === "aria-label") return this.label;
      return this.attrs[name] ?? null;
    }
    getRootNode() { return doc; }
    matches(sel) { return sel === ":disabled" && this.disabled; }
    closest() { return null; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains(other) { return other === this; }
    getBoundingClientRect() { return { x: 10, y: 10, left: 10, top: 10, right: 200, bottom: 40, width: 190, height: 30 }; }
    scrollIntoView() {}
    focus() { doc.activeElement = this; }
    select() {}
  }

  const pwdInput = new MockEl("INPUT", "Password", { type: "password", id: "password", value: "PreExistingSecret!" });
  const submitBtn = new MockEl("BUTTON", "Sign In", { id: "signin-btn" });
  nodes.push(pwdInput, submitBtn);

  const doc = {
    title: "Login Page",
    body: { nodeType: 1, tagName: "BODY", childNodes: [], hasAttribute: () => false, getAttribute: () => null },
    activeElement: null,
    querySelectorAll: (sel) => {
      if (sel === "*") return nodes;
      if (sel === "[contenteditable]") return [];
      if (sel === "div,span,img,svg,li") return [];
      return nodes;
    },
    querySelector: (sel) => {
      if (sel === "#password" || sel === 'input[type="password"]') return pwdInput;
      if (sel === "#signin-btn") return submitBtn;
      return null;
    },
    getElementById: (id) => nodes.find((n) => n.attrs.id === id) || null,
    elementFromPoint: () => pwdInput
  };

  const vmCtx = vm.createContext({
    document: doc,
    location: { href: "https://login.example.test/" },
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (el) => el.style || { display: "block", visibility: "visible", opacity: "1", whiteSpace: "normal" },
    HTMLInputElement: MockEl,
    HTMLTextAreaElement: MockEl,
    HTMLSelectElement: MockEl
  });
  vmCtx.window = vmCtx;

  const profileId = "native:Default";
  const state = {
    profileId,
    connected: true,
    taskTabs: true,
    extensionVersion: "0.2.14",
    ownership: "agent",
    ownerSessionId: "s1",
    controlGeneration: "gen-1",
    tabId: 42,
    capabilities: ["tabs", "cdp", "cdpSessions", "history", "downloads", "sidePanel", "multiSession", "taskGroups", "frameSessionSnapshot"],
    sessions: [{ sessionId: "s1", ownership: "agent", controlGeneration: "gen-1", tabId: 42 }]
  };

  const bridge = {
    states: () => [state],
    onEvent: () => () => {},
    request: async (_pid, method, params) => {
      if (method === "claim") return { tabId: 42, profileId };
      if (method === "cdp") {
        const cdpMethod = params.method;
        const cdpParams = params.params || {};
        if (cdpMethod === "Page.enable" || cdpMethod === "Target.setAutoAttach") return {};
        if (cdpMethod === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-root", url: "https://login.example.test/", loaderId: "L1" }, childFrames: [] } };
        }
        if (cdpMethod === "Page.createIsolatedWorld") return { executionContextId: 1 };
        if (cdpMethod === "Emulation.setFocusEmulationEnabled") {
          focusEmulationCalls.push(cdpParams.enabled);
          return {};
        }
        if (cdpMethod === "Input.dispatchKeyEvent") {
          dispatchedKeys.push(cdpParams);
          if (cdpParams.type === "char" && typeof cdpParams.text === "string" && doc.activeElement === pwdInput) {
            pwdInput._value += cdpParams.text;
          } else if (cdpParams.type === "keyDown" && cdpParams.key === "Backspace" && doc.activeElement === pwdInput) {
            pwdInput._value = "";
          }
          return {};
        }
        if (cdpMethod === "Runtime.evaluate") {
          const val = vm.runInContext(cdpParams.expression, vmCtx);
          return { result: { value: val } };
        }
      }
      return {};
    }
  };

  const service = new NativeControlService(bridge, path.join(tmp, "native-root"), { vaultStore: store });
  t.after(() => service.close());

  // Claim + Observe: password input MUST be discoverable with ZERO value leakage!
  await service.request({ requestId: "r-claim", method: "claim", profileId, sessionId: "s1", params: { tabId: 42 } });
  const obs = await service.request({ requestId: "r-obs", method: "observe", profileId, sessionId: "s1", params: {} });
  const obsJson = JSON.stringify(obs);
  assert.equal(obsJson.includes("PreExistingSecret!"), false, "observe must NEVER expose password input value");
  const pwdCandidate = obs.fast.candidates.find((c) => c.inputType === "password");
  assert.ok(pwdCandidate, "Extension observe must expose password input ref for fill-secret");
  assert.equal(pwdCandidate.value, undefined, "password candidate must omit value");

  // Fill secret via ref with --clear and --submit
  const receipt = await service.request({
    requestId: "r-fill",
    method: "fill-secret",
    profileId,
    sessionId: "s1",
    params: {
      ref: pwdCandidate.ref,
      version: obs.version,
      secretAlias: "github-pwd",
      clear: true,
      submit: true
    }
  });

  // Verify redacted receipt contains ZERO plaintext and ZERO prefix/exact length
  const receiptJson = JSON.stringify(receipt);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.ref, pwdCandidate.ref);
  assert.equal(receipt.secretAlias, "github-pwd");
  assert.equal(receipt.redacted, true);
  assert.equal(receipt.lengthClass, "long");
  assert.equal(receipt.mode, "raw");
  assert.equal(receipt.cleared, true);
  assert.equal(receipt.submitted, true);
  assert.equal(receiptJson.includes(secretPassword), false);
  assert.equal(receiptJson.includes(secretPassword.slice(0, 4)), false);
  assert.equal("observation" in receipt, false, "fill-secret must not echo unredacted post-action observation");

  // Verify real keystrokes typed exact secret into DOM + Enter submit
  assert.equal(pwdInput._value, `${secretPassword}\r`);
  assert.deepEqual(focusEmulationCalls, [true, false]);
  assert.ok(dispatchedKeys.some((e) => e.type === "keyDown"));
  assert.ok(dispatchedKeys.some((e) => e.type === "char"));
  assert.ok(dispatchedKeys.some((e) => e.type === "keyUp"));

  // Verify TOTP injection via CSS selector works and never exposes the generated code
  dispatchedKeys.length = 0;
  pwdInput._value = "";
  const totpReceipt = await service.request({
    requestId: "r-totp",
    method: "fill-secret",
    profileId,
    sessionId: "s1",
    params: { ref: "#password", secretAlias: "github-2fa", totp: true }
  });
  assert.equal(totpReceipt.ok, true);
  assert.equal(totpReceipt.mode, "totp");
  assert.equal(totpReceipt.lengthClass, "short");
  assert.match(pwdInput._value, /^\d{6}$/, "typed TOTP must be 6 digits");
  assert.equal(JSON.stringify(totpReceipt).includes(pwdInput._value), false, "receipt must never contain generated TOTP code");

  // Verify non-editable element (<button>) is rejected BEFORE typing any keystrokes
  dispatchedKeys.length = 0;
  await assert.rejects(
    () => service.request({
      requestId: "r-bad-el",
      method: "fill-secret",
      profileId,
      sessionId: "s1",
      params: { ref: "#signin-btn", secretAlias: "github-pwd" }
    }),
    /不可编辑|not-editable/
  );
  assert.equal(dispatchedKeys.length, 0, "no keystrokes may be dispatched to non-editable elements");

  // Verify plaintext --value is refused at service layer too
  await assert.rejects(
    () => service.request({
      requestId: "r-plain",
      method: "fill-secret",
      profileId,
      sessionId: "s1",
      params: { ref: "#password", secretAlias: "github-pwd", value: secretPassword }
    }),
    (err) => err.code === "VAULT_PLAINTEXT_ARGV_FORBIDDEN"
  );
});

// ============================================================================
// 3. Gateway Channel `fill-secret` (BrowserEngine + CLI Route Parity)
// ============================================================================
test("Gateway CLI routing and BrowserEngine fill-secret inject real CDP keystrokes with zero plaintext leak", async (t) => {
  // Verify browser-cli routes Gateway fill-secret cleanly (hoisting trailing --json without eating --secret value)
  const routedCalls = [];
  const io = { stdout: { write() {} }, stderr: { write() {} } };
  const exitCode = await runBrowserCli(
    ["--session", "task-1", "--cdp", "9223", "fill-secret", "@e4", "--secret", "github-pwd", "--clear", "--submit", "--json"],
    io,
    {},
    {
      executable: () => "/mock/driver",
      gateway: async (args) => { routedCalls.push(args); return 0; }
    }
  );
  assert.equal(exitCode, 0);
  assert.deepEqual(routedCalls[0], [
    "--session", "task-1", "--cdp", "9223", "--json", "fill-secret", "@e4", "--secret", "github-pwd", "--clear", "--submit"
  ]);

  // Test BrowserEngine.fillSecret directly with mocked connected page + CDP keystroke dispatcher
  const tmp = makeTempDir(t, "ppilot-gw-secret-");
  const secretValue = "GwSecret!Pass42";
  const { store, seed } = createMockVaultStore(path.join(tmp, "vault"), {
    "gw-pass": { value: secretValue, kind: "password" }
  });
  await seed();

  const cdpKeys = [];
  const engine = new BrowserEngine({
    vaultStore: store,
    cdpKeyDispatcher: async (method, params) => {
      assert.equal(method, "Input.dispatchKeyEvent");
      cdpKeys.push(params);
    }
  });

  // Wire minimal connected browser/frame/transport mock onto BrowserEngine
  let elementEditable = true;
  const fakeLocator = {
    waitFor: async () => {},
    evaluate: async (fn, opts) => {
      // Verify focusEditableElementInPage logic directly on mock DOM node
      assert.equal(fn, focusEditableElementInPage);
      return elementEditable ? { ok: true, tag: "INPUT", inputType: "password" } : { ok: false, reason: "readonly" };
    }
  };
  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout: () => {} };
  engine.page = { isClosed: () => false, url: () => "https://gw.example.test", title: async () => "GW" };
  engine.frame = { isDetached: () => false, locator: () => fakeLocator };
  engine.transport = { request: async () => ({}), isOpen: () => true };
  engine.selectedTargetId = "target-1";
  engine.connectionStage = "connected";

  const receipt = await engine.execute({
    session: "task-1",
    args: ["fill-secret", "#password", "--secret", "gw-pass", "--clear", "--submit"],
    json: true,
    timeout: 15000
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.ref, "#password");
  assert.equal(receipt.secretAlias, "gw-pass");
  assert.equal(receipt.redacted, true);
  assert.equal(receipt.lengthClass, "medium");
  assert.equal(receipt.cleared, true);
  assert.equal(receipt.submitted, true);
  assert.equal("observation" in receipt, false);
  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes(secretValue), false);
  assert.equal(serialized.includes(secretValue.slice(0, 3)), false);

  const typedChars = cdpKeys.filter((e) => e.type === "char").map((e) => e.text).join("");
  assert.equal(typedChars, `${secretValue}\r`);

  // Non-editable (readonly) element fails BEFORE resolving/typing any secret
  cdpKeys.length = 0;
  elementEditable = false;
  await assert.rejects(
    () => engine.execute({
      session: "task-1",
      args: ["fill-secret", "#password", "--secret", "gw-pass"],
      json: true,
      timeout: 15000
    }),
    (err) => err.code === "BROWSER_ELEMENT_NOT_EDITABLE"
  );
  assert.equal(cdpKeys.length, 0);

  // Plaintext --value is refused
  await assert.rejects(
    () => engine.execute({
      session: "task-1",
      args: ["fill-secret", "#password", "--value", secretValue],
      json: true,
      timeout: 15000
    }),
    (err) => err.code === "VAULT_PLAINTEXT_ARGV_FORBIDDEN"
  );
});

// ============================================================================
// 4. Flow Integration (`{{secret:vault/<alias>}}`, `{{totp:vault/<alias>}}` + Legacy `{{secret:slotName}}`)
// ============================================================================
test("Flow schema validates vault secret/totp refs while preserving legacy memory-slot validation", () => {
  const flowDef = {
    version: 1,
    flowVersion: 1,
    name: "vault-login-flow",
    revision: "rev-1",
    description: "Login using local credential vault and legacy OTP slot",
    allowedOrigins: ["https://auth.example.test"],
    parameters: {
      username: { type: "string", required: true },
      legacyToken: { type: "string", required: true, secret: true }
    },
    steps: [
      {
        id: "open-login",
        route: "browser",
        effect: "read",
        healPolicy: "never",
        intent: "Open login page",
        op: { kind: "open", url: "https://auth.example.test/login" }
      },
      {
        id: "fill-pwd",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill password from local vault",
        locator: { browser: { role: "textbox", name: "Password" } },
        op: { kind: "fill", value: "{{secret:vault/github-pwd}}" }
      },
      {
        id: "fill-totp",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill TOTP from local vault",
        locator: { browser: { role: "textbox", name: "Authenticator Code" } },
        op: { kind: "fill", value: "{{totp:vault/github-2fa}}" }
      },
      {
        id: "fill-legacy",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill legacy secret param slot",
        locator: { browser: { role: "textbox", name: "Legacy Token" } },
        op: { kind: "fill", value: "{{secret:legacyToken}}" }
      }
    ]
  };

  const validated = validateFlow(flowDef);
  assert.equal(validated.ok, true, JSON.stringify(validated.errors));

  // Protect sibling branch B: undeclared legacy memory slot {{secret:missingSlot}} MUST still fail!
  const brokenLegacy = structuredClone(flowDef);
  brokenLegacy.steps[3].op.value = "{{secret:missingSlot}}";
  const badRes = validateFlow(brokenLegacy);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.code === "FLOW_UNKNOWN_SECRET_SLOT"));
});

test("Flow runner dry-run never touches vault; live run resolves vault/totp/legacy secrets and scrubs all receipts", async (t) => {
  const tmp = makeTempDir(t, "ppilot-flow-vault-");
  const vaultPassword = "FlowVaultSecret!8899";
  const totpSeed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const legacySecret = "LegacyMemorySlot!5544";
  const { store: vaultStore, seed } = createMockVaultStore(path.join(tmp, "vault"), {
    "github-pwd": { value: vaultPassword, kind: "password" },
    "github-2fa": { value: totpSeed, kind: "totp", totp: { algorithm: "sha1", digits: 6, period: 30 } }
  });
  await seed();

  const flowStore = new FlowStore(path.join(tmp, "flows"));
  const flowDef = {
    version: 1,
    flowVersion: 1,
    name: "vault-run-test",
    revision: "rev-1",
    description: "Test vault + legacy secret slots",
    allowedOrigins: ["https://auth.example.test"],
    parameters: {
      legacyToken: { type: "string", required: true, secret: true }
    },
    steps: [
      {
        id: "fill-pwd",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill password",
        locator: { browser: { role: "textbox", name: "Password" } },
        op: { kind: "fill", value: "{{secret:vault/github-pwd}}" }
      },
      {
        id: "fill-totp",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill TOTP",
        locator: { browser: { role: "textbox", name: "2FA Code" } },
        op: { kind: "fill", value: "{{totp:vault/github-2fa}}" }
      },
      {
        id: "fill-legacy",
        route: "browser",
        effect: "idempotent_write",
        healPolicy: "never",
        intent: "Fill legacy secret",
        locator: { browser: { role: "textbox", name: "Token" } },
        op: { kind: "fill", value: "{{secret:legacyToken}}" }
      }
    ]
  };

  // 1. Dry-run never touches vault and masks all summaries
  const dryRes = await runFlow(flowDef, {
    dryRun: true,
    params: { legacyToken: legacySecret },
    store: flowStore
  });
  assert.equal(dryRes.ok, true);
  assert.match(dryRes.plan[0].opSummary, /REDACTED_VAULT_SECRET:github-pwd/);
  assert.match(dryRes.plan[1].opSummary, /REDACTED_VAULT_TOTP:github-2fa/);
  assert.match(dryRes.plan[2].opSummary, /REDACTED_SECRET:legacyToken/);
  assert.equal(JSON.stringify(dryRes).includes(vaultPassword), false);
  assert.equal(JSON.stringify(dryRes).includes(legacySecret), false);

  // 2. Live execution with mock adapter: resolves vault password, live TOTP, and legacy slot, scrubs receipt & disk
  const executed = [];
  const obs = {
    route: "browser",
    version: "v1",
    at: new Date().toISOString(),
    url: "https://auth.example.test/login",
    elements: [
      { ref: "e1", role: "textbox", name: "Password", visible: true },
      { ref: "e2", role: "textbox", name: "2FA Code", visible: true },
      { ref: "e3", role: "textbox", name: "Token", visible: true }
    ]
  };
  const liveRes = await runFlow(flowDef, {
    params: { legacyToken: legacySecret },
    store: flowStore,
    vaultStore,
    saveReceipt: true,
    adapter: {
      async observe() { return obs; },
      async execute(req) {
        executed.push(req);
        return { ok: true, actionOutcome: "completed", observation: obs };
      },
      async waitSmsCode() { return { ok: false }; }
    }
  });

  assert.equal(liveRes.ok, true, liveRes.message);
  assert.equal(executed.length, 3);
  assert.equal(executed[0].value, vaultPassword);
  assert.equal(executed[0].maskedValue, "<REDACTED_VAULT_SECRET:github-pwd>");
  assert.match(executed[1].value, /^\d{6}$/);
  assert.equal(executed[1].maskedValue, "<REDACTED_VAULT_TOTP:github-2fa>");
  assert.equal(executed[2].value, legacySecret);
  assert.equal(executed[2].maskedValue, "<REDACTED_SECRET:legacyToken>");

  // Verify ZERO plaintext in returned result AND on-disk receipt.json
  const serializedResult = JSON.stringify(liveRes);
  const receiptOnDisk = fs.readFileSync(liveRes.receiptPath, "utf8");
  for (const leak of [vaultPassword, executed[1].value, totpSeed, legacySecret]) {
    assert.equal(serializedResult.includes(leak), false, `result leaked secret`);
    assert.equal(receiptOnDisk.includes(leak), false, `receipt on disk leaked secret`);
  }

  // 3. Browser adapter native zero-plaintext delegation path (Extension & Gateway)
  const nativeCalls = [];
  const extExec = createProfilePilotBrowserExecutor({
    session: "flow-s1",
    profile: "native:Default",
    ensureBrowserServiceFn: async () => ({}),
    requestNativeControlFn: async (cmd) => {
      nativeCalls.push(cmd);
      return { ok: true, actionOutcome: "completed", redacted: true };
    }
  });
  const extRes = await extExec.execute({
    stepId: "s1",
    route: "browser",
    opKind: "fill",
    ref: "e1",
    version: "v1",
    clearFirst: true,
    vaultSecret: { alias: "github-pwd", totp: false }
  });
  assert.equal(extRes.ok, true);
  assert.equal(nativeCalls[0].method, "fill-secret");
  assert.deepEqual(nativeCalls[0].params, {
    ref: "e1",
    version: "v1",
    secretAlias: "github-pwd",
    totp: false,
    clear: true,
    submit: false
  });

  const gwCalls = [];
  const gwExec = createProfilePilotBrowserExecutor({
    cdpPort: 9223,
    session: "flow-gw",
    runBrowserCliFn: async (args, io) => {
      gwCalls.push(args);
      io.stdout.write(JSON.stringify({ ok: true, ref: "e2", secretAlias: "github-2fa", redacted: true, lengthClass: "short" }) + "\n");
      return 0;
    }
  });
  const gwRes = await gwExec.execute({
    stepId: "s2",
    route: "browser",
    opKind: "fill",
    ref: "e2",
    vaultSecret: { alias: "github-2fa", totp: true }
  });
  assert.equal(gwRes.ok, true);
  assert.deepEqual(gwCalls[0], ["--session", "flow-gw", "--cdp", "9223", "fill-secret", "@e2", "--secret", "github-2fa", "--totp"]);
});
