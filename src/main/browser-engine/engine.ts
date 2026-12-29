import { chromium, type Browser, type BrowserContext, type Page, type Frame, type Locator, type Dialog } from "playwright-core";
import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EngineError, type EngineCommand, required, option, has, positiveNumber, splitCommand, parseEngineCommand } from "./arguments";
import { EngineReferences, type PreserveRefEntry } from "./snapshot";
import { executeEngineBrowserAct } from "./act";
import { EngineTransport } from "./transport";
import { parseCommonBrowserAction } from "../../shared/browser-contract";
import {
  buildDeltaBaseline,
  computeObservationDelta,
  DEFAULT_DELTA_BASELINE_TTL_MS,
  evaluateDeltaFallback,
  type ObservationDeltaBaseline,
  type ObservationDeltaCandidate,
  type ObservationDeltaFallbackReason
} from "../../shared/observation-delta";
import {
  attachDisambiguationHints,
  extractAriaAncestorHints,
  extractIconToken,
  isUnnamedControlLabel,
  normalizeAccessibleName,
  type CandidateHintSignals
} from "../../shared/observation-hints";
import { BrowserDebugSession } from '../browser-debug/session';
import { parseDebugArgs } from '../browser-debug/arguments';
import { observeAfterBrowserAction } from '../browser-action-feedback';
import {
  buildSettleTrackerInstallScript,
  buildSettledWaitScript,
  normalizeSettledWaitOptions,
  type SettledWaitOptions,
  type SettledWaitResult
} from '../../shared/browser-settled-wait';
import {
  buildInlineActionErrors,
  type InlineActionErrors,
  type RawInlineHttpError,
  type RawInlinePageError
} from '../../shared/browser-inline-errors';
import {
  checkClickHitTestInPage,
  formValidationErrorCode,
  validateFormElementInPage,
  type ClickHitTestResult,
  type FormPreActionValidationResult,
  type InterceptingElementInfo
} from '../../shared/browser-action-guards';
import { runBrowserAssertions } from '../native-control/assert';
import { BrowserTabRecorder, isFfmpegAvailable, type RecordFormat } from '../native-control/recorder';
import { runOrchestratedRecording } from '../native-control/record-run-orchestrator';
import { ClickFeedbackController } from '../browser-media/click-feedback';
import { parseGatewayRecordSteps, parseRecordCliArgs } from '../browser-media/record-cli-args';
import { resolveRecordQualityConfig } from '../browser-media/record-quality';
import { splitLongFlag } from '../cli-flag-parser';
import {
  buildElementCropRectScript,
  buildRedlineCleanupScript,
  buildRedlineInjectScript,
  loadRedlineSpecFromInputs,
  parseContextPadding,
  type RedlineInjectResult,
  type RedlineRect
} from '../browser-media/redline';
import { VaultStore } from '../vault/store';
import {
  collectSensitiveFieldValuesInPage,
  focusEditableElementInPage,
  isSensitiveElementInPage,
  verifyBoundTargetInPage,
  type CdpKeyEventDispatcher,
  type FillSecretReceipt
} from '../vault/keystroke';
import { parseFillSecretCliArgs, resolveAndDispatchFillSecret } from '../vault/fill-secret';
import { redactSecretText, VaultError } from '../vault/types';

const OBSERVE_AFTER_COMMAND = new Set(['action', 'act', 'open', 'goto', 'navigate', 'back', 'forward', 'reload',
  'click', 'dblclick', 'hover', 'focus', 'fill', 'type', 'check', 'uncheck', 'select', 'scrollintoview',
  'scrollinto', 'upload', 'press', 'key', 'keyboard', 'scroll', 'drag']);

function CSS_ESCAPE_SAFE(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, (char) => `\\${char}`);
}

export interface EngineDialogRecord {
  type: string;
  message: string;
  defaultValue: string;
  url: string;
  at: string;
  autoHandled: boolean;
  resolution: "pending" | "accepted" | "dismissed";
  seq: number;
}

/**
 * A page in a background, occluded or minimized window is hidden and never runs
 * requestAnimationFrame. Playwright's "stable" actionability check waits on animation
 * frames, so click/hover/check time out there even though input still reaches the page
 * (the engine connects with noDefaults, which leaves focus emulation off on purpose).
 * For a hidden page, confirm the element is visible and enabled without animation frames
 * and skip the remaining actionability checks. Visible pages keep Playwright's behaviour.
 */
export async function hiddenPagePointerOptions(
  page: Pick<Page, "evaluate">,
  locator: Pick<Locator, "isVisible" | "isEnabled">
): Promise<{ force?: true }> {
  try {
    const hidden = await page.evaluate(() => document.visibilityState !== "visible");
    if (!hidden) return {};
    if (!(await locator.isVisible()) || !(await locator.isEnabled())) return {};
    return { force: true };
  } catch {
    return {};
  }
}
const HIDDEN_INPUT_PROBE_TIMEOUT_MS = 1000;
/**
 * Skipping actionability checks removes the timeout that used to reveal a page that cannot be
 * clicked: when the whole browser application is hidden (macOS Hide, `open -j`), Chromium still
 * delivers injected mouse moves but drops button presses, so a forced click would return success
 * while the page saw nothing. Count trusted pointer events in the element's window around the
 * action and fail with BROWSER_PAGE_INPUT_UNAVAILABLE when the expected kind never arrived.
 *
 * - `expect: "press"` (click, dblclick, check, uncheck) needs a pointerdown or mousedown, and it
 *   must not come after its release: a page that sees mouseup before mousedown gets no click on
 *   the element (the Gateway once forwarded pipelined input in that order).
 * - `expect: "move"` (hover) needs any pointer event.
 * - `judgeTarget` (click, dblclick): the press must land on the element or inside it. A forced
 *   action skips Playwright's own hit-target check, so a click taken by an element lying on top
 *   would otherwise be reported as done; it fails with BROWSER_CLICK_INTERCEPTED.
 * - `judgeSuccess: false` only explains a failed action. check/uncheck verify the resulting state
 *   themselves and send no input at all when the element is already in the requested state.
 * If the element or its document is gone afterwards the page reacted (navigation, re-render) and
 * the action result stands.
 */
export async function verifyHiddenPageInput<T>(
  locator: Pick<Locator, "evaluate">,
  action: () => Promise<T>,
  options: { expect?: "press" | "move"; judgeSuccess?: boolean; judgeTarget?: boolean } = {}
): Promise<T> {
  const expect = options.expect ?? "press";
  const armed = await locator.evaluate((element: Element) => {
    const view = element.ownerDocument.defaultView as any;
    if (!view) return false;
    view.__ppilotInputProbe?.off();
    const press = ["pointerdown", "mousedown"];
    const release = ["pointerup", "mouseup"];
    const types = [...press, ...release, "pointermove", "mousemove", "mouseover"];
    const probe = {
      press: 0,
      move: 0,
      hit: 0,
      releaseFirst: false,
      intercepting: null as InterceptingElementInfo | null,
      on(event: Event) {
        if (!event.isTrusted) return;
        if (press.includes(event.type)) {
          probe.press += 1;
          if (event.composedPath().includes(element)) {
            probe.hit += 1;
          } else if (!probe.intercepting) {
            const target = (event.composedPath()[0] || event.target) as Element | null;
            if (target && typeof target.tagName === "string") {
              const tag = target.tagName.toLowerCase();
              const id = typeof (target as HTMLElement).id === "string" && (target as HTMLElement).id.trim()
                ? (target as HTMLElement).id.trim().slice(0, 120) : undefined;
              const cls = typeof target.getAttribute === "function" ? target.getAttribute("class") : "";
              const className = typeof cls === "string" && cls.trim() ? cls.trim().replace(/\s+/g, " ").slice(0, 160) : undefined;
              const role = target.getAttribute?.("role")?.trim().slice(0, 64) || undefined;
              const ariaLabel = target.getAttribute?.("aria-label")?.trim().replace(/\s+/g, " ").slice(0, 120) || undefined;
              const isPw = tag === "input" && String((target as HTMLInputElement).type || "").toLowerCase() === "password";
              const rawText = isPw ? "" : String((target as HTMLElement).innerText || target.textContent || "").replace(/\s+/g, " ").trim();
              const text = rawText ? rawText.slice(0, 120) : undefined;
              const r = typeof target.getBoundingClientRect === "function" ? target.getBoundingClientRect() : null;
              const box = r && Number.isFinite(r.x) && Number.isFinite(r.y)
                ? { x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100, width: Math.round(r.width * 100) / 100, height: Math.round(r.height * 100) / 100 }
                : undefined;
              const pe = event as MouseEvent;
              const point = Number.isFinite(pe.clientX) && Number.isFinite(pe.clientY)
                ? { x: Math.round(pe.clientX * 100) / 100, y: Math.round(pe.clientY * 100) / 100 }
                : undefined;
              probe.intercepting = {
                tag,
                ...(id ? { id } : {}),
                ...(className ? { className } : {}),
                ...(role ? { role } : {}),
                ...(ariaLabel ? { ariaLabel } : {}),
                ...(text ? { text } : {}),
                ...(box ? { box } : {}),
                ...(point ? { point } : {})
              };
            }
          }
        }
        else if (release.includes(event.type)) { if (!probe.press) probe.releaseFirst = true; }
        else probe.move += 1;
      },
      off() { for (const type of types) view.removeEventListener(type, probe.on, true); delete view.__ppilotInputProbe; }
    };
    for (const type of types) view.addEventListener(type, probe.on, true);
    view.__ppilotInputProbe = probe;
    return true;
  }, undefined, { timeout: HIDDEN_INPUT_PROBE_TIMEOUT_MS }).catch(() => false);
  let result: T | undefined;
  let failure: { error: unknown } | undefined;
  try { result = await action(); } catch (error) { failure = { error }; }
  if (armed) {
    const seen = await locator.evaluate((element: Element) => {
      const probe = (element.ownerDocument.defaultView as any)?.__ppilotInputProbe;
      if (!probe) return null;
      probe.off();
      return {
        press: probe.press as number,
        move: probe.move as number,
        hit: probe.hit as number,
        releaseFirst: probe.releaseFirst as boolean,
        interceptingElement: (probe.intercepting || undefined) as InterceptingElementInfo | undefined
      };
    }, undefined, { timeout: HIDDEN_INPUT_PROBE_TIMEOUT_MS }).catch(() => null);
    const judged = Boolean(failure) || options.judgeSuccess !== false;
    const received = !seen || (expect === "press" ? seen.press > 0 : seen.press + seen.move > 0);
    if (!received && judged) {
      throw new EngineError(
        "The page did not receive the pointer input: its browser window is hidden (application hidden or minimized), so the action had no effect. Show the browser window, or act through eval (element.click()) or focus plus press, then read the page to confirm.",
        "BROWSER_PAGE_INPUT_UNAVAILABLE"
      );
    }
    if (seen && expect === "press" && seen.press > 0 && seen.releaseFirst && judged) {
      throw new EngineError(
        "The page received the button release before the press, so the element was not clicked and the action had no effect. Act through eval (element.click()) or focus plus press, then read the page to confirm.",
        "BROWSER_PAGE_INPUT_UNAVAILABLE"
      );
    }
    if (seen && !failure && options.judgeTarget && seen.press > 0 && seen.hit === 0) {
      throw new EngineError(
        "Another element received the click: something lies on top of the target at the point clicked. Read the page (snapshot) to see what covers it and what the click did before acting again.",
        "BROWSER_CLICK_INTERCEPTED",
        seen.interceptingElement ? { interceptingElement: seen.interceptingElement } : undefined
      );
    }
  }
  if (failure) throw failure.error;
  return result as T;
}
/**
 * Playwright sends the events of a click (move, press, release) without waiting for their replies
 * unless a delay is set. Input goes through the Gateway, and a daemon started by an earlier build
 * keeps running across app updates and forwards such a burst out of order (release first). With a
 * delay every event is acknowledged before the next one is sent, whatever daemon is in between.
 */
export const SEQUENTIAL_POINTER = { delay: 20 } as const;
/**
 * check / uncheck built on the sequential click: Playwright's own check() takes no delay. Like it,
 * do nothing when the state is already right and fail when the click did not change it.
 */
export async function setCheckedSequentially(
  locator: Pick<Locator, "isChecked" | "click">,
  checked: boolean,
  pointer: { force?: true } = {}
): Promise<void> {
  if ((await locator.isChecked()) === checked) return;
  await locator.click({ ...pointer, ...SEQUENTIAL_POINTER });
  if ((await locator.isChecked()) !== checked) throw new EngineError("Clicking the checkbox did not change its state");
}
/**
 * Add a saved storage state to a context without clearing what is already there: cookies are
 * upserted by name/domain/path and localStorage keys are set per origin. Other cookies, other
 * keys and IndexedDB stay untouched.
 */
