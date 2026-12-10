const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const plist = require('plist');
const { createHash } = require('node:crypto');
const { ZipFile } = require('yazl');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');
const { parseProvisioningProfile, profileStatus } = require('../dist/main/phones/iphone-provisioning.js');
const { IphoneSigning } = require('../dist/main/phones/iphone-signing.js');
const { runIphoneCli } = require('../dist/main/phones/iphone-cli.js');
const { executePhoneCommand } = require('../dist/main/phones/management.js');
const udid = '00008110-0011223344556677', team = 'ABCDE67890', bundle = 'com.profilepilot.wda.tabcde67890';
const cert = Buffer.from('fixture-signing-certificate');
const identity = createHash('sha1').update(cert).digest('hex').toUpperCase();
const now = Date.parse('2026-12-01T00:00:00Z');
const xml = (expiry, patch = {}) => plist.build({ ExpirationDate: new Date(expiry), TeamIdentifier: [team],
  ProvisionedDevices: [udid], DeveloperCertificates: [cert], Entitlements: { 'application-identifier': team + '.' + bundle, 'get-task-allow': true }, ...patch });

test('CMS payload parsing retains development identity, UTC expiry and device scope', () => {
  const p = parseProvisioningProfile(xml(now), 'sample');
  assert.equal(p.pattern, bundle);
  assert.deepEqual(p.identities, [identity]);
  assert.deepEqual(p.devices, [udid]);
  assert.equal(p.expiresAt, new Date(now).toISOString());
  for (const patch of [{ ExpirationDate: 'invalid' }, { Entitlements: {} }, { DeveloperCertificates: ['invalid'] }]) {
    assert.throws(() => parseProvisioningProfile(xml(now, patch), 'sample'));
  }
});
test('expiry and 48-hour boundaries use the profile timestamp', () => {
  for (const [delta, state] of [[-1, 'expired'], [0, 'expired'], [1, 'expiring'], [172799999, 'expiring'], [172800000, 'valid']]) {
    const expiry = new Date(now + delta).toISOString();
    const status = profileStatus(udid, bundle, expiry, 'local-profile', 'darwin', now);
    assert.equal(status.state, state);
    if (state === 'valid') assert.equal(status.warning, undefined);
    else { assert.ok(status.warning.includes(expiry)); assert.ok(status.warning.includes('renew-wda --udid ' + udid)); }
  }
  assert.match(profileStatus(udid, bundle, new Date(now).toISOString(), 'last-install', 'win32', now).warning, /Sideloadly/);
});

