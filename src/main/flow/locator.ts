import type {
  BrowserLocator,
  DesktopLocator,
  ElectronLocator,
  FlowLocator,
  FlowRoute,
  GpuiLocator,
  PhoneLocator,
  RemoteLocator
} from "./schema";

export interface ObservationElement {
  ref: string;
  elementId?: string;
  role?: string;
  name?: string;
  title?: string;
  text?: string;
  label?: string;
  value?: string;
  description?: string;
  subrole?: string;
  automationId?: string;
  processName?: string;
  windowTitle?: string;
  resourceId?: string;
  className?: string;
  packageName?: string;
  frameOrigin?: string;
  nearText?: string;
  pathHints?: string[];
  attributes?: Record<string, string>;
  semantics?: Record<string, string | number | boolean>;
  state?: Record<string, boolean>;
  actions?: string[];
  disabled?: boolean;
  visible?: boolean;
}

export interface FlowObservation {
  route: FlowRoute;
  version: string;
  at?: string;
  url?: string;
  title?: string;
  appId?: string;
  targetId?: string;
  processName?: string;
  windowTitle?: string;
  text?: string;
  elements: ObservationElement[];
  downloads?: Array<{ name?: string; path?: string; url?: string }>;
  alerts?: string[];
}

export interface LocatorCandidateScore {
  ref: string;
  score: number;
  matchedAnchors: string[];
  element: ObservationElement;
}

export type LocatorMatchResult =
  | {
      ok: true;
      ref: string;
      version: string;
      score: number;
      margin: number;
      matchedAnchors: string[];
      element: ObservationElement;
    }
  | {
      ok: false;
      code:
        | "FLOW_OBSERVATION_VERSION_REQUIRED"
        | "FLOW_BLIND_COORDINATES_FORBIDDEN"
        | "FLOW_LOCATOR_ROUTE_MISSING"
        | "FLOW_LOCATOR_NOT_FOUND"
        | "FLOW_LOCATOR_AMBIGUOUS";
      message: string;
      topCandidates: Array<{ ref: string; score: number; matchedAnchors: string[]; name?: string; role?: string }>;
    };

export interface LocateOptions {
  minScore?: number;
  minMargin?: number;
}

const DEFAULT_MIN_SCORE = 0.85;
const DEFAULT_MIN_MARGIN = 0.15;

const FORBIDDEN_COORD_KEYS = new Set([
  "x",
  "y",
  "toX",
  "toY",
  "clientX",
  "clientY",
  "pageX",
  "pageY",
  "screenX",
  "screenY",
  "coordinates"
]);

