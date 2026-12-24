import { randomInt, randomUUID } from "node:crypto";
import type { Page, Frame, Locator } from "playwright-core";
import { EngineError, has, option } from "./arguments";
import { collectSensitiveFieldValuesInPage } from "../vault/keystroke";

const INTERACTIVE_ROLE_RE = /^\s*-\s+(?:button|link|textbox|searchbox|combobox|listbox|checkbox|radio|switch|slider|spinbutton|tab|menuitem|menuitemcheckbox|menuitemradio|option|treeitem|gridcell|summary)\b/;
const LANDMARK_ANCESTOR_ROLE_RE = /^\s*-\s+(?:dialog|alertdialog|navigation|main|form|table|row|listitem|region|heading)\b/;

export function isInteractiveSnapshotLine(line: string): boolean {
  return INTERACTIVE_ROLE_RE.test(line) || /\[cursor=pointer\]/i.test(line);
}

export function isLandmarkSnapshotLine(line: string): boolean {
  return LANDMARK_ANCESTOR_ROLE_RE.test(line);
}

/**
 * Structure-preserving interactive filter (`snapshot -i`):
 * Retains interactive elements (including `[cursor=pointer]`, `summary`, `gridcell`,
 * `menuitemcheckbox`, `menuitemradio`) AND ancestor landmark/container lines
 * (`dialog`, `alertdialog`, `navigation`, `main`, `form`, `table`, `row`, `listitem`,
 * `region`, `heading`) that contain interactive descendants.
 */
export function filterInteractiveSnapshot(snapshot: string): string {
  if (!snapshot.trim()) return "";
  const lines = snapshot.split("\n");
  const keep = new Array<boolean>(lines.length).fill(false);
  const indents = new Array<number>(lines.length).fill(0);
  const stack: Array<{ index: number; indent: number; landmark: boolean }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(/^(\s*)-\s+/);
    if (!match) continue;
    const indent = match[1].length;
    indents[i] = indent;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const interactive = isInteractiveSnapshotLine(line);
    const landmark = isLandmarkSnapshotLine(line);
    if (interactive) {
      keep[i] = true;
      for (const ancestor of stack) {
        if (ancestor.landmark) {
          keep[ancestor.index] = true;
        }
      }
    }
    stack.push({ index: i, indent, landmark: landmark || interactive });
  }

  const keptStack: number[] = [];
  const output: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!keep[i]) continue;
    const origIndent = indents[i];
    while (keptStack.length > 0 && keptStack[keptStack.length - 1] >= origIndent) {
      keptStack.pop();
    }
    const content = lines[i].replace(/^\s*-\s+/, "- ");
    output.push(`${"  ".repeat(keptStack.length)}${content}`);
    keptStack.push(origIndent);
  }
  return output.join("\n");
}

function normalizeLineForDelta(line: string): string {
  return line.replace(/\s*\[ref=e\d+\]/g, "").trimEnd();
}

export interface SnapshotDeltaResult {
  changed: boolean;
  added: number;
  removed: number;
  delta: string;
}

