const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { loadCli } = require('./cli-test-build.cjs');
const { runPhoneCli } = loadCli('src/main/phones/cli.ts');
const { runPhoneEmulatorCli } = loadCli('src/main/phones/emulator-cli.ts');
const { executePhoneCommand } = loadCli('src/main/phones/management.ts');
const { PhonesService } = loadCli('src/main/phones/service.ts');
const { AndroidSetup } = loadCli('src/main/phones/android-setup.ts');
const { describeTraceCommand } = loadCli('src/main/control-trace-cli.ts');
const { createAndroidFixture } = require('./fixtures/android-setup.cjs');

function harness(reply = async () => ({ version: 1, id: 't', ok: true, data: {} })) {
  const h = { calls: [], out: '', err: '' };
  h.request = async command => { h.calls.push(command); return reply(command); };
  h.io = { stdout: { write: value => { h.out += value; } }, stderr: { write: value => { h.err += value; } } };
  h.run = (args, stdinText = '') => runPhoneCli(args, h.request, h.io, Readable.from([stdinText]));
  return h;
}

function serviceHarness(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-android-parity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new PhonesService({ root, apkPath: '', ...options });
  t.after(async () => { await service.close(); });
  const calls = [];
  const request = async command => {
    calls.push(command);
    try {
      const data = await executePhoneCommand(command, service);
      return { version: 1, id: 'svc', ok: true, data };
    } catch (error) {
      return {
        version: 1,
        id: 'svc',
        ok: false,
        error: { code: error.code || 'PHONE_FAILED', message: error.message, details: error.details }
      };
    }
  };
  return { root, service, calls, request };
}

test('schema and scoped help cover device, cloud, emulator, and settings locally without dispatch', async () => {
  const top = harness();
  assert.equal(await top.run(['schema', '--json']), 0);
  const rootSchema = JSON.parse(top.out);
  assert.ok(rootSchema.groups.includes('device'));
  assert.ok(rootSchema.groups.includes('cloud'));
  assert.ok(rootSchema.groups.includes('emulator'));
  assert.ok(rootSchema.commands.includes('settings'));
  assert.equal(top.calls.length, 0);

  for (const words of [
    ['device', 'discover'],
    ['device', 'add-nearby'],
    ['device', 'add-code'],
    ['device', 'forget'],
    ['device', 'recheck'],
    ['cloud', 'pair'],
    ['cloud', 'forget'],
    ['emulator', 'list'],
    ['emulator', 'connect'],
    ['emulator', 'status'],
    ['emulator', 'catalog'],
    ['emulator', 'setup-env'],
    ['emulator', 'download-image'],
    ['emulator', 'create'],
    ['emulator', 'cancel'],
    ['settings']
  ]) {
    const h = harness();
    assert.equal(await h.run(['schema', ...words]), 0, words.join(' '));
    const contract = JSON.parse(h.out);
    assert.equal(contract.command, 'ppilot phone ' + words.join(' '));
    if (words.join(' ') === 'device add-code') {
      assert.deepEqual(contract.input.exactlyOneOf, ['--params-file', '--params-stdin']);
      assert.deepEqual(contract.input.schema.required, ['code']);
    }
    if (words.join(' ') === 'device forget' || words.join(' ') === 'cloud forget') {
      assert.deepEqual(contract.exactlyOneOf, ['--yes', '--dry-run']);
    }
    h.out = '';
    assert.equal(await h.run([...words, '--help']), 0, words.join(' ') + ' --help');
    assert.equal(h.calls.length, 0);
  }
});

