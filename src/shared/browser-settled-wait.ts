export const DEFAULT_SETTLED_QUIET_MS = 120;
export const DEFAULT_SETTLED_MAX_MS = 2000;
export const MIN_SETTLED_QUIET_MS = 20;
export const MAX_SETTLED_QUIET_MS = 5000;
export const MIN_SETTLED_MAX_MS = 50;
export const MAX_SETTLED_WAIT_MS = 30000;

export interface SettledWaitOptions {
  quietMs?: number;
  maxWaitMs?: number;
  /** Timestamp (ms epoch) when the triggering action started; earlier long-lived requests are ignored. */
  actionStartedAt?: number;
}

export interface NormalizedSettledWaitOptions {
  quietMs: number;
  maxWaitMs: number;
  actionStartedAt?: number;
}

export interface SettledWaitResult {
  settled: boolean;
  timedOut: boolean;
  reason: "quiet" | "max-wait-reached" | "navigated" | "fallback";
  elapsedMs: number;
  quietMs: number;
  maxWaitMs: number;
  mutationCount: number;
  completedRequests: number;
  pendingRequests: number;
  scrollEvents: number;
}

export function normalizeSettledWaitOptions(
  raw: SettledWaitOptions = {},
  onError: (message: string) => never = (message) => {
    throw Object.assign(new Error(message), { code: "BROWSER_INVALID_ARGUMENTS" });
  }
): NormalizedSettledWaitOptions {
  let quietMs = DEFAULT_SETTLED_QUIET_MS;
  if (raw.quietMs !== undefined) {
    const n = Number(raw.quietMs);
    if (!Number.isFinite(n) || n < MIN_SETTLED_QUIET_MS || n > MAX_SETTLED_QUIET_MS) {
      onError(`settled quietMs must be between ${MIN_SETTLED_QUIET_MS} and ${MAX_SETTLED_QUIET_MS} ms`);
    }
    quietMs = Math.round(n);
  }

  let maxWaitMs = DEFAULT_SETTLED_MAX_MS;
  if (raw.maxWaitMs !== undefined) {
    const n = Number(raw.maxWaitMs);
    if (!Number.isFinite(n) || n < MIN_SETTLED_MAX_MS || n > MAX_SETTLED_WAIT_MS) {
      onError(`settled maxWaitMs must be between ${MIN_SETTLED_MAX_MS} and ${MAX_SETTLED_WAIT_MS} ms`);
    }
    maxWaitMs = Math.round(n);
  }

  if (maxWaitMs < quietMs) {
    maxWaitMs = quietMs;
  }

  const actionStartedAt =
    typeof raw.actionStartedAt === "number" && Number.isFinite(raw.actionStartedAt)
      ? raw.actionStartedAt
      : undefined;

  return { quietMs, maxWaitMs, ...(actionStartedAt !== undefined ? { actionStartedAt } : {}) };
}

/**
 * Idempotent in-page tracker installer for action-triggered fetch/XHR activity
 * and inline error capture. Explicitly leaves EventSource (SSE), WebSocket,
 * setInterval, and long-lived heartbeat timers untouched so streaming apps
 * never hang settled waits.
 */
