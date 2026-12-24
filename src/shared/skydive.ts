export const SKYDIVE_CHANNEL = 'skydive:request';
export const SKYDIVE_CHANGED = 'skydive:changed';

export type SkydiveCoordSpace = 'screen' | 'normalized' | 'window';
export type SkydivePointerPace = 'balanced' | 'deliberate' | 'fast';
export type SkydiveReasoningEffort = 'instant' | 'low' | 'medium' | 'high' | 'extra-high';
export type SkydiveMode = 'idle' | 'working' | 'paused' | 'drawing' | 'listening';

export interface SkydivePoint {
  x: number;
  y: number;
}

export interface SkydiveDrawingBase {
  id: string;
  createdAt: number;
  expiresAt?: number;
  space?: SkydiveCoordSpace;
}

export interface SkydiveCircleDrawing extends SkydiveDrawingBase {
  kind: 'circle';
  cx: number;
  cy: number;
  r: number;
  stroke: string;
  fill?: string;
  width: number;
}

export interface SkydiveRectDrawing extends SkydiveDrawingBase {
  kind: 'rect';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  fill?: string;
  width: number;
  radius: number;
}

export interface SkydiveLineDrawing extends SkydiveDrawingBase {
  kind: 'line';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  width: number;
}

export interface SkydiveArrowDrawing extends SkydiveDrawingBase {
  kind: 'arrow';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  width: number;
}

export interface SkydivePlatterDrawing extends SkydiveDrawingBase {
  kind: 'platter';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  tint: string;
  radius: number;
}

export interface SkydivePolylineDrawing extends SkydiveDrawingBase {
  kind: 'polyline';
  points: SkydivePoint[];
  stroke: string;
  width: number;
}

export interface SkydiveLabelDrawing extends SkydiveDrawingBase {
  kind: 'label';
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
  emphasized: boolean;
}

export type SkydiveDrawing =
  | SkydiveCircleDrawing
  | SkydiveRectDrawing
  | SkydiveLineDrawing
  | SkydiveArrowDrawing
  | SkydivePlatterDrawing
  | SkydivePolylineDrawing
  | SkydiveLabelDrawing;

export type SkydiveDrawingInput =
  | { kind: 'circle'; cx: number; cy: number; r: number; color?: string; stroke?: string; fill?: string; width?: number; id?: string; ttlMs?: number }
  | { kind: 'rect'; x1: number; y1: number; x2: number; y2: number; color?: string; stroke?: string; fill?: string; width?: number; radius?: number; id?: string; ttlMs?: number }
  | { kind: 'line'; x1: number; y1: number; x2: number; y2: number; color?: string; stroke?: string; width?: number; id?: string; ttlMs?: number }
  | { kind: 'arrow'; x1: number; y1: number; x2: number; y2: number; color?: string; stroke?: string; width?: number; id?: string; ttlMs?: number }
  | { kind: 'platter'; x1: number; y1: number; x2: number; y2: number; tint?: string; radius?: number; id?: string; ttlMs?: number }
  | { kind: 'polyline'; points: SkydivePoint[]; color?: string; stroke?: string; width?: number; id?: string; ttlMs?: number }
  | { kind: 'label'; x: number; y: number; text: string; color?: string; size?: number; emphasized?: boolean; id?: string; ttlMs?: number };

export interface SkydiveCursorState {
  visible: boolean;
  x: number;
  y: number;
  fromX?: number;
  fromY?: number;
  durationMs: number;
  pace: SkydivePointerPace;
  label?: string;
  clicking: boolean;
  clickSeq: number;
  updatedAt: number;
}

export interface SkydiveActiveTaskSummary {
  id: string;
  title: string;
  status: string;
  profileId: string;
  profileName: string;
  activity?: string;
  running: boolean;
}

export interface SkydiveDesktopSummary {
  sessionName: string;
  windowTitle: string;
  mode: string;
  state: 'active' | 'paused';
}

