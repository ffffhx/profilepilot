import type { SkydiveDrawing, SkydiveSnapshot } from '../shared/skydive';

const api = window.skydive;
const canvas = document.getElementById('skydive-ink-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const plattersEl = document.getElementById('skydive-platters') as HTMLElement;
const labelsEl = document.getElementById('skydive-labels') as HTMLElement;
const cursorEl = document.getElementById('skydive-agent-cursor') as HTMLElement;
const cursorBadge = document.getElementById('skydive-cursor-badge') as HTMLElement;
const dismissEl = document.getElementById('skydive-overlay-dismiss') as HTMLElement;
const dismissText = document.getElementById('skydive-dismiss-text') as HTMLElement;
const dismissBtn = document.getElementById('skydive-dismiss-btn') as HTMLButtonElement;

const STROKE_REVEAL_MS = 320;
const RIPPLE_DURATION_MS = 520;

interface ClickRipple {
  x: number;
  y: number;
  startedAt: number;
}

interface CursorMotion {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startedAt: number;
  durationMs: number;
}

let snapshot: SkydiveSnapshot | null = null;
const drawingSeenAt = new Map<string, number>();
const ripples: ClickRipple[] = [];
let lastClickSeq = 0;
let cursorMotion: CursorMotion | null = null;
let currentCursorX = 0;
let currentCursorY = 0;
let lastDomKey = '';
let rafRunning = false;

function resizeCanvas(): void {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function easeOutCubic(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return 1 - Math.pow(1 - c, 3);
}

function toLocal(x: number, y: number): { x: number; y: number } {
  const ox = snapshot?.displayBounds?.x || 0;
  const oy = snapshot?.displayBounds?.y || 0;
  return { x: x - ox, y: y - oy };
}

function hexWithAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    const r = parseInt(trimmed.slice(1, 3), 16);
    const g = parseInt(trimmed.slice(3, 5), 16);
    const b = parseInt(trimmed.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    const r = parseInt(trimmed[1] + trimmed[1], 16);
    const g = parseInt(trimmed[2] + trimmed[2], 16);
    const b = parseInt(trimmed[3] + trimmed[3], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return trimmed;
}

function syncDomLayers(snap: SkydiveSnapshot): void {
  const ox = snap.displayBounds?.x || 0;
  const oy = snap.displayBounds?.y || 0;
  const platters = snap.drawings.filter(d => d.kind === 'platter');
  const labels = snap.drawings.filter(d => d.kind === 'label');
  const key = JSON.stringify({ ox, oy, platters, labels });
  if (key !== lastDomKey) {
    lastDomKey = key;
    plattersEl.replaceChildren(...platters.map(d => {
      if (d.kind !== 'platter') return document.createElement('div');
      const el = document.createElement('div');
      el.className = 'skydive-platter';
      el.style.left = `${d.x1 - ox}px`;
      el.style.top = `${d.y1 - oy}px`;
      el.style.width = `${Math.max(4, d.x2 - d.x1)}px`;
      el.style.height = `${Math.max(4, d.y2 - d.y1)}px`;
      el.style.borderRadius = `${d.radius}px`;
      el.style.background = hexWithAlpha(d.tint, 0.18);
      el.style.borderColor = hexWithAlpha(d.tint, 0.65);
      return el;
    }));
    labelsEl.replaceChildren(...labels.map(d => {
      if (d.kind !== 'label') return document.createElement('div');
      const el = document.createElement('div');
      el.className = `skydive-ink-label${d.emphasized ? ' emphasized' : ''}`;
      el.style.left = `${d.x - ox}px`;
      el.style.top = `${d.y - oy}px`;
      el.style.fontSize = `${d.size}px`;
      el.style.borderColor = hexWithAlpha(d.color, 0.85);
      if (d.emphasized) {
        el.style.background = hexWithAlpha(d.color, 0.92);
      }
      el.textContent = d.text;
      return el;
    }));
  }

  const count = snap.drawings.length;
  dismissEl.hidden = count === 0;
  dismissText.textContent = `Skydive 标注 (${count})`;
  if (count === 0) {
    api?.setOverlayInteractive(false);
  }
}

function drawRoundedRectPath(x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawInkItem(item: SkydiveDrawing, progress: number): void {
  const p = easeOutCubic(progress);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (item.kind === 'circle') {
    const c = toLocal(item.cx, item.cy);
    if (item.fill && item.fill !== 'transparent') {
      ctx.globalAlpha = p;
      ctx.fillStyle = item.fill;
      ctx.beginPath();
      ctx.arc(c.x, c.y, item.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    ctx.strokeStyle = item.stroke;
    ctx.lineWidth = item.width;
    ctx.shadowColor = hexWithAlpha(item.stroke, 0.45);
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.arc(c.x, c.y, item.r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * p);
    ctx.stroke();
  } else if (item.kind === 'rect') {
    const p1 = toLocal(item.x1, item.y1);
    const p2 = toLocal(item.x2, item.y2);
    const w = Math.max(2, p2.x - p1.x);
    const h = Math.max(2, p2.y - p1.y);
    drawRoundedRectPath(p1.x, p1.y, w, h, item.radius);
    if (item.fill && item.fill !== 'transparent') {
      ctx.globalAlpha = p;
      ctx.fillStyle = item.fill;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    const perim = 2 * (w + h);
    ctx.strokeStyle = item.stroke;
    ctx.lineWidth = item.width;
    ctx.shadowColor = hexWithAlpha(item.stroke, 0.4);
    ctx.shadowBlur = 10;
    if (p < 0.999) {
      ctx.setLineDash([perim * p, perim]);
    }
    ctx.stroke();
  } else if (item.kind === 'line' || item.kind === 'arrow') {
    const a = toLocal(item.x1, item.y1);
    const b = toLocal(item.x2, item.y2);
    const ex = a.x + (b.x - a.x) * p;
    const ey = a.y + (b.y - a.y) * p;
    ctx.strokeStyle = item.stroke;
    ctx.lineWidth = item.width;
    ctx.shadowColor = hexWithAlpha(item.stroke, 0.45);
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(ex, ey);
    ctx.stroke();

    if (item.kind === 'arrow' && p > 0.35) {
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const headLen = Math.max(12, item.width * 3.4);
      const headAlpha = Math.min(1, (p - 0.35) / 0.65);
      ctx.globalAlpha = headAlpha;
      ctx.beginPath();
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex - headLen * Math.cos(angle - Math.PI / 6), ey - headLen * Math.sin(angle - Math.PI / 6));
      ctx.moveTo(ex, ey);
      ctx.lineTo(ex - headLen * Math.cos(angle + Math.PI / 6), ey - headLen * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    }
  } else if (item.kind === 'polyline' && item.points.length >= 2) {
    const pts = item.points.map(pt => toLocal(pt.x, pt.y));
    const segLengths: number[] = [];
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      segLengths.push(len);
      total += len;
    }
    const targetLen = total * p;
    let drawn = 0;
    ctx.strokeStyle = item.stroke;
    ctx.lineWidth = item.width;
    ctx.shadowColor = hexWithAlpha(item.stroke, 0.45);
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      const seg = segLengths[i - 1];
      if (drawn + seg <= targetLen || p >= 0.999) {
        ctx.lineTo(pts[i].x, pts[i].y);
        drawn += seg;
      } else {
        const remain = Math.max(0, targetLen - drawn);
        const frac = seg > 0 ? remain / seg : 0;
        ctx.lineTo(
          pts[i - 1].x + (pts[i].x - pts[i - 1].x) * frac,
          pts[i - 1].y + (pts[i].y - pts[i - 1].y) * frac
        );
        break;
      }
    }
    ctx.stroke();
  }

  ctx.restore();
}

function renderFrame(now: number): void {
  resizeCanvas();
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

  let needsMoreFrames = false;

  if (snapshot) {
    // Draw Ink shapes with progressive stroke reveal
    for (const item of snapshot.drawings) {
      if (item.kind === 'platter' || item.kind === 'label') continue;
      const key = `${item.id}:${item.createdAt}`;
      let seenAt = drawingSeenAt.get(key);
      if (seenAt === undefined) {
        seenAt = now;
        drawingSeenAt.set(key, seenAt);
      }
      const progress = Math.min(1, (now - seenAt) / STROKE_REVEAL_MS);
      if (progress < 1) needsMoreFrames = true;
      drawInkItem(item, progress);
    }

    // Update Agent shared-control cursor smoothly with logarithmic move duration
    const cur = snapshot.cursor;
    if (snapshot.cursorEnabled && cur.visible) {
      cursorEl.hidden = false;
      if (cursorMotion) {
        const t = cursorMotion.durationMs > 0
          ? Math.min(1, (now - cursorMotion.startedAt) / cursorMotion.durationMs)
          : 1;
        const e = easeOutCubic(t);
        currentCursorX = cursorMotion.fromX + (cursorMotion.toX - cursorMotion.fromX) * e;
        currentCursorY = cursorMotion.fromY + (cursorMotion.toY - cursorMotion.fromY) * e;
        if (t < 1) needsMoreFrames = true;
        else cursorMotion = null;
      } else {
        const local = toLocal(cur.x, cur.y);
        currentCursorX = local.x;
        currentCursorY = local.y;
      }
      cursorEl.style.transform = `translate3d(${Math.round(currentCursorX - 4)}px, ${Math.round(currentCursorY - 3)}px, 0)`;
      if (cur.label) {
        cursorBadge.hidden = false;
        cursorBadge.textContent = cur.label;
      } else {
        cursorBadge.hidden = true;
      }
    } else {
      cursorEl.hidden = true;
    }
  }

  // Click ripples
  for (let i = ripples.length - 1; i >= 0; i--) {
    const rip = ripples[i];
    const t = (now - rip.startedAt) / RIPPLE_DURATION_MS;
    if (t >= 1) {
      ripples.splice(i, 1);
      continue;
    }
    needsMoreFrames = true;
    const e = easeOutCubic(t);
    ctx.save();
    ctx.strokeStyle = `rgba(53, 102, 240, ${(1 - t) * 0.85})`;
    ctx.lineWidth = 2.5 * (1 - t * 0.4);
    ctx.beginPath();
    ctx.arc(rip.x, rip.y, 8 + e * 30, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = `rgba(96, 165, 250, ${(1 - t) * 0.28})`;
    ctx.fill();
    ctx.restore();
  }

  if (needsMoreFrames) {
    requestAnimationFrame(renderFrame);
  } else {
    rafRunning = false;
  }
}

function scheduleRender(): void {
  if (rafRunning) return;
  rafRunning = true;
  requestAnimationFrame(renderFrame);
}

function applySnapshot(next: SkydiveSnapshot): void {
  const prev = snapshot;
  snapshot = next;

  // Clean up stale animation timestamps
  const activeKeys = new Set(next.drawings.map(d => `${d.id}:${d.createdAt}`));
  for (const key of drawingSeenAt.keys()) {
    if (!activeKeys.has(key)) drawingSeenAt.delete(key);
  }

  // Track cursor motion transitions
  if (next.cursorEnabled && next.cursor.visible) {
    const target = toLocal(next.cursor.x, next.cursor.y);
    const moved = !prev || !prev.cursor.visible || prev.cursor.x !== next.cursor.x || prev.cursor.y !== next.cursor.y;
    if (moved) {
      const start = prev?.cursor.visible
        ? { x: currentCursorX, y: currentCursorY }
        : next.cursor.fromX !== undefined && next.cursor.fromY !== undefined
          ? toLocal(next.cursor.fromX, next.cursor.fromY)
          : target;
      cursorMotion = {
        fromX: start.x,
        fromY: start.y,
        toX: target.x,
        toY: target.y,
        startedAt: performance.now(),
        durationMs: next.cursor.durationMs
      };
    }
    if (next.cursor.clickSeq > lastClickSeq) {
      lastClickSeq = next.cursor.clickSeq;
      ripples.push({ x: target.x, y: target.y, startedAt: performance.now() });
    }
  } else {
    cursorMotion = null;
  }

  syncDomLayers(next);
  scheduleRender();
}

dismissEl.addEventListener('mouseenter', () => api?.setOverlayInteractive(true));
dismissEl.addEventListener('mouseleave', () => api?.setOverlayInteractive(false));
dismissBtn.addEventListener('click', () => {
  api?.setOverlayInteractive(false);
  void api?.clear().then(applySnapshot).catch(() => undefined);
});

window.addEventListener('resize', () => scheduleRender());

if (api) {
  api.onChanged((snap) => applySnapshot(snap));
  void api.status().then(applySnapshot).catch(() => undefined);
}
