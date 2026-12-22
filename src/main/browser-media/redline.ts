import { readFileSync } from "node:fs";
import path from "node:path";

export type RedlinePropKey = "size" | "font" | "color" | "bg" | "radius" | "border" | "padding" | "margin";

export interface RedlineTargetSpec {
  selector: string;
  label?: string;
  color?: string;
  props?: RedlinePropKey[];
}

export interface RedlineGapSpec {
  from: string;
  to: string;
  label?: string;
}

export interface RedlineSpec {
  title?: string;
  container?: string;
  contextPadding?: number;
  targets: RedlineTargetSpec[];
  gaps?: RedlineGapSpec[];
  autoGaps?: boolean;
}

export interface RedlineRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RedlineMeasurement {
  index: number;
  selector: string;
  label: string;
  tag: string;
  color: string;
  rect: RedlineRect;
  styles: {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
    color: string;
    backgroundColor: string;
    borderRadius: string;
    border: string;
    padding: string;
    margin: string;
  };
  callout: RedlineRect;
}

export interface RedlineGapMeasurement {
  fromIndex: number;
  toIndex: number;
  fromLabel: string;
  toLabel: string;
  axis: "horizontal" | "vertical" | "diagonal";
  distancePx: number;
  label: string;
}

export interface RedlineInjectResult {
  overlayId: string;
  targetCount: number;
  missingSelectors: string[];
  measurements: RedlineMeasurement[];
  gaps: RedlineGapMeasurement[];
  viewport: { width: number; height: number; scrollX: number; scrollY: number; scrollWidth: number; scrollHeight: number };
  containerRect?: RedlineRect;
  suggestedClip?: RedlineRect;
}

export interface PlacementCandidate {
  x: number;
  y: number;
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
  pillAnchorX: number;
  pillAnchorY: number;
}

const VALID_PROPS = new Set<RedlinePropKey>(["size", "font", "color", "bg", "radius", "border", "padding", "margin"]);
const MAX_TARGETS = 24;
const MAX_GAPS = 24;

export const REDLINE_PALETTE = [
  "#f43f5e", // rose-500
  "#0ea5e9", // sky-500
  "#8b5cf6", // violet-500
  "#f59e0b", // amber-500
  "#10b981", // emerald-500
  "#ec4899"  // pink-500
] as const;

export function parseContextPadding(raw: unknown, onError: (msg: string) => never): number {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  if (!Number.isFinite(n) || n < 0 || n > 600) {
    onError("--context-padding 必须是 0–600 之间的像素数值。");
  }
  return Math.round(n);
}

/**
 * Split a comma-separated CSS selector list while respecting quotes,
 * parentheses (e.g. `:is(a, b)`), and attribute brackets (`[data-x="a,b"]`).
 */
export function splitSelectorList(input: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === "(") {
      parenDepth++;
      current += ch;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
    } else if (ch === "[") {
      bracketDepth++;
      current += ch;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) result.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) result.push(tail);
  return result;
}

function normalizeTargetEntry(entry: unknown, index: number, onError: (msg: string) => never): RedlineTargetSpec {
  if (typeof entry === "string") {
    const selector = entry.trim();
    if (!selector) onError(`redline targets[${index}] 不能为空。`);
    return { selector };
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    onError(`redline targets[${index}] 必须是选择器字符串或对象。`);
  }
  const obj = entry as Record<string, unknown>;
  const selector = typeof obj.selector === "string" ? obj.selector.trim() : "";
  if (!selector) onError(`redline targets[${index}].selector 必须是非空字符串。`);
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 64) : undefined;
  const color = typeof obj.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(obj.color.trim()) ? obj.color.trim() : undefined;
  let props: RedlinePropKey[] | undefined;
  if (Array.isArray(obj.props)) {
    props = obj.props
      .map(p => String(p).trim().toLowerCase() as RedlinePropKey)
      .filter(p => VALID_PROPS.has(p));
    if (!props.length) props = undefined;
  }
  return { selector, ...(label ? { label } : {}), ...(color ? { color } : {}), ...(props ? { props } : {}) };
}

function normalizeGapEntry(entry: unknown, index: number, onError: (msg: string) => never): RedlineGapSpec {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    onError(`redline gaps[${index}] 必须是 { from, to } 对象。`);
  }
  const obj = entry as Record<string, unknown>;
  const from = typeof obj.from === "string" ? obj.from.trim() : "";
  const to = typeof obj.to === "string" ? obj.to.trim() : "";
  if (!from || !to) onError(`redline gaps[${index}] 需要非空的 from 和 to 选择器。`);
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 40) : undefined;
  return { from, to, ...(label ? { label } : {}) };
}