test('device discover, add-nearby, forget (--dry-run and --yes), and recheck work end-to-end with strict guards', async t => {
  const nearbyId = randomUUID();
  const deviceUuid = randomUUID();
  const app = { id: nearbyId, deviceId: deviceUuid, name: 'Pixel 9 Pro', ip: '192.168.1.42', version: '0.4.0', variant: 'release', wirelessDebugging: 'disabled' };
  let adbCalls = 0;
  const s = serviceHarness(t, {
    discoverNearbyApps: async () => ({ apps: [app], appError: '' }),
    adb: { run: async () => { adbCalls++; return ''; } }
  });

  // Discover (including leading --json normalization)
  const disc = harness(s.request);
  assert.equal(await disc.run(['--json', 'device', 'discover']), 0);
  const discJson = JSON.parse(disc.out);
  assert.equal(discJson.ok, true);
  assert.equal(discJson.data.apps.length, 1);
  assert.equal(discJson.data.apps[0].id, nearbyId);
  assert.equal(adbCalls, 0);

  // Validation rejects bad UUID before dispatch
  const badAdd = harness(s.request);
  assert.equal(await badAdd.run(['device', 'add-nearby', '--id', 'not-a-uuid']), 2);
  assert.equal(badAdd.calls.length, 0);

  // Register nearby device
  const added = harness(s.request);
  assert.equal(await added.run(['device', 'add-nearby', '--id', nearbyId, '--json']), 0);
  const addedJson = JSON.parse(added.out);
  const registeredId = addedJson.data.id;
  assert.equal(registeredId, `registered-${deviceUuid}`);
  assert.equal(addedJson.data.transport, 'registered');
  assert.equal(addedJson.data.state, null);
  assert.equal(adbCalls, 0);

  // Destructive forget requires --yes or --dry-run, rejects both together, rejects default/non-registered ID
  for (const args of [
    ['device', 'forget', '--device', registeredId],
    ['device', 'forget', '--device', registeredId, '--yes', '--dry-run'],
    ['device', 'forget', '--device', 'default', '--yes'],
    ['device', 'forget', '--device', 'emulator-5554', '--yes']
  ]) {
    const h = harness(s.request);
    assert.equal(await h.run(args), 2, args.join(' '));
    assert.equal(h.calls.length, 0);
    assert.equal(JSON.parse(h.err).recovery.actionOutcome, 'not-executed');
  }

  // --dry-run previews without removing the device
  const dry = harness(s.request);
  assert.equal(await dry.run(['device', 'forget', '--device', registeredId, '--dry-run', '--json']), 0);
  const dryJson = JSON.parse(dry.out);
  assert.equal(dryJson.data.dryRun, true);
  assert.equal(dryJson.data.action, 'device-forget');
  assert.equal(dryJson.data.exists, true);
  assert.equal(dryJson.data.device.id, registeredId);
  assert.equal(s.service.snapshot().devices.length, 1);

  // --yes actually forgets the device
  const del = harness(s.request);
  assert.equal(await del.run(['device', 'forget', '--device', registeredId, '--yes', '--json']), 0);
  assert.deepEqual(JSON.parse(del.out).data, { removed: true, id: registeredId });
  assert.equal(s.service.snapshot().devices.length, 0);

  // device recheck dispatches inspect (clearing appInstallation cache) and resolves --device default
  const recheck = harness(async c => {
    if (c.method === 'default') return { version: 1, id: '1', ok: true, data: { saved: { name: 'My Phone' }, available: true, deviceId: 'USB-1' } };
    return { version: 1, id: '2', ok: true, data: { devices: [{ id: 'USB-1' }] } };
  });
  assert.equal(await recheck.run(['device', 'recheck', '--device', 'default', '--json']), 0);
  assert.deepEqual(recheck.calls, [
    { action: 'phone', method: 'default' },
    { action: 'phone', method: 'inspect', params: { id: 'USB-1' } }
  ]);
});

test('device add-code validates JSON stdin/file securely and never echoes sensitive code on error', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-device-code-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'code.json');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ code: 'abcd-efgh-jk23', url: 'https://status.example.test/relay' }));

  const ok = harness(async c => ({ version: 1, id: '1', ok: true, data: { id: 'cloud-' + randomUUID(), name: 'Remote Phone' } }));
  assert.equal(await ok.run(['device', 'add-code', '--params-file', file, '--json']), 0);
  assert.deepEqual(ok.calls, [{
    action: 'phone',
    method: 'device-add-code',
    params: { code: 'abcd-efgh-jk23', url: 'https://status.example.test/relay' }
  }]);

  // Invalid code or insecure HTTP URL never dispatches and never echoes the code
  for (const payload of [
    JSON.stringify({ code: 'SECRET123' }),
    JSON.stringify({ code: 'ABCDEFGHJK23', url: 'http://insecure.example.test' }),
    '{"code":"ABCDEFGHJK23",BROKEN}'
  ]) {
    const bad = harness();
    assert.equal(await bad.run(['device', 'add-code', '--params-stdin'], payload), 2);
    assert.equal(bad.calls.length, 0);
    assert.doesNotMatch(bad.err, /SECRET123|ABCDEFGHJK23/);
  }
});

