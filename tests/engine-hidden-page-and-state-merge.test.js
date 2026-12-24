const assert = require("node:assert/strict");
const test = require("node:test");
const { hiddenPagePointerOptions, mergeStorageState, verifyHiddenPageInput, setCheckedSequentially, SEQUENTIAL_POINTER } = require("../dist/main/browser-engine/engine");

const page = (hidden) => ({ evaluate: async () => hidden });
const locator = (visible, enabled) => ({ isVisible: async () => visible, isEnabled: async () => enabled });

test("pointer actions skip animation-frame checks only on a hidden page with a usable element", async () => {
  assert.deepEqual(await hiddenPagePointerOptions(page(true), locator(true, true)), { force: true });
  // A visible page keeps Playwright's full actionability checks.
  assert.deepEqual(await hiddenPagePointerOptions(page(false), locator(true, true)), {});
  // Invisible or disabled elements still go through the normal wait and its timeout error.
  assert.deepEqual(await hiddenPagePointerOptions(page(true), locator(false, true)), {});
  assert.deepEqual(await hiddenPagePointerOptions(page(true), locator(true, false)), {});
  // A failed probe never turns into a forced click.
  assert.deepEqual(await hiddenPagePointerOptions({ evaluate: async () => { throw new Error("detached"); } }, locator(true, true)), {});
  assert.deepEqual(await hiddenPagePointerOptions(page(true), { isVisible: async () => { throw new Error("gone"); }, isEnabled: async () => true }), {});
});

function fakeContext({ failOrigin } = {}) {
  const log = { cookies: [], pages: [], cleared: 0 };
  return {
    log,
    async addCookies(cookies) { log.cookies.push(...cookies); },
    async setStorageState() { log.cleared += 1; },
    async newPage() {
      const record = { origin: null, items: null, closed: false, routed: false };
      log.pages.push(record);
      return {
        async route() { record.routed = true; },
        async goto(origin) { if (origin === failOrigin) throw new Error("blocked"); record.origin = origin; },
        async evaluate(_fn, items) { record.items = items; },
        async close() { record.closed = true; }
      };
    }
  };
}

test("state merge adds cookies and localStorage keys without clearing the context", async () => {
  const context = fakeContext();
  const result = await mergeStorageState(context, {
    cookies: [{ name: "sid", value: "v", domain: ".example.com", path: "/" }],
    origins: [
      { origin: "https://app.example.com", localStorage: [{ name: "token", value: "t" }, { name: 1, value: "bad" }] },
      { origin: "https://empty.example.com", localStorage: [] }
    ]
  });
  assert.deepEqual(result, { cookies: 1, origins: 1, originsSkipped: [] });
  assert.equal(context.log.cleared, 0);
  assert.deepEqual(context.log.cookies.map(cookie => cookie.name), ["sid"]);
  assert.equal(context.log.pages.length, 1);
  assert.deepEqual(context.log.pages[0], { origin: "https://app.example.com", items: [{ name: "token", value: "t" }], closed: true, routed: true });
});

test("state merge reports origins it could not write and always closes its helper page", async () => {
  const context = fakeContext({ failOrigin: "https://blocked.example.com" });
  const result = await mergeStorageState(context, {
    cookies: [],
    origins: [
      { origin: "https://blocked.example.com", localStorage: [{ name: "a", value: "1" }] },
      { origin: "chrome://settings", localStorage: [{ name: "a", value: "1" }] }
    ]
  });
  assert.deepEqual(result, { cookies: 0, origins: 0, originsSkipped: ["https://blocked.example.com", "chrome://settings"] });
  assert.deepEqual(context.log.cookies, []);
  assert.equal(context.log.pages.length, 1);
  assert.equal(context.log.pages[0].closed, true);
});

// evaluate() is called twice: once to arm the probe, once to read which trusted input arrived.
function probeLocator({ arm = true, seen }) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async evaluate() {
      calls += 1;
      if (calls === 1) { if (arm instanceof Error) throw arm; return arm; }
      if (seen instanceof Error) throw seen;
      return seen;
    }
  };
}
const INPUT_UNAVAILABLE = { code: "BROWSER_PAGE_INPUT_UNAVAILABLE" };
// A hidden application still delivers mouse moves but drops button presses.
const movesOnly = { press: 0, move: 3 };
const pressed = { press: 2, move: 3 };

test("a forced click on a hidden page fails loudly when no button press reached the page", async () => {
  // Playwright reports the click as done although only the mouse move arrived.
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: movesOnly }), async () => undefined), INPUT_UNAVAILABLE);
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: { press: 0, move: 0 } }), async () => undefined, { expect: "move" }), INPUT_UNAVAILABLE);
  // check/uncheck notice the unchanged state themselves; the cause is reported as missing input.
  await assert.rejects(
    () => verifyHiddenPageInput(probeLocator({ seen: movesOnly }), async () => { throw new Error("Clicking the checkbox did not change its state"); }, { judgeSuccess: false }),
    INPUT_UNAVAILABLE
  );
});