export function normalizeRedlineSpec(raw: unknown, onError: (msg: string) => never): RedlineSpec {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) onError("--redline 需要选择器列表或 JSON 规范。");
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed.replace(/^\uFEFF/, ""));
      } catch (err) {
        onError(`--redline JSON 语法无效：${err instanceof Error ? err.message : String(err)}`);
      }
      return normalizeRedlineSpec(parsed, onError);
    }
    const selectors = splitSelectorList(trimmed);
    if (!selectors.length) onError("--redline 需要至少一个有效选择器。");
    if (selectors.length > MAX_TARGETS) onError(`--redline 最多支持 ${MAX_TARGETS} 个目标。`);
    return {
      targets: selectors.map(selector => ({ selector })),
      autoGaps: selectors.length >= 2
    };
  }
  if (Array.isArray(raw)) {
    if (!raw.length || raw.length > MAX_TARGETS) {
      onError(`redline targets 数量必须在 1–${MAX_TARGETS} 之间。`);
    }
    const targets = raw.map((item, i) => normalizeTargetEntry(item, i, onError));
    return { targets, autoGaps: targets.length >= 2 };
  }
  if (!raw || typeof raw !== "object") {
    onError("redline 规范必须是选择器字符串、数组或 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  const rawTargets = Array.isArray(obj.targets)
    ? obj.targets
    : Array.isArray(obj.selectors)
      ? obj.selectors
      : typeof obj.selectors === "string"
        ? splitSelectorList(obj.selectors)
        : undefined;
  if (!rawTargets || !rawTargets.length || rawTargets.length > MAX_TARGETS) {
    onError(`redline.targets 必须是长度 1–${MAX_TARGETS} 的数组。`);
  }
  const targets = rawTargets.map((item, i) => normalizeTargetEntry(item, i, onError));
  let gaps: RedlineGapSpec[] | undefined;
  if (Array.isArray(obj.gaps)) {
    if (obj.gaps.length > MAX_GAPS) onError(`redline.gaps 最多支持 ${MAX_GAPS} 项。`);
    gaps = obj.gaps.map((g, i) => normalizeGapEntry(g, i, onError));
  }
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim().slice(0, 120) : undefined;
  const container = typeof obj.container === "string" && obj.container.trim() ? obj.container.trim() : undefined;
  const contextPadding = obj.contextPadding !== undefined ? parseContextPadding(obj.contextPadding, onError) : undefined;
  const autoGaps = typeof obj.autoGaps === "boolean" ? obj.autoGaps : (!gaps && targets.length >= 2);
  return {
    ...(title ? { title } : {}),
    ...(container ? { container } : {}),
    ...(contextPadding !== undefined ? { contextPadding } : {}),
    targets,
    ...(gaps ? { gaps } : {}),
    autoGaps
  };
}

export function loadRedlineSpecFromInputs(
  inputs: {
    redlineArgs?: string[];
    specFile?: string;
    inlineSpec?: unknown;
    container?: string;
    contextPadding?: number;
    title?: string;
    cwd?: string;
  },
  onError: (msg: string) => never
): RedlineSpec | undefined {
  const { redlineArgs = [], specFile, inlineSpec, container, contextPadding, title, cwd = process.cwd() } = inputs;
  if (!redlineArgs.length && !specFile && inlineSpec === undefined) return undefined;

  let base: RedlineSpec;
  if (specFile) {
    let text: string;
    try {
      text = readFileSync(path.resolve(cwd, specFile), "utf8");
    } catch (err) {
      onError(`无法读取 redline 规范文件 ${specFile}：${err instanceof Error ? err.message : String(err)}`);
    }
    base = normalizeRedlineSpec(text, onError);
  } else if (inlineSpec !== undefined) {
    base = normalizeRedlineSpec(inlineSpec, onError);
  } else if (redlineArgs.length === 1) {
    base = normalizeRedlineSpec(redlineArgs[0], onError);
  } else {
    const mergedTargets: RedlineTargetSpec[] = [];
    for (const item of redlineArgs) {
      const part = normalizeRedlineSpec(item, onError);
      mergedTargets.push(...part.targets);
    }
    if (mergedTargets.length > MAX_TARGETS) {
      onError(`--redline 最多支持 ${MAX_TARGETS} 个目标。`);
    }
    base = { targets: mergedTargets, autoGaps: mergedTargets.length >= 2 };
  }

  return {
    ...base,
    ...(container ? { container } : {}),
    ...(contextPadding !== undefined ? { contextPadding } : {}),
    ...(title ? { title } : {})
  };
}

/**
 * Pure non-overlapping callout placement helper (mirrored inside the browser
 * runtime and directly unit-testable in Node).
 */
export function rectsOverlap(a: RedlineRect, b: RedlineRect, margin = 4): boolean {
  return !(
    a.x + a.width + margin <= b.x ||
    b.x + b.width + margin <= a.x ||
    a.y + a.height + margin <= b.y ||
    b.y + b.height + margin <= a.y
  );
}

export function placeCalloutRect(
  target: RedlineRect,
  pillWidth: number,
  pillHeight: number,
  occupied: RedlineRect[],
  bounds: RedlineRect
): PlacementCandidate {
  const gap = 14;
  const cx = target.x + target.width / 2;
  const cy = target.y + target.height / 2;
  const rawPositions: Array<{ x: number; y: number; ax: number; ay: number }> = [
    { x: target.x, y: target.y - pillHeight - gap, ax: cx, ay: target.y },
    { x: target.x + target.width - pillWidth, y: target.y - pillHeight - gap, ax: cx, ay: target.y },
    { x: target.x + target.width + gap, y: target.y, ax: target.x + target.width, ay: cy },
    { x: target.x + target.width + gap, y: cy - pillHeight / 2, ax: target.x + target.width, ay: cy },
    { x: target.x, y: target.y + target.height + gap, ax: cx, ay: target.y + target.height },
    { x: target.x + target.width - pillWidth, y: target.y + target.height + gap, ax: cx, ay: target.y + target.height },
    { x: target.x - pillWidth - gap, y: target.y, ax: target.x, ay: cy },
    { x: target.x - pillWidth - gap, y: cy - pillHeight / 2, ax: target.x, ay: cy }
  ];

  // Expand with nudged rings in case close targets crowd the first ring.
  const candidates: Array<{ x: number; y: number; ax: number; ay: number }> = [];
  for (const ring of [0, 1, 2, 3]) {
    const offset = ring * (pillHeight + 10);
    for (const pos of rawPositions) {
      if (ring === 0) {
        candidates.push(pos);
      } else {
        candidates.push({ x: pos.x, y: pos.y - offset, ax: pos.ax, ay: pos.ay });
        candidates.push({ x: pos.x, y: pos.y + offset, ax: pos.ax, ay: pos.ay });
        candidates.push({ x: pos.x + offset, y: pos.y, ax: pos.ax, ay: pos.ay });
        candidates.push({ x: pos.x - offset, y: pos.y, ax: pos.ax, ay: pos.ay });
      }
    }
  }

  const clampX = (x: number) => Math.max(bounds.x + 6, Math.min(bounds.x + bounds.width - pillWidth - 6, x));
  const clampY = (y: number) => Math.max(bounds.y + 6, Math.min(bounds.y + bounds.height - pillHeight - 6, y));

  let best: { cand: PlacementCandidate; score: number } | undefined;
  for (const pos of candidates) {
    const x = clampX(pos.x);
    const y = clampY(pos.y);
    const rect: RedlineRect = { x, y, width: pillWidth, height: pillHeight };
    let overlapCount = 0;
    let overlapArea = 0;
    for (const occ of occupied) {
      if (rectsOverlap(rect, occ, 4)) {
        overlapCount++;
        const ox = Math.max(0, Math.min(rect.x + rect.width, occ.x + occ.width) - Math.max(rect.x, occ.x));
        const oy = Math.max(0, Math.min(rect.y + rect.height, occ.y + occ.height) - Math.max(rect.y, occ.y));
        overlapArea += ox * oy;
      }
    }
    const pillCx = x + pillWidth / 2;
    const pillCy = y + pillHeight / 2;
    const dist = Math.hypot(pillCx - pos.ax, pillCy - pos.ay);
    const score = overlapCount * 1_000_000 + overlapArea * 100 + dist;
    const pillAnchorX = Math.max(x, Math.min(x + pillWidth, pos.ax));
    const pillAnchorY = Math.max(y, Math.min(y + pillHeight, pos.ay));
    const cand: PlacementCandidate = {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(pillWidth),
      height: Math.round(pillHeight),
      anchorX: Math.round(pos.ax),
      anchorY: Math.round(pos.ay),
      pillAnchorX: Math.round(pillAnchorX),
      pillAnchorY: Math.round(pillAnchorY)
    };
    if (!best || score < best.score) {
      best = { cand, score };
      if (overlapCount === 0 && dist < 240) break;
    }
  }
  return best!.cand;
}

/**
 * Compute clip rect (in viewport coordinates by default, or document coords when
 * `fullPage` is true) expanded by `contextPadding` and clamped to bounds.
 */
export function computePaddedClip(
  targetRect: RedlineRect,
  contextPadding: number,
  bounds: { width: number; height: number }
): RedlineRect {
  const pad = Math.max(0, Math.round(contextPadding));
  const x = Math.max(0, Math.floor(targetRect.x - pad));
  const y = Math.max(0, Math.floor(targetRect.y - pad));
  const right = Math.min(Math.max(1, Math.floor(bounds.width)), Math.ceil(targetRect.x + targetRect.width + pad));
  const bottom = Math.min(Math.max(1, Math.floor(bounds.height)), Math.ceil(targetRect.y + targetRect.height + pad));
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y)
  };
}

