const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

const build = process.env.PP_CONTROL_BUILD || path.resolve("dist");
const { parseBrowserActInput } = require(path.join(build, "shared/browser-act-contract"));
const {
  classifyConfirmedNonExecution,
  relocateBrowserActTarget,
  runGatedBrowserAct
} = require(path.join(build, "shared/browser-act-gate"));
const {
  browserCommandHelp,
  browserRouteCommands,
  getCommandSchema
} = require(path.join(build, "shared/browser-command-contract"));
const { controlRecovery } = require(path.join(build, "shared/control-recovery"));
const { normalizeCommonInput } = require(path.join(build, "main/browser-engine/common-input"));
const { BrowserEngine } = require(path.join(build, "main/browser-engine/engine"));
const { EngineError } = require(path.join(build, "main/browser-engine/arguments"));
const { NativeControlService } = require(path.join(build, "main/native-control/service"));
const { NATIVE_REQUIRED_CAPABILITIES } = require(path.join(build, "main/tasks/native-compatibility"));
const { runBrowserCli } = require(path.join(build, "main/browser-cli"));

function createFakeGatewayEngine({ snapshots, locatorFactory }) {
  const engine = new BrowserEngine();
  let snapshotIndex = 0;
  const snapshotCalls = [];
  const frame = {
    isDetached: () => false,
    url: () => "https://example.test/app",
    evaluate: async () => undefined,
    locator: (sel) => locatorFactory(sel)
  };
  const page = {
    isClosed: () => false,
    mainFrame: () => frame,
    url: () => "https://example.test/app",
    title: async () => "Fixture App",
    keyboard: { press: async () => {} },
    waitForTimeout: async () => {},
    ariaSnapshot: async () => {
      const idx = Math.min(snapshotIndex, snapshots.length - 1);
      snapshotIndex += 1;
      snapshotCalls.push(idx);
      return snapshots[idx];
    },
    getByRef: (source) => locatorFactory(source, snapshotIndex)
  };
  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout() {} };
  engine.transport = { request: async () => ({}), isOpen: () => true };
  engine.page = page;
  engine.frame = frame;
  return { engine, page, frame, snapshotCalls };
}

function createFakeNativeService(t, { observeImpl, executeImpl, uploadImpl, checkVisibilityImpl }) {
  const state = {
    profileId: "native:Default",
    connected: true,
    ownership: "agent",
    ownerSessionId: "s-act",
    tabId: 7,
    taskTabs: true,
    extensionVersion: "0.2.15",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession"],
    controlGeneration: "gen-1",
    sessions: [
      {
        sessionId: "s-act",
        ownership: "agent",
        pausedByBrowser: false,
        tabId: 7,
        tabs: [7],
        controlGeneration: "gen-1"
      }
    ]
  };
  const bridge = {
    states: () => [state],
    onEvent: () => () => {},
    request: async (_profile, method) => {
      if (method === "claim") return { ok: true, tabId: 7 };
      return {};
    }
  };
  const service = new NativeControlService(bridge, os.tmpdir());
  t.after(() => service.close());
  service.browser.observe = observeImpl;
  service.browser.execute = executeImpl;
  if (uploadImpl) service.browser.uploadFiles = uploadImpl;
  service.browser.checkRefVisibility = checkVisibilityImpl || (async () => undefined);
  return { service, state };
}