test('cloud pair writes pairing secret only to new 0600 file and cloud forget enforces --dry-run / --yes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-cloud-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outFile = path.join(dir, 'pair.json');
  const channelId = randomUUID();
  const cloudId = `cloud-${channelId}`;
  const secretUri = `profilepilot://status?url=https%3A%2F%2Fstatus.example.test&id=${channelId}&token=${'a'.repeat(64)}`;

  // Invalid HTTP URL rejected before creating file
  const badUrl = harness();
  assert.equal(await badUrl.run(['cloud', 'pair', '--output', outFile, '--url', 'http://plain.example.test']), 2);
  assert.equal(badUrl.calls.length, 0);
  assert.equal(fs.existsSync(outFile), false);

  // Failed server call removes newly created file
  const failPair = harness(async () => ({ version: 1, id: '1', ok: false, error: { code: 'PHONE_CONNECTION_REQUIRED', message: 'offline' } }));
  assert.equal(await failPair.run(['cloud', 'pair', '--output', outFile]), 1);
  assert.equal(fs.existsSync(outFile), false);

  // Successful pair writes secret to file, omits URI/token from stdout
  const pair = harness(async () => ({
    version: 1,
    id: '2',
    ok: true,
    data: { id: channelId, uri: secretUri, qrCode: 'data:image/png;base64,AAAA', expiresAt: 1700000000000 }
  }));
  assert.equal(await pair.run(['cloud', 'pair', '--output', outFile, '--url', 'https://status.example.test/status', '--json']), 0);
  assert.deepEqual(pair.calls, [{ action: 'phone', method: 'cloud-pair', params: { url: 'https://status.example.test/status' } }]);
  const pairOut = JSON.parse(pair.out);
  assert.equal(pairOut.data.id, cloudId);
  assert.equal(pairOut.data.channelId, channelId);
  assert.equal(pairOut.data.file, outFile);
  assert.doesNotMatch(pair.out, /token=|profilepilot:\/\/status|data:image/);
  const persisted = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(persisted.uri, secretUri);

  // Refuses to overwrite existing file
  const overwrite = harness();
  assert.equal(await overwrite.run(['cloud', 'pair', '--output', outFile]), 2);
  assert.equal(overwrite.calls.length, 0);

  // cloud forget guards
  for (const args of [
    ['cloud', 'forget', '--device', cloudId],
    ['cloud', 'forget', '--device', cloudId, '--yes', '--dry-run'],
    ['cloud', 'forget', '--device', 'default', '--yes'],
    ['cloud', 'forget', '--device', `registered-${channelId}`, '--yes']
  ]) {
    const h = harness();
    assert.equal(await h.run(args), 2, args.join(' '));
    assert.equal(h.calls.length, 0);
  }

  // cloud forget --dry-run
  const dry = harness(async () => ({
    version: 1,
    id: '3',
    ok: true,
    data: { devices: [{ id: cloudId, name: 'Synced Phone', transport: 'cloud', connection: 'missing' }] }
  }));
  assert.equal(await dry.run(['cloud', 'forget', '--device', cloudId, '--dry-run', '--json']), 0);
  assert.deepEqual(dry.calls, [{ action: 'phone', method: 'list', params: {} }]);
  assert.equal(JSON.parse(dry.out).data.exists, true);
  assert.equal(JSON.parse(dry.out).data.dryRun, true);

  // cloud forget --yes
  const del = harness(async () => ({ version: 1, id: '4', ok: true, data: undefined }));
  assert.equal(await del.run(['cloud', 'forget', '--device', cloudId, '--yes', '--json']), 0);
  assert.deepEqual(del.calls, [{ action: 'phone', method: 'cloud-forget', params: { id: cloudId } }]);
  assert.deepEqual(JSON.parse(del.out).data, { removed: true, id: cloudId });
});

