import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { BrowserObservation, BrowserTask } from "../../shared/tasks";
import type { NativeBrowserBridge, NativeBrowserTransport, NativeConnectionState, NativeEvent } from "../tasks/native-bridge";
import { NativeBrowser } from "../tasks/native-browser";
import type { DomCandidate } from "../tasks/fast-browser";
import { NativeControlError, nativeControlError } from "./errors";
import { googleSyncOptIn, isGoogleLoginCookie } from "../../shared/login-notice";
import { controlRecovery } from "../../shared/control-recovery";
import { parseCommonBrowserAction } from "../../shared/browser-contract";
import {
  buildDeltaBaseline,
  computeObservationDelta,
  DEFAULT_DELTA_BASELINE_TTL_MS,
  type ObservationDeltaBaseline,
  type ObservationDeltaCandidate,
  type ObservationDeltaFallbackReason
} from "../../shared/observation-delta";
import { writeControlTrace } from "../control-trace";
import { isNativeControlMethod } from "./protocol";
import { nativeExtensionReady, NATIVE_EXTENSION_UPDATE_MESSAGE } from "../tasks/native-compatibility";
import { NativeExtensionUi } from './extension-ui';
import { NativeBrowserCdpRouter, isPrivilegedBrowserUrl, parseAllowedBrowserUrl, type BrowserCdpRouterOptions } from './browser-cdp';
import { listSiteAdapters } from '../site-adapters/catalog';
import { BrowserDebugSession, type DebugEvent } from '../browser-debug/session';
import { globToRegExp } from '../browser-debug/records';
import { observeAfterBrowserAction } from '../browser-action-feedback';
import {
  buildSettleTrackerInstallScript,
  buildSelectorWaitStateScript,
  buildSettledWaitScript,
  normalizeSettledWaitOptions,
  type SelectorWaitState,
  type SettledWaitOptions,
  type SettledWaitResult
} from '../../shared/browser-settled-wait';
import {
  buildInlineActionErrors,
  buildInlineErrorDrainScript,
  type InlineActionErrors,
  type RawInlineHttpError,
  type RawInlinePageError
} from '../../shared/browser-inline-errors';
import { writeScreenshotOutput } from '../screenshot-output';
import { runBrowserAssertions } from './assert';
import { normalizeBatchPlan, type BatchStep } from './batch';
import { executeNativeBrowserAct } from './act';
import { BrowserTabRecorder, type RecordFormat } from './recorder';
import { runOrchestratedRecording } from './record-run-orchestrator';
import { ClickFeedbackController } from '../browser-media/click-feedback';
import { parseRecordQualityOption, resolveRecordQualityConfig, type RecordQualityPreset } from '../browser-media/record-quality';
import {
  buildElementCropRectScript,
  buildRedlineCleanupScript,
  buildRedlineInjectScript,
  normalizeRedlineSpec,
  parseContextPadding,
  type RedlineInjectResult,
  type RedlineRect
} from '../browser-media/redline';
import { VaultStore } from '../vault/store';
import { validateVaultTemplate } from '../vault/fill-secret';
import { assertValidVaultAlias, redactSecretText, VaultError } from '../vault/types';

interface Session {
  debug?: BrowserDebugSession;
  debugTab?: number;
  debugEpoch?: number;
  debugFrames?: Map<string,DebugEvent>;
  frameTab?: number;
  recorder?: BrowserTabRecorder;
  clickFeedback?: ClickFeedbackController;
  recorderTab?: number;
  task: BrowserTask;
  observationGeneration: number;
  lastObservationBaseline?: ObservationDeltaBaseline;
  baselineInvalidatedReason?: ObservationDeltaFallbackReason;
  queue: Promise<unknown>;
  epoch: number;
  ending: boolean;
  control: { connected: boolean; owned: boolean; agent: boolean; paused: boolean; generation?: string };
  termination?: Promise<unknown>;
  controller: string;
  source?: string;
  startedAt: string;
  lastActivityAt: string;
  lastActivityMs: number;
  ttlMs?: number;
  ttlTimer?: NodeJS.Timeout;
  claimedTabIds: Set<number>;
  strictBackground: boolean;
  tabClosedByUser?: boolean;
  pendingRequests: number;
  lastMethod?: string;
  lastRequestId?: string;
}
interface FocusLockState {
  chain: Promise<unknown>;
  holderSessionId?: string;
  queueLength: number;
}
interface Receipt { signature: string; result: Promise<unknown>; settled: boolean; settledAt?: number; }
export const ACTION_RECEIPT_LIMIT = 10000;
export const ACTION_RECEIPT_TTL_MS = 15 * 60_000;
export const DEFAULT_CLAIM_TTL_MS = 30 * 60_000;
const STATUS_RECEIPT_LIMIT = 256;
const MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

function resolveServiceTtlMs(params: Record<string, unknown>): number | undefined {
  if (params.ttlMs !== undefined) {
    const ms = Number(params.ttlMs);
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_CLAIM_TTL_MS) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 ttlMs 必须是 1 到 86400000 之间的整数毫秒。");
    }
    return ms;
  }
  if (params.ttl !== undefined) {
    if (typeof params.ttl === "number") {
      if (!Number.isFinite(params.ttl) || params.ttl <= 0) {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 ttl 必须是正数秒或时长字符串。");
      }
      const ms = Math.round(params.ttl * 1000);
      if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_CLAIM_TTL_MS) {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 ttl 不能超过 24 小时。");
      }
      return ms;
    }
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(String(params.ttl || "").trim());
    if (!match) throw new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 ttl 格式无效（支持秒数或 ms/s/m/h）。");
    const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
    const ms = Math.round(Number(match[1]) * units[(match[2] || "s").toLowerCase()]);
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_CLAIM_TTL_MS) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 ttl 必须大于 0 且不超过 24 小时。");
    }
    return ms;
  }
  return undefined;
}

/** Keep the complete observation server-side for freshness and effect checks.
 * External callers need refs and values, not duplicated DOM guard internals. */
