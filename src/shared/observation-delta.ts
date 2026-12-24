export const DEFAULT_DELTA_BASELINE_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_DELTA_HUNK_ITEMS = 50;
export const DEFAULT_MAX_CONTENT_DELTA_LINES = 40;
export const DEFAULT_MAX_CONTENT_DELTA_CHARS = 4000;

export type ObservationDeltaFallbackReason =
  | "no-baseline"
  | "baseline-expired"
  | "document-navigated"
  | "root-changed"
  | "control-changed";

export interface ObservationDeltaCandidate {
  ref: string;
  role: string;
  label: string;
  kind?: string;
  value?: string;
  checked?: boolean;
  multiple?: boolean;
  selectedValues?: string[];
  inputType?: string;
  submit?: boolean;
  href?: string;
  offscreen?: boolean;
  hint?: string;
  semantics?: Record<string, unknown>;
}

export interface ObservationDeltaBaseline {
  observationVersion: string;
  snapshotGeneration?: number;
  url: string;
  title?: string;
  documentKey?: string;
  root?: string;
  capturedAtMs: number;
  candidates: ObservationDeltaCandidate[];
  snapshot?: string;
}

export interface ObservationDeltaChangedItem extends ObservationDeltaCandidate {
  changedFields: string[];
  previous?: Partial<Pick<ObservationDeltaCandidate, "role" | "label" | "value" | "checked" | "selectedValues" | "href" | "hint">>;
}

export interface ObservationDeltaRemovedItem {
  ref: string;
  role: string;
  label: string;
  hint?: string;
}

export interface ObservationDeltaCounts {
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
  total: number;
}

export interface ObservationDeltaOptions {
  nowMs?: number;
  ttlMs?: number;
  maxItemsPerBucket?: number;
  invalidatedReason?: ObservationDeltaFallbackReason;
}

export interface ObservationDeltaCurrentInput {
  observationVersion: string;
  snapshotGeneration?: number;
  url: string;
  title?: string;
  documentKey?: string;
  root?: string;
  candidates: ObservationDeltaCandidate[];
  snapshot?: string;
}

export interface ObservationContentDelta {
  addedLines: string[];
  removedLines: string[];
  truncated?: boolean;
  omitted?: { addedLines: number; removedLines: number };
}

export type ObservationDeltaComputed =
  | {
      mode: "fallback";
      deltaFallback: true;
      deltaFallbackReason: ObservationDeltaFallbackReason;
      previousObservationVersion?: string;
      previousSnapshotGeneration?: number;
    }
  | {
      mode: "unchanged";
      unchanged: true;
      observationVersion: string;
      previousObservationVersion: string;
      snapshotGeneration?: number;
      previousSnapshotGeneration?: number;
      refCount: number;
    }
  | {
      mode: "delta";
      unchanged: false;
      observationVersion: string;
      previousObservationVersion: string;
      snapshotGeneration?: number;
      previousSnapshotGeneration?: number;
      counts: ObservationDeltaCounts;
      added: ObservationDeltaCandidate[];
      changed: ObservationDeltaChangedItem[];
      removed: ObservationDeltaRemovedItem[];
      truncated?: boolean;
      omitted?: { added: number; changed: number; removed: number };
      contentChanged?: boolean;
      contentDelta?: ObservationContentDelta;
    };

const TRACKED_DIFF_FIELDS = [
  "role",
  "label",
  "kind",
  "value",
  "checked",
  "multiple",
  "selectedValues",
  "inputType",
  "submit",
  "href",
  "hint",
  "semantics"
] as const;

const PREVIOUS_SNAPSHOT_FIELDS = new Set([
  "role",
  "label",
  "value",
  "checked",
  "selectedValues",
  "href",
  "hint"
]);

function stableValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const v = stableValue(record[key]);
    if (v !== undefined) sorted[key] = v;
  }
  return sorted;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined && b === undefined) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return JSON.stringify(stableValue(a)) === JSON.stringify(stableValue(b));
}

function cloneCandidate(candidate: ObservationDeltaCandidate): ObservationDeltaCandidate {
  return {
    ref: candidate.ref,
    role: candidate.role,
    label: candidate.label,
    ...(candidate.kind !== undefined ? { kind: candidate.kind } : {}),
    ...(candidate.value !== undefined ? { value: candidate.value } : {}),
    ...(candidate.checked !== undefined ? { checked: candidate.checked } : {}),
    ...(candidate.multiple !== undefined ? { multiple: candidate.multiple } : {}),
    ...(candidate.selectedValues !== undefined ? { selectedValues: [...candidate.selectedValues] } : {}),
    ...(candidate.inputType !== undefined ? { inputType: candidate.inputType } : {}),
    ...(candidate.submit !== undefined ? { submit: candidate.submit } : {}),
    ...(candidate.href !== undefined ? { href: candidate.href } : {}),
    ...(candidate.offscreen !== undefined ? { offscreen: candidate.offscreen } : {}),
    ...(candidate.hint !== undefined ? { hint: candidate.hint } : {}),
    ...(candidate.semantics !== undefined ? { semantics: { ...candidate.semantics } } : {})
  };
}