export interface SkydiveProfileOption {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface SkydiveSnapshot {
  launcherOpen: boolean;
  overlayVisible: boolean;
  shortcut: string;
  shortcutRegistered: boolean;
  mode: SkydiveMode;
  reasoningEffort: SkydiveReasoningEffort;
  pace: SkydivePointerPace;
  cursorEnabled: boolean;
  voiceActive: boolean;
  voiceLevel: number;
  displayBounds: { x: number; y: number; width: number; height: number };
  drawings: SkydiveDrawing[];
  cursor: SkydiveCursorState;
  activeTask: SkydiveActiveTaskSummary | null;
  desktopSession: SkydiveDesktopSummary | null;
  profiles: SkydiveProfileOption[];
  selectedProfileId: string;
  lastError?: string | null;
}

export interface SkydiveConfigPatch {
  shortcut?: string;
  pace?: SkydivePointerPace;
  cursorEnabled?: boolean;
  reasoningEffort?: SkydiveReasoningEffort;
  selectedProfileId?: string;
}

export type SkydiveManagementCommand =
  | { action: 'skydive'; method: 'status' }
  | { action: 'skydive'; method: 'show' | 'hide' | 'toggle' }
  | { action: 'skydive'; method: 'draw'; dsl?: string; drawing?: SkydiveDrawingInput; space?: SkydiveCoordSpace; ttlMs?: number }
  | { action: 'skydive'; method: 'erase'; id: string }
  | { action: 'skydive'; method: 'clear' }
  | { action: 'skydive'; method: 'cursor'; x?: number; y?: number; click?: boolean; label?: string; pace?: SkydivePointerPace; hide?: boolean; space?: SkydiveCoordSpace }
  | { action: 'skydive'; method: 'config'; patch: SkydiveConfigPatch }
  | { action: 'skydive'; method: 'submit'; prompt: string; profileId?: string; steer?: boolean; reasoningEffort?: SkydiveReasoningEffort }
  | { action: 'skydive'; method: 'task-control'; control: 'pause' | 'resume' | 'cancel' | 'takeover' }
  | { action: 'skydive'; method: 'desktop-control'; control: 'takeover' | 'stop' }
  | { action: 'skydive'; method: 'voice-state'; active: boolean; level?: number }
  | { action: 'skydive'; method: 'open-main' };

export interface SkydiveApi {
  status(): Promise<SkydiveSnapshot>;
  show(): Promise<SkydiveSnapshot>;
  hide(): Promise<SkydiveSnapshot>;
  toggle(): Promise<SkydiveSnapshot>;
  draw(input: { dsl?: string; drawing?: SkydiveDrawingInput; space?: SkydiveCoordSpace; ttlMs?: number }): Promise<SkydiveSnapshot>;
  erase(id: string): Promise<SkydiveSnapshot>;
  clear(): Promise<SkydiveSnapshot>;
  cursor(input: { x?: number; y?: number; click?: boolean; label?: string; pace?: SkydivePointerPace; hide?: boolean; space?: SkydiveCoordSpace }): Promise<SkydiveSnapshot>;
  configure(patch: SkydiveConfigPatch): Promise<SkydiveSnapshot>;
  submitPrompt(input: { prompt: string; profileId?: string; steer?: boolean; reasoningEffort?: SkydiveReasoningEffort }): Promise<{ ok: boolean; taskId?: string; steered?: boolean; snapshot: SkydiveSnapshot }>;
  taskControl(action: 'pause' | 'resume' | 'cancel' | 'takeover'): Promise<SkydiveSnapshot>;
  desktopControl(action: 'takeover' | 'stop'): Promise<SkydiveSnapshot>;
  setVoiceState(active: boolean, level?: number): Promise<void>;
  setOverlayInteractive(interactive: boolean): void;
  openMainWindow(): Promise<void>;
  onChanged(listener: (snapshot: SkydiveSnapshot) => void): () => void;
}

declare global {
  interface Window {
    skydive?: SkydiveApi;
  }
}

const NAMED_COLORS: Record<string, string> = {
  blue: '#3566F0',
  sky: '#38BDF8',
  cyan: '#06B6D4',
  red: '#EF4444',
  crimson: '#E11D48',
  orange: '#F97316',
  amber: '#F59E0B',
  yellow: '#EAB308',
  green: '#22C55E',
  emerald: '#10B981',
  purple: '#A855F7',
  violet: '#7C3AED',
  pink: '#EC4899',
  white: '#FFFFFF',
  black: '#111827',
  gray: '#6B7280',
  grey: '#6B7280',
  blossom: '#3566F0',
  accent: '#3566F0',
  transparent: 'transparent'
};

export const SKYDIVE_DEFAULT_ACCENT = '#3566F0';

export function normalizeSkydiveColor(raw: string | undefined, fallback = SKYDIVE_DEFAULT_ACCENT): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(NAMED_COLORS, lower)) return NAMED_COLORS[lower];
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(trimmed)) return trimmed;
  throw new Error(`无效的颜色值“${raw}”。支持颜色名、#RRGGBB 或 #RRGGBBAA。`);
}