/**
 * Builds a self-contained browser JS expression that:
 * 1. Resolves target selectors (and optional container selector), scrolling the
 *    container / first target into view when requested.
 * 2. Reads real live DOM `getBoundingClientRect()` & `getComputedStyle()`.
 * 3. Injects a CSP-safe Shadow DOM + `adoptedStyleSheets` Figma Dev Mode style
 *    redline overlay (dashed bounding boxes, dimension ticks, gap arrows, and
 *    collision-free callout pills with leader lines).
 * 4. Returns structured measurements + suggested crop clip rect.
 */
export function buildRedlineInjectScript(
  overlayId: string,
  spec: RedlineSpec,
  options: { fullPage?: boolean; scrollIntoView?: boolean; fallbackContainer?: string; explicitContextPadding?: number } = {}
): string {
  const payload = JSON.stringify({
    overlayId,
    spec,
    palette: REDLINE_PALETTE,
    fullPage: Boolean(options.fullPage),
    scrollIntoView: options.scrollIntoView !== false,
    fallbackContainer: options.fallbackContainer || "",
    explicitContextPadding: options.explicitContextPadding
  });

  return `(() => {
    const cfg = ${payload};
    const existing = document.getElementById(cfg.overlayId);
    if (existing) existing.remove();

    const containerSel = (cfg.spec.container || cfg.fallbackContainer || "").trim();
    const resolveOne = (sel) => {
      try { return document.querySelector(sel); } catch { return null; }
    };

    let containerEl = containerSel ? resolveOne(containerSel) : null;
    if (cfg.scrollIntoView) {
      const anchorEl = containerEl || (cfg.spec.targets[0] ? resolveOne(cfg.spec.targets[0].selector) : null);
      if (anchorEl && typeof anchorEl.scrollIntoView === "function") {
        anchorEl.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      }
    }

    const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;
    const docW = Math.max(vw, document.documentElement.scrollWidth || vw);
    const docH = Math.max(vh, document.documentElement.scrollHeight || vh);
    const ox = cfg.fullPage ? scrollX : 0;
    const oy = cfg.fullPage ? scrollY : 0;
    const canvasW = cfg.fullPage ? docW : vw;
    const canvasH = cfg.fullPage ? docH : vh;

    const toHex = (cssColor) => {
      if (!cssColor || cssColor === "transparent" || cssColor === "rgba(0, 0, 0, 0)") return "transparent";
      const m = /^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)$/i.exec(cssColor.trim());
      if (!m) return cssColor.trim();
      const hex = (n) => Number(n).toString(16).padStart(2, "0");
      const base = "#" + hex(m[1]) + hex(m[2]) + hex(m[3]);
      if (m[4] !== undefined && Number(m[4]) < 0.995) {
        return base + " " + Math.round(Number(m[4]) * 100) + "%";
      }
      return base;
    };

    const round1 = (n) => Math.round(n * 10) / 10;
    const fmtPx = (v) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? (Math.round(n * 10) / 10) + "px" : String(v || "");
    };
    const summarizePadding = (cs) => {
      const t = Math.round(parseFloat(cs.paddingTop) || 0);
      const r = Math.round(parseFloat(cs.paddingRight) || 0);
      const b = Math.round(parseFloat(cs.paddingBottom) || 0);
      const l = Math.round(parseFloat(cs.paddingLeft) || 0);
      if (t === 0 && r === 0 && b === 0 && l === 0) return "0";
      if (t === b && l === r) return t === l ? t + "px" : t + " " + r + "px";
      return t + " " + r + " " + b + " " + l + "px";
    };
    const summarizeMargin = (cs) => {
      const t = Math.round(parseFloat(cs.marginTop) || 0);
      const r = Math.round(parseFloat(cs.marginRight) || 0);
      const b = Math.round(parseFloat(cs.marginBottom) || 0);
      const l = Math.round(parseFloat(cs.marginLeft) || 0);
      if (t === 0 && r === 0 && b === 0 && l === 0) return "0";
      if (t === b && l === r) return t === l ? t + "px" : t + " " + r + "px";
      return t + " " + r + " " + b + " " + l + "px";
    };
    const summarizeBorder = (cs) => {
      const w = parseFloat(cs.borderTopWidth) || 0;
      const style = cs.borderTopStyle || "none";
      if (w <= 0 || style === "none") return "none";
      return round1(w) + "px " + style + " " + toHex(cs.borderTopColor);
    };
    const primaryFont = (ff) => String(ff || "").split(",")[0].replace(/["']/g, "").trim();

    const missingSelectors = [];
    const items = [];
    const selectorToIndex = new Map();

    cfg.spec.targets.forEach((t, idx) => {
      const el = resolveOne(t.selector);
      if (!el) {
        missingSelectors.push(t.selector);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) {
        missingSelectors.push(t.selector);
        return;
      }
      const cs = window.getComputedStyle(el);
      const color = t.color || cfg.palette[items.length % cfg.palette.length];
      const fallbackLabel = t.label || (t.selector.length <= 28 ? t.selector : el.tagName.toLowerCase() + "#" + (items.length + 1));
      const rect = {
        x: round1(r.left + ox),
        y: round1(r.top + oy),
        width: round1(r.width),
        height: round1(r.height)
      };
      const styles = {
        fontFamily: primaryFont(cs.fontFamily),
        fontSize: fmtPx(cs.fontSize),
        fontWeight: String(cs.fontWeight || "400"),
        lineHeight: cs.lineHeight === "normal" ? "normal" : fmtPx(cs.lineHeight),
        color: toHex(cs.color),
        backgroundColor: toHex(cs.backgroundColor),
        borderRadius: cs.borderRadius === "0px" ? "0" : cs.borderRadius,
        border: summarizeBorder(cs),
        padding: summarizePadding(cs),
        margin: summarizeMargin(cs)
      };
      const itemIndex = items.length;
      selectorToIndex.set(t.selector, itemIndex);
      items.push({
        index: itemIndex,
        selector: t.selector,
        label: fallbackLabel,
        tag: el.tagName.toLowerCase(),
        color,
        props: Array.isArray(t.props) ? t.props : null,
        rect,
        styles
      });
    });

    const containerRect = containerEl ? (() => {
      const r = containerEl.getBoundingClientRect();
      return (r.width > 0 || r.height > 0) ? { x: round1(r.left + ox), y: round1(r.top + oy), width: round1(r.width), height: round1(r.height) } : undefined;
    })() : undefined;

    // Build gap list (explicit or auto-adjacent pairs).
    const rawGapPairs = [];
    if (Array.isArray(cfg.spec.gaps) && cfg.spec.gaps.length) {
      for (const g of cfg.spec.gaps) {
        let fi = selectorToIndex.get(g.from);
        let ti = selectorToIndex.get(g.to);
        if (fi === undefined) {
          const el = resolveOne(g.from);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              fi = items.length;
              items.push({ index: fi, selector: g.from, label: g.from.slice(0, 28), tag: el.tagName.toLowerCase(), color: cfg.palette[fi % cfg.palette.length], props: null, rect: { x: round1(r.left + ox), y: round1(r.top + oy), width: round1(r.width), height: round1(r.height) }, styles: { fontFamily: "", fontSize: "", fontWeight: "", lineHeight: "", color: "", backgroundColor: "transparent", borderRadius: "0", border: "none", padding: "0", margin: "0" }, silent: true });
              selectorToIndex.set(g.from, fi);
            }
          }
        }
        if (ti === undefined) {
          const el = resolveOne(g.to);
          if (el) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              ti = items.length;
              items.push({ index: ti, selector: g.to, label: g.to.slice(0, 28), tag: el.tagName.toLowerCase(), color: cfg.palette[ti % cfg.palette.length], props: null, rect: { x: round1(r.left + ox), y: round1(r.top + oy), width: round1(r.width), height: round1(r.height) }, styles: { fontFamily: "", fontSize: "", fontWeight: "", lineHeight: "", color: "", backgroundColor: "transparent", borderRadius: "0", border: "none", padding: "0", margin: "0" }, silent: true });
              selectorToIndex.set(g.to, ti);
            }
          }
        }
        if (fi !== undefined && ti !== undefined && fi !== ti) {
          rawGapPairs.push({ fromIndex: fi, toIndex: ti, label: g.label });
        }
      }
    } else if (cfg.spec.autoGaps && items.length >= 2) {
      for (let i = 0; i < items.length - 1; i++) {
        rawGapPairs.push({ fromIndex: i, toIndex: i + 1 });
      }
    }

    const gaps = [];
    const gapGeoms = [];
    for (const pair of rawGapPairs) {
      const a = items[pair.fromIndex];
      const b = items[pair.toIndex];
      const ax1 = a.rect.x, ay1 = a.rect.y, ax2 = a.rect.x + a.rect.width, ay2 = a.rect.y + a.rect.height;
      const bx1 = b.rect.x, by1 = b.rect.y, bx2 = b.rect.x + b.rect.width, by2 = b.rect.y + b.rect.height;

      const hOverlapStart = Math.max(ax1, bx1);
      const hOverlapEnd = Math.min(ax2, bx2);
      const vOverlapStart = Math.max(ay1, by1);
      const vOverlapEnd = Math.min(ay2, by2);

      let axis = "diagonal";
      let distancePx = 0;
      let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
      if (by1 >= ay2 - 0.5) {
        axis = "vertical";
        distancePx = Math.max(0, round1(by1 - ay2));
        const mx = hOverlapEnd > hOverlapStart ? (hOverlapStart + hOverlapEnd) / 2 : (ax1 + ax2 + bx1 + bx2) / 4;
        x1 = mx; y1 = ay2; x2 = mx; y2 = by1;
      } else if (ay1 >= by2 - 0.5) {
        axis = "vertical";
        distancePx = Math.max(0, round1(ay1 - by2));
        const mx = hOverlapEnd > hOverlapStart ? (hOverlapStart + hOverlapEnd) / 2 : (ax1 + ax2 + bx1 + bx2) / 4;
        x1 = mx; y1 = by2; x2 = mx; y2 = ay1;
      } else if (bx1 >= ax2 - 0.5) {
        axis = "horizontal";
        distancePx = Math.max(0, round1(bx1 - ax2));
        const my = vOverlapEnd > vOverlapStart ? (vOverlapStart + vOverlapEnd) / 2 : (ay1 + ay2 + by1 + by2) / 4;
        x1 = ax2; y1 = my; x2 = bx1; y2 = my;
      } else if (ax1 >= bx2 - 0.5) {
        axis = "horizontal";
        distancePx = Math.max(0, round1(ax1 - bx2));
        const my = vOverlapEnd > vOverlapStart ? (vOverlapStart + vOverlapEnd) / 2 : (ay1 + ay2 + by1 + by2) / 4;
        x1 = bx2; y1 = my; x2 = ax1; y2 = my;
      } else {
        axis = "diagonal";
        const acx = (ax1 + ax2) / 2, acy = (ay1 + ay2) / 2;
        const bcx = (bx1 + bx2) / 2, bcy = (by1 + by2) / 2;
        distancePx = round1(Math.hypot(bcx - acx, bcy - acy));
        x1 = acx; y1 = acy; x2 = bcx; y2 = bcy;
      }
      if (distancePx > 0.5) {
        const text = pair.label ? pair.label + " " + Math.round(distancePx) + "px" : Math.round(distancePx) + "px";
        gaps.push({ fromIndex: pair.fromIndex, toIndex: pair.toIndex, fromLabel: a.label, toLabel: b.label, axis, distancePx, label: text });
        gapGeoms.push({ x1, y1, x2, y2, label: text, axis });
      }
    }

    // Create Shadow DOM overlay host (100% CSP-safe via adoptedStyleSheets).
    const host = document.createElement("div");
    host.id = cfg.overlayId;
    host.dataset.profilepilotOverlay = "redline";
    const shadow = host.attachShadow({ mode: "open" });

    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "pp-rl-svg");
    svg.setAttribute("width", String(canvasW));
    svg.setAttribute("height", String(canvasH));
    svg.setAttribute("viewBox", "0 0 " + canvasW + " " + canvasH);

    const addSvg = (tag, attrs, parent = svg) => {
      const el = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      parent.appendChild(el);
      return el;
    };

    const occupied = [];
    for (const item of items) {
      occupied.push({ x: item.rect.x, y: item.rect.y, width: item.rect.width, height: item.rect.height });
    }

    const rules = [
      ":host { position: " + (cfg.fullPage ? "absolute" : "fixed") + " !important; left: 0 !important; top: 0 !important; width: " + canvasW + "px !important; height: " + canvasH + "px !important; z-index: 2147483647 !important; pointer-events: none !important; overflow: visible !important; }",
      ".pp-rl-svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }",
      ".pp-rl-banner { position: absolute; left: 12px; top: 12px; background: rgba(15,23,42,0.92); color: #f8fafc; border: 1px solid rgba(244,63,94,0.65); border-radius: 7px; padding: 5px 10px; font: 600 12px/1.3 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; box-shadow: 0 4px 14px rgba(2,6,23,0.35); white-space: nowrap; }",
      ".pp-rl-pill { position: absolute; background: rgba(15,23,42,0.94); color: #f8fafc; border-radius: 6px; padding: 6px 8px; font: 500 11px/1.35 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; box-shadow: 0 6px 18px rgba(2,6,23,0.38); white-space: nowrap; box-sizing: border-box; }",
      ".pp-rl-pill-head { font-weight: 700; display: flex; align-items: center; gap: 6px; }",
      ".pp-rl-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; flex: none; }",
      ".pp-rl-pill-sub { color: #cbd5e1; margin-top: 2px; }",
      ".pp-rl-gap-pill { position: absolute; background: #0f172a; color: #38bdf8; border: 1px solid #0284c7; border-radius: 999px; padding: 1px 6px; font: 700 10px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; box-shadow: 0 2px 8px rgba(2,6,23,0.35); white-space: nowrap; transform: translate(-50%, -50%); }"
    ];

    if (cfg.spec.title) {
      const banner = document.createElement("div");
      banner.className = "pp-rl-banner";
      banner.textContent = "REDLINE · " + cfg.spec.title;
      shadow.appendChild(banner);
      occupied.push({ x: 10, y: 10, width: Math.min(460, cfg.spec.title.length * 8 + 90), height: 30 });
    }

    // Subtle container outline if specified.
    if (containerRect) {
      addSvg("rect", {
        x: containerRect.x,
        y: containerRect.y,
        width: containerRect.width,
        height: containerRect.height,
        fill: "none",
        stroke: "#64748b",
        "stroke-width": 1,
        "stroke-dasharray": "6 4",
        opacity: 0.75
      });
    }

    // Draw target dashed boxes + subtle tint + corner ticks.
    for (const item of items) {
      if (item.silent) continue;
      const r = item.rect;
      addSvg("rect", {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        fill: item.color,
        "fill-opacity": 0.08,
        stroke: item.color,
        "stroke-width": 1.5,
        "stroke-dasharray": "5 3"
      });
      // Corner crosshair ticks
      const tick = 5;
      const corners = [
        [r.x, r.y, 1, 1],
        [r.x + r.width, r.y, -1, 1],
        [r.x, r.y + r.height, 1, -1],
        [r.x + r.width, r.y + r.height, -1, -1]
      ];
      for (const [cx, cy, dx, dy] of corners) {
        addSvg("line", { x1: cx, y1: cy, x2: cx + dx * tick, y2: cy, stroke: item.color, "stroke-width": 2 });
        addSvg("line", { x1: cx, y1: cy, x2: cx, y2: cy + dy * tick, stroke: item.color, "stroke-width": 2 });
      }
    }

    // Draw gap arrows + gap pills.
    for (let gi = 0; gi < gapGeoms.length; gi++) {
      const g = gapGeoms[gi];
      addSvg("line", {
        x1: g.x1, y1: g.y1, x2: g.x2, y2: g.y2,
        stroke: "#0284c7", "stroke-width": 1.5, "stroke-dasharray": "3 2"
      });
      // End caps
      if (g.axis === "vertical") {
        addSvg("line", { x1: g.x1 - 5, y1: g.y1, x2: g.x1 + 5, y2: g.y1, stroke: "#0284c7", "stroke-width": 1.5 });
        addSvg("line", { x1: g.x2 - 5, y1: g.y2, x2: g.x2 + 5, y2: g.y2, stroke: "#0284c7", "stroke-width": 1.5 });
      } else if (g.axis === "horizontal") {
        addSvg("line", { x1: g.x1, y1: g.y1 - 5, x2: g.x1, y2: g.y1 + 5, stroke: "#0284c7", "stroke-width": 1.5 });
        addSvg("line", { x1: g.x2, y1: g.y2 - 5, x2: g.x2, y2: g.y2 + 5, stroke: "#0284c7", "stroke-width": 1.5 });
      }
      const mx = Math.round((g.x1 + g.x2) / 2);
      const my = Math.round((g.y1 + g.y2) / 2);
      rules.push(".pp-rl-gp" + gi + " { left: " + mx + "px; top: " + my + "px; }");
      const gp = document.createElement("div");
      gp.className = "pp-rl-gap-pill pp-rl-gp" + gi;
      gp.textContent = g.label;
      shadow.appendChild(gp);
      occupied.push({ x: mx - 24, y: my - 10, width: 48, height: 20 });
    }

    const bounds = { x: 0, y: 0, width: canvasW, height: canvasH };
    const overlaps = (a, b, m = 4) => !(a.x + a.width + m <= b.x || b.x + b.width + m <= a.x || a.y + a.height + m <= b.y || b.y + b.height + m <= a.y);

    const placePill = (target, pw, ph) => {
      const gap = 14;
      const cx = target.x + target.width / 2;
      const cy = target.y + target.height / 2;
      const base = [
        { x: target.x, y: target.y - ph - gap, ax: cx, ay: target.y },
        { x: target.x + target.width - pw, y: target.y - ph - gap, ax: cx, ay: target.y },
        { x: target.x + target.width + gap, y: target.y, ax: target.x + target.width, ay: cy },
        { x: target.x + target.width + gap, y: cy - ph / 2, ax: target.x + target.width, ay: cy },
        { x: target.x, y: target.y + target.height + gap, ax: cx, ay: target.y + target.height },
        { x: target.x + target.width - pw, y: target.y + target.height + gap, ax: cx, ay: target.y + target.height },
        { x: target.x - pw - gap, y: target.y, ax: target.x, ay: cy },
        { x: target.x - pw - gap, y: cy - ph / 2, ax: target.x, ay: cy }
      ];
      const cands = [];
      for (const ring of [0, 1, 2, 3]) {
        const off = ring * (ph + 10);
        for (const p of base) {
          if (ring === 0) cands.push(p);
          else {
            cands.push({ x: p.x, y: p.y - off, ax: p.ax, ay: p.ay });
            cands.push({ x: p.x, y: p.y + off, ax: p.ax, ay: p.ay });
            cands.push({ x: p.x + off, y: p.y, ax: p.ax, ay: p.ay });
            cands.push({ x: p.x - off, y: p.y, ax: p.ax, ay: p.ay });
          }
        }
      }
      const clampX = (x) => Math.max(6, Math.min(bounds.width - pw - 6, x));
      const clampY = (y) => Math.max(6, Math.min(bounds.height - ph - 6, y));
      let best = null;
      for (const p of cands) {
        const x = clampX(p.x);
        const y = clampY(p.y);
        const rect = { x, y, width: pw, height: ph };
        let cnt = 0, area = 0;
        for (const occ of occupied) {
          if (overlaps(rect, occ, 4)) {
            cnt++;
            const ox2 = Math.max(0, Math.min(rect.x + rect.width, occ.x + occ.width) - Math.max(rect.x, occ.x));
            const oy2 = Math.max(0, Math.min(rect.y + rect.height, occ.y + occ.height) - Math.max(rect.y, occ.y));
            area += ox2 * oy2;
          }
        }
        const dist = Math.hypot(x + pw / 2 - p.ax, y + ph / 2 - p.ay);
        const score = cnt * 1000000 + area * 100 + dist;
        if (!best || score < best.score) {
          best = {
            score,
            x: Math.round(x),
            y: Math.round(y),
            width: Math.round(pw),
            height: Math.round(ph),
            ax: Math.round(p.ax),
            ay: Math.round(p.ay),
            px: Math.round(Math.max(x, Math.min(x + pw, p.ax))),
            py: Math.round(Math.max(y, Math.min(y + ph, p.ay)))
          };
          if (cnt === 0 && dist < 240) break;
        }
      }
      return best;
    };

    const measurements = [];
    let unionMinX = Infinity, unionMinY = Infinity, unionMaxX = -Infinity, unionMaxY = -Infinity;
    const expandUnion = (r) => {
      unionMinX = Math.min(unionMinX, r.x);
      unionMinY = Math.min(unionMinY, r.y);
      unionMaxX = Math.max(unionMaxX, r.x + r.width);
      unionMaxY = Math.max(unionMaxY, r.y + r.height);
    };

    for (const item of items) {
      if (item.silent) continue;
      expandUnion(item.rect);
      const want = (k) => !item.props || item.props.includes(k);
      const headText = "#" + (item.index + 1) + " " + item.label + " · " + Math.round(item.rect.width) + "×" + Math.round(item.rect.height) + "px";
      const line2Parts = [];
      if (want("font")) line2Parts.push(item.styles.fontSize + "/" + item.styles.fontWeight + " lh:" + item.styles.lineHeight);
      if (want("color") && item.styles.color) line2Parts.push(item.styles.color);
      const line3Parts = [];
      if (want("radius") && item.styles.borderRadius && item.styles.borderRadius !== "0") line3Parts.push("r:" + item.styles.borderRadius);
      if (want("bg") && item.styles.backgroundColor && item.styles.backgroundColor !== "transparent") line3Parts.push("bg:" + item.styles.backgroundColor);
      if (want("border") && item.styles.border && item.styles.border !== "none") line3Parts.push("bd:" + item.styles.border);
      if (want("padding") && item.styles.padding && item.styles.padding !== "0") line3Parts.push("pad:" + item.styles.padding);
      if (want("margin") && item.styles.margin && item.styles.margin !== "0") line3Parts.push("m:" + item.styles.margin);

      const lines = [headText];
      if (line2Parts.length) lines.push(line2Parts.join(" · "));
      if (line3Parts.length) lines.push(line3Parts.join(" · "));
      const maxChars = Math.max(...lines.map(l => l.length));
      const estW = Math.min(480, Math.max(140, Math.round(maxChars * 7.1 + 28)));
      const estH = Math.round(lines.length * 16 + 14);

      const placed = placePill(item.rect, estW, estH);
      occupied.push({ x: placed.x, y: placed.y, width: placed.width, height: placed.height });
      expandUnion({ x: placed.x, y: placed.y, width: placed.width, height: placed.height });

      // Leader line + anchor dot
      addSvg("line", {
        x1: placed.ax, y1: placed.ay, x2: placed.px, y2: placed.py,
        stroke: item.color, "stroke-width": 1.25, "stroke-dasharray": "3 2"
      });
      addSvg("circle", { cx: placed.ax, cy: placed.ay, r: 3, fill: item.color, stroke: "#ffffff", "stroke-width": 1 });

      const cls = "pp-rl-p" + item.index;
      const dotCls = "pp-rl-d" + item.index;
      rules.push("." + cls + " { left: " + placed.x + "px; top: " + placed.y + "px; border: 1px solid " + item.color + "; }");
      rules.push("." + dotCls + " { background: " + item.color + "; }");

      const pill = document.createElement("div");
      pill.className = "pp-rl-pill " + cls;
      const head = document.createElement("div");
      head.className = "pp-rl-pill-head";
      const dot = document.createElement("span");
      dot.className = "pp-rl-dot " + dotCls;
      head.appendChild(dot);
      head.appendChild(document.createTextNode(headText));
      pill.appendChild(head);
      for (let li = 1; li < lines.length; li++) {
        const sub = document.createElement("div");
        sub.className = "pp-rl-pill-sub";
        sub.textContent = lines[li];
        pill.appendChild(sub);
      }
      shadow.appendChild(pill);

      measurements.push({
        index: item.index,
        selector: item.selector,
        label: item.label,
        tag: item.tag,
        color: item.color,
        rect: item.rect,
        styles: item.styles,
        callout: { x: placed.x, y: placed.y, width: placed.width, height: placed.height }
      });
    }

    shadow.insertBefore(svg, shadow.firstChild);
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rules.join("\\n"));
    shadow.adoptedStyleSheets = [sheet];
    (document.body || document.documentElement).appendChild(host);

    // Measure actual rendered pill bounds after layout so suggestedClip never clips wide pills.
    shadow.querySelectorAll(".pp-rl-pill").forEach((el) => {
      const pr = el.getBoundingClientRect();
      if (pr.width > 0 && pr.height > 0) {
        expandUnion({ x: pr.left + ox, y: pr.top + oy, width: pr.width, height: pr.height });
      }
    });

    // Compute suggested crop clip when container or explicit contextPadding is set.
    let suggestedClip;
    const baseClipRect = containerRect || (Number.isFinite(unionMinX)
      ? { x: unionMinX, y: unionMinY, width: Math.max(1, unionMaxX - unionMinX), height: Math.max(1, unionMaxY - unionMinY) }
      : undefined);
    const hasContainer = Boolean(containerRect);
    const hasExplicitPad = typeof cfg.explicitContextPadding === "number" || typeof cfg.spec.contextPadding === "number";
    if (baseClipRect && (hasContainer || hasExplicitPad)) {
      const pad = typeof cfg.explicitContextPadding === "number"
        ? cfg.explicitContextPadding
        : typeof cfg.spec.contextPadding === "number"
          ? cfg.spec.contextPadding
          : 56;
      const merged = containerRect && Number.isFinite(unionMinX)
        ? {
            x: Math.min(containerRect.x, unionMinX),
            y: Math.min(containerRect.y, unionMinY),
            width: Math.max(containerRect.x + containerRect.width, unionMaxX) - Math.min(containerRect.x, unionMinX),
            height: Math.max(containerRect.y + containerRect.height, unionMaxY) - Math.min(containerRect.y, unionMinY)
          }
        : baseClipRect;
      const cx1 = Math.max(0, Math.floor(merged.x - pad));
      const cy1 = Math.max(0, Math.floor(merged.y - pad));
      const cx2 = Math.min(canvasW, Math.ceil(merged.x + merged.width + pad));
      const cy2 = Math.min(canvasH, Math.ceil(merged.y + merged.height + pad));
      suggestedClip = { x: cx1, y: cy1, width: Math.max(1, cx2 - cx1), height: Math.max(1, cy2 - cy1) };
    }

    return {
      overlayId: cfg.overlayId,
      targetCount: measurements.length,
      missingSelectors,
      measurements,
      gaps,
      viewport: { width: vw, height: vh, scrollX, scrollY, scrollWidth: docW, scrollHeight: docH },
      ...(containerRect ? { containerRect } : {}),
      ...(suggestedClip ? { suggestedClip } : {})
    };
  })()`;
}

