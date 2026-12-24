// Real-browser check that click / check / uncheck / dblclick act on a page that is not visible.
//
// Each round starts its own Gateway daemon (temporary home, free port) and its own disposable
// Chrome, opens a local form in a background tab (document.visibilityState === "hidden") and
// drives it through the built CLI and browser engine. Results are judged by reading the page,
// never by the command's return value alone.
//
//   node scripts/verify-hidden-page-click.mjs [--rounds 3] [--dist dist] [--gateway-dist DIR] [--foreground] [--headed]
//
// Chrome runs without a window (--headless=new) unless --headed is given, so a run never puts a
// window in front of whoever is using the machine. With --headed the Gateway starts Chrome the way
// the app does, and its window does come to the front.

// --gateway-dist runs the Gateway from another build (e.g. an older one) with this build's engine.
// --foreground repeats the same steps in the tab Chrome opened itself and reports its visibility.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const option = (name, fallback) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : fallback; };
const rounds = Number(option('--rounds', '3'));
const dist = path.resolve(option('--dist', 'dist'));
const gatewayDist = path.resolve(option('--gateway-dist', dist));
const foreground = process.argv.includes('--foreground');
const headed = process.argv.includes('--headed');
const require = createRequire(import.meta.url);
const { BrowserGatewayDaemon } = require(path.join(gatewayDist, 'main/browser-gateway-daemon.js'));
const { requestBrowserGateway } = require(path.join(gatewayDist, 'main/browser-gateway-client.js'));
const { getDirectChromeCommand } = require(path.join(gatewayDist, 'main/chrome-launch.js'));
const executable = getDirectChromeCommand();
assert.ok(executable, 'Chrome must be installed');

const html = `<body><form onsubmit="return false">
  <label><input type="checkbox" id="box"> box</label>
  <fieldset><label><input type="radio" name="size" value="small"> S</label>
  <label><input type="radio" name="size" value="medium"> M</label>
  <label><input type="radio" name="size" value="large"> L</label></fieldset>
  <button type="button" id="plain">plain</button>
  <div style="position:relative;display:inline-block"><button type="button" id="covered">covered</button>
  <div id="cover" style="position:absolute;inset:0;background:rgba(0,0,0,.1)"></div></div></form><script>
  window.counts={plain:0,plainDouble:0,covered:0,cover:0};window.log=[];
  plain.onclick=()=>counts.plain++;plain.ondblclick=()=>counts.plainDouble++;
  covered.onclick=()=>counts.covered++;cover.onclick=()=>counts.cover++;
  for(const type of ['mousedown','mouseup','click'])document.addEventListener(type,event=>{
    if(event.isTrusted)log.push(type+'>'+(event.target.id||event.target.value||event.target.tagName));},true);
</script>`;

// The Gateway control socket lives under the temporary home; macOS's per-user temporary directory
// is too long for a Unix socket path.
const temporaryBase = process.platform === 'win32' ? os.tmpdir() : '/tmp';

