const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { loadCli } = require('./cli-test-build.cjs');
const { fixtureTempDir } = require('./helpers/fixture-home.cjs');

const { IphoneUsb } = loadCli('src/main/phones/iphone-usb.ts');
const { findXcode, prepareXcodeRunner } = loadCli('src/main/phones/iphone-xcode.ts');
const { IphonesService, compactIphoneSource } = loadCli('src/main/phones/iphone.ts');
const { AdbForwarding } = loadCli('src/main/phones/adb-forwarding.ts');
const { MacMessagesSync } = loadCli('src/main/phones/mac-messages.ts');
const { SmsInbox, extractVerificationCode } = loadCli('src/main/phones/sms-inbox.ts');
const { PhonesService } = loadCli('src/main/phones/service.ts');
const { executePhoneCommand } = loadCli('src/main/phones/management.ts');
const { runPhoneCli } = loadCli('src/main/phones/cli.ts');
const { runIphoneCli } = loadCli('src/main/phones/iphone-cli.ts');
const { runPhoneSmsCli, parseSmsSince, parseSmsTimeout } = loadCli('src/main/phones/sms-cli.ts');

const UDID = '00008110-0011223344556677';

// Removed after the whole file: a test's close() hooks must run before the
// directory goes away, or Windows refuses to delete the still-open databases.
function mkTempDir(_t, prefix) {
  return fixtureTempDir(prefix);
}

// ---------- Fix #4A: iphone-usb.ts SIGKILL escalation + Windows process-tree kill + runner cleanup ----------

test('IphoneUsb dispose escalates to SIGKILL on POSIX and force-kills process tree on Windows, cleaning up runner temp dirs', async t => {
  for (const platform of ['darwin', 'win32']) {
    const dir = mkTempDir(t, `pp-usb-kill-${platform}-`);
    const signals = [];
    const forceKilled = [];
    let cleanedUp = 0;

    const child = new EventEmitter();
    child.pid = 42424;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = sig => {
      signals.push(sig || 'SIGTERM');
      // Deliberately ignore SIGTERM so dispose() must escalate after grace timeout.
      if (sig === 'SIGKILL') {
        child.signalCode = 'SIGKILL';
        queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
      }
      return true;
    };

    const tools = {
      directory: dir,
      platform,
      devices: async () => [{ udid: UDID, name: 'iPhone 15', version: '18.2' }],
      run: async args => args[0] === 'apps'
        ? JSON.stringify([{ CFBundleIdentifier: 'dev.test.WebDriverAgentRunner', CFBundleExecutable: 'WebDriverAgentRunner-Runner' }])
        : JSON.stringify([{ udid: UDID }]),
      spawn: args => {
        if (args[0] === 'image') {
          const img = new EventEmitter();
          img.exitCode = null; img.signalCode = null; img.kill = () => true;
          queueMicrotask(() => { img.exitCode = 0; img.emit('exit', 0); });
          return img;
        }
        return child;
      }
    };

    let startedRunner = false;
    const usb = new IphoneUsb(
      tools,
      { ready: async () => 'iphone-id', ended() {}, changed() {} },
      async () => ({ endpoint: 'http://127.0.0.1:19876', close: async () => {} }),
      async () => {
        if (!startedRunner) throw new Error('not ready yet');
        return { value: { ready: true } };
      },
      async () => (platform === 'darwin' ? '/Applications/Xcode.app/Contents/Developer' : undefined),
      async () => ({
        start: () => { startedRunner = true; return child; },
        cleanup: async () => { cleanedUp++; }
      }),
      {
        disposeGraceMs: 25,
        disposeForceMs: 200,
        forceKillChild: async (target, targetPlatform) => {
          forceKilled.push({ pid: target.pid, platform: targetPlatform });
          target.kill('SIGKILL');
        }
      }
    );

    if (platform === 'win32') {
      const origSpawn = tools.spawn;
      tools.spawn = args => {
        if (args[0] === 'runwda') startedRunner = true;
        return origSpawn(args);
      };
    }

    usb.start({ udid: UDID });
    for (let i = 0; i < 100 && usb.status()[0]?.phase !== 'ready'; i++) await delay(10);
    assert.equal(usb.status()[0].phase, 'ready');

    await usb.stop(UDID);
    assert.equal(usb.status()[0].phase, 'stopped');
    assert.ok(signals.includes('SIGTERM'), `${platform}: sends initial SIGTERM`);
    assert.ok(signals.includes('SIGKILL'), `${platform}: escalates to SIGKILL`);
    assert.equal(forceKilled.length, 1);
    assert.equal(forceKilled[0].platform, platform);
    assert.equal(forceKilled[0].pid, 42424);
    if (platform === 'darwin') assert.equal(cleanedUp, 1, 'cleans up Xcode runner temp dir on stop');
  }
});

