/**
 * Perceptible, CSP-safe visual click-feedback helper for recorded sessions.
 *
 * Injects a zero-interference Shadow DOM layer (`pointer-events: none`,
 * `data-profilepilot-overlay="click-feedback"`) that renders a high-contrast
 * dual-ring ripple at clicked coordinates on both real pointer events and
 * synthetic `element.click()` dispatches. Every pulse self-cleans and `cleanup()`
 * removes all listeners, DOM nodes, and `Page.addScriptToEvaluateOnNewDocument`
 * hooks so page state is never polluted.
 */

export const CLICK_FEEDBACK_HOST_ID = "__profilepilot_click_feedback_overlay";
export const CLICK_FEEDBACK_API_KEY = "__profilepilotClickFeedback";

export interface ClickFeedbackOptions {
  /** Accent color for the outer ring and center dot (default: high-contrast coral-red). */
  accentColor?: string;
  /** Duration of the ripple expansion in milliseconds (default: 460). */
  durationMs?: number;
  /** Maximum concurrent ripples kept in DOM (default: 8). */
  maxActiveRipples?: number;
}

export interface ClickFeedbackTransport {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  check?(): void;
}

export function buildClickFeedbackInstallScript(options: ClickFeedbackOptions = {}): string {
  const cfg = JSON.stringify({
    hostId: CLICK_FEEDBACK_HOST_ID,
    apiKey: CLICK_FEEDBACK_API_KEY,
    accentColor: options.accentColor || "#ff2e63",
    durationMs: Math.max(180, Math.min(1200, Math.round(options.durationMs ?? 460))),
    maxActiveRipples: Math.max(1, Math.min(16, Math.round(options.maxActiveRipples ?? 8)))
  });

  return `(() => {
    const cfg = ${cfg};
    const existing = window[cfg.apiKey];
    if (existing && typeof existing.destroy === "function") {
      try { existing.destroy(); } catch {}
    }

    const install = () => {
      const parent = document.body || document.documentElement;
      if (!parent) return false;
      const oldHost = document.getElementById(cfg.hostId);
      if (oldHost) oldHost.remove();

      const host = document.createElement("div");
      host.id = cfg.hostId;
      host.dataset.profilepilotOverlay = "click-feedback";
      host.setAttribute("aria-hidden", "true");
      const shadow = host.attachShadow({ mode: "open" });

      const sheet = new CSSStyleSheet();
      sheet.replaceSync(\`
        :host { position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; z-index: 2147483647 !important; pointer-events: none !important; overflow: hidden !important; }
        .pp-cf-stage { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
        .pp-cf-ring {
          position: fixed; left: 0; top: 0; width: 56px; height: 56px; margin-left: -28px; margin-top: -28px;
          border-radius: 50%; border: 3.5px solid \${cfg.accentColor};
          box-shadow: 0 0 0 2.5px rgba(255, 255, 255, 0.96), 0 0 0 5px rgba(15, 23, 42, 0.55), 0 0 16px rgba(255, 46, 99, 0.5);
          background: rgba(255, 46, 99, 0.16); box-sizing: border-box; pointer-events: none; will-change: transform, opacity;
        }
        .pp-cf-core {
          position: fixed; left: 0; top: 0; width: 16px; height: 16px; margin-left: -8px; margin-top: -8px;
          border-radius: 50%; background: \${cfg.accentColor}; border: 2.5px solid #ffffff;
          box-shadow: 0 0 0 1.5px rgba(15, 23, 42, 0.65); box-sizing: border-box; pointer-events: none; will-change: transform, opacity;
        }
      \`);
      shadow.adoptedStyleSheets = [sheet];

      const stage = document.createElement("div");
      stage.className = "pp-cf-stage";
      shadow.appendChild(stage);
      parent.appendChild(host);

      const state = {
        destroyed: false,
        pulseCount: 0,
        lastAt: 0,
        lastX: -999,
        lastY: -999,
        activeNodes: [],
        timers: new Set()
      };

      const pulseAt = (rawX, rawY) => {
        if (state.destroyed) return false;
        const x = Math.round(Number(rawX));
        const y = Math.round(Number(rawY));
        if (!Number.isFinite(x) || !Number.isFinite(y)) return false;

        const now = performance.now();
        if (now - state.lastAt < 75 && Math.hypot(x - state.lastX, y - state.lastY) < 8) {
          return false;
        }
        state.lastAt = now;
        state.lastX = x;
        state.lastY = y;
        state.pulseCount += 1;

        while (state.activeNodes.length >= cfg.maxActiveRipples) {
          const oldest = state.activeNodes.shift();
          if (oldest) oldest.remove();
        }

        const group = document.createElement("div");
        const ring = document.createElement("div");
        ring.className = "pp-cf-ring";
        const core = document.createElement("div");
        core.className = "pp-cf-core";
        group.appendChild(ring);
        group.appendChild(core);
        stage.appendChild(group);
        state.activeNodes.push(group);

        let cleaned = false;
        const cleanupGroup = () => {
          if (cleaned) return;
          cleaned = true;
          group.remove();
          const idx = state.activeNodes.indexOf(group);
          if (idx >= 0) state.activeNodes.splice(idx, 1);
        };

        const a1 = ring.animate(
          [
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(0.24)", opacity: 0.98 },
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(1.22)", opacity: 0 }
          ],
          { duration: cfg.durationMs, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
        );
        core.animate(
          [
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(0.95)", opacity: 0.98 },
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(1.55)", opacity: 0 }
          ],
          { duration: Math.round(cfg.durationMs * 0.65), easing: "ease-out", fill: "forwards" }
        );
        a1.onfinish = cleanupGroup;
        a1.oncancel = cleanupGroup;
        const timer = setTimeout(() => {
          state.timers.delete(timer);
          cleanupGroup();
        }, cfg.durationMs + 140);
        state.timers.add(timer);
        return true;
      };

      const resolveEventCoords = (ev) => {
        if (typeof ev.clientX === "number" && typeof ev.clientY === "number" && (ev.clientX !== 0 || ev.clientY !== 0)) {
          return { x: ev.clientX, y: ev.clientY };
        }
        const target = ev.target;
        if (target && typeof target.getBoundingClientRect === "function") {
          const rect = target.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }
        }
        return null;
      };

      const onClickSignal = (ev) => {
        if (state.destroyed) return;
        const coords = resolveEventCoords(ev);
        if (coords) pulseAt(coords.x, coords.y);
      };

      window.addEventListener("pointerdown", onClickSignal, { capture: true, passive: true });
      window.addEventListener("mousedown", onClickSignal, { capture: true, passive: true });
      window.addEventListener("click", onClickSignal, { capture: true, passive: true });

      const destroy = () => {
        state.destroyed = true;
        for (const t of state.timers) clearTimeout(t);
        state.timers.clear();
        window.removeEventListener("pointerdown", onClickSignal, true);
        window.removeEventListener("mousedown", onClickSignal, true);
        window.removeEventListener("click", onClickSignal, true);
        host.remove();
        if (window[cfg.apiKey] === api) delete window[cfg.apiKey];
      };

      const api = {
        pulseAt,
        count: () => state.pulseCount,
        destroy
      };
      window[cfg.apiKey] = api;
      return true;
    };

    if (document.body || document.documentElement) {
      install();
    } else {
      window.addEventListener("DOMContentLoaded", install, { once: true });
    }
    return { installed: true };
  })()`;
}

