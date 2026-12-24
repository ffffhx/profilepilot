const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { loadCli } = require('./cli-test-build.cjs');

const { MobileService } = loadCli('src/main/mobile/service.ts');
const { runMobileCli } = loadCli('src/main/mobile/cli.ts');
const { executeMobileManagementCommand } = loadCli('src/main/mobile/management.ts');
const { startProfilePilotManagementServer, executeProfilePilotManagementCommand } = loadCli('src/main/profilepilot-management-server.ts');
const { runProfilePilotCli } = loadCli('src/main/profilepilot-cli.ts');
const { PhonesService } = loadCli('src/main/phones/service.ts');
const { executePhoneCommand } = loadCli('src/main/phones/management.ts');
const { runPhoneCli } = loadCli('src/main/phones/cli.ts');
const { runIphoneCli } = loadCli('src/main/phones/iphone-cli.ts');
const { SkydiveService } = loadCli('src/main/skydive/service.ts');
const { runSkydiveCli } = loadCli('src/main/skydive/cli.ts');
const { describeTraceCommand } = loadCli('src/main/control-trace-cli.ts');

function createCaptureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk) { out += String(chunk); return true; } },
    stderr: { write(chunk) { err += String(chunk); return true; } },
    get stdoutText() { return out; },
    get stderrText() { return err; }
  };
}

function phoneHarness(reply = async () => ({ version: 1, id: 't', ok: true, data: {} }), homeDir) {
  const h = { calls: [], out: '', err: '' };
  h.request = async command => { h.calls.push(command); return reply(command); };
  h.io = { stdout: { write: value => { h.out += value; } }, stderr: { write: value => { h.err += value; } } };
  h.run = (args, stdinText = '') => runPhoneCli(args, h.request, h.io, Readable.from([stdinText]), homeDir);
  return h;
}

function postMobileHttps(port, cert, route, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      ca: cert,
      agent: false,
      checkServerIdentity: () => undefined,
      headers: { 'Content-Type': 'application/json' }
    }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

// ---------- M01–M06: ProfilePilot Mobile Companion Server (`ppilot mobile`) ----------