export function buildRedlineCleanupScript(overlayId: string): string {
  return `(() => { const el = document.getElementById(${JSON.stringify(overlayId)}); if (el) { el.remove(); return true; } return false; })()`;
}

/**
 * Helper script to measure a single element (for plain `--selector` / `--container`
 * crop screenshots without `--redline`) and scroll it into view first.
 */
export function buildElementCropRectScript(selector: string, options: { fullPage?: boolean; contextPadding?: number } = {}): string {
  const payload = JSON.stringify({
    selector,
    fullPage: Boolean(options.fullPage),
    contextPadding: options.contextPadding ?? 0
  });
  return `(() => {
    const cfg = ${payload};
    let el;
    try { el = document.querySelector(cfg.selector); } catch { return { error: "invalid_selector" }; }
    if (!el) return { error: "not_found" };
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return { error: "zero_size" };
    const scrollX = window.scrollX || document.documentElement.scrollLeft || 0;
    const scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 720;
    const docW = Math.max(vw, document.documentElement.scrollWidth || vw);
    const docH = Math.max(vh, document.documentElement.scrollHeight || vh);
    const ox = cfg.fullPage ? scrollX : 0;
    const oy = cfg.fullPage ? scrollY : 0;
    const maxW = cfg.fullPage ? docW : vw;
    const maxH = cfg.fullPage ? docH : vh;
    const pad = Math.max(0, Math.round(cfg.contextPadding || 0));
    const x1 = Math.max(0, Math.floor(r.left + ox - pad));
    const y1 = Math.max(0, Math.floor(r.top + oy - pad));
    const x2 = Math.min(maxW, Math.ceil(r.right + ox + pad));
    const y2 = Math.min(maxH, Math.ceil(r.bottom + oy + pad));
    return {
      rect: { x: Math.round(r.left + ox), y: Math.round(r.top + oy), width: Math.round(r.width), height: Math.round(r.height) },
      clip: { x: x1, y: y1, width: Math.max(1, x2 - x1), height: Math.max(1, y2 - y1) },
      viewport: { width: vw, height: vh, scrollX, scrollY }
    };
  })()`;
}
