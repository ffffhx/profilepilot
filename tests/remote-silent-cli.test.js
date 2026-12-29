const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const { parseRemoteSilentArgs } = require('../dist/main/remote-silent-cli.js');
const { runRemoteCli, remoteCommands } = require('../dist/main/remote-control-cli.js');
const { RemoteSessionStore } = require('../dist/main/remote-control-client.js');
const { controlRecovery } = require('../dist/shared/control-recovery.js');

const DEVICE_ID = 'paired:' + 'a'.repeat(64);
const SESSION_ID = 'b'.repeat(32);

test('remote silent CLI parser validates silent-status, exec, and file contracts strictly', () => {
  // silent-status
  const st = parseRemoteSilentArgs(['silent-status', '--device', DEVICE_ID, '--json']);
  assert.equal(st.op, 'capabilities');
  assert.equal(st.deviceId, DEVICE_ID);
  assert.equal(st.json, true);

  assert.throws(() => parseRemoteSilentArgs(['silent-status']), /--device/);
  assert.throws(() => parseRemoteSilentArgs(['silent-status', '--device', DEVICE_ID, '--session', SESSION_ID]), /--device/);
  assert.throws(() => parseRemoteSilentArgs(['silent-status', '--device', 'directory:abc']), /paired:/);
  assert.throws(() => parseRemoteSilentArgs(['silent-status', '--session', 'short']), /32/);

  // exec argv mode preserves dashes after --
  const exArgv = parseRemoteSilentArgs([
    'exec', '--device', DEVICE_ID, '--cwd', 'C:\\work',
    '--env', 'FOO=bar', '--env', 'BAZ=1=2',
    '--timeout-ms', '45000', '--max-output-bytes', '4096', '--json',
    '--', 'cmd', '/c', 'echo', '--literal-flag'
  ]);
  assert.equal(exArgv.op, 'exec');
  assert.deepEqual(exArgv.params.argv, ['cmd', '/c', 'echo', '--literal-flag']);
  assert.deepEqual(exArgv.params.env, { FOO: 'bar', BAZ: '1=2' });
  assert.equal(exArgv.params.timeoutMs, 45000);
  assert.equal(exArgv.params.maxOutputBytes, 4096);

  // exec shell mode
  const exShell = parseRemoteSilentArgs([
    'exec', '--session', SESSION_ID, '--shell', 'powershell', '--command', 'Write-Output hi', '--stdin-text', 'abc'
  ]);
  assert.equal(exShell.params.shell, 'powershell');
  assert.equal(exShell.params.command, 'Write-Output hi');
  assert.equal(exShell.params.stdin, 'abc');

  // exec rejections
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID]), /命令模式/);
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID, '--shell', 'cmd', '--command', 'dir', '--', 'cmd']), /命令模式/);
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID, '--shell', 'fish', '--command', 'ls']), /--shell/);
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID, '--timeout-ms', '50', '--', 'echo']), /timeout-ms/);
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID, '--timeout-ms', '200000', '--', 'echo']), /timeout-ms/);
  assert.throws(() => parseRemoteSilentArgs(['exec', '--device', DEVICE_ID, '--env', '1BAD=secret_val', '--', 'echo']), err => !String(err.message).includes('secret_val'));

  // file read / write / stat / list / hash
  const fr = parseRemoteSilentArgs(['file', 'read', '--device', DEVICE_ID, '--path', 'C:\\a.bin', '--offset', '10', '--max-bytes', '1024', '--output', '/tmp/out.bin']);
  assert.equal(fr.op, 'file.read');
  assert.equal(fr.params.offset, 10);
  assert.equal(fr.params.maxBytes, 1024);
  assert.equal(fr.params.encoding, 'base64');

  const fw = parseRemoteSilentArgs(['file', 'write', '--device', DEVICE_ID, '--path', 'C:\\a.txt', '--text', 'hello', '--base-sha256', 'c'.repeat(64), '--create-parents', '--mode', '0640']);
  assert.equal(fw.op, 'file.write');
  assert.equal(fw.params.baseSha256, 'c'.repeat(64));
  assert.equal(fw.params.createParents, true);
  assert.equal(fw.params.mode, 0o640);

  assert.throws(() => parseRemoteSilentArgs(['file', 'write', '--device', DEVICE_ID, '--path', 'C:\\a.txt', '--text', 'x', '--base-sha256', 'c'.repeat(64), '--create-only']), /同时使用/);
  assert.throws(() => parseRemoteSilentArgs(['file', 'write', '--device', DEVICE_ID, '--path', 'C:\\a.txt']), /内容来源/);
  assert.throws(() => parseRemoteSilentArgs(['file', 'list', '--device', DEVICE_ID, '--path', 'C:\\', '--limit', '999']), /limit/);
  assert.throws(() => parseRemoteSilentArgs(['file', 'hash', '--device', DEVICE_ID, '--path', 'C:\\a.txt', '--algorithm', 'md5']), /sha256/);

  // Command discovery contract registration
  assert.ok(Object.hasOwn(remoteCommands, 'silent-status'));
  assert.ok(Object.hasOwn(remoteCommands, 'exec'));
  assert.ok(Object.hasOwn(remoteCommands, 'file'));
});

