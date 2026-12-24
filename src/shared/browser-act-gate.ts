import type {
  BrowserActInput,
  BrowserActMetadata,
  BrowserActRelocationReason,
  BrowserActTargetHint
} from "./browser-act-contract";

export interface BrowserActCandidate {
  ref: string;
  role?: string;
  name?: string;
  label?: string;
  href?: string;
  inputType?: string;
  kind?: string;
  visible?: boolean;
  offscreen?: boolean;
  hint?: string;
}

export interface BrowserActObservationSnapshot {
  version: string;
  snapshotGeneration: number;
  candidates: BrowserActCandidate[];
}

export interface GatedBrowserActHooks<TResult> {
  input: BrowserActInput;
  getObservation: () => BrowserActObservationSnapshot | undefined;
  validateBeforeDispatch: (
    observation: BrowserActObservationSnapshot,
    resolvedRef: string | undefined
  ) => Promise<void>;
  reobserve: () => Promise<BrowserActObservationSnapshot>;
  dispatch: (
    observation: BrowserActObservationSnapshot,
    resolvedRef: string | undefined
  ) => Promise<TResult>;
  consumeObservation: () => void;
  createStaleError: (message: string) => Error;
  createRelocationError: (
    code: "not-found" | "ambiguous" | "no-identity",
    message: string
  ) => Error;
}

export interface GatedBrowserActExecution<TResult> {
  result: TResult;
  metadata: BrowserActMetadata;
}

export function normalizeActRef(ref?: string): string | undefined {
  return ref ? ref.replace(/^@/, "") : undefined;
}

/**
 * Strictly allowlist errors that unambiguously prove pre-action non-execution.
 * Timeouts, disconnects, takeover, transport errors, and unknown errors NEVER
 * qualify and must NEVER trigger relocation or replay.
 */
export function classifyConfirmedNonExecution(
  error: unknown
): BrowserActRelocationReason | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code !== "string") return undefined;
  if (code === "BROWSER_ELEMENT_NOT_VISIBLE" || code === "NATIVE_ELEMENT_NOT_VISIBLE") {
    return "not-visible";
  }
  if (code === "BROWSER_ELEMENT_NOT_FOUND" || code === "NATIVE_ELEMENT_NOT_FOUND") {
    return "element-not-found";
  }
  if (code === "BROWSER_STALE_REF" || code === "NATIVE_OBSERVATION_STALE") {
    return "stale-ref";
  }
  return undefined;
}

function normalizeToken(value?: string): string {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function candidateName(candidate: BrowserActCandidate): string {
  return normalizeToken(candidate.name ?? candidate.label);
}

export type RelocationMatchResult =
  | { ok: true; candidate: BrowserActCandidate }
  | { ok: false; reason: "not-found" | "ambiguous" | "no-identity"; matchCount: number };

/**
 * Deterministic fail-closed target matcher for bounded single relocation.
 * Excludes candidates known to be invisible/offscreen and requires a unique
 * match against explicit hints or the original observation's semantic identity.
 */
export function relocateBrowserActTarget(
  candidates: BrowserActCandidate[],
  original: BrowserActCandidate | undefined,
  hint?: BrowserActTargetHint
): RelocationMatchResult {
  const desiredRole = normalizeToken(hint?.role ?? original?.role);
  const desiredName = normalizeToken(hint?.name ?? hint?.label ?? hint?.text ?? original?.name ?? original?.label);
  const desiredHref = normalizeToken(hint?.href ?? original?.href);
  const desiredInputType = normalizeToken(hint?.inputType ?? original?.inputType);

  if (!desiredName && !desiredHref && !(desiredRole && desiredInputType)) {
    return { ok: false, reason: "no-identity", matchCount: 0 };
  }

  const eligible = candidates.filter(
    (c) => c.visible !== false && c.offscreen !== true && typeof c.ref === "string" && c.ref.length > 0
  );

  const matches = eligible.filter((candidate) => {
    if (desiredRole && normalizeToken(candidate.role) !== desiredRole) return false;
    if (desiredName && candidateName(candidate) !== desiredName) return false;
    if (desiredHref && normalizeToken(candidate.href) !== desiredHref) return false;
    if (desiredInputType && normalizeToken(candidate.inputType) !== desiredInputType) return false;
    return true;
  });

  if (matches.length === 1) {
    return { ok: true, candidate: matches[0] };
  }
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", matchCount: matches.length };
  }
  return { ok: false, reason: "not-found", matchCount: 0 };
}