export function buildClickFeedbackPulseScript(x: number, y: number): string {
  return `(() => {
    const api = window[${JSON.stringify(CLICK_FEEDBACK_API_KEY)}];
    if (!api || typeof api.pulseAt !== "function") return false;
    return Boolean(api.pulseAt(${Number(x)}, ${Number(y)}));
  })()`;
}

export function buildClickFeedbackRemoveScript(): string {
  return `(() => {
    const api = window[${JSON.stringify(CLICK_FEEDBACK_API_KEY)}];
    const count = api && typeof api.count === "function" ? Number(api.count()) : 0;
    if (api && typeof api.destroy === "function") {
      try { api.destroy(); } catch {}
    }
    const host = document.getElementById(${JSON.stringify(CLICK_FEEDBACK_HOST_ID)});
    if (host) host.remove();
    return { removed: true, count };
  })()`;
}

/**
 * Manages installation, coordinate pulses, and guaranteed teardown of visual
 * click-feedback across navigations for a CDP target.
 */
export class ClickFeedbackController {
  private installed = false;
  private newDocScriptId?: string;
  private explicitPulses = 0;
  private domPulses = 0;

  constructor(
    private readonly transport: ClickFeedbackTransport,
    private readonly options: ClickFeedbackOptions = {}
  ) {}

  isInstalled(): boolean {
    return this.installed;
  }

  async install(): Promise<boolean> {
    if (this.installed) return true;
    const script = buildClickFeedbackInstallScript(this.options);
    try {
      this.transport.check?.();
      try {
        const added = await this.transport.send("Page.addScriptToEvaluateOnNewDocument", { source: script });
        if (typeof added?.identifier === "string") this.newDocScriptId = added.identifier;
      } catch {
        // Non-fatal on restricted targets; active document injection still runs.
      }
      await this.transport.send("Runtime.evaluate", { expression: script, returnByValue: true });
      this.installed = true;
      return true;
    } catch {
      await this.cleanup();
      return false;
    }
  }

  async pulseAt(x: number, y: number): Promise<boolean> {
    if (!this.installed || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    try {
      this.transport.check?.();
      const res = await this.transport.send("Runtime.evaluate", {
        expression: buildClickFeedbackPulseScript(x, y),
        returnByValue: true
      });
      if (res?.result?.value === true) {
        this.explicitPulses += 1;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async cleanup(): Promise<{ cleaned: boolean; clicksTriggered: number }> {
    const scriptId = this.newDocScriptId;
    this.newDocScriptId = undefined;
    const wasInstalled = this.installed || Boolean(scriptId);
    this.installed = false;
    if (!wasInstalled) {
      return { cleaned: true, clicksTriggered: Math.max(this.explicitPulses, this.domPulses) };
    }
    try {
      this.transport.check?.();
      if (scriptId) {
        await this.transport
          .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId })
          .catch(() => {});
      }
      const res = await this.transport.send("Runtime.evaluate", {
        expression: buildClickFeedbackRemoveScript(),
        returnByValue: true
      });
      const reported = Number(res?.result?.value?.count ?? 0);
      if (Number.isFinite(reported) && reported > this.domPulses) {
        this.domPulses = reported;
      }
      return { cleaned: true, clicksTriggered: Math.max(this.explicitPulses, this.domPulses) };
    } catch {
      return { cleaned: false, clicksTriggered: Math.max(this.explicitPulses, this.domPulses) };
    }
  }

  stats(): { installed: boolean; clicksTriggered: number } {
    return {
      installed: this.installed,
      clicksTriggered: Math.max(this.explicitPulses, this.domPulses)
    };
  }
}