test('controlRecovery provides explicit guidance for silent channel error codes', () => {
  const disabled = controlRecovery('SILENT_DISABLED');
  assert.equal(disabled.requiresUser, true);
  assert.equal(disabled.automaticReplay, false);
  const hostUpdate = controlRecovery('SILENT_HOST_UPDATE_REQUIRED');
  assert.equal(hostUpdate.stage, 'installation');
  assert.equal(hostUpdate.requiresUser, true);
  const conflict = controlRecovery('SILENT_CONFLICT');
  assert.equal(conflict.nextStep, 'reobserve');
  const timeout = controlRecovery('SILENT_EXEC_TIMEOUT');
  assert.equal(timeout.actionOutcome, 'unknown');
  assert.equal(timeout.automaticReplay, false);
});

test('runRemoteCli silent commands handle exit codes 0/1/2/69/75, binary I/O, no-overwrite, zero 500ms wait, and zero secret leaks', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-silent-cli-'));
  const token = 'd'.repeat(64);
  const leaseToken = 'e'.repeat(64);
  const endpointFile = path.join(home, 'ai-endpoint.json');
  const address = process.platform === 'win32'
    ? '\\\\.\\pipe\\ClipRelay-AI-' + crypto.randomBytes(16).toString('hex')
    : path.join(home, 'ai-silent.sock');

  let advertiseSilent = true;
  let handler = async (msg) => ({ ok: true, result: { protocol: 1, instance: '1'.repeat(32), result: { op: msg.params.op } } });
  const seen = [];
  const sockets = new Set();

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk;
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, at));
        buf = buf.slice(at + 1);
        seen.push(msg);
        if (msg.token) {
          assert.equal(msg.token, token);
          socket.write(JSON.stringify({
            id: msg.id,
            ok: true,
            result: { protocol: 1, cliLeaseProtocol: 1, ...(advertiseSilent ? { silentProtocol: 1 } : {}) }
          }) + '\n');
          continue;
        }
        Promise.resolve(handler(msg)).then(reply => {
          socket.write(JSON.stringify({ id: msg.id, ...reply }) + '\n');
        });
      }
    });
  });
  await new Promise(resolve => server.listen(address, resolve));
  await fs.writeFile(endpointFile, JSON.stringify({ protocol: 1, address, token }), { mode: 0o600 });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(home, { recursive: true, force: true });
  });

  const run = async (args, stdin) => {
    let stdout = '';
    let stderr = '';
    const started = Date.now();
    const code = await runRemoteCli([...args, '--json'], {
      stdout: { write: s => { stdout += s; } },
      stderr: { write: s => { stderr += s; } }
    }, {
      homeDir: home,
      env: { ...process.env, PROFILEPILOT_REMOTE_ENDPOINT: endpointFile },
      stdin
    });
    const elapsedMs = Date.now() - started;
    assert.ok(!stdout.includes(token) && !stderr.includes(token), 'endpoint token must never leak');
    assert.ok(!stdout.includes(leaseToken) && !stderr.includes(leaseToken), 'leaseToken must never leak');
    return { code, elapsedMs, data: JSON.parse(stdout) };
  };

  // 1. Old local ClipRelay without silentProtocol -> exit 69 (REMOTE_UPDATE_REQUIRED).
  advertiseSilent = false;
  const oldApp = await run(['silent-status', '--device', DEVICE_ID]);
  assert.equal(oldApp.code, 69);
  assert.equal(oldApp.data.code, 'REMOTE_UPDATE_REQUIRED');
  advertiseSilent = true;

  // 2. Old target host (SILENT_HOST_UPDATE_REQUIRED) -> exit 69.
  handler = async () => ({ ok: false, code: 'SILENT_HOST_UPDATE_REQUIRED' });
  const oldHost = await run(['silent-status', '--device', DEVICE_ID]);
  assert.equal(oldHost.code, 69);
  assert.equal(oldHost.data.code, 'SILENT_HOST_UPDATE_REQUIRED');

  // 3. Disabled host -> exit 69 with requiresUser: true.
  handler = async () => ({ ok: false, code: 'SILENT_DISABLED' });
  const disabled = await run(['exec', '--device', DEVICE_ID, '--', 'echo', 'hi']);
  assert.equal(disabled.code, 69);
  assert.equal(disabled.data.recovery.requiresUser, true);

  // 4. Elevated user blocked -> exit 69.
  handler = async () => ({ ok: false, code: 'SILENT_ELEVATED_USER_BLOCKED' });
  assert.equal((await run(['exec', '--device', DEVICE_ID, '--', 'echo', 'hi'])).code, 69);

  // 5. Exec exit 0 succeeds fast (< 450ms -> proves zero 500ms GUI observeAfterAction wait!).
  handler = async (msg) => ({
    ok: true,
    result: {
      requestId: msg.params.requestId,
      protocol: 1,
      instance: '1'.repeat(32),
      result: { exitCode: 0, timedOut: false, durationMs: 3, stdout: 'hello\n', stderr: '', stdoutBytes: 6, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, encoding: 'utf8', cwd: 'C:\\' }
    }
  });
  const okExec = await run(['exec', '--device', DEVICE_ID, '--', 'cmd', '/c', 'echo', 'hello']);
  assert.equal(okExec.code, 0);
  assert.equal(okExec.data.ok, true);
  assert.equal(okExec.data.result.stdout, 'hello\n');
  assert.ok(okExec.elapsedMs < 450, `silent exec should skip 500ms GUI observe delay (took ${okExec.elapsedMs}ms)`);

  // 6. Exec non-zero -> exit 1 (SILENT_EXEC_NONZERO).
  handler = async (msg) => ({
    ok: true,
    result: { requestId: msg.params.requestId, protocol: 1, instance: '1'.repeat(32), result: { exitCode: 7, timedOut: false, stdout: '', stderr: 'boom' } }
  });
  const nonZero = await run(['exec', '--device', DEVICE_ID, '--', 'cmd', '/c', 'exit', '7']);
  assert.equal(nonZero.code, 1);
  assert.equal(nonZero.data.code, 'SILENT_EXEC_NONZERO');
  assert.equal(nonZero.data.result.exitCode, 7);

  // 7. Exec timedOut -> exit 75 (SILENT_EXEC_TIMEOUT).
  handler = async (msg) => ({
    ok: true,
    result: { requestId: msg.params.requestId, protocol: 1, instance: '1'.repeat(32), result: { exitCode: null, timedOut: true, stdout: '', stderr: '' } }
  });
  const timed = await run(['exec', '--device', DEVICE_ID, '--timeout-ms', '500', '--', 'ping', '-t', '127.0.0.1']);
  assert.equal(timed.code, 75);
  assert.equal(timed.data.code, 'SILENT_EXEC_TIMEOUT');
  assert.equal(timed.data.recovery.automaticReplay, false);

  // 8. Binary file read --output round-trip + no-overwrite guard.
  const binaryPayload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x41, 0x42]);
  const outPath = path.join(home, 'downloaded.bin');
  handler = async (msg) => ({
    ok: true,
    result: {
      requestId: msg.params.requestId,
      protocol: 1,
      instance: '1'.repeat(32),
      result: { path: 'C:\\x.bin', size: binaryPayload.length, offset: 0, bytesRead: binaryPayload.length, eof: true, sha256: 'f'.repeat(64), sha256Scope: 'file', mtimeMs: 1, encoding: 'base64', content: binaryPayload.toString('base64') }
    }
  });
  const dl = await run(['file', 'read', '--device', DEVICE_ID, '--path', 'C:\\x.bin', '--output', outPath]);
  assert.equal(dl.code, 0);
  assert.equal(dl.data.result.outputPath, outPath);
  assert.equal(dl.data.result.content, undefined, 'raw binary content must not be printed when --output is used');
  assert.deepEqual(await fs.readFile(outPath), binaryPayload);

  // Second read to existing --output fails with exit 2 and preserves file.
  const overwrite = await run(['file', 'read', '--device', DEVICE_ID, '--path', 'C:\\x.bin', '--output', outPath]);
  assert.equal(overwrite.code, 2);
  assert.deepEqual(await fs.readFile(outPath), binaryPayload);

  // 9. File write from --stdin + SILENT_CONFLICT forwards actualSha256 (exit 1).
  handler = async () => ({ ok: false, code: 'SILENT_CONFLICT', result: { actualSha256: '9'.repeat(64) } });
  const conflict = await run(
    ['file', 'write', '--device', DEVICE_ID, '--path', 'C:\\a.txt', '--stdin', '--base-sha256', '0'.repeat(64)],
    Readable.from([Buffer.from('new-content')])
  );
  assert.equal(conflict.code, 1);
  assert.equal(conflict.data.code, 'SILENT_CONFLICT');
  assert.equal(conflict.data.result.actualSha256, '9'.repeat(64));

  // 10. --session mode attaches saved lease and routes silent call.
  const store = new RemoteSessionStore(home);
  await store.save({ session: SESSION_ID, leaseToken, deviceId: DEVICE_ID, name: 'WinHost', expiresAt: Date.now() + 300000, leaseSeconds: 300 });
  handler = async (msg) => {
    assert.equal(msg.params.session, SESSION_ID);
    return { ok: true, result: { requestId: msg.params.requestId, protocol: 1, instance: '1'.repeat(32), result: { exists: true, kind: 'file' } } };
  };
  const viaSess = await run(['file', 'stat', '--session', SESSION_ID, '--path', 'C:\\a.txt']);
  assert.equal(viaSess.code, 0);
  assert.equal(viaSess.data.result.exists, true);
});

