import type { DesktopObservation, DesktopWindow } from '../../shared/desktop';

export interface DesktopWindowExpectation {
  id?: string;
  title?: string;
  process?: string;
  pid?: number;
}

export interface DesktopWindowVerificationResult {
  verified: boolean;
  windowId: string;
  pid: number;
  process: string;
  title: string;
}

export type DesktopWindowIdentityCheck =
  | { ok: true; verification: DesktopWindowVerificationResult }
  | {
      ok: false;
      message: string;
      mismatchFields: string[];
      expected: { windowId: string; pid: number; process: string; title?: string };
      actual?: { windowId?: string; pid?: number; process?: string; title?: string; enabled?: boolean; minimized?: boolean };
    };

export interface DesktopEchoVerificationResult {
  status: 'verified' | 'mismatch' | 'skipped_sensitive' | 'unverifiable';
  verified: boolean;
  mode?: 'echo_paced' | 'single_readback';
  reason?: string;
  secretRedacted?: true;
  chunksSent?: number;
  totalChunks?: number;
  expectedLength?: number;
  observedLength?: number;
}

export type DesktopObservationElement = DesktopObservation['elements'][number];

const SENSITIVE_FIELD_RE = /(?:axsecuretextfield|password|passcode|pin|secret|otp|token|credential)/i;

/**
 * Verify live window identity against the claimed window and any caller-provided
 * exact expectation BEFORE dispatching desktop input.
 */
export function verifyDesktopWindowIdentity(
  claimed: DesktopWindow,
  liveWindows: DesktopWindow[],
  options: { expected?: DesktopWindowExpectation; requireInteractive?: boolean } = {}
): DesktopWindowIdentityCheck {
  const expectedId = options.expected?.id ?? claimed.id;
  const expectedPid = options.expected?.pid ?? claimed.pid;
  const expectedProcess = options.expected?.process ?? claimed.process;
  const expectedTitle = options.expected?.title;
  const expectedSummary = {
    windowId: expectedId,
    pid: expectedPid,
    process: expectedProcess,
    ...(expectedTitle !== undefined ? { title: expectedTitle } : {})
  };

  const live = liveWindows.find((item) => item.id === claimed.id);
  if (!live) {
    return {
      ok: false,
      message: `目标窗口 ${claimed.id} 已不存在或已关闭，本次输入未发送。`,
      mismatchFields: ['windowId'],
      expected: expectedSummary
    };
  }

  const mismatchFields: string[] = [];
  if (live.id !== expectedId) mismatchFields.push('windowId');
  if (live.pid !== expectedPid) mismatchFields.push('pid');
  if (expectedProcess && live.process.toLowerCase() !== expectedProcess.toLowerCase()) {
    mismatchFields.push('process');
  }
  if (expectedTitle !== undefined && live.title !== expectedTitle) {
    mismatchFields.push('title');
  }
  if (options.requireInteractive) {
    if (live.minimized === true) mismatchFields.push('minimized');
    if (live.enabled === false) mismatchFields.push('enabled');
  }

  if (mismatchFields.length > 0) {
    return {
      ok: false,
      message: `目标窗口身份校验未通过（不匹配项：${mismatchFields.join(', ')}），本次输入未发送。`,
      mismatchFields,
      expected: expectedSummary,
      actual: {
        windowId: live.id,
        pid: live.pid,
        process: live.process,
        title: live.title,
        ...(live.enabled !== undefined ? { enabled: live.enabled } : {}),
        ...(live.minimized !== undefined ? { minimized: live.minimized } : {})
      }
    };
  }

  return {
    ok: true,
    verification: {
      verified: true,
      windowId: live.id,
      pid: live.pid,
      process: live.process,
      title: live.title
    }
  };
}

/**
 * Detect password / secure / redacted accessibility elements so echo verification
 * NEVER reads, compares, or logs secret values.
 */
export function isSensitiveDesktopElement(element: DesktopObservationElement | undefined): boolean {
  if (!element) return false;
  if (element.password === true) return true;
  if (element.textStatus === 'redacted') return true;
  if (element.state?.valueStatus === 'redacted') return true;
  const descriptor = `${element.role || ''} ${element.automationId || ''}`;
  return SENSITIVE_FIELD_RE.test(descriptor);
}

