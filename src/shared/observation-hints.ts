export interface CandidateHintSignals {
  rowText?: string;
  containerKind?: string;
  containerText?: string;
  testId?: string;
  describedBy?: string;
  nameAttr?: string;
  idAttr?: string;
  icon?: string;
}

export interface HintableCandidate {
  ref: string;
  role: string;
  label: string;
  hint?: string;
}

const EXTENSION_UNNAMED_FALLBACK_RE = /^(?:无文字控件|下拉菜单入口)（.*）$/;
const MAX_CONTEXT_CHARS = 56;
const MAX_HINT_CHARS = 96;
const GENERIC_ICON_CLASS_RE = /^(?:icon|svg|btn|button|link|img|image|fa|fas|far|fab|fal|fad|bi|ri|ti|mdi|lucide|heroicon|material-icons?|anticon|el-icon|v-icon|ant-btn-icon|nav-icon|action-icon|prefix|suffix|sm|md|lg|xl|xs|fill|outline|solid|regular|light|bold|duotone|spin|pulse|fw|inline|block|flex|hidden|active|disabled|primary|secondary|danger|default|ghost|text)$/i;

export function cleanHintText(value: unknown, maxLen = MAX_CONTEXT_CHARS): string {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function isUnnamedControlLabel(label: string | undefined): boolean {
  const trimmed = String(label ?? "").trim();
  return trimmed.length === 0 || EXTENSION_UNNAMED_FALLBACK_RE.test(trimmed);
}

export function normalizeAccessibleName(label: string | undefined): string {
  return String(label ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function extractIconToken(input: {
  imgSrc?: string;
  svgUseHref?: string;
  dataIcon?: string;
  className?: string;
}): string | undefined {
  const dataIcon = cleanHintText(input.dataIcon, 40);
  if (dataIcon) return dataIcon;

  if (typeof input.svgUseHref === "string" && input.svgUseHref.trim()) {
    const raw = input.svgUseHref.trim();
    const hashIdx = raw.lastIndexOf("#");
    const fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : raw.split(/[?#]/, 1)[0].split("/").pop() || "";
    const cleaned = cleanHintText(fragment.replace(/^#/, ""), 40);
    if (cleaned) return cleaned;
  }

  if (typeof input.imgSrc === "string" && input.imgSrc.trim() && !input.imgSrc.trim().startsWith("data:")) {
    const withoutQuery = input.imgSrc.trim().split(/[?#]/, 1)[0];
    const base = withoutQuery.split("/").pop() || "";
    const cleaned = cleanHintText(base, 40);
    if (cleaned) return cleaned;
  }

  if (typeof input.className === "string" && input.className.trim()) {
    const tokens = input.className.trim().split(/\s+/);
    for (const token of tokens) {
      const iconPrefix = token.match(/^(?:lucide|icon|fa|ri|bi|mdi|anticon|el-icon|heroicon|feather|tabler)[-_](.+)$/i);
      if (iconPrefix && iconPrefix[1] && !GENERIC_ICON_CLASS_RE.test(iconPrefix[1])) {
        return cleanHintText(iconPrefix[1], 40);
      }
    }
  }

  return undefined;
}

function stripDuplicateControlLabel(contextText: string, controlLabel: string): string {
  const cleanCtx = cleanHintText(contextText, MAX_CONTEXT_CHARS + 24);
  if (!cleanCtx) return "";
  const trimmedLabel = controlLabel.trim();
  if (!trimmedLabel || EXTENSION_UNNAMED_FALLBACK_RE.test(trimmedLabel)) {
    return cleanHintText(cleanCtx, MAX_CONTEXT_CHARS);
  }
  if (cleanCtx.toLowerCase() === trimmedLabel.toLowerCase()) return "";
  // Strip repeated trailing action button text when the row text already ends with it
  const escaped = trimmedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = cleanCtx
    .replace(new RegExp(`(?:\\s+${escaped})+$`, "i"), "")
    .replace(new RegExp(`^${escaped}\\s+`, "i"), "")
    .trim();
  return cleanHintText(stripped || cleanCtx, MAX_CONTEXT_CHARS);
}

function formatSingleHint(label: string, signals: CandidateHintSignals | undefined): string {
  if (!signals) return "";
  const parts: string[] = [];

  const rawContainer = signals.rowText || signals.containerText || "";
  const contextText = stripDuplicateControlLabel(rawContainer, label);
  if (contextText) {
    const prefix = signals.containerKind === "listitem"
      ? "item"
      : signals.containerKind === "dialog"
        ? "dialog"
        : signals.containerKind === "form"
          ? "form"
          : signals.containerKind === "heading"
            ? "section"
            : "row";
    parts.push(`${prefix}: "${contextText}"`);
  }

  const testId = cleanHintText(signals.testId, 40);
  if (testId) parts.push(`testid=${testId}`);

  const describedBy = cleanHintText(signals.describedBy, 48);
  if (describedBy && parts.length < 2 && describedBy.toLowerCase() !== label.trim().toLowerCase()) {
    parts.push(`desc: "${describedBy}"`);
  }

  const idAttr = cleanHintText(signals.idAttr, 40);
  const nameAttr = cleanHintText(signals.nameAttr, 40);
  if (parts.length < 2) {
    if (idAttr) parts.push(`id=${idAttr}`);
    else if (nameAttr && nameAttr.toLowerCase() !== label.trim().toLowerCase()) parts.push(`name=${nameAttr}`);
  }

  const icon = cleanHintText(signals.icon, 40);
  if (icon && parts.length < 2) {
    parts.push(`icon=${icon}`);
  }

  if (!parts.length) return "";
  return cleanHintText(parts.slice(0, 2).join(" · "), MAX_HINT_CHARS);
}

/**
 * Attach compact, deterministic `hint` strings to unnamed (icon-only) controls
 * and controls whose accessible name appears multiple times in the observation.
 * Unique, clearly named controls are left without a `hint` property.
 */
export function attachDisambiguationHints<T extends HintableCandidate>(
  candidates: T[],
  signalsByRef?: ReadonlyMap<string, CandidateHintSignals>
): T[] {
  if (!candidates.length) return candidates;

  const nameCounts = new Map<string, number>();
  for (const candidate of candidates) {
    if (isUnnamedControlLabel(candidate.label)) continue;
    const key = normalizeAccessibleName(candidate.label);
    if (!key) continue;
    nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  }

  const needsHint = candidates.map((candidate) => {
    if (isUnnamedControlLabel(candidate.label)) return true;
    const key = normalizeAccessibleName(candidate.label);
    return key.length > 0 && (nameCounts.get(key) || 0) > 1;
  });

  if (!needsHint.some(Boolean)) return candidates;

  const baseHints = candidates.map((candidate, idx) => {
    if (!needsHint[idx]) return "";
    const existing = cleanHintText(candidate.hint, MAX_HINT_CHARS);
    if (existing) return existing;
    return formatSingleHint(candidate.label, signalsByRef?.get(candidate.ref));
  });

  // Track collisions among candidates sharing the same (unnamed vs duplicate name, baseHint)
  // so every ambiguous group gets deterministic ordinal disambiguation if DOM signals match.
  const collisionTotals = new Map<string, number>();
  const groupKeys = candidates.map((candidate, idx) => {
    if (!needsHint[idx]) return "";
    const nameBucket = isUnnamedControlLabel(candidate.label)
      ? `__unnamed__:${candidate.role}`
      : normalizeAccessibleName(candidate.label);
    const key = `${nameBucket}\0${baseHints[idx]}`;
    collisionTotals.set(key, (collisionTotals.get(key) || 0) + 1);
    return key;
  });

  const seenOrdinals = new Map<string, number>();
  for (let i = 0; i < candidates.length; i++) {
    if (!needsHint[i]) continue;
    const key = groupKeys[i];
    const total = collisionTotals.get(key) || 0;
    let hint = baseHints[i];
    if (total > 1 || !hint) {
      const ordinal = (seenOrdinals.get(key) || 0) + 1;
      seenOrdinals.set(key, ordinal);
      hint = hint
        ? cleanHintText(`${hint} (#${ordinal})`, MAX_HINT_CHARS)
        : isUnnamedControlLabel(candidates[i].label)
          ? `unnamed ${candidates[i].role} #${ordinal}`
          : `#${ordinal}`;
    }
    candidates[i].hint = hint;
  }

  return candidates;
}

const ARIA_CONTAINER_LINE_RE = /^(\s*)-\s+(row|listitem|article|dialog|alertdialog|form|region|heading|cell|gridcell|table|list)(?:\s+"((?:[^"\\]|\\.)*)")?/;
const ARIA_REF_LINE_RE = /^(\s*)-\s+(\S+)(?:\s+"((?:[^"\\]|\\.)*)")?.*\[ref=(e\d+|f\d+e\d+)\]/;

function unescapeAriaQuoted(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function classifyAriaContainer(role: string): string {
  if (role === "row" || role === "cell" || role === "gridcell" || role === "table") return "row";
  if (role === "listitem" || role === "article" || role === "list") return "listitem";
  if (role === "dialog" || role === "alertdialog") return "dialog";
  if (role === "form") return "form";
  if (role === "heading" || role === "region") return "heading";
  return "row";
}

/**
 * Extract nearest row/listitem/dialog/form ancestor text directly from a
 * Playwright ARIA snapshot tree without requiring extra CDP roundtrips.
 */
export function extractAriaAncestorHints(snapshot: string): Map<string, CandidateHintSignals> {
  const result = new Map<string, CandidateHintSignals>();
  if (!snapshot) return result;

  const lines = snapshot.split("\n");
  const stack: Array<{ indent: number; role: string; text: string }> = [];

  for (const line of lines) {
    const indentMatch = line.match(/^(\s*)-\s+/);
    if (!indentMatch) continue;
    const indent = indentMatch[1].length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }

    const refMatch = line.match(ARIA_REF_LINE_RE);
    if (refMatch) {
      const ref = refMatch[4];
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].text) {
          result.set(ref, {
            containerKind: classifyAriaContainer(stack[i].role),
            containerText: stack[i].text
          });
          break;
        }
      }
    }

    const containerMatch = line.match(ARIA_CONTAINER_LINE_RE);
    if (containerMatch) {
      const role = containerMatch[2];
      const quoted = containerMatch[3] ? unescapeAriaQuoted(containerMatch[3]) : "";
      const colonText = !quoted ? (line.match(/:\s+(.+)$/)?.[1] || "").replace(/\s*\[ref=[^\]]+\]/g, "").trim() : "";
      const text = cleanHintText(quoted || colonText, MAX_CONTEXT_CHARS + 24);
      stack.push({ indent, role, text });
    }
  }

  return result;
}
