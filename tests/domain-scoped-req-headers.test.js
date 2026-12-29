require('./helpers/native-dom-source.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { BrowserDebugSession } = require('../src/main/browser-debug/session.ts');
const { parseDebugArgs } = require('../src/main/browser-debug/arguments.ts');
const {
  urlGlobToMatcher,
  parseHeaderEntries,
  mergeRequestHeaders
} = require('../src/main/browser-debug/records.ts');
const { BrowserEngine } = require('../src/main/browser-engine/engine.ts');

async function debugFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-req-headers-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const calls = [];
  const debug = new BrowserDebugSession(
    {
      check() {},
      async send(method, params, sessionId) {
        calls.push({ method, params, sessionId, at: Date.now() });
        return {};
      }
    },
    root
  );
  debug.bindTarget('tab-1');
  await debug.start();
  const pause = (requestId, url, headers = {}, resourceType = 'Fetch') => {
    debug.event({
      method: 'Fetch.requestPaused',
      params: { requestId, request: { url, headers }, resourceType }
    });
  };
  return { debug, calls, pause };
}

test('urlGlobToMatcher scopes scheme+host patterns strictly and prevents query-string leakage', () => {
  const internal = urlGlobToMatcher('*://*.example.internal/*');
  assert.equal(internal('https://app.example.internal/api/v1'), true);
  assert.equal(internal('http://a.b.example.internal/'), true);
  assert.equal(internal('https://APP.EXAMPLE.INTERNAL/Users'), true);

  assert.equal(internal('https://example.external/api/v1'), false);
  assert.equal(internal('https://evil-example.internal/api/v1'), false);
  assert.equal(internal('https://example.internal/api/v1'), false);
  assert.equal(
    internal('https://analytics.thirdparty.com/pixel?ref=https://app.example.internal/home'),
    false,
    'third-party URL containing internal domain in query string must never match'
  );

  const portScoped = urlGlobToMatcher('http://127.0.0.1:4100/*');
  assert.equal(portScoped('http://127.0.0.1:4100/'), true);
  assert.equal(portScoped('http://127.0.0.1:4100/api?x=1'), true);
  assert.equal(portScoped('http://127.0.0.1:4101/api'), false);
  assert.equal(portScoped('http://127.0.0.1:41000/api'), false);
  assert.equal(portScoped('https://127.0.0.1:4100/api'), false);

  const pathGlob = urlGlobToMatcher('*/api/items*');
  assert.equal(pathGlob('https://any.host/api/items?page=1'), true);
  assert.equal(pathGlob('https://any.host/other'), false);
});

test('parseHeaderEntries and mergeRequestHeaders validate, preserve existing headers, and override case-insensitively', () => {
  const parsed = parseHeaderEntries('{"x-use-ppe":"1","X-TT-Env":"test-lane"}', 'reqHeaders');
  assert.deepEqual(parsed, [
    { name: 'x-use-ppe', value: '1' },
    { name: 'X-TT-Env', value: 'test-lane' }
  ]);

  assert.throws(() => parseHeaderEntries('not-json', 'reqHeaders'), /JSON object/);
  assert.throws(() => parseHeaderEntries('[]', 'reqHeaders'), /JSON object/);
  assert.throws(() => parseHeaderEntries({ ':authority': 'evil' }, 'reqHeaders'), /Invalid header name/);
  assert.throws(() => parseHeaderEntries({ 'bad name': '1' }, 'reqHeaders'), /Invalid header name/);
  assert.throws(() => parseHeaderEntries({ 'x-ok': 'line1\r\nX-Injected: 1' }, 'reqHeaders'), /Invalid header value/);

  const merged = mergeRequestHeaders(
    {
      ':authority': 'app.example.internal',
      Accept: 'application/json',
      Authorization: 'Bearer secret-token',
      'X-TT-Env': 'old-lane',
      'x-client': 'keep-me'
    },
    [
      { name: 'x-use-ppe', value: '1' },
      { name: 'x-tt-env', value: 'test-lane' }
    ]
  );

  assert.deepEqual(merged, [
    { name: 'Accept', value: 'application/json' },
    { name: 'Authorization', value: 'Bearer secret-token' },
    { name: 'x-tt-env', value: 'test-lane' },
    { name: 'x-client', value: 'keep-me' },
    { name: 'x-use-ppe', value: '1' }
  ]);
});

