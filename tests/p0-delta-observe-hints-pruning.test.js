const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const build = process.env.PP_CONTROL_BUILD || path.resolve("dist");
const {
  buildDeltaBaseline,
  computeObservationDelta
} = require(path.join(build, "shared/observation-delta"));
const {
  attachDisambiguationHints,
  extractAriaAncestorHints,
  extractIconToken
} = require(path.join(build, "shared/observation-hints"));
const { parseCommonBrowserAction } = require(path.join(build, "shared/browser-contract"));
const { parseBrowserActInput } = require(path.join(build, "shared/browser-act-contract"));
const {
  browserCommandHelp,
  browserRouteCommands
} = require(path.join(build, "shared/browser-command-contract"));
const { normalizeCommonInput } = require(path.join(build, "main/browser-engine/common-input"));
const { BrowserEngine } = require(path.join(build, "main/browser-engine/engine"));
const { NativeControlService } = require(path.join(build, "main/native-control/service"));
const { NATIVE_REQUIRED_CAPABILITIES } = require(path.join(build, "main/tasks/native-compatibility"));
const { FastBrowser } = require(path.join(build, "main/tasks/fast-browser"));
const { NativePage } = require(path.join(build, "main/tasks/native-page"));
const { runBrowserCli } = require(path.join(build, "main/browser-cli"));
const {
  MAX_RETAINED_SCREENSHOT_OBSERVATIONS,
  SCREENSHOT_PRUNE_BATCH_SIZE,
  PRUNED_SCREENSHOT_NOTE,
  batchScreenshotPruneCount,
  pruneContextScreenshots,
  taskModelContext
} = require(path.join(build, "main/tasks/model-context"));

// ---------------------------------------------------------------------------
// 1. Shared Delta Observation & Contracts
// ---------------------------------------------------------------------------

test("delta contract: unchanged, bounded hunks, truncation, and graceful fallback reasons", () => {
  const baseCandidates = [
    { ref: "e1", role: "button", label: "Save", kind: "click" },
    { ref: "e2", role: "textbox", label: "Title", kind: "fill", value: "Draft" },
    { ref: "e3", role: "button", label: "Cancel", kind: "click" }
  ];
  const baseline = buildDeltaBaseline({
    observationVersion: "v1",
    snapshotGeneration: 1,
    url: "https://app.test/items",
    title: "Items",
    documentKey: "doc-1",
    capturedAtMs: 1_000_000,
    candidates: baseCandidates
  });

  // No baseline -> graceful fallback
  const noBase = computeObservationDelta(undefined, {
    observationVersion: "v1",
    url: "https://app.test/items",
    candidates: baseCandidates
  });
  assert.equal(noBase.mode, "fallback");
  assert.equal(noBase.deltaFallback, true);
  assert.equal(noBase.deltaFallbackReason, "no-baseline");

  // Unchanged same document -> compact unchanged payload
  const unchanged = computeObservationDelta(
    baseline,
    {
      observationVersion: "v2",
      snapshotGeneration: 2,
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      candidates: baseCandidates
    },
    { nowMs: 1_010_000 }
  );
  assert.equal(unchanged.mode, "unchanged");
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.observationVersion, "v2");
  assert.equal(unchanged.previousObservationVersion, "v1");
  assert.equal(unchanged.refCount, 3);

  // Added + Changed + Removed hunks
  const changed = computeObservationDelta(
    baseline,
    {
      observationVersion: "v3",
      snapshotGeneration: 3,
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      candidates: [
        { ref: "e1", role: "button", label: "Save", kind: "click" },
        { ref: "e2", role: "textbox", label: "Title", kind: "fill", value: "Published" },
        { ref: "e4", role: "button", label: "Share", kind: "click" }
      ]
    },
    { nowMs: 1_020_000 }
  );
  assert.equal(changed.mode, "delta");
  assert.equal(changed.unchanged, false);
  assert.deepEqual(changed.counts, { added: 1, changed: 1, removed: 1, unchanged: 1, total: 3 });
  assert.equal(changed.added[0].ref, "e4");
  assert.equal(changed.changed[0].ref, "e2");
  assert.deepEqual(changed.changed[0].changedFields, ["value"]);
  assert.equal(changed.changed[0].previous.value, "Draft");
  assert.equal(changed.removed[0].ref, "e3");

  // Bounded hunks cap per bucket
  const manyAdded = Array.from({ length: 12 }, (_, i) => ({
    ref: `e${100 + i}`,
    role: "button",
    label: `Btn ${i}`,
    kind: "click"
  }));
  const bounded = computeObservationDelta(
    baseline,
    {
      observationVersion: "v4",
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      candidates: [...baseCandidates, ...manyAdded]
    },
    { nowMs: 1_030_000, maxItemsPerBucket: 5 }
  );
  assert.equal(bounded.mode, "delta");
  assert.equal(bounded.added.length, 5);
  assert.equal(bounded.truncated, true);
  assert.deepEqual(bounded.omitted, { added: 7, changed: 0, removed: 0 });

  // Document navigated (URL change)
  const navUrl = computeObservationDelta(
    baseline,
    {
      observationVersion: "v5",
      url: "https://app.test/other",
      title: "Other",
      documentKey: "doc-1",
      candidates: baseCandidates
    },
    { nowMs: 1_040_000 }
  );
  assert.equal(navUrl.mode, "fallback");
  assert.equal(navUrl.deltaFallbackReason, "document-navigated");
  assert.equal(navUrl.previousObservationVersion, "v1");

  // Document navigated (same URL reload -> new documentKey)
  const navReload = computeObservationDelta(
    baseline,
    {
      observationVersion: "v6",
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-2",
      candidates: baseCandidates
    },
    { nowMs: 1_040_000 }
  );
  assert.equal(navReload.mode, "fallback");
  assert.equal(navReload.deltaFallbackReason, "document-navigated");

  // Baseline expired (TTL exceeded)
  const expired = computeObservationDelta(
    baseline,
    {
      observationVersion: "v7",
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      candidates: baseCandidates
    },
    { nowMs: 1_000_000 + 60_001, ttlMs: 60_000 }
  );
  assert.equal(expired.mode, "fallback");
  assert.equal(expired.deltaFallbackReason, "baseline-expired");

  // Root scope changed
  const rootChanged = computeObservationDelta(
    baseline,
    {
      observationVersion: "v8",
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      root: "#modal",
      candidates: baseCandidates
    },
    { nowMs: 1_010_000 }
  );
  assert.equal(rootChanged.mode, "fallback");
  assert.equal(rootChanged.deltaFallbackReason, "root-changed");

  // Control changed
  const controlChanged = computeObservationDelta(
    baseline,
    {
      observationVersion: "v9",
      url: "https://app.test/items",
      title: "Items",
      documentKey: "doc-1",
      candidates: baseCandidates
    },
    { nowMs: 1_010_000, invalidatedReason: "control-changed" }
  );
  assert.equal(controlChanged.mode, "fallback");
  assert.equal(controlChanged.deltaFallbackReason, "control-changed");

  // Non-control page text change on Extension format (Controls unchanged) -> delta with contentDelta
  const extBase = buildDeltaBaseline({
    observationVersion: "ev1",
    url: "https://app.test/account",
    title: "Account",
    documentKey: "F1:doc-1",
    capturedAtMs: 1_000_000,
    candidates: baseCandidates,
    snapshot: "Account summary\nBalance: $100\n\nControls:\n- button \"Save\" [ref=e1]"
  });
  const extTextChanged = computeObservationDelta(
    extBase,
    {
      observationVersion: "ev2",
      url: "https://app.test/account",
      title: "Account",
      documentKey: "F1:doc-1",
      candidates: baseCandidates,
      snapshot: "Account summary\nBalance: $85\nError: Low funds\n\nControls:\n- button \"Save\" [ref=e1]"
    },
    { nowMs: 1_005_000 }
  );
  assert.equal(extTextChanged.mode, "delta");
  assert.equal(extTextChanged.unchanged, false);
  assert.equal(extTextChanged.contentChanged, true);
  assert.deepEqual(extTextChanged.contentDelta.removedLines, ["Balance: $100"]);
  assert.deepEqual(extTextChanged.contentDelta.addedLines, ["Balance: $85", "Error: Low funds"]);

  // Scroll-only annotation difference inside Extension Controls section does NOT cause false content diff
  const extScrollOnly = computeObservationDelta(
    extBase,
    {
      observationVersion: "ev3",
      url: "https://app.test/account",
      title: "Account",
      documentKey: "F1:doc-1",
      candidates: baseCandidates,
      snapshot: "Account summary\nBalance: $100\n\nControls:\n- button \"Save\" [ref=e1] (outside viewport; scroll into view)"
    },
    { nowMs: 1_005_000 }
  );
  assert.equal(extScrollOnly.mode, "unchanged");
  assert.equal(extScrollOnly.unchanged, true);
});