function isColorToken(token: string): boolean {
  const lower = token.toLowerCase();
  if (Object.hasOwn(NAMED_COLORS, lower)) return true;
  return /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(token);
}

function parseNum(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${label} 必须是有限数字（收到：${raw}）。`);
  return n;
}

function parseTuple(raw: string, expected: number, label: string): number[] {
  const parts = raw.split(',');
  if (parts.length !== expected) throw new Error(`${label} 需要 ${expected} 个逗号分隔的数字（收到：${raw}）。`);
  return parts.map((p, idx) => parseNum(p.trim(), `${label}[${idx}]`));
}

export type ParsedSkydiveDslCommand =
  | { op: 'clear' }
  | { op: 'erase'; id: string }
  | { op: 'draw'; drawing: SkydiveDrawingInput };

/**
 * Parses Skydive's compact on-screen drawing DSL recovered from Skydive.app:
 * - circle CX,CY,R [COLOR] [fill COLOR] [stroke COLOR] [width N] [id NAME]
 * - rect X1,Y1,X2,Y2 [COLOR] [fill COLOR] [stroke COLOR] [width N] [radius N] [id NAME]
 * - line X1,Y1,X2,Y2 [COLOR] [stroke COLOR] [width N] [id NAME]
 * - arrow X1,Y1,X2,Y2 [COLOR] [stroke COLOR] [width N] [id NAME]
 * - platter X1,Y1,X2,Y2 [tint COLOR] [radius N] [id NAME]
 * - polyline X1,Y1 X2,Y2 ... [COLOR] [stroke COLOR] [width N] [id NAME]
 * - label X,Y [COLOR] [size N] [emphasized] [id NAME] : TEXT
 * - erase ID
 * - clear
 */
export function parseSkydiveDrawCommand(raw: string): ParsedSkydiveDslCommand {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('标注命令不能为空。');
  if (/[\r\n]/.test(trimmed)) throw new Error('单条 Skydive 标注命令不能包含换行符。');

  const firstSpace = trimmed.search(/\s/);
  const head = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();

  if (head === 'clear') {
    if (rest) throw new Error('clear 命令不接受额外参数。');
    return { op: 'clear' };
  }
  if (head === 'erase' || head === 'remove' || head === 'delete') {
    if (!rest || /\s/.test(rest)) throw new Error('erase 需要一个标注 ID，例如：erase hero');
    return { op: 'erase', id: rest };
  }

  if (head === 'label') {
    const colonIdx = rest.indexOf(':');
    if (colonIdx === -1) throw new Error('label 语法：label X,Y [COLOR] [size N] [emphasized] [id NAME] : TEXT');
    const metaPart = rest.slice(0, colonIdx).trim();
    const text = rest.slice(colonIdx + 1).trim();
    if (!text) throw new Error('label 文本不能为空。');
    const tokens = metaPart.split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new Error('label 需要 X,Y 坐标。');
    const [x, y] = parseTuple(tokens[0], 2, 'label 坐标');
    let color = SKYDIVE_DEFAULT_ACCENT;
    let size = 15;
    let emphasized = false;
    let id: string | undefined;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      const lower = tok.toLowerCase();
      if (lower === 'emphasized' || lower === 'bold') { emphasized = true; continue; }
      if (lower === 'size' && i + 1 < tokens.length) {
        size = parseNum(tokens[++i], 'size');
        if (size <= 0 || size > 120) throw new Error('label size 必须在 (0, 120] 范围内。');
        continue;
      }
      if (lower === 'style' && i + 1 < tokens.length) {
        const style = tokens[++i].toLowerCase();
        if (style === 'title' || style === 'large') size = 20;
        else if (style === 'caption' || style === 'small') size = 12;
        else size = 15;
        continue;
      }
      if (lower === 'id' && i + 1 < tokens.length) { id = tokens[++i]; continue; }
      if (isColorToken(tok)) { color = normalizeSkydiveColor(tok); continue; }
      throw new Error(`label 不认识的参数：${tok}`);
    }
    return { op: 'draw', drawing: { kind: 'label', x, y, text: text.slice(0, 240), color, size, emphasized, ...(id ? { id } : {}) } };
  }

  const tokens = rest.split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error(`${head} 缺少坐标参数。`);

  const parseCommonOptions = (startIndex: number) => {
    let color: string | undefined;
    let stroke: string | undefined;
    let fill: string | undefined;
    let tint: string | undefined;
    let width: number | undefined;
    let radius: number | undefined;
    let id: string | undefined;
    for (let i = startIndex; i < tokens.length; i++) {
      const tok = tokens[i];
      const lower = tok.toLowerCase();
      if (lower === 'stroke' && i + 1 < tokens.length) { stroke = normalizeSkydiveColor(tokens[++i]); continue; }
      if (lower === 'fill' && i + 1 < tokens.length) { fill = normalizeSkydiveColor(tokens[++i]); continue; }
      if (lower === 'tint' && i + 1 < tokens.length) { tint = normalizeSkydiveColor(tokens[++i]); continue; }
      if (lower === 'width' && i + 1 < tokens.length) {
        width = parseNum(tokens[++i], 'width');
        if (width <= 0 || width > 64) throw new Error('width 必须为正数且不超过 64。');
        continue;
      }
      if (lower === 'radius' && i + 1 < tokens.length) {
        radius = parseNum(tokens[++i], 'radius');
        if (radius < 0 || radius > 200) throw new Error('radius 必须为非负数。');
        continue;
      }
      if (lower === 'id' && i + 1 < tokens.length) { id = tokens[++i]; continue; }
      if (isColorToken(tok) && !color) { color = normalizeSkydiveColor(tok); continue; }
      throw new Error(`${head} 不认识的参数：${tok}`);
    }
    return { color, stroke, fill, tint, width, radius, id };
  };

  if (head === 'circle') {
    const [cx, cy, r] = parseTuple(tokens[0], 3, 'circle CX,CY,R');
    if (r <= 0) throw new Error('circle 半径必须大于 0。');
    const opts = parseCommonOptions(1);
    return {
      op: 'draw',
      drawing: {
        kind: 'circle', cx, cy, r,
        stroke: opts.stroke || opts.color || SKYDIVE_DEFAULT_ACCENT,
        ...(opts.fill ? { fill: opts.fill } : {}),
        width: opts.width ?? 4,
        ...(opts.id ? { id: opts.id } : {})
      }
    };
  }

  if (head === 'rect' || head === 'box' || head === 'highlight') {
    const [x1, y1, x2, y2] = parseTuple(tokens[0], 4, 'rect X1,Y1,X2,Y2');
    if (x2 <= x1 || y2 <= y1) throw new Error('rect 需要非空的左上到右下坐标（X2 > X1 且 Y2 > Y1）。');
    const opts = parseCommonOptions(1);
    return {
      op: 'draw',
      drawing: {
        kind: 'rect', x1, y1, x2, y2,
        stroke: opts.stroke || opts.color || SKYDIVE_DEFAULT_ACCENT,
        ...(opts.fill ? { fill: opts.fill } : head === 'highlight' ? { fill: 'rgba(53, 102, 240, 0.16)' } : {}),
        width: opts.width ?? 4,
        radius: opts.radius ?? 10,
        ...(opts.id ? { id: opts.id } : {})
      }
    };
  }

  if (head === 'line' || head === 'arrow') {
    const [x1, y1, x2, y2] = parseTuple(tokens[0], 4, `${head} X1,Y1,X2,Y2`);
    if (x1 === x2 && y1 === y2) throw new Error(`${head} 起点和终点不能重合。`);
    const opts = parseCommonOptions(1);
    return {
      op: 'draw',
      drawing: {
        kind: head, x1, y1, x2, y2,
        stroke: opts.stroke || opts.color || SKYDIVE_DEFAULT_ACCENT,
        width: opts.width ?? 4,
        ...(opts.id ? { id: opts.id } : {})
      }
    };
  }

  if (head === 'platter') {
    const [x1, y1, x2, y2] = parseTuple(tokens[0], 4, 'platter X1,Y1,X2,Y2');
    if (x2 <= x1 || y2 <= y1) throw new Error('platter 需要非空的左上到右下坐标。');
    const opts = parseCommonOptions(1);
    return {
      op: 'draw',
      drawing: {
        kind: 'platter', x1, y1, x2, y2,
        tint: opts.tint || opts.color || SKYDIVE_DEFAULT_ACCENT,
        radius: opts.radius ?? 18,
        ...(opts.id ? { id: opts.id } : {})
      }
    };
  }

  if (head === 'polyline' || head === 'ink') {
    const points: SkydivePoint[] = [];
    let idx = 0;
    while (idx < tokens.length && /^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/.test(tokens[idx])) {
      const [x, y] = parseTuple(tokens[idx], 2, 'polyline 点');
      points.push({ x, y });
      idx++;
    }
    if (points.length < 2) throw new Error('polyline 至少需要两个坐标点（X1,Y1 X2,Y2 ...）。');
    const opts = parseCommonOptions(idx);
    return {
      op: 'draw',
      drawing: {
        kind: 'polyline', points,
        stroke: opts.stroke || opts.color || SKYDIVE_DEFAULT_ACCENT,
        width: opts.width ?? 4,
        ...(opts.id ? { id: opts.id } : {})
      }
    };
  }

  throw new Error(`不支持的 Skydive 标注指令“${head}”。支持：circle、rect、line、arrow、platter、polyline、label、erase、clear。`);
}

/**
 * Logarithmic pointer movement timing calibrated at 600 desktop points,
 * modeled on Skydive's DesktopControl/ClickPacing.swift:
 * - balanced: ~1200 pts/s calibrated at 600 pts (~500ms at 600 pts)
 * - deliberate: ~650 pts/s calibrated at 600 pts (~920ms at 600 pts)
 * - fast: 0ms (immediate)
 */
export function computeSkydiveMoveDurationMs(
  from: SkydivePoint,
  to: SkydivePoint,
  pace: SkydivePointerPace = 'balanced'
): number {
  if (pace === 'fast') return 0;
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (dist < 1) return 0;
  const rateAt600 = pace === 'deliberate' ? 650 : 1200;
  const baseAt600Ms = (600 / rateAt600) * 1000;
  const scaled = baseAt600Ms * Math.log2(1 + dist / 600);
  return Math.round(Math.min(1400, Math.max(90, scaled)));
}

export function mapSkydivePoint(
  point: SkydivePoint,
  space: SkydiveCoordSpace,
  displayBounds: { x: number; y: number; width: number; height: number },
  windowBounds?: { x: number; y: number; width: number; height: number } | null
): SkydivePoint {
  if (space === 'normalized') {
    return {
      x: Math.round(displayBounds.x + (point.x / 1000) * displayBounds.width),
      y: Math.round(displayBounds.y + (point.y / 1000) * displayBounds.height)
    };
  }
  if (space === 'window' && windowBounds && windowBounds.width > 0 && windowBounds.height > 0) {
    return {
      x: Math.round(windowBounds.x + point.x),
      y: Math.round(windowBounds.y + point.y)
    };
  }
  return { x: Math.round(point.x), y: Math.round(point.y) };
}
