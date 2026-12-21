const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');

const {
  parseSkydiveDrawCommand,
  computeSkydiveMoveDurationMs,
  mapSkydivePoint,
  normalizeSkydiveColor,
  SKYDIVE_DEFAULT_ACCENT
} = require('../dist/shared/skydive.js');
const { SkydiveService } = require('../dist/main/skydive/service.js');
const { runSkydiveCli } = require('../dist/main/skydive/cli.js');
const { isMutatingDeviceTool, executeDeviceTool } = require('../dist/main/tasks/device-tools.js');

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

test('Skydive DSL parser supports all reverse-engineered Skydive Ink primitives', () => {
  const circle = parseSkydiveDrawCommand('circle 400,300,60 #3566F0 fill rgba(53,102,240,0.2) width 5 id hero');
  assert.equal(circle.op, 'draw');
  assert.deepEqual(circle.drawing, {
    kind: 'circle', cx: 400, cy: 300, r: 60,
    stroke: '#3566F0', fill: 'rgba(53,102,240,0.2)', width: 5, id: 'hero'
  });

  const rect = parseSkydiveDrawCommand('rect 10,20,210,120 green radius 14 width 3 id box1');
  assert.equal(rect.op, 'draw');
  assert.equal(rect.drawing.kind, 'rect');
  assert.equal(rect.drawing.stroke, '#22C55E');
  assert.equal(rect.drawing.radius, 14);
  assert.equal(rect.drawing.id, 'box1');

  const highlight = parseSkydiveDrawCommand('highlight 10,20,100,80');
  assert.equal(highlight.op, 'draw');
  assert.equal(highlight.drawing.kind, 'rect');
  assert.ok(highlight.drawing.fill);

  const arrow = parseSkydiveDrawCommand('arrow 100,100,350,240 red width 6 id ptr');
  assert.equal(arrow.op, 'draw');
  assert.equal(arrow.drawing.kind, 'arrow');
  assert.equal(arrow.drawing.stroke, '#EF4444');

  const platter = parseSkydiveDrawCommand('platter 200,100,600,300 tint blossom radius 24 id card');
  assert.equal(platter.op, 'draw');
  assert.equal(platter.drawing.kind, 'platter');
  assert.equal(platter.drawing.tint, SKYDIVE_DEFAULT_ACCENT);
  assert.equal(platter.drawing.radius, 24);

  const polyline = parseSkydiveDrawCommand('polyline 10,10 50,80 120,40 orange width 4 id path1');
  assert.equal(polyline.op, 'draw');
  assert.equal(polyline.drawing.kind, 'polyline');
  assert.equal(polyline.drawing.points.length, 3);

  const label = parseSkydiveDrawCommand('label 500,200 blue size 18 emphasized id note : 点击这里继续');
  assert.equal(label.op, 'draw');
  assert.equal(label.drawing.kind, 'label');
  assert.equal(label.drawing.text, '点击这里继续');
  assert.equal(label.drawing.size, 18);
  assert.equal(label.drawing.emphasized, true);
  assert.equal(label.drawing.id, 'note');

  assert.deepEqual(parseSkydiveDrawCommand('erase hero'), { op: 'erase', id: 'hero' });
  assert.deepEqual(parseSkydiveDrawCommand('clear'), { op: 'clear' });

  assert.throws(() => parseSkydiveDrawCommand('clear extra'));
  assert.throws(() => parseSkydiveDrawCommand('circle 10,20,0'));
  assert.throws(() => parseSkydiveDrawCommand('rect 100,100,50,50'));
  assert.throws(() => parseSkydiveDrawCommand('label 10,20 missing-colon'));
  assert.throws(() => normalizeSkydiveColor('not-a-color'));
});