// ---------------------------------------------------------------------------
// 2. Gateway Engine: Delta Observe, Post-Action Delta, Subtree Root & Hints
// ---------------------------------------------------------------------------

function createGatewayFixture({ snapshots, url = () => "https://example.test/orders", rootSnapshots = {}, domHints = {}, countBySelector = {} }) {
  const engine = new BrowserEngine();
  let snapIdx = 0;
  const clicks = [];
  const makeLocator = (sourceOrSel, isRoot = false) => ({
    count: async () => {
      if (sourceOrSel in countBySelector) {
        const val = countBySelector[sourceOrSel];
        if (val instanceof Error) throw val;
        return val;
      }
      if (isRoot && sourceOrSel in rootSnapshots) return 1;
      return isRoot ? 0 : 1;
    },
    first() { return this; },
    ariaSnapshot: async () => {
      if (sourceOrSel in rootSnapshots) {
        const val = rootSnapshots[sourceOrSel];
        return typeof val === "function" ? val() : val;
      }
      throw new Error(`No element matches ${sourceOrSel}`);
    },
    isVisible: async () => true,
    isEnabled: async () => true,
    boundingBox: async () => ({ x: 10, y: 10, width: 60, height: 24 }),
    click: async () => { clicks.push(sourceOrSel); },
    evaluate: async (fn) => {
      const fake = domHints[sourceOrSel];
      if (!fake) return undefined;
      return fn(fake);
    }
  });

  const frame = {
    isDetached: () => false,
    url: () => url(),
    evaluate: async () => undefined,
    locator: (sel) => makeLocator(sel, true)
  };
  const page = {
    isClosed: () => false,
    mainFrame: () => frame,
    url: () => url(),
    title: async () => "Orders",
    keyboard: { press: async () => {} },
    waitForTimeout: async () => {},
    ariaSnapshot: async () => {
      const idx = Math.min(snapIdx, snapshots.length - 1);
      snapIdx += 1;
      return snapshots[idx];
    },
    getByRef: (source) => makeLocator(source, false)
  };

  engine.browser = { isConnected: () => true };
  engine.context = { setDefaultTimeout() {} };
  engine.transport = { request: async () => ({}), isOpen: () => true };
  engine.page = page;
  engine.frame = frame;
  return { engine, page, frame, clicks };
}