test("a forced action on a hidden page keeps its own result when input arrived or cannot be judged", async () => {
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: pressed }), async () => "clicked"), "clicked");
  // hover only needs the move.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: movesOnly }), async () => "hovered", { expect: "move" }), "hovered");
  // check on an already checked box sends no input and succeeds.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: { press: 0, move: 0 } }), async () => "already checked", { judgeSuccess: false }), "already checked");
  // Input arrived but the action failed for its own reason: that error is kept.
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: pressed }), async () => { throw new Error("own failure"); }), /own failure/);
  // The element or document is gone after the action (navigation), or the probe was replaced: the page reacted.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: new Error("context destroyed") }), async () => "navigated"), "navigated");
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: null }), async () => "new document"), "new document");
  // The probe could not be installed: run the action and do not read a probe that is not there.
  const unarmed = probeLocator({ arm: new Error("detached"), seen: movesOnly });
  assert.equal(await verifyHiddenPageInput(unarmed, async () => "ran"), "ran");
  assert.equal(unarmed.calls, 1);
});

// The Gateway once forwarded a pipelined click as release, move, press: the page saw mouseup
// before mousedown, the element got no click, and the command still reported success.
const releasedFirst = { press: 2, move: 1, hit: 2, releaseFirst: true };
const onTarget = { press: 2, move: 1, hit: 2, releaseFirst: false };
const onAnotherElement = { press: 2, move: 1, hit: 0, releaseFirst: false };

test("a forced click whose release reached the page before its press is reported as failed", async () => {
  const outOfOrder = { code: "BROWSER_PAGE_INPUT_UNAVAILABLE", message: /release before the press/ };
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: releasedFirst }), async () => "clicked"), outOfOrder);
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: releasedFirst }), async () => "clicked", { judgeTarget: true }), outOfOrder);
  // check/uncheck report their own unchanged state; the order explains it.
  await assert.rejects(
    () => verifyHiddenPageInput(probeLocator({ seen: releasedFirst }), async () => { throw new Error("Clicking the checkbox did not change its state"); }, { judgeSuccess: false }),
    outOfOrder
  );
  // check/uncheck that did change the state judge themselves.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: releasedFirst }), async () => "checked", { judgeSuccess: false }), "checked");
  // hover has no press to order.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: { press: 0, move: 2, hit: 0, releaseFirst: true } }), async () => "hovered", { expect: "move" }), "hovered");
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: onTarget }), async () => "clicked", { judgeTarget: true }), "clicked");
});

test("a forced click taken by an element on top of the target is reported as failed", async () => {
  const intercepted = { code: "BROWSER_CLICK_INTERCEPTED" };
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: onAnotherElement }), async () => "clicked", { judgeTarget: true }), intercepted);
  // Only click and dblclick ask for it: a styled checkbox is often toggled through what covers it.
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: onAnotherElement }), async () => "checked", { judgeSuccess: false }), "checked");
  assert.equal(await verifyHiddenPageInput(probeLocator({ seen: onAnotherElement }), async () => "clicked"), "clicked");
  // The action's own failure is kept.
  await assert.rejects(() => verifyHiddenPageInput(probeLocator({ seen: onAnotherElement }), async () => { throw new Error("own failure"); }, { judgeTarget: true }), /own failure/);
});

function checkbox(states) {
  const clicks = [];
  let reads = 0;
  return { clicks, isChecked: async () => states[Math.min(reads++, states.length - 1)], click: async (options) => { clicks.push(options); } };
}

test("check and uncheck click with one event at a time and verify the resulting state", async () => {
  // With a delay Playwright waits for each event's reply instead of sending move, press and release at once.
  assert.ok(SEQUENTIAL_POINTER.delay > 0);
  const unchecked = checkbox([false, true]);
  await setCheckedSequentially(unchecked, true, { force: true });
  assert.deepEqual(unchecked.clicks, [{ force: true, ...SEQUENTIAL_POINTER }]);
  const checked = checkbox([true, false]);
  await setCheckedSequentially(checked, false);
  assert.deepEqual(checked.clicks, [{ ...SEQUENTIAL_POINTER }]);
  // Already in the requested state: no input at all.
  for (const [state, want] of [[true, true], [false, false]]) {
    const same = checkbox([state]);
    await setCheckedSequentially(same, want);
    assert.deepEqual(same.clicks, []);
  }
  // The click did not change it: fail, never report success.
  const stuck = checkbox([false, false]);
  await assert.rejects(() => setCheckedSequentially(stuck, true), /did not change its state/);
  assert.equal(stuck.clicks.length, 1);
});