function normalizeText(value?: string): string {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function hasForbiddenCoords(locator: unknown): boolean {
  if (!locator || typeof locator !== "object") return false;
  for (const [k, v] of Object.entries(locator as Record<string, unknown>)) {
    if (FORBIDDEN_COORD_KEYS.has(k) && v !== undefined) return true;
    if (v && typeof v === "object" && !Array.isArray(v) && hasForbiddenCoords(v)) return true;
  }
  return false;
}

function scoreTextMatch(expected: string, actual?: string): number {
  if (!actual) return 0;
  const e = normalizeText(expected);
  const a = normalizeText(actual);
  if (!e || !a) return 0;
  if (a === e) return 1.0;
  if (a.includes(e) || e.includes(a)) {
    const ratio = Math.min(e.length, a.length) / Math.max(e.length, a.length);
    return 0.55 + 0.3 * ratio;
  }
  const eTokens = new Set(e.split(/[\s/_-]+/).filter(Boolean));
  const aTokens = new Set(a.split(/[\s/_-]+/).filter(Boolean));
  if (!eTokens.size || !aTokens.size) return 0;
  let overlap = 0;
  for (const token of eTokens) {
    if (aTokens.has(token)) overlap += 1;
  }
  return overlap > 0 ? 0.5 * (overlap / Math.max(eTokens.size, aTokens.size)) : 0;
}

function scoreCssHintMatch(cssHint: string, el: ObservationElement): number {
  const hint = cssHint.trim();
  if (!hint) return 0;
  const attrs = el.attributes || {};
  let checks = 0;
  let hits = 0;

  // Match #id
  const idMatch = /#([a-zA-Z0-9_-]+)/.exec(hint);
  if (idMatch) {
    checks += 1;
    if (attrs.id && normalizeText(attrs.id) === normalizeText(idMatch[1])) hits += 1;
  }

  // Match .class tokens
  const classMatches = [...hint.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(m => normalizeText(m[1]));
  if (classMatches.length > 0) {
    checks += 1;
    const actualClasses = new Set(
      String(attrs.class || el.className || "")
        .split(/\s+/)
        .map(normalizeText)
        .filter(Boolean)
    );
    const matchedClasses = classMatches.filter(c => actualClasses.has(c)).length;
    if (matchedClasses > 0) hits += matchedClasses / classMatches.length;
  }

  // Match [attr="val"] or [attr=val]
  const attrMatches = [...hint.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]/g)];
  for (const am of attrMatches) {
    checks += 1;
    const key = am[1];
    const expectedVal = am[2];
    const actualVal = attrs[key];
    if (actualVal !== undefined) {
      if (expectedVal === undefined || normalizeText(actualVal) === normalizeText(expectedVal)) {
        hits += 1;
      }
    }
  }

  // Match leading tag hint (e.g. button.primary, input#email)
  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(hint);
  if (tagMatch && checks === 0) {
    checks += 1;
    const tag = normalizeText(tagMatch[1]);
    const actualTag = normalizeText(attrs.tag || attrs.tagName || el.role);
    if (
      actualTag === tag ||
      (tag === "button" && actualTag === "button") ||
      (tag === "a" && actualTag === "link") ||
      (tag === "input" && (actualTag === "textbox" || actualTag === "checkbox" || actualTag === "radio"))
    ) {
      hits += 1;
    }
  }

  if (checks === 0) return 0;
  return hits / checks;
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function scoreBrowserElement(
  target: BrowserLocator,
  el: ObservationElement,
  obs: FlowObservation
): { score: number; matchedAnchors: string[] } {
  if (el.visible === false) return { score: 0, matchedAnchors: [] };

  // Hard cross-origin frame protection
  if (target.frameOrigin && el.frameOrigin && normalizeText(target.frameOrigin) !== normalizeText(el.frameOrigin)) {
    return { score: 0, matchedAnchors: [] };
  }

  let totalWeight = 0;
  let earned = 0;
  const matchedAnchors: string[] = [];

  if (target.role) {
    const w = 0.25;
    totalWeight += w;
    if (normalizeText(el.role) === normalizeText(target.role)) {
      earned += w;
      matchedAnchors.push(`role:${target.role}`);
    }
  }

  if (target.name) {
    const w = 0.4;
    totalWeight += w;
    const candidateName = el.name || el.label || el.attributes?.["aria-label"] || el.text;
    const sim = scoreTextMatch(target.name, candidateName);
    if (sim > 0) {
      earned += w * sim;
      if (sim >= 0.85) matchedAnchors.push(`name:${target.name}`);
      else matchedAnchors.push(`name~:${target.name}`);
    }
  }

  if (target.namePattern) {
    const w = 0.35;
    totalWeight += w;
    const candidateName = el.name || el.label || el.attributes?.["aria-label"] || el.text || "";
    try {
      if (new RegExp(target.namePattern, "i").test(candidateName)) {
        earned += w;
        matchedAnchors.push(`namePattern:${target.namePattern}`);
      }
    } catch {
      // invalid regex already caught in schema
    }
  }

  if (target.testid) {
    const w = 0.45;
    totalWeight += w;
    const actualTestId =
      el.attributes?.["data-testid"] || el.attributes?.["data-test"] || el.attributes?.["data-qa"];
    if (actualTestId !== undefined && normalizeText(actualTestId) === normalizeText(target.testid)) {
      earned += w;
      matchedAnchors.push(`testid:${target.testid}`);
    }
  }

  if (target.attributes) {
    for (const [attrKey, attrVal] of Object.entries(target.attributes)) {
      const isPrimary = ["data-testid", "data-test", "data-qa", "id", "name", "aria-label"].includes(attrKey.toLowerCase());
      const w = isPrimary ? 0.45 : 0.2;
      totalWeight += w;
      const actualVal = el.attributes?.[attrKey];
      if (actualVal !== undefined && normalizeText(actualVal) === normalizeText(attrVal)) {
        earned += w;
        matchedAnchors.push(`attr:${attrKey}`);
      } else if (attrKey === "href" && actualVal && actualVal.includes(attrVal)) {
        earned += w * 0.8;
        matchedAnchors.push(`attr~:${attrKey}`);
      }
    }
  }

  if (target.semantics) {
    for (const [semKey, semVal] of Object.entries(target.semantics)) {
      const w = 0.25;
      totalWeight += w;
      if (el.semantics && el.semantics[semKey] === semVal) {
        earned += w;
        matchedAnchors.push(`semantics:${semKey}`);
      }
    }
  }

  if (target.frameOrigin) {
    const w = 0.15;
    totalWeight += w;
    const actualOrigin = el.frameOrigin || (obs.url ? safeOrigin(obs.url) : undefined);
    if (actualOrigin && normalizeText(actualOrigin) === normalizeText(target.frameOrigin)) {
      earned += w;
      matchedAnchors.push("frameOrigin");
    }
  }

  if (target.nearText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.nearText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("nearText");
    }
  }

  if (target.anchorText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.anchorText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("anchorText");
    }
  }

  if (target.cssHint) {
    const w = 0.25;
    totalWeight += w;
    const sim = scoreCssHintMatch(target.cssHint, el);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("cssHint");
    }
  }

  if (target.pathHints?.length) {
    const w = 0.15;
    totalWeight += w;
    const actualHints = new Set((el.pathHints || []).map(normalizeText));
    const hits = target.pathHints.filter(h => actualHints.has(normalizeText(h))).length;
    if (hits > 0) {
      earned += w * (hits / target.pathHints.length);
      matchedAnchors.push("pathHints");
    }
  }

  if (totalWeight <= 0) return { score: 0, matchedAnchors: [] };
  return { score: Number((earned / totalWeight).toFixed(4)), matchedAnchors };
}