test('emulator setup status, catalog, dry-run, setup-env, download-image, create, wait, cancel, list and connect work end-to-end', async t => {
  t.mock.method(fs, 'statfsSync', () => ({ bsize: 4096, bavail: Math.floor((64 * 1024 ** 3) / 4096) }));
  const setupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-emu-setup-cli-'));
  const androidFixture = createAndroidFixture(AndroidSetup, setupRoot);
  t.after(async () => {
    await androidFixture.runtime.close();
    fs.rmSync(setupRoot, { recursive: true, force: true });
  });

  let running = true;
  const fitted = [];
  const s = serviceHarness(t, {
    androidSetup: androidFixture.runtime,
    emulators: {
      list: async () => ['Existing_AVD', 'Tencent_GameLoop'],
      launch: async () => {},
      ensureVisible: async (...args) => { fitted.push(args); }
    },
    adb: {
      run: async args => {
        if (args[0] === 'devices') return running ? 'emulator-5554 device model:Test_Emulator' : '';
        if (args[2] === 'emu') return 'Existing_AVD\nOK';
        return '';
      }
    }
  });

  // status (read-only, no SDK created)
  const st = harness(s.request);
  assert.equal(await st.run(['emulator', 'status', '--json']), 0);
  const stData = JSON.parse(st.out).data;
  assert.equal(stData.ready, false);
  assert.equal(stData.catalogLoaded, false);

  // catalog
  const cat = harness(s.request);
  assert.equal(await cat.run(['emulator', 'catalog', '--json']), 0);
  const catData = JSON.parse(cat.out).data;
  assert.equal(catData.catalogLoaded, true);
  assert.match(catData.licenseToken, /^[a-f0-9]{64}$/);
  assert.ok(catData.images.length >= 1);
  const imageId = catData.images[0].id;
  const licenseToken = catData.licenseToken;

  // setup-env --dry-run does not install
  const dryEnv = harness(s.request);
  assert.equal(await dryEnv.run(['emulator', 'setup-env', '--license-token', licenseToken, '--dry-run', '--json']), 0);
  const dryEnvData = JSON.parse(dryEnv.out).data;
  assert.equal(dryEnvData.dryRun, true);
  assert.equal(dryEnvData.licenseMatched, true);
  assert.equal(dryEnvData.canStart, true);
  assert.deepEqual(dryEnvData.missingComponents, ['java', 'cmdline-tools', 'platform-tools', 'emulator']);
  assert.equal(fs.existsSync(androidFixture.sdkRoot), false);

  // setup-env --wait runs to completion
  const ioEnv = { out: '', err: '' };
  const envCode = await runPhoneEmulatorCli(
    ['setup-env', '--license-token', licenseToken, '--wait', '--timeout', '30s', '--json'],
    s.request,
    { stdout: { write: v => { ioEnv.out += v; } }, stderr: { write: v => { ioEnv.err += v; } } },
    { pollIntervalMs: 10 }
  );
  assert.equal(envCode, 0, ioEnv.err);
  assert.equal(JSON.parse(ioEnv.out).data.ready, true);
  assert.equal(JSON.parse(ioEnv.out).data.job.status, 'succeeded');

  // download-image --wait runs to completion
  const ioImg = { out: '', err: '' };
  const imgCode = await runPhoneEmulatorCli(
    ['download-image', '--image', imageId, '--license-token', licenseToken, '--wait', '--timeout', '30s', '--json'],
    s.request,
    { stdout: { write: v => { ioImg.out += v; } }, stderr: { write: v => { ioImg.err += v; } } },
    { pollIntervalMs: 10 }
  );
  assert.equal(imgCode, 0, ioImg.err);
  assert.equal(JSON.parse(ioImg.out).data.images[0].installed, true);

  // create --dry-run detects existing name collision and allows new name
  const dryCollision = harness(s.request);
  assert.equal(await dryCollision.run(['emulator', 'create', '--name', 'Existing_AVD', '--image', imageId, '--dry-run', '--json']), 0);
  assert.equal(JSON.parse(dryCollision.out).data.alreadyExists, true);
  assert.equal(JSON.parse(dryCollision.out).data.canStart, false);

  const dryNew = harness(s.request);
  assert.equal(await dryNew.run(['emulator', 'create', '--name', 'Fresh_AVD', '--image', imageId, '--memory-mb', '4096', '--storage-gb', '16', '--dry-run', '--json']), 0);
  const dryNewData = JSON.parse(dryNew.out).data;
  assert.equal(dryNewData.alreadyExists, false);
  assert.equal(dryNewData.canStart, true);
  assert.equal(dryNewData.memoryMb, 4096);
  assert.equal(dryNewData.storageGb, 16);

  // create --wait creates the AVD with requested RAM/storage
  const ioCreate = { out: '', err: '' };
  const createCode = await runPhoneEmulatorCli(
    ['create', '--name', 'Fresh_AVD', '--image', imageId, '--memory-mb', '4096', '--storage-gb', '16', '--wait', '--json'],
    s.request,
    { stdout: { write: v => { ioCreate.out += v; } }, stderr: { write: v => { ioCreate.err += v; } } },
    { pollIntervalMs: 10 }
  );
  assert.equal(createCode, 0, ioCreate.err);
  assert.equal(JSON.parse(ioCreate.out).data.job.deviceName, 'Fresh_AVD');
  const config = fs.readFileSync(path.join(androidFixture.avdHome, 'Fresh_AVD.avd', 'config.ini'), 'utf8');
  assert.match(config, /hw\.ramSize=4096/);
  assert.match(config, /disk\.dataPartition\.size=16G/);

  // emulator list and connect (including Tencent_GameLoop visibility and running AVD reuse)
  const listed = harness(s.request);
  assert.equal(await listed.run(['emulator', 'list', '--json']), 0);
  assert.deepEqual(JSON.parse(listed.out).data, ['Existing_AVD', 'Tencent_GameLoop']);

  const connected = harness(s.request);
  assert.equal(await connected.run(['emulator', 'connect', '--name', 'Existing_AVD', '--json']), 0);
  assert.equal(JSON.parse(connected.out).data.id, 'emulator-5554');
  assert.deepEqual(fitted, [['Existing_AVD', 'emulator-5554']]);

  // cancel dispatches android-setup-cancel with job UUID
  const jobId = randomUUID();
  const cancel = harness(async () => ({ version: 1, id: 'c', ok: true, data: { job: { id: jobId, status: 'cancelled' } } }));
  assert.equal(await cancel.run(['emulator', 'cancel', '--job', jobId, '--json']), 0);
  assert.deepEqual(cancel.calls, [{ action: 'phone', method: 'android-setup-cancel', params: { id: jobId } }]);
});