export function publicNativeObservation(observation: BrowserObservation, snapshotGeneration?: number): unknown {
  const { fast, ...result } = observation;
  const gen = Number.isSafeInteger(snapshotGeneration) && Number(snapshotGeneration) > 0 ? { snapshotGeneration } : {};
  if (!fast) return { ...result, ...gen };
  return { ...result, ...gen, fast: { candidates: fast.candidates.map(candidate => {
    const { ref, role, label, kind, value, checked, multiple, selectedValues, inputType, options, submit, href, offscreen, hint } = candidate;
    const dom = (candidate as DomCandidate).dom;
    const semantics = dom ? { effect: dom.effect, enterEffect: dom.enterEffect, search: dom.search, popup: dom.popup,
      toggle: dom.toggle, download: dom.download, command: dom.command } : undefined;
    return { ref, role, label, kind, value, checked, multiple, selectedValues: selectedValues?.slice(), inputType, options: options?.map(option => ({ ...option })), submit, href, offscreen, ...(hint ? { hint } : {}), semantics };
  }) } };
}
function parseDeltaFlag(params: Record<string, unknown>, label: string): boolean {
  if (params.delta !== undefined && typeof params.delta !== "boolean") {
    throw new NativeControlError("NATIVE_INVALID_REQUEST", `${label}.delta 必须是布尔值。`);
  }
  if (params.diff !== undefined && typeof params.diff !== "boolean") {
    throw new NativeControlError("NATIVE_INVALID_REQUEST", `${label}.diff 必须是布尔值。`);
  }
  if (typeof params.delta === "boolean" && typeof params.diff === "boolean" && params.delta !== params.diff) {
    throw new NativeControlError("NATIVE_INVALID_REQUEST", `${label} 不能同时传入不一致的 delta 与 diff。`);
  }
  return params.delta === true || params.diff === true;
}
function parseObserveRoot(params: Record<string, unknown>): string | undefined {
  if (params.root === undefined) return undefined;
  if (typeof params.root !== "string" || !params.root.trim() || params.root.length > 2000) {
    throw new NativeControlError("NATIVE_INVALID_REQUEST", "observe.root 必须是非空 CSS 选择器或 @ref（不超过 2000 字符）。");
  }
  return params.root.trim();
}
export class NativeControlService {
  private readonly browser: NativeBrowser;
  private readonly extensionUi: NativeExtensionUi;
  private readonly browserCdp: NativeBrowserCdpRouter;
  private readonly vaultStore: VaultStore;
  private readonly sessions = new Map<string, Session>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly statusReceipts = new Map<string, Receipt>();
  private readonly receiptLimit: number;
  private readonly receiptTtlMs: number;
  private readonly defaultClaimTtlMs: number;
  private readonly defaultStrictBackground: boolean;
  private readonly deltaBaselineTtlMs: number;
  private readonly now: () => number;
  private readonly activeSessionStorage = new AsyncLocalStorage<string>();
  private readonly expiring = new Set<Promise<void>>();
  private readonly pendingExtensionReleases = new Map<string, Set<string>>();
  private readonly focusLocks = new Map<string, FocusLockState>();
  private readonly reaperInterval?: NodeJS.Timeout;
  private readonly events: Array<NativeEvent & { cursor: number; at: string }> = [];
  private cursor = 0;
  private eventBytes = 0;
  private readonly eventSizes: number[] = [];
  private readonly unsubscribe: () => void;
  constructor(
    private readonly bridge: NativeBrowserBridge,
    private readonly root: string,
    options: { actionReceiptLimit?: number; receiptTtlMs?: number; defaultClaimTtlMs?: number; strictBackground?: boolean; deltaBaselineTtlMs?: number; now?: () => number; browserCdp?: BrowserCdpRouterOptions; vaultStore?: VaultStore } = {}
  ) {
    this.vaultStore = options.vaultStore ?? new VaultStore();
    this.receiptLimit =
      Number.isSafeInteger(options.actionReceiptLimit) && Number(options.actionReceiptLimit) > 0
        ? Number(options.actionReceiptLimit)
        : ACTION_RECEIPT_LIMIT;
    this.receiptTtlMs =
      Number.isFinite(options.receiptTtlMs) && Number(options.receiptTtlMs) >= 0
        ? Number(options.receiptTtlMs)
        : ACTION_RECEIPT_TTL_MS;
    this.defaultClaimTtlMs =
      Number.isSafeInteger(options.defaultClaimTtlMs) && Number(options.defaultClaimTtlMs) > 0 && Number(options.defaultClaimTtlMs) <= MAX_CLAIM_TTL_MS
        ? Number(options.defaultClaimTtlMs)
        : DEFAULT_CLAIM_TTL_MS;
    this.defaultStrictBackground = options.strictBackground !== false;
    this.deltaBaselineTtlMs =
      Number.isFinite(options.deltaBaselineTtlMs) && Number(options.deltaBaselineTtlMs) >= 0
        ? Number(options.deltaBaselineTtlMs)
        : DEFAULT_DELTA_BASELINE_TTL_MS;
    this.now = typeof options.now === "function" ? options.now : Date.now;
    this.browserCdp = new NativeBrowserCdpRouter(options.browserCdp);
    const scopedBridge: NativeBrowserTransport = {
      states: () => {
        const sid = this.activeSessionStorage.getStore();
        return sid
          ? bridge.states().map((state) => this.viewStateForSession(state, sid)!)
          : bridge.states();
      },
      onEvent: (listener) => {
        const unsubBridge = bridge.onEvent(listener);
        const unsubCdp = this.browserCdp.onEvent(listener);
        return () => { unsubBridge(); unsubCdp(); };
      },
      request: async (profileId, method, params = {}, timeoutMs) => {
        const sid = (typeof params.sessionId === "string" ? params.sessionId : undefined) || this.activeSessionStorage.getStore();
        const activeSession = sid ? this.sessions.get(sid) : undefined;
        let effectiveParams = params;
        if (activeSession?.strictBackground) {
          if (method === "preparePointer" && params.foreground === true && params.allowActivate !== true) {
            const { foreground: _fg, ...safeParams } = params;
            effectiveParams = safeParams;
          } else if (method === "focus" && params.allowActivate !== true) {
            throw new NativeControlError(
              "NATIVE_STRICT_BACKGROUND_BLOCKED",
              "服务端 --strict-background 已阻止未授权的窗口激活请求（focus）。确需置前激活时请经用户授权并显式传入 --allow-activate。"
            );
          }
        }
        if (sid && this.browserCdp.has(sid)) {
          if (method === "cdp") {
            return this.browserCdp.sendCdp(
              sid,
              String(effectiveParams.method || ""),
              (effectiveParams.params as Record<string, unknown>) || {},
              typeof effectiveParams.cdpSessionId === "string" ? effectiveParams.cdpSessionId : undefined,
              timeoutMs
            );
          }
          if (method === "preparePointer") return {};
          if (method === "open") {
            if (isPrivilegedBrowserUrl(effectiveParams.url)) {
              const tabId = this.viewStateForSession(bridge.states().find(s => s.profileId === profileId), sid)?.tabId ?? 1;
              return this.browserCdp.open(profileId, sid, String(effectiveParams.url), tabId);
            }
            await this.browserCdp.detach(sid);
          }
          if (method === "switch" || method === "closeTab") {
            await this.browserCdp.detach(sid);
          }
        } else if (sid && method === "open" && isPrivilegedBrowserUrl(effectiveParams.url)) {
          const tabId = this.viewStateForSession(bridge.states().find(s => s.profileId === profileId), sid)?.tabId ?? 1;
          return this.browserCdp.open(profileId, sid, String(effectiveParams.url), tabId);
        }
        return bridge.request(profileId, method, effectiveParams, timeoutMs);
      }
    };
    this.browser = new NativeBrowser(scopedBridge, path.join(root, "native-control-artifacts"));
    this.extensionUi = new NativeExtensionUi(bridge);
    this.unsubscribe = bridge.onEvent(event => {
      const entry = { ...event, cursor: ++this.cursor, at: new Date().toISOString() };
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      this.events.push(entry); this.eventSizes.push(bytes); this.eventBytes += bytes;
      while (this.events.length > 1000 || this.eventBytes > 8 * 1024 * 1024) { this.events.shift(); this.eventBytes -= this.eventSizes.shift()!; }
      if (event.type === "disconnected" || event.type === "state") {
        for (const session of this.sessions.values()) if (session.task.profileId === event.profileId) this.updateControlState(session, event.type === "state" ? event.state : undefined);
        if (event.type === "state" && event.state?.connected) {
          void this.flushPendingExtensionReleases(event.profileId);
        }
      }
      if (event.type === 'cdp' && event.method && event.sessionId) {
        const session = this.sessions.get(event.sessionId);
        if (session?.task.profileId === event.profileId && session.frameTab===event.tabId) {
          const frameEvent={method:event.method,params:event.params,sessionId:event.cdpSessionId};
          if(event.method==='Target.attachedToTarget' && event.params?.targetInfo?.type==='iframe'){
            session.debugFrames??=new Map();session.debugFrames.set(event.params.sessionId,frameEvent);
          }
          if(event.method==='Target.detachedFromTarget'){
            const removed=new Set<string>([event.params?.sessionId]);
            for(const [id,frame] of session.debugFrames||[])if(frame.sessionId&&removed.has(frame.sessionId))removed.add(id);
            for(const id of removed)session.debugFrames?.delete(id);
          }
          if(event.tabId === session.debugTab)session.debug?.event(frameEvent);
          if(event.method === 'Page.screencastFrame' && event.tabId === session.recorderTab) {
            session.recorder?.onCdpEvent(event.method, event.params);
          }
        }
      }
    });
    this.reaperInterval = setInterval(() => {
      if (this.hasExpiredSessions()) void this.reapExpiredSessions();
    }, 30_000);
    this.reaperInterval.unref?.();
  }
  close(): void {
    if (this.reaperInterval) clearInterval(this.reaperInterval);
    for (const session of this.sessions.values()) {
      this.clearSessionTtl(session);
      session.debug?.suspend('service-closed');
      session.recorder?.suspend('service-closed');
      void session.clickFeedback?.cleanup();
    }
    this.unsubscribe(); this.extensionUi.close(); this.browserCdp.close(); this.browser.dispose?.();
  }
  private async flushPendingExtensionReleases(profileId: string): Promise<void> {
    const queued = this.pendingExtensionReleases.get(profileId);
    if (!queued?.size) return;
    const sessionIds = [...queued];
    for (const sid of sessionIds) {
      if (this.sessions.has(sid)) {
        queued.delete(sid);
        continue;
      }
      try {
        await this.bridge.request(profileId, "control", {
          sessionId: sid,
          action: "release",
          closeCreatedTabs: true,
          ungroup: true
        }, 10_000);
        queued.delete(sid);
      } catch {
        // Keep queued for next reconnect if transport drops again.
      }
    }
    if (!queued.size) this.pendingExtensionReleases.delete(profileId);
  }
  private async withFocusLock<T>(profileId: string, sessionId: string, fn: () => Promise<T>, timeoutMs = 15_000): Promise<T> {
    let lock = this.focusLocks.get(profileId);
    if (!lock) {
      lock = { chain: Promise.resolve(), queueLength: 0 };
      this.focusLocks.set(profileId, lock);
    }
    lock.queueLength++;
    const previous = lock.chain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    lock.chain = previous.catch(() => {}).then(() => gate);
    try {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          previous.catch(() => {}),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new NativeControlError("NATIVE_FOCUS_LOCK_TIMEOUT", "等待同 Profile 焦点互斥锁超时；另一并发会话正在执行短暂切焦操作，请稍后重试或改用 claim --new-window 隔离窗口。")), timeoutMs);
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      lock.holderSessionId = sessionId;
      return await fn();
    } finally {
      if (lock.holderSessionId === sessionId) lock.holderSessionId = undefined;
      lock.queueLength = Math.max(0, lock.queueLength - 1);
      release();
      if (lock.queueLength === 0 && !lock.holderSessionId) this.focusLocks.delete(profileId);
    }
  }
  private clearSessionTtl(session: Session): void {
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = undefined;
    }
  }
  private scheduleSessionTtl(sessionId: string, session: Session): void {
    this.clearSessionTtl(session);
    if (!session.ttlMs || session.ending) return;
    const idleMs = Math.max(0, this.now() - session.lastActivityMs);
    const deadlineMs = session.pendingRequests === 0 ? session.ttlMs : session.ttlMs + 60_000;
    const remaining = Math.max(1, deadlineMs - idleMs);
    session.ttlTimer = setTimeout(() => {
      session.ttlTimer = undefined;
      if (this.sessions.get(sessionId) !== session || session.ending || session.ttlMs === undefined) return;
      const currentIdleMs = this.now() - session.lastActivityMs;
      if ((session.pendingRequests === 0 && currentIdleMs >= session.ttlMs) || currentIdleMs >= session.ttlMs + 60_000) {
        void this.reapExpiredSessions();
        return;
      }
      // Monotonic setTimeout can fire slightly before wall-clock Date.now() reaches ttlMs
      // (especially on Windows), or a request may still be in flight. Reschedule instead of
      // dropping the timer until the 30s fallback interval.
      this.scheduleSessionTtl(sessionId, session);
    }, remaining);
    session.ttlTimer.unref?.();
  }
  private touchSession(sessionId: string, session: Session): void {
    const now = this.now();
    session.lastActivityMs = now;
    session.lastActivityAt = new Date(now).toISOString();
    this.scheduleSessionTtl(sessionId, session);
  }
  private async expireSession(sessionId: string, session: Session): Promise<void> {
    if (this.sessions.get(sessionId) !== session) return;
    if (session.termination) {
      await session.termination.catch(() => {});
      return;
    }
    if (session.ending) return;
    session.ending = true;
    session.epoch++;
    session.task.observation = undefined;
    this.clearSessionTtl(session);
    session.debug?.suspend('ttl-expired');
    session.recorder?.suspend('ttl-expired');
    void session.clickFeedback?.cleanup();
    this.extensionUi.cancel(sessionId);
    void this.browserCdp.detach(sessionId);
    const cleanup = (async () => {
      try {
        await this.activeSessionStorage.run(sessionId, async () => {
          if (this.bridge.states().find(s => s.profileId === session.task.profileId)?.connected) {
            await this.browser.controlWithResult(session.task, "release", undefined, {
              closeCreatedTabs: true,
              ungroup: true
            });
          } else {
            let queued = this.pendingExtensionReleases.get(session.task.profileId);
            if (!queued) {
              queued = new Set();
              this.pendingExtensionReleases.set(session.task.profileId, queued);
            }
            queued.add(sessionId);
          }
        });
      } catch {
        // Queue extension release for reconnect if live release failed; still reap local lock.
        let queued = this.pendingExtensionReleases.get(session.task.profileId);
        if (!queued) {
          queued = new Set();
          this.pendingExtensionReleases.set(session.task.profileId, queued);
        }
        queued.add(sessionId);
      } finally {
        if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      }
    })();
    session.termination = cleanup;
    this.expiring.add(cleanup);
    try {
      await cleanup;
    } finally {
      if (session.termination === cleanup) session.termination = undefined;
      this.expiring.delete(cleanup);
    }
  }
  private hasExpiredSessions(): boolean {
    if (this.expiring.size > 0) return true;
    const now = this.now();
    for (const session of this.sessions.values()) {
      if (session.ending || session.ttlMs === undefined) continue;
      const idleMs = now - session.lastActivityMs;
      if ((session.pendingRequests === 0 && idleMs >= session.ttlMs) || idleMs >= session.ttlMs + 60_000) {
        return true;
      }
    }
    return false;
  }
  private async reapExpiredSessions(): Promise<string[]> {
    const now = this.now();
    const expired: Array<[string, Session]> = [];
    for (const [id, session] of this.sessions) {
      if (session.ending || session.ttlMs === undefined) continue;
      const idleMs = now - session.lastActivityMs;
      if ((session.pendingRequests === 0 && idleMs >= session.ttlMs) || idleMs >= session.ttlMs + 60_000) {
        expired.push([id, session]);
      }
    }
    const pending = [...this.expiring];
    if (!expired.length && !pending.length) return [];
    await Promise.all([...pending, ...expired.map(([id, session]) => this.expireSession(id, session))]);
    return expired.map(([id]) => id);
  }
  hasSessions(): boolean { return this.sessions.size > 0; }
  ownsSession(profileId: string, sessionId: string): boolean { return this.sessions.get(sessionId)?.task.profileId === profileId; }
  private viewStateForSession(state: NativeConnectionState | undefined, sessionId: string): NativeConnectionState | undefined {
    if (!state) return undefined;
    const cdpTarget = this.browserCdp.targetInfo(sessionId);
    const applyCdpTarget = (view: NativeConnectionState): NativeConnectionState =>
      cdpTarget && view.ownerSessionId === sessionId
        ? { ...view, url: cdpTarget.url, ...(cdpTarget.title ? { tabTitle: cdpTarget.title } : {}) }
        : view;
    if (Array.isArray(state.sessions)) {
      const entry = state.sessions.find(s => s.sessionId === sessionId);
      if (entry) {
        return applyCdpTarget({
          ...state,
          ownerSessionId: entry.sessionId,
          ownership: entry.ownership,
          pausedByBrowser: entry.pausedByBrowser === true,
          controlGeneration: entry.controlGeneration ?? state.controlGeneration,
          controlIssue: entry.controlIssue,
          tabId: entry.tabId,
          dialogPending: entry.dialogPending,
          tabTitle: entry.tabTitle,
          url: entry.url
        });
      }
      return {
        ...state,
        ownerSessionId: state.ownerSessionId === sessionId ? undefined : (state.ownerSessionId || state.sessions[0]?.sessionId),
        ownership: "user",
        pausedByBrowser: false,
        tabId: undefined,
        controlGeneration: undefined,
        controlIssue: undefined,
        dialogPending: undefined
      };
    }
    return applyCdpTarget(state);
  }
  private evictCompletedReceipts(): void {
    const now = this.now();
    for (const [id, entry] of this.receipts) {
      if (this.receipts.size < this.receiptLimit) break;
      if (entry.settled && entry.settledAt !== undefined && now - entry.settledAt >= this.receiptTtlMs) {
        this.receipts.delete(id);
      }
    }
  }
  private updateControlState(session: Session, rawState: NativeEvent["state"]): void {
    const state = this.viewStateForSession(rawState, session.task.sessionId);
    const rawEntry = rawState?.sessions?.find(s => s.sessionId === session.task.sessionId);
    if (rawEntry) {
      session.claimedTabIds.clear();
      if (Number.isSafeInteger(rawEntry.tabId)) session.claimedTabIds.add(rawEntry.tabId!);
      for (const tid of rawEntry.tabs || []) if (Number.isSafeInteger(tid)) session.claimedTabIds.add(tid);
      session.tabClosedByUser = rawEntry.tabClosedByUser === true && session.claimedTabIds.size === 0;
    } else if (state?.ownerSessionId === session.task.sessionId) {
      if (Number.isSafeInteger(state.tabId)) {
        session.claimedTabIds.add(state.tabId!);
        session.tabClosedByUser = false;
      } else if (rawState?.tabClosedByUser === true) {
        session.claimedTabIds.clear();
        session.tabClosedByUser = true;
      }
    } else if (rawState?.connected && Array.isArray(rawState.sessions) && !rawEntry && session.control.owned) {
      // Extension already retired a peer session (e.g., user closed its last claimed tab).
      session.claimedTabIds.clear();
      session.tabClosedByUser = true;
    }
    if(session.frameTab!==state?.tabId)session.debugFrames?.clear();session.frameTab=state?.tabId;
    const next = { connected: state?.connected === true, owned: state?.ownerSessionId === session.task.sessionId,
      agent: state?.ownership === "agent", paused: state?.pausedByBrowser === true, generation: state?.controlGeneration };
    const previous = session.control;
    // A real loss of connection/control invalidates work still in our queue.
    // Repeated user-state publications must not cancel a later explicit resume.
    if ((previous.connected && !next.connected) || (previous.owned && !next.owned) ||
        (previous.agent && !next.agent) || (!previous.paused && next.paused) ||
        (previous.generation !== undefined && previous.generation !== next.generation)) {
      session.epoch++;
      session.baselineInvalidatedReason = "control-changed";
    }
    session.control = next;
    if (session.debug && (session.debugEpoch !== session.epoch || session.debugTab !== state?.tabId || !next.connected || !next.owned || !next.agent || next.paused)) {session.debug.suspend('control-or-tab-changed');session.debugFrames?.clear();}
    if (session.recorder?.isActive() && (session.recorderTab !== state?.tabId || !next.connected || !next.owned || !next.agent || next.paused)) {
      session.recorder.suspend('control-or-tab-changed');
      void session.clickFeedback?.cleanup();
    }
    if(!next.connected||!next.owned||!next.agent||next.paused)session.debugFrames?.clear();
    if (previous.generation !== undefined && previous.generation !== next.generation) {
      this.extensionUi.cancel(session.task.sessionId);
      void this.browserCdp.detach(session.task.sessionId);
    }
    if (!next.connected || !next.owned || !next.agent || next.paused) {
      session.task.observation = undefined; this.extensionUi.cancel(session.task.sessionId);
      void this.browserCdp.detach(session.task.sessionId);
    }
  }
  request(command: any): Promise<unknown> {
    if (!command || typeof command !== "object" || !isNativeControlMethod(command.method)) return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "需要有效的浏览器操作 method。"));
    if (command.params !== undefined && (!command.params || typeof command.params !== "object" || Array.isArray(command.params))) return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "params 必须是 JSON 对象。"));
    if (command.method === "claim" && command.params?.newTab !== undefined && typeof command.params.newTab !== "boolean") return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 newTab 必须是 JSON 布尔值。"));
    if (command.method === "claim" && command.params?.newWindow !== undefined && typeof command.params.newWindow !== "boolean") return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 newWindow 必须是 JSON 布尔值。"));
    if (command.method === "claim" && command.params?.newWindow === true && command.params?.tabId !== undefined) return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 不能同时指定 --new-window 和 --tab。"));
    if (command.method === "claim" && command.params?.activeTab !== undefined && typeof command.params.activeTab !== "boolean") return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 activeTab 必须是 JSON 布尔值。"));
    if (command.method === "claim" && command.params?.useCurrentTab !== undefined && typeof command.params.useCurrentTab !== "boolean") return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 useCurrentTab 必须是 JSON 布尔值。"));
    if (command.method === "claim" && command.params?.strictBackground !== undefined && typeof command.params.strictBackground !== "boolean") return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "claim 的 strictBackground 必须是 JSON 布尔值。"));
    if (typeof command.requestId !== "string" || !/^[\w.-]{1,128}$/.test(command.requestId)) return Promise.reject(new NativeControlError("NATIVE_INVALID_REQUEST", "需要唯一 requestId。"));
    const signature = JSON.stringify(command);
    const existingActionReceipt = this.receipts.get(command.requestId);
    if (existingActionReceipt) {
      if (existingActionReceipt.signature !== signature) return Promise.reject(new Error("requestId 已被另一个请求使用。"));
      this.receipts.delete(command.requestId);
      this.receipts.set(command.requestId, existingActionReceipt);
      return existingActionReceipt.result;
    }
    const existingStatusReceipt = this.statusReceipts.get(command.requestId);
    if (existingStatusReceipt) return existingStatusReceipt.signature === signature ? existingStatusReceipt.result : Promise.reject(new Error("requestId 已被另一个请求使用。"));
    // Status polling must not exhaust the permanent at-most-once action ledger.
    // Only these side-effect-free snapshots may expire; action receipts evict LRU completed entries when full.
    if (command.method === "status") {
      const result = this.tracked(command);
      const statusReceipt: Receipt = { signature, result, settled: false };
      result.then(() => { statusReceipt.settled = true; }, () => { statusReceipt.settled = true; });
      this.statusReceipts.set(command.requestId, statusReceipt);
      if (this.statusReceipts.size > STATUS_RECEIPT_LIMIT) this.statusReceipts.delete(this.statusReceipts.keys().next().value!);
      return result;
    }
    const recovery = command.method === "control" && ["handoff", "complete", "release"].includes(command.params?.action);
    if (this.receipts.size >= this.receiptLimit) {
      this.evictCompletedReceipts();
    }
    if (this.receipts.size >= this.receiptLimit && !recovery) return Promise.reject(new NativeControlError("NATIVE_REQUEST_CAPACITY", "本次应用运行的动作请求记录已满（在途请求达到上限）；仍可 status、handoff、complete 或 release。"));
    if (this.receipts.size >= this.receiptLimit && recovery && !this.sessions.has(command.sessionId)) return this.tracked(command);
    const result = this.tracked(command);
    const receipt: Receipt = { signature, result, settled: false };
    result.then(
      () => { receipt.settled = true; receipt.settledAt = this.now(); },
      () => { receipt.settled = true; receipt.settledAt = this.now(); }
    );
    this.receipts.set(command.requestId, receipt);
    return result;
  }
  private async tracked(command: any): Promise<unknown> {
    const startedAt = Date.now();
    let failureCode: string | undefined, recovery;
    const session = this.sessions.get(command.sessionId);
    if (session && command.method !== "status" && command.method !== "tabs") {
      session.pendingRequests++;
      this.touchSession(command.sessionId, session);
      session.lastMethod = command.method; session.lastRequestId = command.requestId;
    }
    try { return await this.execute(command); }
    catch (error) {
      const failure = nativeControlError(error);
      failureCode = failure.code;
      const readOnly = ["status", "observe", "read", "screenshot", "tabs", "history", "events", "assert"].includes(command.method);
      const result = new NativeControlError(failure.code, failure.message,
        readOnly ? controlRecovery(failure.code, { stage: failure.recovery.stage, actionOutcome: "not-applicable" }) : failure.recovery);
      result.requestId = command.requestId; result.sessionId = command.sessionId;
      recovery = result.recovery;
      throw result;
    } finally {
      if (command.method !== "status" || failureCode) writeControlTrace(this.root, "extension", {
        requestId: command.requestId, sessionId: command.sessionId, target: session?.task.profileId || command.profileId,
        method: command.method, actionKind: typeof command.params?.kind === "string" ? command.params.kind : undefined,
        ok: !failureCode, durationMs: Date.now() - startedAt, generation: session?.epoch, code: failureCode, recovery,
        extensionVersion: this.bridge.states().find(s => s.profileId === (session?.task.profileId || command.profileId))?.extensionVersion
      });
      if (session && command.method !== "status" && command.method !== "tabs") {
        session.pendingRequests = Math.max(0, session.pendingRequests - 1);
        if (!session.ending && this.sessions.get(command.sessionId) === session) this.touchSession(command.sessionId, session);
      }
    }
  }
  private sessionSnapshot(id: string, session: Session) {
    const rawState = this.bridge.states().find(s => s.profileId === session.task.profileId);
    const state = this.viewStateForSession(rawState, id);
    const pauseReason = !state?.connected ? "disconnected" : state.ownerSessionId !== id ? "owner-changed" :
      state.controlIssue?.code || (state.ownership === "user" || state.pausedByBrowser ? "user-control" : undefined);
    const idleMs = Math.max(0, this.now() - session.lastActivityMs);
    const tabs = [...session.claimedTabIds];
    return { sessionId: id, profileId: session.task.profileId, tabId: state?.tabId, ...(tabs.length ? { tabs } : {}), title: session.task.title, controller: session.controller,
      source: session.source, strictBackground: session.strictBackground, ...(session.tabClosedByUser ? { tabClosedByUser: true } : {}), startedAt: session.startedAt, lastActivityAt: session.lastActivityAt,
      idleMs, ...(session.ttlMs !== undefined ? { ttlMs: session.ttlMs, expiresAt: new Date(session.lastActivityMs + session.ttlMs).toISOString() } : {}),
      pendingRequests: session.pendingRequests,
      generation: session.epoch, ownership: state?.ownership, pauseReason,
      ...(state?.dialogPending ? { dialogPending: state.dialogPending } : {}),
      lastMethod: session.lastMethod, lastRequestId: session.lastRequestId,
      extensionUi: this.extensionUi.status(id),
      ...(this.browserCdp.targetInfo(id) ? { browserCdpTarget: this.browserCdp.targetInfo(id) } : {}),
      ...(session.ending ? { ending: true } : {}),
      nextStep: session.ending ? "release" : pauseReason ? "inspect-state" : "continue-owned-session" };
  }
  private enforceStrictBackground(session: Session, method: string, params: Record<string, any>): Record<string, any> {
    if (!session.strictBackground) return params;
    const allowActivate = params.allowActivate === true;
    const reject = (detail: string): never => {
      throw new NativeControlError(
        "NATIVE_STRICT_BACKGROUND_BLOCKED",
        `服务端 --strict-background 已阻止未授权的前台焦点/窗口激活请求（${detail}）。请保持后台安全操作，或经用户授权后显式传入 --allow-activate。`
      );
    };
    if (method === "cdp") {
      const cdpMethod = typeof params.method === "string" ? params.method.trim() : "";
      if (cdpMethod === "Page.bringToFront" || cdpMethod === "Target.activateTarget") {
        if (!allowActivate) reject(cdpMethod);
      } else if (cdpMethod === "Browser.setWindowBounds") {
        const bounds = (params.params as Record<string, unknown> | undefined)?.bounds as Record<string, unknown> | undefined;
        const windowState = typeof bounds?.windowState === "string" ? bounds.windowState : undefined;
        if (!allowActivate && windowState && ["normal", "maximized", "fullscreen"].includes(windowState)) {
          reject(`${cdpMethod}:${windowState}`);
        }
      } else if (cdpMethod === "Page.captureScreenshot") {
        const rawCdpParams = (params.params && typeof params.params === "object" && !Array.isArray(params.params))
          ? params.params as Record<string, unknown>
          : undefined;
        if (!allowActivate && (rawCdpParams?.safeActivate === true || rawCdpParams?.foreground === true || rawCdpParams?.activate === true)) {
          reject(`${cdpMethod}:safeActivate`);
        }
      } else if (cdpMethod === "Target.createTarget" && !allowActivate) {
        const rawCdpParams = (params.params && typeof params.params === "object" && !Array.isArray(params.params))
          ? params.params as Record<string, unknown>
          : {};
        const { focus: _focus, ...restCdp } = rawCdpParams;
        return { ...params, params: { ...restCdp, background: true } };
      }
      return params;
    }
    if (method === "screenshot" || method === "observe") {
      if ((params.safeActivate === true || params.foreground === true || params.activate === true) && !allowActivate) {
        reject(`${method}:foreground`);
      }
      return params;
    }
    if (method === "newTab" || method === "open" || method === "switch") {
      if ((params.foreground === true || params.focused === true || params.activate === true) && !allowActivate) {
        reject(`${method}:foreground`);
      }
      if (params.active === true && !allowActivate) {
        const { active: _active, ...stripped } = params;
        return stripped;
      }
      return params;
    }
    if (method === "pointer" || method === "action" || method === "act") {
      if (params.foreground === true && !allowActivate) {
        reject(`${method}:foreground`);
      }
    }
    return params;
  }
  private profile(selector?: string): string {
    const states = this.bridge.states();
    if (selector) {
      const state = states.find(s => s.profileId === selector);
      if (!state?.connected) throw new Error("指定 Profile 的扩展未连接。");
      return selector;
    }
    const connected = states.filter(s => s.connected);
    if (connected.length !== 1) throw new Error("请先 status，并用 --profile 指定一个已连接 Profile。");
    const primary = typeof this.bridge.primaryProfileId === "function" ? this.bridge.primaryProfileId() : undefined;
    if (primary && connected[0].profileId !== primary && states.some(s => s.profileId === primary && !s.connected)) {
      throw new NativeControlError(
        "NATIVE_DISCONNECTED",
        `主 Profile（${primary}）当前未连接，已阻止静默切换到其他已连接 Profile（${connected[0].profileId}）。请先重新连接 ${primary}，或显式传入 --profile ${connected[0].profileId}。`
      );
    }
    return connected[0].profileId;
  }
  private async execute(command: any): Promise<unknown> {
    const { method, params = {} } = command;
    if (method === "sites") return listSiteAdapters(params.site);
    if (this.hasExpiredSessions()) await this.reapExpiredSessions();
    if (method === "status") {
      const focusLocks = Object.fromEntries(
        [...this.focusLocks.entries()]
          .filter(([, l]) => l.holderSessionId || l.queueLength > 0)
          .map(([pid, l]) => [pid, { holderSessionId: l.holderSessionId, queueLength: l.queueLength }])
      );
      const primaryProfileId = typeof this.bridge.primaryProfileId === "function" ? this.bridge.primaryProfileId() : undefined;
      return {
        protocolVersion: 1,
        ...(primaryProfileId ? { primaryProfileId } : {}),
        strictBackgroundDefault: this.defaultStrictBackground,
        profiles: this.bridge.states(),
        sessions: [...this.sessions].map(([id, s]) => this.sessionSnapshot(id, s)),
        ...(Object.keys(focusLocks).length ? { focusLocks } : {}),
        cursor: this.cursor
      };
    }
    if (method === "tabs") {
      // Read-only tab listing is always lock-free and never blocked by another session.
      const existing = command.sessionId ? this.sessions.get(command.sessionId) : undefined;
      const profileId = command.profileId
        ? this.profile(command.profileId)
        : existing ? this.profile(existing.task.profileId) : this.profile(undefined);
      return this.bridge.request(profileId, "tabs", command.sessionId ? { ...params, sessionId: command.sessionId } : params);
    }
    if (method === "tabs.cleanup") {
      if (params.closeCreatedTabs !== undefined && typeof params.closeCreatedTabs !== "boolean") {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", "tabs cleanup 的 closeCreatedTabs 必须是布尔值。");
      }
      if (params.ungroup !== undefined && typeof params.ungroup !== "boolean") {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", "tabs cleanup 的 ungroup 必须是布尔值。");
      }
      const existing = command.sessionId ? this.sessions.get(command.sessionId) : undefined;
      const profileId = command.profileId
        ? this.profile(command.profileId)
        : existing ? this.profile(existing.task.profileId) : this.profile(undefined);
      const reapedSessions = await this.reapExpiredSessions();
      await this.flushPendingExtensionReleases(profileId);
      const cleaned = await this.bridge.request(profileId, "tabs.cleanup", {
        ...(params.closeCreatedTabs === true ? { closeCreatedTabs: true } : {}),
        ...(params.ungroup !== undefined ? { ungroup: params.ungroup } : {})
      });
      return reapedSessions.length ? { ...cleaned, reapedSessions } : cleaned;
    }
    if (method === "claim") {
      const profileId = this.profile(command.profileId), sessionId = command.sessionId || `direct-${randomUUID()}`;
      if (typeof sessionId !== "string" || !/^[\w.-]{1,160}$/.test(sessionId)) throw new Error("会话名称无效。");
      if (sessionId.startsWith("pp-task-")) throw new NativeControlError("NATIVE_INVALID_REQUEST", "pp-task- 是内置任务专用前缀，请为直接会话选择其他名称。");
      const profileState = this.bridge.states().find(state => state.profileId === profileId)!;
      if (!nativeExtensionReady(profileState)) {
        throw new NativeControlError("NATIVE_EXTENSION_UPDATE_REQUIRED", NATIVE_EXTENSION_UPDATE_MESSAGE);
      }
      const previous = this.sessions.get(sessionId);
      if (previous) throw new Error("此直接会话已经存在，请继续使用或显式结束。");
      for (const key of ["controller", "task", "source"]) if (params[key] !== undefined && (typeof params[key] !== "string" || params[key].length > 256)) {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", `claim 的 ${key} 必须是不超过 256 字的字符串。`);
      }
      for (const dim of ["windowWidth", "windowHeight"] as const) {
        if (params[dim] !== undefined) {
          const n = Number(params[dim]);
          if (!Number.isSafeInteger(n) || n < 240 || n > 4096) {
            throw new NativeControlError("NATIVE_INVALID_REQUEST", `claim 的 ${dim} 必须是 240 到 4096 之间的整数。`);
          }
        }
      }
      const ttlMs = resolveServiceTtlMs(params) ?? this.defaultClaimTtlMs;
      const strictBackground = typeof params.strictBackground === "boolean" ? params.strictBackground : this.defaultStrictBackground;
      if (strictBackground && (params.foreground === true || params.focused === true || params.activate === true) && params.allowActivate !== true) {
        throw new NativeControlError(
          "NATIVE_STRICT_BACKGROUND_BLOCKED",
          "服务端 --strict-background 已阻止未授权的前台焦点/窗口激活请求（claim:foreground）。请保持后台安全操作，或经用户授权后显式传入 --allow-activate。"
        );
      }
      // Reap any local dead session whose claimed tab was closed by the user so
      // it cannot leave a stale lock behind.
      for (const [staleId, staleSession] of [...this.sessions]) {
        if (staleId !== sessionId && staleSession.task.profileId === profileId && staleSession.tabClosedByUser && staleSession.claimedTabIds.size === 0) {
          this.clearSessionTtl(staleSession);
          this.sessions.delete(staleId);
        }
      }
      const supportsMultiSession = Boolean(profileState.capabilities?.includes("multiSession") || Array.isArray(profileState.sessions));
      if (!supportsMultiSession) {
        const owner = profileState.ownerSessionId;
        const ownerTabClosed = profileState.tabClosedByUser === true && profileState.tabId === undefined;
        if (owner && owner !== sessionId && !ownerTabClosed) {
          const title = this.sessions.get(owner)?.task.title;
          throw new NativeControlError("NATIVE_SESSION_CONFLICT", `此 Profile 已由任务 ${title || owner}（${owner}）占用。请查看 status 并等待原任务释放。`);
        }
      } else {
        const activeExtSessions = profileState.sessions || [];
        const userControlled = activeExtSessions.find(s =>
          s.sessionId !== sessionId &&
          (s.ownership === "user" || s.pausedByBrowser) &&
          !(s.tabClosedByUser === true && s.tabId === undefined && (!s.tabs || s.tabs.length === 0))
        );
        if (userControlled || (!activeExtSessions.length && profileState.ownerSessionId && profileState.ownerSessionId !== sessionId && profileState.ownership === "user" && !(profileState.tabClosedByUser === true && profileState.tabId === undefined))) {
          const holder = userControlled?.sessionId || profileState.ownerSessionId!;
          const title = this.sessions.get(holder)?.task.title;
          throw new NativeControlError("NATIVE_SESSION_CONFLICT", `此 Profile 当前处于用户接管或暂停状态（${title || holder}）。请先交还或结束原任务。`);
        }
        if (params.tabId !== undefined) {
          const requestedTab = Number(params.tabId);
          const tabOwner = activeExtSessions.find(s => s.sessionId !== sessionId && (s.tabId === requestedTab || s.tabs?.includes(requestedTab)));
          if (tabOwner) {
            const title = this.sessions.get(tabOwner.sessionId)?.task.title;
            throw new NativeControlError("NATIVE_SESSION_CONFLICT", `标签页 ${requestedTab} 已由任务 ${title || tabOwner.sessionId}（${tabOwner.sessionId}）占用。`);
          }
          for (const [otherId, otherSession] of this.sessions) {
            if (otherId !== sessionId && !otherSession.ending && otherSession.task.profileId === profileId && otherSession.claimedTabIds.has(requestedTab)) {
              throw new NativeControlError("NATIVE_SESSION_CONFLICT", `标签页 ${requestedTab} 已由任务 ${otherSession.task.title || otherId}（${otherId}）占用。`);
            }
          }
        }
      }
      const now = this.now();
      const nowIso = new Date(now).toISOString();
      const task = { id: randomUUID(), sessionId, title: params.task?.trim() || sessionId, profileId, browserConnection: "extension", status: "running", attachments: [], outputs: [] } as unknown as BrowserTask;
      // Reserve synchronously before any I/O; two claims cannot overwrite the
      // same session, claim the same tab concurrently, or bind to two Profiles.
      const claimedTabIds = new Set<number>();
      if (params.tabId !== undefined && Number.isSafeInteger(Number(params.tabId))) {
        claimedTabIds.add(Number(params.tabId));
      }
      const session: Session = { task, observationGeneration: 0, queue: Promise.resolve(), epoch: 0, ending: false,
        controller: params.controller?.trim() || "CLI", source: params.source?.trim() || undefined,
        startedAt: nowIso, lastActivityAt: nowIso, lastActivityMs: now, ttlMs, claimedTabIds, strictBackground, pendingRequests: 0,
        lastMethod: "claim", lastRequestId: command.requestId,
        control: { connected: false, owned: false, agent: false, paused: false } };
      this.updateControlState(session, this.bridge.states().find(s => s.profileId === profileId));
      this.sessions.set(sessionId, session);
      try {
        await this.bridge.request(profileId, "claim", {
          sessionId,
          taskTitle: task.title,
          ...(params.tabId !== undefined ? { tabId: params.tabId } : {}),
          ...(params.newTab !== undefined ? { newTab: params.newTab } : {}),
          ...(params.newWindow === true ? { newWindow: true } : {}),
          ...(params.windowWidth !== undefined ? { windowWidth: Number(params.windowWidth) } : {}),
          ...(params.windowHeight !== undefined ? { windowHeight: Number(params.windowHeight) } : {}),
          ...(params.activeTab !== undefined ? { activeTab: params.activeTab } : {}),
          ...(params.useCurrentTab !== undefined ? { useCurrentTab: params.useCurrentTab } : {})
        });
        if (this.sessions.get(sessionId) !== session || session.ending) throw new NativeControlError("NATIVE_SESSION_CONFLICT", "此直接会话已结束或正在结束，请检查 status。");
        const latestState = this.bridge.states().find(s => s.profileId === profileId);
        this.updateControlState(session, latestState);
        this.touchSession(sessionId, session);
        return {
          sessionId,
          profileId,
          strictBackground,
          ...(ttlMs !== undefined ? { ttlMs, expiresAt: new Date(session.lastActivityMs + ttlMs).toISOString() } : {}),
          state: this.viewStateForSession(latestState, sessionId)
        };
      } catch (error) {
        this.clearSessionTtl(session);
        // Failed attach can still reserve the extension owner. Keep its local
        // identity so the caller can release/resume it explicitly.
        const errState = this.viewStateForSession(this.bridge.states().find(s => s.profileId === profileId), sessionId);
        if (this.sessions.get(sessionId) === session && !session.ending && errState?.ownerSessionId !== sessionId) this.sessions.delete(sessionId);
        if (error instanceof NativeControlError) throw error;
        if (/已由另一个任务|占用/.test(String((error as Error)?.message || error))) {
          throw new NativeControlError("NATIVE_SESSION_CONFLICT", String((error as Error)?.message || error));
        }
        throw error;
      }
    }
    if (["history", "cookies.export"].includes(method) && !command.sessionId) return this.bridge.request(this.profile(command.profileId), method, params);
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      if (!command.sessionId && (method === "extension.reload" || method === "cookies.import")) {
        throw new NativeControlError("NATIVE_SESSION_CONFLICT", `${method} 需要先 claim 有效会话（--session）；直接会话不存在或浏览器服务已重启，请重新 claim；不会重放旧动作。`);
      }
      throw new Error("直接会话不存在或浏览器服务已重启，请重新 claim；不会重放旧动作。");
    }
    const task = session.task;
    if (command.profileId && command.profileId !== task.profileId) throw new Error("会话 Profile 不匹配。");
    if (method === 'extension-ui' && params.action === 'status') return this.extensionUi.status(task.sessionId);
    if (method === "control") {
      if (!["handoff", "resume", "complete", "release"].includes(params.action)) throw new NativeControlError("NATIVE_INVALID_REQUEST", "无效的控制动作。");
      if (["complete", "release"].includes(params.action)) {
        if (params.closeCreatedTabs !== undefined && typeof params.closeCreatedTabs !== "boolean") {
          throw new NativeControlError("NATIVE_INVALID_REQUEST", `${params.action} 的 closeCreatedTabs 必须是布尔值。`);
        }
        if (params.ungroup !== undefined && typeof params.ungroup !== "boolean") {
          throw new NativeControlError("NATIVE_INVALID_REQUEST", `${params.action} 的 ungroup 必须是布尔值。`);
        }
        if (session.termination) return session.termination;
        // Invalidate queued resume/actions before awaiting the extension. Keep
        // the reservation until termination succeeds, and allow explicit retry
        // after failure without ever reopening this generation for new work.
        session.ending = true; session.epoch++; task.observation = undefined; this.clearSessionTtl(session); session.debug?.suspend('session-ended'); session.recorder?.suspend('session-ended'); void session.clickFeedback?.cleanup();
        this.extensionUi.cancel(task.sessionId);
        void this.browserCdp.detach(task.sessionId);
        const result = this.activeSessionStorage.run(task.sessionId, async () => {
          if (!this.bridge.states().find(s => s.profileId === task.profileId)?.connected) throw new NativeControlError("NATIVE_DISCONNECTED", "扩展断线，尚未确认会话结束；已保留会话身份。重连后请显式 complete 或 release，不会自动恢复或重放。");
          const controlResult = await this.browser.controlWithResult(task, params.action, undefined, {
            closeCreatedTabs: params.closeCreatedTabs === true,
            ungroup: params.ungroup === true
          });
          if (this.sessions.get(task.sessionId) === session) this.sessions.delete(task.sessionId);
          return {
            state: this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId),
            ...(controlResult && typeof controlResult === "object" ? controlResult : {})
          };
        });
        session.termination = result;
        try { return await result; }
        finally { if (session.termination === result) session.termination = undefined; }
      }
      if (params.action === "handoff") { session.epoch++; session.control.agent = false; session.debug?.suspend('user-control'); session.recorder?.suspend('user-control'); void session.clickFeedback?.cleanup(); this.extensionUi.cancel(task.sessionId); void this.browserCdp.detach(task.sessionId); }
    }
    // Bind permission before joining the service queue. The extension also
    // checks this original token, including if its newer state arrives late.
    const resumeGeneration = method === "control" && params.action === "resume" && !session.ending
      ? this.activeSessionStorage.run(task.sessionId, () => this.browser.controlGeneration(task))
      : undefined;
    const epoch = session.epoch;
    const invoke = (): Promise<unknown> => this.activeSessionStorage.run(task.sessionId, async (): Promise<unknown> => {
      if (this.sessions.get(task.sessionId) !== session || session.ending) throw new NativeControlError("NATIVE_SESSION_CONFLICT", "此直接会话已结束或正在结束，排队操作已取消；请检查 status。");
      if (session.epoch !== epoch) {
        const state = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId);
        const code = !state?.connected ? "NATIVE_DISCONNECTED" : state.controlIssue?.code || "NATIVE_USER_IN_CONTROL";
        throw new NativeControlError(code, state?.controlIssue?.message || "控制状态已改变，排队操作未执行；请检查 status。",
          controlRecovery(code, { stage: "ownership", actionOutcome: "not-executed" }));
      }
      if (method === "control") {
        task.observation = undefined;
        session.baselineInvalidatedReason = "control-changed";
        await this.browser.control(task, params.action, resumeGeneration);
        const latestState = this.bridge.states().find(s => s.profileId === task.profileId);
        this.updateControlState(session, latestState);
        return { state: this.viewStateForSession(latestState, task.sessionId) };
      }
      const state = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId);
      if (!state?.connected) throw new NativeControlError("NATIVE_DISCONNECTED", "扩展断线；请检查 status，不会自动恢复或重放。");
      if (state.ownerSessionId !== task.sessionId) throw new NativeControlError("NATIVE_SESSION_CONFLICT", "浏览器会话已停止或所有者已改变，请检查 status。");
      if (state.ownership !== "agent" || state.pausedByBrowser) {
        if (state.controlIssue) throw new NativeControlError(state.controlIssue.code, state.controlIssue.message);
        throw new NativeControlError("NATIVE_USER_IN_CONTROL", "用户已接管或浏览器已停止，请显式交还后重新观察。");
      }
      if (method === 'extension-ui') {
        task.observation = undefined;
        if (params.action === 'connect') return this.extensionUi.start(task.profileId, task.sessionId, params.extensionId);
        if (params.action === 'observe') return this.extensionUi.observe(task.sessionId);
        if (params.action === 'click') return this.extensionUi.click(task.sessionId, params);
        if (params.action === 'disconnect') return this.extensionUi.disconnect(task.sessionId);
        throw new NativeControlError('NATIVE_INVALID_REQUEST', 'extension-ui 支持 connect/status/observe/click/disconnect。');
      }
      if (this.extensionUi.has(task.sessionId) && !['tabs', 'events'].includes(method)) throw new NativeControlError('NATIVE_EXTENSION_UI_ACTIVE', '请先 extension-ui disconnect，再操作普通网页。');
      const guardedParams = this.enforceStrictBackground(session, method, params);
      if (method === "events") {
        const since = Number(params.since || 0), limit = Math.min(1000, Math.max(1, Number(params.limit) || 100));
        const selected = this.events.filter(e => e.profileId === task.profileId && (!e.sessionId || e.sessionId === task.sessionId) && e.cursor > since);
        const events = selected.slice(0, limit);
        return { events, cursor: events.at(-1)?.cursor ?? this.cursor, hasMore: selected.length > events.length, dropped: since < (this.events[0]?.cursor || this.cursor + 1) - 1 };
      }
      const formatObservedPayload = (
        observation: BrowserObservation,
        options: {
          delta: boolean;
          priorBaseline?: ObservationDeltaBaseline;
          priorInvalidatedReason?: ObservationDeltaFallbackReason;
        }
      ): unknown => {
        const pub = publicNativeObservation(observation, session.observationGeneration) as Record<string, any>;
        const publicCandidates: ObservationDeltaCandidate[] = Array.isArray(pub?.fast?.candidates)
          ? pub.fast.candidates
          : [];
        const documentKey = observation.fast?.document
          ? `${observation.page?.frameId || ""}:${observation.fast.document}`
          : undefined;
        const nextBaseline = buildDeltaBaseline({
          observationVersion: observation.version,
          snapshotGeneration: session.observationGeneration,
          url: observation.url,
          title: observation.title,
          documentKey,
          root: observation.root,
          capturedAtMs: this.now(),
          candidates: publicCandidates,
          snapshot: observation.snapshot
        });
        session.lastObservationBaseline = nextBaseline;
        session.baselineInvalidatedReason = undefined;
        if (!options.delta) return pub;

        const computed = computeObservationDelta(
          options.priorBaseline,
          {
            observationVersion: observation.version,
            snapshotGeneration: session.observationGeneration,
            url: observation.url,
            title: observation.title,
            documentKey,
            root: observation.root,
            candidates: publicCandidates,
            snapshot: observation.snapshot
          },
          {
            nowMs: this.now(),
            ttlMs: this.deltaBaselineTtlMs,
            invalidatedReason: options.priorInvalidatedReason
          }
        );

        if (computed.mode === "fallback") {
          return {
            ...pub,
            observationVersion: observation.version,
            delta: true,
            deltaFallback: true,
            deltaFallbackReason: computed.deltaFallbackReason,
            ...(computed.previousObservationVersion ? { previousObservationVersion: computed.previousObservationVersion } : {}),
            ...(computed.previousSnapshotGeneration !== undefined ? { previousSnapshotGeneration: computed.previousSnapshotGeneration } : {})
          };
        }
        if (computed.mode === "unchanged") {
          return {
            delta: true,
            unchanged: true,
            version: observation.version,
            observationVersion: observation.version,
            previousObservationVersion: computed.previousObservationVersion,
            snapshotGeneration: session.observationGeneration,
            ...(computed.previousSnapshotGeneration !== undefined ? { previousSnapshotGeneration: computed.previousSnapshotGeneration } : {}),
            at: observation.at,
            url: observation.url,
            title: observation.title,
            ...(observation.root ? { root: observation.root } : {}),
            refCount: computed.refCount,
            ...(observation.availability ? { availability: observation.availability } : {}),
            ...(observation.screenshotDataUrl ? { screenshotDataUrl: observation.screenshotDataUrl } : {}),
            ...(observation.screenshotPath ? { screenshotPath: observation.screenshotPath } : {})
          };
        }
        return {
          delta: true,
          unchanged: false,
          version: observation.version,
          observationVersion: observation.version,
          previousObservationVersion: computed.previousObservationVersion,
          snapshotGeneration: session.observationGeneration,
          ...(computed.previousSnapshotGeneration !== undefined ? { previousSnapshotGeneration: computed.previousSnapshotGeneration } : {}),
          at: observation.at,
          url: observation.url,
          title: observation.title,
          ...(observation.root ? { root: observation.root } : {}),
          counts: computed.counts,
          added: computed.added,
          changed: computed.changed,
          removed: computed.removed,
          ...(computed.truncated ? { truncated: true, omitted: computed.omitted } : {}),
          ...(computed.contentChanged ? { contentChanged: true, contentDelta: computed.contentDelta } : {}),
          ...(observation.availability ? { availability: observation.availability } : {}),
          ...(observation.screenshotDataUrl ? { screenshotDataUrl: observation.screenshotDataUrl } : {}),
          ...(observation.screenshotPath ? { screenshotPath: observation.screenshotPath } : {})
        };
      };
      if (method === "observe" || method === "read") {
        const deltaRequested = method === "observe" ? parseDeltaFlag(params, "observe") : false;
        const observeRoot = method === "observe" ? parseObserveRoot(params) : undefined;
        const allowActivate = params.allowActivate === true && method === "observe" && params.screenshot === true;
        const priorBaseline = session.lastObservationBaseline;
        const priorInvalidatedReason = session.baselineInvalidatedReason;
        const runObserve = () => method === "read"
          ? this.browser.readPage(task, params)
          : this.browser.observe(task, params.screenshot === true, false, { allowActivate, ...(observeRoot ? { root: observeRoot } : {}) });
        const observation = allowActivate
          ? await this.withFocusLock(task.profileId, task.sessionId, runObserve)
          : await runObserve();
        if (observeRoot && !observation.root) observation.root = observeRoot;
        task.observation = observation;
        session.observationGeneration++;
        return formatObservedPayload(observation, {
          delta: deltaRequested,
          priorBaseline,
          priorInvalidatedReason
        });
      }
      if (method === "site") return this.browser.siteAdapter(task, params, () => {
        if (session.ending || session.epoch !== epoch || this.sessions.get(task.sessionId) !== session) throw new NativeControlError("NATIVE_USER_IN_CONTROL", "会话已改变，网站适配读取停止。");
      });
      const evalInTab = async (expression: string) => {
        const res = this.browserCdp.has(task.sessionId)
          ? await this.browserCdp.sendCdp(task.sessionId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, undefined, 15000)
          : await this.bridge.request(task.profileId, "cdp", { sessionId: task.sessionId, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }, 15000);
        if (res?.exceptionDetails) {
          throw new NativeControlError("NATIVE_BROWSER_ERROR", `页面脚本执行失败：${res.exceptionDetails.exception?.description || res.exceptionDetails.text || "unknown error"}`);
        }
        return res?.result?.value;
      };
      const waitForPageSettled = async (options: SettledWaitOptions = {}): Promise<SettledWaitResult> => {
        const normalized = normalizeSettledWaitOptions(options, (msg) => {
          throw new NativeControlError("NATIVE_INVALID_REQUEST", msg);
        });
        const started = Date.now();
        try {
          const res = await evalInTab(buildSettledWaitScript(normalized));
          if (res && typeof res === "object" && typeof (res as SettledWaitResult).settled === "boolean") {
            return res as SettledWaitResult;
          }
          return {
            settled: true,
            timedOut: false,
            reason: "fallback",
            elapsedMs: Date.now() - started,
            quietMs: normalized.quietMs,
            maxWaitMs: normalized.maxWaitMs,
            mutationCount: 0,
            completedRequests: 0,
            pendingRequests: 0,
            scrollEvents: 0
          };
        } catch {
          return {
            settled: false,
            timedOut: false,
            reason: "navigated",
            elapsedMs: Date.now() - started,
            quietMs: normalized.quietMs,
            maxWaitMs: normalized.maxWaitMs,
            mutationCount: 0,
            completedRequests: 0,
            pendingRequests: 0,
            scrollEvents: 0
          };
        }
      };
      const armActionWindow = async (): Promise<{ actionStartedAt: number; errorSeq?: number; debugCursor?: number }> => {
        const debugCursor = session.debug?.status().active ? session.debug.currentSequence() : undefined;
        try {
          const mark = await evalInTab(buildSettleTrackerInstallScript());
          if (mark && typeof mark === "object" && typeof mark.actionStartedAt === "number") {
            return {
              actionStartedAt: mark.actionStartedAt,
              errorSeq: typeof mark.errorSeq === "number" ? mark.errorSeq : 0,
              debugCursor
            };
          }
        } catch {
          // Best-effort tracker arming; mocked/restricted tabs still execute cleanly.
        }
        return { actionStartedAt: Date.now(), debugCursor };
      };
      const collectInlineErrorsForWindow = async (windowMark: { errorSeq?: number; debugCursor?: number }): Promise<InlineActionErrors | undefined> => {
        const pageErrors: RawInlinePageError[] = [];
        const httpErrors: RawInlineHttpError[] = [];
        if (windowMark.debugCursor !== undefined && session.debug?.status().active) {
          const sum = session.debug.summary({ sinceCursor: windowMark.debugCursor });
          for (const item of sum.pageErrors.items) {
            pageErrors.push({ kind: "pageerror", message: item.text, url: item.url, line: item.line });
          }
          for (const item of sum.console.recentErrors) {
            pageErrors.push({ kind: "console", message: item.text, url: item.url, line: item.line });
          }
          for (const req of sum.network.failedRequests) {
            httpErrors.push({ status: req.status, method: req.method, url: req.url, message: req.failure || req.statusText });
          }
        }
        if (windowMark.errorSeq !== undefined) {
          try {
            const drained = await evalInTab(buildInlineErrorDrainScript(windowMark.errorSeq));
            if (drained && typeof drained === "object") {
              for (const item of Array.isArray(drained.pageErrors) ? drained.pageErrors : []) {
                if (!item || typeof item.message !== "string") continue;
                if (!pageErrors.some((p) => p.message === item.message)) {
                  pageErrors.push({
                    kind: item.kind === "console" ? "console" : "pageerror",
                    message: item.message,
                    ...(typeof item.url === "string" ? { url: item.url } : {}),
                    ...(typeof item.line === "number" ? { line: item.line } : {})
                  });
                }
              }
              for (const item of Array.isArray(drained.httpErrors) ? drained.httpErrors : []) {
                if (!item) continue;
                const status = typeof item.status === "number" ? item.status : undefined;
                const url = typeof item.url === "string" ? item.url : "";
                if (!httpErrors.some((h) => h.url === url && h.status === status)) {
                  httpErrors.push({
                    ...(status !== undefined ? { status } : {}),
                    ...(typeof item.method === "string" ? { method: item.method } : {}),
                    url,
                    ...(typeof item.message === "string" ? { message: item.message } : {})
                  });
                }
              }
            }
          } catch {
            // Page may have navigated or closed; keep any CDP debug errors already collected.
          }
        }
        return buildInlineActionErrors({ pageErrors, httpErrors });
      };
      const finishAction = async (
        result: unknown,
        options: {
          delta?: boolean;
          priorBaseline?: ObservationDeltaBaseline;
          priorInvalidatedReason?: ObservationDeltaFallbackReason;
          windowMark?: { actionStartedAt: number; errorSeq?: number; debugCursor?: number };
        } = {}
      ) => {
        const windowMark = options.windowMark;
        const feedbackEpoch = session.epoch;
        const tabId = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId)?.tabId;
        const feedback = await observeAfterBrowserAction({
          check: () => {
            const current = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId);
            if (session.ending || this.sessions.get(task.sessionId) !== session || session.epoch !== feedbackEpoch ||
                !current?.connected || current.ownerSessionId !== task.sessionId || current.ownership !== 'agent' || current.pausedByBrowser || current.tabId !== tabId)
              throw new NativeControlError('NATIVE_USER_IN_CONTROL', '操作后的控制状态已改变。');
          },
          waitForSettle: () => waitForPageSettled({ actionStartedAt: windowMark?.actionStartedAt }),
          observe: () => this.browser.observe(task, false, false),
          invalidate: () => this.browser.resetObservation(task)
        });
        if (feedback.observation) {
          task.observation = feedback.observation;
          session.observationGeneration++;
        }
        const inlineErrors = windowMark ? await collectInlineErrorsForWindow(windowMark) : undefined;
        return {
          result,
          ...feedback,
          observation: feedback.observation
            ? formatObservedPayload(feedback.observation, {
                delta: options.delta === true,
                priorBaseline: options.priorBaseline ?? session.lastObservationBaseline,
                priorInvalidatedReason: options.priorInvalidatedReason ?? session.baselineInvalidatedReason
              })
            : undefined,
          ...(inlineErrors ? { inlineErrors } : {})
        };
      };
      const runWait = async (waitParams: Record<string, unknown>, defaultSelectorState: SelectorWaitState) => {
        if (waitParams.settled === true) {
          const settled = await waitForPageSettled({
            ...(waitParams.quietMs !== undefined ? { quietMs: Number(waitParams.quietMs) } : {}),
            ...(waitParams.maxWaitMs !== undefined ? { maxWaitMs: Number(waitParams.maxWaitMs) } : {})
          });
          return { waited: true, ...settled };
        }
        const ms = waitParams.ms !== undefined ? Number(waitParams.ms) : undefined;
        if (ms !== undefined) {
          if (!Number.isFinite(ms) || ms < 0 || ms > 30000) throw new NativeControlError("NATIVE_INVALID_REQUEST", "wait ms 必须在 0–30000 之间。");
          await new Promise((r) => setTimeout(r, ms));
          return { waited: true, waitedMs: ms };
        }
        const timeoutMs = Math.min(30000, Math.max(100, Number(waitParams.timeoutMs ?? waitParams.timeout ?? 10000)));
        const deadline = Date.now() + timeoutMs;
        while (true) {
          if (typeof waitParams.text === "string") {
            const matched = await evalInTab(`String(document.body?.innerText || "").includes(${JSON.stringify(waitParams.text)})`);
            if (matched) return { waited: true, matched: "text", text: waitParams.text };
          } else if (typeof waitParams.selector === "string") {
            let selectorState: SelectorWaitState = defaultSelectorState;
            if (waitParams.visible === true) {
              selectorState = "visible";
            } else if (waitParams.state !== undefined) {
              const rawState = String(waitParams.state);
              if (!["attached", "detached", "visible", "hidden"].includes(rawState)) {
                throw new NativeControlError("NATIVE_INVALID_REQUEST", "wait state 必须为 attached、detached、visible 或 hidden。");
              }
              selectorState = rawState as SelectorWaitState;
            }
            const probe = await evalInTab(buildSelectorWaitStateScript(waitParams.selector, selectorState));
            if (probe && typeof probe === "object" && probe.error) {
              throw new NativeControlError("NATIVE_INVALID_REQUEST", `无效选择器 "${waitParams.selector}"：${probe.error}`);
            }
            if (probe && typeof probe === "object" && probe.matched === true) {
              return {
                waited: true,
                matched: "selector",
                selector: waitParams.selector,
                state: selectorState,
                ...(selectorState === "visible" ? { visible: true } : {})
              };
            }
          } else if (typeof waitParams.url === "string") {
            const actualUrl = String(await evalInTab("location.href") || "");
            const matched = /[*?]/.test(waitParams.url) ? globToRegExp(waitParams.url).test(actualUrl) : actualUrl.includes(waitParams.url);
            if (matched) return { waited: true, matched: "url", url: actualUrl };
          } else if (typeof waitParams.fn === "string") {
            const matched = await evalInTab(`Boolean((() => (${waitParams.fn}))())`);
            if (matched) return { waited: true, matched: "fn" };
          } else {
            throw new NativeControlError("NATIVE_INVALID_REQUEST", "wait 需要 settled、ms、text、selector、url 或 fn。");
          }
          if (Date.now() >= deadline) {
            throw new NativeControlError("NATIVE_BROWSER_ERROR", `wait 超时（${timeoutMs}ms）。`);
          }
          await new Promise((r) => setTimeout(r, 120));
        }
      };
      if (method === "wait") {
        return runWait(params, "visible");
      }
      if (method === "dialog") {
        const accept = typeof params.accept === "boolean"
          ? params.accept
          : params.action === "accept"
            ? true
            : params.action === "dismiss"
              ? false
              : undefined;
        if (typeof accept !== "boolean") throw new NativeControlError("NATIVE_INVALID_REQUEST", "dialog 需要布尔值 accept 或 action: accept/dismiss。");
        task.observation = undefined;
        const windowMark = await armActionWindow();
        const dialogResult = this.browserCdp.has(task.sessionId)
          ? await this.browserCdp.handleDialog(task.sessionId, accept, typeof params.promptText === "string" ? params.promptText : undefined)
          : await this.bridge.request(task.profileId, "dialog", {
              sessionId: task.sessionId,
              accept,
              ...(typeof params.promptText === "string" ? { promptText: params.promptText } : {})
            });
        return finishAction(dialogResult, { windowMark });
      }
      if (method === "act") {
        const deltaRequested = parseDeltaFlag(params, "act");
        const priorBaseline = session.lastObservationBaseline;
        const priorInvalidatedReason = session.baselineInvalidatedReason;
        const windowMark = await armActionWindow();
        const { result, metadata } = await executeNativeBrowserAct({
          params,
          task,
          getGeneration: () => session.observationGeneration,
          observeFresh: async () => {
            const fresh = await this.browser.observe(task, false, false);
            task.observation = fresh;
            session.observationGeneration++;
            return fresh;
          },
          checkLiveVisibility: (ref) => this.browser.checkRefVisibility(task, ref),
          executeAction: (actionPayload) => this.browser.execute(task, actionPayload as any),
          uploadFiles: (ref, files) => this.browser.uploadFiles(task, ref, files),
          consumeObservation: () => { task.observation = undefined; }
        });
        return { ...metadata, ...await finishAction(result, { delta: deltaRequested, priorBaseline, priorInvalidatedReason, windowMark }) };
      }
      if (method === "fill-secret") {
        const ref = typeof params.ref === "string" ? params.ref.trim() : "";
        if (!ref) {
          throw new NativeControlError("NATIVE_INVALID_REQUEST", "fill-secret 需要非空目标元素引用或选择器 ref。");
        }
        if (params.value !== undefined || params.password !== undefined || params.plaintext !== undefined) {
          throw new NativeControlError("VAULT_PLAINTEXT_ARGV_FORBIDDEN", "fill-secret 禁止传入明文凭据；请仅传递 secretAlias 或 template。");
        }
        const rawTemplate = typeof params.template === "string" ? params.template : undefined;
        let secretAlias: string | undefined;
        let template: string | undefined;
        if (rawTemplate !== undefined) {
          try {
            validateVaultTemplate(rawTemplate);
            template = rawTemplate;
          } catch (error) {
            throw new NativeControlError(
              error instanceof VaultError ? error.code : "VAULT_INVALID_ARGUMENT",
              error instanceof Error ? error.message : "无效的 vault 模板。"
            );
          }
        } else {
          try {
            secretAlias = assertValidVaultAlias(params.secretAlias ?? params.secret);
          } catch (error) {
            throw new NativeControlError("VAULT_INVALID_ALIAS", error instanceof Error ? error.message : "无效的 vault 别名。");
          }
        }
        const isObsRef = /^@?(?:e\d+|f\d+e\d+)$/.test(ref);
        if (isObsRef) {
          const resolvedVersion =
            params.useLatestVersion === true && params.version === undefined
              ? task.observation?.version
              : params.version;
          if (!task.observation || resolvedVersion !== task.observation.version) {
            throw new NativeControlError(
              "NATIVE_OBSERVATION_STALE",
              params.useLatestVersion === true
                ? "请先运行 observe 获取当前页面元素引用（ref），再执行 fill-secret。"
                : "fill-secret 使用元素引用时必须携带最近 observe 返回的 observation.version。"
            );
          }
        }
        const totp = params.totp === true;
        const clear = params.clear === true;
        const submit = params.submit === true;
        try {
          return await this.browser.fillSecret(task, {
            ref,
            vaultStore: this.vaultStore,
            secretAlias,
            template,
            totp,
            clear,
            submit
          });
        } catch (error) {
          const msg = redactSecretText(error instanceof Error ? error.message : String(error));
          const code = error instanceof VaultError ? error.code : (error as { code?: string })?.code || "NATIVE_BROWSER_ERROR";
          throw new NativeControlError(code, msg);
        } finally {
          task.observation = undefined;
        }
      }
      if (method === "action" || method === "pointer") {
        const deltaRequested = method === "action" ? parseDeltaFlag(params, "action") : false;
        const priorBaseline = session.lastObservationBaseline;
        const priorInvalidatedReason = session.baselineInvalidatedReason;
        const resolvedVersion =
          method === "action" && params.useLatestVersion === true && params.version === undefined
            ? task.observation?.version
            : params.version;
        if (!task.observation || resolvedVersion !== task.observation.version) {
          throw new NativeControlError(
            "NATIVE_OBSERVATION_STALE",
            params.useLatestVersion === true
              ? "请先运行 observe 获取当前页面元素引用（ref），再执行 click/fill。"
              : "动作必须携带最近 observe/read 或动作返回的 observation.version；观察不可用或交还控制后请重新观察。"
          );
        }
        const observation = task.observation;
        const windowMark = await armActionWindow();
        let result: unknown;
        try {
          if (method === "pointer") {
            const pointer = (this.browser as any).pointer;
            if (!pointer) throw new Error("当前执行器尚不支持坐标操作。");
            if (session.recorder?.hasPointerOverlay() && Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))) {
              if (params.kind === "click") await session.recorder.animateClickAt(Number(params.x), Number(params.y));
              else await session.recorder.animatePointerTo(Number(params.x), Number(params.y));
            }
            result = await pointer.call(this.browser, task, params);
          } else {
            const { useLatestVersion: _u, delta: _d, diff: _df, ...cleanParams } = params;
            if (cleanParams.kind === "upload" && cleanParams.files !== undefined) {
              const action = parseCommonBrowserAction({ ...cleanParams, version: observation.version });
              result = await this.browser.uploadFiles(task, action.ref!, action.files!);
            } else {
              result = await this.browser.execute(task, { effect: "edit", summary: "外部 Agent 直接操作", ...cleanParams, version: observation.version });
            }
          }
        } finally { task.observation = undefined; }
        return finishAction(result, { delta: deltaRequested, priorBaseline, priorInvalidatedReason, windowMark });
      }
      if (method === "screenshot") {
        const invalidShot = (message: string): never => { throw new NativeControlError("NATIVE_INVALID_REQUEST", message); };
        const hasRedline = guardedParams.redline !== undefined;
        const containerSel = typeof guardedParams.container === "string" && guardedParams.container.trim()
          ? guardedParams.container.trim()
          : typeof guardedParams.selector === "string" && guardedParams.selector.trim()
            ? guardedParams.selector.trim()
            : undefined;
        const explicitPad = guardedParams.contextPadding !== undefined ? parseContextPadding(guardedParams.contextPadding, invalidShot) : undefined;
        const { redline: _r, selector: _s, container: _c, contextPadding: _cp, redlineTitle: _rt, ...cleanCaptureParams } = guardedParams;

        const runCapture = (captureArgs: Record<string, unknown>) =>
          captureArgs.allowActivate === true
            ? this.withFocusLock(task.profileId, task.sessionId, () => this.browser.screenshot(task, captureArgs))
            : this.browser.screenshot(task, captureArgs);

        if (!hasRedline && !containerSel) {
          return runCapture(cleanCaptureParams);
        }

        const overlayId = `profilepilot-redline-${randomUUID()}`;
        let redlineResult: RedlineInjectResult | undefined;
        let clip: RedlineRect | undefined;
        let cdpClip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

        try {
          if (hasRedline) {
            const spec = normalizeRedlineSpec(params.redline, invalidShot);
            const script = buildRedlineInjectScript(overlayId, spec, {
              fullPage: false,
              scrollIntoView: true,
              fallbackContainer: containerSel,
              explicitContextPadding: explicitPad
            });
            redlineResult = (await evalInTab(script)) as RedlineInjectResult;
            if (!redlineResult || redlineResult.targetCount === 0) {
              throw new NativeControlError(
                "NATIVE_ELEMENT_NOT_FOUND",
                `未找到可测量的 redline 目标元素：${redlineResult?.missingSelectors?.join(", ") || "none"}`
              );
            }
            if (redlineResult.suggestedClip) {
              clip = redlineResult.suggestedClip;
              cdpClip = {
                x: clip.x + (redlineResult.viewport?.scrollX || 0),
                y: clip.y + (redlineResult.viewport?.scrollY || 0),
                width: clip.width,
                height: clip.height,
                scale: 1
              };
            }
          } else if (containerSel) {
            const cropInfo = (await evalInTab(buildElementCropRectScript(containerSel, {
              fullPage: false,
              contextPadding: explicitPad ?? 0
            }))) as { error?: string; clip?: RedlineRect; viewport?: { scrollX: number; scrollY: number } };
            if (cropInfo?.error || !cropInfo?.clip) {
              throw new NativeControlError(
                "NATIVE_ELEMENT_NOT_FOUND",
                `无法定位截图目标元素 "${containerSel}"（${cropInfo?.error || "not_found"}）`
              );
            }
            clip = cropInfo.clip;
            cdpClip = {
              x: clip.x + (cropInfo.viewport?.scrollX || 0),
              y: clip.y + (cropInfo.viewport?.scrollY || 0),
              width: clip.width,
              height: clip.height,
              scale: 1
            };
          }

          const shot = await runCapture({
            ...cleanCaptureParams,
            ...(cdpClip ? { clip: cdpClip } : {})
          });
          return {
            ...shot,
            ...(clip ? { clip } : {}),
            ...(redlineResult
              ? {
                  redline: {
                    targetCount: redlineResult.targetCount,
                    missingSelectors: redlineResult.missingSelectors,
                    measurements: redlineResult.measurements,
                    gaps: redlineResult.gaps,
                    overlayRemoved: true
                  }
                }
              : {})
          };
        } finally {
          if (hasRedline) {
            await evalInTab(buildRedlineCleanupScript(overlayId)).catch(() => {});
          }
        }
      }
      const ensureDebugSession = () => {
        if (!state.capabilities?.includes('debugCapture')) {
          throw new NativeControlError('NATIVE_EXTENSION_UPDATE_REQUIRED', 'Network 调试需要扩展 0.2.14+；请更新/重新加载 ProfilePilot 扩展后再试。');
        }
        if (!session.debug) {
          const check = () => {
            const now = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId);
            if (session.ending || this.sessions.get(task.sessionId) !== session || session.debugEpoch !== session.epoch || !now?.connected || now.ownerSessionId !== task.sessionId || now.ownership !== 'agent' || now.pausedByBrowser || now.tabId !== session.debugTab)
              throw new NativeControlError('NATIVE_USER_IN_CONTROL', '调试采集已停止；请检查控制状态。');
          };
          session.debug = new BrowserDebugSession({
            check,
            send: (cdpMethod, cdpParams, cdpSessionId) => {
              check();
              if (this.browserCdp.has(task.sessionId)) {
                return this.browserCdp.sendCdp(task.sessionId, cdpMethod, (cdpParams as Record<string, unknown>) || {}, cdpSessionId);
              }
              return this.bridge.request(task.profileId, 'cdp', { sessionId: task.sessionId, method: cdpMethod, params: cdpParams, cdpSessionId, debugCapture: true });
            }
          }, path.join(this.root, 'native-control-artifacts', task.sessionId));
        }
        session.debugEpoch = epoch;
        session.debugTab = state.tabId;
        session.debug.bindTarget(String(state.tabId));
        session.debug.setFrameSessions([...(session.debugFrames?.values() || [])]);
        return session.debug;
      };
      if (['debug','network','route','console','errors','trace','profiler'].includes(method)) {
        return ensureDebugSession().command(method, params);
      }
      if (method === "assert") {
        return runBrowserAssertions(params, {
          evaluate: evalInTab,
          getDebugSummary: (sinceCursor) => session.debug?.summary({ sinceCursor })
        });
      }
      if (method === "record" || method === "batch") {
        const artifactsDir = path.join(this.root, "artifacts");
        const normalizeRef = (value: unknown) => {
          if (typeof value !== "string" || !value.trim()) {
            throw new NativeControlError("NATIVE_INVALID_REQUEST", "ref 必须是非空字符串（例如 e1 或 @e1）。");
          }
          return value.trim().replace(/^@/, "");
        };
        const runBatchStep = async (
          step: BatchStep,
          debugSession?: BrowserDebugSession,
          startCursor = 0
        ): Promise<{ ok: boolean; result: unknown; error?: string; code?: string }> => {
          if (step.op === "open") {
            const parsedUrl = parseAllowedBrowserUrl(step.url, "open");
            let navResult: any;
            try {
              if (isPrivilegedBrowserUrl(parsedUrl.href)) {
                navResult = await this.browserCdp.open(task.profileId, task.sessionId, parsedUrl.href, state.tabId ?? 1, { newTab: false });
              } else {
                if (this.browserCdp.has(task.sessionId)) await this.browserCdp.detach(task.sessionId);
                navResult = await this.bridge.request(task.profileId, "open", { url: parsedUrl.href, sessionId: task.sessionId });
                if (navResult?.errorText) throw new NativeControlError("NATIVE_BROWSER_ERROR", `导航失败：${navResult.errorText}`);
              }
            } finally {
              this.browser.resetObservation(task);
            }
            const fb = await finishAction(navResult);
            return { ok: true, result: { url: parsedUrl.href, version: (fb.observation as any)?.version, title: (fb.observation as any)?.title } };
          }
          if (step.op === "wait") {
            const waitOutcome = await runWait(step, "attached");
            return { ok: true, result: waitOutcome };
          }
          if (step.op === "observe") {
            if (session.strictBackground && (step.safeActivate === true || step.foreground === true) && step.allowActivate !== true) {
              throw new NativeControlError(
                "NATIVE_STRICT_BACKGROUND_BLOCKED",
                "服务端 --strict-background 已阻止 batch observe 中未授权的前台激活请求；请显式传入 allowActivate: true。"
              );
            }
            const wantShot = step.screenshot === true || typeof step.output === "string" || typeof step.path === "string" || typeof step.out === "string";
            const obs = await this.browser.observe(task, wantShot, false, { allowActivate: step.allowActivate === true });
            task.observation = obs;
            session.observationGeneration++;
            const pub: any = publicNativeObservation(obs, session.observationGeneration);
            const targetOut = (step.output ?? step.out ?? step.path) as string | undefined;
            if (wantShot && typeof pub?.screenshotDataUrl === "string" && pub.screenshotDataUrl.startsWith("data:image/png;base64,")) {
              const written = await writeScreenshotOutput({
                data: pub.screenshotDataUrl,
                outputPath: targetOut,
                artifactsDir,
                mimeType: "image/png",
                defaultExtension: "png",
                allowOverwriteExplicit: true
              });
              pub.screenshotDataUrl = undefined;
              pub.screenshotPath = written.path;
            }
            return { ok: true, result: pub };
          }
          if (step.op === "click" || step.op === "fill" || step.op === "press" || step.op === "scroll") {
            if (!task.observation) {
              task.observation = await this.browser.observe(task, false, false);
            }
            const observation = task.observation;
            const actionPayload: Record<string, unknown> = {
              effect: "edit",
              summary: `batch:${step.op}`,
              kind: step.op,
              version: observation.version
            };
            if (step.op === "click") {
              actionPayload.ref = normalizeRef(step.ref);
            } else if (step.op === "fill") {
              actionPayload.ref = normalizeRef(step.ref);
              actionPayload.value = String(step.value ?? step.text ?? "");
            } else if (step.op === "press") {
              if (step.ref !== undefined) actionPayload.ref = normalizeRef(step.ref);
              actionPayload.value = String(step.key ?? step.value ?? "");
            } else if (step.op === "scroll") {
              actionPayload.value = String(step.direction ?? step.value ?? "down");
            }
            let execResult: unknown;
            try {
              execResult = await this.browser.execute(task, actionPayload as any);
            } finally {
              task.observation = undefined;
            }
            const fb = await finishAction(execResult);
            return { ok: true, result: { message: execResult, version: (fb.observation as any)?.version } };
          }
          if (step.op === "screenshot") {
            if (session.strictBackground && (step.safeActivate === true || step.foreground === true) && step.allowActivate !== true) {
              throw new NativeControlError(
                "NATIVE_STRICT_BACKGROUND_BLOCKED",
                "服务端 --strict-background 已阻止 batch screenshot 中未授权的前台激活请求；请显式传入 allowActivate: true。"
              );
            }
            const shot = step.allowActivate === true
              ? await this.withFocusLock(task.profileId, task.sessionId, () => this.browser.screenshot(task, { allowActivate: true }))
              : await this.browser.screenshot(task, {});
            const targetOut = (step.path ?? step.out ?? step.output) as string | undefined;
            const written = await writeScreenshotOutput({
              data: shot.data,
              outputPath: targetOut,
              artifactsDir,
              mimeType: "image/png",
              defaultExtension: "png",
              allowOverwriteExplicit: true
            });
            return { ok: true, result: { path: written.path, capturedAt: shot.capturedAt, stable: shot.stable } };
          }
          if (step.op === "assert") {
            const { op: _op, ...assertCfg } = step;
            const evalRes = await runBrowserAssertions({ sinceCursor: startCursor, ...assertCfg }, {
              evaluate: evalInTab,
              getDebugSummary: (since) => debugSession?.summary({ sinceCursor: since })
            });
            return {
              ok: evalRes.passed,
              result: evalRes,
              ...(evalRes.passed ? {} : { code: "NATIVE_ASSERTION_FAILED", error: evalRes.failures.map((f) => f.reason || f.name).join("; ") })
            };
          }
          if (step.op === "route") {
            const { op: _op, ...routeParams } = step;
            const action = routeParams.clear === true ? "unroute" : (routeParams.action || "route");
            const res = await ensureDebugSession().command("route", { ...routeParams, action });
            return { ok: true, result: res };
          }
          if (step.op === "network") {
            const { op: _op, ...netParams } = step;
            const res = await ensureDebugSession().command("network", netParams);
            return { ok: true, result: res };
          }
          if (step.op === "eval") {
            if (typeof step.expression !== "string" || !step.expression.trim()) {
              throw new NativeControlError("NATIVE_INVALID_REQUEST", "eval 步骤需要非空 expression。");
            }
            const value = await evalInTab(step.expression);
            return { ok: true, result: { value } };
          }
          throw new NativeControlError("NATIVE_INVALID_REQUEST", `不支持的 batch 步骤：${step.op}`);
        };

        if (method === "record") {
          const recAction = typeof params.action === "string" ? params.action : "status";
          if (!["start", "stop", "status", "run"].includes(recAction)) {
            throw new NativeControlError("NATIVE_INVALID_REQUEST", "record 支持 start、stop、status 或 run。");
          }
          const checkRecorder = () => {
            const now = this.viewStateForSession(this.bridge.states().find(s => s.profileId === task.profileId), task.sessionId);
            if (session.ending || this.sessions.get(task.sessionId) !== session || !now?.connected || now.ownerSessionId !== task.sessionId || now.ownership !== "agent" || now.pausedByBrowser) {
              throw new NativeControlError("NATIVE_USER_IN_CONTROL", "录制已停止；请检查控制状态。");
            }
          };
          const recordTransport = {
            check: checkRecorder,
            send: (cdpMethod: string, cdpParams: Record<string, unknown> = {}) => {
              checkRecorder();
              if (this.browserCdp.has(task.sessionId)) {
                return this.browserCdp.sendCdp(task.sessionId, cdpMethod, cdpParams);
              }
              return this.bridge.request(task.profileId, "cdp", {
                sessionId: task.sessionId,
                method: cdpMethod,
                params: cdpParams,
                debugCapture: true
              });
            }
          };
          if (!session.recorder) {
            session.recorder = new BrowserTabRecorder(recordTransport, path.join(this.root, "native-control-artifacts", task.sessionId));
          }
          const fallbackFrame = async () => {
            try {
              const cap = await this.browser.screenshot(task, { format: "jpeg", quality: 90 });
              return typeof cap?.data === "string" ? cap.data : undefined;
            } catch {
              return undefined;
            }
          };
          if (recAction === "status") {
            return { ...session.recorder.status(), clickFeedback: Boolean(session.clickFeedback?.isInstalled()) };
          }
          const invalidRec = (msg: string): never => { throw new NativeControlError("NATIVE_INVALID_REQUEST", msg); };
          const parsedQuality = parseRecordQualityOption(params.quality, invalidRec);
          const qualityPreset: RecordQualityPreset | undefined =
            params.qualityPreset === "hd" || params.qualityPreset === "standard"
              ? params.qualityPreset
              : parsedQuality.qualityPreset;
          if (recAction === "run") {
            const plan = normalizeBatchPlan(params, typeof params.bail === "boolean" ? params.bail : undefined);
            session.recorderTab = state.tabId;
            return runOrchestratedRecording({
              recorder: session.recorder,
              clickFeedbackTransport: recordTransport,
              outputPath: typeof params.outputPath === "string" ? params.outputPath : typeof params.path === "string" ? params.path : undefined,
              format: params.format as RecordFormat | undefined,
              qualityPreset,
              quality: parsedQuality.quality,
              crisp: typeof params.crisp === "boolean" ? params.crisp : undefined,
              fps: params.fps !== undefined ? Number(params.fps) : undefined,
              maxWidth: params.maxWidth !== undefined ? Number(params.maxWidth) : undefined,
              maxHeight: params.maxHeight !== undefined ? Number(params.maxHeight) : undefined,
              maxDurationSec: params.maxDurationSec !== undefined ? Number(params.maxDurationSec) : undefined,
              tabId: state.tabId,
              cursor: typeof params.cursor === "boolean" ? params.cursor : undefined,
              ripple: typeof params.ripple === "boolean" ? params.ripple : undefined,
              clickFeedback: typeof params.clickFeedback === "boolean" ? params.clickFeedback : undefined,
              gif: typeof params.gif === "boolean" ? params.gif : undefined,
              gifPath: typeof params.gifPath === "string" ? params.gifPath : undefined,
              bail: plan.bail,
              keepTempOnError: params.keepTempOnError === true,
              fallbackFrame,
              steps: plan.steps.map((step) => ({
                label: step.op,
                execute: () => runBatchStep(step)
              }))
            });
          }
          if (recAction === "start") {
            const resolvedQuality = resolveRecordQualityConfig({
              qualityPreset,
              crisp: typeof params.crisp === "boolean" ? params.crisp : undefined,
              fps: params.fps !== undefined ? Number(params.fps) : undefined,
              quality: parsedQuality.quality,
              maxWidth: params.maxWidth !== undefined ? Number(params.maxWidth) : undefined,
              maxHeight: params.maxHeight !== undefined ? Number(params.maxHeight) : undefined
            });
            session.recorderTab = state.tabId;
            const started = await session.recorder.start({
              format: params.format as RecordFormat | undefined,
              outputPath: typeof params.outputPath === "string" ? params.outputPath : typeof params.path === "string" ? params.path : undefined,
              fps: resolvedQuality.fps,
              quality: resolvedQuality.quality,
              maxWidth: resolvedQuality.maxWidth,
              maxHeight: resolvedQuality.maxHeight,
              maxDurationSec: params.maxDurationSec !== undefined ? Number(params.maxDurationSec) : undefined,
              cursor: typeof params.cursor === "boolean" ? params.cursor : undefined,
              ripple: typeof params.ripple === "boolean" ? params.ripple : undefined,
              gif: typeof params.gif === "boolean" ? params.gif : undefined,
              gifPath: typeof params.gifPath === "string" ? params.gifPath : undefined,
              crisp: resolvedQuality.crisp,
              tabId: state.tabId
            });
            let clickFeedbackInstalled = false;
            if (params.clickFeedback === true) {
              session.clickFeedback = new ClickFeedbackController(recordTransport);
              clickFeedbackInstalled = await session.clickFeedback.install();
            }
            return {
              ...started,
              qualityPreset: resolvedQuality.qualityPreset,
              ...(typeof params.clickFeedback === "boolean" ? { clickFeedback: clickFeedbackInstalled } : {})
            };
          }
          try {
            return await session.recorder.stop({
              outputPath: typeof params.outputPath === "string" ? params.outputPath : typeof params.path === "string" ? params.path : undefined,
              format: params.format as RecordFormat | undefined,
              gif: typeof params.gif === "boolean" ? params.gif : undefined,
              gifPath: typeof params.gifPath === "string" ? params.gifPath : undefined,
              fallbackFrame
            });
          } finally {
            const cf = session.clickFeedback;
            session.clickFeedback = undefined;
            if (cf) await cf.cleanup().catch(() => {});
          }
        }

        const plan = normalizeBatchPlan(params, typeof params.bail === "boolean" ? params.bail : undefined);
        const batchStarted = Date.now();
        let debugSession: BrowserDebugSession | undefined;
        let startCursor = 0;
        if (state.capabilities?.includes("debugCapture")) {
          try {
            debugSession = ensureDebugSession();
            if (!debugSession.status().active) {
              await debugSession.start(["Network", "Runtime", "Log"]);
            }
            startCursor = debugSession.currentSequence();
          } catch {
            // Best-effort debug capture; batch steps still run even if debug start is unavailable.
          }
        }
        const stepResults: Array<{ index: number; op: string; ok: boolean; durationMs: number; result?: unknown; error?: string; code?: string }> = [];
        for (let i = 0; i < plan.steps.length; i++) {
          const step = plan.steps[i];
          const t0 = Date.now();
          try {
            const outcome = await runBatchStep(step, debugSession, startCursor);
            stepResults.push({
              index: i,
              op: step.op,
              ok: outcome.ok,
              durationMs: Date.now() - t0,
              result: outcome.result,
              ...(outcome.error ? { error: outcome.error } : {}),
              ...(outcome.code ? { code: outcome.code } : {})
            });
            if (!outcome.ok && plan.bail) break;
          } catch (error) {
            const mapped = nativeControlError(error);
            stepResults.push({
              index: i,
              op: step.op,
              ok: false,
              durationMs: Date.now() - t0,
              code: mapped.code,
              error: mapped.message
            });
            if (plan.bail) break;
          }
        }
        const passed = stepResults.filter((s) => s.ok).length;
        const failed = stepResults.filter((s) => !s.ok).length;
        return {
          ok: failed === 0,
          steps: stepResults,
          passed,
          failed,
          totalDurationMs: Date.now() - batchStarted,
          summary: debugSession?.summary({ sinceCursor: startCursor }) ?? {
            tracking: false,
            console: { total: 0, errors: 0, warnings: 0, recentErrors: [] },
            pageErrors: { total: 0, items: [] },
            network: { total: 0, failed: 0, statusCounts: {}, failedRequests: [] }
          }
        };
      }
      if (method === "download") {
        const download = (this.browser as any).download;
        if (!download) throw new Error("当前执行器尚不支持下载。");
        return download.call(this.browser, task, params);
      }
      if (method === "closeTab") {
        if (!Number.isSafeInteger(params.tabId) || params.tabId <= 0) {
          throw new NativeControlError("NATIVE_INVALID_REQUEST", "closeTab 需要有效的正整数 tabId。");
        }
        let result: unknown;
        try {
          if (this.browserCdp.has(task.sessionId)) {
            await this.browserCdp.detach(task.sessionId);
          }
          result = await this.bridge.request(task.profileId, "closeTab", { tabId: params.tabId, sessionId: task.sessionId });
          session.claimedTabIds.delete(params.tabId);
        } finally {
          this.browser.resetObservation(task);
        }
        return { closed: true, tabId: params.tabId, ...(result && typeof result === "object" ? result : {}) };
      }
      if (["open", "newTab", "switch"].includes(method)) {
        let parsedUrl: URL | undefined;
        if (method === "open" || (method === "newTab" && params.url !== undefined)) {
          parsedUrl = parseAllowedBrowserUrl(params.url, method);
        }
        if (method === "switch" && (!Number.isSafeInteger(params.tabId) || params.tabId <= 0)) throw new NativeControlError("NATIVE_INVALID_REQUEST", "switch 需要有效的标签页编号。");
        let result;
        try {
          if (parsedUrl && isPrivilegedBrowserUrl(parsedUrl.href)) {
            result = await this.browserCdp.open(task.profileId, task.sessionId, parsedUrl.href, state.tabId ?? 1, { newTab: method === "newTab" });
          } else {
            if (this.browserCdp.has(task.sessionId)) {
              await this.browserCdp.detach(task.sessionId);
            }
            result = await this.bridge.request(task.profileId, method, { ...guardedParams, sessionId: task.sessionId });
            if (result?.errorText) throw new NativeControlError("NATIVE_BROWSER_ERROR", `导航失败：${result.errorText}`);
          }
        } finally {
          // Even a failed navigation may commit Chrome's error document.
          session.baselineInvalidatedReason = "document-navigated";
          this.browser.resetObservation(task);
        }
        return { ...result, ...await finishAction(result) };
      }
      if (method === "cdp" && this.browserCdp.has(task.sessionId)) {
        task.observation = undefined;
        return this.browserCdp.sendCdp(
          task.sessionId,
          String(guardedParams.method || ""),
          (guardedParams.params as Record<string, unknown>) || {},
          typeof guardedParams.cdpSessionId === "string" ? guardedParams.cdpSessionId : undefined,
          15000
        );
      }
      if (method === "extension.reload") {
        const rawState = this.bridge.states().find(s => s.profileId === task.profileId);
        const otherLocal = [...this.sessions.entries()].find(([id, s]) => id !== task.sessionId && s.task.profileId === task.profileId);
        const otherExt = rawState?.sessions?.find(s => s.sessionId !== task.sessionId);
        const otherOwner = !rawState?.sessions?.length && rawState?.ownerSessionId && rawState.ownerSessionId !== task.sessionId
          ? rawState.ownerSessionId
          : undefined;
        if (otherLocal || otherExt || otherOwner) {
          const holder = otherLocal?.[0] || otherExt?.sessionId || otherOwner!;
          const title = this.sessions.get(holder)?.task.title;
          throw new NativeControlError(
            "NATIVE_SESSION_CONFLICT",
            `当前 Profile 仍有其他活跃任务 ${title || holder}（${holder}），无法重载扩展；请等待其结束后再试。`
          );
        }
        if (rawState?.installationMode === "temporary") {
          throw new NativeControlError(
            "NATIVE_BROWSER_ERROR",
            "当前为临时安装，Chrome 可能在重载后禁用扩展。请先完成持久安装，并在扩展中明确确认后再更新。"
          );
        }
        session.ending = true;
        session.epoch++;
        task.observation = undefined;
        this.clearSessionTtl(session);
        session.debug?.suspend("extension-reload");
        session.recorder?.suspend("extension-reload");
        void session.clickFeedback?.cleanup();
        this.extensionUi.cancel(task.sessionId);
        void this.browserCdp.detach(task.sessionId);
        await this.browser.controlWithResult(task, "release", undefined, {
          closeCreatedTabs: true,
          ungroup: true
        });
        if (this.sessions.get(task.sessionId) === session) this.sessions.delete(task.sessionId);
        return this.bridge.request(task.profileId, "extension.reload", { ...params, sessionId: task.sessionId }, 15000);
      }
      if (method === "cookies.import" && guardedParams.includeGoogleLogin !== true && Array.isArray(guardedParams.cookies)) {
        // Google sign-in is written only when the caller asks: a second profile sharing it can get the source signed out.
        const cookies = guardedParams.cookies.filter((cookie) => !cookie || typeof cookie !== "object" || !isGoogleLoginCookie(cookie));
        const googleSkipped = guardedParams.cookies.length - cookies.length;
        const how = `${googleSyncOptIn}确认要带请在参数里加 includeGoogleLogin: true 后重试。`;
        if (googleSkipped && !cookies.length) {
          throw new NativeControlError("NATIVE_GOOGLE_LOGIN_CONFIRMATION_REQUIRED", `要导入的 Cookie 全部是 Google 账号的登录，没有导入。${how}`);
        }
        if (googleSkipped) {
          task.observation = undefined;
          const result = await this.bridge.request(task.profileId, method, { ...guardedParams, cookies, sessionId: task.sessionId }, 15000);
          return { ...(result as Record<string, unknown>), googleSkipped, googleNotice: `其中 ${googleSkipped} 个 Google 账号的登录 Cookie 没有导入，其他照常导入。${how}` };
        }
      }
      if (["tabs", "history", "cdp", "cookies.export", "cookies.import", "downloads.start", "downloads.search", "downloads.wait", "downloads.cancel", "downloads.disarm"].includes(method)) {
        if (!["tabs", "history", "cookies.export", "downloads.search", "downloads.wait"].includes(method)) task.observation = undefined;
        return this.bridge.request(task.profileId, method, { ...guardedParams, sessionId: task.sessionId }, method === "downloads.wait" ? Math.min(305000, (Number(guardedParams.timeoutMs) || 30000) + 3000) : 15000);
      }
      throw new NativeControlError("NATIVE_INVALID_REQUEST", `未知直接操作：${method}`);
    });
    // Stop/control and dialog handling must not wait behind a blocked read/download.
    if ((method === "control" && params.action !== "resume") || method === "dialog" || ["downloads.wait", "downloads.cancel", "downloads.search"].includes(method) || (method === "download" && ["wait", "cancel", "search"].includes(params.operation))) return invoke();
    const result = session.queue.then(invoke);
    session.queue = result.catch(() => {}); return result;
  }
}