/**
 * Determine whether an element exposes a reliable, non-secret readable value
 * via Accessibility (AXValue) / UI Automation (ValuePattern / TextPattern).
 */
export function isReadableDesktopElement(element: DesktopObservationElement | undefined): boolean {
  if (!element) return false;
  if (isSensitiveDesktopElement(element)) return false;
  if (element.textStatus === 'unsupported' || element.textStatus === 'unavailable') return false;
  if (element.state?.valueStatus === 'unsupported' || element.state?.valueStatus === 'unavailable') return false;
  if (element.state?.valueEvidence === 'unconfirmed') return false;
  if (Array.isArray(element.stateGaps) && element.stateGaps.includes('value_evidence')) return false;
  return typeof element.text === 'string';
}

/**
 * Split text into codepoint-safe chunks so UTF-16 surrogate pairs are never torn apart.
 */
export function splitEchoPacedChunks(value: string, maxChunkCodePoints = 32): string[] {
  const codePoints = Array.from(value);
  if (codePoints.length === 0) return [];
  const size = Math.max(1, Math.floor(maxChunkCodePoints));
  const chunks: string[] = [];
  for (let i = 0; i < codePoints.length; i += size) {
    chunks.push(codePoints.slice(i, i + size).join(''));
  }
  return chunks;
}

/**
 * Find the same logical control across consecutive desktop observations.
 */
export function findMatchingDesktopElement(
  observation: DesktopObservation | undefined,
  ref: string | undefined,
  prior?: DesktopObservationElement
): DesktopObservationElement | undefined {
  if (!observation || !Array.isArray(observation.elements)) return undefined;
  if (ref) {
    const byRef = observation.elements.find((el) => el.reference === ref);
    if (byRef) {
      if (!prior || (!prior.automationId && !prior.role) || byRef.role === prior.role) return byRef;
    }
  }
  if (prior?.automationId) {
    const byAutomation = observation.elements.filter(
      (el) => el.automationId === prior.automationId && el.role === prior.role
    );
    if (byAutomation.length === 1) return byAutomation[0];
  }
  const focused = observation.elements.filter((el) => el.focused === true && (!prior?.role || el.role === prior.role));
  if (focused.length === 1) return focused[0];
  return undefined;
}

/**
 * Evaluate echo readback without ever returning raw text/secret values.
 */
export function evaluateDesktopEchoReadback(input: {
  kind: 'type_text' | 'set_value';
  expectedChunk: string;
  fullExpected: string;
  beforeText?: string;
  afterElement?: DesktopObservationElement;
  mode: 'echo_paced' | 'single_readback';
  chunksSent?: number;
  totalChunks?: number;
}): DesktopEchoVerificationResult {
  if (isSensitiveDesktopElement(input.afterElement)) {
    return {
      status: 'skipped_sensitive',
      verified: false,
      mode: input.mode,
      reason: 'password_or_redacted_field',
      secretRedacted: true
    };
  }
  if (!isReadableDesktopElement(input.afterElement)) {
    return {
      status: 'unverifiable',
      verified: false,
      mode: input.mode,
      reason: 'ax_value_unavailable'
    };
  }

  const afterText = input.afterElement!.text;
  const truncated = input.afterElement!.textStatus === 'truncated' || Boolean(input.afterElement!.truncatedFields?.includes('text'));
  let matched = false;
  if (input.kind === 'set_value') {
    matched = truncated
      ? input.fullExpected.startsWith(afterText) && afterText.length > 0
      : afterText === input.fullExpected;
  } else {
    matched =
      afterText === input.fullExpected ||
      afterText.endsWith(input.expectedChunk) ||
      afterText.includes(input.expectedChunk) ||
      (input.beforeText !== undefined &&
        truncated &&
        afterText.length >= input.beforeText.length);
  }

  return {
    status: matched ? 'verified' : 'mismatch',
    verified: matched,
    mode: input.mode,
    ...(matched ? {} : { reason: 'echo_mismatch' }),
    ...(input.chunksSent !== undefined ? { chunksSent: input.chunksSent } : {}),
    ...(input.totalChunks !== undefined ? { totalChunks: input.totalChunks } : {}),
    expectedLength: input.fullExpected.length,
    observedLength: afterText.length
  };
}