test('emulator CLI validation, wait failure, and wait timeout return strict recovery codes', async () => {
  const validToken = 'a'.repeat(64);
  const validImage = 'system-images;android-35;google_apis;arm64-v8a';
  for (const args of [
    ['emulator', 'setup-env'],
    ['emulator', 'setup-env', '--license-token', 'short'],
    ['emulator', 'setup-env', '--license-token', validToken, '--timeout', '30s'],
    ['emulator', 'setup-env', '--license-token', validToken, '--dry-run', '--wait'],
    ['emulator', 'download-image', '--image', 'bad-image', '--license-token', validToken],
    ['emulator', 'create', '--name', '../escape', '--image', validImage],
    ['emulator', 'create', '--name', 'Valid_AVD', '--image', validImage, '--memory-mb', '512'],
    ['emulator', 'create', '--name', 'Valid_AVD', '--image', validImage, '--storage-gb', '128'],
    ['emulator', 'cancel', '--job', 'not-a-uuid'],
    ['emulator', 'connect', '--name', 'Bad;Name']
  ]) {
    const h = harness();
    assert.equal(await h.run(args), 2, args.join(' '));
    assert.equal(h.calls.length, 0);
    assert.equal(JSON.parse(h.err).code, 'PHONE_INVALID_REQUEST');
  }

  // Wait failure -> exit 1
  const jobId = randomUUID();
  let polls = 0;
  const ioFail = { out: '', err: '' };
  const failCode = await runPhoneEmulatorCli(
    ['setup-env', '--license-token', validToken, '--wait', '--timeout', '5s'],
    async c => {
      if (c.method === 'android-setup-start') return { version: 1, id: '1', ok: true, data: { job: { id: jobId, kind: 'environment', status: 'running', message: 'working', progress: 10, error: '' } } };
      polls++;
      return { version: 1, id: '2', ok: true, data: { job: { id: jobId, kind: 'environment', status: 'failed', message: 'failed', progress: null, error: 'disk full' } } };
    },
    { stdout: { write: v => { ioFail.out += v; } }, stderr: { write: v => { ioFail.err += v; } } },
    { pollIntervalMs: 10 }
  );
  assert.equal(failCode, 1);
  assert.equal(polls, 1);
  assert.equal(JSON.parse(ioFail.err).code, 'PHONE_INSTALL_FAILED');
  assert.match(JSON.parse(ioFail.err).error, /disk full/);

  // Wait timeout -> exit 75 with unknown actionOutcome
  let clock = 1000;
  const ioTimeout = { out: '', err: '' };
  const timeoutCode = await runPhoneEmulatorCli(
    ['setup-env', '--license-token', validToken, '--wait', '--timeout', '100ms'],
    async () => {
      clock += 120;
      return { version: 1, id: '1', ok: true, data: { job: { id: jobId, kind: 'environment', status: 'running', message: 'still downloading', progress: 40, error: '' } } };
    },
    { stdout: { write: v => { ioTimeout.out += v; } }, stderr: { write: v => { ioTimeout.err += v; } } },
    { pollIntervalMs: 10, now: () => clock }
  );
  assert.equal(timeoutCode, 75);
  const timeoutErr = JSON.parse(ioTimeout.err);
  assert.equal(timeoutErr.code, 'PHONE_EMULATOR_SETUP_TIMEOUT');
  assert.equal(timeoutErr.recovery.actionOutcome, 'unknown');
});