export async function mergeStorageState(
  context: Pick<BrowserContext, "addCookies" | "newPage">,
  state: { cookies: any[]; origins: Array<{ origin?: unknown; localStorage?: unknown }> }
): Promise<{ cookies: number; origins: number; originsSkipped: string[] }> {
  if (state.cookies.length) await context.addCookies(state.cookies);
  let origins = 0;
  const originsSkipped: string[] = [];
  for (const entry of state.origins) {
    const origin = typeof entry.origin === "string" ? entry.origin : "";
    const items = Array.isArray(entry.localStorage)
      ? entry.localStorage.filter((item: any) => item && typeof item.name === "string" && typeof item.value === "string")
      : [];
    if (!items.length) continue;
    if (!/^https?:\/\//.test(origin)) { originsSkipped.push(origin); continue; }
    let page: Page | undefined;
    try {
      page = await context.newPage();
      // Serve an empty document for the origin so its localStorage is reachable without loading the site.
      await page.route("**/*", route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title></title>" }));
      await page.goto(origin, { waitUntil: "commit" });
      await page.evaluate((pairs: Array<{ name: string; value: string }>) => { for (const pair of pairs) localStorage.setItem(pair.name, pair.value); }, items);
      origins += 1;
    } catch {
      originsSkipped.push(origin);
    } finally {
      await page?.close().catch(() => undefined);
    }
  }
  return { cookies: state.cookies.length, origins, originsSkipped };
}
export function commandNeedsObservation(args: string[]): boolean {
  if (OBSERVE_AFTER_COMMAND.has(args[0])) return true;
  if (args[0] === 'dialog') return ['accept', 'dismiss'].includes(args[1]);
  if (args[0] === 'pointer') {
    if (args[1] === '--params' && args[2]) {
      try {
        const parsed = JSON.parse(args[2]) as { kind?: string };
        return parsed.kind !== 'down';
      } catch {
        return true;
      }
    }
    return ['click', 'dblclick', 'move', 'hover', 'up', 'wheel', 'drag'].includes(args[1]);
  }
  if (args[0] === 'find') return OBSERVE_AFTER_COMMAND.has(args[args[1] === 'nth' ? 4 : 3]);
  if (args[0] === 'tab' || args[0] === 'tabs') return !!args[1] && !['list', 'close'].includes(args[1]);
  if (args[0] === 'window') return args[1] === 'new';
  if (args[0] === 'frame') return true;
  if (args[0] === 'mouse') return ['move', 'up', 'wheel'].includes(args[1]);
  return args[0] === 'clipboard' && args[1] === 'paste';
}

export class BrowserEngine {
  connectionStage = "disconnected";
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private frame?: Frame;
  private endpoint?: string;
  private tabSequence = 0;
  private tabs = new Map<Page, { id: string; targetId?: string; label?: string }>();
  private selectedTargetId?: string;
  private references = new EngineReferences();
  private dialogs = new Map<Page, Dialog>();
  private lastDialogs = new Map<Page, EngineDialogRecord>();
  private dialogSeq = 0;
  private newlyOpenedPages: Page[] = [];
  private batchDepth = 0;
  private noAutoDialog = false;
  private timeout = 15000;
  private transport?: EngineTransport;
  private artifactsDir?: string;
  private debug?: BrowserDebugSession;
  private debugSessionId?: string;
  private debugTarget?: string;
  private debugAllowed = true;
  private recorder?: BrowserTabRecorder;
  private clickFeedback?: ClickFeedbackController;
  private recordSessionId?: string;
  private recordTarget?: string;
  private viewportSessions = new Map<Page, string>();
  private controlEpoch = 0;
  private readonly vaultStore: VaultStore;
  private readonly cdpKeyDispatcherOverride?: CdpKeyEventDispatcher;
  private navigationEpoch = 0;
  private lastObservationBaseline?: ObservationDeltaBaseline;
  private lastBaselineSourceRefs = new Map<string, string>();
  private baselineInvalidatedReason?: ObservationDeltaFallbackReason;
  deltaBaselineTtlMs = DEFAULT_DELTA_BASELINE_TTL_MS;
  now: () => number = () => Date.now();
  constructor(options: { vaultStore?: VaultStore; cdpKeyDispatcher?: CdpKeyEventDispatcher } = {}) {
    this.vaultStore = options.vaultStore ?? new VaultStore();
    this.cdpKeyDispatcherOverride = options.cdpKeyDispatcher;
  }
  invalidateReferences(): void { this.controlEpoch++; this.baselineInvalidatedReason = "control-changed"; this.references.clear(); this.debugAllowed=false;this.debug?.suspend('control-changed');this.recorder?.suspend('control-changed');void this.clickFeedback?.cleanup(); }

  async disconnect(): Promise<void> {
    this.controlEpoch++;
    this.navigationEpoch++;
    this.lastObservationBaseline = undefined;
    this.lastBaselineSourceRefs.clear();
    this.baselineInvalidatedReason = undefined;
    this.connectionStage = "disconnected";
    this.debug?.suspend('disconnected');this.debug=undefined;this.debugSessionId=undefined;this.debugTarget=undefined;this.debugAllowed=false;
    this.recorder?.suspend('disconnected');this.recorder=undefined;void this.clickFeedback?.cleanup();this.clickFeedback=undefined;this.recordSessionId=undefined;this.recordTarget=undefined;
    this.viewportSessions.clear();
    const browser = this.browser;
    this.browser = undefined; this.context = undefined; this.page = undefined; this.frame = undefined;
    this.references.clear(); this.references.clearHistory(); this.tabs.clear(); this.dialogs.clear(); this.lastDialogs.clear(); this.newlyOpenedPages = [];
    // connectOverCDP close disconnects this client; it does not close the user's Chrome.
    this.transport?.close(); this.transport = undefined;
    await browser?.close();
    const artifacts = this.artifactsDir; this.artifactsDir = undefined;
    if (artifacts && path.dirname(artifacts) === path.resolve(os.tmpdir()) && path.basename(artifacts).startsWith("profilepilot-browser-")) await rm(artifacts, { recursive: true, force: true }).catch(() => {});
  }
  async connect(endpoint: string): Promise<unknown> {
    if (this.browser?.isConnected() && this.endpoint === endpoint) return { connected: true };
    await this.disconnect();
    if (/^\d+$/.test(endpoint)) endpoint = `http://127.0.0.1:${endpoint}`;
    const url = new URL(endpoint);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) throw new EngineError("Invalid CDP endpoint", "BROWSER_INVALID_ARGUMENTS");
    this.connectionStage = "opening Gateway transport";
    const transport = await EngineTransport.connect(endpoint);
    this.transport = transport;
    transport.onEvent(event => {
      this.debug?.event(event);
      if (this.recordSessionId && event.sessionId === this.recordSessionId) {
        this.recorder?.onCdpEvent(event.method, event.params);
      }
    });
    this.artifactsDir = await mkdtemp(path.join(os.tmpdir(), "profilepilot-browser-"));
    let browser: Browser;
    this.connectionStage = "initializing browser";
    try { browser = await chromium.connectOverCDP(transport, { timeout: 20000, noDefaults: true, artifactsDir: this.artifactsDir }); }
    catch (error) { transport.close(); this.transport = undefined; throw error; }
    this.browser = browser; this.endpoint = endpoint;
    browser.on("disconnected", () => { if (this.browser === browser) { this.page = undefined; this.references.clear();this.debugAllowed=false;this.debug?.suspend('disconnected');this.recorder?.suspend('disconnected'); } });
    const context = browser.contexts()[0];
    if (!context) { await this.disconnect(); throw new EngineError("Browser did not expose its default context"); }
    this.context = context;
    context.setDefaultTimeout(this.timeout);
    context.setDefaultNavigationTimeout(30000);
    for (const page of context.pages()) this.register(page);
    context.on("page", page => {
      const alreadyKnown = this.tabs.has(page);
      this.register(page);
      if (!alreadyKnown && this.connectionStage === "connected") {
        this.newlyOpenedPages.push(page);
      }
    });
    let selected: Page | undefined;
    if (this.selectedTargetId) {
      for (const page of context.pages()) {
        const targetId = await this.identifyPage(page);
        this.tabs.get(page)!.targetId = targetId;
        if (targetId === this.selectedTargetId) selected = page;
      }
      if (!selected) {
        this.connectionStage = "connected";
        return { connected: true, selectionRequired: true, message: "The previously selected tab was closed. Use tab list, then select a tab explicitly." };
      }
    } else selected = context.pages().find(page => !/^(?:chrome|devtools|chrome-extension):/.test(page.url())) || context.pages()[0];
    if (!selected) throw new EngineError("Browser has no available tab. Open a tab in the managed browser before reconnecting.", "BROWSER_NO_TABS");
    await this.select(selected);
    this.connectionStage = "reading selected tab";
    await selected.evaluate(() => document.readyState);
    this.connectionStage = "connected";
    return { connected: true, url: selected.url(), title: await selected.title() };
  }
  private register(page: Page): void {
    if (this.tabs.has(page)) return;
    this.tabs.set(page, { id: `t${++this.tabSequence}` });
    page.on("framenavigated", () => { if (this.page === page) { this.navigationEpoch++; this.references.clear(); } });
    page.on("framedetached", () => { if (this.page === page) { this.navigationEpoch++; this.references.clear(); } });
    page.on("close", () => {
      this.tabs.delete(page); this.dialogs.delete(page); this.lastDialogs.delete(page); this.viewportSessions.delete(page);
      this.newlyOpenedPages = this.newlyOpenedPages.filter(candidate => candidate !== page);
      if (this.page === page) { this.page = undefined; this.frame = undefined; this.references.clear(); }
    });
    page.on("dialog", dialog => {
      const record: EngineDialogRecord = {
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
        url: typeof page.url === "function" ? page.url() : "",
        at: new Date().toISOString(),
        autoHandled: !this.noAutoDialog,
        resolution: this.noAutoDialog ? "pending" : "dismissed",
        seq: ++this.dialogSeq
      };
      this.lastDialogs.set(page, record);
      if (this.noAutoDialog) this.dialogs.set(page, dialog);
      else void dialog.dismiss().catch(() => {});
    });

  }
  private identifyPage(page: Page): Promise<string> {
    const marker = `profilepilot_target_${randomUUID()}`;
    return this.transport!.identifyTarget(marker, () => page.evaluate(`/* ${marker} */ 0`));
  }
  private async select(page: Page): Promise<void> {
    if(this.page && this.page!==page) {
      this.navigationEpoch++;
      await this.detachDebug();
      await this.detachRecorder('target-changed');
    }
    this.register(page); this.page = page; this.frame = page.mainFrame(); this.references.clear();
    this.selectedTargetId = await this.identifyPage(page);
    this.tabs.get(page)!.targetId = this.selectedTargetId;
  }
  private async detachDebug():Promise<void>{
    this.debug?.suspend('target-changed');
    const id=this.debugSessionId;this.debugSessionId=undefined;this.debugTarget=undefined;
    if(id)await this.transport?.request('Target.detachFromTarget',{sessionId:id});
  }
  private async detachRecorder(reason?: string): Promise<void> {
    if (reason) this.recorder?.suspend(reason);
    const cf = this.clickFeedback;
    this.clickFeedback = undefined;
    if (cf) await cf.cleanup().catch(() => {});
    const id = this.recordSessionId;
    this.recordSessionId = undefined;
    this.recordTarget = undefined;
    if (id) await this.transport?.request("Target.detachFromTarget", { sessionId: id }).catch(() => {});
  }
  private async debugCommand(method:string,args:string[]):Promise<any>{
    const params=parseDebugArgs(method,args);
    this.current();this.debugAllowed=true;
    if(this.debugTarget!==this.selectedTargetId)await this.detachDebug();
    if(!this.debug){
      const check=()=>{this.current();if(!this.debugAllowed)throw new EngineError('Debug capture stopped after control changed','BROWSER_USER_IN_CONTROL');};
      this.debug=new BrowserDebugSession({check,send:(method,params,session)=>{check();return this.transport!.request(method,params,session);}},path.resolve('browser-debug-artifacts'));
    }
    if(!this.debugSessionId){this.debugSessionId=await this.transport!.attachDebug(this.selectedTargetId!);this.debugTarget=this.selectedTargetId;}
    this.debug.bindTarget(this.selectedTargetId!,this.debugSessionId);
    return this.debug.command(method,params);
  }
  private current(): { page: Page; frame: Frame; context: BrowserContext } {
    if (!this.browser?.isConnected() || !this.context) throw new EngineError("Browser session is disconnected. Reconnect through ProfilePilot Gateway.", "BROWSER_DISCONNECTED");
    if (!this.page || this.page.isClosed()) throw new EngineError("Selected tab was closed. Select a tab explicitly.", "BROWSER_TAB_CLOSED");
    if (!this.frame || this.frame.isDetached()) throw new EngineError("Selected frame was detached. Select frame main and observe again.", "BROWSER_FRAME_DETACHED");
    return { page: this.page, frame: this.frame, context: this.context };
  }
  private locator(selector: string): Locator {
    const { page, frame } = this.current();
    return this.references.locator(page, frame, selector);
  }
  private pendingDialogInfo(page?: Page): Omit<EngineDialogRecord, "seq"> | null {
    if (!page) return null;
    const pending = this.dialogs.get(page);
    if (!pending) return null;
    const rec = this.lastDialogs.get(page);
    if (rec) {
      const { seq: _seq, ...rest } = rec;
      return rest;
    }
    return {
      type: pending.type(),
      message: pending.message(),
      defaultValue: pending.defaultValue(),
      url: typeof page.url === "function" ? page.url() : "",
      at: new Date().toISOString(),
      autoHandled: false,
      resolution: "pending"
    };
  }
  private lastDialogInfo(page?: Page): Omit<EngineDialogRecord, "seq"> | null {
    if (!page) return null;
    const rec = this.lastDialogs.get(page);
    if (!rec) return null;
    const { seq: _seq, ...rest } = rec;
    return rest;
  }
  private async drainNewTabs(excludePage?: Page): Promise<Array<{ id: string; url: string; title: string }>> {
    if (!this.newlyOpenedPages.length) return [];
    const drained = this.newlyOpenedPages.splice(0, this.newlyOpenedPages.length);
    const seen = new Set<Page>();
    const newTabs: Array<{ id: string; url: string; title: string }> = [];
    for (const candidate of drained) {
      if (seen.has(candidate) || candidate === excludePage) continue;
      seen.add(candidate);
      if (typeof candidate.isClosed === "function" && candidate.isClosed()) continue;
      const info = this.tabs.get(candidate);
      if (!info) continue;
      newTabs.push({
        id: info.id,
        url: typeof candidate.url === "function" ? candidate.url() : "",
        title: typeof candidate.title === "function" ? await candidate.title().catch(() => "") : ""
      });
    }
    return newTabs;
  }
  private async waitForPageSettled(options: SettledWaitOptions = {}): Promise<SettledWaitResult> {
    const normalized = normalizeSettledWaitOptions(options, (msg) => {
      throw new EngineError(msg, "BROWSER_INVALID_ARGUMENTS");
    });
    const frame = this.frame;
    if (!frame || (typeof frame.isDetached === "function" && frame.isDetached()) || typeof frame.evaluate !== "function") {
      const started = Date.now();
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
    }
    const started = Date.now();
    try {
      const raw = await frame.evaluate(buildSettledWaitScript(normalized));
      if (raw && typeof raw === "object" && typeof (raw as SettledWaitResult).settled === "boolean") {
        return raw as SettledWaitResult;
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
  }
  async execute(command: EngineCommand): Promise<any> {
    const isTopLevel = this.batchDepth === 0;
    if (isTopLevel && command.args[0] === "connect") {
      this.newlyOpenedPages = [];
    }
    const pageBefore = this.page;
    const dialogSeqBefore = pageBefore ? (this.lastDialogs.get(pageBefore)?.seq || 0) : this.dialogSeq;
    const needsObserve = commandNeedsObservation(command.args);
    const trackInlineErrors = isTopLevel && (needsObserve || command.args[0] === "act" || command.args[0] === "action");
    const collectedPageErrors: RawInlinePageError[] = [];
    const collectedHttpErrors: RawInlineHttpError[] = [];
    const debugCursorBefore = trackInlineErrors && this.debug?.status().active ? this.debug.currentSequence() : undefined;

    let trackedPage: Page | undefined;
    const onPageError = (err: Error) => {
      collectedPageErrors.push({ kind: "pageerror", message: err?.message || String(err) });
    };
    const onConsole = (msg: { type?: () => string; text?: () => string; location?: () => { url?: string; lineNumber?: number } }) => {
      if (typeof msg?.type === "function" && msg.type() === "error") {
        const loc = typeof msg.location === "function" ? msg.location() : undefined;
        collectedPageErrors.push({
          kind: "console",
          message: typeof msg.text === "function" ? msg.text() : String(msg),
          ...(loc?.url ? { url: loc.url } : {}),
          ...(typeof loc?.lineNumber === "number" ? { line: loc.lineNumber } : {})
        });
      }
    };
    const onResponse = (res: { status?: () => number; statusText?: () => string; url?: () => string; request?: () => { method?: () => string } }) => {
      const status = typeof res?.status === "function" ? res.status() : 0;
      if (status >= 400) {
        const req = typeof res.request === "function" ? res.request() : undefined;
        collectedHttpErrors.push({
          status,
          method: typeof req?.method === "function" ? req.method() : undefined,
          url: typeof res.url === "function" ? res.url() : "",
          message: typeof res.statusText === "function" ? res.statusText() : undefined
        });
      }
    };
    const onRequestFailed = (req: { url?: () => string; method?: () => string; failure?: () => { errorText?: string } | null }) => {
      const failure = typeof req?.failure === "function" ? req.failure() : null;
      const errText = failure?.errorText || "";
      if (/ERR_ABORTED/i.test(errText)) return;
      collectedHttpErrors.push({
        method: typeof req?.method === "function" ? req.method() : undefined,
        url: typeof req?.url === "function" ? req.url() : "",
        message: errText || "network request failed"
      });
    };

    const attachErrorWatchers = (target: Page | undefined) => {
      if (!trackInlineErrors || !target || typeof target.on !== "function" || typeof target.off !== "function") return;
      trackedPage = target;
      target.on("pageerror", onPageError as any);
      target.on("console", onConsole as any);
      target.on("response", onResponse as any);
      target.on("requestfailed", onRequestFailed as any);
    };
    const detachErrorWatchers = () => {
      if (!trackedPage || typeof trackedPage.off !== "function") return;
      trackedPage.off("pageerror", onPageError as any);
      trackedPage.off("console", onConsole as any);
      trackedPage.off("response", onResponse as any);
      trackedPage.off("requestfailed", onRequestFailed as any);
      trackedPage = undefined;
    };

    const actionStartedAt = Date.now();
    if (needsObserve && this.frame && typeof this.frame.evaluate === "function" && !(typeof this.frame.isDetached === "function" && this.frame.isDetached())) {
      await this.frame.evaluate(buildSettleTrackerInstallScript()).catch(() => undefined);
    }

    attachErrorWatchers(pageBefore);
    try {
      const data = await this.withCommandTimeout(() => this.executeCommand(command), command.args[0] === 'connect' ? Math.max(35000, command.timeout) : command.timeout);
      const activePage = this.page || pageBefore;
      const latestDialogRecord = activePage ? this.lastDialogs.get(activePage) : undefined;
      const dialogFiredDuringCommand = Boolean(latestDialogRecord && latestDialogRecord.seq > dialogSeqBefore);
      const pendingDialog = this.pendingDialogInfo(this.page);
      const newTabs = isTopLevel && !["tab", "tabs", "window", "connect", "close", "quit", "exit"].includes(command.args[0])
        ? await this.drainNewTabs()
        : [];
      const collectInlineErrors = (): InlineActionErrors | undefined => {
        if (!trackInlineErrors) return undefined;
        const pageErrs = [...collectedPageErrors];
        const httpErrs = [...collectedHttpErrors];
        if (debugCursorBefore !== undefined && this.debug?.status().active) {
          const sum = this.debug.summary({ sinceCursor: debugCursorBefore });
          for (const item of sum.pageErrors.items) {
            if (!pageErrs.some((p) => p.message === item.text)) {
              pageErrs.push({ kind: "pageerror", message: item.text, url: item.url, line: item.line });
            }
          }
          for (const item of sum.console.recentErrors) {
            if (!pageErrs.some((p) => p.message === item.text)) {
              pageErrs.push({ kind: "console", message: item.text, url: item.url, line: item.line });
            }
          }
          for (const req of sum.network.failedRequests) {
            if (!httpErrs.some((h) => h.url === req.url && h.status === req.status)) {
              httpErrs.push({ status: req.status, method: req.method, url: req.url, message: req.failure || req.statusText });
            }
          }
        }
        return buildInlineActionErrors({ pageErrors: pageErrs, httpErrors: httpErrs });
      };
      const attachWatchdogFields = (target: any, inlineErrors?: InlineActionErrors): any => {
        if (!target || typeof target !== "object" || Array.isArray(target)) return target;
        const extra: Record<string, unknown> = {};
        if (newTabs.length > 0 && !("newTabs" in target)) extra.newTabs = newTabs;
        if (pendingDialog && !("pendingDialog" in target)) extra.pendingDialog = pendingDialog;
        if (dialogFiredDuringCommand && latestDialogRecord && !("lastDialog" in target)) {
          const { seq: _seq, ...publicDialog } = latestDialogRecord;
          extra.lastDialog = publicDialog;
        }
        if (inlineErrors && !("inlineErrors" in target)) extra.inlineErrors = inlineErrors;
        return Object.keys(extra).length > 0 ? { ...target, ...extra } : target;
      };
      if (command.observeAfterAction === false || !needsObserve) {
        return attachWatchdogFields(data, collectInlineErrors());
      }
      let postActionDelta = false;
      if (["action", "act"].includes(command.args[0])) {
        const rawParams = option(command.args.slice(1), "--params");
        if (rawParams) {
          try {
            const parsedParams = JSON.parse(rawParams) as { delta?: unknown; diff?: unknown };
            postActionDelta = parsedParams.delta === true || parsedParams.diff === true;
          } catch { /* ignore malformed params; executeCommand already validates */ }
        }
      }
      const epoch = this.controlEpoch;
      const feedback = await observeAfterBrowserAction({
        check: () => { if (epoch !== this.controlEpoch) throw new EngineError('Control changed after input', 'BROWSER_USER_IN_CONTROL'); },
        waitForSettle: () => this.waitForPageSettled({ actionStartedAt }),
        observe: () => this.withCommandTimeout(async () => {
          await this.transport!.request('Browser.getVersion');
          if (this.page && this.dialogs.has(this.page)) throw new EngineError('A native dialog is pending', 'BROWSER_DIALOG_PENDING');
          const observation = await this.observeCommon(
            postActionDelta ? ["--params", JSON.stringify({ delta: true })] : []
          );
          await this.transport!.request('Browser.getVersion');
          return observation;
        }, 8000),
        invalidate: () => this.references.clear()
      });
      return attachWatchdogFields({ ...data, ...feedback }, collectInlineErrors());
    } finally {
      detachErrorWatchers();
    }
  }
  private isTransportHealthy(): boolean {
    if (!this.browser?.isConnected() || !this.transport) return false;
    return typeof this.transport.isOpen === "function" ? this.transport.isOpen() : true;
  }
  private async withCommandTimeout<T>(operation: () => Promise<T>, timeout: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const stage = this.connectionStage;
          // Keep the authenticated Gateway session & Playwright browser alive on
          // ordinary action/wait timeouts when the underlying CDP transport is still open.
          const fail = () => reject(new EngineError(`Browser command timed out (${stage}); inspect state before continuing.`, "BROWSER_COMMAND_TIMEOUT"));
          if (stage === "connected" && this.isTransportHealthy()) {
            this.references.clear();
            fail();
            return;
          }
          void this.disconnect().then(fail, fail);
        }, timeout);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  private async executeCommand(command: EngineCommand): Promise<any> {
    this.timeout = command.timeout;
    this.context?.setDefaultTimeout(this.timeout);
    if (command.noAutoDialog !== undefined) this.noAutoDialog = command.noAutoDialog;
    const [verb, ...args] = command.args;
    if (verb === "connect") return this.connect(required(args[0], "CDP endpoint"));
    if (verb === "close" || verb === "quit" || verb === "exit") { await this.disconnect(); return { closed: true }; }
    if (command.endpoint && !this.browser?.isConnected()) await this.connect(command.endpoint);
    // Cached operations (frame main, request logs, etc.) must still prove that
    // this service reaches the guarded connection. Works with a pending dialog.
    if (!this.browser?.isConnected() || !this.context || !this.transport) throw new EngineError("Browser session is disconnected. Reconnect through ProfilePilot Gateway.", "BROWSER_DISCONNECTED");
    await this.transport!.request("Browser.getVersion");
    // These commands recover deliberately after a tab/frame closes. Never
    // silently switch the target of a pending input command.
    if (verb === "tab" || verb === "tabs") return this.tab(args);
    if (verb === "frame" && (!args[0] || args[0] === "main") && this.page && !this.page.isClosed()) {
      this.frame = this.page.mainFrame(); this.references.clear(); return { frame: "main" };
    }
    const { page, frame, context } = this.current();
    const arg = (i: number, label: string) => required(args[i], label);
    switch (verb) {
      case "observe": return this.observeCommon(args);
      case "action": return this.actionCommon(args);
      case "act": return this.actCommon(args);
      case "open": case "goto": case "navigate": {
        const url = arg(0, "URL");
        this.navigationEpoch++;
        await frame.goto(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`, { waitUntil: "domcontentloaded" });
        return { url: page.url(), title: await page.title() };
      }
      case "back": this.navigationEpoch++; await page.goBack({ waitUntil: "domcontentloaded" }); return { url: page.url() };
      case "forward": this.navigationEpoch++; await page.goForward({ waitUntil: "domcontentloaded" }); return { url: page.url() };
      case "reload": this.navigationEpoch++; await page.reload({ waitUntil: "domcontentloaded" }); return { url: page.url() };
      case "snapshot": return this.references.snapshot(page, frame, args);
      case "read": return this.readStructured(args);
      case "eval": return { result: await frame.evaluate(arg(0, "JavaScript")) };
      case "click": case "dblclick": case "hover": case "focus": case "fill": case "type":
      case "check": case "uncheck": case "select": case "scrollintoview": case "scrollinto": case "upload":
        return this.interact(this.locator(arg(0, "selector")), verb, args.slice(1));
      case "fill-secret":
        return this.fillSecret(args);
      case "press": case "key": await page.keyboard.press(arg(0, "key")); return { pressed: args[0] };
      case "keydown": await page.keyboard.down(arg(0, "key")); return {};
      case "keyup": await page.keyboard.up(arg(0, "key")); return {};
      case "keyboard":
        if (args[0] === "type") await page.keyboard.type(arg(1, "text"));
        else if (args[0] === "inserttext") await page.keyboard.insertText(arg(1, "text"));
        else throw new EngineError("keyboard expects type or inserttext", "BROWSER_INVALID_ARGUMENTS");
        return {};
      case "pointer": return this.pointer(args);
      case "mouse": return this.mouse(args);
      case "scroll": return this.scroll(args);
      case "drag": await this.locator(arg(0, "source")).dragTo(this.locator(arg(1, "target"))); return {};
      case "get": return this.get(args);
      case "is": {
        const locator = this.locator(arg(1, "selector"));
        if (args[0] === "visible") return { visible: await locator.isVisible() };
        if (args[0] === "enabled") return { enabled: await locator.isEnabled() };
        if (args[0] === "checked") return { checked: await locator.isChecked() };
        throw new EngineError("is expects visible, enabled or checked", "BROWSER_INVALID_ARGUMENTS");
      }
      case "find": return this.find(args);
      case "wait": return this.wait(args);
      case "tab": case "tabs": return this.tab(args);
      case "window":
        if (args[0] !== "new") throw new EngineError("window expects new", "BROWSER_INVALID_ARGUMENTS");
        {
          const [next, result] = await Promise.all([context.waitForEvent("page"), this.transport!.request("Target.createTarget", { url: args[1] || "about:blank", newWindow: true })]);
          await this.select(next);
          return { targetId: result.targetId, ...this.tabs.get(next) };
        }
      case "frame":
        if (args[0] === "main" || !args[0]) { this.frame = page.mainFrame(); this.references.clear(); return { frame: "main" }; }
        {
          const element = await this.locator(args[0]).elementHandle();
          const selected = await element?.contentFrame();
          if (!selected) throw new EngineError("Selector does not identify an iframe");
          this.frame = selected; this.references.clear(); return { frame: selected.name(), url: selected.url() };
        }
      case "screenshot": return this.screenshot(args);
      case "record": return this.record(args, command);
      case "pdf": {
        const destination = path.resolve(arg(0, "PDF path")); await mkdir(path.dirname(destination), { recursive: true });
        await page.pdf({ path: destination, printBackground: true }); return { path: destination };
      }
      case "download": return this.download(arg(0, "selector"), path.resolve(arg(1, "download path")));
      case "cookies": return this.cookies(args);
      case "storage": return this.storage(args);
      case "network": case "route": case "debug": case "profiler": return this.debugCommand(verb,args);
      case "assert": return this.assertPage(args);
      case "dialog": {
        if (!args[0] || args[0] === "status") {
          return {
            pendingDialog: this.pendingDialogInfo(page),
            lastDialog: this.lastDialogInfo(page)
          };
        }
        const dialog = this.dialogs.get(page);
        if (!dialog) throw new EngineError("No pending dialog");
        const rec = this.lastDialogs.get(page);
        if (args[0] === "accept") {
          await dialog.accept(args[1]);
          if (rec) rec.resolution = "accepted";
        } else if (args[0] === "dismiss") {
          await dialog.dismiss();
          if (rec) rec.resolution = "dismissed";
        } else {
          throw new EngineError("dialog expects status, accept or dismiss", "BROWSER_INVALID_ARGUMENTS");
        }
        this.dialogs.delete(page);
        return {
          handled: args[0] === "accept" ? "accepted" : "dismissed",
          ...(args[0] === "accept" && args[1] !== undefined ? { promptText: args[1] } : {}),
          lastDialog: this.lastDialogInfo(page)
        };
      }
      case "set": return this.settings(args);
      case "state": return this.state(args);
      case "console": case "errors": return this.debugCommand(verb,args);
      case "trace":
        if (args[0] === "start") { await context.tracing.start({ screenshots: true, snapshots: true }); return {}; }
        if (args[0] === "stop") { const destination = path.resolve(args[1] || `trace-${Date.now()}.zip`); await context.tracing.stop({ path: destination }); return { path: destination }; }
        throw new EngineError("trace expects start or stop", "BROWSER_INVALID_ARGUMENTS");
      case "batch": {
        const json = option(args, "--commands-json");
        const observeEach = has(args, "--observe-each");
        const bail = has(args, "--bail");
        const values: unknown = json === undefined
          ? args.filter(value => value !== "--bail" && value !== "--observe-each").map(splitCommand)
          : JSON.parse(json);
        if (!Array.isArray(values) || !values.length || values.length > 100 || values.some(row => !Array.isArray(row) || row.some(value => typeof value !== "string"))) throw new EngineError("Batch expects 1–100 command arrays", "BROWSER_INVALID_ARGUMENTS");
        const commands = values.map(row => parseEngineCommand(["--session", command.session, "--timeout", String(command.timeout), ...row]));
        if (commands.some(item => item.session !== command.session || item.endpoint || ["connect", "close", "quit", "exit", "batch"].includes(item.args[0])))
          throw new EngineError("Batch cannot switch connections, sessions or lifecycle; use the guarded CLI commands.", "BROWSER_INVALID_ARGUMENTS");
        const results = [];
        this.batchDepth += 1;
        try {
          for (let index = 0; index < commands.length; index += 1) {
            const item = commands[index];
            const isFinalStep = index === commands.length - 1;
            if (!observeEach && !isFinalStep && item.observeAfterAction === undefined) {
              item.observeAfterAction = false;
            }
            try {
              results.push({ command: item.args[0], success: true, data: await this.execute(item) });
            } catch (error) {
              let errorObservation: unknown;
              if (!observeEach && this.isTransportHealthy() && this.page && !this.page.isClosed()) {
                errorObservation = await this.observeCommon([]).catch(() => undefined);
              }
              results.push({
                command: item.args[0],
                success: false,
                error: error instanceof Error ? error.message : String(error),
                ...(errorObservation ? { observation: errorObservation } : {})
              });
              if (bail) break;
            }
          }
        } finally {
          this.batchDepth = Math.max(0, this.batchDepth - 1);
        }
        return { results, failed: results.some(result => !result.success) };
      }
      case "clipboard":
        if (args[0] === "read") return { text: await frame.evaluate(() => navigator.clipboard.readText()) };
        if (args[0] === "write") { await frame.evaluate(text => navigator.clipboard.writeText(text), arg(1, "text")); return {}; }
        if (["copy", "paste"].includes(args[0])) { await page.keyboard.press(`${process.platform === "darwin" ? "Meta" : "Control"}+${args[0] === "copy" ? "c" : "v"}`); return {}; }
        throw new EngineError("Invalid clipboard command", "BROWSER_INVALID_ARGUMENTS");
      default: throw new EngineError(`Unknown browser command: ${verb}`, "BROWSER_INVALID_ARGUMENTS");
    }
  }
  private async fillSecret(args: string[]): Promise<FillSecretReceipt> {
    let parsed;
    try {
      parsed = parseFillSecretCliArgs(args);
    } catch (error) {
      if (error instanceof VaultError) throw new EngineError(error.message, error.code);
      throw error;
    }
    const { page, frame } = this.current();
    this.references.markSensitivePage(page);
    const locator = this.locator(parsed.ref);
    await locator.waitFor({ state: "attached", timeout: Math.min(this.timeout, 5000) }).catch(() => {
      throw new EngineError("Target element for fill-secret was not found.", "BROWSER_ELEMENT_NOT_FOUND");
    });
    const bindToken = randomUUID();
    const focusStatus = await locator.evaluate(focusEditableElementInPage, {
      selectAll: false,
      bindToken,
      markSecret: true
    });
    if (!focusStatus?.ok) {
      throw new EngineError(
        `Target element is not editable or focusable (${focusStatus?.reason || "not-editable"}); secret was not typed.`,
        focusStatus?.reason === "detached" ? "BROWSER_ELEMENT_NOT_FOUND" : "BROWSER_ELEMENT_NOT_EDITABLE"
      );
    }

    let cdpSessionId: string | undefined;
    let firstClearSelectDone = !parsed.clear;
    const canVerifyInFrame = typeof (frame as { evaluate?: unknown })?.evaluate === "function";
    try {
      let dispatch: CdpKeyEventDispatcher;
      if (this.cdpKeyDispatcherOverride) {
        dispatch = this.cdpKeyDispatcherOverride;
      } else {
        if (!this.transport || !this.selectedTargetId) {
          throw new EngineError("CDP transport is unavailable for real keystroke injection.", "BROWSER_DISCONNECTED");
        }
        cdpSessionId = await this.transport.attachDebug(this.selectedTargetId);
        dispatch = (method, params) => this.transport!.request(method, params, cdpSessionId);
      }
      const receipt = await resolveAndDispatchFillSecret({
        vaultStore: this.vaultStore,
        ref: parsed.ref,
        secretAlias: parsed.secretAlias,
        template: parsed.template,
        totp: parsed.totp,
        clear: parsed.clear,
        submit: parsed.submit,
        multiline: Boolean(focusStatus.multiline),
        dispatch,
        verifyTarget: canVerifyInFrame
          ? async () => {
              const selectAll = !firstClearSelectDone;
              firstClearSelectDone = true;
              const status = await frame.evaluate(verifyBoundTargetInPage, { bindToken, selectAll });
              return status || { ok: false, reason: "verify-failed" };
            }
          : undefined
      });
      this.references.clear();
      return receipt;
    } catch (error) {
      const msg = redactSecretText(error instanceof Error ? error.message : String(error));
      const rawCode = error instanceof VaultError ? error.code : (error as { code?: string })?.code || "BROWSER_ENGINE_ERROR";
      const code = rawCode === "VAULT_TARGET_DRIFT" ? "BROWSER_TARGET_DRIFT" : rawCode;
      throw new EngineError(msg, code);
    } finally {
      if (canVerifyInFrame) {
        await frame.evaluate(verifyBoundTargetInPage, { bindToken, release: true }).catch(() => {});
      }
      if (cdpSessionId && this.transport) {
        await this.transport.request("Target.detachFromTarget", { sessionId: cdpSessionId }).catch(() => {});
      }
    }
  }
  private async enrichGatewayCandidateHints(
    page: Page,
    frame: Frame,
    snapshot: string,
    candidates: ObservationDeltaCandidate[]
  ): Promise<void> {
    if (!candidates.length) return;
    const signals = extractAriaAncestorHints(snapshot);

    // Determine which candidates are unnamed or have duplicate accessible names.
    const nameCounts = new Map<string, number>();
    for (const candidate of candidates) {
      if (isUnnamedControlLabel(candidate.label)) continue;
      const key = normalizeAccessibleName(candidate.label);
      if (key) nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
    }
    const ambiguous = candidates.filter((candidate) => {
      if (isUnnamedControlLabel(candidate.label)) return true;
      const key = normalizeAccessibleName(candidate.label);
      return key.length > 0 && (nameCounts.get(key) || 0) > 1;
    });

    // Bounded live DOM probe for unnamed/duplicate candidates (max 40) when
    // locator.evaluate is available; mock/synthetic locators fall back cleanly
    // to ARIA tree ancestor signals.
    const probeLimit = Math.min(ambiguous.length, 40);
    for (let i = 0; i < probeLimit; i++) {
      const candidate = ambiguous[i];
      let loc: Locator | undefined;
      try {
        loc = this.references.locator(page, frame, candidate.ref);
      } catch {
        continue;
      }
      if (!loc || typeof loc.evaluate !== "function") continue;
      const domSignals = await loc.evaluate((el: Element) => {
        const clean = (s: unknown, n = 120) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
        const rowContainer = el.closest?.('tr,[role="row"],li,[role="listitem"],article,[role="article"],dialog,[role="dialog"],fieldset,form');
        const rowTag = rowContainer?.tagName || "";
        const rowRole = rowContainer?.getAttribute?.("role") || "";
        const containerKind = rowTag === "LI" || rowRole === "listitem" || rowTag === "ARTICLE" || rowRole === "article"
          ? "listitem"
          : rowTag === "DIALOG" || rowRole === "dialog"
            ? "dialog"
            : rowTag === "FORM" || rowTag === "FIELDSET"
              ? "form"
              : "row";
        const rootNode = (el.getRootNode?.() || document) as Document | ShadowRoot;
        const describedIds = (el.getAttribute?.("aria-describedby") || "").split(/\s+/).filter(Boolean);
        const describedBy = describedIds.length
          ? clean(describedIds.map((id) => rootNode.getElementById?.(id)?.textContent || "").join(" "), 120)
          : "";
        const imgEl = el.tagName === "IMG" ? el : el.querySelector?.("img[src]");
        const useEl = el.tagName?.toLowerCase() === "use" ? el : el.querySelector?.("use");
        const iconEl = el.querySelector?.("[data-icon],svg,i,span[class*='icon']") || el;
        return {
          rowText: rowContainer && rowContainer !== el ? clean(rowContainer.textContent, 120) : undefined,
          containerKind,
          testId: clean(el.getAttribute?.("data-testid") || el.getAttribute?.("data-test-id") || el.getAttribute?.("data-cy"), 60) || undefined,
          describedBy: describedBy || undefined,
          nameAttr: clean(el.getAttribute?.("name"), 60) || undefined,
          idAttr: clean(el.getAttribute?.("id"), 60) || undefined,
          imgSrc: clean(imgEl?.getAttribute?.("src"), 200) || undefined,
          svgUseHref: clean(useEl?.getAttribute?.("href") || useEl?.getAttribute?.("xlink:href"), 120) || undefined,
          dataIcon: clean(el.getAttribute?.("data-icon") || iconEl?.getAttribute?.("data-icon"), 60) || undefined,
          className: clean(`${el.getAttribute?.("class") || ""} ${iconEl && iconEl !== el ? iconEl.getAttribute?.("class") || "" : ""}`, 160) || undefined
        };
      }, undefined, { timeout: 500 }).catch(() => undefined);

      if (domSignals && typeof domSignals === "object") {
        const existing: CandidateHintSignals = signals.get(candidate.ref) || {};
        const icon = extractIconToken({
          imgSrc: domSignals.imgSrc,
          svgUseHref: domSignals.svgUseHref,
          dataIcon: domSignals.dataIcon,
          className: domSignals.className
        });
        signals.set(candidate.ref, {
          ...existing,
          ...(domSignals.rowText ? { rowText: domSignals.rowText, containerKind: domSignals.containerKind } : {}),
          ...(domSignals.testId ? { testId: domSignals.testId } : {}),
          ...(domSignals.describedBy ? { describedBy: domSignals.describedBy } : {}),
          ...(domSignals.nameAttr ? { nameAttr: domSignals.nameAttr } : {}),
          ...(domSignals.idAttr ? { idAttr: domSignals.idAttr } : {}),
          ...(icon ? { icon } : {})
        });
      }
    }

    attachDisambiguationHints(candidates, signals);
    const hintMap = new Map<string, string>();
    for (const candidate of candidates) {
      if (candidate.hint) hintMap.set(candidate.ref, candidate.hint);
    }
    if (hintMap.size > 0) this.references.setCandidateHints(hintMap);
  }
  private async observeCommon(args: string[]) {
    const { page, frame } = this.current();
    const input = JSON.parse(option(args, "--params") || "{}");
    const output = option(args, "--output");
    const deltaRequested = input.delta === true || input.diff === true;
    const observeRoot = typeof input.root === "string" && input.root.trim() ? input.root.trim() : undefined;

    let image: Buffer | undefined, capturedAt: string | undefined, imageError: string | undefined;
    if (input.screenshot === true || output) {
      try { image = await page.screenshot({ type: "png" }); capturedAt = new Date().toISOString(); }
      catch (error) {
        // Check the same guarded connection before returning a DOM-only result.
        await this.transport!.request("Browser.getVersion");
        imageError = error instanceof Error ? error.message : String(error);
      }
    }

    const currentUrl = frame.url();
    const documentKey = `${this.selectedTargetId || ""}:${this.navigationEpoch}`;
    const priorBaseline = this.lastObservationBaseline;
    const priorInvalidatedReason = this.baselineInvalidatedReason;
    const nowMs = this.now();

    const canPreserveRefs =
      deltaRequested &&
      evaluateDeltaFallback(
        priorBaseline,
        { url: currentUrl, documentKey, root: observeRoot },
        { nowMs, ttlMs: this.deltaBaselineTtlMs, invalidatedReason: priorInvalidatedReason }
      ) === undefined;

    const preserveRefs: PreserveRefEntry[] | undefined =
      canPreserveRefs && priorBaseline
        ? priorBaseline.candidates.map((candidate) => ({
            ref: candidate.ref,
            sourceRef: this.lastBaselineSourceRefs.get(candidate.ref),
            role: candidate.role,
            name: candidate.label
          }))
        : undefined;

    const snapshotArgs = observeRoot ? ["--root", observeRoot] : [];
    const observed = await this.references.snapshot(
      page,
      frame,
      snapshotArgs,
      preserveRefs ? { preserveRefs } : {}
    );
    const at = new Date().toISOString();
    if (output && image) await writeFile(output, image, { mode: 0o600 });
    const title = await page.title();
    const pendingDialog = this.pendingDialogInfo(page);
    const lastDialog = this.lastDialogInfo(page);

    const candidates: ObservationDeltaCandidate[] = Object.entries(observed.refs).map(([ref, item]) => ({
      ref,
      role: item.role,
      label: item.name,
      kind: ["textbox", "searchbox", "spinbutton"].includes(item.role)
        ? "fill"
        : item.role === "combobox"
          ? "select"
          : "click",
      ...(item.value !== undefined ? { value: item.value } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.href !== undefined ? { href: item.href } : {}),
      ...(item.semantics !== undefined ? { semantics: item.semantics } : {})
    }));
    await this.enrichGatewayCandidateHints(page, frame, observed.snapshot, candidates);

    const availability = {
      dom: { status: "available" as const, observedAt: at },
      screenshot: {
        status: image ? ("available" as const) : input.screenshot || output ? ("unavailable" as const) : ("not-requested" as const),
        capturedAt,
        reason: imageError
      },
      coordinates: { status: "unavailable" as const, reason: "通过本次元素引用操作；独立截图不作为坐标授权。" }
    };
    const screenshotFields = image
      ? output
        ? { screenshotPath: path.resolve(output) }
        : { screenshotDataUrl: `data:image/png;base64,${image.toString("base64")}` }
      : {};
    const dialogFields = {
      ...(pendingDialog ? { pendingDialog } : {}),
      ...(lastDialog ? { lastDialog } : {})
    };
    const rootField = observeRoot ? { root: observeRoot } : {};

    const fullObservation = {
      version: observed.version,
      snapshotGeneration: observed.snapshotGeneration,
      at,
      url: currentUrl,
      title,
      ...rootField,
      snapshot: observed.snapshot,
      fast: { candidates },
      availability,
      ...dialogFields,
      ...screenshotFields
    };

    // Always store full baseline & sourceRef map for subsequent --delta calls.
    this.lastObservationBaseline = buildDeltaBaseline({
      observationVersion: observed.version,
      snapshotGeneration: observed.snapshotGeneration,
      url: currentUrl,
      title,
      documentKey,
      root: observeRoot,
      capturedAtMs: nowMs,
      candidates,
      snapshot: observed.snapshot
    });
    this.lastBaselineSourceRefs = new Map(Object.entries(observed.sourceRefs || {}));
    this.baselineInvalidatedReason = undefined;

    if (output && !image) {
      throw Object.assign(
        new EngineError("截图不可用；partialResult 包含本次 DOM，不使用已有的输出文件。", "BROWSER_RENDER_UNAVAILABLE"),
        { partialResult: fullObservation }
      );
    }

    if (!deltaRequested) {
      return fullObservation;
    }

    const computed = computeObservationDelta(
      priorBaseline,
      {
        observationVersion: observed.version,
        snapshotGeneration: observed.snapshotGeneration,
        url: currentUrl,
        title,
        documentKey,
        root: observeRoot,
        candidates,
        snapshot: observed.snapshot
      },
      {
        nowMs,
        ttlMs: this.deltaBaselineTtlMs,
        invalidatedReason: priorInvalidatedReason
      }
    );

    if (computed.mode === "fallback") {
      return {
        ...fullObservation,
        observationVersion: observed.version,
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
        version: observed.version,
        observationVersion: observed.version,
        previousObservationVersion: computed.previousObservationVersion,
        snapshotGeneration: observed.snapshotGeneration,
        ...(computed.previousSnapshotGeneration !== undefined ? { previousSnapshotGeneration: computed.previousSnapshotGeneration } : {}),
        at,
        url: currentUrl,
        title,
        ...rootField,
        refCount: computed.refCount,
        availability,
        ...dialogFields,
        ...screenshotFields
      };
    }

    return {
      delta: true,
      unchanged: false,
      version: observed.version,
      observationVersion: observed.version,
      previousObservationVersion: computed.previousObservationVersion,
      snapshotGeneration: observed.snapshotGeneration,
      ...(computed.previousSnapshotGeneration !== undefined ? { previousSnapshotGeneration: computed.previousSnapshotGeneration } : {}),
      at,
      url: currentUrl,
      title,
      ...rootField,
      counts: computed.counts,
      added: computed.added,
      changed: computed.changed,
      removed: computed.removed,
      ...(computed.truncated ? { truncated: true, omitted: computed.omitted } : {}),
      ...(computed.contentChanged ? { contentChanged: true, contentDelta: computed.contentDelta } : {}),
      availability,
      ...dialogFields,
      ...screenshotFields
    };
  }
  private async readStructured(args: string[]): Promise<any> {
    const { page, frame } = this.current();
    const paramsJson = option(args, "--params");
    const parsedParams = paramsJson ? JSON.parse(paramsJson) as Record<string, unknown> : {};
    const rawQuery = parsedParams.query !== undefined ? parsedParams.query : option(args, "--query", "-q");
    const query = rawQuery === undefined ? "" : String(rawQuery);
    const rawCursor = parsedParams.cursor !== undefined ? parsedParams.cursor : option(args, "--cursor");
    const cursor = rawCursor === undefined ? 0 : Number(rawCursor);
    if (!Number.isInteger(cursor) || cursor < 0) {
      throw new EngineError("read cursor must be a non-negative integer", "BROWSER_INVALID_ARGUMENTS");
    }
    const rawLimit = parsedParams.limit !== undefined ? parsedParams.limit : option(args, "--limit");
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new EngineError("read limit must be an integer between 1 and 500", "BROWSER_INVALID_ARGUMENTS");
    }
    const rawTextLimit = parsedParams.textLimit !== undefined ? parsedParams.textLimit : option(args, "--text-limit");
    const textLimit = rawTextLimit === undefined ? 16000 : Number(rawTextLimit);
    if (!Number.isInteger(textLimit) || textLimit < 1 || textLimit > 200000) {
      throw new EngineError("read textLimit must be an integer between 1 and 200000", "BROWSER_INVALID_ARGUMENTS");
    }

    let fullText = await frame.locator("body").innerText().catch(() => "");
    if (typeof (frame as { evaluate?: unknown })?.evaluate === "function") {
      const sensitiveValues = await frame.evaluate(collectSensitiveFieldValuesInPage).catch(() => [] as string[]);
      for (const secretVal of sensitiveValues) {
        if (typeof secretVal === "string" && secretVal.length >= 3 && fullText.includes(secretVal)) {
          fullText = fullText.split(secretVal).join("[REDACTED]");
        }
      }
    }
    const observed = await this.references.snapshot(page, frame, ["-i"]);
    const needle = query.trim().toLowerCase();
    const allItems = Object.entries(observed.refs)
      .map(([ref, info], index) => ({
        index,
        ref,
        role: info.role,
        label: info.name
      }))
      .filter((item) => !needle || item.label.toLowerCase().includes(needle) || item.role.toLowerCase().includes(needle));

    const filteredText = needle
      ? fullText
          .split(/\r?\n/)
          .filter((line) => line.toLowerCase().includes(needle))
          .join("\n")
      : fullText;
    const textOffset = args.length === 0 ? 0 : Math.min(filteredText.length, cursor * textLimit);
    const slicedText = args.length === 0
      ? filteredText
      : filteredText.slice(textOffset, textOffset + textLimit);
    const items = allItems.slice(cursor, cursor + limit);
    const hasMoreItems = cursor + items.length < allItems.length;
    const hasMoreText = args.length > 0 && textOffset + slicedText.length < filteredText.length;
    const nextCursor = hasMoreItems ? cursor + items.length : hasMoreText ? cursor + 1 : null;

    return {
      url: frame.url(),
      title: typeof page.title === "function" ? await page.title().catch(() => "") : "",
      version: observed.version,
      ...(query ? { query } : {}),
      text: slicedText,
      totalTextLength: filteredText.length,
      items,
      totalItems: allItems.length,
      cursor,
      nextCursor,
      hasMore: hasMoreItems || hasMoreText
    };
  }
  private async pointer(args: string[]): Promise<any> {
    const { page } = this.current();
    const paramsJson = option(args, "--params");
    const num = (val: unknown, label: string): number => {
      const n = Number(val);
      if (!Number.isFinite(n)) throw new EngineError(`Invalid pointer ${label}`, "BROWSER_INVALID_ARGUMENTS");
      return n;
    };
    const validButton = (val: unknown): "left" | "right" | "middle" => {
      const btn = val === undefined ? "left" : String(val);
      if (!["left", "right", "middle"].includes(btn)) throw new EngineError("Invalid pointer button", "BROWSER_INVALID_ARGUMENTS");
      return btn as "left" | "right" | "middle";
    };

    let kind: string;
    let x: number | undefined;
    let y: number | undefined;
    let toX: number | undefined;
    let toY: number | undefined;
    let deltaX = 0;
    let deltaY = 0;
    let button: "left" | "right" | "middle" = "left";
    let steps = 8;

    if (paramsJson !== undefined) {
      const p = JSON.parse(paramsJson) as Record<string, unknown>;
      kind = String(p.kind || "");
      if (kind === "hover") kind = "move";
      button = validButton(p.button);
      if (p.steps !== undefined) steps = Math.max(1, Math.min(100, Math.floor(num(p.steps, "steps"))));
      if (p.x !== undefined || !["down", "up"].includes(kind)) x = num(p.x, "x");
      if (p.y !== undefined || !["down", "up"].includes(kind)) y = num(p.y, "y");
      if (kind === "drag") {
        toX = num(p.toX ?? p.endX, "toX");
        toY = num(p.toY ?? p.endY, "toY");
      } else if (kind === "wheel") {
        deltaX = p.deltaX === undefined ? 0 : num(p.deltaX, "deltaX");
        deltaY = num(p.deltaY ?? 0, "deltaY");
      }
    } else {
      kind = required(args[0], "pointer action");
      if (kind === "hover") kind = "move";
      button = validButton(option(args, "--button"));
      const stepsOpt = option(args, "--steps");
      if (stepsOpt !== undefined) steps = Math.max(1, Math.min(100, Math.floor(num(stepsOpt, "steps"))));
      const pos = args.slice(1).filter((token, idx, arr) => {
        if (token.startsWith("--")) return false;
        const prev = idx > 0 ? arr[idx - 1] : "";
        if (prev === "--button" || prev === "--steps") return false;
        return true;
      });
      if (["click", "dblclick", "move"].includes(kind)) {
        x = num(pos[0], "x");
        y = num(pos[1], "y");
      } else if (kind === "down" || kind === "up") {
        if (pos.length >= 2) {
          x = num(pos[0], "x");
          y = num(pos[1], "y");
        }
      } else if (kind === "wheel") {
        x = num(pos[0], "x");
        y = num(pos[1], "y");
        deltaY = num(pos[2], "deltaY");
        deltaX = pos[3] === undefined ? 0 : num(pos[3], "deltaX");
      } else if (kind === "drag") {
        x = num(pos[0], "x");
        y = num(pos[1], "y");
        toX = num(pos[2], "endX");
        toY = num(pos[3], "endY");
      } else {
        throw new EngineError("pointer expects click, dblclick, move, down, up, wheel or drag", "BROWSER_INVALID_ARGUMENTS");
      }
    }

    switch (kind) {
      case "click":
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animateClickAt(x!, y!);
        await page.mouse.click(x!, y!, { button, ...SEQUENTIAL_POINTER });
        if (this.recorder?.hasPointerOverlay()) await page.waitForTimeout(140);
        return { pointer: "click", x: x!, y: y!, button };
      case "dblclick":
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animateClickAt(x!, y!);
        await page.mouse.dblclick(x!, y!, { button, ...SEQUENTIAL_POINTER });
        if (this.recorder?.hasPointerOverlay()) await page.waitForTimeout(140);
        return { pointer: "dblclick", x: x!, y: y!, button };
      case "move":
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(x!, y!);
        await page.mouse.move(x!, y!, { steps });
        return { pointer: "move", x: x!, y: y! };
      case "down":
        if (x !== undefined && y !== undefined) {
          if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(x, y);
          await page.mouse.move(x, y);
        }
        await page.mouse.down({ button });
        return { pointer: "down", ...(x !== undefined ? { x, y } : {}), button };
      case "up":
        if (x !== undefined && y !== undefined) {
          if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(x, y);
          await page.mouse.move(x, y);
        }
        await page.mouse.up({ button });
        return { pointer: "up", ...(x !== undefined ? { x, y } : {}), button };
      case "wheel":
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(x!, y!);
        await page.mouse.move(x!, y!);
        await page.mouse.wheel(deltaX, deltaY);
        return { pointer: "wheel", x: x!, y: y!, deltaX, deltaY };
      case "drag":
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(x!, y!);
        await page.mouse.move(x!, y!);
        await page.mouse.down({ button });
        if (this.recorder?.hasPointerOverlay()) await this.recorder.animatePointerTo(toX!, toY!, 300);
        await page.mouse.move(toX!, toY!, { steps });
        await page.mouse.up({ button });
        return { pointer: "drag", x: x!, y: y!, toX: toX!, toY: toY! };
      default:
        throw new EngineError("pointer expects click, dblclick, move, down, up, wheel or drag", "BROWSER_INVALID_ARGUMENTS");
    }
  }
  private async actCommon(args: string[]) {
    return executeEngineBrowserAct({
      args,
      references: this.references,
      current: () => this.current(),
      interact: (locator, verb, verbArgs) => this.interact(locator, verb, verbArgs)
    });
  }
  private async actionCommon(args: string[]) {
    const action = parseCommonBrowserAction(JSON.parse(required(option(args, "--params"), "--params")));
    if (!this.references.version || action.version !== this.references.version) throw new EngineError("动作未执行：version 已失效，请重新 observe。", "BROWSER_STALE_REF");
    const { page, frame } = this.current();
    try {
      const locator = action.ref ? this.references.locator(page, frame, action.ref) : undefined;
      if (action.kind === "press") {
        if (locator) await locator.press(action.value!); else await page.keyboard.press(action.value!);
      } else if (action.kind === "scroll") {
        const direction = action.value || "down";
        const delta = { up: [0, -600], down: [0, 600], left: [-600, 0], right: [600, 0] }[direction]!;
        if (locator) await locator.evaluate((el, [left, top]) => el.scrollBy({ left, top, behavior: "instant" }), delta);
        else await frame.evaluate(([left, top]) => window.scrollBy({ left, top, behavior: "instant" }), delta);
      } else {
        if (action.kind === "upload") for (const file of action.files!) {
          if (!path.isAbsolute(file) || !(await stat(file).catch(() => undefined))?.isFile()) throw new EngineError("upload.files 必须指向已有的绝对文件路径。", "BROWSER_INVALID_ARGUMENTS");
        }
        await this.interact(locator!, action.kind, action.kind === "upload" ? action.files! : action.value !== undefined ? [action.value] : []);
      }
      return { action: action.kind, actionOutcome: "completed", nextStep: "reobserve" };
    } finally { this.references.clear(); }
  }
  private async animateLocatorForRecording(locator: Locator, kind: "click" | "move"): Promise<void> {
    if (!this.recorder?.hasPointerOverlay()) return;
    const box = await locator.boundingBox().catch(() => null);
    if (!box || box.width <= 0 || box.height <= 0) return;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    if (kind === "click") await this.recorder.animateClickAt(cx, cy);
    else await this.recorder.animatePointerTo(cx, cy);
  }
  private async preValidateElementAction(locator: Locator, verb: string, args: string[]): Promise<void> {
    if (["click", "dblclick", "hover", "focus", "fill", "type", "check", "uncheck", "select", "upload"].includes(verb) && typeof locator.count === "function") {
      const count = await locator.count().catch(() => 1);
      if (count > 1) {
        throw new EngineError(
          `Selector matched ${count} elements ambiguously; narrow the selector or use a unique @ref.`,
          formValidationErrorCode("ambiguous"),
          { validationCode: "ambiguous", matchCount: count }
        );
      }
    }
    if (["click", "dblclick", "fill", "type", "check", "uncheck", "select", "upload"].includes(verb) && typeof locator.evaluate === "function") {
      const validation = await locator
        .evaluate(validateFormElementInPage, { verb, values: verb === "select" ? args : undefined })
        .catch(() => undefined) as FormPreActionValidationResult | undefined;
      if (validation && typeof validation === "object" && validation.ok === false && validation.validationCode) {
        throw new EngineError(
          validation.message || `Form pre-action validation failed: ${validation.validationCode}`,
          formValidationErrorCode(validation.validationCode),
          {
            validationCode: validation.validationCode,
            ...(validation.availableOptions ? { availableOptions: validation.availableOptions } : {}),
            ...(validation.matchCount !== undefined ? { matchCount: validation.matchCount } : {})
          }
        );
      }
    }
    if ((verb === "click" || verb === "dblclick") && typeof locator.evaluate === "function") {
      const hitTest = await locator
        .evaluate(checkClickHitTestInPage)
        .catch(() => undefined) as ClickHitTestResult | undefined;
      if (hitTest && typeof hitTest === "object" && hitTest.occluded === true) {
        const culprit = hitTest.interceptingElement;
        const label = culprit
          ? `<${culprit.tag}${culprit.id ? `#${culprit.id}` : ""}${culprit.role ? `[role="${culprit.role}"]` : ""}>`
          : "another element";
        throw new EngineError(
          `Click target is intercepted by ${label} even after scrolling to center. Inspect details.interceptingElement before acting again.`,
          "BROWSER_CLICK_INTERCEPTED",
          {
            ...(culprit ? { interceptingElement: culprit } : {}),
            scrolledToCenter: hitTest.scrolledToCenter
          }
        );
      }
    }
  }
  private async interact(locator: Locator, verb: string, args: string[]): Promise<any> {
    await this.preValidateElementAction(locator, verb, args);
    const recActive = Boolean(this.recorder?.hasPointerOverlay());
    const pointer = ["click", "dblclick", "hover", "check", "uncheck"].includes(verb)
      ? await hiddenPagePointerOptions(this.current().page, locator)
      : {};
    // On a hidden page the forced action is verified: no trusted pointer event means it never arrived.
    const act = <T>(run: () => Promise<T>): Promise<T> => pointer.force
      ? verifyHiddenPageInput(locator, run, {
        expect: verb === "hover" ? "move" : "press",
        judgeSuccess: verb !== "check" && verb !== "uncheck",
        judgeTarget: verb === "click" || verb === "dblclick"
      })
      : run();
    const runWithInterceptAttribution = async <T>(run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/intercepts pointer events/i.test(msg) && !(error instanceof EngineError)) {
          const hitTest = typeof locator.evaluate === "function"
            ? await locator.evaluate(checkClickHitTestInPage).catch(() => undefined) as ClickHitTestResult | undefined
            : undefined;
          throw new EngineError(
            "Click target was intercepted by another element. Inspect details.interceptingElement before acting again.",
            "BROWSER_CLICK_INTERCEPTED",
            {
              ...(hitTest?.interceptingElement ? { interceptingElement: hitTest.interceptingElement } : {}),
              scrolledToCenter: Boolean(hitTest?.scrolledToCenter)
            }
          );
        }
        throw error;
      }
    };
    switch (verb) {
      case "click":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        if (has(args, "--new-tab")) {
          const [popup] = await Promise.all([this.current().context.waitForEvent("page"), runWithInterceptAttribution(() => act(() => locator.click({ ...pointer, ...SEQUENTIAL_POINTER, modifiers: [process.platform === "darwin" ? "Meta" : "Control"] })))]);
          await this.select(popup); return { url: popup.url() };
        }
        await runWithInterceptAttribution(() => act(() => locator.click({ ...pointer, ...SEQUENTIAL_POINTER })));
        if (recActive) await this.current().page.waitForTimeout(140);
        break;
      case "dblclick":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        await runWithInterceptAttribution(() => act(() => locator.dblclick({ ...pointer, ...SEQUENTIAL_POINTER })));
        if (recActive) await this.current().page.waitForTimeout(140);
        break;
      case "hover":
        if (recActive) await this.animateLocatorForRecording(locator, "move");
        await act(() => locator.hover(pointer));
        break;
      case "focus":
        if (recActive) await this.animateLocatorForRecording(locator, "move");
        await locator.focus();
        break;
      case "fill":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        await locator.fill(required(args[0], "text"));
        break;
      case "type":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        await locator.pressSequentially(required(args[0], "text"));
        break;
      case "check":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        await act(() => setCheckedSequentially(locator, true, pointer));
        if (recActive) await this.current().page.waitForTimeout(120);
        break;
      case "uncheck":
        if (recActive) await this.animateLocatorForRecording(locator, "click");
        await act(() => setCheckedSequentially(locator, false, pointer));
        if (recActive) await this.current().page.waitForTimeout(120);
        break;
      case "select": {
        const values = args.length ? args : [required(undefined, "value")];
        const controlMeta = await locator.evaluate((el) => {
          const tagName = (el.tagName || "").toUpperCase();
          if (tagName === "SELECT") {
            const selectEl = el as HTMLSelectElement;
            const opts = selectEl.options
              ? Array.from(selectEl.options).map((o) => ({ value: o.value, label: o.label }))
              : [];
            return { isNativeSelect: true as const, options: opts, role: "combobox", expanded: false, popupIds: [] as string[] };
          }
          const role = (el.getAttribute("role") || "").toLowerCase();
          const expanded = el.getAttribute("aria-expanded") === "true";
          const popupAttr = [el.getAttribute("aria-controls"), el.getAttribute("aria-owns")]
            .filter((v): v is string => Boolean(v && v.trim()))
            .flatMap((v) => v.trim().split(/\s+/));
          return { isNativeSelect: false as const, options: [] as Array<{ value: string; label: string }>, role, expanded, popupIds: popupAttr };
        });
        if (controlMeta.isNativeSelect) {
          await locator.selectOption(
            values.map((value) => controlMeta.options.some((o) => o.value === value) ? { value } : { label: value })
          );
          break;
        }
        const { frame } = this.current();
        for (const targetValue of values) {
          const stateNow = await locator.evaluate((el) => ({
            role: (el.getAttribute("role") || "").toLowerCase(),
            expanded: el.getAttribute("aria-expanded") === "true"
          }));
          if (stateNow.role !== "listbox" && !stateNow.expanded) {
            await locator.click(SEQUENTIAL_POINTER);
          }
          const optionSelector = controlMeta.popupIds.length > 0
            ? controlMeta.popupIds
                .map((id) => `#${CSS_ESCAPE_SAFE(id)} [role="option"], #${CSS_ESCAPE_SAFE(id)} [role="menuitemradio"], #${CSS_ESCAPE_SAFE(id)} [role="menuitem"]`)
                .join(", ") + ', [role="option"], [role="menuitemradio"]'
            : '[role="option"], [role="menuitemradio"], [role="listbox"] > li';
          const candidates = frame.locator(optionSelector);
          await candidates.first().waitFor({ state: "visible", timeout: Math.min(this.timeout, 5000) }).catch(() => undefined);
          const rawMatchResult: any = await candidates.evaluateAll((elements, desired) => {
            const norm = (s: string) => s.replace(/\s+/g, " ").trim();
            const targetNorm = norm(desired);
            const targetLower = targetNorm.toLowerCase();
            const isVisible = (el: Element) => {
              const htmlEl = el as HTMLElement;
              const style = window.getComputedStyle(htmlEl);
              if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
              const rect = htmlEl.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            };
            const visibleItems = elements
              .map((el, idx) => ({ el, idx }))
              .filter(({ el }) => isVisible(el));
            const availableOptions = visibleItems.slice(0, 20).map(({ el }) => ({
              value: String(el.getAttribute("data-value") ?? el.getAttribute("value") ?? ""),
              label: norm((el as HTMLElement).innerText || el.textContent || el.getAttribute("aria-label") || "")
            }));
            const exact = visibleItems.filter(({ el }) => {
              const dataVal = el.getAttribute("data-value") ?? el.getAttribute("value");
              const ariaLabel = el.getAttribute("aria-label");
              const text = norm((el as HTMLElement).innerText || el.textContent || "");
              return dataVal === desired || (ariaLabel !== null && norm(ariaLabel) === targetNorm) || text === targetNorm;
            });
            if (exact.length === 1) return { status: "ok" as const, index: exact[0].idx, availableOptions };
            if (exact.length > 1) return { status: "ambiguous" as const, matchCount: exact.length, availableOptions };
            const insensitive = visibleItems.filter(({ el }) => {
              const dataVal = (el.getAttribute("data-value") ?? el.getAttribute("value") ?? "").toLowerCase();
              const ariaLabel = norm(el.getAttribute("aria-label") || "").toLowerCase();
              const text = norm((el as HTMLElement).innerText || el.textContent || "").toLowerCase();
              return dataVal === targetLower || ariaLabel === targetLower || text === targetLower;
            });
            if (insensitive.length === 1) return { status: "ok" as const, index: insensitive[0].idx, availableOptions };
            if (insensitive.length > 1) return { status: "ambiguous" as const, matchCount: insensitive.length, availableOptions };
            return { status: "option_not_found" as const, availableOptions };
          }, targetValue);
          const matchResult = typeof rawMatchResult === "number"
            ? (rawMatchResult >= 0 ? { status: "ok" as const, index: rawMatchResult } : { status: "option_not_found" as const })
            : rawMatchResult;
          if (matchResult?.status === "ambiguous") {
            throw new EngineError(
              `Option "${targetValue}" matched ${matchResult.matchCount} visible options ambiguously in custom combobox/listbox`,
              formValidationErrorCode("ambiguous"),
              { validationCode: "ambiguous", matchCount: matchResult.matchCount, availableOptions: matchResult.availableOptions }
            );
          }
          if (!matchResult || matchResult.status !== "ok" || typeof matchResult.index !== "number" || matchResult.index < 0) {
            throw new EngineError(
              `Option "${targetValue}" not found in custom combobox/listbox`,
              formValidationErrorCode("option_not_found"),
              { validationCode: "option_not_found", ...(matchResult?.availableOptions ? { availableOptions: matchResult.availableOptions } : {}) }
            );
          }
          await candidates.nth(matchResult.index).click(SEQUENTIAL_POINTER);
        }
        break;
      }
      case "scrollinto": case "scrollintoview": await locator.scrollIntoViewIfNeeded(); break;
      case "upload": if (!args.length) throw new EngineError("Missing upload files"); await locator.setInputFiles(args.map(file => path.resolve(file))); break;
      case "text": return { text: await locator.innerText() };
      default: throw new EngineError(`Unsupported element action: ${verb}`, "BROWSER_INVALID_ARGUMENTS");
    }
    return { action: verb };
  }
  private async get(args: string[]): Promise<any> {
    const { page, frame } = this.current();
    if (args[0] === "url") return { url: await frame.evaluate(() => location.href) };
    if (args[0] === "title") return { title: await page.title() };
    const locator = this.locator(required(args[1], "selector"));
    switch (args[0]) {
      case "text": return { text: await locator.innerText() };
      case "html": return { html: await locator.innerHTML() };
      case "value": {
        const sensitive = await locator.evaluate(isSensitiveElementInPage).catch(() => false);
        if (sensitive) return { value: "[REDACTED]", redacted: true };
        return { value: await locator.inputValue() };
      }
      case "attr": return { value: await locator.getAttribute(required(args[2], "attribute")) };
      case "count": return { count: await locator.count() };
      case "box": return { box: await locator.boundingBox() };
      case "styles": return { styles: await locator.evaluate(el => Object.fromEntries(Array.from(getComputedStyle(el)).map(name => [name, getComputedStyle(el).getPropertyValue(name)]))) };
      default: throw new EngineError("Unknown get operation", "BROWSER_INVALID_ARGUMENTS");
    }
  }
  private async find(args: string[]): Promise<any> {
    const { frame } = this.current();
    const [kind, query] = args;
    const exact = has(args, "--exact");
    let locator: Locator, actionIndex = 2;
    switch (kind) {
      case "role": locator = frame.getByRole(required(query, "role") as Parameters<Frame["getByRole"]>[0], { name: option(args, "--name"), exact }); break;
      case "text": locator = frame.getByText(required(query, "text"), { exact }); break;
      case "label": locator = frame.getByLabel(required(query, "label"), { exact }); break;
      case "placeholder": locator = frame.getByPlaceholder(required(query, "placeholder"), { exact }); break;
      case "alt": locator = frame.getByAltText(required(query, "alt"), { exact }); break;
      case "title": locator = frame.getByTitle(required(query, "title"), { exact }); break;
      case "testid": locator = frame.getByTestId(required(query, "test id")); break;
      case "first": locator = this.locator(required(query, "selector")).first(); break;
      case "last": locator = this.locator(required(query, "selector")).last(); break;
      case "nth":
        if (!/^\d+$/.test(query || "")) throw new EngineError("Invalid element index", "BROWSER_INVALID_ARGUMENTS");
        locator = this.locator(required(args[2], "selector")).nth(Number(query)); actionIndex = 3; break;
      default: throw new EngineError("Unknown find operation", "BROWSER_INVALID_ARGUMENTS");
    }
    return this.interact(locator, required(args[actionIndex], "action"), args.slice(actionIndex + 1));
  }
  private async mouse(args: string[]): Promise<any> {
    const { page } = this.current();
    const number = (i: number) => {
      const n = Number(required(args[i], "coordinate"));
      if (!Number.isFinite(n)) throw new EngineError("Invalid pointer coordinate", "BROWSER_INVALID_ARGUMENTS");
      return n;
    };
    if (args[0] === "move") await page.mouse.move(number(1), number(2));
    else if (args[0] === "wheel") await page.mouse.wheel(args[2] === undefined ? 0 : number(2), number(1));
    else if (args[0] === "down" || args[0] === "up") {
      const button = args[1] || "left";
      if (!["left", "right", "middle"].includes(button)) throw new EngineError("Invalid mouse button", "BROWSER_INVALID_ARGUMENTS");
      await page.mouse[args[0]]({ button: button as "left" | "right" | "middle" });
    } else throw new EngineError("Unknown mouse command", "BROWSER_INVALID_ARGUMENTS");
    return {};
  }
  private async scroll(args: string[]): Promise<any> {
    const direction = required(args[0], "scroll direction");
    if (!["up", "down", "left", "right"].includes(direction)) throw new EngineError("Invalid scroll direction", "BROWSER_INVALID_ARGUMENTS");
    const amount = args[1] && !args[1].startsWith("-") ? positiveNumber(args[1], "scroll distance") : 600;
    const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
    const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
    const selector = option(args, "--selector");
    if (selector) await this.locator(selector).evaluate((el, delta) => el.scrollBy(delta.dx, delta.dy), { dx, dy });
    else await this.current().page.mouse.wheel(dx, dy);
    return { scrolled: direction, pixels: amount };
  }
  private async wait(args: string[]): Promise<any> {
    const { page, frame } = this.current();
    const settledInline = args.find((a) => a.startsWith("--settled="));
    const settledRequested = has(args, "--settled") || settledInline !== undefined;
    if (settledRequested) {
      const quietArg = option(args, "--quiet-ms");
      const maxArg = option(args, "--max-ms") ?? (settledInline ? settledInline.slice("--settled=".length) : undefined);
      const settled = await this.waitForPageSettled({
        ...(quietArg !== undefined ? { quietMs: Number(quietArg) } : {}),
        ...(maxArg !== undefined && maxArg !== "" ? { maxWaitMs: Number(maxArg) } : {})
      });
      return { waited: true, ...settled };
    }
    const text = option(args, "--text"), url = option(args, "--url"), load = option(args, "--load"), fn = option(args, "--fn");
    if (text !== undefined) await frame.getByText(text).first().waitFor({ state: "visible" });
    else if (url !== undefined) await frame.waitForURL(url, { timeout: this.timeout });
    else if (load !== undefined) {
      if (!["load", "domcontentloaded", "networkidle"].includes(load)) throw new EngineError("Invalid load state");
      await frame.waitForLoadState(load as "load", { timeout: this.timeout });
    } else if (fn !== undefined) { const handle = await frame.waitForFunction(fn, undefined, { timeout: this.timeout }); await handle.dispose(); }
    else if (/^\d+$/.test(args[0] || "")) await page.waitForTimeout(Math.min(Number(args[0]), 300000));
    else {
      const state = option(args, "--state") || "visible";
      if (!["attached", "detached", "visible", "hidden"].includes(state)) throw new EngineError("Invalid wait state");
      await this.locator(required(args[0], "selector")).waitFor({ state: state as "visible" });
    }
    return { waited: true };
  }
  private async tab(args: string[]): Promise<any> {
    const context = this.context!, page = this.page;
    if (!args.length || args[0] === "list") {
      // Touch the selected page so Gateway observes the operation, not only cached metadata.
      if (page && !page.isClosed()) await page.title();
      return { tabs: await Promise.all([...this.tabs].map(async ([p, info]) => ({ ...info, active: p === this.page, url: p.url(), title: await p.title().catch(() => "") }))) };
    }
    if (args[0] === "new") {
      const next = await context.newPage(); await this.select(next);
      const label = option(args, "--label"); if (label) this.tabs.get(next)!.label = label;
      if (args[1] && !args[1].startsWith("--")) await next.goto(args[1], { waitUntil: "domcontentloaded" });
      return { ...this.tabs.get(next), url: next.url() };
    }
    const target = args[0] === "close" ? args[1] : args[0];
    const selected = target ? [...this.tabs].find(([, info]) => info.id === target || info.targetId === target || info.label === target)?.[0] : page;
    if (!selected) throw new EngineError(`Unknown tab: ${target}`, "BROWSER_INVALID_ARGUMENTS");
    if (args[0] === "close") { const id = this.tabs.get(selected)?.id; await selected.close(); return { closed: id }; }
    await this.select(selected);
    await selected.evaluate(() => document.title);
    return { ...this.tabs.get(selected), url: selected.url(), title: await selected.title() };
  }
  private async resolveRedlineSelector(selector: string, stampedTag: string, stampCounter: { value: number }): Promise<string> {
    if (!/^@?e\d+$/.test(selector.trim())) return selector;
    const token = `pp-${++stampCounter.value}`;
    try {
      await this.locator(selector.trim()).first().evaluate((el, pair) => {
        el.setAttribute(pair.attr, pair.token);
      }, { attr: stampedTag, token });
      return `[${stampedTag}="${token}"]`;
    } catch {
      return selector;
    }
  }
  private async screenshot(args: string[]): Promise<any> {
    const { page, frame } = this.current();
    const invalid: (message: string) => never = (message: string) => { throw new EngineError(message, "BROWSER_INVALID_ARGUMENTS"); };
    let outputArg: string | undefined;
    let positionalPath: string | undefined;
    let fullPage = false;
    let annotate = false;
    let qualityArg: string | undefined;
    let formatArg: string | undefined;
    let screenshotDir: string | undefined;
    let selectorArg: string | undefined;
    let containerArg: string | undefined;
    let contextPadding: number | undefined;
    let redlineSpecFile: string | undefined;
    let redlineTitle: string | undefined;
    const redlineArgs: string[] = [];

    const rest = [...args];
    while (rest.length) {
      const arg = rest.shift()!;
      const parsed = splitLongFlag(arg);
      if (!parsed) {
        if (arg.startsWith("-")) invalid(`Unsupported screenshot option: ${arg}`);
        if (positionalPath !== undefined) invalid(`Unexpected extra screenshot argument: ${arg}`);
        positionalPath = arg;
        continue;
      }
      const key = parsed.flag;
      const takeVal = (label = key): string => {
        const val = parsed.hasInlineValue ? parsed.inlineValue : rest.shift();
        if (val === undefined || !val.length) invalid(`${label} requires a value`);
        return val;
      };
      const requireBool = () => {
        if (parsed.hasInlineValue) invalid(`${key} does not take a value`);
      };
      if (key === "--output" || key === "--out") {
        if (outputArg !== undefined) invalid("Do not specify both --output and --out");
        outputArg = takeVal();
      } else if (key === "--full" || key === "--full-page") {
        requireBool(); fullPage = true;
      } else if (key === "--annotate") {
        requireBool(); annotate = true;
      } else if (key === "--screenshot-quality" || key === "--quality") {
        qualityArg = takeVal();
      } else if (key === "--screenshot-format") {
        formatArg = takeVal();
      } else if (key === "--screenshot-dir") {
        screenshotDir = takeVal();
      } else if (key === "--selector") {
        selectorArg = takeVal();
      } else if (key === "--container") {
        containerArg = takeVal();
      } else if (key === "--context-padding") {
        contextPadding = parseContextPadding(takeVal(), invalid);
      } else if (key === "--redline") {
        redlineArgs.push(takeVal());
      } else if (key === "--redline-spec-file") {
        redlineSpecFile = takeVal();
      } else if (key === "--redline-title") {
        redlineTitle = takeVal();
      } else {
        invalid(`Unsupported screenshot option: ${arg}`);
      }
    }

    if (outputArg !== undefined && positionalPath !== undefined) {
      invalid("Do not specify both positional screenshot path and --output/--out");
    }
    const destination = path.resolve(outputArg || positionalPath || path.join(screenshotDir || os.tmpdir(), `profilepilot-${randomUUID()}.png`));
    await mkdir(path.dirname(destination), { recursive: true });
    const type = formatArg || (/\.jpe?g$/i.test(destination) ? "jpeg" : "png");
    if (!["png", "jpeg"].includes(type)) throw new EngineError("Invalid screenshot format", "BROWSER_INVALID_ARGUMENTS");

    const effectiveContainer = containerArg || selectorArg;
    const redlineSpec = loadRedlineSpecFromInputs({
      redlineArgs,
      specFile: redlineSpecFile,
      container: containerArg,
      contextPadding,
      title: redlineTitle
    }, invalid);

    const overlayId = `profilepilot-screenshot-${randomUUID()}`;
    const redlineOverlayId = `profilepilot-redline-${randomUUID()}`;
    const stampedAttr = `data-pp-rl-${randomUUID().slice(0, 8)}`;
    const stampCounter = { value: 0 };
    let snapshot: Awaited<ReturnType<EngineReferences["snapshot"]>> | undefined;
    let redlineResult: RedlineInjectResult | undefined;
    let clip: RedlineRect | undefined;

    try {
      if (annotate) {
        snapshot = await this.references.snapshot(page, frame, []);
        const boxes = await this.references.boxes(page);
        await page.evaluate(({ id, boxes }) => {
          const root = document.createElement("div");
          root.id = id;
          root.dataset.profilepilotOverlay = "screenshot";
          const shadow = root.attachShadow({ mode: "open" });
          const rules: string[] = [
            ":host { position: absolute !important; left: 0 !important; top: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; pointer-events: none !important; overflow: visible !important; }",
            ".pp-ann-box { position: absolute; border: 2px solid #e11d48; box-sizing: border-box; pointer-events: none; }",
            ".pp-ann-label { position: absolute; left: 0; top: 0; font: 12px/1.2 sans-serif; background: #e11d48; color: #ffffff; padding: 2px 4px; white-space: nowrap; pointer-events: none; }"
          ];
          boxes.forEach((box, index) => {
            const left = Math.round((box.x + window.scrollX) * 100) / 100;
            const top = Math.round((box.y + window.scrollY) * 100) / 100;
            const width = Math.max(0, Math.round(box.width * 100) / 100);
            const height = Math.max(0, Math.round(box.height * 100) / 100);
            rules.push(`.pp-ann-b${index} { left: ${left}px; top: ${top}px; width: ${width}px; height: ${height}px; }`);
            const item = document.createElement("div");
            item.className = `pp-ann-box pp-ann-b${index}`;
            const label = document.createElement("span");
            label.className = "pp-ann-label";
            label.textContent = "@" + box.ref;
            item.append(label);
            shadow.append(item);
          });
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(rules.join("\n"));
          shadow.adoptedStyleSheets = [sheet];
          (document.body || document.documentElement).append(root);
        }, { id: overlayId, boxes });
      }

      if (redlineSpec) {
        const resolvedTargets = await Promise.all(
          redlineSpec.targets.map(async (t) => ({
            ...t,
            selector: await this.resolveRedlineSelector(t.selector, stampedAttr, stampCounter)
          }))
        );
        const resolvedGaps = redlineSpec.gaps
          ? await Promise.all(
              redlineSpec.gaps.map(async (g) => ({
                ...g,
                from: await this.resolveRedlineSelector(g.from, stampedAttr, stampCounter),
                to: await this.resolveRedlineSelector(g.to, stampedAttr, stampCounter)
              }))
            )
          : undefined;
        const resolvedContainer = effectiveContainer
          ? await this.resolveRedlineSelector(effectiveContainer, stampedAttr, stampCounter)
          : redlineSpec.container
            ? await this.resolveRedlineSelector(redlineSpec.container, stampedAttr, stampCounter)
            : undefined;
        const resolvedSpec = {
          ...redlineSpec,
          targets: resolvedTargets,
          ...(resolvedGaps ? { gaps: resolvedGaps } : {}),
          ...(resolvedContainer ? { container: resolvedContainer } : {})
        };
        const script = buildRedlineInjectScript(redlineOverlayId, resolvedSpec, {
          fullPage,
          scrollIntoView: !fullPage,
          fallbackContainer: resolvedContainer,
          explicitContextPadding: contextPadding
        });
        redlineResult = await page.evaluate(script) as RedlineInjectResult;
        if (redlineResult.targetCount === 0) {
          throw new EngineError(
            `Redline targets not found or zero-size: ${redlineResult.missingSelectors.join(", ") || "none"}`,
            "BROWSER_ELEMENT_NOT_FOUND"
          );
        }
        // Force synchronous layout without awaiting rAF (background/occluded tabs throttle rAF).
        await page.evaluate(() => { void document.documentElement.offsetHeight; });
        if (redlineResult.suggestedClip) {
          clip = redlineResult.suggestedClip;
        }
      } else if (effectiveContainer) {
        const resolvedSelector = await this.resolveRedlineSelector(effectiveContainer, stampedAttr, stampCounter);
        const cropInfo = await page.evaluate(buildElementCropRectScript(resolvedSelector, {
          fullPage,
          contextPadding: contextPadding ?? 0
        })) as { error?: string; clip?: RedlineRect };
        if (cropInfo?.error || !cropInfo?.clip) {
          throw new EngineError(
            `Screenshot selector "${effectiveContainer}" could not be captured (${cropInfo?.error || "not_found"})`,
            "BROWSER_ELEMENT_NOT_FOUND"
          );
        }
        clip = cropInfo.clip;
      }

      await page.screenshot({
        path: destination,
        type: type as "png" | "jpeg",
        quality: type === "jpeg" && qualityArg ? Number(qualityArg) : undefined,
        fullPage: clip ? fullPage : fullPage,
        ...(clip ? { clip } : {})
      });
    } finally {
      if (snapshot) await page.evaluate(id => document.getElementById(id)?.remove(), overlayId).catch(() => {});
      if (redlineSpec) await page.evaluate(buildRedlineCleanupScript(redlineOverlayId)).catch(() => {});
      if (stampCounter.value > 0) {
        await page.evaluate((attr) => {
          document.querySelectorAll(`[${attr}]`).forEach(el => el.removeAttribute(attr));
        }, stampedAttr).catch(() => {});
      }
    }

    return {
      path: destination,
      capturedAt: new Date().toISOString(),
      coordinateObservation: false,
      ...(clip ? { clip } : {}),
      ...(snapshot ? { refs: snapshot.refs, snapshot: snapshot.snapshot } : {}),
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
  }
  private async record(args: string[], parentCommand?: EngineCommand): Promise<any> {
    const { page } = this.current();
    const invalid: (message: string) => never = (message: string) => { throw new EngineError(message, "BROWSER_INVALID_ARGUMENTS"); };
    const parsed = parseRecordCliArgs(args, { defaultAction: "status", onError: invalid });
    const sub = parsed.action;

    if (sub === "status") {
      if (!this.recorder) {
        const ffmpeg = isFfmpegAvailable();
        return {
          active: false, tabIsolated: true, unredacted: true,
          cursor: false, ripple: false, clickFeedback: false, gif: false,
          frameCount: 0, droppedFrames: 0, bytes: 0, durationMs: 0, ffmpegAvailable: ffmpeg.available
        };
      }
      return { ...this.recorder.status(), clickFeedback: Boolean(this.clickFeedback?.isInstalled()) };
    }

    const createRecorderSession = async () => {
      if (this.recorder?.isActive()) {
        invalid("Recording is already active for this session; run record stop first.");
      }
      if (!this.selectedTargetId) {
        throw new EngineError("No active page target available for recording.", "BROWSER_TARGET_UNAVAILABLE");
      }
      if (this.recordSessionId) await this.detachRecorder();
      const sessionId = await this.transport!.attachDebug(this.selectedTargetId);
      this.recordSessionId = sessionId;
      this.recordTarget = this.selectedTargetId;
      const transportCheck = () => {
        this.current();
        if (!this.recordSessionId || this.recordSessionId !== sessionId) {
          throw new EngineError("Recording session detached", "BROWSER_DISCONNECTED");
        }
      };
      const transport = {
        check: transportCheck,
        send: (cdpMethod: string, cdpParams: Record<string, unknown> = {}) => {
          transportCheck();
          return this.transport!.request(cdpMethod, cdpParams, sessionId);
        }
      };
      this.recorder = new BrowserTabRecorder(
        transport,
        this.artifactsDir || path.join(os.tmpdir(), "profilepilot-recordings")
      );
      return { recorder: this.recorder, transport };
    };

    const fallbackFrame = async () => {
      try {
        const buf = await page.screenshot({ type: "jpeg", quality: 90 });
        return buf.toString("base64");
      } catch {
        return undefined;
      }
    };

    if (sub === "run") {
      const { commands: rawRows, bail } = parseGatewayRecordSteps(parsed, invalid);
      const sessionName = parentCommand?.session || "default";
      const timeoutVal = String(parentCommand?.timeout || this.timeout);
      const commands = rawRows.map((row) => parseEngineCommand(["--session", sessionName, "--timeout", timeoutVal, ...row]));
      if (commands.some((item) => item.session !== sessionName || item.endpoint || ["connect", "close", "quit", "exit", "batch", "record"].includes(item.args[0]))) {
        invalid("record run steps cannot switch connections, sessions, lifecycle, or nest batch/record.");
      }
      const { recorder, transport } = await createRecorderSession();
      this.batchDepth += 1;
      try {
        return await runOrchestratedRecording({
          recorder,
          clickFeedbackTransport: transport,
          outputPath: parsed.outputPath,
          format: parsed.format,
          qualityPreset: parsed.qualityPreset,
          quality: parsed.quality,
          crisp: parsed.crisp,
          fps: parsed.fps,
          maxWidth: parsed.maxWidth,
          maxHeight: parsed.maxHeight,
          maxDurationSec: parsed.maxDurationSec,
          cursor: parsed.cursor,
          ripple: parsed.ripple,
          clickFeedback: parsed.clickFeedback,
          gif: parsed.gif,
          gifPath: parsed.gifPath,
          bail,
          keepTempOnError: parsed.keepTempOnError,
          fallbackFrame,
          onSessionClose: () => this.detachRecorder(),
          steps: commands.map((item) => ({
            label: item.args.join(" "),
            execute: async () => {
              const data = await this.execute(item);
              return { ok: true, result: data };
            }
          }))
        });
      } finally {
        this.batchDepth = Math.max(0, this.batchDepth - 1);
      }
    }

    if (sub === "start") {
      const resolvedQuality = resolveRecordQualityConfig({
        qualityPreset: parsed.qualityPreset,
        crisp: parsed.crisp,
        fps: parsed.fps,
        quality: parsed.quality,
        maxWidth: parsed.maxWidth,
        maxHeight: parsed.maxHeight
      });
      const { recorder, transport } = await createRecorderSession();
      try {
        const started = await recorder.start({
          format: parsed.format,
          outputPath: parsed.outputPath,
          fps: resolvedQuality.fps,
          quality: resolvedQuality.quality,
          maxWidth: resolvedQuality.maxWidth,
          maxHeight: resolvedQuality.maxHeight,
          maxDurationSec: parsed.maxDurationSec,
          cursor: parsed.cursor,
          ripple: parsed.ripple,
          gif: parsed.gif,
          gifPath: parsed.gifPath,
          crisp: resolvedQuality.crisp
        });
        let clickFeedbackInstalled = false;
        if (parsed.clickFeedback === true) {
          this.clickFeedback = new ClickFeedbackController(transport);
          clickFeedbackInstalled = await this.clickFeedback.install();
        }
        return {
          ...started,
          qualityPreset: resolvedQuality.qualityPreset,
          ...(parsed.clickFeedback !== undefined ? { clickFeedback: clickFeedbackInstalled } : {})
        };
      } catch (error) {
        await this.detachRecorder();
        throw error;
      }
    }

    const recorder = this.recorder;
    if (!recorder) {
      invalid("No recording in progress; run record start first.");
    }
    try {
      return await recorder.stop({
        outputPath: parsed.outputPath,
        format: parsed.format,
        gif: parsed.gif,
        gifPath: parsed.gifPath,
        fallbackFrame
      });
    } finally {
      await this.detachRecorder();
    }
  }
  private async download(selector: string, destination: string): Promise<any> {
    const { page } = this.current();
    await mkdir(path.dirname(destination), { recursive: true });
    await this.transport!.request("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: this.artifactsDir!, eventsEnabled: true });
    try {
      const [download] = await Promise.all([page.waitForEvent("download"), this.locator(selector).click(SEQUENTIAL_POINTER)]);
      await download.saveAs(destination);
      const error = await download.failure();
      if (error) throw new EngineError(`Download failed: ${error}`);
      return { path: destination, suggestedFilename: download.suggestedFilename() };
    } finally {
      await this.transport?.request("Browser.setDownloadBehavior", { behavior: "default", eventsEnabled: false }).catch(() => {});
    }
  }
  private async cookies(args: string[]): Promise<any> {
    const { context, page } = this.current();
    if (!args.length || args[0] === "get") return { cookies: await context.cookies() };
    if (args[0] === "clear") { await context.clearCookies(); return {}; }
    if (args[0] === "set") {
      const domain = option(args, "--domain"), cookiePath = option(args, "--path") || "/";
      await context.addCookies([{ name: required(args[1], "cookie name"), value: required(args[2], "cookie value"),
        ...(domain ? { domain, path: cookiePath } : { url: page.url() }), secure: has(args, "--secure"), httpOnly: has(args, "--http-only") }]);
      return {};
    }
    throw new EngineError("Unknown cookies operation", "BROWSER_INVALID_ARGUMENTS");
  }
  private async storage(args: string[]): Promise<any> {
    const kind = args[0];
    if (kind !== "local" && kind !== "session") throw new EngineError("storage expects local or session", "BROWSER_INVALID_ARGUMENTS");
    if (args[1] === "set") { required(args[2], "storage key"); required(args[3], "storage value"); }
    return this.current().frame.evaluate(({ kind, op, key, value }) => {
      const store = kind === "local" ? localStorage : sessionStorage;
      if (op === "set") { store.setItem(key!, value!); return {}; }
      if (op === "clear") { store.clear(); return {}; }
      if (op) return { value: store.getItem(op) };
      return { storage: Object.fromEntries(Array.from({ length: store.length }, (_, i) => { const k = store.key(i)!; return [k, store.getItem(k)]; })) };
    }, { kind, op: args[1], key: args[2], value: args[3] });
  }
  private async settings(args: string[]): Promise<any> {
    const { page, context } = this.current();
    const number = (i: number) => { const n = Number(required(args[i], "setting value")); if (!Number.isFinite(n)) throw new EngineError("Invalid numeric setting"); return n; };
    switch (args[0]) {
      case "viewport": {
        const width = number(1), height = number(2);
        await page.setViewportSize({ width, height });
        if (this.transport && this.selectedTargetId && typeof this.transport.attachDebug === "function") {
          let vpSession = this.viewportSessions.get(page);
          if (!vpSession) {
            vpSession = await this.transport.attachDebug(this.selectedTargetId);
            this.viewportSessions.set(page, vpSession);
          }
          await this.transport.request(
            "Emulation.setDeviceMetricsOverride",
            { width, height, deviceScaleFactor: 0, mobile: false, __profilepilotExplicitViewport: true },
            vpSession
          );
        }
        break;
      }
      case "geo": await context.setGeolocation({ latitude: number(1), longitude: number(2) }); await context.grantPermissions(["geolocation"], { origin: new URL(page.url()).origin }); break;
      case "offline": await context.setOffline(args[1] !== "off"); break;
      case "headers": return this.configureHeaders(args.slice(1));
      case "credentials": await context.setHTTPCredentials({ username: required(args[1], "username"), password: required(args[2], "password") }); break;
      case "media":
        if (!["dark", "light", "no-preference"].includes(args[1])) throw new EngineError("Invalid color scheme");
        await page.emulateMedia({ colorScheme: args[1] as "dark" }); break;
      default: throw new EngineError("Unknown browser setting", "BROWSER_INVALID_ARGUMENTS");
    }
    return {};
  }
  private async configureHeaders(args: string[]): Promise<any> {
    const { context } = this.current();
    const sub = args[0];
    if (sub === "list") {
      if (args.length > 1) throw new EngineError(`Unexpected set headers list arguments: ${args.slice(1).join(" ")}`, "BROWSER_INVALID_ARGUMENTS");
      if (!this.debug || !this.debug.status().active) return { routes: [] };
      const res = await this.debug.command("route", { action: "routes" });
      return { routes: (res.routes || []).filter((r: any) => r.action === "headers") };
    }
    if (sub === "clear") {
      const rest = args.slice(1);
      let url: string | undefined;
      let id: string | undefined;
      while (rest.length) {
        const arg = rest.shift()!;
        const parsed = splitLongFlag(arg);
        if (parsed) {
          const takeVal = () => {
            const val = parsed.hasInlineValue ? parsed.inlineValue : rest.shift();
            if (!val) throw new EngineError(`${parsed.flag} requires a value`, "BROWSER_INVALID_ARGUMENTS");
            return val;
          };
          if (parsed.flag === "--match" || parsed.flag === "--url") url = takeVal();
          else if (parsed.flag === "--id") id = takeVal();
          else throw new EngineError(`Unknown set headers clear option: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
        } else if (url === undefined) {
          url = arg;
        } else {
          throw new EngineError(`Unexpected set headers clear argument: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
        }
      }
      if (!this.debug || !this.debug.status().active) return { routes: [] };
      const res = await this.debug.command("route", {
        action: "unroute",
        onlyAction: "headers",
        ...(url ? { url } : {}),
        ...(id ? { id } : {})
      });
      return { routes: (res.routes || []).filter((r: any) => r.action === "headers") };
    }
    const hasScopedFlag = args.some(
      a => a === "--match" || a.startsWith("--match=") || a === "--req-headers" || a.startsWith("--req-headers=") || a === "--req-header" || a.startsWith("--req-header=")
    );
    if (!hasScopedFlag) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(required(args[0], "headers JSON"));
      } catch {
        throw new EngineError("headers must be a valid JSON object", "BROWSER_INVALID_ARGUMENTS");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new EngineError("headers must be a JSON object", "BROWSER_INVALID_ARGUMENTS");
      }
      await context.setExtraHTTPHeaders(parsed as Record<string, string>);
      return {};
    }
    const rest = [...args];
    const routeArgs: string[] = [];
    let matchPattern: string | undefined;
    let positionalHeaders: string | undefined;
    let hasReqHeadersFlag = false;
    while (rest.length) {
      const arg = rest.shift()!;
      const parsed = splitLongFlag(arg);
      if (parsed) {
        const takeVal = () => {
          const val = parsed.hasInlineValue ? parsed.inlineValue : rest.shift();
          if (val === undefined || val === "") throw new EngineError(`${parsed.flag} requires a value`, "BROWSER_INVALID_ARGUMENTS");
          return val;
        };
        if (parsed.flag === "--match") {
          matchPattern = takeVal();
        } else if (parsed.flag === "--req-headers") {
          hasReqHeadersFlag = true;
          routeArgs.push(parsed.flag, takeVal());
        } else if (parsed.flag === "--req-header" || parsed.flag === "--type" || parsed.flag === "--delay") {
          routeArgs.push(parsed.flag, takeVal());
        } else {
          throw new EngineError(`Unknown set headers option: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
        }
      } else if (positionalHeaders === undefined) {
        positionalHeaders = arg;
      } else {
        throw new EngineError(`Unexpected set headers argument: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
      }
    }
    if (!matchPattern) {
      throw new EngineError("Scoped set headers requires --match GLOB", "BROWSER_INVALID_ARGUMENTS");
    }
    if (hasReqHeadersFlag && positionalHeaders !== undefined) {
      throw new EngineError("Do not specify both --req-headers and positional headers JSON", "BROWSER_INVALID_ARGUMENTS");
    }
    const finalRouteArgs = ["--match", matchPattern, ...routeArgs];
    if (positionalHeaders !== undefined) {
      finalRouteArgs.push("--req-headers", positionalHeaders);
    }
    const res = await this.debugCommand("route", finalRouteArgs);
    return { routes: (res.routes || []).filter((r: any) => r.action === "headers") };
  }
  private async assertPage(args: string[]): Promise<any> {
    const { frame } = this.current();
    const params: Record<string, any> = {};
    const texts: string[] = [];
    const notTexts: string[] = [];
    const selectors: string[] = [];
    const rest = [...args];
    while (rest.length) {
      const arg = rest.shift()!;
      const parsed = splitLongFlag(arg);
      if (!parsed) throw new EngineError(`assert does not accept positional argument: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
      const key = parsed.flag;
      const val = () => {
        const v = parsed.hasInlineValue ? parsed.inlineValue : rest.shift();
        if (v === undefined) throw new EngineError(`${key} requires a value`, "BROWSER_INVALID_ARGUMENTS");
        return v;
      };
      if (key === "--no-console-errors") params.noConsoleErrors = true;
      else if (key === "--no-page-errors") params.noPageErrors = true;
      else if (key === "--no-network-errors") params.noNetworkErrors = true;
      else if (key === "--no-horizontal-overflow") params.noHorizontalOverflow = true;
      else if (key === "--visible") params.visible = true;
      else if (key === "--overflow-tolerance") params.overflowTolerance = Number(val());
      else if (key === "--since") params.sinceCursor = Number(val());
      else if (key === "--text") texts.push(val());
      else if (key === "--not-text") notTexts.push(val());
      else if (key === "--selector") selectors.push(val());
      else if (key === "--url") params.url = val();
      else if (key === "--title") params.title = val();
      else throw new EngineError(`Unknown assert option: ${arg}`, "BROWSER_INVALID_ARGUMENTS");
    }
    if (texts.length) params.text = texts;
    if (notTexts.length) params.notText = notTexts;
    if (selectors.length) params.selector = selectors;
    const result = await runBrowserAssertions(params, {
      evaluate: (expression) => frame.evaluate(expression),
      getDebugSummary: (sinceCursor) => this.debug?.summary({ sinceCursor })
    });
    if (!result.passed) {
      const reasons = result.failures.map((f) => f.reason || f.name).join("; ");
      throw Object.assign(new EngineError(`Assertion failed: ${reasons}`, "BROWSER_ASSERTION_FAILED"), { partialResult: result });
    }
    return result;
  }
  private async state(args: string[]): Promise<any> {
    const { context } = this.current();
    const destination = path.resolve(required(args[1], "state path"));
    if (args[0] === "save") {
      await mkdir(path.dirname(destination), { recursive: true });
      const state = await context.storageState();
      await writeFile(destination, JSON.stringify(state), { mode: 0o600 }); return { path: destination };
    }
    if (args[0] === "load") {
      const state = JSON.parse(await readFile(destination, "utf8"));
      if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) throw new EngineError("Invalid browser state");
      // context.setStorageState() first deletes every cookie and cached entry in the Profile, which
      // silently signs a managed Profile out of all other sites. Merge by default; --replace keeps
      // the wipe-then-load behaviour for callers that want exactly the saved state.
      if (has(args, "--replace")) {
        await context.setStorageState(state);
        return { loaded: true, mode: "replace" };
      }
      return { loaded: true, mode: "merge", ...(await mergeStorageState(context, state)) };
    }
    throw new EngineError("state expects save or load", "BROWSER_INVALID_ARGUMENTS");
  }
}
