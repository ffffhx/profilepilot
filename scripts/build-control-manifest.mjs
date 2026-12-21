import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const desktopProtocolResources = ['dist/preload.js', 'dist/desktop-preload.js', 'dist/browser/desktop.js',
  'dist/browser/workspace-frame.js', 'dist/browser/workspace-shell.js', 'public/desktop.html',
  'public/desktop-control.html', 'public/desktop-control.js', 'public/desktop.css',
  'dist/gpui-preload.js', 'dist/browser/gpui.js', 'public/gpui.html', 'public/gpui.css',
  'dist/browser/flows.js', 'public/flows.html', 'public/flows.css',
  'dist/skydive-preload.js', 'dist/browser/skydive-launcher.js', 'dist/browser/skydive-overlay.js',
  'public/skydive-launcher.html', 'public/skydive-overlay.html', 'public/skydive.css'];
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(target));
    else if (/\.(?:c?js|json)$/.test(entry.name) && entry.name !== 'control-build.json') result.push(target);
  }
  return result;
}
export async function buildControlManifest(projectRoot = root, platform = process.platform) {
const root = projectRoot, entries = {};
let commit = '';
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8', windowsHide: true}).trim(); } catch { /* Source archives have no .git. */ }
await writeFile(path.join(root, 'dist/main/build-channel.json'), JSON.stringify({commit}) + '\n');
entries['public/phone-video/preview.dex'] = hash(await readFile(path.join(root, 'public/phone-video/preview.dex')));
if (platform === 'win32') {
  entries['native/input-guard-win.ps1'] = hash(await readFile(path.join(root, 'native/input-guard-win.ps1')));
  for (const name of ['ProfilePilot.Desktop.exe', 'ProfilePilot.InputObserver.exe', 'ProfilePilot.WindowsSampler.exe']) {
    const entry = `dist/native/${name}`;
    entries[entry] = hash(await readFile(path.join(root, entry)));
  }
}
for (const entry of desktopProtocolResources) entries[entry] = hash(await readFile(path.join(root, entry)));
for (const file of (await files(path.join(root, 'dist/main'))).sort()) {
  entries[path.relative(root, file).replaceAll('\\', '/')] = hash(await readFile(file));
}
const extension = JSON.parse(await readFile(path.join(root, 'extensions/profilepilot/manifest.json'), 'utf8'));
entries['dist/browser-runtime/profilepilot-browser-engine.cjs'] = hash(await readFile(path.join(root, 'dist/browser-runtime/profilepilot-browser-engine.cjs')));
for (const file of (await files(path.join(root, 'extensions/profilepilot'))).sort()) entries[path.relative(root, file).replaceAll('\\', '/')] = hash(await readFile(file));
const manifest = { version: 1, buildId: hash(JSON.stringify(entries)), builtAt: new Date().toISOString(),
  cliSha256: entries['dist/main/profilepilot-cli.cjs'], extensionVersion: extension.version, components: entries };
await writeFile(path.join(root, 'dist/main/control-build.json'), JSON.stringify(manifest, null, 2) + '\n');
await writeFile(path.join(root, 'dist/browser-runtime/control-build.json'), JSON.stringify(manifest, null, 2) + '\n');
return manifest;
}
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const manifest = await buildControlManifest();
  console.log(`Control build ${manifest.buildId.slice(0, 16)} · extension ${manifest.extensionVersion}`);
}