export function computeSnapshotDelta(
  previousSnapshot: string | undefined,
  currentSnapshot: string
): SnapshotDeltaResult {
  const currLines = currentSnapshot ? currentSnapshot.split("\n") : [];
  if (previousSnapshot === undefined) {
    return {
      changed: true,
      added: currLines.length,
      removed: 0,
      delta: currLines.map((line) => `+ ${line}`).join("\n")
    };
  }
  const prevLines = previousSnapshot ? previousSnapshot.split("\n") : [];
  const prevNorm = prevLines.map(normalizeLineForDelta);
  const currNorm = currLines.map(normalizeLineForDelta);

  if (
    prevNorm.length === currNorm.length &&
    prevNorm.every((line, index) => line === currNorm[index])
  ) {
    return {
      changed: false,
      added: 0,
      removed: 0,
      delta: "(unchanged)"
    };
  }

  let prefix = 0;
  while (
    prefix < prevNorm.length &&
    prefix < currNorm.length &&
    prevNorm[prefix] === currNorm[prefix]
  ) {
    prefix += 1;
  }
  let prevEnd = prevNorm.length - 1;
  let currEnd = currNorm.length - 1;
  while (
    prevEnd >= prefix &&
    currEnd >= prefix &&
    prevNorm[prevEnd] === currNorm[currEnd]
  ) {
    prevEnd -= 1;
    currEnd -= 1;
  }

  const prevMid = prevNorm.slice(prefix, prevEnd + 1);
  const currMid = currNorm.slice(prefix, currEnd + 1);
  const prevMidRaw = prevLines.slice(prefix, prevEnd + 1);
  const currMidRaw = currLines.slice(prefix, currEnd + 1);

  type EditOp = { type: "equal" | "add" | "remove"; text: string };
  const ops: EditOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: "equal", text: currLines[i] });
  }

  const m = prevMid.length;
  const n = currMid.length;
  if (m * n <= 250_000) {
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = prevMid[i] === currMid[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (prevMid[i] === currMid[j]) {
        ops.push({ type: "equal", text: currMidRaw[j] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "remove", text: prevNorm[prefix + i] });
        i += 1;
      } else {
        ops.push({ type: "add", text: currMidRaw[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: "remove", text: prevNorm[prefix + i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "add", text: currMidRaw[j] });
      j += 1;
    }
  } else {
    for (let i = 0; i < m; i += 1) ops.push({ type: "remove", text: prevMidRaw[i].replace(/\s*\[ref=e\d+\]/g, "") });
    for (let j = 0; j < n; j += 1) ops.push({ type: "add", text: currMidRaw[j] });
  }

  for (let j = currEnd + 1; j < currLines.length; j += 1) {
    ops.push({ type: "equal", text: currLines[j] });
  }

  let added = 0;
  let removed = 0;
  const include = new Array<boolean>(ops.length).fill(false);
  const CONTEXT = 1;
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx].type !== "equal") {
      if (ops[idx].type === "add") added += 1;
      else removed += 1;
      const start = Math.max(0, idx - CONTEXT);
      const end = Math.min(ops.length - 1, idx + CONTEXT);
      for (let k = start; k <= end; k += 1) include[k] = true;
    }
  }

  const out: string[] = [];
  let skippedContext = false;
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (!include[idx]) {
      skippedContext = true;
      continue;
    }
    if (skippedContext && out.length > 0) {
      out.push("...");
    }
    skippedContext = false;
    const op = ops[idx];
    if (op.type === "add") out.push(`+ ${op.text}`);
    else if (op.type === "remove") out.push(`- ${op.text}`);
    else out.push(`  ${op.text}`);
  }

  return {
    changed: added > 0 || removed > 0,
    added,
    removed,
    delta: out.join("\n")
  };
}

export interface PreserveRefEntry {
  ref: string;
  sourceRef?: string;
  role: string;
  name: string;
}

export interface SnapshotRefMeta {
  role: string;
  name: string;
  hint?: string;
  value?: string;
  checked?: boolean;
  href?: string;
  semantics?: Record<string, unknown>;
}

const CHECKABLE_ARIA_ROLES = new Set([
  "checkbox",
  "radio",
  "switch",
  "menuitemcheckbox",
  "menuitemradio"
]);
const VALUE_ARIA_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "slider"
]);

function unescapeAriaString(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseAriaInlineValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeAriaString(trimmed.slice(1, -1));
  }
  return trimmed;
}