test("browser act contract validates inputs, exposes dual-route schema, and preserves legacy action", () => {
  const parsed = parseBrowserActInput({
    kind: "click",
    observationVersion: "obs-v1",
    snapshotGeneration: 3,
    ref: "@e12",
    target: { role: "button", name: "Submit" }
  });
  assert.deepEqual(parsed, {
    kind: "click",
    observationVersion: "obs-v1",
    snapshotGeneration: 3,
    ref: "@e12",
    requireVisible: true,
    relocate: true,
    target: { role: "button", name: "Submit" }
  });

  // Upload defaults requireVisible to false (hidden file inputs), while still allowing explicit opt-in.
  const uploadParsed = parseBrowserActInput({
    kind: "upload",
    observationVersion: "obs-v1",
    ref: "e3",
    files: ["/tmp/demo.txt"]
  });
  assert.equal(uploadParsed.requireVisible, false);

  // Version alias accepted when observationVersion is omitted; conflicting versions rejected.
  assert.equal(
    parseBrowserActInput({ kind: "click", version: "obs-v2", ref: "e1" }).observationVersion,
    "obs-v2"
  );
  for (const invalid of [
    null,
    [],
    { kind: "click", ref: "e1" },
    { kind: "click", observationVersion: "v1", version: "v2", ref: "e1" },
    { kind: "click", observationVersion: "v1", snapshotGeneration: 0, ref: "e1" },
    { kind: "click", observationVersion: "v1", snapshotGeneration: 1, generation: 2, ref: "e1" },
    { kind: "click", observationVersion: "v1", ref: "#css-not-ref" },
    { kind: "click", observationVersion: "v1", ref: "e1", target: { x: 10 } },
    { kind: "click", observationVersion: "v1", ref: "e1", requireVisible: "yes" },
    { kind: "click", observationVersion: "v1", ref: "e1", relocate: "yes" }
  ]) {
    assert.throws(() => parseBrowserActInput(invalid), { code: "BROWSER_INVALID_ARGUMENTS" });
  }

  // Both gateway and extension routes advertise `act` while keeping `action` intact.
  for (const connection of ["extension", "gateway"]) {
    assert.ok(browserRouteCommands(connection).act);
    assert.ok(browserRouteCommands(connection).action);
    assert.ok(getCommandSchema(connection, "act"));
    assert.match(browserCommandHelp(connection, "act"), /observationVersion/);
    assert.match(browserCommandHelp(connection, "action"), /FROM_OBSERVE/);
  }

  // common-input normalizes both `act` and legacy `action`.
  const normAct = normalizeCommonInput([
    "act",
    "--params",
    JSON.stringify({ kind: "click", observationVersion: "v1", ref: "e1" })
  ]);
  assert.equal(normAct[0], "act");
  assert.equal(JSON.parse(normAct[2]).observationVersion, "v1");

  const normLegacy = normalizeCommonInput([
    "action",
    "--params",
    JSON.stringify({ kind: "click", version: "v1", ref: "e1" })
  ]);
  assert.equal(normLegacy[0], "action");
  assert.equal(JSON.parse(normLegacy[2]).version, "v1");

  // Recovery contract marks visibility / missing-element failures as confirmed not-executed.
  for (const code of [
    "BROWSER_ELEMENT_NOT_VISIBLE",
    "NATIVE_ELEMENT_NOT_VISIBLE",
    "BROWSER_ELEMENT_NOT_FOUND",
    "NATIVE_ELEMENT_NOT_FOUND"
  ]) {
    const rec = controlRecovery(code);
    assert.equal(rec.stage, "observation");
    assert.equal(rec.actionOutcome, "not-executed");
    assert.equal(rec.nextStep, "reobserve");
    assert.equal(rec.automaticReplay, false);
  }
});