test('M01-M06: ppilot mobile full lifecycle over real management Unix socket with strict secret hygiene & 0600 file', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-mobile-cli-e2e-'));
  const homeDir = path.join(root, 'home');
  const mgmtRoot = path.join(root, 'mgmt');
  const mobileRoot = path.join(root, 'mobile');
  fs.mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, PROFILEPILOT_HOME: homeDir, PROFILEPILOT_MANAGEMENT_ROOT: mgmtRoot };

  const mobileService = new MobileService({
    root: mobileRoot,
    tasks: () => undefined,
    computerName: 'Parity Mac',
    profiles: async () => []
  });
  const server = await startProfilePilotManagementServer({
    profileManager: { getState: async () => ({ profiles: [] }) },
    getMobileService: () => mobileService,
    homeDir,
    env,
    appVersion: '0.1.0-test'
  });
  t.after(async () => {
    await server.close();
    await mobileService.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runCli = async (args) => {
    const io = createCaptureIo();
    const code = await runProfilePilotCli(args, io, { homeDir, env });
    return { code, out: io.stdoutText, err: io.stderrText };
  };

  // Help & schema work locally without starting mobile server
  assert.equal((await runCli(['mobile', '--help'])).code, 0);
  const schemaAll = await runCli(['mobile', 'schema', '--json']);
  assert.equal(schemaAll.code, 0);
  assert.ok(JSON.parse(schemaAll.out).commands.includes('pair'));
  assert.equal((await runCli(['mobile', 'schema', 'device', 'revoke'])).code, 0);
  assert.equal((await runCli(['mobile', 'device', 'revoke', '--help'])).code, 0);

  // M01: status and snapshot alias
  const st1 = await runCli(['mobile', 'status', '--json']);
  assert.equal(st1.code, 0, st1.err);
  const snap1 = JSON.parse(st1.out);
  assert.equal(snap1.ok, true);
  assert.equal(snap1.data.enabled, false);
  assert.equal(snap1.data.listening, false);
  assert.equal(snap1.data.computerName, 'Parity Mac');

  const stAlias = await runCli(['mobile', 'snapshot', '--json']);
  assert.equal(stAlias.code, 0);
  assert.equal(JSON.parse(stAlias.out).data.computerId, snap1.data.computerId);

  // M02: configure --dry-run does not start server or mutate
  const cfgDry = await runCli(['mobile', 'configure', '--enabled', 'on', '--advertised-url', 'https://100.64.10.20:8443', '--dry-run', '--json']);
  assert.equal(cfgDry.code, 0, cfgDry.err);
  const cfgDryData = JSON.parse(cfgDry.out).data;
  assert.equal(cfgDryData.dryRun, true);
  assert.equal(cfgDryData.changed, true);
  assert.equal(cfgDryData.next.enabled, true);
  assert.equal(cfgDryData.next.advertisedUrl, 'https://100.64.10.20:8443');
  assert.equal(mobileService.snapshot().enabled, false);
  assert.equal(mobileService.snapshot().listening, false);

  // Pair while disabled cleans up newly created output file and fails cleanly
  const failedPairFile = path.join(root, 'pair-disabled.json');
  const failedPair = await runCli(['mobile', 'pair', '--output', failedPairFile, '--json']);
  assert.equal(failedPair.code, 1);
  assert.equal(fs.existsSync(failedPairFile), false, 'failed pair must clean up output file');

  // M02: real configure enables server & persists advertisedUrl
  const cfgOn = await runCli(['mobile', 'configure', '--enabled', 'on', '--advertised-url', 'https://100.64.10.20:8443', '--json']);
  assert.equal(cfgOn.code, 0, cfgOn.err);
  const enabledSnap = JSON.parse(cfgOn.out).data;
  assert.equal(enabledSnap.enabled, true);
  assert.equal(enabledSnap.listening, true);
  assert.ok(enabledSnap.port > 0);
  assert.equal(enabledSnap.advertisedUrl, 'https://100.64.10.20:8443');

  // Updating advertisedUrl without --enabled preserves enabled: true
  const cfgUrlOnly = await runCli(['mobile', 'configure', '--clear-advertised-url', '--json']);
  assert.equal(cfgUrlOnly.code, 0, cfgUrlOnly.err);
  assert.equal(JSON.parse(cfgUrlOnly.out).data.enabled, true);
  assert.equal(JSON.parse(cfgUrlOnly.out).data.advertisedUrl, '');

  // M03: pair writes secrets exclusively (wx, 0600) to --output and NEVER echoes tokens/URIs/QR to stdout or stderr
  const pairFile = path.join(root, 'mobile-pair.json');
  const localOrigin = `https://127.0.0.1:${enabledSnap.port}`;
  const pairedCli = await runCli(['mobile', 'pair', '--endpoint', localOrigin, '--output', pairFile, '--json']);
  assert.equal(pairedCli.code, 0, pairedCli.err);
  assert.equal(pairedCli.err, '');
  const pairOut = JSON.parse(pairedCli.out);
  assert.equal(pairOut.ok, true);
  assert.equal(pairOut.data.file, pairFile);
  assert.equal(pairOut.data.endpoint, localOrigin);
  assert.ok(pairOut.data.expiresAt);
  assert.doesNotMatch(pairedCli.out, /profilepilot:\/\/pair|#pair=|token=|data:image\/png/);

  const stat = fs.statSync(pairFile);
  if (process.platform !== 'win32') {
    assert.equal(stat.mode & 0o777, 0o600, 'pairing file must have 0600 permissions');
  }
  const persistedPair = JSON.parse(fs.readFileSync(pairFile, 'utf8'));
  const token = new URL(persistedPair.uri).searchParams.get('token');
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(pairedCli.out.includes(token), false, 'pairing token must never appear on stdout');
  assert.match(persistedPair.webPairUrl, /#pair=/);
  assert.match(persistedPair.qr, /^data:image\/png;base64,/);

  // Refuses to overwrite existing file
  const overwriteRes = await runCli(['mobile', 'pair', '--output', pairFile, '--json']);
  assert.equal(overwriteRes.code, 2);
  assert.match(overwriteRes.err, /已存在/);

  // Complete a real HTTPS pairing using the token from the 0600 file
  const tls = JSON.parse(fs.readFileSync(path.join(mobileRoot, 'identity.json'), 'utf8'));
  const pairRpc = await postMobileHttps(enabledSnap.port, tls.cert, '/v1/pair', {
    token,
    clientId: randomUUID(),
    name: 'My Safari'
  });
  assert.equal(pairRpc.ok, true);
  const deviceId = pairRpc.data.deviceId;
  const bearerToken = pairRpc.data.token;

  // M04: devices lists paired device without leaking tokenHash or bearer token
  const devsRes = await runCli(['mobile', 'devices', '--json']);
  assert.equal(devsRes.code, 0, devsRes.err);
  const devsData = JSON.parse(devsRes.out).data;
  assert.equal(devsData.count, 1);
  assert.equal(devsData.devices[0].id, deviceId);
  assert.equal(devsData.devices[0].name, 'My Safari');
  assert.equal(devsData.devices[0].canControl, true);
  assert.equal('tokenHash' in devsData.devices[0], false);
  assert.equal(devsRes.out.includes(bearerToken), false);

  // M05: device update --dry-run previews without mutating
  const updDry = await runCli(['mobile', 'device', 'update', deviceId, '--name', 'Work iPhone', '--can-control', 'off', '--dry-run', '--json']);
  assert.equal(updDry.code, 0, updDry.err);
  const updDryData = JSON.parse(updDry.out).data;
  assert.equal(updDryData.dryRun, true);
  assert.equal(updDryData.changed, true);
  assert.equal(updDryData.next.name, 'Work iPhone');
  assert.equal(updDryData.next.canControl, false);
  assert.equal(mobileService.snapshot().devices[0].name, 'My Safari');

  // M05: device update mutates name & canControl
  const updRes = await runCli(['mobile', 'device', 'update', '--id', deviceId, '--name', 'Work iPhone', '--can-control', 'off', '--json']);
  assert.equal(updRes.code, 0, updRes.err);
  const updData = JSON.parse(updRes.out).data;
  assert.equal(updData.device.name, 'Work iPhone');
  assert.equal(updData.device.canControl, false);
  assert.equal(mobileService.snapshot().devices[0].name, 'Work iPhone');
  assert.equal(mobileService.snapshot().devices[0].canControl, false);

  // M06: device revoke destructive guards
  assert.equal((await runCli(['mobile', 'device', 'revoke', deviceId, '--json'])).code, 2);
  assert.equal((await runCli(['mobile', 'device', 'revoke', deviceId, '--yes', '--dry-run', '--json'])).code, 2);
  assert.equal((await runCli(['mobile', 'device', 'revoke', 'not-a-uuid', '--yes', '--json'])).code, 2);

  // M06: device revoke --dry-run
  const revDry = await runCli(['mobile', 'device', 'revoke', deviceId, '--dry-run', '--json']);
  assert.equal(revDry.code, 0, revDry.err);
  assert.equal(JSON.parse(revDry.out).data.dryRun, true);
  assert.equal(JSON.parse(revDry.out).data.exists, true);
  assert.equal(mobileService.snapshot().devices.length, 1);

  // M06: device revoke --yes
  const revYes = await runCli(['mobile', 'device', 'revoke', deviceId, '--yes', '--json']);
  assert.equal(revYes.code, 0, revYes.err);
  const revData = JSON.parse(revYes.out).data;
  assert.equal(revData.revoked, true);
  assert.equal(revData.remainingDevices, 0);
  assert.equal(mobileService.snapshot().devices.length, 0);

  // Turn off mobile server cleanly
  const cfgOff = await runCli(['mobile', 'configure', '--enabled', 'off', '--json']);
  assert.equal(cfgOff.code, 0, cfgOff.err);
  assert.equal(JSON.parse(cfgOff.out).data.enabled, false);
  assert.equal(JSON.parse(cfgOff.out).data.listening, false);

  // Sibling branch: top-level `ppilot status --json` still works on the same server
  const ping = await runCli(['status', '--json']);
  assert.equal(ping.code, 0);
  assert.equal(JSON.parse(ping.out).data.app_version, '0.1.0-test');
});

test('M01-M06: mobile CLI validation rejects bad inputs before dispatch and maps offline/unavailable to exit 69', async () => {
  let calls = 0;
  const noDispatch = async () => { calls++; return { version: 1, id: '1', ok: true, data: {} }; };
  for (const args of [
    ['unknown-op'],
    ['configure'],
    ['configure', '--enabled', 'maybe'],
    ['configure', '--advertised-url', 'http://insecure.local:8443'],
    ['configure', '--advertised-url', 'https://host.local/path'],
    ['configure', '--advertised-url', 'https://host.local:8443', '--clear-advertised-url'],
    ['pair'],
    ['pair', '--endpoint', 'http://127.0.0.1:8443', '--output', '/tmp/unused.json'],
    ['device', 'unknown'],
    ['device', 'update', 'not-a-uuid', '--name', 'Phone'],
    ['device', 'update', randomUUID()],
    ['device', 'update', randomUUID(), '--can-control', 'maybe'],
    ['device', 'revoke', randomUUID()],
    ['device', 'revoke', randomUUID(), '--yes', '--dry-run']
  ]) {
    const io = createCaptureIo();
    assert.equal(await runMobileCli(args, noDispatch, io), 2, args.join(' '));
    assert.equal(calls, 0, `must not dispatch for: ${args.join(' ')}`);
  }

  // Server unavailable (getMobileService absent) -> exit 69
  const ioUnavailable = createCaptureIo();
  const codeUnavailable = await runMobileCli(['status', '--json'], async (command) => {
    try {
      const data = await executeProfilePilotManagementCommand(command, {
        profileManager: { getState: async () => ({ profiles: [] }) }
      });
      return { version: 1, id: '1', ok: true, data };
    } catch (error) {
      return { version: 1, id: '1', ok: false, error: { code: error.code || 'ERR', message: error.message } };
    }
  }, ioUnavailable);
  assert.equal(codeUnavailable, 69);
  assert.equal(JSON.parse(ioUnavailable.stderrText).error.code, 'MOBILE_SERVICE_UNAVAILABLE');

  // Socket ENOENT -> exit 69
  const ioOffline = createCaptureIo();
  const codeOffline = await runMobileCli(['status', '--json'], async () => {
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  }, ioOffline);
  assert.equal(codeOffline, 69);
  assert.equal(JSON.parse(ioOffline.stderrText).error.code, 'PROFILEPILOT_APP_NOT_RUNNING');
});

// ---------- M07–M11: Phone / iPhone / SMS Parity ----------

test('M07-M08: ppilot phone sms iphone-status and iphone-sync work end-to-end with --dry-run and unsupported-platform guard', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-iphone-sms-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let enabled = false;
  const service = new PhonesService({
    root,
    apkPath: path.join(root, 'missing.apk'),
    adb: { run: async () => '' },
    smsInbox: {
      receive: () => '',
      list: () => [],
      listWithSource: () => [],
      iphoneSmsStatus: () => ({ enabled, state: enabled ? 'ready' : 'off', message: '' }),
      configureIphoneSms: async (next) => {
        enabled = next;
        return { enabled, state: enabled ? 'ready' : 'off', message: '' };
      },
      close: () => {}
    }
  });
  t.after(() => service.close());

  const dispatch = async command => {
    try {
      return { version: 1, id: '1', ok: true, data: await executePhoneCommand(command, service) };
    } catch (error) {
      return { version: 1, id: '1', ok: false, error: { code: error.code || 'PHONE_FAILED', message: error.message, details: error.details } };
    }
  };

  // Schema & help stay local
  for (const words of [['sms', 'iphone-status'], ['sms', 'iphone-sync']]) {
    const h = phoneHarness();
    assert.equal(await h.run(['schema', ...words]), 0, words.join(' '));
    assert.equal(JSON.parse(h.out).command, 'ppilot phone ' + words.join(' '));
    h.out = '';
    assert.equal(await h.run([...words, '--help']), 0);
    assert.equal(h.calls.length, 0);
  }

  // Invalid / missing --enabled rejected before dispatch
  for (const args of [['sms', 'iphone-sync'], ['sms', 'iphone-sync', '--enabled', 'maybe']]) {
    const h = phoneHarness(dispatch);
    assert.equal(await h.run(args), 2);
    assert.equal(h.calls.length, 0);
  }

  // M07: iphone-status
  const hStatus = phoneHarness(dispatch);
  assert.equal(await hStatus.run(['sms', 'iphone-status', '--json']), 0);
  assert.deepEqual(JSON.parse(hStatus.out).data, { enabled: false, state: 'off', message: '' });

  // M08: iphone-sync --dry-run does not mutate
  const hDry = phoneHarness(dispatch);
  assert.equal(await hDry.run(['sms', 'iphone-sync', '--enabled', 'on', '--dry-run', '--json']), 0);
  const dryData = JSON.parse(hDry.out).data;
  assert.equal(dryData.dryRun, true);
  assert.equal(dryData.changed, true);
  assert.equal(dryData.next.enabled, true);
  assert.equal(enabled, false);

  // M08: iphone-sync --enabled on -> off
  const hOn = phoneHarness(dispatch);
  assert.equal(await hOn.run(['sms', 'iphone-sync', '--enabled', 'on', '--json']), 0);
  assert.equal(JSON.parse(hOn.out).data.enabled, true);
  assert.equal(JSON.parse(hOn.out).data.state, 'ready');

  const hOff = phoneHarness(dispatch);
  assert.equal(await hOff.run(['sms', 'iphone-sync', '--enabled', 'off', '--json']), 0);
  assert.equal(JSON.parse(hOff.out).data.enabled, false);
  assert.equal(JSON.parse(hOff.out).data.state, 'off');

  // Non-macOS / unavailable smsInbox returns PHONE_OPERATION_UNSUPPORTED cleanly
  const noMacRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-iphone-sms-nomac-'));
  t.after(() => fs.rmSync(noMacRoot, { recursive: true, force: true }));
  const noMacService = new PhonesService({ root: noMacRoot, apkPath: '', adb: { run: async () => '' } });
  t.after(() => noMacService.close());
  await assert.rejects(
    executePhoneCommand({ action: 'phone', method: 'iphone-sms-status', params: {} }, noMacService),
    err => err.code === 'PHONE_OPERATION_UNSUPPORTED'
  );
  await assert.rejects(
    executePhoneCommand({ action: 'phone', method: 'iphone-sms-sync', params: { enabled: true } }, noMacService),
    err => err.code === 'PHONE_OPERATION_UNSUPPORTED'
  );
});

test('M09-M11: ppilot phone basic-mode, preview, screen, and iphone forget alias work with wx/0600 files and trace metadata', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-phone-parity-home-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

  // Schema & help work locally for basic-mode, preview, screen
  for (const cmd of ['basic-mode', 'preview', 'screen']) {
    const h = phoneHarness();
    assert.equal(await h.run(['schema', cmd]), 0, cmd);
    assert.equal(JSON.parse(h.out).command, `ppilot phone ${cmd}`);
    h.out = '';
    assert.equal(await h.run([cmd, '--help']), 0, cmd);
    assert.equal(h.calls.length, 0);
  }

  // M09: basic-mode validation & default device resolution
  for (const args of [
    ['basic-mode', '--device', 'USB-1'],
    ['basic-mode', '--device', 'USB-1', '--session', 's1', '--generation', '-1', '--mode', 'control'],
    ['basic-mode', '--device', 'USB-1', '--session', 's1', '--generation', 'abc', '--mode', 'control'],
    ['basic-mode', '--device', 'USB-1', '--session', 's1', '--generation', '2', '--mode', 'invalid']
  ]) {
    const h = phoneHarness();
    assert.equal(await h.run(args), 2, args.join(' '));
    assert.equal(h.calls.length, 0);
  }

  const hMode = phoneHarness(async cmd => {
    if (cmd.method === 'default') return { version: 1, id: '1', ok: true, data: { saved: { name: 'Pixel' }, available: true, deviceId: 'USB-1' } };
    return { version: 1, id: '2', ok: true, data: { id: 'USB-1', basic: { sessionId: 's1', generation: 3, mode: 'control' } } };
  }, homeDir);
  assert.equal(await hMode.run(['basic-mode', '--device', 'default', '--session', 's1', '--generation', '2', '--mode', 'control', '--json']), 0);
  assert.deepEqual(hMode.calls, [
    { action: 'phone', method: 'default' },
    { action: 'phone', method: 'basic-mode', params: { id: 'USB-1', sessionId: 's1', generation: 2, mode: 'control' } }
  ]);

  // M10: preview saves image to --output (wx/0600) and never prints base64
  const previewOut = path.join(homeDir, 'preview.jpg');
  const hPreview = phoneHarness(async () => ({
    version: 1,
    id: '3',
    ok: true,
    data: { state: { phase: 'idle' }, result: { mime: 'image/jpeg', width: 720, height: 1280, base64: fakeJpg.toString('base64') } }
  }), homeDir);
  assert.equal(await hPreview.run(['preview', '--device', 'USB-1', '--output', previewOut, '--json']), 0);
  assert.equal(hPreview.out.includes(fakeJpg.toString('base64')), false);
  const previewJson = JSON.parse(hPreview.out);
  assert.equal(previewJson.data.output, previewOut);
  assert.equal(previewJson.data.result.base64, undefined);
  assert.deepEqual(fs.readFileSync(previewOut), fakeJpg);

  // Refuses to overwrite existing preview output
  const hPreviewDup = phoneHarness(async () => ({
    version: 1,
    id: '4',
    ok: true,
    data: { state: { phase: 'idle' }, result: { mime: 'image/jpeg', width: 720, height: 1280, base64: fakeJpg.toString('base64') } }
  }), homeDir);
  assert.equal(await hPreviewDup.run(['preview', '--device', 'USB-1', '--output', previewOut]), 2);
  assert.match(hPreviewDup.err, /已存在/);

  // M11: screen saves PNG frame without base64 on stdout (both auto artifact dir and explicit --output)
  const hScreenAuto = phoneHarness(async () => ({
    version: 1,
    id: '5',
    ok: true,
    data: { mime: 'image/png', width: 1080, height: 2400, capturedAt: 1700000000000, base64: fakePng.toString('base64') }
  }), homeDir);
  assert.equal(await hScreenAuto.run(['screen', '--device', 'USB-1', '--json']), 0);
  assert.equal(hScreenAuto.out.includes(fakePng.toString('base64')), false);
  const screenJson = JSON.parse(hScreenAuto.out);
  assert.ok(screenJson.data.output.startsWith(path.join(homeDir, '.profilepilot', 'phone', 'artifacts')));
  assert.equal(screenJson.data.width, 1080);
  assert.equal(screenJson.data.height, 2400);
  assert.equal(screenJson.data.capturedAt, 1700000000000);
  assert.equal(screenJson.data.base64, undefined);
  assert.deepEqual(fs.readFileSync(screenJson.data.output), fakePng);

  // iPhone `forget` alias maps cleanly to `iphone-forget` (and `remove` still works)
  const iphoneCalls = [];
  const ioForget = createCaptureIo();
  const forgetCode = await runIphoneCli(
    ['forget', '--device', 'iphone-abc', '--json'],
    async cmd => { iphoneCalls.push(cmd); return { version: 1, id: '1', ok: true, data: {} }; },
    ioForget
  );
  assert.equal(forgetCode, 0);
  assert.deepEqual(iphoneCalls, [{ action: 'phone', method: 'iphone-forget', params: { id: 'iphone-abc' } }]);

  // Control trace recognizes new phone commands
  for (const [args, expected] of [
    [['phone', 'sms', 'iphone-status'], 'sms'],
    [['phone', 'basic-mode', '--device', 'USB-1'], 'basic-mode'],
    [['phone', 'preview', '--device', 'USB-1'], 'preview'],
    [['phone', 'screen', '--device', 'USB-1'], 'screen']
  ]) {
    assert.equal(describeTraceCommand(args).method, expected);
  }
});