test('Skydive logarithmic pointer pacing & coordinate mapping match calibration', () => {
  assert.equal(computeSkydiveMoveDurationMs({ x: 0, y: 0 }, { x: 600, y: 0 }, 'fast'), 0);
  const balanced600 = computeSkydiveMoveDurationMs({ x: 0, y: 0 }, { x: 600, y: 0 }, 'balanced');
  const deliberate600 = computeSkydiveMoveDurationMs({ x: 0, y: 0 }, { x: 600, y: 0 }, 'deliberate');
  assert.equal(balanced600, 500);
  assert.ok(deliberate600 > balanced600);
  const shortMove = computeSkydiveMoveDurationMs({ x: 0, y: 0 }, { x: 10, y: 0 }, 'balanced');
  assert.equal(shortMove, 90);

  const bounds = { x: 100, y: 50, width: 2000, height: 1000 };
  assert.deepEqual(mapSkydivePoint({ x: 500, y: 250 }, 'normalized', bounds), { x: 1100, y: 300 });
  assert.deepEqual(mapSkydivePoint({ x: 40, y: 60 }, 'window', bounds, { x: 300, y: 200, width: 800, height: 600 }), { x: 340, y: 260 });
  assert.deepEqual(mapSkydivePoint({ x: 12.6, y: 34.2 }, 'screen', bounds), { x: 13, y: 34 });
});