test('phone settings command validates setting enum, resolves default device, and returns structured JSON', async () => {
  const bad = harness();
  assert.equal(await bad.run(['settings', '--device', 'USB-1', '--setting', 'bluetooth']), 2);
  assert.equal(bad.calls.length, 0);

  const ok = harness(async c => {
    if (c.method === 'default') return { version: 1, id: '1', ok: true, data: { saved: { name: 'Pixel' }, available: true, deviceId: 'USB-1' } };
    return { version: 1, id: '2', ok: true, data: undefined };
  });
  assert.equal(await ok.run(['settings', '--device', 'default', '--setting', 'wirelessDebugging', '--json']), 0);
  assert.deepEqual(ok.calls, [
    { action: 'phone', method: 'default' },
    { action: 'phone', method: 'settings', params: { id: 'USB-1', setting: 'wirelessDebugging' } }
  ]);
  assert.deepEqual(JSON.parse(ok.out).data, { opened: true, id: 'USB-1', setting: 'wirelessDebugging' });
});

test('sibling-branch protection: existing emulator-list, emulator-connect, inspect, list, and trace metadata remain intact', async () => {
  // Legacy emulator-list & emulator-connect keep exact wire contract
  const legacy = harness(async c => ({
    version: 1,
    id: '1',
    ok: true,
    data: c.method === 'emulator-list' ? ['Pixel_6'] : { id: 'emulator-5554', name: 'Pixel_6' }
  }));
  assert.equal(await legacy.run(['emulator-list', '--json']), 0);
  assert.equal(await legacy.run(['emulator-connect', '--name', 'Pixel_6', '--json']), 0);
  assert.deepEqual(legacy.calls, [
    { action: 'phone', method: 'emulator-list', params: {} },
    { action: 'phone', method: 'emulator-connect', params: { name: 'Pixel_6' } }
  ]);

  // Existing `phone inspect` still maps to package-info (distinct from `device recheck`)
  const inspect = harness(async () => ({ version: 1, id: '2', ok: true, data: { packageName: 'com.example.app', status: 'installed' } }));
  assert.equal(await inspect.run(['inspect', '--device', 'USB-1', '--package', 'com.example.app']), 0);
  assert.deepEqual(inspect.calls, [{ action: 'phone', method: 'package-info', params: { id: 'USB-1', packageName: 'com.example.app' } }]);

  // Control trace recognizes new top-level groups/commands instead of "unknown"
  for (const [args, expectedMethod] of [
    [['phone', 'device', 'discover'], 'device'],
    [['phone', 'cloud', 'pair', '--output', '/tmp/p.json'], 'cloud'],
    [['phone', 'emulator', 'status'], 'emulator'],
    [['phone', 'settings', '--device', 'USB-1', '--setting', 'accessibility'], 'settings']
  ]) {
    const described = describeTraceCommand(args);
    assert.equal(described.route, 'phone');
    assert.equal(described.method, expectedMethod);
  }
});