test("gateway browser act executes on valid observationVersion and rejects stale version/generation", async () => {
  const clicks = [];
  const visibilityChecks = [];
  const { engine, snapshotCalls } = createFakeGatewayEngine({
    snapshots: ['- button "Save" [ref=s1]'],
    locatorFactory: (source) => ({
      isVisible: async () => {
        visibilityChecks.push(source);
        return true;
      },
      boundingBox: async () => ({ x: 10, y: 20, width: 80, height: 32 }),
      click: async () => {
        clicks.push(source);
      }
    })
  });

  const observed = await engine.execute({
    session: "s1",
    json: true,
    timeout: 5000,
    args: ["observe"]
  });
  const ref = observed.fast.candidates[0].ref;
  assert.equal(observed.snapshotGeneration, 1);

  // Stale observationVersion is rejected BEFORE visibility check, relocation, or dispatch.
  await assert.rejects(
    engine.execute({
      session: "s1",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: [
        "act",
        "--params",
        JSON.stringify({ kind: "click", observationVersion: "stale-version", ref })
      ]
    }),
    (err) => err.code === "BROWSER_STALE_REF"
  );
  assert.equal(visibilityChecks.length, 0);
  assert.equal(clicks.length, 0);
  assert.equal(snapshotCalls.length, 1);

  // Stale snapshotGeneration is also rejected even when observationVersion matches.
  await assert.rejects(
    engine.execute({
      session: "s1",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: [
        "act",
        "--params",
        JSON.stringify({
          kind: "click",
          observationVersion: observed.version,
          snapshotGeneration: observed.snapshotGeneration + 99,
          ref
        })
      ]
    }),
    (err) => err.code === "BROWSER_STALE_REF"
  );
  assert.equal(clicks.length, 0);

  // Valid observationVersion + snapshotGeneration passes visibility gate and dispatches once.
  const acted = await engine.execute({
    session: "s1",
    json: true,
    timeout: 5000,
    observeAfterAction: false,
    args: [
      "act",
      "--params",
      JSON.stringify({
        kind: "click",
        observationVersion: observed.version,
        snapshotGeneration: observed.snapshotGeneration,
        ref
      })
    ]
  });
  assert.equal(acted.actionOutcome, "completed");
  assert.equal(acted.observationVersion, observed.version);
  assert.equal(acted.snapshotGeneration, 1);
  assert.equal(acted.visibilityChecked, true);
  assert.equal(acted.relocated, false);
  assert.equal(acted.relocationCount, 0);
  assert.equal(acted.resolvedRef, ref);
  assert.deepEqual(clicks, ["s1"]);

  // Observation version is consumed after act: reusing it fails closed as stale.
  await assert.rejects(
    engine.execute({
      session: "s1",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: [
        "act",
        "--params",
        JSON.stringify({ kind: "click", observationVersion: observed.version, ref })
      ]
    }),
    (err) => err.code === "BROWSER_STALE_REF"
  );
  assert.equal(clicks.length, 1);
});

test("gateway browser act performs bounded single relocation ONLY on confirmed pre-action visibility failure", async () => {
  const clicks = [];
  const { engine, snapshotCalls } = createFakeGatewayEngine({
    snapshots: [
      '- button "Confirm" [ref=s1]',
      '- button "Confirm" [ref=s2]'
    ],
    locatorFactory: (source) => ({
      isVisible: async () => source === "s2",
      boundingBox: async () => (source === "s2" ? { x: 12, y: 24, width: 100, height: 36 } : null),
      click: async () => {
        clicks.push(source);
      }
    })
  });

  const observed = await engine.execute({
    session: "s2",
    json: true,
    timeout: 5000,
    args: ["observe"]
  });
  const initialRef = observed.fast.candidates[0].ref;

  const acted = await engine.execute({
    session: "s2",
    json: true,
    timeout: 5000,
    observeAfterAction: false,
    args: [
      "act",
      "--params",
      JSON.stringify({ kind: "click", observationVersion: observed.version, ref: initialRef })
    ]
  });

  assert.equal(acted.actionOutcome, "completed");
  assert.equal(acted.relocated, true);
  assert.equal(acted.relocationCount, 1);
  assert.equal(acted.relocationReason, "not-visible");
  assert.equal(acted.previousRef, initialRef);
  assert.notEqual(acted.resolvedRef, initialRef);
  assert.equal(acted.previousObservationVersion, observed.version);
  assert.notEqual(acted.observationVersion, observed.version);
  assert.equal(acted.snapshotGeneration, 2);
  assert.deepEqual(clicks, ["s2"]);
  assert.equal(snapshotCalls.length, 2, "initial observe + strictly 1 bounded relocate snapshot");
});