test('BrowserDebugSession injects reqHeaders strictly on matched domains, merges multi-rule headers, and cleans up on clear', async (t) => {
  const f = await debugFixture(t);

  const added = await f.debug.command('route', {
    match: '*://*.example.internal/*',
    reqHeaders: '{"x-use-ppe":"1","x-tt-env":"base-lane"}'
  });
  assert.equal(added.routes.length, 1);
  assert.equal(added.routes[0].action, 'headers');
  assert.deepEqual(added.routes[0].reqHeaders, { 'x-use-ppe': '1', 'x-tt-env': 'base-lane' });
  assert.deepEqual(added.routes[0].headers, []);

  // Fetch.enable must be scoped to the configured URL pattern (never global '*')
  const enableCall = f.calls.filter((c) => c.method === 'Fetch.enable').at(-1);
  assert.deepEqual(enableCall.params, {
    patterns: [{ urlPattern: '*://*.example.internal/*', requestStage: 'Request' }]
  });

  // Add a narrower subdomain rule to verify oldest->newest header composition
  const added2 = await f.debug.command('route', {
    match: '*://api.example.internal/*',
    reqHeaders: { 'x-tt-env': 'override-lane', 'x-lane-scope': 'api' }
  });
  assert.equal(added2.routes.length, 2);

  // 1. Matched subdomain request gets both rules merged + existing headers preserved
  f.pause('req-matched', 'https://api.example.internal/v1/items', {
    Accept: 'application/json',
    'X-TT-Env': 'client-old',
    'x-keep': 'yes'
  });
  await new Promise((r) => setImmediate(r));
  const matchedContinue = f.calls.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-matched');
  assert.ok(matchedContinue, 'matched request must continue');
  assert.deepEqual(matchedContinue.params.headers, [
    { name: 'Accept', value: 'application/json' },
    { name: 'x-tt-env', value: 'override-lane' },
    { name: 'x-keep', value: 'yes' },
    { name: 'x-use-ppe', value: '1' },
    { name: 'x-lane-scope', value: 'api' }
  ]);

  // 2. Non-matched third-party request (even with internal URL in query) gets zero injected headers
  f.pause('req-thirdparty', 'https://cdn.thirdparty.com/beacon?next=https://api.example.internal/v1/items', {
    Accept: '*/*'
  });
  await new Promise((r) => setImmediate(r));
  const thirdPartyContinue = f.calls.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-thirdparty');
  assert.deepEqual(thirdPartyContinue.params, { requestId: 'req-thirdparty' });

  // 3. Clearing one rule by ID keeps the remaining rule active
  const secondId = added2.routes[1].id;
  const afterRemoveOne = await f.debug.command('route', { action: 'clear', id: secondId });
  assert.equal(afterRemoveOne.routes.length, 1);
  assert.equal(afterRemoveOne.routes[0].url, '*://*.example.internal/*');

  // 4. Clearing all disables Fetch cleanly
  const afterClearAll = await f.debug.command('route', { action: 'clear' });
  assert.equal(afterClearAll.routes.length, 0);
  assert.equal(f.calls.at(-1).method, 'Fetch.disable');
});

test('BrowserDebugSession validates reqHeaders combinations and supports delay + reqHeaders', async (t) => {
  const f = await debugFixture(t);

  await assert.rejects(
    f.debug.command('route', { match: '*://a.test/*', reqHeaders: '{}' }),
    /non-empty/
  );
  await assert.rejects(
    f.debug.command('route', { match: '*://a.test/*', abort: true, reqHeaders: { 'x-a': '1' } }),
    /abort cannot be combined/
  );
  await assert.rejects(
    f.debug.command('route', { match: '*://a.test/*', status: 500, reqHeaders: { 'x-a': '1' } }),
    /reqHeaders cannot be combined/
  );

  // Delay + reqHeaders forwards with injected headers after delay
  await f.debug.command('route', { match: 'http://127.0.0.1:9999/*', delayMs: 40, reqHeaders: { 'x-use-ppe': '1' } });
  const t0 = Date.now();
  f.pause('req-delay-hdr', 'http://127.0.0.1:9999/api', { Accept: 'text/plain' });
  await new Promise((r) => setTimeout(r, 80));
  const cont = f.calls.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'req-delay-hdr');
  assert.ok(cont);
  assert.ok(cont.at - t0 >= 30);
  assert.deepEqual(cont.params.headers, [
    { name: 'Accept', value: 'text/plain' },
    { name: 'x-use-ppe', value: '1' }
  ]);
});