function scoreElectronElement(
  target: ElectronLocator,
  el: ObservationElement,
  obs: FlowObservation
): { score: number; matchedAnchors: string[] } {
  const actualApp = obs.appId || el.processName || obs.processName;
  if (target.appId && actualApp && normalizeText(target.appId) !== normalizeText(actualApp)) {
    const normTarget = normalizeText(target.appId).replace(/^local-app:/, "");
    const normActual = normalizeText(actualApp).replace(/^local-app:/, "");
    if (normTarget !== normActual) {
      return { score: 0, matchedAnchors: [] };
    }
  }
  return scoreBrowserElement(target, el, obs);
}

function scoreDesktopElement(
  target: DesktopLocator,
  el: ObservationElement,
  obs: FlowObservation
): { score: number; matchedAnchors: string[] } {
  if (el.visible === false) return { score: 0, matchedAnchors: [] };

  const actualProcess = el.processName || obs.processName;
  if (target.processName && actualProcess && normalizeText(target.processName) !== normalizeText(actualProcess)) {
    return { score: 0, matchedAnchors: [] };
  }
  const actualWinTitle = el.windowTitle || obs.windowTitle || obs.title;
  if (target.windowTitleRegex && actualWinTitle) {
    try {
      if (!new RegExp(target.windowTitleRegex, "i").test(actualWinTitle)) {
        return { score: 0, matchedAnchors: [] };
      }
    } catch {
      return { score: 0, matchedAnchors: [] };
    }
  }

  let totalWeight = 0;
  let earned = 0;
  const matchedAnchors: string[] = [];

  if (target.automationId) {
    const w = 0.5;
    totalWeight += w;
    if (el.automationId && el.automationId === target.automationId) {
      earned += w;
      matchedAnchors.push(`automationId:${target.automationId}`);
    }
  }

  if (target.role) {
    const w = 0.25;
    totalWeight += w;
    if (normalizeText(el.role) === normalizeText(target.role)) {
      earned += w;
      matchedAnchors.push(`role:${target.role}`);
    }
  }

  if (target.subrole) {
    const w = 0.15;
    totalWeight += w;
    if (normalizeText(el.subrole) === normalizeText(target.subrole)) {
      earned += w;
      matchedAnchors.push(`subrole:${target.subrole}`);
    }
  }

  const expectedLabel = target.title || target.name;
  if (expectedLabel) {
    const w = 0.4;
    totalWeight += w;
    const actualLabel = el.title || el.name || el.label || el.text;
    const sim = scoreTextMatch(expectedLabel, actualLabel);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`title:${expectedLabel}`);
    }
  }

  if (target.text) {
    const w = 0.3;
    totalWeight += w;
    const sim = scoreTextMatch(target.text, el.text || el.value || el.name);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("text");
    }
  }

  if (target.nearText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.nearText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("nearText");
    }
  }

  if (target.pathHints?.length) {
    const w = 0.15;
    totalWeight += w;
    const actualHints = new Set((el.pathHints || []).map(normalizeText));
    const hits = target.pathHints.filter(h => actualHints.has(normalizeText(h))).length;
    if (hits > 0) {
      earned += w * (hits / target.pathHints.length);
      matchedAnchors.push("pathHints");
    }
  }

  if (totalWeight <= 0) return { score: 0, matchedAnchors: [] };
  return { score: Number((earned / totalWeight).toFixed(4)), matchedAnchors };
}