test("gateway browser act bounds relocation to 1 attempt and fails closed on persistent invisibility, ambiguity, or relocate=false", async () => {
  // Case 1: still invisible after 1 relocation -> fails with BROWSER_ELEMENT_NOT_VISIBLE, zero clicks, no 2nd relocate.
  {
    const clicks = [];
    const { engine, snapshotCalls } = createFakeGatewayEngine({
      snapshots: [
        '- button "Submit" [ref=s1]',
        '- button "Submit" [ref=s2]',
        '- button "Submit" [ref=s3]'
      ],
      locatorFactory: () => ({
        isVisible: async () => false,
        boundingBox: async () => null,
        click: async () => { clicks.push("clicked"); }
      })
    });
    const obs = await engine.execute({ session: "b1", json: true, timeout: 5000, args: ["observe"] });
    const ref = obs.fast.candidates[0].ref;
    await assert.rejects(
      engine.execute({
        session: "b1",
        json: true,
        timeout: 5000,
        observeAfterAction: false,
        args: ["act", "--params", JSON.stringify({ kind: "click", observationVersion: obs.version, ref })]
      }),
      (err) => err.code === "BROWSER_ELEMENT_NOT_VISIBLE"
    );
    assert.equal(clicks.length, 0);
    assert.equal(snapshotCalls.length, 2, "must stop after 1 bounded relocation attempt");
  }

  // Case 2: ambiguous fresh candidates -> fails closed with BROWSER_ELEMENT_NOT_FOUND, zero clicks.
  {
    const clicks = [];
    const { engine, snapshotCalls } = createFakeGatewayEngine({
      snapshots: [
        '- button "Delete" [ref=s1]',
        '- button "Delete" [ref=s2]\n- button "Delete" [ref=s3]'
      ],
      locatorFactory: (source) => ({
        isVisible: async () => source !== "s1",
        boundingBox: async () => ({ x: 0, y: 0, width: 40, height: 20 }),
        click: async () => { clicks.push(source); }
      })
    });
    const obs = await engine.execute({ session: "b2", json: true, timeout: 5000, args: ["observe"] });
    const ref = obs.fast.candidates[0].ref;
    await assert.rejects(
      engine.execute({
        session: "b2",
        json: true,
        timeout: 5000,
        observeAfterAction: false,
        args: ["act", "--params", JSON.stringify({ kind: "click", observationVersion: obs.version, ref })]
      }),
      (err) => err.code === "BROWSER_ELEMENT_NOT_FOUND" && /歧义/.test(err.message)
    );
    assert.equal(clicks.length, 0);
    assert.equal(snapshotCalls.length, 2);
  }

  // Case 3: relocate: false disables relocation completely.
  {
    const clicks = [];
    const { engine, snapshotCalls } = createFakeGatewayEngine({
      snapshots: ['- button "Confirm" [ref=s1]', '- button "Confirm" [ref=s2]'],
      locatorFactory: (source) => ({
        isVisible: async () => source === "s2",
        boundingBox: async () => ({ x: 0, y: 0, width: 40, height: 20 }),
        click: async () => { clicks.push(source); }
      })
    });
    const obs = await engine.execute({ session: "b3", json: true, timeout: 5000, args: ["observe"] });
    const ref = obs.fast.candidates[0].ref;
    await assert.rejects(
      engine.execute({
        session: "b3",
        json: true,
        timeout: 5000,
        observeAfterAction: false,
        args: [
          "act",
          "--params",
          JSON.stringify({ kind: "click", observationVersion: obs.version, ref, relocate: false })
        ]
      }),
      (err) => err.code === "BROWSER_ELEMENT_NOT_VISIBLE"
    );
    assert.equal(clicks.length, 0);
    assert.equal(snapshotCalls.length, 1, "relocate=false must not reobserve");
  }
});

test("gateway browser act NEVER replays or relocates on unknown/ambiguous post-dispatch outcomes", async () => {
  for (const [label, dispatchError] of [
    ["timeout after dispatch", new EngineError("Browser command timed out", "BROWSER_COMMAND_TIMEOUT")],
    ["lost response / disconnect", new EngineError("Connection closed before response", "BROWSER_DISCONNECTED")],
    ["misleading stale code thrown after dispatch started", new EngineError("Element detached mid-click", "BROWSER_STALE_REF")]
  ]) {
    let dispatchCount = 0;
    const { engine, snapshotCalls } = createFakeGatewayEngine({
      snapshots: ['- button "Pay Now" [ref=s1]', '- button "Pay Now" [ref=s2]'],
      locatorFactory: () => ({
        isVisible: async () => true,
        boundingBox: async () => ({ x: 10, y: 10, width: 120, height: 40 }),
        click: async () => {
          dispatchCount += 1;
          throw dispatchError;
        }
      })
    });
    const obs = await engine.execute({ session: "nr", json: true, timeout: 5000, args: ["observe"] });
    const ref = obs.fast.candidates[0].ref;
    await assert.rejects(
      engine.execute({
        session: "nr",
        json: true,
        timeout: 5000,
        observeAfterAction: false,
        args: ["act", "--params", JSON.stringify({ kind: "click", observationVersion: obs.version, ref })]
      }),
      (err) => err.code === dispatchError.code,
      label
    );
    assert.equal(dispatchCount, 1, `${label}: dispatch must NEVER be replayed`);
    assert.equal(snapshotCalls.length, 1, `${label}: must NEVER reobserve/relocate after dispatch`);
  }

  // Non-confirmed transport failure during visibility probe also MUST NOT relocate.
  let probeCalls = 0;
  const { engine, snapshotCalls } = createFakeGatewayEngine({
    snapshots: ['- button "Pay Now" [ref=s1]', '- button "Pay Now" [ref=s2]'],
    locatorFactory: () => ({
      isVisible: async () => {
        probeCalls += 1;
        throw new EngineError("Transport lost during probe", "BROWSER_DISCONNECTED");
      },
      boundingBox: async () => ({ x: 10, y: 10, width: 120, height: 40 }),
      click: async () => {
        throw new Error("must not dispatch");
      }
    })
  });
  const obs = await engine.execute({ session: "nr-probe", json: true, timeout: 5000, args: ["observe"] });
  const ref = obs.fast.candidates[0].ref;
  await assert.rejects(
    engine.execute({
      session: "nr-probe",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: ["act", "--params", JSON.stringify({ kind: "click", observationVersion: obs.version, ref })]
    }),
    (err) => err.code === "BROWSER_DISCONNECTED"
  );
  assert.equal(probeCalls, 1);
  assert.equal(snapshotCalls.length, 1);
});