/**
 * Observation-version & visibility gated browser act runner.
 *
 * Safety invariants:
 * 1. Stale observationVersion / snapshotGeneration is rejected immediately
 *    BEFORE any pre-action check, relocation, or dispatch.
 * 2. Bounded relocation (max 1) runs ONLY when `dispatched === false` AND
 *    pre-action validation fails with a confirmed non-execution error.
 * 3. Once `dispatched` transitions to `true`, NO error (timeout, lost response,
 *    disconnect, or runtime error) can EVER trigger relocation or replay.
 */
export async function runGatedBrowserAct<TResult>(
  hooks: GatedBrowserActHooks<TResult>
): Promise<GatedBrowserActExecution<TResult>> {
  const { input } = hooks;
  const current = hooks.getObservation();
  if (!current || !current.version || input.observationVersion !== current.version) {
    throw hooks.createStaleError(
      "动作未执行：observationVersion 已失效，请重新 observe 后使用最新 observationVersion。"
    );
  }
  if (
    input.snapshotGeneration !== undefined &&
    input.snapshotGeneration !== current.snapshotGeneration
  ) {
    throw hooks.createStaleError(
      `动作未执行：snapshotGeneration（${input.snapshotGeneration}）与当前观察代次（${current.snapshotGeneration}）不匹配，请重新 observe。`
    );
  }

  const initialRef = normalizeActRef(input.ref);
  const originalCandidate = initialRef
    ? current.candidates.find((c) => normalizeActRef(c.ref) === initialRef)
    : undefined;

  let activeObservation = current;
  let activeRef = initialRef;
  let relocated = false;
  let relocationCount = 0;
  let relocationReason: BrowserActRelocationReason | undefined;
  let dispatched = false;
  const visibilityChecked = Boolean(initialRef && input.requireVisible);

  try {
    try {
      await hooks.validateBeforeDispatch(activeObservation, activeRef);
    } catch (preActionError) {
      const confirmedReason = !dispatched
        ? classifyConfirmedNonExecution(preActionError)
        : undefined;
      if (
        dispatched ||
        !confirmedReason ||
        !input.relocate ||
        !initialRef ||
        relocationCount >= 1
      ) {
        throw preActionError;
      }

      // Execution is unambiguously confirmed NOT to have occurred (`dispatched === false`).
      // Perform strictly ONE bounded re-observe + fail-closed semantic relocation.
      relocationCount = 1;
      const freshObservation = await hooks.reobserve();
      const match = relocateBrowserActTarget(
        freshObservation.candidates,
        originalCandidate,
        input.target
      );
      if (!match.ok) {
        const detail =
          match.reason === "ambiguous"
            ? `有界重定位发现 ${match.matchCount} 个匹配候选存在歧义，动作未执行；请重新 observe 并指定唯一 ref。`
            : match.reason === "no-identity"
              ? "缺少唯一语义标识，无法执行有界重定位，动作未执行；请重新 observe。"
              : "有界重定位未找到匹配的可见目标元素，动作未执行；请重新 observe。";
        throw hooks.createRelocationError(match.reason, detail);
      }

      const relocatedRef = normalizeActRef(match.candidate.ref)!;
      // Re-verify pre-action visibility/presence on the relocated ref (NO 2nd relocation).
      await hooks.validateBeforeDispatch(freshObservation, relocatedRef);

      activeObservation = freshObservation;
      activeRef = relocatedRef;
      relocated = true;
      relocationReason = confirmedReason;
    }

    // CRITICAL INVARIANT: flip `dispatched` synchronously BEFORE invoking dispatch.
    // Any failure from this point onward has unknown/ambiguous execution outcome
    // and MUST NEVER trigger relocation or replay.
    dispatched = true;
    const result = await hooks.dispatch(activeObservation, activeRef);

    const metadata: BrowserActMetadata = {
      observationVersion: activeObservation.version,
      snapshotGeneration: activeObservation.snapshotGeneration,
      visibilityChecked,
      relocated,
      relocationCount,
      ...(relocated && relocationReason ? { relocationReason } : {}),
      ...(relocated && initialRef ? { previousRef: initialRef } : {}),
      ...(activeRef ? { resolvedRef: activeRef } : {}),
      ...(relocated ? { previousObservationVersion: current.version } : {})
    };
    return { result, metadata };
  } finally {
    hooks.consumeObservation();
  }
}
