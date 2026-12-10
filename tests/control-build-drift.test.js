const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { buildDriftWarning } = require('../dist/main/runtime-identity');
const { profilePilotManagementSocketPath } = require('../dist/main/profilepilot-management-protocol');
const local = '1'.repeat(64), other = '2'.repeat(64);
test('drift needs two known build IDs and identifies the correct reload target', () => {
  assert.equal(buildDriftWarning(local, local, 'desktop'), undefined);
  assert.equal(buildDriftWarning(undefined, other, 'desktop'), undefined);
  assert.equal(buildDriftWarning(local, undefined, 'desktop'), undefined);
  assert.match(buildDriftWarning(local, other, 'browser'), /browser service stop/);
});
for (const mode of ['aligned', 'drift', 'legacy']) {
  test('bundled CLI against ' + mode + ' daemon preserves JSON and never replays the command', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-drift-'));
    const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: root, PROFILEPILOT_HOME: root };
    const socket = profilePilotManagementSocketPath(root, env), seen = [];
    await fs.copyFile(path.resolve('dist/main/profilepilot-cli.cjs'), path.join(root, 'cli.cjs'));
    await fs.writeFile(path.join(root, 'control-build.json'), JSON.stringify({version: 1, buildId: local, cliSha256: local, extensionVersion: 'test'}));
    await fs.writeFile(path.join(root, 'secret'), 'test-secret');
    const server = net.createServer(client => {
      let input = '';
      client.on('data', chunk => {
        input += chunk;
        if (!input.includes('\n')) return;
        const req = JSON.parse(input); seen.push(req.command.action);
        client.end(JSON.stringify({ version: 1, id: req.id, ok: true,
          ...(mode === 'legacy' ? {} : { daemonBuildId: mode === 'drift' ? other : local }),
          data: req.command.action === 'ping' ? { build: { buildId: other } } : { profiles: [] } }) + '\n');
      });
    });
    await new Promise(resolve => server.listen(socket, resolve));
    t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(root, {recursive:true,force:true}); });
    const result = await promisify(execFile)(process.execPath, [path.join(root, 'cli.cjs'), 'profile', 'list', '--json'], {env});
    assert.deepEqual(JSON.parse(result.stdout).data, { profiles: [] });
    assert.deepEqual(seen, mode === 'legacy' ? ['profile.list', 'ping'] : ['profile.list']);
    if (mode === 'aligned') assert.equal(result.stderr, '');
    else { assert.ok(result.stderr.includes(local)); assert.ok(result.stderr.includes(other)); assert.match(result.stderr, /ppilot app restart/); }
  });
}

test('a loaded daemon retains its build ID when the on-disk manifest is replaced', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-running-id-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const moduleFile = path.join(root, 'runtime-identity.js');
  await fs.copyFile(path.resolve('dist/main/runtime-identity.js'), moduleFile);
  const manifest = buildId => fs.writeFile(path.join(root, 'control-build.json'), JSON.stringify({ version: 1, buildId, cliSha256: local, extensionVersion: 'fixture' }));
  await manifest(local);
  const { RUNNING_CONTROL_BUILD, readControlBuild } = require(moduleFile);
  await manifest(other);
  assert.equal(RUNNING_CONTROL_BUILD.buildId, local);
  assert.equal(readControlBuild().buildId, other);
});