test("Fix-A-Protect-B: legacy gateway `action` remains 100% unchanged alongside `act`", async () => {
  const clicks = [];
  let isVisibleCalled = false;
  const { engine, snapshotCalls } = createFakeGatewayEngine({
    snapshots: ['- button "Legacy" [ref=s1]'],
    locatorFactory: (source) => ({
      isVisible: async () => {
        isVisibleCalled = true;
        return false;
      },
      click: async () => {
        clicks.push(source);
      }
    })
  });

  const obs = await engine.execute({ session: "leg", json: true, timeout: 5000, args: ["observe"] });
  const ref = obs.fast.candidates[0].ref;

  // Legacy `action` uses `version` (no observationVersion), does not invoke visibility gate, does not relocate.
  const res = await engine.execute({
    session: "leg",
    json: true,
    timeout: 5000,
    observeAfterAction: false,
    args: ["action", "--params", JSON.stringify({ kind: "click", version: obs.version, ref })]
  });
  assert.deepEqual(res, { action: "click", actionOutcome: "completed", nextStep: "reobserve" });
  assert.equal(isVisibleCalled, false, "legacy action must not be altered by Stage 2 visibility gate");
  assert.deepEqual(clicks, ["s1"]);
  assert.equal(snapshotCalls.length, 1);

  // Stale legacy `action` still fails with BROWSER_STALE_REF.
  await assert.rejects(
    engine.execute({
      session: "leg",
      json: true,
      timeout: 5000,
      observeAfterAction: false,
      args: ["action", "--params", JSON.stringify({ kind: "click", version: obs.version, ref })]
    }),
    (err) => err.code === "BROWSER_STALE_REF"
  );
});