export function buildSettleTrackerInstallScript(): string {
  return `(() => {
    const w = window;
    const KEY = "__ppilotSettleTracker_v1";
    const ERR_KEY = "__ppilotInlineErrors_v1";
    const pushErr = (bucket, entry) => {
      try {
        const store = w[ERR_KEY] || (w[ERR_KEY] = { seq: 0, pageErrors: [], httpErrors: [], installed: false });
        const item = Object.assign({ seq: ++store.seq, at: Date.now() }, entry);
        const list = bucket === "http" ? store.httpErrors : store.pageErrors;
        list.push(item);
        if (list.length > 80) list.splice(0, list.length - 80);
      } catch {}
    };
    const isSseHeader = (headers) => {
      try {
        if (!headers) return false;
        if (typeof headers.get === "function") {
          const accept = String(headers.get("accept") || "").toLowerCase();
          return accept.includes("text/event-stream");
        }
        if (Array.isArray(headers)) {
          return headers.some((pair) => String(pair?.[0] || "").toLowerCase() === "accept" && String(pair?.[1] || "").toLowerCase().includes("text/event-stream"));
        }
        if (typeof headers === "object") {
          for (const k of Object.keys(headers)) {
            if (k.toLowerCase() === "accept" && String(headers[k] || "").toLowerCase().includes("text/event-stream")) return true;
          }
        }
      } catch {}
      return false;
    };
    if (!w[KEY]) {
      const tracker = {
        nextId: 1,
        inflight: new Map(),
        completedCount: 0,
        lastActivityAt: Date.now(),
        actionStartedAt: 0,
        markAction() {
          const now = Date.now();
          tracker.actionStartedAt = now;
          const store = w[ERR_KEY] || (w[ERR_KEY] = { seq: 0, pageErrors: [], httpErrors: [], installed: false });
          return { actionStartedAt: now, errorSeq: store.seq };
        },
        countActiveSince(sinceMs) {
          let count = 0;
          for (const req of tracker.inflight.values()) {
            if (req.startedAt >= sinceMs) count++;
          }
          return count;
        }
      };
      w[KEY] = tracker;

      try {
        if (typeof w.fetch === "function") {
          const origFetch = w.fetch.bind(w);
          w.fetch = function(input, init) {
            const url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : "");
            const method = String((init && init.method) || (input && typeof input === "object" && input.method) || "GET").toUpperCase();
            const isSseReq = isSseHeader(init && init.headers) || isSseHeader(input && typeof input === "object" && input.headers);
            const id = isSseReq ? 0 : tracker.nextId++;
            if (id) {
              const now = Date.now();
              tracker.inflight.set(id, { startedAt: now, url, method });
              tracker.lastActivityAt = now;
            }
            const finish = () => {
              if (id && tracker.inflight.delete(id)) {
                tracker.completedCount++;
                tracker.lastActivityAt = Date.now();
              }
            };
            let promise;
            try {
              promise = origFetch(input, init);
            } catch (err) {
              finish();
              pushErr("http", { method, url, message: String(err && err.message || err || "fetch failed").slice(0, 300) });
              throw err;
            }
            return Promise.resolve(promise).then(
              (res) => {
                // Always finish tracking when HTTP response headers arrive; never wait on streaming bodies / SSE.
                finish();
                try {
                  if (res && typeof res.status === "number" && res.status >= 400) {
                    pushErr("http", { status: res.status, method, url: String(res.url || url), message: String(res.statusText || "").slice(0, 200) });
                  }
                } catch {}
                return res;
              },
              (err) => {
                finish();
                const aborted = err && (err.name === "AbortError" || /abort/i.test(String(err.message || "")));
                if (!aborted) {
                  pushErr("http", { method, url, message: String(err && err.message || err || "network error").slice(0, 300) });
                }
                throw err;
              }
            );
          };
        }
      } catch {}

      try {
        if (typeof XMLHttpRequest === "function" && XMLHttpRequest.prototype) {
          const origOpen = XMLHttpRequest.prototype.open;
          const origSend = XMLHttpRequest.prototype.send;
          const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
          XMLHttpRequest.prototype.open = function(method, url) {
            try {
              this.__ppMeta = { method: String(method || "GET").toUpperCase(), url: String(url || ""), sse: false };
            } catch {}
            return origOpen.apply(this, arguments);
          };
          XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
            try {
              if (this.__ppMeta && String(name || "").toLowerCase() === "accept" && String(value || "").toLowerCase().includes("text/event-stream")) {
                this.__ppMeta.sse = true;
              }
            } catch {}
            return origSetHeader.apply(this, arguments);
          };
          XMLHttpRequest.prototype.send = function() {
            const meta = this.__ppMeta || { method: "GET", url: "", sse: false };
            const id = meta.sse ? 0 : tracker.nextId++;
            if (id) {
              const now = Date.now();
              tracker.inflight.set(id, { startedAt: now, url: meta.url, method: meta.method });
              tracker.lastActivityAt = now;
            }
            let recordedHttp = false;
            const finish = (failedReason) => {
              if (id && tracker.inflight.delete(id)) {
                tracker.completedCount++;
                tracker.lastActivityAt = Date.now();
              }
              if (!recordedHttp) {
                try {
                  const status = typeof this.status === "number" ? this.status : 0;
                  if (status >= 400) {
                    recordedHttp = true;
                    pushErr("http", { status, method: meta.method, url: String(this.responseURL || meta.url), message: String(this.statusText || "").slice(0, 200) });
                  } else if (failedReason) {
                    recordedHttp = true;
                    pushErr("http", { method: meta.method, url: String(this.responseURL || meta.url), message: failedReason });
                  }
                } catch {}
              }
            };
            const onReadyState = () => {
              try {
                if (this.readyState === 2) {
                  const ct = String(this.getResponseHeader("content-type") || "").toLowerCase();
                  if (ct.includes("text/event-stream")) {
                    // SSE over XHR: immediately stop counting as pending.
                    if (id && tracker.inflight.delete(id)) {
                      tracker.completedCount++;
                      tracker.lastActivityAt = Date.now();
                    }
                  }
                }
              } catch {}
            };
            const onLoadEnd = () => {
              cleanup();
              finish();
            };
            const onError = () => {
              cleanup();
              finish("XHR network error");
            };
            const onTimeout = () => {
              cleanup();
              finish("XHR timeout");
            };
            const onAbort = () => {
              cleanup();
              if (id && tracker.inflight.delete(id)) {
                tracker.completedCount++;
                tracker.lastActivityAt = Date.now();
              }
            };
            const cleanup = () => {
              try {
                this.removeEventListener("readystatechange", onReadyState);
                this.removeEventListener("loadend", onLoadEnd);
                this.removeEventListener("error", onError);
                this.removeEventListener("timeout", onTimeout);
                this.removeEventListener("abort", onAbort);
              } catch {}
            };
            try {
              this.addEventListener("readystatechange", onReadyState);
              this.addEventListener("loadend", onLoadEnd);
              this.addEventListener("error", onError);
              this.addEventListener("timeout", onTimeout);
              this.addEventListener("abort", onAbort);
            } catch {}
            try {
              return origSend.apply(this, arguments);
            } catch (err) {
              cleanup();
              finish(String(err && err.message || err || "XHR send failed").slice(0, 300));
              throw err;
            }
          };
        }
      } catch {}
    }

    const store = w[ERR_KEY] || (w[ERR_KEY] = { seq: 0, pageErrors: [], httpErrors: [], installed: false });
    if (!store.installed) {
      store.installed = true;
      try {
        w.addEventListener("error", (ev) => {
          const msg = ev && (ev.message || (ev.error && ev.error.message) || "Uncaught error");
          pushErr("page", { kind: "pageerror", message: String(msg || "").slice(0, 500), url: ev && ev.filename ? String(ev.filename) : undefined, line: ev && typeof ev.lineno === "number" ? ev.lineno : undefined });
        }, true);
        w.addEventListener("unhandledrejection", (ev) => {
          const reason = ev ? ev.reason : undefined;
          const msg = reason && typeof reason === "object" && "message" in reason ? reason.message : String(reason || "Unhandled promise rejection");
          pushErr("page", { kind: "pageerror", message: String(msg || "").slice(0, 500) });
        });
      } catch {}
      try {
        if (typeof console !== "undefined" && typeof console.error === "function") {
          const origConsoleError = console.error.bind(console);
          console.error = function() {
            try {
              const parts = [];
              for (let i = 0; i < Math.min(arguments.length, 6); i++) {
                const a = arguments[i];
                if (typeof a === "string") parts.push(a);
                else if (a instanceof Error) parts.push(a.message || String(a));
                else {
                  try { parts.push(JSON.stringify(a)); } catch { parts.push(String(a)); }
                }
              }
              const text = parts.join(" ").slice(0, 500);
              if (text) pushErr("page", { kind: "console", message: text });
            } catch {}
            return origConsoleError.apply(console, arguments);
          };
        }
      } catch {}
    }
    return w[KEY].markAction();
  })()`;
}