// ---------- Fix #4B: iphone.ts @eN 500-char truncation BEGINSWITH, tolerant rect/value, single preflight, safe JSON ----------

test('iphone.ts handles >500-char @eN via BEGINSWITH, tolerates minor rect/value jitter, avoids double preflight, and degrades corrupt JSON', async t => {
  const longPrefix = 'A'.repeat(499) + '😀'; // Surrogate pair straddling index 499..500
  const longName = longPrefix + '_tail_name_beyond_500';
  const longLabel = 'L'.repeat(560);

  const compacted = compactIphoneSource({
    type: 'XCUIElementTypeApplication',
    name: 'LongApp',
    children: [{ type: 'XCUIElementTypeButton', name: longName, label: longLabel, rect: { x: 10, y: 20, width: 100, height: 40 } }]
  });
  assert.equal(compacted.elements[0].name.length, 499, 'does not split UTF-16 surrogate pair at boundary');
  assert.equal(compacted.elements[0].label.length, 500);
  assert.deepEqual(compacted.truncated['@e1'], { name: true, label: true });

  const root = mkTempDir(t, 'pp-iphone-fix4-');
  // Seed corrupt iphones.json to verify try/catch degradation instead of startup crash:
  fs.writeFileSync(path.join(root, 'iphones.json'), '{not valid json');

  const calls = [];
  const deviceUuid = randomUUID();
  let remote = null;
  let tree = {
    type: 'Application',
    name: 'DemoApp',
    children: [
      {
        type: 'Button',
        name: longName,
        label: longLabel,
        value: '00:59',
        rect: { x: 20, y: 100, width: 200, height: 44 }
      }
    ]
  };
  let returnedRect = { x: 21, y: 101, width: 200, height: 44 }; // 1pt jitter

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    calls.push({ method: req.method, route: req.url, body });
    const reply = value => res.end(JSON.stringify({ value, sessionId: remote }));
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/status') return reply({ ready: true, os: { name: 'iOS', version: '18.2' }, device: 'iphone', build: { productBundleIdentifier: 'com.example.WDA' } });
    if (req.url === '/wda/device/info') return reply({ uuid: deviceUuid, name: 'iPhone 15', model: 'iPhone', isSimulator: false });
    if (req.url === '/session' && req.method === 'POST') { remote = randomUUID(); return reply({ sessionId: remote }); }
    if (req.url === `/session/${remote}` && req.method === 'DELETE') { remote = null; return reply(null); }
    const route = req.url.slice(`/session/${remote}`.length);
    if (route === '/source?format=json') return reply(tree);
    if (route === '/elements') return reply([
      { 'element-6066-11e4-a52e-4f735466cecf': 'elem-match' },
      { 'element-6066-11e4-a52e-4f735466cecf': 'elem-other' }
    ]);
    if (route === '/element/elem-match/rect') return reply(returnedRect);
    if (route === '/element/elem-other/rect') return reply({ x: 20, y: 500, width: 200, height: 44 });
    return reply(null);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const service = new IphonesService(root, 'Test Mac', () => {});
  assert.deepEqual(service.devices(), [], 'corrupt iphones.json degrades cleanly to empty list');
  t.after(async () => {
    await service.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  const device = await service.add({ endpoint: `http://127.0.0.1:${server.address().port}`, name: 'iPhone 15' });
  // Ensure atomic persist left no stray .tmp files:
  assert.deepEqual(fs.readdirSync(root).filter(f => f.endsWith('.tmp')), []);

  calls.length = 0;
  await service.start({ id: device.id, mode: 'control', controller: 'test', task: 'fix4' });
  assert.equal(calls.filter(c => c.route === '/status').length, 1, 'start() queries /status once (no double preflight)');

  const state = () => service.devices()[0].state;
  const perform = action => service.perform({
    id: device.id,
    sessionId: state().sessionId,
    generation: state().generation,
    requestId: randomUUID(),
    action,
    observeAfter: false
  });

  calls.length = 0;
  const snap = await perform({ kind: 'snapshot' });
  assert.equal(calls.filter(c => c.route === '/wda/device/info').length, 0, 'perform() skips /wda/device/info using cached session identity');
  const ref = snap.result.elements[0].ref;

  // Simulate 2pt rect animation jitter, live countdown value change, AND an unrelated toast inserted before the button:
  tree = {
    type: 'Application',
    name: 'DemoApp',
    children: [
      { type: 'StaticText', name: 'toast', label: '已更新', rect: { x: 0, y: 0, width: 100, height: 20 } },
      {
        type: 'Button',
        name: longName,
        label: longLabel,
        value: '00:58',
        rect: { x: 22, y: 101, width: 200, height: 44 }
      }
    ]
  };
  calls.length = 0;
  await perform({ kind: 'click', selector: { ref } });
  const elementsReq = calls.find(c => c.route.endsWith('/elements'));
  assert.ok(elementsReq, 'queried /elements');
  assert.match(elementsReq.body.value, /name BEGINSWITH "/);
  assert.match(elementsReq.body.value, /label BEGINSWITH "/);
  assert.equal(calls.some(c => c.route.endsWith('/element/elem-match/click')), true, 'resolved unique element within 4pt rect tolerance');
  assert.equal(calls.filter(c => c.route === '/wda/device/info').length, 0, 'perform() never repeats /wda/device/info');

  // Verify genuine app switch still triggers PHONE_STALE_REFERENCE:
  const snap2 = await perform({ kind: 'snapshot' });
  tree = { type: 'Application', name: 'OtherApp', children: tree.children };
  await assert.rejects(
    perform({ kind: 'click', selector: { ref: snap2.result.elements[1].ref } }),
    err => err.code === 'PHONE_STALE_REFERENCE'
  );
});

test('PhonesService and AdbForwarding degrade cleanly on corrupt persisted JSON files', t => {
  const root = mkTempDir(t, 'pp-corrupt-json-');
  for (const name of ['devices.json', 'app-disconnected.json', 'device-identities.json', 'pattern-layout.json', 'adb-forwards.json']) {
    fs.writeFileSync(path.join(root, name), '{BROKEN JSON');
  }
  const forwarding = new AdbForwarding({ run: async () => '' }, path.join(root, 'adb-forwards.json'));
  assert.deepEqual(forwarding.owners(), []);

  const service = new PhonesService({
    root,
    apkPath: path.join(root, 'missing.apk'),
    adb: { run: async () => '' }
  });
  t.after(() => service.close());
  assert.deepEqual(service.snapshot().devices, []);
});

// ---------- Fix #4C: mac-messages.ts mkdirSync, non-blocking pollAsync, RCS + previewed SMS, WAL busy_timeout ----------

test('MacMessagesSync save creates missing directories and pollAsync reads WAL RCS/previewed SMS off main thread', async t => {
  const root = mkTempDir(t, 'pp-mac-async-');
  const nestedConfigDir = path.join(root, 'nested', 'state');
  const chatDbPath = path.join(root, 'chat.db');
  const epoch = Date.UTC(2001, 0, 1);

  const db = new DatabaseSync(chatDbPath);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE handle (id TEXT);
    INSERT INTO handle VALUES ('BankAlert');
    CREATE TABLE message (guid TEXT, handle_id INTEGER, service TEXT, is_from_me INTEGER,
      item_type INTEGER, associated_message_type INTEGER, text TEXT, attributedBody BLOB, date INTEGER,
      cache_has_attachments INTEGER, subject TEXT)`);

  const inbox = new SmsInbox(root, {
    encrypt: value => Buffer.from(value, 'utf8'),
    decrypt: buf => buf.toString('utf8')
  }, () => {});
  const sync = new MacMessagesSync(nestedConfigDir, chatDbPath, inbox);
  t.after(() => { sync.close(); db.close(); inbox.close(); });

  // configureAsync succeeds even though nestedConfigDir does not exist yet:
  const initialStatus = await sync.configureAsync(true);
  assert.equal(initialStatus.state, 'ready');
  assert.equal(fs.existsSync(path.join(nestedConfigDir, 'iphone-sms-sync.json')), true);

  const now = Date.now();
  const nsDate = BigInt(now - epoch) * 1000000n;
  db.prepare('INSERT INTO message VALUES (?,1,?,?,?,?,?,?,?,?,?)').run(
    randomUUID(), 'RCS', 0, 0, 0, '【测试】您的验证码为 482910，5分钟内有效', null, nsDate, 1, ''
  );
  await sync.pollAsync();
  const entries = inbox.listWithSource();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sourceDevice, 'mac-messages');
  assert.equal(entries[0].sender, 'BankAlert');
  assert.match(entries[0].message, /482910/);
});

// ---------- Fix #4D: iphone-xcode.ts readdir catch, multi-Xcode stable selection, /tmp/ppilot-wda-* cleanup ----------

test('findXcode handles missing Applications dir and prefers stable Xcode.app alongside Xcode-beta.app', async t => {
  // Missing /Applications does not throw:
  const missing = await findXcode({
    platform: 'darwin',
    env: {},
    applicationsDir: path.join(os.tmpdir(), `nonexistent-apps-${randomUUID()}`),
    execXcodeSelect: async () => undefined
  });
  assert.equal(missing, undefined);

  // Create fake Applications dir with both Xcode.app and Xcode-beta.app:
  const appsDir = mkTempDir(t, 'pp-fake-apps-');
  const makeXcode = name => {
    const bin = path.join(appsDir, name, 'Contents/Developer/usr/bin');
    fs.mkdirSync(bin, { recursive: true });
    const tool = path.join(bin, 'xcodebuild');
    fs.writeFileSync(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return path.join(appsDir, name, 'Contents/Developer');
  };
  const betaDir = makeXcode('Xcode-beta.app');
  const stableDir = makeXcode('Xcode.app');

  const picked = await findXcode({
    platform: 'darwin',
    env: {},
    applicationsDir: appsDir,
    execXcodeSelect: async () => '/Library/Developer/CommandLineTools'
  });
  assert.equal(picked, stableDir, 'prefers Xcode.app over Xcode-beta.app');
  assert.notEqual(picked, betaDir);

  // Also test versioned stable + beta without exact Xcode.app:
  const appsDir2 = mkTempDir(t, 'pp-fake-apps2-');
  const makeXcode2 = name => {
    const bin = path.join(appsDir2, name, 'Contents/Developer/usr/bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'xcodebuild'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return path.join(appsDir2, name, 'Contents/Developer');
  };
  makeXcode2('Xcode-beta.app');
  const stableVersioned = makeXcode2('Xcode-16.2.app');
  const picked2 = await findXcode({
    platform: 'darwin',
    env: {},
    applicationsDir: appsDir2,
    execXcodeSelect: async () => undefined
  });
  assert.equal(picked2, stableVersioned);

  // Non-darwin returns undefined:
  assert.equal(await findXcode({ platform: 'win32', env: {}, applicationsDir: appsDir }), undefined);
});

test('prepareXcodeRunner cleans up ppilot-wda-* temp directory on cleanup and error', async t => {
  const tmpBase = mkTempDir(t, 'pp-wda-tmp-');
  const runner = await prepareXcodeRunner(UDID, 'dev.test.WDARunner', path.join(tmpBase, 'missing-dev'), tmpBase);
  assert.equal(fs.existsSync(runner.directory), true);
  assert.ok(path.basename(runner.directory).startsWith('ppilot-wda-'));
  await runner.cleanup();
  assert.equal(fs.existsSync(runner.directory), false);
  // Idempotent second cleanup:
  await runner.cleanup();
});

// ---------- Feat #1: ppilot phone sms list / wait (Android + iPhone Mac Messages) ----------

test('extractVerificationCode handles Chinese/English OTP formats without false positives on dates or card tails', () => {
  assert.equal(extractVerificationCode('【抖音】验证码123456，5分钟内有效'), '123456');
  assert.equal(extractVerificationCode('Your Google verification code is G-739201'), '739201');
  assert.equal(extractVerificationCode('Your security code is 123-456. Do not share.'), '123456');
  assert.equal(extractVerificationCode('849201 is your Apple ID code.'), '849201');
  assert.equal(extractVerificationCode('登录口令：9042'), '9042');
  assert.equal(extractVerificationCode('【招商银行】您尾号1234的银行卡于2026-12-13消费100.00元'), null);
  assert.equal(extractVerificationCode('Meeting rescheduled to 2026-12-13 14:30'), null);
});

test('ppilot phone sms list and wait work end-to-end across Android and iPhone (Mac Messages)', async t => {
  const root = mkTempDir(t, 'pp-sms-cli-');
  const inbox = new SmsInbox(root, {
    encrypt: value => Buffer.from(value, 'utf8'),
    decrypt: buf => buf.toString('utf8')
  }, () => {});
  const androidStatusId = randomUUID();
  const deviceFile = path.join(root, 'devices.json');
  fs.writeFileSync(deviceFile, JSON.stringify({
    'ANDROID-1': { statusDeviceId: androidStatusId, token: 'a'.repeat(64), name: 'Pixel 9' }
  }));
  let macSyncCalls = 0;
  const service = new PhonesService({
    root,
    apkPath: path.join(root, 'missing.apk'),
    adb: { run: async () => '' },
    smsInbox: {
      receive: inbox.receive.bind(inbox),
      list: inbox.list.bind(inbox),
      listWithSource: inbox.listWithSource.bind(inbox),
      subscribe: inbox.subscribe.bind(inbox),
      sync: async () => { macSyncCalls++; },
      iphoneSmsStatus: () => ({ enabled: true, state: 'ready', message: '' }),
      close: () => inbox.close()
    }
  });
  t.after(() => service.close());

  const t0 = Date.now() - 10_000;
  inbox.receive(androidStatusId, 'Pixel 9', {
    event: 'sms:received', messageId: randomUUID(), sender: 'Alipay', message: '普通通知：账单已出', receivedAt: t0, simNumber: 1
  });
  inbox.receive('mac-messages', 'iPhone · Mac 信息', {
    event: 'sms:received', messageId: randomUUID(), sender: 'Apple', message: 'Your verification code is 654321.', receivedAt: t0 + 5000, simNumber: null
  });

  const dispatch = async command => ({ ok: true, data: await executePhoneCommand(command, service) });
  const run = async args => {
    let out = '', err = '';
    const code = await runPhoneCli(args, dispatch, { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } });
    return { code, out, err };
  };

  // Schema & help work locally:
  assert.equal((await run(['schema', 'sms', 'list'])).code, 0);
  assert.equal((await run(['schema', 'sms', 'wait'])).code, 0);
  assert.equal((await run(['sms', '--help'])).code, 0);
  assert.equal((await run(['sms', 'wait', '-h'])).code, 0);

  // List all (Android + iPhone) with compact --json:
  const all = await run(['sms', 'list', '--json']);
  assert.equal(all.code, 0);
  assert.equal(all.err, '');
  assert.equal(all.out.trim().includes('\n'), false, '--json emits single-line compact JSON');
  const allData = JSON.parse(all.out).data;
  assert.equal(allData.count, 2);
  assert.equal(allData.messages[0].platform, 'ios');
  assert.equal(allData.messages[0].code, '654321');
  assert.equal(allData.messages[1].platform, 'android');
  assert.equal(allData.messages[1].code, null);
  assert.ok(macSyncCalls >= 1);

  // Filter by Android device ID (resolved via statusDeviceId) and by iPhone/mac-messages:
  const onlyAndroid = JSON.parse((await run(['sms', 'list', '--device', 'ANDROID-1'])).out).data;
  assert.equal(onlyAndroid.count, 1);
  assert.equal(onlyAndroid.messages[0].sender, 'Alipay');

  const onlyIos = JSON.parse((await run(['sms', 'list', '--device', 'iphone-any', '--code-only'])).out).data;
  assert.equal(onlyIos.count, 1);
  assert.equal(onlyIos.messages[0].code, '654321');

  // Wait wakes up immediately when a new Android OTP arrives:
  const waitStart = Date.now();
  const waiting = run(['sms', 'wait', '--device=ANDROID-1', '--sender=GitHub', '--code-only', '--timeout=3000', '--json']);
  setTimeout(() => {
    inbox.receive(androidStatusId, 'Pixel 9', {
      event: 'sms:received', messageId: randomUUID(), sender: 'GitHub', message: 'GitHub OTP code: 889900', receivedAt: waitStart + 50, simNumber: 1
    });
  }, 40);
  const waited = await waiting;
  assert.equal(waited.code, 0);
  const waitPayload = JSON.parse(waited.out).data;
  assert.equal(waitPayload.matched, true);
  assert.equal(waitPayload.timedOut, false);
  assert.equal(waitPayload.code, '889900');

  // Wait timeout returns exit code 75 with timedOut: true:
  const timedOut = await run(['sms', 'wait', '--query', 'NeverArrives', '--timeout', '120', '--json']);
  assert.equal(timedOut.code, 75);
  assert.equal(JSON.parse(timedOut.out).data.timedOut, true);
  assert.equal(JSON.parse(timedOut.out).data.matched, false);

  // Parse helpers validate inputs cleanly:
  assert.equal(parseSmsTimeout('5s'), 5000);
  assert.equal(parseSmsTimeout('2m'), 120000);
  assert.throws(() => parseSmsTimeout('10'), /--timeout/);
  assert.equal(parseSmsSince('60s', 100_000), 40_000);
  assert.throws(() => parseSmsSince('not-a-date'), /--since/);

  // Invalid CLI args return exit code 2 on stderr:
  const bad = await run(['sms', 'list', '--limit', '500']);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, '');
  assert.equal(JSON.parse(bad.err).code, 'PHONE_INVALID_REQUEST');
});

// ---------- Phone CLI & iPhone CLI parity ----------

test('iphone-cli supports usb-start --wait, --json compact output, --flag=value, and -h/--help', async () => {
  const capture = () => {
    const buf = { out: '', err: '' };
    return { buf, io: { stdout: { write: s => { buf.out += s; } }, stderr: { write: s => { buf.err += s; } } } };
  };

  // -h and subcommand -h return 0 without dispatching:
  let dispatched = 0;
  const noopReq = async () => { dispatched++; return { ok: true, data: {} }; };
  const h1 = capture();
  assert.equal(await runIphoneCli(['-h'], noopReq, h1.io), 0);
  assert.match(h1.buf.out, /usb-start/);
  const h2 = capture();
  assert.equal(await runIphoneCli(['usb-start', '-h'], noopReq, h2.io), 0);
  assert.match(h2.buf.out, /--wait/);
  assert.equal(dispatched, 0);

  // usb-start --wait polls usb-status until ready, outputs compact JSON with --json:
  let polls = 0;
  const c1 = capture();
  const code1 = await runIphoneCli(
    ['usb-start', `--udid=${UDID}`, '--wait', '--timeout=2s', '--json'],
    async cmd => {
      if (cmd.method === 'iphone-usb-start') {
        assert.deepEqual(cmd.params, { udid: UDID });
        return { ok: true, data: { udid: UDID, phase: 'checking', message: 'starting' } };
      }
      if (cmd.method === 'iphone-usb-status') {
        polls++;
        return { ok: true, data: [{ udid: UDID, phase: polls >= 2 ? 'ready' : 'runner', deviceId: 'iphone-123', message: 'ok' }] };
      }
      throw new Error('unexpected ' + cmd.method);
    },
    c1.io,
    { pollIntervalMs: 10 }
  );
  assert.equal(code1, 0);
  assert.equal(c1.buf.err, '');
  assert.equal(c1.buf.out.trim().includes('\n'), false);
  assert.equal(JSON.parse(c1.buf.out).data.phase, 'ready');
  assert.equal(JSON.parse(c1.buf.out).data.deviceId, 'iphone-123');
  assert.equal(polls, 2);

  // usb-start --wait fails cleanly on error phase:
  const c2 = capture();
  const code2 = await runIphoneCli(
    ['usb-start', '--udid', UDID, '--wait'],
    async cmd => cmd.method === 'iphone-usb-start'
      ? { ok: true, data: { udid: UDID, phase: 'checking', message: 'checking' } }
      : { ok: true, data: [{ udid: UDID, phase: 'error', message: 'WDA failed' }] },
    c2.io,
    { pollIntervalMs: 10 }
  );
  assert.equal(code2, 1);
  assert.equal(c2.buf.out, '');
  assert.match(JSON.parse(c2.buf.err).error, /WDA failed/);

  // usb-start --wait times out with exit code 75:
  const c3 = capture();
  const code3 = await runIphoneCli(
    ['usb-start', '--udid', UDID, '--wait', '--timeout', '100'],
    async cmd => cmd.method === 'iphone-usb-start'
      ? { ok: true, data: { udid: UDID, phase: 'tunnel', message: 'waiting' } }
      : { ok: true, data: [{ udid: UDID, phase: 'tunnel', message: 'still waiting' }] },
    c3.io,
    { pollIntervalMs: 20 }
  );
  assert.equal(code3, 75);
  assert.equal(c3.buf.out, '');
  assert.equal(JSON.parse(c3.buf.err).code, 'PHONE_USB_START_TIMEOUT');
});

test('phones/cli.ts auto-saves screenshots without base64 on stdout, enforces wx no-overwrite, and writes all errors to stderr', async t => {
  const home = mkTempDir(t, 'pp-phone-shot-');
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
  const actionPayload = JSON.stringify({
    id: 'PHONE-1', sessionId: 'sess-1', generation: 1, requestId: randomUUID(), action: { kind: 'screenshot' }
  });

  // 1. Screenshot without --output auto-saves to temp PNG under homeDir and strips base64 from stdout:
  let out = '', err = '';
  const code1 = await runPhoneCli(
    ['action', '--params-stdin', '--json'],
    async () => ({
      ok: true,
      data: { state: { phase: 'controlling' }, result: { mime: 'image/png', width: 1080, height: 1920, base64: fakePng.toString('base64') } }
    }),
    { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } },
    Readable.from([actionPayload]),
    home
  );
  assert.equal(code1, 0);
  assert.equal(err, '');
  assert.equal(out.includes(fakePng.toString('base64')), false, 'stdout must not contain base64 image data');
  const parsed = JSON.parse(out);
  assert.ok(parsed.data.output.startsWith(path.join(home, '.profilepilot', 'phone', 'artifacts')));
  assert.equal(parsed.data.result.path, parsed.data.output);
  assert.equal(parsed.data.result.base64, undefined);
  assert.deepEqual(fs.readFileSync(parsed.data.output), fakePng);

  // 2. Screenshot with --output refuses to overwrite an existing file (wx flag):
  const existingFile = path.join(home, 'existing.png');
  fs.writeFileSync(existingFile, 'keep-original');
  out = ''; err = '';
  const code2 = await runPhoneCli(
    ['action', '--params-stdin', '--output', existingFile],
    async () => ({
      ok: true,
      data: { state: { phase: 'controlling' }, result: { mime: 'image/png', width: 1080, height: 1920, base64: fakePng.toString('base64') } }
    }),
    { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } },
    Readable.from([actionPayload]),
    home
  );
  assert.equal(code2, 2);
  assert.equal(out, '');
  assert.match(JSON.parse(err).error, /已存在/);
  assert.equal(fs.readFileSync(existingFile, 'utf8'), 'keep-original', 'existing file must not be overwritten');

  // 3. Server error responses (!response.ok) consistently go to stderr (never stdout):
  out = ''; err = '';
  const code3 = await runPhoneCli(
    ['start', '--device', 'PHONE-1'],
    async () => ({ ok: false, error: { code: 'PHONE_SESSION_CONFLICT', message: 'busy' } }),
    { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } }
  );
  assert.equal(code3, 75);
  assert.equal(out, '', 'server errors must not be written to stdout');
  assert.equal(JSON.parse(err).code, 'PHONE_SESSION_CONFLICT');

  // 4. default command server error also goes to stderr:
  out = ''; err = '';
  const code4 = await runPhoneCli(
    ['default', '--device', 'MISSING'],
    async () => ({ ok: false, error: { code: 'PHONE_DEVICE_NOT_FOUND', message: 'missing' } }),
    { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } }
  );
  assert.equal(code4, 1);
  assert.equal(out, '');
  assert.equal(JSON.parse(err).code, 'PHONE_DEVICE_NOT_FOUND');
});

test('sms-cli supports --device default resolution and multi-chunk wait beyond a single RPC timeout', async () => {
  const calls = [];
  let out = '', err = '';
  let clock = 1_000_000;
  const code = await runPhoneSmsCli(
    ['wait', '--device', 'default', '--timeout', '150', '--json'],
    async cmd => {
      calls.push(cmd);
      if (cmd.method === 'default') {
        return { ok: true, data: { saved: { name: 'Pixel' }, available: true, deviceId: 'PIXEL-DEFAULT' } };
      }
      clock += 60;
      const chunkCalls = calls.filter(c => c.method === 'sms-wait').length;
      if (chunkCalls >= 2) {
        return { ok: true, data: { matched: true, timedOut: false, code: '112233', message: { message: 'code 112233' }, since: 1_000_000, waitedMs: 120 } };
      }
      return { ok: true, data: { matched: false, timedOut: true, code: null, message: null, since: 1_000_000, waitedMs: 60 } };
    },
    { stdout: { write: s => { out += s; } }, stderr: { write: s => { err += s; } } },
    { now: () => clock, chunkMs: 50 }
  );
  assert.equal(code, 0);
  assert.equal(err, '');
  const waitCalls = calls.filter(c => c.method === 'sms-wait');
  assert.equal(waitCalls.length, 2, 'loops bounded sms-wait chunks without exceeding server timeout');
  assert.equal(waitCalls[0].params.device, 'PIXEL-DEFAULT');
  assert.equal(waitCalls[0].params.timeoutMs, 50);
  assert.equal(JSON.parse(out).data.code, '112233');
});

test('MacMessagesSync rolls back and reports error cleanly on malformed chat.db in both sync and async modes', async t => {
  const root = mkTempDir(t, 'pp-mac-bad-db-');
  const badDb = path.join(root, 'chat.db');
  // Create a valid SQLite file missing the `message` table so BEGIN succeeds and query fails (triggering ROLLBACK).
  const db = new DatabaseSync(badDb);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE other (id INTEGER);');
  db.close();

  const inbox = new SmsInbox(root, { encrypt: v => Buffer.from(v), decrypt: b => b.toString() }, () => {});
  const sync = new MacMessagesSync(root, badDb, inbox);
  t.after(() => { sync.close(); inbox.close(); });

  assert.equal(sync.configure(true).state, 'error');
  await sync.pollAsync();
  assert.equal(sync.status().state, 'error');
});