// ---------- M12–M14: Skydive Parity ----------

test('M12-M14: ppilot skydive config --profile/configure, task-control, desktop-control, voice-state, and open-main work end-to-end', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-skydive-parity-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const taskControls = [];
  const desktopControls = [];
  let openedMain = 0;

  const service = new SkydiveService({
    dataDir,
    getActiveTask: () => ({
      id: 'task-99',
      title: 'Active Task',
      status: 'running',
      profileId: 'isolated:work',
      profileName: 'Work',
      running: true
    }),
    controlTask: async (taskId, action) => { taskControls.push({ taskId, action }); },
    controlDesktop: (action) => { desktopControls.push(action); },
    openMainWindow: async () => { openedMain++; }
  });
  await service.init();
  t.after(() => service.close());

  const transport = async (command) => {
    try {
      const data = await executeProfilePilotManagementCommand(command, {
        profileManager: { getState: async () => ({ profiles: [] }) },
        getSkydiveService: () => service
      });
      return { version: 1, id: '1', ok: true, data };
    } catch (error) {
      return { version: 1, id: '1', ok: false, error: { code: error.code || 'SKYDIVE_ERROR', message: error.message } };
    }
  };

  // Schema discovery covers new commands without transport
  let schemaCalls = 0;
  const ioSchema = createCaptureIo();
  assert.equal(await runSkydiveCli(['schema'], async () => { schemaCalls++; return { ok: true, data: {} }; }, ioSchema), 0);
  assert.equal(schemaCalls, 0);
  const schemaCommands = Object.keys(JSON.parse(ioSchema.stdoutText).result.commands);
  for (const name of ['task-control', 'desktop-control', 'voice-state', 'open-main', 'config']) {
    assert.ok(schemaCommands.includes(name), `schema missing ${name}`);
  }

  // M12: config --profile and configure alias
  const ioCfg = createCaptureIo();
  assert.equal(await runSkydiveCli(['configure', '--profile', 'isolated:work', '--pace', 'fast', '--json'], transport, ioCfg), 0);
  const cfgOut = JSON.parse(ioCfg.stdoutText);
  assert.equal(cfgOut.ok, true);
  assert.equal(cfgOut.data.selectedProfileId, 'isolated:work');
  assert.equal(cfgOut.data.pace, 'fast');

  // Empty config rejected before dispatch
  const ioEmptyCfg = createCaptureIo();
  assert.equal(await runSkydiveCli(['config', '--json'], transport, ioEmptyCfg), 2);

  // M13: task-control & desktop-control
  const ioTask = createCaptureIo();
  assert.equal(await runSkydiveCli(['task-control', 'pause', '--json'], transport, ioTask), 0);
  assert.equal(JSON.parse(ioTask.stdoutText).ok, true);
  const ioTaskFlag = createCaptureIo();
  assert.equal(await runSkydiveCli(['task-control', '--action', 'resume', '--json'], transport, ioTaskFlag), 0);
  assert.deepEqual(taskControls, [
    { taskId: 'task-99', action: 'pause' },
    { taskId: 'task-99', action: 'resume' }
  ]);

  const ioDesk = createCaptureIo();
  assert.equal(await runSkydiveCli(['desktop-control', 'takeover', '--json'], transport, ioDesk), 0);
  const ioDeskStop = createCaptureIo();
  assert.equal(await runSkydiveCli(['desktop-control', '--action', 'stop', '--json'], transport, ioDeskStop), 0);
  assert.deepEqual(desktopControls, ['takeover', 'stop']);

  // M14: voice-state & open-main
  const ioVoiceOn = createCaptureIo();
  assert.equal(await runSkydiveCli(['voice-state', '--active', 'on', '--level', '0.75', '--json'], transport, ioVoiceOn), 0);
  const voiceSnap = JSON.parse(ioVoiceOn.stdoutText).data;
  assert.equal(voiceSnap.voiceActive, true);
  assert.equal(voiceSnap.voiceLevel, 0.75);
  assert.equal(voiceSnap.mode, 'listening');

  const ioVoiceOff = createCaptureIo();
  assert.equal(await runSkydiveCli(['voice-state', '--active', 'off', '--json'], transport, ioVoiceOff), 0);
  assert.equal(JSON.parse(ioVoiceOff.stdoutText).data.voiceActive, false);

  const ioOpenMain = createCaptureIo();
  assert.equal(await runSkydiveCli(['open-main', '--json'], transport, ioOpenMain), 0);
  assert.deepEqual(JSON.parse(ioOpenMain.stdoutText).data, { opened: true });
  assert.equal(openedMain, 1);

  // Validation rejects invalid arguments for new Skydive commands
  for (const args of [
    ['task-control', 'delete'],
    ['desktop-control', 'pause'],
    ['voice-state'],
    ['voice-state', '--active', 'maybe'],
    ['voice-state', '--active', 'on', '--level', '1.5']
  ]) {
    const io = createCaptureIo();
    assert.equal(await runSkydiveCli(args, transport, io), 2, args.join(' '));
  }

  // Sibling-branch protection: existing skydive toggle & draw still work
  const ioToggle = createCaptureIo();
  assert.equal(await runSkydiveCli(['toggle', '--json'], transport, ioToggle), 0);
  assert.equal(JSON.parse(ioToggle.stdoutText).data.launcherOpen, true);
});