test('cross-repo wire contract smoke: ProfilePilot CLI -> ClipRelay AiServer/AiController -> real mTLS /v1/silent', async t => {
  if (process.platform === 'win32') return;
  const cliprelayCandidates = [
    process.env.CLIPRELAY_REPO_ROOT,
    '/tmp/wt-cliprelay-silent-channel',
    path.resolve(__dirname, '../../cliprelay')
  ].filter(Boolean);
  const cliprelayRoot = cliprelayCandidates.find(dir => fsSync.existsSync(path.join(dir, 'windows/electron/ai-silent.cjs')));
  if (!cliprelayRoot) {
    t.skip('sibling cliprelay checkout with ai-silent.cjs not present');
    return;
  }

  const { AiServer } = require(path.join(cliprelayRoot, 'windows/electron/ai-server.cjs'));
  const { AiController } = require(path.join(cliprelayRoot, 'windows/electron/ai-controller.cjs'));

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-xrepo-silent-'));
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));

  const makeCert = (cn) => {
    const k = path.join(workDir, `${cn}.key`);
    const c = path.join(workDir, `${cn}.crt`);
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', k, '-out', c, '-days', '1', '-subj', `/CN=${cn}`
    ], { stdio: 'ignore' });
    return { key: fsSync.readFileSync(k, 'utf8'), cert: fsSync.readFileSync(c, 'utf8') };
  };
  const hostTls = makeCert('host');
  const clientTls = makeCert('client');

  const filesDb = new Map();
  let simulateOldHost = false;
  const hostServer = https.createServer({
    key: hostTls.key,
    cert: hostTls.cert,
    requestCert: true,
    rejectUnauthorized: false
  }, (req, res) => {
    if (simulateOldHost || req.url !== '/v1/silent') {
      res.writeHead(404);
      res.end('404 page not found');
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      const reply = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ protocol: 1, instance: 'a'.repeat(32), ...payload }));
      };
      if (msg.op === 'capabilities') {
        reply(200, { ok: true, result: { protocol: 1, enabled: true, platform: 'windows', arch: 'amd64', elevation: 'standard-user', shells: ['powershell', 'cmd'], ops: ['capabilities', 'exec', 'file.read', 'file.write', 'file.stat', 'file.list', 'file.hash'], limits: { maxTimeoutMs: 120000, maxFileWriteBytes: 2097152, maxConcurrentExec: 4 }, policy: { mode: 'full', allowedRoots: [] } } });
        return;
      }
      if (msg.op === 'file.write') {
        const p = msg.params.path;
        const buf = msg.params.encoding === 'base64' ? Buffer.from(msg.params.content, 'base64') : Buffer.from(msg.params.content, 'utf8');
        const prev = filesDb.get(p);
        const prevSha = prev ? crypto.createHash('sha256').update(prev).digest('hex') : null;
        if (msg.params.baseSha256 && prevSha !== msg.params.baseSha256) {
          reply(409, { ok: false, code: 'SILENT_CONFLICT', result: { actualSha256: prevSha || '' } });
          return;
        }
        filesDb.set(p, buf);
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        reply(200, { ok: true, result: { path: p, bytesWritten: buf.length, sha256: sha, previousSha256: prevSha, created: !prev, mtimeMs: Date.now() } });
        return;
      }
      if (msg.op === 'file.hash') {
        const buf = filesDb.get(msg.params.path);
        if (!buf) { reply(409, { ok: false, code: 'SILENT_NOT_FOUND' }); return; }
        reply(200, { ok: true, result: { path: msg.params.path, algorithm: 'sha256', sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length, mtimeMs: Date.now() } });
        return;
      }
      if (msg.op === 'file.read') {
        const buf = filesDb.get(msg.params.path);
        if (!buf) { reply(409, { ok: false, code: 'SILENT_NOT_FOUND' }); return; }
        const enc = msg.params.encoding || 'utf8';
        reply(200, { ok: true, result: { path: msg.params.path, size: buf.length, offset: 0, bytesRead: buf.length, eof: true, sha256: crypto.createHash('sha256').update(buf).digest('hex'), sha256Scope: 'file', mtimeMs: Date.now(), encoding: enc, content: enc === 'base64' ? buf.toString('base64') : buf.toString('utf8') } });
        return;
      }
      if (msg.op === 'exec') {
        reply(200, { ok: true, result: { exitCode: 0, timedOut: false, durationMs: 4, stdout: 'argv=' + JSON.stringify(msg.params.argv), stderr: '', stdoutBytes: 20, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, encoding: 'utf8', cwd: 'C:\\Users\\demo' } });
        return;
      }
      reply(400, { ok: false, code: 'SILENT_BAD_REQUEST' });
    });
  });
  await new Promise(resolve => hostServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hostServer.close(resolve)));

  const hostId = 'f'.repeat(64);
  const hostEntry = { id: hostId, name: 'UCKF-Fixture', enabled: true, address: '127.0.0.1', port: hostServer.address().port - 2, certificate: hostTls.cert, routeReady: true };
  const controller = new AiController({
    getClient: () => ({ paired: { store: { hosts: () => [hostEntry], identity: async () => clientTls } }, network: {} }),
    directory: { snapshot: () => ({ devices: [] }) }
  });
  const aiDir = path.join(workDir, 'cliprelay-ai');
  const aiServer = new AiServer({ directory: aiDir, controller });
  await aiServer.start();
  t.after(() => aiServer.close());

  const runCli = async (args) => {
    let out = '';
    const code = await runRemoteCli([...args, '--json'], { stdout: { write: s => { out += s; } }, stderr: { write: () => {} } }, {
      homeDir: path.join(workDir, 'pp-home'),
      env: { ...process.env, PROFILEPILOT_REMOTE_ENDPOINT: aiServer.file }
    });
    return { code, data: JSON.parse(out) };
  };

  // silent-status -> file write (> 64 KiB!) -> file hash -> file read -> baseSha256 conflict -> exec -> 404 downgrade
  const dev = `paired:${hostId}`;
  const statusRes = await runCli(['silent-status', '--device', dev]);
  assert.equal(statusRes.code, 0);
  assert.equal(statusRes.data.result.enabled, true);

  const bigFile = path.join(workDir, 'large-payload.txt');
  const bigText = 'CLIPRELAY_SILENT_PAYLOAD_'.repeat(4000); // ~100 KiB > 64 KiB
  await fs.writeFile(bigFile, bigText, 'utf8');
  const writeRes = await runCli(['file', 'write', '--device', dev, '--path', 'C:\\tmp\\large.txt', '--input', bigFile]);
  assert.equal(writeRes.code, 0);
  const expectedSha = crypto.createHash('sha256').update(bigText).digest('hex');
  assert.equal(writeRes.data.result.sha256, expectedSha);

  const hashRes = await runCli(['file', 'hash', '--device', dev, '--path', 'C:\\tmp\\large.txt']);
  assert.equal(hashRes.code, 0);
  assert.equal(hashRes.data.result.sha256, expectedSha);

  const readRes = await runCli(['file', 'read', '--device', dev, '--path', 'C:\\tmp\\large.txt']);
  assert.equal(readRes.code, 0);
  assert.equal(readRes.data.result.content, bigText);

  const conflictRes = await runCli(['file', 'write', '--device', dev, '--path', 'C:\\tmp\\large.txt', '--text', 'stale', '--base-sha256', '0'.repeat(64)]);
  assert.equal(conflictRes.code, 1);
  assert.equal(conflictRes.data.code, 'SILENT_CONFLICT');
  assert.equal(conflictRes.data.result.actualSha256, expectedSha);

  const execRes = await runCli(['exec', '--device', dev, '--', 'cmd', '/c', 'echo', 'ok']);
  assert.equal(execRes.code, 0);
  assert.match(execRes.data.result.stdout, /echo/);

  // 64 KiB raw --stdin-file (~87 KiB base64) passes cleanly through AiServer/AiController/mTLS (Minor #9).
  const stdinFile = path.join(workDir, 'stdin-64k.bin');
  await fs.writeFile(stdinFile, Buffer.alloc(64 * 1024, 0x42));
  const largeStdinExecRes = await runCli(['exec', '--device', dev, '--stdin-file', stdinFile, '--', 'cmd', '/c', 'echo', 'stdin-ok']);
  assert.equal(largeStdinExecRes.code, 0);
  assert.match(largeStdinExecRes.data.result.stdout, /stdin-ok/);

  // Zero GUI leases created during the entire silent workflow!
  assert.equal(aiServer.cli.entries.size, 0);
  assert.equal(controller.sessions.size, 0);

  // Old host 404 -> clear exit 69 SILENT_HOST_UPDATE_REQUIRED diagnostic.
  simulateOldHost = true;
  const downgradeRes = await runCli(['silent-status', '--device', dev]);
  assert.equal(downgradeRes.code, 69);
  assert.equal(downgradeRes.data.code, 'SILENT_HOST_UPDATE_REQUIRED');
});