export function buildDeltaBaseline(
  input: ObservationDeltaCurrentInput & { capturedAtMs?: number }
): ObservationDeltaBaseline {
  return {
    observationVersion: input.observationVersion,
    ...(input.snapshotGeneration !== undefined ? { snapshotGeneration: input.snapshotGeneration } : {}),
    url: input.url,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.documentKey !== undefined ? { documentKey: input.documentKey } : {}),
    ...(input.root !== undefined ? { root: input.root } : {}),
    capturedAtMs: input.capturedAtMs ?? Date.now(),
    candidates: input.candidates.map(cloneCandidate),
    ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {})
  };
}

export function evaluateDeltaFallback(
  baseline: ObservationDeltaBaseline | undefined,
  current: Pick<ObservationDeltaCurrentInput, "url" | "documentKey" | "root">,
  options: ObservationDeltaOptions = {}
): ObservationDeltaFallbackReason | undefined {
  if (options.invalidatedReason) return options.invalidatedReason;
  if (!baseline || !baseline.observationVersion) return "no-baseline";
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_DELTA_BASELINE_TTL_MS;
  if (nowMs - baseline.capturedAtMs > ttlMs) return "baseline-expired";
  if (baseline.url !== current.url) return "document-navigated";
  if (baseline.documentKey !== undefined && current.documentKey !== undefined && baseline.documentKey !== current.documentKey) {
    return "document-navigated";
  }
  const prevRoot = baseline.root || "";
  const currRoot = current.root || "";
  if (prevRoot !== currRoot) return "root-changed";
  return undefined;
}

const CONTROLS_SECTION_RE = /\n\nControls:\n[\s\S]*$/;
const INLINE_REF_RE = /\s*\[ref=(?:e\d+|f\d+e\d+)\]/g;

function normalizeSnapshotContentLines(snapshot: string): string[] {
  // Extension FastBrowser snapshots append `\n\nControls:\n...` + frame footer;
  // controls are already diffed structurally in `added`/`changed`/`removed`, so
  // compare the page text portion to capture non-control content changes without
  // false positives from scroll-only `(outside viewport)` control annotations.
  const body = CONTROLS_SECTION_RE.test(snapshot)
    ? snapshot.replace(CONTROLS_SECTION_RE, "")
    : snapshot;
  return body
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(INLINE_REF_RE, "").trimEnd())
    .filter((line) => line.trim().length > 0);
}

function computeContentDelta(
  previousSnapshot: string | undefined,
  currentSnapshot: string | undefined
): ObservationContentDelta | undefined {
  if (previousSnapshot === undefined || currentSnapshot === undefined) return undefined;
  const prevLines = normalizeSnapshotContentLines(previousSnapshot);
  const currLines = normalizeSnapshotContentLines(currentSnapshot);
  if (
    prevLines.length === currLines.length &&
    prevLines.every((line, idx) => line === currLines[idx])
  ) {
    return undefined;
  }

  // Trim common prefix & suffix, then diff middle with LCS (bounded fallback for huge pages).
  let prefix = 0;
  while (prefix < prevLines.length && prefix < currLines.length && prevLines[prefix] === currLines[prefix]) {
    prefix += 1;
  }
  let prevEnd = prevLines.length - 1;
  let currEnd = currLines.length - 1;
  while (prevEnd >= prefix && currEnd >= prefix && prevLines[prevEnd] === currLines[currEnd]) {
    prevEnd -= 1;
    currEnd -= 1;
  }

  const prevMid = prevLines.slice(prefix, prevEnd + 1);
  const currMid = currLines.slice(prefix, currEnd + 1);
  const allAdded: string[] = [];
  const allRemoved: string[] = [];
  const m = prevMid.length;
  const n = currMid.length;

  if (m * n <= 160_000) {
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = prevMid[i] === currMid[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (prevMid[i] === currMid[j]) {
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        allRemoved.push(prevMid[i]);
        i += 1;
      } else {
        allAdded.push(currMid[j]);
        j += 1;
      }
    }
    while (i < m) {
      allRemoved.push(prevMid[i]);
      i += 1;
    }
    while (j < n) {
      allAdded.push(currMid[j]);
      j += 1;
    }
  } else {
    allRemoved.push(...prevMid);
    allAdded.push(...currMid);
  }

  if (!allAdded.length && !allRemoved.length) return undefined;

  const boundLines = (lines: string[]): { kept: string[]; omitted: number } => {
    const kept: string[] = [];
    let chars = 0;
    for (const line of lines) {
      if (kept.length >= DEFAULT_MAX_CONTENT_DELTA_LINES) break;
      const clipped = line.length > 300 ? `${line.slice(0, 299)}…` : line;
      if (chars + clipped.length > DEFAULT_MAX_CONTENT_DELTA_CHARS && kept.length > 0) break;
      kept.push(clipped);
      chars += clipped.length + 1;
    }
    return { kept, omitted: Math.max(0, lines.length - kept.length) };
  };

  const addedBounded = boundLines(allAdded);
  const removedBounded = boundLines(allRemoved);
  const truncated = addedBounded.omitted > 0 || removedBounded.omitted > 0;

  return {
    addedLines: addedBounded.kept,
    removedLines: removedBounded.kept,
    ...(truncated
      ? { truncated: true, omitted: { addedLines: addedBounded.omitted, removedLines: removedBounded.omitted } }
      : {})
  };
}