test('parseDebugArgs parses --req-headers JSON and repeatable --req-header Name: Value', () => {
  assert.deepEqual(
    parseDebugArgs('route', ['--match', '*://*.example.internal/*', '--req-headers', '{"x-use-ppe":"1","x-tt-env":"lane"}']),
    {
      action: 'route',
      match: '*://*.example.internal/*',
      url: '*://*.example.internal/*',
      reqHeaders: '{"x-use-ppe":"1","x-tt-env":"lane"}'
    }
  );

  assert.deepEqual(
    parseDebugArgs('route', [
      '--match', '*://*.example.internal/*',
      '--req-header', 'x-use-ppe: 1',
      '--req-header=x-tt-env: test-lane'
    ]),
    {
      action: 'route',
      match: '*://*.example.internal/*',
      url: '*://*.example.internal/*',
      reqHeaders: { 'x-use-ppe': '1', 'x-tt-env': 'test-lane' }
    }
  );

  assert.deepEqual(
    parseDebugArgs('route', [
      '--match', '*://*.example.internal/*',
      '--req-headers', '{"x-use-ppe":"1","x-tt-env":"old"}',
      '--req-header', 'x-tt-env: new'
    ]).reqHeaders,
    { 'x-use-ppe': '1', 'x-tt-env': 'new' }
  );

  assert.throws(() => parseDebugArgs('route', ['--match', '*://a/*', '--req-header', 'missing-colon']), /Name: Value/);
});

test('BrowserEngine set headers preserves global mode and delegates --match / list / clear to scoped Fetch routes', async () => {
  const extraHeaderCalls = [];
  const cdpCalls = [];
  const engine = new BrowserEngine();

  // Minimal wired fake session inside BrowserEngine for unit testing settings("headers")
  engine.browser = { isConnected: () => true };
  engine.context = {
    async setExtraHTTPHeaders(headers) {
      extraHeaderCalls.push(headers);
    }
  };
  engine.page = { isClosed: () => false };
  engine.frame = { isDetached: () => false };
  engine.selectedTargetId = 'target-1';
  engine.transport = {
    async attachDebug() { return 'debug-sess-1'; },
    async request(method, params, sessionId) {
      cdpCalls.push({ method, params, sessionId });
      return {};
    }
  };

  // 1. Legacy global set headers remains backward compatible
  await engine.settings(['headers', '{"x-global":"yes"}']);
  assert.deepEqual(extraHeaderCalls, [{ 'x-global': 'yes' }]);
  assert.equal(cdpCalls.length, 0);

  // 2. Scoped set headers --match installs a Fetch route without touching context.setExtraHTTPHeaders
  const scoped1 = await engine.settings(['headers', '--match', '*://*.example.internal/*', '{"x-use-ppe":"1","x-tt-env":"test-lane"}']);
  assert.equal(extraHeaderCalls.length, 1, 'scoped set headers must not call global setExtraHTTPHeaders');
  assert.equal(scoped1.routes.length, 1);
  assert.equal(scoped1.routes[0].url, '*://*.example.internal/*');
  assert.deepEqual(scoped1.routes[0].reqHeaders, { 'x-use-ppe': '1', 'x-tt-env': 'test-lane' });

  // 3. Reversed argument order also works
  const scoped2 = await engine.settings(['headers', '{"x-other":"2"}', '--match', 'http://127.0.0.1:4100/*']);
  assert.equal(scoped2.routes.length, 2);

  // 4. Add an unrelated delay route and ensure `set headers clear` preserves it
  await engine.debugCommand('route', ['--match', '*/slow/*', '--delay', '500']);
  const listedHeaders = await engine.settings(['headers', 'list']);
  assert.equal(listedHeaders.routes.length, 2);

  const afterClearOne = await engine.settings(['headers', 'clear', 'http://127.0.0.1:4100/*']);
  assert.equal(afterClearOne.routes.length, 1);
  assert.equal(afterClearOne.routes[0].url, '*://*.example.internal/*');

  const afterClearAllHeaders = await engine.settings(['headers', 'clear']);
  assert.equal(afterClearAllHeaders.routes.length, 0);

  // Unrelated delay route is still intact!
  const remainingAllRoutes = await engine.debugCommand('route', ['list']);
  assert.equal(remainingAllRoutes.routes.length, 1);
  assert.equal(remainingAllRoutes.routes[0].action, 'delay');
});
