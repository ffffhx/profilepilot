const assert = require("node:assert/strict");
const test = require("node:test");
const { hiddenPagePointerOptions, mergeStorageState } = require("../dist/main/browser-engine/engine");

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