async function freePort() {
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function round(index) {
  const root = await mkdtemp(path.join(temporaryBase, 'pp-hidden-click-'));
  const home = path.join(root, 'home');
  await mkdir(home);
  const port = await freePort();
  const daemon = new BrowserGatewayDaemon(home);
  const request = body => requestBrowserGateway(body, { homeDir: home, timeoutMs: 15000 });
  const env = { ...process.env, HOME: home, PROFILEPILOT_GATEWAY_HOME: home, CPM_DATA_DIR: path.join(root, 'data'), AGENT_BROWSER_SOCKET_DIR: path.join(home, '.agent-browser') };
  const prefix = [path.join(dist, 'main/profilepilot-cli.cjs'), 'browser', '--session', `hidden-click-${index}`, '--cdp', String(port)];
  // Resolves with { ok, code, data }; a failed command is a result to judge, not an exception.
  const command = (...args) => new Promise(resolve => {
    const started = performance.now();
    execFile(process.execPath, [...prefix, ...args, '--json'], { env, timeout: 40000, maxBuffer: 8 << 20 }, (error, stdout) => {
      let parsed = {};
      try { parsed = JSON.parse(stdout); } catch { /* not JSON: judged as failed below */ }
      const ok = !error && parsed.ok !== false && parsed.success !== false;
      resolve({ ok, code: parsed.code || parsed.error_code || (error && !parsed.code ? 'NO_JSON' : undefined), ms: Math.round(performance.now() - started), data: parsed.data || parsed.result || parsed });
    });
  });
  const evaluate = async source => (await command('eval', '-b', Buffer.from(source).toString('base64'))).data?.result;
  const report = { round: index };
  async function exercise() {
    const result = { visibility: await evaluate('document.visibilityState') };
    // check / uncheck: only a real change counts, so read the state before every step.
    result.check = [];
    for (const verb of ['check', 'uncheck', 'check', 'uncheck', 'check']) {
      const want = verb === 'check';
      const before = await evaluate('document.getElementById("box").checked');
      const run = await command(verb, '#box');
      const after = await evaluate('document.getElementById("box").checked');
      result.check.push({ verb, before, after, ok: run.ok, code: run.code, ms: run.ms, pass: before === !want && run.ok && after === want });
    }
    result.click = [];
    for (const size of ['small', 'medium', 'large', 'small', 'medium']) {
      const read = 'document.querySelector("input[name=size]:checked")?.value ?? null';
      const before = await evaluate(read);
      await evaluate('log.length=0');
      const run = await command('click', `input[name="size"][value="${size}"]`);
      const after = await evaluate(read);
      result.click.push({ size, before, after, ok: run.ok, code: run.code, ms: run.ms, events: (await evaluate('log.join(" ")')), pass: before !== size && run.ok && after === size });
    }
    const button = [];
    for (let i = 1; i <= 5; i++) { const run = await command('click', '#plain'); button.push(run.ok && (await evaluate('counts.plain')) === i); }
    result.button = button;
    const before = await evaluate('counts.plainDouble');
    const double = await command('dblclick', '#plain');
    result.dblclick = { ok: double.ok, code: double.code, pass: double.ok && (await evaluate('counts.plainDouble')) === before + 1 };
    // Another element lies on top: the click must not be reported as done.
    const covered = await command('click', '#covered');
    const counts = await evaluate('counts');
    result.covered = { ok: covered.ok, code: covered.code, ms: covered.ms, reached: counts.covered, cover: counts.cover, pass: !covered.ok && counts.covered === 0 };
    result.visibilityAfter = await evaluate('document.visibilityState');
    return result;
  }
  try {
    await daemon.start();
    const launched = await request({ action: 'launch-profile', profileId: `hidden-click-${index}`, profileName: 'Hidden click test', publicPort: port, executable,
      args: [`--user-data-dir=${path.join(root, 'chrome')}`, '--no-first-run', '--no-default-browser-check', ...(headed ? [] : ['--headless=new']), ...(process.platform === 'win32' ? ['--do-not-de-elevate'] : [])] });
    assert.equal(launched.ok, true);
    const url = 'data:text/html,' + encodeURIComponent(html);
    assert.equal((await command('open', url)).ok, true, 'open the form');
    if (foreground) report.firstTab = await exercise();
    // The tab Chrome opened itself stays in front; the Agent's new tab is hidden.
    assert.equal((await command('tab', 'new', url)).ok, true, 'open a background tab');
    report.backgroundTab = await exercise();
    await command('complete');
  } catch (error) {
    report.error = String(error?.message || error).slice(0, 400);
  } finally {
    await request({ action: 'unregister-profile', publicPort: port, closeChrome: true }).catch(() => {});
    await daemon.stop().catch(() => {});
    // The per-session engine service is rooted in this round's temporary home; stop what is left of it.
    await new Promise(resolve => execFile('pkill', ['-f', root], () => resolve()));
    const absolute = path.resolve(root);
    if (path.dirname(absolute) === path.resolve(temporaryBase) && path.basename(absolute).startsWith('pp-hidden-click-')) await rm(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
  }
  return report;
}

const passed = list => `${list.filter(item => item === true || item?.pass).length}/${list.length}`;
const reports = [];
for (let index = 1; index <= rounds; index++) {
  const report = await round(index);
  reports.push(report);
  for (const [name, tab] of [['first tab', report.firstTab], ['background tab', report.backgroundTab]]) {
    if (!tab) continue;
    console.log(`round ${index} ${name} (${tab.visibility}): check ${passed(tab.check)} click ${passed(tab.click)} button ${passed(tab.button)} dblclick ${tab.dblclick.pass ? 'ok' : 'FAILED'} covered-click-reported-as-failed ${tab.covered.pass ? 'yes' : 'NO'} [${tab.covered.code || 'no code'}]`);
    for (const step of [...tab.check, ...tab.click].filter(step => !step.pass)) console.log(`  failed: ${JSON.stringify(step)}`);
    console.log(`  first click events: ${tab.click[0].events}`);
  }
  if (report.error) console.log(`round ${index} error: ${report.error}`);
}
if (process.argv.includes('--json')) console.log(JSON.stringify(reports));
const ok = reports.every(report => !report.error && report.backgroundTab && report.backgroundTab.visibility === 'hidden' &&
  [report.backgroundTab.check, report.backgroundTab.click, report.backgroundTab.button].every(list => list.every(item => item === true || item.pass)) &&
  report.backgroundTab.dblclick.pass && report.backgroundTab.covered.pass);
console.log(JSON.stringify({ passed: ok, rounds, headed, dist, gatewayDist }));
process.exit(ok ? 0 : 1);