export function computeObservationDelta(
  baseline: ObservationDeltaBaseline | undefined,
  current: ObservationDeltaCurrentInput,
  options: ObservationDeltaOptions = {}
): ObservationDeltaComputed {
  const fallbackReason = evaluateDeltaFallback(baseline, current, options);
  if (fallbackReason || !baseline) {
    return {
      mode: "fallback",
      deltaFallback: true,
      deltaFallbackReason: fallbackReason || "no-baseline",
      ...(baseline?.observationVersion ? { previousObservationVersion: baseline.observationVersion } : {}),
      ...(baseline?.snapshotGeneration !== undefined ? { previousSnapshotGeneration: baseline.snapshotGeneration } : {})
    };
  }

  const prevByRef = new Map<string, ObservationDeltaCandidate>();
  for (const item of baseline.candidates) {
    prevByRef.set(item.ref, item);
  }
  const currByRef = new Map<string, ObservationDeltaCandidate>();
  for (const item of current.candidates) {
    currByRef.set(item.ref, item);
  }

  const allAdded: ObservationDeltaCandidate[] = [];
  const allChanged: ObservationDeltaChangedItem[] = [];
  const allRemoved: ObservationDeltaRemovedItem[] = [];
  let unchangedCount = 0;

  for (const curr of current.candidates) {
    const prev = prevByRef.get(curr.ref);
    if (!prev) {
      allAdded.push(cloneCandidate(curr));
      continue;
    }
    const changedFields: string[] = [];
    const previous: Record<string, unknown> = {};
    for (const field of TRACKED_DIFF_FIELDS) {
      if (!valuesEqual(prev[field], curr[field])) {
        changedFields.push(field);
        if (PREVIOUS_SNAPSHOT_FIELDS.has(field) && prev[field] !== undefined) {
          previous[field] = Array.isArray(prev[field]) ? [...(prev[field] as string[])] : prev[field];
        }
      }
    }
    if (changedFields.length > 0) {
      allChanged.push({
        ...cloneCandidate(curr),
        changedFields,
        ...(Object.keys(previous).length > 0 ? { previous: previous as ObservationDeltaChangedItem["previous"] } : {})
      });
    } else {
      unchangedCount += 1;
    }
  }

  for (const prev of baseline.candidates) {
    if (!currByRef.has(prev.ref)) {
      allRemoved.push({
        ref: prev.ref,
        role: prev.role,
        label: prev.label,
        ...(prev.hint ? { hint: prev.hint } : {})
      });
    }
  }

  const titleChanged =
    baseline.title !== undefined &&
    current.title !== undefined &&
    baseline.title !== current.title;
  const contentDelta = computeContentDelta(baseline.snapshot, current.snapshot);
  const contentChanged = Boolean(contentDelta);

  if (
    allAdded.length === 0 &&
    allChanged.length === 0 &&
    allRemoved.length === 0 &&
    !titleChanged &&
    !contentChanged
  ) {
    return {
      mode: "unchanged",
      unchanged: true,
      observationVersion: current.observationVersion,
      previousObservationVersion: baseline.observationVersion,
      ...(current.snapshotGeneration !== undefined ? { snapshotGeneration: current.snapshotGeneration } : {}),
      ...(baseline.snapshotGeneration !== undefined ? { previousSnapshotGeneration: baseline.snapshotGeneration } : {}),
      refCount: current.candidates.length
    };
  }

  const maxPerBucket = Math.max(1, Math.floor(options.maxItemsPerBucket ?? DEFAULT_MAX_DELTA_HUNK_ITEMS));
  const added = allAdded.slice(0, maxPerBucket);
  const changed = allChanged.slice(0, maxPerBucket);
  const removed = allRemoved.slice(0, maxPerBucket);
  const omitted = {
    added: Math.max(0, allAdded.length - added.length),
    changed: Math.max(0, allChanged.length - changed.length),
    removed: Math.max(0, allRemoved.length - removed.length)
  };
  const truncated = omitted.added > 0 || omitted.changed > 0 || omitted.removed > 0;

  return {
    mode: "delta",
    unchanged: false,
    observationVersion: current.observationVersion,
    previousObservationVersion: baseline.observationVersion,
    ...(current.snapshotGeneration !== undefined ? { snapshotGeneration: current.snapshotGeneration } : {}),
    ...(baseline.snapshotGeneration !== undefined ? { previousSnapshotGeneration: baseline.snapshotGeneration } : {}),
    counts: {
      added: allAdded.length,
      changed: allChanged.length,
      removed: allRemoved.length,
      unchanged: unchangedCount,
      total: current.candidates.length
    },
    added,
    changed,
    removed,
    ...(truncated ? { truncated: true, omitted } : {}),
    ...(contentChanged && contentDelta ? { contentChanged: true, contentDelta } : {})
  };
}