/**
 * Builds an in-page bounded event-driven settled wait script.
 * Watches:
 *  - DOM mutations (excluding ProfilePilot overlay nodes)
 *  - Action-triggered fetch / XMLHttpRequest completion (excluding SSE / WebSockets / long heartbeats)
 *  - Scroll settle (scroll events & scrollX/scrollY deltas)
 * Uses short setTimeout polling (never rAF) so background/occluded tabs settle reliably.
 */
export function buildSettledWaitScript(options: NormalizedSettledWaitOptions): string {
  const install = buildSettleTrackerInstallScript();
  const cfg = JSON.stringify({
    quietMs: options.quietMs,
    maxWaitMs: options.maxWaitMs,
    actionStartedAt: options.actionStartedAt ?? null
  });
  return `(async () => {
    const cfg = ${cfg};
    const w = window;
    const KEY = "__ppilotSettleTracker_v1";
    if (!w[KEY]) {
      try { ${install}; } catch {}
    }
    const tracker = w[KEY];
    const startedAt = Date.now();
    // Look back slightly (50ms) when actionStartedAt wasn't explicitly armed,
    // ignoring any long-running requests started well before this action/wait.
    const requestFloorMs = typeof cfg.actionStartedAt === "number"
      ? cfg.actionStartedAt - 25
      : (tracker && tracker.actionStartedAt > 0 && startedAt - tracker.actionStartedAt <= 15000
          ? tracker.actionStartedAt - 25
          : startedAt - 50);
    const completedBefore = tracker ? tracker.completedCount : 0;

    let lastActivityAt = startedAt;
    let mutationCount = 0;
    let scrollEvents = 0;
    let lastScrollX = w.scrollX || 0;
    let lastScrollY = w.scrollY || 0;
    let settled = false;
    let observer = null;
    let checkTimer = null;
    let deadlineTimer = null;
    let done = false;

    const isOverlayMutation = (record) => {
      try {
        const target = record.target;
        const el = target && target.nodeType === 1 ? target : target && target.parentElement;
        if (el && typeof el.closest === "function" && el.closest("[data-profilepilot-overlay]")) return true;
        if (record.addedNodes && record.addedNodes.length) {
          let allOverlay = true;
          for (const node of record.addedNodes) {
            if (!(node && node.nodeType === 1 && node.hasAttribute && node.hasAttribute("data-profilepilot-overlay"))) {
              allOverlay = false;
              break;
            }
          }
          if (allOverlay && (!record.removedNodes || !record.removedNodes.length)) return true;
        }
      } catch {}
      return false;
    };

    const onScroll = () => {
      scrollEvents++;
      lastScrollX = w.scrollX || 0;
      lastScrollY = w.scrollY || 0;
      lastActivityAt = Date.now();
    };

    const onDomReady = () => {
      lastActivityAt = Date.now();
    };

    const cleanup = () => {
      if (observer) { try { observer.disconnect(); } catch {} observer = null; }
      if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
      if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = null; }
      try { w.removeEventListener("scroll", onScroll, true); } catch {}
      try { document.removeEventListener("DOMContentLoaded", onDomReady); } catch {}
    };

    return await new Promise((resolve) => {
      const finish = (didSettle, reason) => {
        if (done) return;
        done = true;
        cleanup();
        const now = Date.now();
        const pendingRequests = tracker ? tracker.countActiveSince(requestFloorMs) : 0;
        const completedRequests = tracker ? Math.max(0, tracker.completedCount - completedBefore) : 0;
        resolve({
          settled: didSettle,
          timedOut: !didSettle,
          reason,
          elapsedMs: Math.max(0, now - startedAt),
          quietMs: cfg.quietMs,
          maxWaitMs: cfg.maxWaitMs,
          mutationCount,
          completedRequests,
          pendingRequests,
          scrollEvents
        });
      };

      try {
        const root = document.documentElement || document;
        if (typeof MutationObserver === "function" && root) {
          observer = new MutationObserver((records) => {
            let meaningful = 0;
            for (const rec of records) {
              if (!isOverlayMutation(rec)) meaningful++;
            }
            if (meaningful > 0) {
              mutationCount += meaningful;
              lastActivityAt = Date.now();
            }
          });
          observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        }
      } catch {}

      try { w.addEventListener("scroll", onScroll, { capture: true, passive: true }); } catch {}
      try {
        if (document.readyState === "loading") {
          document.addEventListener("DOMContentLoaded", onDomReady, { once: true });
        }
      } catch {}

      deadlineTimer = setTimeout(() => finish(false, "max-wait-reached"), cfg.maxWaitMs);

      const poll = () => {
        if (done) return;
        const now = Date.now();
        const sx = w.scrollX || 0;
        const sy = w.scrollY || 0;
        if (sx !== lastScrollX || sy !== lastScrollY) {
          scrollEvents++;
          lastScrollX = sx;
          lastScrollY = sy;
          lastActivityAt = now;
        }
        if (tracker && tracker.lastActivityAt > lastActivityAt) {
          const completedNow = Math.max(0, tracker.completedCount - completedBefore);
          const pendingNow = tracker.countActiveSince(requestFloorMs);
          if (completedNow > 0 || pendingNow > 0) {
            lastActivityAt = tracker.lastActivityAt;
          }
        }
        const pendingRequests = tracker ? tracker.countActiveSince(requestFloorMs) : 0;
        const docReady = document.readyState !== "loading";
        if (docReady && pendingRequests === 0 && now - lastActivityAt >= cfg.quietMs) {
          settled = true;
          finish(true, "quiet");
          return;
        }
        if (now - startedAt >= cfg.maxWaitMs) {
          finish(false, "max-wait-reached");
          return;
        }
        const remainingQuiet = Math.max(15, cfg.quietMs - (now - lastActivityAt));
        const remainingMax = Math.max(10, cfg.maxWaitMs - (now - startedAt));
        checkTimer = setTimeout(poll, Math.min(25, remainingQuiet, remainingMax));
      };

      checkTimer = setTimeout(poll, Math.min(25, cfg.quietMs));
    });
  })()`;
}

export type SelectorWaitState = "attached" | "detached" | "visible" | "hidden";

/**
 * Shared DOM selector state evaluator matching Gateway visibility semantics:
 * visible requires non-zero bounding box, display != none, visibility != hidden/collapse,
 * opacity > 0, and not inside [inert] or [aria-hidden="true"].
 */
export function buildSelectorWaitStateScript(selector: string, state: SelectorWaitState = "attached"): string {
  return `(() => {
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
    } catch (e) {
      return { error: String(e && e.message || e) };
    }
    const isVisible = (el) => {
      if (!el || !el.isConnected) return false;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (Number(style.opacity) <= 0) return false;
      if (el.closest('[inert],[aria-hidden="true"],[data-profilepilot-overlay]')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const state = ${JSON.stringify(state)};
    if (state === "attached") return { matched: nodes.length > 0, count: nodes.length };
    if (state === "detached") return { matched: nodes.length === 0, count: nodes.length };
    const visibleCount = nodes.filter(isVisible).length;
    if (state === "visible") return { matched: visibleCount > 0, count: nodes.length, visibleCount };
    return { matched: visibleCount === 0, count: nodes.length, visibleCount };
  })()`;
}