function scorePhoneElement(
  target: PhoneLocator,
  el: ObservationElement
): { score: number; matchedAnchors: string[] } {
  if (el.visible === false) return { score: 0, matchedAnchors: [] };

  if (target.packageName && el.packageName && normalizeText(target.packageName) !== normalizeText(el.packageName)) {
    return { score: 0, matchedAnchors: [] };
  }

  let totalWeight = 0;
  let earned = 0;
  const matchedAnchors: string[] = [];

  if (target.resourceId) {
    const w = 0.5;
    totalWeight += w;
    if (el.resourceId && el.resourceId === target.resourceId) {
      earned += w;
      matchedAnchors.push(`resourceId:${target.resourceId}`);
    }
  }

  if (target.text) {
    const w = 0.4;
    totalWeight += w;
    const sim = scoreTextMatch(target.text, el.text || el.label || el.name);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`text:${target.text}`);
    }
  }

  if (target.description) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.description, el.description || el.label);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`description:${target.description}`);
    }
  }

  if (target.label) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.label, el.label || el.text || el.description || el.name);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`label:${target.label}`);
    }
  }

  if (target.className) {
    const w = 0.2;
    totalWeight += w;
    if (normalizeText(el.className) === normalizeText(target.className)) {
      earned += w;
      matchedAnchors.push(`className:${target.className}`);
    }
  }

  if (target.nearText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.nearText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("nearText");
    }
  }

  if (target.state) {
    for (const [k, v] of Object.entries(target.state)) {
      const w = 0.15;
      totalWeight += w;
      if (el.state?.[k] === v) {
        earned += w;
        matchedAnchors.push(`state:${k}`);
      }
    }
  }

  if (totalWeight <= 0) return { score: 0, matchedAnchors: [] };
  return { score: Number((earned / totalWeight).toFixed(4)), matchedAnchors };
}