test("extension NativeControlService `act` enforces observationVersion, visibility + bounded relocate, no-replay, and preserves legacy `action`", async (t) => {
  let observeCalls = 0;
  const executed = [];
  const observations = [
    {
      version: "ext-v1",
      at: "2026-12-23T00:00:00.000Z",
      url: "https://app.test",
      title: "App",
      snapshot: "App",
      fast: {
        candidates: [
          { ref: "e1", role: "button", label: "Continue", kind: "click", offscreen: true }
        ]
      }
    },
    {
      version: "ext-v2",
      at: "2026-12-23T00:00:01.000Z",
      url: "https://app.test",
      title: "App",
      snapshot: "App",
      fast: {
        candidates: [
          { ref: "e9", role: "button", label: "Continue", kind: "click", offscreen: false }
        ]
      }
    },
    {
      version: "ext-v3",
      at: "2026-12-23T00:00:02.000Z",
      url: "https://app.test",
      title: "App",
      snapshot: "App After",
      fast: {
        candidates: [
          { ref: "e10", role: "button", label: "Done", kind: "click", offscreen: false }
        ]
      }
    },
    {
      version: "ext-v4",
      at: "2026-12-23T00:00:03.000Z",
      url: "https://app.test",
      title: "App",
      snapshot: "App Legacy",
      fast: {
        candidates: [
          { ref: "e11", role: "button", label: "Done", kind: "click", offscreen: false }
        ]
      }
    }
  ];

  let nextExecuteError = null;
  const { service } = createFakeNativeService(t, {
    observeImpl: async () => {
      const obs = observations[Math.min(observeCalls, observations.length - 1)];
      observeCalls += 1;
      return obs;
    },
    executeImpl: async (_task, action) => {
      executed.push(action);
      if (nextExecuteError) {
        const err = nextExecuteError;
        nextExecuteError = null;
        throw err;
      }
      return "操作已执行";
    }
  });

  await service.request({ requestId: "req-claim", method: "claim", profileId: "native:Default", sessionId: "s-act", params: { tabId: 7 } });
  const obs1 = await service.request({ requestId: "req-obs-1", method: "observe", sessionId: "s-act", params: {} });
  assert.equal(obs1.version, "ext-v1");
  assert.equal(obs1.snapshotGeneration, 1);

  // 1. Stale observationVersion rejected with NATIVE_OBSERVATION_STALE, zero relocate, zero execute.
  await assert.rejects(
    service.request({
      requestId: "req-act-stale",
      method: "act",
      sessionId: "s-act",
      params: { kind: "click", observationVersion: "ext-v0", ref: "e1" }
    }),
    (err) => err.code === "NATIVE_OBSERVATION_STALE" && err.recovery?.actionOutcome === "not-executed"
  );
  assert.equal(observeCalls, 1);
  assert.equal(executed.length, 0);

  // 2. Valid observationVersion on offscreen ref triggers bounded single relocate to visible `e9` and executes once.
  const actRes = await service.request({
    requestId: "req-act-relocate",
    method: "act",
    sessionId: "s-act",
    params: { kind: "click", observationVersion: "ext-v1", snapshotGeneration: 1, ref: "e1" }
  });
  assert.equal(actRes.relocated, true);
  assert.equal(actRes.relocationCount, 1);
  assert.equal(actRes.relocationReason, "not-visible");
  assert.equal(actRes.previousRef, "e1");
  assert.equal(actRes.resolvedRef, "e9");
  assert.equal(actRes.observationVersion, "ext-v2");
  assert.equal(actRes.snapshotGeneration, 2);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].ref, "e9");
  assert.equal(executed[0].version, "ext-v2");
  // Post-action feedback observation is now ext-v3 (generation 3).
  assert.equal(actRes.observation.version, "ext-v3");
  assert.equal(actRes.observation.snapshotGeneration, 3);

  // 3. Unknown-outcome timeout after dispatch: NEVER replays and NEVER relocates.
  nextExecuteError = Object.assign(new Error("命令执行超时，结果未知"), { code: "NATIVE_COMMAND_TIMEOUT" });
  const obsCountBeforeTimeout = observeCalls;
  await assert.rejects(
    service.request({
      requestId: "req-act-timeout",
      method: "act",
      sessionId: "s-act",
      params: { kind: "click", observationVersion: "ext-v3", snapshotGeneration: 3, ref: "e10" }
    }),
    (err) =>
      err.code === "NATIVE_COMMAND_TIMEOUT" &&
      err.recovery?.actionOutcome === "unknown" &&
      err.recovery?.automaticReplay === false
  );
  assert.equal(executed.length, 2, "dispatch executed once and never replayed");
  assert.equal(observeCalls, obsCountBeforeTimeout, "no relocation observe on unknown outcome");

  // 4. Fix-A-Protect-B: adjacent legacy `action` still works unchanged.
  const obs4 = await service.request({ requestId: "req-obs-4", method: "observe", sessionId: "s-act", params: {} });
  const legacyRes = await service.request({
    requestId: "req-legacy-action",
    method: "action",
    sessionId: "s-act",
    params: { kind: "click", version: obs4.version, ref: "e11" }
  });
  assert.equal(legacyRes.actionOutcome, "completed");
  assert.equal(legacyRes.relocated, undefined);
  assert.equal(executed.length, 3);
  assert.equal(executed[2].ref, "e11");
});