test('SkydiveService manages shortcuts, Ink drawings, TTL, cursor hooks, config persistence & task steering', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pp-skydive-'));
  let now = 10_000;
  const registered = new Map();
  const overlayEvents = [];
  const launcherEvents = [];
  const submitted = [];

  const service = new SkydiveService({
    dataDir: tmpDir,
    now: () => now,
    display: { getPrimaryDisplayBounds: () => ({ x: 0, y: 0, width: 1600, height: 900 }) },
    shortcuts: {
      register(acc, cb) {
        if (acc === 'Alt+Space') return false; // simulate occupied default shortcut
        registered.set(acc, cb);
        return true;
      },
      unregister(acc) { registered.delete(acc); }
    },
    getDesktopSummary: () => ({
      summary: { sessionName: 'desk-1', windowTitle: 'Finder', mode: 'interactive', state: 'active' },
      windowBounds: { x: 200, y: 100, width: 800, height: 600 }
    }),
    submitTaskPrompt: async (input) => {
      submitted.push(input);
      return { taskId: 'task-42', steered: input.steer };
    },
    onOverlayVisibilityChanged: (visible) => overlayEvents.push(visible),
    onLauncherVisibilityChanged: (open) => launcherEvents.push(open)
  });

  try {
    await service.init();
    const initial = service.snapshot();
    assert.equal(initial.shortcut, 'CommandOrControl+Shift+Space');
    assert.equal(initial.shortcutRegistered, true);
    assert.equal(initial.overlayVisible, false);

    // Hotkey toggles launcher
    registered.get('CommandOrControl+Shift+Space')();
    assert.equal(service.snapshot().launcherOpen, true);
    assert.deepEqual(launcherEvents, [true]);

    // Draw via normalized DSL + upsert by id
    service.draw({ dsl: 'circle 500,500,50 #3566F0 id focus', space: 'normalized', ttlMs: 3000 });
    let snap = service.snapshot();
    assert.equal(snap.overlayVisible, true);
    assert.equal(snap.drawings.length, 1);
    assert.equal(snap.drawings[0].cx, 800);
    assert.equal(snap.drawings[0].cy, 450);
    assert.deepEqual(overlayEvents, [true]);

    service.draw({ dsl: 'circle 250,250,40 red id focus', space: 'normalized', ttlMs: 3000 });
    snap = service.snapshot();
    assert.equal(snap.drawings.length, 1);
    assert.equal(snap.drawings[0].cx, 400);

    // Desktop pointer hook updates shared-control cursor
    service.noteDesktopPointerActivity({
      kind: 'click',
      x: 120,
      y: 80,
      windowBounds: { x: 200, y: 100, width: 800, height: 600 }
    });
    snap = service.snapshot();
    assert.equal(snap.cursor.visible, true);
    assert.equal(snap.cursor.x, 320);
    assert.equal(snap.cursor.y, 180);
    assert.equal(snap.cursor.clickSeq, 1);
    assert.equal(snap.cursor.label, '点击');

    // Configure & persist
    await service.configure({ pace: 'deliberate', reasoningEffort: 'high', cursorEnabled: false });
    snap = service.snapshot();
    assert.equal(snap.pace, 'deliberate');
    assert.equal(snap.reasoningEffort, 'high');
    assert.equal(snap.cursor.visible, false);

    // Prompt submission & steering
    const res = await service.submitPrompt({ prompt: '帮我圈出保存按钮', steer: true });
    assert.equal(res.ok, true);
    assert.equal(res.taskId, 'task-42');
    assert.equal(res.steered, true);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].reasoningEffort, 'high');

    // Clear drawings hides overlay
    service.clearDrawings();
    assert.equal(service.snapshot().overlayVisible, false);
    assert.deepEqual(overlayEvents, [true, false]);
  } finally {
    service.close();
  }

  // Reload persisted config in a new service instance
  const reloaded = new SkydiveService({ dataDir: tmpDir });
  try {
    await reloaded.init();
    const s = reloaded.snapshot();
    assert.equal(s.pace, 'deliberate');
    assert.equal(s.reasoningEffort, 'high');
    assert.equal(s.cursorEnabled, false);
  } finally {
    reloaded.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runSkydiveCli parses commands, routes to management transport, and returns proper exit codes', async () => {
  const received = [];
  const transport = async (command) => {
    received.push(command);
    return {
      version: 1,
      id: 'req-1',
      ok: true,
      data: {
        launcherOpen: false,
        overlayVisible: true,
        shortcut: 'Alt+Space',
        shortcutRegistered: true,
        mode: 'drawing',
        reasoningEffort: 'medium',
        pace: 'balanced',
        cursorEnabled: true,
        drawings: [{ id: 'd1', kind: 'circle' }],
        cursor: { visible: false }
      }
    };
  };

  const io1 = createCaptureIo();
  const code1 = await runSkydiveCli(['draw', 'circle 500,500,80 #3566F0 id d1', '--space', 'normalized', '--ttl-ms', '5000', '--json'], transport, io1);
  assert.equal(code1, 0);
  assert.deepEqual(received[0], {
    action: 'skydive',
    method: 'draw',
    dsl: 'circle 500,500,80 #3566F0 id d1',
    space: 'normalized',
    ttlMs: 5000
  });
  assert.equal(JSON.parse(io1.stdoutText).ok, true);

  const io2 = createCaptureIo();
  const code2 = await runSkydiveCli(['cursor', '--x', '240', '--y', '180', '--click', '--label', '点击登录', '--pace', 'deliberate', '--json'], transport, io2);
  assert.equal(code2, 0);
  assert.deepEqual(received[1], {
    action: 'skydive',
    method: 'cursor',
    x: 240,
    y: 180,
    click: true,
    label: '点击登录',
    pace: 'deliberate'
  });

  const ioHelp = createCaptureIo();
  assert.equal(await runSkydiveCli(['--help'], transport, ioHelp), 0);
  assert.match(ioHelp.stdoutText, /ppilot skydive/);

  const ioUsage = createCaptureIo();
  assert.equal(await runSkydiveCli(['unknown-cmd', '--json'], transport, ioUsage), 2);
  assert.equal(JSON.parse(ioUsage.stdoutText).error.code, 'SKYDIVE_INVALID_ARGUMENTS');

  const ioOffline = createCaptureIo();
  const offlineCode = await runSkydiveCli(['status', '--json'], async () => {
    const err = new Error('connect ENOENT');
    err.code = 'ENOENT';
    throw err;
  }, ioOffline);
  assert.equal(offlineCode, 69);
});

test('skydive_overlay built-in Agent tool is non-mutating and dispatches ppilot skydive CLI args', async () => {
  assert.equal(isMutatingDeviceTool('skydive_overlay', { operation: 'draw', dsl: 'circle 10,10,20' }), false);
  assert.equal(isMutatingDeviceTool('skydive_overlay', { operation: 'clear' }), false);

  const calls = [];
  const res = await executeDeviceTool(
    { id: 'task-1', title: 'Test' },
    'skydive_overlay',
    { operation: 'draw', dsl: 'circle 500,500,60 blue id ring', space: 'normalized', ttlMs: 8000 },
    {
      artifactRoot: os.tmpdir(),
      runner: async (args) => {
        calls.push(args);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { drawings: [{ id: 'ring' }] } }), stderr: '' };
      }
    }
  );
  assert.equal(res.isError, false);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('skydive'));
  assert.ok(calls[0].includes('draw'));
  assert.ok(calls[0].includes('--space'));
  assert.ok(calls[0].includes('normalized'));
});