async function fixture(t, mode = 'ok') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-wda-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const old = path.join(dir, 'old.mobileprovision');
  const oldExpiry = mode === 'reused' ? Date.now() + 7 * 86400000 : Date.now() - 86400000;
  await fs.writeFile(old, xml(oldExpiry));
  const expiry = new Date(Date.now() + 6 * 86400000).toISOString();
  const calls = [], projects = [];
  const tools = { directory: dir, async devices() { return [{ udid }]; },
    async run(args) {
      assert.deepEqual(args, ['apps', '--all', '--udid=' + udid]);
      const apps = [{ CFBundleIdentifier: bundle, CFBundleExecutable: 'WebDriverAgentRunner-Runner' }];
      if (mode === 'ambiguous') apps.push({ CFBundleIdentifier: 'dev.other.WebDriverAgentRunner' });
      return JSON.stringify(apps);
    },
    async prepareWda() {
      const ipa = path.join(dir, 'wda.ipa'), zip = new ZipFile();
      zip.addBuffer(Buffer.from(plist.build({ CFBundleIdentifier: bundle })), 'Payload/WebDriverAgentRunner-Runner.app/Info.plist');
      const writing = pipeline(zip.outputStream, createWriteStream(ipa)); zip.end(); await writing;
      return { ipa };
    },
    async installSigned(id, ipa) {
      assert.equal(id, udid); assert.ok((await fs.stat(ipa)).size > 0); calls.push('install');
      if (mode === 'install-error') throw new Error('install failed');
    }
  };
  const run = async (file, args, options) => {
    if (path.basename(file) === 'xcodebuild') {
      const dir = options.cwd; projects.push(dir);
      assert.ok(args.includes('-allowProvisioningUpdates')); assert.ok(args.includes('platform=iOS,id=' + udid));
      const project = plist.parse(await fs.readFile(path.join(dir, 'WDAProfile.xcodeproj/project.pbxproj'), 'utf8'));
      const scheme = await fs.readFile(path.join(dir, 'WDAProfile.xcodeproj/xcshareddata/xcschemes/WDAProfile.xcscheme'), 'utf8');
      const target = project.objects[project.rootObject].targets[0];
      assert.ok(scheme.includes('BlueprintIdentifier="' + target + '"'));
      assert.equal(project.objects[project.rootObject].isa, 'PBXProject');
      const cfg = Object.values(project.objects).find(obj => obj.buildSettings?.DEVELOPMENT_TEAM);
      assert.equal(cfg.buildSettings.PRODUCT_BUNDLE_IDENTIFIER, bundle);
      assert.equal(cfg.buildSettings.DEVELOPMENT_TEAM, team);
      assert.ok((await fs.stat(path.join(dir, 'main.c'))).size);
      if (mode === 'build-error') throw new Error('account offline');
      const product = path.join(dir, 'Products/WDAProfile.app');
      await fs.mkdir(product, { recursive: true });
      await fs.writeFile(path.join(product, 'embedded.mobileprovision'), mode === 'invalid' ? 'invalid' : xml(mode === 'stale' ? Date.now() + 3600000 : expiry,
        mode === 'wrong-device' ? { ProvisionedDevices: [] } : {}));
    } else if (file === 'security' && args[0] === 'cms') {
      return { stdout: await fs.readFile(args.at(-1), 'utf8'), stderr: '' };
    } else if (file === 'security') {
      return { stdout: `1) ${'F'.repeat(40)} "Apple Development: Other"\n2) ${identity} "Apple Development: Fixture"\n`, stderr: '' };
    } else if (file === 'codesign' && args.includes('--sign')) {
      assert.ok(args.includes(identity)); calls.push('sign');
    }
    return { stdout: '', stderr: '' };
  };
  return { signing: new IphoneSigning(tools, 'darwin', run, [dir], async () => '/fixture/Xcode'), calls, projects, expiry };
}
test('setup reports expired original profile and renewal uses the built embedded profile through install', async t => {
  const f = await fixture(t);
  const status = (await f.signing.setup()).profiles[0];
  assert.equal(status.state, 'expired'); assert.ok(status.warning.includes(bundle));
  const result = await f.signing.renew(udid); assert.equal(result.bundleId, bundle);
  assert.equal(Date.parse(result.expiresAt), Math.floor(Date.parse(f.expiry) / 1000) * 1000);
  assert.deepEqual(f.calls, ['sign', 'install']);
  assert.equal((await f.signing.profileStatuses(udid, bundle))[0].source, 'last-install');
  await assert.rejects(fs.stat(f.projects[0]), { code: 'ENOENT' });
});
for (const mode of ['build-error', 'wrong-device', 'invalid', 'stale', 'reused', 'install-error']) {
  test('renewal cleans temporary project on ' + mode, async t => {
    const f = await fixture(t, mode);
    await assert.rejects(f.signing.renew(udid));
    assert.equal(f.projects.length, 1);
    await assert.rejects(fs.stat(f.projects[0]), { code: 'ENOENT' });
    assert.equal(f.calls.includes('install'), mode === 'install-error');
    assert.equal((await f.signing.profileStatuses(udid, bundle))[0].source, 'local-profile');
  });
}
test('renew-wda uses the iPhone maintenance guard and Windows reports its supported workflow', async () => {
  const calls = [];
  const service = { iphones: { maintain(id, op) { calls.push(['maintain', id]); return op(); },
    signing: { renew(id, bundleId) { calls.push(['renew', id, bundleId]); return {}; } } } };
  const request = async command => ({ ok: true, data: await executePhoneCommand(command, service) });
  const stdio = { write() {} };
  assert.equal(await runIphoneCli(['renew-wda', '--udid', udid, '--bundle-id', bundle], request, { stdout: stdio, stderr: stdio }), 0);
  assert.deepEqual(calls, [['maintain', udid], ['renew', udid, bundle]]);
  await assert.rejects(new IphoneSigning({}, 'win32').renew(udid), /Sideloadly/);
});

test('renewal rejects ambiguous installed WDA targets before building', async t => {
  const f = await fixture(t, 'ambiguous');
  await assert.rejects(f.signing.renew(udid), /多个 WDA/);
  assert.equal(f.projects.length, 0);
});
test('USB start returns expiry warnings on the initial job while the launcher works in the background', async t => {
  const { IphonesService } = require('../dist/main/phones/iphone');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-usb-expiry-'));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const service = new IphonesService(dir, 'fixture', () => {});
  const status = profileStatus(udid, bundle, new Date().toISOString(), 'last-install', 'darwin');
  service.signing.profileStatuses = async (device, id) => { assert.equal(device, udid); assert.equal(id, bundle); return [status]; };
  service.tools.devices = async () => [];
  const job = await service.startUsb({ udid, bundleId: bundle });
  assert.deepEqual(job.profiles, [status]); assert.equal(job.phase, 'checking');
  assert.deepEqual(service.usb.status()[0].profiles, [status]);
  await service.usb.close();
});