/** References are owned by this service, never recycled after a navigation. */
export class EngineReferences {
  private next = randomInt(100000, 900000);
  private refs = new Map<string, { page: Page; locator: Locator }>();
  private refMeta = new Map<string, SnapshotRefMeta>();
  private sensitivePages = new WeakSet<object>();
  private previousSnapshots = new WeakMap<object, Map<string, { url: string; snapshot: string }>>();
  private generationSeq = 0;
  version?: string;
  activeGeneration?: number;
  markSensitivePage(page: Page | undefined): void { if (page && typeof page === "object") this.sensitivePages.add(page); }
  clear(): void { this.refs.clear(); this.refMeta.clear(); this.version = undefined; this.activeGeneration = undefined; }
  clearHistory(): void { this.previousSnapshots = new WeakMap(); }
  setCandidateHints(hints: ReadonlyMap<string, string>): void {
    for (const [ref, hint] of hints) {
      const meta = this.refMeta.get(ref);
      if (meta && hint) meta.hint = hint;
    }
  }
  candidates(): Array<{ ref: string; role: string; name: string; label: string; hint?: string }> {
    return [...this.refMeta.entries()].map(([ref, info]) => ({
      ref,
      role: info.role,
      name: info.name,
      label: info.name,
      ...(info.hint ? { hint: info.hint } : {})
    }));
  }
  async boxes(page: Page): Promise<Array<{ ref: string; x: number; y: number; width: number; height: number }>> {
    const boxes = [];
    for (const [ref, entry] of this.refs) {
      if (entry.page !== page) continue;
      const box = await entry.locator.boundingBox().catch(() => null);
      if (box) boxes.push({ ref, ...box });
    }
    return boxes;
  }
  locator(page: Page, frame: Frame, selector: string): Locator {
    if (/^@?(?:e\d+|f\d+e\d+)$/.test(selector)) {
      const entry = this.refs.get(selector.replace(/^@/, ""));
      if (!entry || entry.page !== page) throw new EngineError("Element ref is stale or belongs to another tab. Take a fresh snapshot.", "BROWSER_STALE_REF");
      return entry.locator;
    }
    return frame.locator(selector);
  }
  private resolvePreservedRefMapping(
    raw: string,
    preserveRefs: PreserveRefEntry[]
  ): Map<string, string> {
    const mapping = new Map<string, string>();
    if (!preserveRefs.length) return mapping;

    // Collect ordered raw entries: { source, role, name }
    const rawEntries: Array<{ source: string; role: string; name: string }> = [];
    const seenSources = new Set<string>();
    for (const line of raw.split("\n")) {
      const refMatch = line.match(/\[ref=([a-z0-9]+)\]/);
      if (!refMatch) continue;
      const source = refMatch[1];
      if (seenSources.has(source)) continue;
      seenSources.add(source);
      const infoMatch = line.match(/^\s*-\s+(\S+)(?:\s+"((?:[^"\\]|\\.)*)")?/);
      rawEntries.push({
        source,
        role: infoMatch?.[1] || "element",
        name: infoMatch?.[2] || ""
      });
    }

    const usedPreserveIndices = new Set<number>();
    const usedRawIndices = new Set<number>();

    // Pass 1: exact (sourceRef, role, name) match
    for (let i = 0; i < rawEntries.length; i++) {
      const entry = rawEntries[i];
      const matchIdx = preserveRefs.findIndex(
        (prev, idx) =>
          !usedPreserveIndices.has(idx) &&
          prev.sourceRef === entry.source &&
          prev.role === entry.role &&
          prev.name === entry.name
      );
      if (matchIdx >= 0) {
        usedPreserveIndices.add(matchIdx);
        usedRawIndices.add(i);
        mapping.set(entry.source, preserveRefs[matchIdx].ref);
      }
    }

    // Pass 2: exact (sourceRef, role) match BEFORE name-based fallback so controls
    // on stable source refs that rename or swap labels keep their DOM node binding
    // and surface as `changed` instead of silently swapping public refs.
    for (let i = 0; i < rawEntries.length; i++) {
      if (usedRawIndices.has(i)) continue;
      const entry = rawEntries[i];
      const matchIdx = preserveRefs.findIndex(
        (prev, idx) =>
          !usedPreserveIndices.has(idx) &&
          prev.sourceRef === entry.source &&
          prev.role === entry.role
      );
      if (matchIdx >= 0) {
        usedPreserveIndices.add(matchIdx);
        usedRawIndices.add(i);
        mapping.set(entry.source, preserveRefs[matchIdx].ref);
      }
    }