test("gateway observe --delta/--diff preserves refs for browser act, returns unchanged/hunks, and falls back on navigation/expiry", async () => {
  let currentUrl = "https://example.test/orders";
  let clock = 5_000_000;
  const { engine, clicks } = createGatewayFixture({
    url: () => currentUrl,
    snapshots: [
      // 0: initial observe --delta (no baseline -> fallback)
      '- main:\n  - button "Save" [ref=s1]\n  - button "Cancel" [ref=s2]',
      // 1: unchanged observe --delta (note Playwright renumbered s10/s11!)
      '- main:\n  - button "Save" [ref=s10]\n  - button "Cancel" [ref=s11]',
      // 2: changed observe --delta: Cancel removed, Confirm added
      '- main:\n  - button "Save" [ref=s20]\n  - button "Confirm" [ref=s21]',
      // 3: post-action observation after act --delta clicking Save -> Toast button appears
      '- main:\n  - button "Save" [ref=s30]\n  - button "Confirm" [ref=s31]\n  - button "Undo" [ref=s32]',
      // 4: after navigation -> fallback
      '- main:\n  - button "Home" [ref=s40]',
      // 5: after baseline TTL expiry -> fallback
      '- main:\n  - button "Home" [ref=s50]'
    ]
  });
  engine.now = () => clock;
  engine.deltaBaselineTtlMs = 30_000;

  // 1) First observe --delta falls back gracefully with no-baseline
  const obs1 = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--delta"])
  });
  assert.equal(obs1.delta, true);
  assert.equal(obs1.deltaFallback, true);
  assert.equal(obs1.deltaFallbackReason, "no-baseline");
  assert.equal(obs1.observationVersion, obs1.version);
  assert.equal(obs1.fast.candidates.length, 2);
  const saveRef = obs1.fast.candidates.find((c) => c.label === "Save").ref;
  const cancelRef = obs1.fast.candidates.find((c) => c.label === "Cancel").ref;

  // 2) Second observe --diff (alias) with identical semantics -> unchanged:true, new observationVersion, SAME ref mapping
  clock += 1000;
  const obs2 = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--diff"])
  });
  assert.equal(obs2.delta, true);
  assert.equal(obs2.unchanged, true);
  assert.equal(obs2.previousObservationVersion, obs1.version);
  assert.notEqual(obs2.observationVersion, obs1.version);
  assert.equal(obs2.refCount, 2);

  // 3) Third observe --delta with Cancel removed and Confirm added -> bounded hunks
  clock += 1000;
  const obs3 = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--delta"])
  });
  assert.equal(obs3.delta, true);
  assert.equal(obs3.unchanged, false);
  assert.equal(obs3.previousObservationVersion, obs2.observationVersion);
  assert.deepEqual(obs3.counts, { added: 1, changed: 0, removed: 1, unchanged: 1, total: 2 });
  assert.equal(obs3.added[0].label, "Confirm");
  assert.equal(obs3.removed[0].ref, cancelRef);

  // 4) Subsequent `browser act --delta` resolves UNCHANGED ref `saveRef` using obs3.observationVersion!
  clock += 1000;
  const acted = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput([
      "act",
      "--delta",
      "--params",
      JSON.stringify({ kind: "click", observationVersion: obs3.observationVersion, ref: saveRef })
    ])
  });
  assert.equal(acted.actionOutcome, "completed");
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0], "s20", "preserved ref must point to the fresh live locator");
  assert.equal(acted.observation.delta, true);
  assert.equal(acted.observation.unchanged, false);
  assert.equal(acted.observation.added.length, 1);
  assert.equal(acted.observation.added[0].label, "Undo");
  assert.equal(acted.observation.previousObservationVersion, obs3.observationVersion);

  // 5) Navigation -> graceful fallback with document-navigated
  currentUrl = "https://example.test/home";
  clock += 1000;
  const obsNav = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--delta"])
  });
  assert.equal(obsNav.deltaFallback, true);
  assert.equal(obsNav.deltaFallbackReason, "document-navigated");
  assert.equal(obsNav.fast.candidates[0].label, "Home");

  // 6) Expired baseline -> graceful fallback with baseline-expired
  clock += 31_000;
  const obsExp = await engine.execute({
    session: "gw-delta",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--delta"])
  });
  assert.equal(obsExp.deltaFallback, true);
  assert.equal(obsExp.deltaFallbackReason, "baseline-expired");
});

test("gateway delta preserves stable source-ref node bindings when labels swap, extracts ARIA control states, and detects non-control text changes", async () => {
  // 1) Swapped accessible names on stable source refs (s1/s2) MUST preserve DOM node bindings & report changed (not unchanged!)
  {
    const { engine, clicks } = createGatewayFixture({
      snapshots: [
        '- main:\n  - button "Start" [ref=s1]\n  - button "Stop" [ref=s2]',
        '- main:\n  - button "Stop" [ref=s1]\n  - button "Start" [ref=s2]'
      ]
    });
    const first = await engine.execute({
      session: "gw-swap",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe"])
    });
    const startRef = first.fast.candidates.find((c) => c.label === "Start").ref;
    const stopRef = first.fast.candidates.find((c) => c.label === "Stop").ref;

    const second = await engine.execute({
      session: "gw-swap",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--delta"])
    });
    assert.equal(second.unchanged, false, "swapping labels on existing DOM nodes must not report unchanged");
    assert.equal(second.changed.length, 2);
    const s1Change = second.changed.find((c) => c.ref === startRef);
    const s2Change = second.changed.find((c) => c.ref === stopRef);
    assert.equal(s1Change.label, "Stop");
    assert.equal(s1Change.previous.label, "Start");
    assert.equal(s2Change.label, "Start");
    assert.equal(s2Change.previous.label, "Stop");

    // Acting on `startRef` must still target DOM node `s1`, not `s2`.
    await engine.execute({
      session: "gw-swap",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput([
        "act",
        "--params",
        JSON.stringify({ kind: "click", observationVersion: second.observationVersion, ref: startRef })
      ])
    });
    assert.equal(clicks[0], "s1");
  }

  // 2) Stateful ARIA controls (checkbox checked, textbox value, expanded/disabled semantics) & non-control alert text
  {
    const { engine } = createGatewayFixture({
      snapshots: [
        [
          '- main:',
          '  - paragraph: "Balance: $100"',
          '  - checkbox "Agree" [ref=s1]',
          '  - textbox "Email" [ref=s2]',
          '  - button "Details" [ref=s3]'
        ].join("\n"),
        [
          '- main:',
          '  - paragraph: "Balance: $100"',
          '  - checkbox "Agree" [checked] [ref=s1]',
          '  - textbox "Email" [ref=s2]: alice@example.com',
          '  - button "Details" [expanded] [ref=s3]'
        ].join("\n"),
        [
          '- main:',
          '  - paragraph: "Balance: $85"',
          '  - alert: "Payment received"',
          '  - checkbox "Agree" [checked] [ref=s1]',
          '  - textbox "Email" [ref=s2]: alice@example.com',
          '  - button "Details" [expanded] [ref=s3]'
        ].join("\n")
      ]
    });

    const o1 = await engine.execute({
      session: "gw-state",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe"])
    });
    assert.equal(o1.fast.candidates.find((c) => c.label === "Agree").checked, false);
    assert.equal(o1.fast.candidates.find((c) => c.label === "Email").value, "");

    const o2 = await engine.execute({
      session: "gw-state",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--delta"])
    });
    assert.equal(o2.unchanged, false);
    assert.equal(o2.changed.length, 3);
    const agreeChange = o2.changed.find((c) => c.label === "Agree");
    assert.equal(agreeChange.checked, true);
    assert.equal(agreeChange.previous.checked, false);
    assert.ok(agreeChange.changedFields.includes("checked"));
    const emailChange = o2.changed.find((c) => c.label === "Email");
    assert.equal(emailChange.value, "alice@example.com");
    assert.equal(emailChange.previous.value, "");
    assert.ok(emailChange.changedFields.includes("value"));
    const detailsChange = o2.changed.find((c) => c.label === "Details");
    assert.equal(detailsChange.semantics.expanded, true);
    assert.ok(detailsChange.changedFields.includes("semantics"));

    // Non-control text change ONLY (all 3 controls identical) -> must NOT return unchanged:true!
    const o3 = await engine.execute({
      session: "gw-state",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--delta"])
    });
    assert.equal(o3.unchanged, false);
    assert.equal(o3.counts.changed, 0);
    assert.equal(o3.contentChanged, true);
    assert.ok(o3.contentDelta.removedLines.some((l) => l.includes("Balance: $100")));
    assert.ok(o3.contentDelta.addedLines.some((l) => l.includes("Balance: $85")));
    assert.ok(o3.contentDelta.addedLines.some((l) => l.includes("Payment received")));
  }
});