test("pure gate helper invariants: strict non-execution allowlist and deterministic target relocation", async () => {
  assert.equal(classifyConfirmedNonExecution({ code: "BROWSER_ELEMENT_NOT_VISIBLE" }), "not-visible");
  assert.equal(classifyConfirmedNonExecution({ code: "NATIVE_ELEMENT_NOT_VISIBLE" }), "not-visible");
  assert.equal(classifyConfirmedNonExecution({ code: "BROWSER_ELEMENT_NOT_FOUND" }), "element-not-found");
  assert.equal(classifyConfirmedNonExecution({ code: "NATIVE_ELEMENT_NOT_FOUND" }), "element-not-found");
  assert.equal(classifyConfirmedNonExecution({ code: "BROWSER_STALE_REF" }), "stale-ref");
  assert.equal(classifyConfirmedNonExecution({ code: "NATIVE_OBSERVATION_STALE" }), "stale-ref");
  for (const unknown of [
    { code: "BROWSER_COMMAND_TIMEOUT" },
    { code: "NATIVE_COMMAND_TIMEOUT" },
    { code: "NATIVE_TIMEOUT_UNCERTAIN" },
    { code: "BROWSER_DISCONNECTED" },
    { code: "NATIVE_USER_IN_CONTROL" },
    { code: "BROWSER_ENGINE_ERROR" },
    new Error("generic failure")
  ]) {
    assert.equal(classifyConfirmedNonExecution(unknown), undefined);
  }

  // Offscreen / invisible candidates are excluded during relocation.
  const match = relocateBrowserActTarget(
    [
      { ref: "e1", role: "button", name: "Next", offscreen: true },
      { ref: "e2", role: "button", name: "Next", offscreen: false }
    ],
    { ref: "e1", role: "button", name: "Next" }
  );
  assert.equal(match.ok, true);
  assert.equal(match.candidate.ref, "e2");

  // Missing identity fails closed.
  const noId = relocateBrowserActTarget([{ ref: "e2", role: "button" }], { ref: "e1", role: "button" });
  assert.deepEqual(noId, { ok: false, reason: "no-identity", matchCount: 0 });

  // Direct gate unit check: even if dispatch throws a confirmed non-execution code, dispatched=true forbids replay.
  let dispatchCalls = 0;
  let reobserveCalls = 0;
  await assert.rejects(
    runGatedBrowserAct({
      input: parseBrowserActInput({ kind: "click", observationVersion: "v1", ref: "e1" }),
      getObservation: () => ({
        version: "v1",
        snapshotGeneration: 1,
        candidates: [{ ref: "e1", role: "button", name: "Submit" }]
      }),
      validateBeforeDispatch: async () => {},
      reobserve: async () => {
        reobserveCalls += 1;
        return { version: "v2", snapshotGeneration: 2, candidates: [] };
      },
      dispatch: async () => {
        dispatchCalls += 1;
        throw Object.assign(new Error("post-dispatch error"), { code: "BROWSER_ELEMENT_NOT_VISIBLE" });
      },
      consumeObservation: () => {},
      createStaleError: (m) => Object.assign(new Error(m), { code: "BROWSER_STALE_REF" }),
      createRelocationError: (_r, m) => Object.assign(new Error(m), { code: "BROWSER_ELEMENT_NOT_FOUND" })
    }),
    (err) => err.code === "BROWSER_ELEMENT_NOT_VISIBLE"
  );
  assert.equal(dispatchCalls, 1);
  assert.equal(reobserveCalls, 0);
});

test("browser CLI exposes `schema act` and `act --help` on both extension and gateway routes", async () => {
  for (const connection of ["extension", "gateway"]) {
    let stdout = "";
    let stderr = "";
    const code = await runBrowserCli(
      ["--connection", connection, "schema", "act"],
      { stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } },
      {}
    );
    assert.equal(code, 0, stderr);
    const payload = JSON.parse(stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.result.connection, connection);
    assert.equal(payload.result.command, "act");
    assert.deepEqual(payload.result.operation.input.required, ["kind", "observationVersion"]);

    let helpOut = "";
    let helpErr = "";
    const helpCode = await runBrowserCli(
      ["--connection", connection, "act", "--help"],
      { stdout: { write: (s) => { helpOut += s; } }, stderr: { write: (s) => { helpErr += s; } } },
      {}
    );
    assert.equal(helpCode, 0, helpErr);
    assert.match(helpOut, /observationVersion/);
  }
});