function scoreGpuiElement(
  target: GpuiLocator,
  el: ObservationElement,
  obs: FlowObservation
): { score: number; matchedAnchors: string[] } {
  if (el.visible === false) return { score: 0, matchedAnchors: [] };
  if (target.targetId && obs.targetId && normalizeText(target.targetId) !== normalizeText(obs.targetId)) {
    return { score: 0, matchedAnchors: [] };
  }

  let totalWeight = 0;
  let earned = 0;
  const matchedAnchors: string[] = [];

  if (target.elementId) {
    const w = 0.5;
    totalWeight += w;
    const actualId = el.elementId || el.ref || el.automationId;
    if (actualId && actualId === target.elementId) {
      earned += w;
      matchedAnchors.push(`elementId:${target.elementId}`);
    }
  }

  if (target.role) {
    const w = 0.25;
    totalWeight += w;
    if (normalizeText(el.role) === normalizeText(target.role)) {
      earned += w;
      matchedAnchors.push(`role:${target.role}`);
    }
  }

  if (target.name) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.name, el.name || el.label || el.title || el.text);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`name:${target.name}`);
    }
  }

  if (target.text) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.text, el.text || el.name || el.label || el.value);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`text:${target.text}`);
    }
  }

  if (target.label) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.label, el.label || el.name || el.text);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`label:${target.label}`);
    }
  }

  if (target.nearText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.nearText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("nearText");
    }
  }

  if (target.pathHints?.length) {
    const w = 0.15;
    totalWeight += w;
    const actualHints = new Set((el.pathHints || []).map(normalizeText));
    const hits = target.pathHints.filter(h => actualHints.has(normalizeText(h))).length;
    if (hits > 0) {
      earned += w * (hits / target.pathHints.length);
      matchedAnchors.push("pathHints");
    }
  }

  if (totalWeight <= 0) return { score: 0, matchedAnchors: [] };
  return { score: Number((earned / totalWeight).toFixed(4)), matchedAnchors };
}

function scoreRemoteElement(
  target: RemoteLocator,
  el: ObservationElement,
  obs: FlowObservation
): { score: number; matchedAnchors: string[] } {
  if (el.visible === false) return { score: 0, matchedAnchors: [] };
  if (target.browser) {
    return scoreBrowserElement(target.browser, el, obs);
  }
  if (target.desktop) {
    return scoreDesktopElement(target.desktop, el, obs);
  }

  let totalWeight = 0;
  let earned = 0;
  const matchedAnchors: string[] = [];

  if (target.automationId) {
    const w = 0.45;
    totalWeight += w;
    if (el.automationId && el.automationId === target.automationId) {
      earned += w;
      matchedAnchors.push(`automationId:${target.automationId}`);
    }
  }

  if (target.role) {
    const w = 0.25;
    totalWeight += w;
    if (normalizeText(el.role) === normalizeText(target.role)) {
      earned += w;
      matchedAnchors.push(`role:${target.role}`);
    }
  }

  if (target.name) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.name, el.name || el.label || el.title || el.attributes?.["aria-label"] || el.text);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`name:${target.name}`);
    }
  }

  if (target.title) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.title, el.title || el.name || el.label || el.text);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`title:${target.title}`);
    }
  }

  if (target.text) {
    const w = 0.35;
    totalWeight += w;
    const sim = scoreTextMatch(target.text, el.text || el.name || el.label || el.value);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push(`text:${target.text}`);
    }
  }

  if (target.attributes) {
    for (const [attrKey, attrVal] of Object.entries(target.attributes)) {
      const isPrimary = ["data-testid", "data-test", "data-qa", "id", "name", "aria-label"].includes(attrKey.toLowerCase());
      const w = isPrimary ? 0.45 : 0.2;
      totalWeight += w;
      const actualVal = el.attributes?.[attrKey];
      if (actualVal !== undefined && normalizeText(actualVal) === normalizeText(attrVal)) {
        earned += w;
        matchedAnchors.push(`attr:${attrKey}`);
      }
    }
  }

  if (target.cssHint) {
    const w = 0.25;
    totalWeight += w;
    const sim = scoreCssHintMatch(target.cssHint, el);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("cssHint");
    }
  }

  if (target.nearText) {
    const w = 0.2;
    totalWeight += w;
    const sim = scoreTextMatch(target.nearText, el.nearText);
    if (sim > 0) {
      earned += w * sim;
      matchedAnchors.push("nearText");
    }
  }

  if (totalWeight <= 0) return { score: 0, matchedAnchors: [] };
  return { score: Number((earned / totalWeight).toFixed(4)), matchedAnchors };
}