    // Pass 3: exact (role, name) match in order for remaining entries when
    // Playwright renumbers source refs across snapshots on the same document.
    for (let i = 0; i < rawEntries.length; i++) {
      if (usedRawIndices.has(i)) continue;
      const entry = rawEntries[i];
      const matchIdx = preserveRefs.findIndex(
        (prev, idx) =>
          !usedPreserveIndices.has(idx) &&
          prev.role === entry.role &&
          prev.name === entry.name
      );
      if (matchIdx >= 0) {
        usedPreserveIndices.add(matchIdx);
        usedRawIndices.add(i);
        mapping.set(entry.source, preserveRefs[matchIdx].ref);
      }
    }

    return mapping;
  }
  async snapshot(
    page: Page,
    frame: Frame,
    args: string[],
    options: { preserveRefs?: PreserveRefEntry[] } = {}
  ): Promise<{
    snapshot: string;
    version: string;
    snapshotGeneration: number;
    refs: Record<string, SnapshotRefMeta>;
    sourceRefs: Record<string, string>;
    root?: string;
    delta?: boolean;
    changed?: boolean;
    added?: number;
    removed?: number;
  }> {
    const depth = option(args, "--depth", "-d");
    if (depth !== undefined && (!/^\d+$/.test(depth) || Number(depth) > 100)) throw new EngineError("Invalid snapshot depth", "BROWSER_INVALID_ARGUMENTS");
    const rootOpt = option(args, "--root");
    const selectorOpt = option(args, "--selector", "-s");
    if (rootOpt !== undefined && selectorOpt !== undefined && rootOpt !== selectorOpt) {
      throw new EngineError("不能同时指定不一致的 --root 与 --selector。", "BROWSER_INVALID_ARGUMENTS");
    }
    const selector = rootOpt ?? selectorOpt;
    const interactive = has(args, "-i", "--interactive");
    const compact = has(args, "-c", "--compact");
    const deltaRequested = has(args, "--delta", "--diff");
    const settings = { mode: "ai" as const, depth: depth === undefined ? undefined : Number(depth), timeout: 15000 };

    let raw: string;
    if (selector) {
      let targetLocator: Locator;
      if (selector.startsWith("@")) {
        if (!/^@(?:e\d+|f\d+e\d+)$/.test(selector)) {
          throw new EngineError(`无效的 --root 引用格式：${selector}。请使用 CSS 选择器或来自上次观察的 @eN 引用。`, "BROWSER_INVALID_ARGUMENTS");
        }
        const refId = selector.slice(1);
        const existing = this.refs.get(refId);
        if (!existing || existing.page !== page) {
          throw new EngineError(`无法解析 --root 引用 ${selector}：引用不存在或已失效，请先重新 observe。`, "BROWSER_ELEMENT_NOT_FOUND");
        }
        targetLocator = existing.locator;
      } else {
        targetLocator = frame.locator(selector);
      }
      if (typeof targetLocator.count === "function") {
        let matchedCount: number;
        try {
          matchedCount = await targetLocator.count();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/syntax|invalid selector|not a valid selector|unexpected token/i.test(msg)) {
            throw new EngineError(`--root CSS 选择器语法无效：${selector}`, "BROWSER_INVALID_ARGUMENTS");
          }
          throw new EngineError(`无法解析 --root 目标 "${selector}"：${msg}`, "BROWSER_ELEMENT_NOT_FOUND");
        }
        if (matchedCount <= 0) {
          throw new EngineError(`无法定位 --root 指定的子树容器：${selector}`, "BROWSER_ELEMENT_NOT_FOUND");
        }
        if (matchedCount > 1 && typeof targetLocator.first === "function") {
          targetLocator = targetLocator.first();
        }
      }
      try {
        raw = await targetLocator.ariaSnapshot(settings);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/syntax|invalid selector|not a valid selector|unexpected token/i.test(msg)) {
          throw new EngineError(`--root CSS 选择器语法无效：${selector}`, "BROWSER_INVALID_ARGUMENTS");
        }
        throw new EngineError(`无法定位或读取 --root 子树 "${selector}"：${msg}`, "BROWSER_ELEMENT_NOT_FOUND");
      }
    } else {
      raw = frame === page.mainFrame()
        ? await page.ariaSnapshot(settings)
        : await frame.locator("body").ariaSnapshot(settings);
    }

    const preserved = options.preserveRefs?.length
      ? this.resolvePreservedRefMapping(raw, options.preserveRefs)
      : undefined;

    this.clear();
    const metadata: Record<string, SnapshotRefMeta> = {};
    const sourceRefs: Record<string, string> = {};
    const mapping = new Map<string, string>();
    const allocated = new Set<string>(preserved ? preserved.values() : []);
    let snapshot = raw.replace(/\[ref=([a-z0-9]+)\]/g, (_, source: string) => {
      let ref = mapping.get(source);
      if (!ref) {
        const preferred = preserved?.get(source);
        if (preferred) {
          ref = preferred;
        } else {
          do {
            ref = `e${this.next++}`;
          } while (allocated.has(ref));
          allocated.add(ref);
        }
        mapping.set(source, ref);
        sourceRefs[ref] = source;
        this.refs.set(ref, { page, locator: frame === page.mainFrame() ? page.getByRef(source) : frame.locator(`aria-ref=${source}`) });
      }
      return `[ref=${ref}]`;
    });
    if (interactive) {
      snapshot = filterInteractiveSnapshot(snapshot);
    }
    if (compact) {
      snapshot = snapshot.split("\n").filter(line => !/^\s*-\s+(?:generic|group):?\s*$/.test(line)).join("\n");
    }
    // Redact live values of <input type="password"> and any element filled via `fill-secret`.
    const mayContainSensitiveFieldValue =
      (page && typeof page === "object" && this.sensitivePages.has(page)) ||
      /(?:textbox|searchbox|spinbutton|combobox)\b[^\n]*\[ref=e\d+\]:/.test(snapshot);
    if (mayContainSensitiveFieldValue && typeof (frame as { evaluate?: unknown })?.evaluate === "function") {
      const sensitiveValues = await frame.evaluate(collectSensitiveFieldValuesInPage).catch(() => [] as string[]);
      if (Array.isArray(sensitiveValues) && sensitiveValues.length > 0) {
        const sorted = [...new Set(sensitiveValues.filter((v): v is string => typeof v === "string" && v.length > 0))]
          .sort((a, b) => b.length - a.length);
        const valueSet = new Set(sorted);
        snapshot = snapshot
          .split("\n")
          .map((line) => {
            const fieldMatch = /^(\s*-\s+(?:textbox|searchbox|spinbutton|combobox)\b[^\n]*\[ref=e\d+\]:\s*)(.+)$/.exec(line);
            if (fieldMatch) {
              const rawVal = fieldMatch[2].trim();
              const unquoted = rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')
                ? rawVal.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
                : rawVal;
              if (valueSet.has(rawVal) || valueSet.has(unquoted)) {
                return `${fieldMatch[1]}[REDACTED]`;
              }
            }
            return line;
          })
          .join("\n");
        for (const secretVal of sorted) {
          if (secretVal.length >= 3 && snapshot.includes(secretVal)) {
            snapshot = snapshot.split(secretVal).join("[REDACTED]");
          }
          const quoted = JSON.stringify(secretVal);
          if (secretVal.length >= 3 && snapshot.includes(quoted)) {
            snapshot = snapshot.split(quoted).join('"[REDACTED]"');
          }
        }
      }
    }
    const snapshotLines = snapshot.split("\n");
    for (let lineIdx = 0; lineIdx < snapshotLines.length; lineIdx++) {
      const line = snapshotLines[lineIdx];
      const ref = line.match(/\[ref=(e\d+)\]/)?.[1];
      if (!ref) continue;
      const match = line.match(/^(\s*)-\s+(\S+)(?:\s+"((?:[^"\\]|\\.)*)")?/);
      const indent = match?.[1]?.length ?? 0;
      const role = match?.[2] || "element";
      const name = match?.[3] ? unescapeAriaString(match[3]) : "";
      const info: SnapshotRefMeta = { role, name };

      const semantics: Record<string, unknown> = {};
      if (CHECKABLE_ARIA_ROLES.has(role)) {
        if (/\[checked=mixed\]/i.test(line)) {
          info.checked = false;
          semantics.checkedState = "mixed";
        } else {
          info.checked = /\[checked(?:=true)?\]/i.test(line);
        }
      }
      if (/\[disabled(?:=true)?\]/i.test(line)) semantics.disabled = true;
      if (/\[expanded(?:=true)?\]/i.test(line)) semantics.expanded = true;
      if (/\[pressed=mixed\]/i.test(line)) semantics.pressed = "mixed";
      else if (/\[pressed(?:=true)?\]/i.test(line)) semantics.pressed = true;
      if (/\[selected(?:=true)?\]/i.test(line)) semantics.selected = true;
      if (Object.keys(semantics).length > 0) info.semantics = semantics;

      const lastBracket = line.lastIndexOf("]");
      const tailAfterBrackets = lastBracket >= 0 ? line.slice(lastBracket + 1) : "";
      const inlineValueMatch = tailAfterBrackets.match(/^\s*:\s*(.+)$/);

      if (VALUE_ARIA_ROLES.has(role)) {
        if (inlineValueMatch) {
          info.value = parseAriaInlineValue(inlineValueMatch[1]);
        } else if (tailAfterBrackets.trim() === ":") {
          // Multi-line value children (e.g., `- text: ...`)
          const childTexts: string[] = [];
          for (let j = lineIdx + 1; j < snapshotLines.length; j++) {
            const child = snapshotLines[j];
            const childIndentMatch = child.match(/^(\s*)-\s+/);
            if (!childIndentMatch || childIndentMatch[1].length <= indent) break;
            const textChild = child.match(/^\s*-\s+text:\s*(.+)$/);
            if (textChild) childTexts.push(parseAriaInlineValue(textChild[1]));
          }
          info.value = childTexts.join("\n");
        } else {
          info.value = "";
        }
      }

      if (role === "link" && tailAfterBrackets.trim() === ":") {
        for (let j = lineIdx + 1; j < snapshotLines.length; j++) {
          const child = snapshotLines[j];
          const childIndentMatch = child.match(/^(\s*)-\s+/);
          if (!childIndentMatch || childIndentMatch[1].length <= indent) break;
          const urlChild = child.match(/^\s*-\s+\/url:\s*(.+)$/);
          if (urlChild) {
            info.href = parseAriaInlineValue(urlChild[1]);
            break;
          }
        }
      }

      metadata[ref] = info;
      this.refMeta.set(ref, info);
    }
    this.version = randomUUID();
    this.activeGeneration = ++this.generationSeq;
    const frameKeyObj = (frame && typeof frame === "object") ? frame : page;
    let byMode = this.previousSnapshots.get(frameKeyObj);
    if (!byMode) {
      byMode = new Map();
      this.previousSnapshots.set(frameKeyObj, byMode);
    }
    const currentUrl = typeof (frame as { url?: unknown })?.url === "function"
      ? frame.url()
      : typeof (page as { url?: unknown })?.url === "function"
        ? page.url()
        : "";
    const modeKey = `${selector || ""}|i=${interactive ? 1 : 0}|c=${compact ? 1 : 0}|d=${depth || ""}`;
    const prev = byMode.get(modeKey);
    byMode.set(modeKey, { url: currentUrl, snapshot });

    if (deltaRequested) {
      const diff = computeSnapshotDelta(prev && prev.url === currentUrl ? prev.snapshot : undefined, snapshot);
      return {
        snapshot: diff.delta,
        version: this.version,
        snapshotGeneration: this.activeGeneration,
        refs: metadata,
        sourceRefs,
        ...(selector ? { root: selector } : {}),
        delta: true,
        changed: diff.changed,
        added: diff.added,
        removed: diff.removed
      };
    }
    return {
      snapshot,
      version: this.version,
      snapshotGeneration: this.activeGeneration,
      refs: metadata,
      sourceRefs,
      ...(selector ? { root: selector } : {})
    };
  }
}