test("gateway observe --root <CSS|@ref> scopes subtree and returns structured error when unresolvable", async () => {
  const { engine } = createGatewayFixture({
    snapshots: [
      '- main:\n  - button "Outside" [ref=s1]\n  - dialog "Confirm Modal" [ref=s2]:\n    - button "Confirm" [ref=s3]'
    ],
    rootSnapshots: {
      "#modal": '- dialog "Confirm Modal":\n  - button "Confirm" [ref=m1]\n  - button "Dismiss" [ref=m2]',
      s2: '- dialog "Confirm Modal":\n  - button "Confirm" [ref=r1]'
    },
    countBySelector: {
      "#missing": 0,
      "div[[[": new Error("SyntaxError: Failed to execute 'querySelectorAll': not a valid selector")
    }
  });

  // CSS --root
  const scopedCss = await engine.execute({
    session: "gw-root",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--root", "#modal"])
  });
  assert.equal(scopedCss.root, "#modal");
  assert.deepEqual(scopedCss.fast.candidates.map((c) => c.label), ["Confirm", "Dismiss"]);

  // Full observe -> then @ref --root
  const full = await engine.execute({
    session: "gw-root",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe"])
  });
  const dialogRef = full.fast.candidates.find((c) => c.label === "Confirm Modal").ref;
  const scopedRef = await engine.execute({
    session: "gw-root",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe", "--root", `@${dialogRef}`])
  });
  assert.equal(scopedRef.root, `@${dialogRef}`);
  assert.deepEqual(scopedRef.fast.candidates.map((c) => c.label), ["Confirm"]);

  // Unresolvable CSS selector -> structured BROWSER_ELEMENT_NOT_FOUND
  await assert.rejects(
    engine.execute({
      session: "gw-root",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--root", "#missing"])
    }),
    (err) => err.code === "BROWSER_ELEMENT_NOT_FOUND" && /#missing/.test(err.message)
  );

  // Invalid CSS selector -> structured BROWSER_INVALID_ARGUMENTS
  await assert.rejects(
    engine.execute({
      session: "gw-root",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--root", "div[[["])
    }),
    (err) => err.code === "BROWSER_INVALID_ARGUMENTS"
  );

  // Unresolvable @ref -> structured BROWSER_ELEMENT_NOT_FOUND
  await assert.rejects(
    engine.execute({
      session: "gw-root",
      json: true,
      timeout: 5000,
      args: normalizeCommonInput(["observe", "--root", "@e999999"])
    }),
    (err) => err.code === "BROWSER_ELEMENT_NOT_FOUND" && /@e999999/.test(err.message)
  );
});

// ---------------------------------------------------------------------------
// 3. Disambiguation Hints (Shared + Gateway + Extension DOM)
// ---------------------------------------------------------------------------

test("disambiguation hints attach to unnamed and duplicate controls without bloating unique controls", async () => {
  // Unit test for shared helper & ARIA ancestor extraction
  const aria = [
    '- main:',
    '  - button "Create Order" [ref=e1]',
    '  - table:',
    '    - row "Order #101 Alice Chen $99":',
    '      - button "Edit" [ref=e2]',
    '      - button "" [ref=e3]',
    '    - row "Order #102 Bob Lin $149":',
    '      - button "Edit" [ref=e4]',
    '      - button "" [ref=e5]'
  ].join("\n");

  const ariaSignals = extractAriaAncestorHints(aria);
  assert.equal(ariaSignals.get("e2").containerText, "Order #101 Alice Chen $99");
  assert.equal(ariaSignals.get("e4").containerText, "Order #102 Bob Lin $149");

  assert.equal(extractIconToken({ imgSrc: "/assets/icons/trash-bin.svg?v=2" }), "trash-bin.svg");
  assert.equal(extractIconToken({ svgUseHref: "/sprites.svg#icon-pencil" }), "icon-pencil");
  assert.equal(extractIconToken({ className: "btn lucide-settings-2" }), "settings-2");

  // Gateway observe automatically attaches hints to duplicate "Edit" and unnamed icon buttons,
  // while leaving unique "Create Order" clean without `hint`.
  const makeFakeEl = (attrs, iconInfo = {}) => ({
    tagName: "BUTTON",
    getAttribute: (name) => attrs[name] ?? null,
    closest: () => null,
    getRootNode: () => ({ getElementById: (id) => (id === attrs["aria-describedby"] ? { textContent: attrs._descText } : null) }),
    querySelector: (sel) => {
      if (sel === "img[src]" && iconInfo.imgSrc) return { getAttribute: (n) => (n === "src" ? iconInfo.imgSrc : null) };
      if (sel === "use" && iconInfo.useHref) return { getAttribute: (n) => (n === "href" ? iconInfo.useHref : null) };
      return null;
    }
  });
  const { engine } = createGatewayFixture({
    snapshots: [aria],
    domHints: {
      e2: makeFakeEl({ "data-testid": "edit-order-101" }),
      e3: makeFakeEl({ "aria-describedby": "tip-101", _descText: "Delete Order #101" }, { imgSrc: "/img/trash.svg" }),
      e4: makeFakeEl({ "data-testid": "edit-order-102" }),
      e5: makeFakeEl({ id: "del-102" }, { useHref: "#icon-trash" })
    }
  });

  const obs = await engine.execute({
    session: "gw-hints",
    json: true,
    timeout: 5000,
    args: normalizeCommonInput(["observe"])
  });

  const createBtn = obs.fast.candidates.find((c) => c.label === "Create Order");
  assert.equal(createBtn.hint, undefined, "unique named controls stay compact without hint");

  const editBtns = obs.fast.candidates.filter((c) => c.label === "Edit");
  assert.equal(editBtns.length, 2);
  assert.match(editBtns[0].hint, /Order #101 Alice Chen/);
  assert.match(editBtns[0].hint, /testid=edit-order-101/);
  assert.match(editBtns[1].hint, /Order #102 Bob Lin/);
  assert.match(editBtns[1].hint, /testid=edit-order-102/);
  assert.notEqual(editBtns[0].hint, editBtns[1].hint);

  const unnamedBtns = obs.fast.candidates.filter((c) => c.label === "");
  assert.equal(unnamedBtns.length, 2);
  assert.ok(unnamedBtns[0].hint && unnamedBtns[1].hint);
  assert.notEqual(unnamedBtns[0].hint, unnamedBtns[1].hint);

  // Identical duplicates with no DOM signals still get deterministic #1 / #2 ordinals
  const bareDups = [
    { ref: "e1", role: "button", label: "Delete" },
    { ref: "e2", role: "button", label: "Delete" }
  ];
  attachDisambiguationHints(bareDups);
  assert.equal(bareDups[0].hint, "#1");
  assert.equal(bareDups[1].hint, "#2");
});

// ---------------------------------------------------------------------------
// 4. Extension Path: NativeControlService Delta, Subtree Root & FastBrowser Hints
// ---------------------------------------------------------------------------

function createMiniDomFixture() {
  const nodes = [];
  function makeNode(tag, attrs = {}, opts = {}) {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      isContentEditable: false,
      disabled: false,
      readOnly: false,
      type: attrs.type || "",
      id: attrs.id || "",
      name: attrs.name || "",
      className: attrs.class || "",
      innerText: opts.innerText ?? "",
      textContent: opts.textContent ?? opts.innerText ?? "",
      childNodes: [],
      parentElement: null,
      attributes: attrs,
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      hasAttribute(k) { return k in attrs; },
      matches(sel) {
        if (sel === ":disabled") return Boolean(this.disabled);
        return sel.split(",").some((part) => {
          const p = part.trim();
          if (p === "button") return this.tagName === "BUTTON";
          if (p === "a[href]") return this.tagName === "A" && Boolean(attrs.href);
          if (p === "input") return this.tagName === "INPUT";
          if (p === '[role="dialog"]') return attrs.role === "dialog";
          if (p === "#modal") return attrs.id === "modal";
          return false;
        });
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          const parts = sel.split(",").map((s) => s.trim());
          for (const p of parts) {
            if (p === "tr" && cur.tagName === "TR") return cur;
            if (p === '[role="row"]' && cur.attributes.role === "row") return cur;
            if (p === "li" && cur.tagName === "LI") return cur;
            if (p === '[role="listitem"]' && cur.attributes.role === "listitem") return cur;
            if (p === "dialog" && cur.tagName === "DIALOG") return cur;
            if (p === '[role="dialog"]' && cur.attributes.role === "dialog") return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() {
        return opts.rect || { x: 10, y: 10, left: 10, top: 10, right: 90, bottom: 40, width: 80, height: 30 };
      },
      getRootNode() { return doc; },
      querySelector(sel) {
        if (sel === "img[src]") return this._descendants().find((d) => d.tagName === "IMG" && d.attributes.src) || null;
        if (sel === "img[alt]") return this._descendants().find((d) => d.tagName === "IMG" && d.attributes.alt) || null;
        if (sel === "use") return this._descendants().find((d) => d.tagName === "USE") || null;
        if (sel === "svg title") return null;
        if (sel.includes("[data-icon]")) return this._descendants().find((d) => d.attributes["data-icon"]) || null;
        if (sel === "#modal") return this._descendants().find((d) => d.attributes.id === "modal") || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "*") return this._descendants();
        if (sel === "[contenteditable]") return [];
        if (sel === "div,span,img,svg,li") return [];
        if (sel.includes("button")) {
          return this._descendants().filter((d) => ["BUTTON", "A", "INPUT"].includes(d.tagName));
        }
        return [];
      },
      _descendants() {
        const out = [];
        const walk = (el) => {
          for (const ch of el.childNodes) {
            if (ch.nodeType === 1) {
              out.push(ch);
              walk(ch);
            }
          }
        };
        walk(this);
        return out;
      },
      appendChild(child) {
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      }
    };
    nodes.push(node);
    return node;
  }

  const body = makeNode("body", {}, { textContent: "" });
  const row1 = makeNode("tr", {}, { textContent: "Invoice #A100 $50 Edit" });
  const edit1 = makeNode("button", { "data-testid": "edit-a100" }, { innerText: "Edit" });
  row1.appendChild(edit1);
  const row2 = makeNode("tr", {}, { textContent: "Invoice #B200 $80 Edit" });
  const edit2 = makeNode("button", { "data-testid": "edit-b200" }, { innerText: "Edit" });
  const iconBtn = makeNode("button", { id: "trash-b200" }, { innerText: "" });
  iconBtn.appendChild(makeNode("img", { src: "/icons/trash.svg" }));
  row2.appendChild(edit2);
  row2.appendChild(iconBtn);

  const modal = makeNode("dialog", { id: "modal", role: "dialog" }, { textContent: "Confirm Action" });
  const modalConfirm = makeNode("button", { id: "modal-ok" }, { innerText: "Confirm" });
  modal.appendChild(modalConfirm);

  body.appendChild(row1);
  body.appendChild(row2);
  body.appendChild(modal);

  const doc = {
    nodeType: 9,
    title: "Invoices",
    body,
    documentElement: { scrollWidth: 1200, scrollHeight: 800 },
    activeElement: null,
    getElementById: (id) => nodes.find((n) => n.id === id) || null,
    querySelector(sel) {
      if (sel === "div[[[") throw new SyntaxError("invalid selector");
      if (sel === "#modal" || sel === '[role="dialog"]') return modal;
      return null;
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    }
  };

  const sandbox = {
    window: null,
    document: doc,
    location: { href: "https://invoices.test/list" },
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", cursor: "default", whiteSpace: "normal" }),
    HTMLInputElement: { prototype: {} },
    HTMLTextAreaElement: { prototype: {} },
    HTMLSelectElement: { prototype: {} },
    Event: function Event() {}
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  const browser = new FastBrowser(
    async () => {},
    async (_task, method, params) => {
      if (method === "Runtime.evaluate") {
        return { result: { value: vm.runInContext(params.expression, ctx) } };
      }
      return {};
    }
  );
  return { browser, sandbox, modal, modalConfirm };
}

test("extension FastBrowser attaches disambiguation hints and supports --root CSS subtree + structured root errors", async () => {
  const { browser } = createMiniDomFixture();

  // Full observe -> duplicate Edit buttons and unnamed icon button get hints; unique Confirm does not
  const full = await browser.observe({});
  const edits = full.fast.candidates.filter((c) => c.label === "Edit");
  assert.equal(edits.length, 2);
  assert.match(edits[0].hint, /Invoice #A100/);
  assert.match(edits[0].hint, /testid=edit-a100/);
  assert.match(edits[1].hint, /Invoice #B200/);
  assert.match(edits[1].hint, /testid=edit-b200/);

  const unnamed = full.fast.candidates.find((c) => /无文字控件/.test(c.label));
  assert.ok(unnamed, "icon-only button is present");
  assert.match(unnamed.hint, /Invoice #B200/);
  assert.match(unnamed.hint, /id=trash-b200|icon=trash\.svg/);

  const confirm = full.fast.candidates.find((c) => c.label === "Confirm");
  assert.equal(confirm.hint, undefined, "unique named button has no hint");

  // Subtree-scoped observe --root "#modal"
  const scoped = await browser.observe({}, { root: "#modal" });
  assert.equal(scoped.root, "#modal");
  assert.deepEqual([...scoped.fast.candidates.map((c) => c.label)], ["Confirm"]);

  // NativePage --root "@eN" resolution and structured error for missing @ref
  const { sandbox: npSandbox } = createMiniDomFixture();
  const npCtx = vm.createContext(npSandbox);
  const nativePage = new NativePage(async (_task, method, params) => {
    if (method === "Page.enable" || method === "Target.setAutoAttach") return {};
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "https://invoices.test/list", loaderId: "L1" }, childFrames: [] } };
    if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
    if (method === "Runtime.evaluate") return { result: { value: vm.runInContext(params.expression, npCtx) } };
    return {};
  });
  const npTask = { id: "t-np", profileId: "native:Default", sessionId: "s-np" };
  const npFull = await nativePage.observe(npTask);
  npTask.observation = npFull;
  const confirmCand = npFull.fast.candidates.find((c) => c.label === "Confirm");
  const npByRef = await nativePage.observe(npTask, { root: `@${confirmCand.ref}` });
  assert.equal(npByRef.root, `@${confirmCand.ref}`);
  assert.deepEqual([...npByRef.fast.candidates.map((c) => c.label)], ["Confirm"]);
  await assert.rejects(
    nativePage.observe(npTask, { root: "@e9999" }),
    (err) => err.code === "NATIVE_ELEMENT_NOT_FOUND" && /@e9999/.test(err.message)
  );

  // Unresolvable --root CSS -> NATIVE_ELEMENT_NOT_FOUND
  await assert.rejects(
    browser.observe({}, { root: "#does-not-exist" }),
    (err) => err.code === "NATIVE_ELEMENT_NOT_FOUND" && /#does-not-exist/.test(err.message)
  );

  // Invalid --root CSS syntax -> NATIVE_INVALID_REQUEST
  await assert.rejects(
    browser.observe({}, { root: "div[[[" }),
    (err) => err.code === "NATIVE_INVALID_REQUEST"
  );
});

test("extension NativeControlService supports observe/act/action --delta, --root, and keeps full ref map for act", async (t) => {
  let clock = 2_000_000;
  let step = 0;
  let currentUrl = "https://ext.test/app";
  let currentDoc = "doc-ext-1";
  const observedOpts = [];
  const executed = [];

  const makeObs = (version, candidates, root) => ({
    version,
    fingerprint: `fp-${version}`,
    at: new Date(clock).toISOString(),
    url: currentUrl,
    title: "Ext App",
    ...(root ? { root } : {}),
    snapshot: "Controls:\n" + candidates.map((c) => `- ${c.role} "${c.label}" [ref=${c.ref}]`).join("\n"),
    account: "test",
    fast: { document: currentDoc, guard: "g", candidates },
    availability: {
      dom: { status: "available", observedAt: new Date(clock).toISOString() },
      screenshot: { status: "not-requested" },
      coordinates: { status: "unavailable" }
    }
  });

  const state = {
    profileId: "native:Default",
    connected: true,
    ownership: "agent",
    ownerSessionId: "s-ext-delta",
    tabId: 11,
    taskTabs: true,
    extensionVersion: "0.2.15",
    capabilities: [...NATIVE_REQUIRED_CAPABILITIES, "multiSession"],
    controlGeneration: "gen-1",
    sessions: [{ sessionId: "s-ext-delta", ownership: "agent", pausedByBrowser: false, tabId: 11, tabs: [11], controlGeneration: "gen-1" }]
  };
  const bridge = {
    states: () => [state],
    onEvent: () => () => {},
    request: async (_profile, method) => (method === "claim" ? { ok: true, tabId: 11 } : {})
  };

  const service = new NativeControlService(bridge, os.tmpdir(), {
    now: () => clock,
    deltaBaselineTtlMs: 30_000
  });
  t.after(() => service.close());

  const sequences = [
    // 0: initial observe --delta (no baseline)
    () => makeObs("ev-1", [
      { ref: "e1", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 1"' },
      { ref: "e2", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 2"' }
    ]),
    // 1: unchanged observe --delta
    () => makeObs("ev-2", [
      { ref: "e1", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 1"' },
      { ref: "e2", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 2"' }
    ]),
    // 2: post-action observe after act --delta clicking e1 -> e3 Save appears
    () => makeObs("ev-3", [
      { ref: "e1", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 1"' },
      { ref: "e2", role: "button", label: "Edit", kind: "click", hint: 'row: "Row 2"' },
      { ref: "e3", role: "button", label: "Save", kind: "click" }
    ]),
    // 3: scoped observe --root "#modal" --delta -> root-changed fallback
    (opts) => makeObs("ev-4", [{ ref: "e3", role: "button", label: "Save", kind: "click" }], opts?.root),
    // 4: same scoped observe --root "#modal" --delta -> unchanged
    (opts) => makeObs("ev-5", [{ ref: "e3", role: "button", label: "Save", kind: "click" }], opts?.root)
  ];

  service.browser.observe = async (_task, _shot, _retain, opts = {}) => {
    observedOpts.push(opts);
    const fn = sequences[Math.min(step++, sequences.length - 1)];
    return fn(opts);
  };
  service.browser.execute = async (_task, action) => {
    executed.push(action);
    return "ok";
  };
  service.browser.checkRefVisibility = async () => ({ connected: true, visible: true });

  await service.execute({ requestId: "r-claim", method: "claim", profileId: "native:Default", sessionId: "s-ext-delta", params: { tabId: 11 } });

  // 1) Initial observe --delta -> fallback no-baseline, preserves hint on public candidates
  const o1 = await service.execute({ requestId: "r-o1", method: "observe", sessionId: "s-ext-delta", params: { delta: true } });
  assert.equal(o1.deltaFallback, true);
  assert.equal(o1.deltaFallbackReason, "no-baseline");
  assert.equal(o1.fast.candidates[0].hint, 'row: "Row 1"');

  // 2) Second observe --delta -> unchanged: true with incremented observationVersion
  clock += 1000;
  const o2 = await service.execute({ requestId: "r-o2", method: "observe", sessionId: "s-ext-delta", params: { delta: true } });
  assert.equal(o2.delta, true);
  assert.equal(o2.unchanged, true);
  assert.equal(o2.observationVersion, "ev-2");
  assert.equal(o2.previousObservationVersion, "ev-1");

  // 3) act --delta using o2.observationVersion resolves unchanged ref e1 and returns post-action delta
  clock += 1000;
  const actRes = await service.execute({
    requestId: "r-act",
    method: "act",
    sessionId: "s-ext-delta",
    params: { kind: "click", observationVersion: o2.observationVersion, ref: "e1", delta: true }
  });
  assert.equal(executed.length, 1);
  assert.equal(executed[0].ref, "e1");
  assert.equal(actRes.observation.delta, true);
  assert.equal(actRes.observation.unchanged, false);
  assert.equal(actRes.observation.added.length, 1);
  assert.equal(actRes.observation.added[0].ref, "e3");
  assert.equal(actRes.observation.previousObservationVersion, "ev-2");

  // 4) Switching to --root "#modal" with --delta triggers root-changed fallback
  clock += 1000;
  const o4 = await service.execute({
    requestId: "r-o4",
    method: "observe",
    sessionId: "s-ext-delta",
    params: { delta: true, root: "#modal" }
  });
  assert.equal(observedOpts.at(-1).root, "#modal");
  assert.equal(o4.deltaFallback, true);
  assert.equal(o4.deltaFallbackReason, "root-changed");
  assert.equal(o4.root, "#modal");

  // 5) Repeating observe --root "#modal" --delta returns unchanged: true
  clock += 1000;
  const o5 = await service.execute({
    requestId: "r-o5",
    method: "observe",
    sessionId: "s-ext-delta",
    params: { delta: true, root: "#modal" }
  });
  assert.equal(o5.unchanged, true);
  assert.equal(o5.root, "#modal");
  assert.equal(o5.previousObservationVersion, "ev-4");
});

test("CLI routing & contracts accept --delta/--diff and --root on both Extension and Gateway", async () => {
  // Common contracts
  assert.equal(parseCommonBrowserAction({ kind: "click", version: "v1", ref: "e1", diff: true }).delta, true);
  assert.equal(parseBrowserActInput({ kind: "click", observationVersion: "v1", ref: "e1", diff: true }).delta, true);
  assert.throws(
    () => parseBrowserActInput({ kind: "click", observationVersion: "v1", ref: "e1", delta: true, diff: false }),
    { code: "BROWSER_INVALID_ARGUMENTS" }
  );

  // Gateway common-input normalization
  const gwObs = normalizeCommonInput(["observe", "--diff", "--root", "#dialog"]);
  assert.equal(gwObs[0], "observe");
  assert.deepEqual(JSON.parse(gwObs[2]), { delta: true, root: "#dialog" });

  const gwAct = normalizeCommonInput(["act", "--delta", "--params", JSON.stringify({ kind: "click", observationVersion: "v1", ref: "e1" })]);
  assert.equal(JSON.parse(gwAct[2]).delta, true);

  // Help & schemas advertise --delta/--diff and --root
  for (const conn of ["extension", "gateway"]) {
    assert.match(browserCommandHelp(conn, "observe"), /--delta\|--diff/);
    assert.match(browserCommandHelp(conn, "observe"), /--root/);
    assert.match(browserCommandHelp(conn, "act"), /--delta\|--diff/);
    assert.ok(browserRouteCommands(conn).observe);
  }

  // Extension CLI routes leading --root (data dir) separately from trailing observe --root (subtree)
  let capturedExtArgs;
  const code = await runBrowserCli(
    ["--root", "/tmp/data-dir", "--session", "s1", "observe", "--root", "#modal", "--delta"],
    { stdout: { write() {} }, stderr: { write() {} } },
    {},
    {
      extension: async (args) => {
        capturedExtArgs = args;
        return 0;
      }
    }
  );
  assert.equal(code, 0);
  assert.deepEqual(capturedExtArgs, ["--root", "/tmp/data-dir", "--session", "s1", "observe", "--root", "#modal", "--delta"]);
});

// ---------------------------------------------------------------------------
// 5. Built-in Agent: Prompt-Cache-Friendly Batch Screenshot Pruning
// ---------------------------------------------------------------------------

test("batch screenshot pruning keeps prefix byte-stable across turns before boundary and evicts cleanly at boundary", () => {
  const keep = MAX_RETAINED_SCREENSHOT_OBSERVATIONS; // 3
  const batch = SCREENSHOT_PRUNE_BATCH_SIZE; // 4
  assert.equal(keep, 3);
  assert.equal(batch, 4);

  // Verify watermark counts across turns 0..16
  assert.equal(batchScreenshotPruneCount(0), 0);
  assert.equal(batchScreenshotPruneCount(3), 0);
  assert.equal(batchScreenshotPruneCount(6), 0); // just below boundary 3+4=7
  assert.equal(batchScreenshotPruneCount(7), 4); // boundary 1: evict 4, retain 3
  assert.equal(batchScreenshotPruneCount(8), 4); // stable prefix
  assert.equal(batchScreenshotPruneCount(9), 4); // stable prefix
  assert.equal(batchScreenshotPruneCount(10), 4); // stable prefix
  assert.equal(batchScreenshotPruneCount(11), 8); // boundary 2: evict 8, retain 3
  assert.equal(batchScreenshotPruneCount(14), 8); // stable prefix
  assert.equal(batchScreenshotPruneCount(15), 12); // boundary 3: evict 12, retain 3

  const makePayload = (turn) => `data:image/png;base64,${String.fromCharCode(65 + (turn % 26)).repeat(200)}`;
  const history = [];
  const snapshotsByTurn = [];

  // Simulate 14 turns with interleaved plain text + screenshot observations
  for (let turn = 1; turn <= 14; turn++) {
    history.push({ id: `u-${turn}`, kind: "user", at: `2026-12-24T00:00:${String(turn).padStart(2, "0")}Z`, text: `Turn ${turn} prompt` });
    history.push({ id: `obs-${turn}`, kind: "system", at: `2026-12-24T00:00:${String(turn).padStart(2, "0")}Z`, text: `Observe ${turn}: ${makePayload(turn)}` });
    snapshotsByTurn.push(pruneContextScreenshots(history));
  }

  // Turns 1..6: NO eviction -> prefix is 100% byte-identical on every turn
  for (let t = 2; t <= 6; t++) {
    const prev = snapshotsByTurn[t - 2];
    const curr = snapshotsByTurn[t - 1];
    assert.equal(
      JSON.stringify(curr.slice(0, prev.length)),
      JSON.stringify(prev),
      `turn ${t} must keep byte-identical prefix before first batch boundary`
    );
  }

  // Turn 7 (boundary 1): oldest 4 screenshots pruned, newest 3 retained
  const turn7 = snapshotsByTurn[6];
  const turn7Shots = turn7.filter((e) => e.id.startsWith("obs-"));
  assert.equal(turn7Shots.slice(0, 4).every((e) => e.text.includes(PRUNED_SCREENSHOT_NOTE)), true);
  assert.equal(turn7Shots.slice(4).every((e) => !e.text.includes(PRUNED_SCREENSHOT_NOTE) && e.text.includes("data:image/png;base64,")), true);

  // Turns 8, 9, 10 (between boundary 1 and boundary 2): prefix MUST stay 100% byte-identical!
  for (let t = 8; t <= 10; t++) {
    const prev = snapshotsByTurn[t - 2];
    const curr = snapshotsByTurn[t - 1];
    assert.equal(
      JSON.stringify(curr.slice(0, prev.length)),
      JSON.stringify(prev),
      `turn ${t} must keep byte-identical prefix between batch boundaries (prompt cache hit)`
    );
  }

  // Turn 11 (boundary 2): oldest 8 screenshots pruned, newest 3 retained
  const turn11 = snapshotsByTurn[10];
  const turn11Shots = turn11.filter((e) => e.id.startsWith("obs-"));
  assert.equal(turn11Shots.slice(0, 8).every((e) => e.text.includes(PRUNED_SCREENSHOT_NOTE)), true);
  assert.equal(turn11Shots.slice(8).every((e) => !e.text.includes(PRUNED_SCREENSHOT_NOTE) && e.text.includes("data:image/png;base64,")), true);

  // Turns 12, 13, 14: byte-identical prefix again!
  for (let t = 12; t <= 14; t++) {
    const prev = snapshotsByTurn[t - 2];
    const curr = snapshotsByTurn[t - 1];
    assert.equal(
      JSON.stringify(curr.slice(0, prev.length)),
      JSON.stringify(prev),
      `turn ${t} must keep byte-identical prefix after boundary 2`
    );
  }

  // Plain events and unpruned screenshot events preserve exact reference identity
  for (let i = 0; i < history.length; i++) {
    if (history[i].kind === "user") {
      assert.equal(snapshotsByTurn[13][i], history[i], "plain user events must keep exact reference identity");
    }
  }

  // Structured Anthropic content blocks & custom { keepRecent, batchSize }
  const blocks = Array.from({ length: 5 }, (_, i) => ({
    role: "user",
    content: [
      { type: "text", text: `step ${i}` },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(128) } }
    ]
  }));
  // With keepRecent=2, batchSize=3 -> boundary is 5 -> evicts 3, retains 2
  const beforeBoundary = pruneContextScreenshots(blocks.slice(0, 4), { keepRecent: 2, batchSize: 3 });
  assert.equal(beforeBoundary.every((b) => b.content[1].type === "image"), true);
  const atBoundary = pruneContextScreenshots(blocks, { keepRecent: 2, batchSize: 3 });
  assert.equal(atBoundary.slice(0, 3).every((b) => b.content[1].type === "text" && b.content[1].text === PRUNED_SCREENSHOT_NOTE), true);
  assert.equal(atBoundary.slice(3).every((b) => b.content[1].type === "image"), true);

  // taskModelContext uses batch pruning deterministically in rebuild mode
  const fakeTask = {
    id: "t-cache",
    prompt: "Check pages",
    authorization: "ok",
    profileId: "p1",
    profileName: "Work",
    materials: [],
    attachments: [],
    outputs: [],
    items: [],
    plan: [],
    receipts: [],
    needsReconciliation: false,
    events: history.slice(0, 16) // 8 screenshots (turn 8 -> 4 pruned, 4 retained)
  };
  const ctx8 = taskModelContext(fakeTask);
  const ctx9 = taskModelContext({ ...fakeTask, events: history.slice(0, 18) }); // 9 screenshots (turn 9 -> still 4 pruned!)
  assert.equal(
    JSON.stringify(ctx9.recentHistory.slice(0, ctx8.recentHistory.length)),
    JSON.stringify(ctx8.recentHistory),
    "taskModelContext recentHistory prefix stays byte-identical between turns 8 and 9"
  );
});