export function scoreLocatorCandidates(
  route: FlowRoute,
  locator: FlowLocator,
  observation: FlowObservation
): LocatorCandidateScore[] {
  const candidates: LocatorCandidateScore[] = [];
  for (const el of observation.elements || []) {
    if (!el || typeof el.ref !== "string" || !el.ref.trim()) continue;
    let res: { score: number; matchedAnchors: string[] };
    if (route === "browser" && locator.browser) {
      res = scoreBrowserElement(locator.browser, el, observation);
    } else if (route === "electron" && locator.electron) {
      res = scoreElectronElement(locator.electron, el, observation);
    } else if (route === "desktop" && locator.desktop) {
      res = scoreDesktopElement(locator.desktop, el, observation);
    } else if (route === "phone" && locator.phone) {
      res = scorePhoneElement(locator.phone, el);
    } else if (route === "gpui" && locator.gpui) {
      res = scoreGpuiElement(locator.gpui, el, observation);
    } else if (route === "remote" && locator.remote) {
      res = scoreRemoteElement(locator.remote, el, observation);
    } else {
      continue;
    }
    if (res.score > 0) {
      candidates.push({ ref: el.ref, score: res.score, matchedAnchors: res.matchedAnchors, element: el });
    }
  }
  return candidates.sort((a, b) => b.score - a.score || b.matchedAnchors.length - a.matchedAnchors.length);
}

/**
 * Resolve a multi-anchor semantic locator strictly against a fresh observation
 * (requiring observation.version) and enforce fail-closed ambiguity rejection.
 */
export function locateElementInObservation(
  route: FlowRoute,
  locator: FlowLocator,
  observation: FlowObservation,
  options: LocateOptions = {}
): LocatorMatchResult {
  if (!observation || typeof observation.version !== "string" || !observation.version.trim()) {
    return {
      ok: false,
      code: "FLOW_OBSERVATION_VERSION_REQUIRED",
      message: "缺少新鲜 observation.version；禁止在没有有效观察版本的情况下定位或点击。",
      topCandidates: []
    };
  }

  if (hasForbiddenCoords(locator)) {
    return {
      ok: false,
      code: "FLOW_BLIND_COORDINATES_FORBIDDEN",
      message: "禁止使用盲坐标定位；请使用多锚点语义 locator 绑定新鲜 @eN/ref。",
      topCandidates: []
    };
  }

  if (!locator?.[route]) {
    return {
      ok: false,
      code: "FLOW_LOCATOR_ROUTE_MISSING",
      message: `locator 缺少与当前 route "${route}" 对应的语义定位定义。`,
      topCandidates: []
    };
  }

  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const minMargin = options.minMargin ?? DEFAULT_MIN_MARGIN;

  const ranked = scoreLocatorCandidates(route, locator, observation);
  const summarize = (list: LocatorCandidateScore[]) =>
    list.slice(0, 5).map(item => ({
      ref: item.ref,
      score: item.score,
      matchedAnchors: item.matchedAnchors,
      name: item.element.name || item.element.title || item.element.text || item.element.label,
      role: item.element.role || item.element.className
    }));

  if (ranked.length === 0 || ranked[0].score < minScore) {
    return {
      ok: false,
      code: "FLOW_LOCATOR_NOT_FOUND",
      message: `在最新观察 (${observation.version}) 中未找到满足置信度阈值 (${minScore}) 的唯一元素。`,
      topCandidates: summarize(ranked)
    };
  }

  const winner = ranked[0];
  const runnerUp = ranked[1];
  const margin = runnerUp ? Number((winner.score - runnerUp.score).toFixed(4)) : 1.0;

  if (runnerUp && margin < minMargin) {
    return {
      ok: false,
      code: "FLOW_LOCATOR_AMBIGUOUS",
      message: `定位存在歧义：候选 ${winner.ref} (${winner.score}) 与 ${runnerUp.ref} (${runnerUp.score}) 分差仅 ${margin} (< ${minMargin})，已拒绝猜测点击。`,
      topCandidates: summarize(ranked)
    };
  }

  return {
    ok: true,
    ref: winner.ref,
    version: observation.version,
    score: winner.score,
    margin,
    matchedAnchors: winner.matchedAnchors,
    element: winner.element
  };
}
