/**
 * CSP-safe animated cursor trajectory + high-contrast click ripple overlay
 * injected into the target tab while screen recording (`record start --cursor --ripple`)
 * is active.
 *
 * Uses Shadow DOM + `CSSStyleSheet` (`adoptedStyleSheets`) so it works on pages
 * with strict `style-src` Content Security Policies and never leaks styles into
 * the host document.
 */

export const RECORD_CURSOR_HOST_ID = "__profilepilot_rec_cursor_overlay";
export const RECORD_CURSOR_API_KEY = "__profilepilotRecCursor";

export interface CursorOverlayOptions {
  cursor: boolean;
  ripple: boolean;
}

/**
 * Self-contained browser script that installs (or updates) the cursor & click
 * ripple overlay. Safe to evaluate both immediately via `Runtime.evaluate` AND
 * across navigations via `Page.addScriptToEvaluateOnNewDocument`.
 */
export function buildCursorOverlayInstallScript(options: CursorOverlayOptions): string {
  const cfg = JSON.stringify({
    hostId: RECORD_CURSOR_HOST_ID,
    apiKey: RECORD_CURSOR_API_KEY,
    cursor: Boolean(options.cursor),
    ripple: Boolean(options.ripple)
  });

  return `(() => {
    const cfg = ${cfg};
    if (!cfg.cursor && !cfg.ripple) return { installed: false };

    const existingApi = window[cfg.apiKey];
    if (existingApi && typeof existingApi.destroy === "function") {
      try { existingApi.destroy(); } catch {}
    }

    const install = () => {
      const parent = document.body || document.documentElement;
      if (!parent) return false;
      const oldHost = document.getElementById(cfg.hostId);
      if (oldHost) oldHost.remove();

      const host = document.createElement("div");
      host.id = cfg.hostId;
      host.dataset.profilepilotOverlay = "record-cursor";
      const shadow = host.attachShadow({ mode: "open" });

      const sheet = new CSSStyleSheet();
      sheet.replaceSync(\`
        :host {
          position: fixed !important;
          inset: 0 !important;
          width: 100vw !important;
          height: 100vh !important;
          z-index: 2147483647 !important;
          pointer-events: none !important;
          overflow: hidden !important;
        }
        .pp-rc-stage {
          position: fixed;
          inset: 0;
          pointer-events: none;
          overflow: hidden;
        }
        .pp-rc-cursor {
          position: fixed;
          left: 0;
          top: 0;
          width: 30px;
          height: 30px;
          margin-left: -3px;
          margin-top: -2px;
          opacity: 0;
          will-change: transform, opacity;
          filter: drop-shadow(0 2px 5px rgba(2, 6, 23, 0.55));
          transition: opacity 120ms ease-out;
        }
        .pp-rc-cursor-visible { opacity: 1; }
        .pp-rc-cursor-halo {
          position: absolute;
          left: -7px;
          top: -7px;
          width: 22px;
          height: 22px;
          border-radius: 50%;
          background: rgba(244, 63, 94, 0.24);
          border: 1.5px solid rgba(255, 255, 255, 0.9);
          box-sizing: border-box;
        }
        .pp-rc-trail {
          position: fixed;
          left: 0;
          top: 0;
          width: 7px;
          height: 7px;
          margin-left: -3.5px;
          margin-top: -3.5px;
          border-radius: 50%;
          background: rgba(244, 63, 94, 0.72);
          border: 1px solid rgba(255, 255, 255, 0.85);
          box-sizing: border-box;
          opacity: 0;
          will-change: transform, opacity;
        }
        .pp-rc-ripple-outer {
          position: fixed;
          left: 0;
          top: 0;
          width: 48px;
          height: 48px;
          margin-left: -24px;
          margin-top: -24px;
          border-radius: 50%;
          border: 3px solid #f43f5e;
          box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.95), 0 0 12px rgba(244, 63, 94, 0.55);
          background: rgba(244, 63, 94, 0.18);
          box-sizing: border-box;
          pointer-events: none;
          will-change: transform, opacity;
        }
        .pp-rc-ripple-inner {
          position: fixed;
          left: 0;
          top: 0;
          width: 18px;
          height: 18px;
          margin-left: -9px;
          margin-top: -9px;
          border-radius: 50%;
          background: rgba(244, 63, 94, 0.85);
          border: 2px solid #ffffff;
          box-sizing: border-box;
          pointer-events: none;
          will-change: transform, opacity;
        }
      \`);
      shadow.adoptedStyleSheets = [sheet];

      const stage = document.createElement("div");
      stage.className = "pp-rc-stage";
      shadow.appendChild(stage);

      const trailCount = 5;
      const trails = [];
      for (let i = 0; i < trailCount; i++) {
        const dot = document.createElement("div");
        dot.className = "pp-rc-trail";
        stage.appendChild(dot);
        trails.push({ el: dot, x: -100, y: -100, alpha: 0 });
      }

      let cursorEl = null;
      if (cfg.cursor) {
        cursorEl = document.createElement("div");
        cursorEl.className = "pp-rc-cursor";
        const halo = document.createElement("div");
        halo.className = "pp-rc-cursor-halo";
        cursorEl.appendChild(halo);
        const svgNS = "http://www.w3.org/2000/svg";
        const svg = document.createElementNS(svgNS, "svg");
        svg.setAttribute("width", "26");
        svg.setAttribute("height", "26");
        svg.setAttribute("viewBox", "0 0 26 26");
        const pathEl = document.createElementNS(svgNS, "path");
        pathEl.setAttribute("d", "M3 2 L3 21 L8.5 15.8 L12.4 23.5 L15.4 22 L11.5 14.3 L19 14.3 Z");
        pathEl.setAttribute("fill", "#0f172a");
        pathEl.setAttribute("stroke", "#ffffff");
        pathEl.setAttribute("stroke-width", "2");
        pathEl.setAttribute("stroke-linejoin", "round");
        svg.appendChild(pathEl);
        cursorEl.appendChild(svg);
        stage.appendChild(cursorEl);
      }

      parent.appendChild(host);

      const state = {
        x: Math.round((window.innerWidth || 1280) * 0.5),
        y: Math.round((window.innerHeight || 720) * 0.5),
        visible: false,
        pressed: false,
        destroyed: false,
        animFrame: 0,
        lastRippleAt: 0,
        lastRippleX: -999,
        lastRippleY: -999
      };

      let cursorAnim = null;
      const renderCursor = (x, y, pressed) => {
        if (!cursorEl || state.destroyed) return;
        const scale = pressed ? 0.84 : 1;
        const nextAnim = cursorEl.animate(
          [{ transform: "translate3d(" + x + "px, " + y + "px, 0) scale(" + scale + ")" }],
          { duration: 1, fill: "forwards" }
        );
        if (cursorAnim) {
          try { cursorAnim.cancel(); } catch {}
        }
        cursorAnim = nextAnim;
        if (!state.visible) {
          state.visible = true;
          cursorEl.classList.add("pp-rc-cursor-visible");
        }
      };

      const pushTrail = (x, y) => {
        if (!cfg.cursor || state.destroyed) return;
        for (let i = trails.length - 1; i > 0; i--) {
          trails[i].x = trails[i - 1].x;
          trails[i].y = trails[i - 1].y;
          trails[i].alpha = trails[i - 1].alpha * 0.65;
        }
        trails[0].x = x;
        trails[0].y = y;
        trails[0].alpha = 0.72;
        for (let i = 0; i < trails.length; i++) {
          const t = trails[i];
          const sc = Math.max(0.35, 1 - i * 0.14);
          t.el.animate(
            [
              { transform: "translate3d(" + t.x + "px, " + t.y + "px, 0) scale(" + sc + ")", opacity: t.alpha },
              { transform: "translate3d(" + t.x + "px, " + t.y + "px, 0) scale(0.2)", opacity: 0 }
            ],
            { duration: 240, easing: "ease-out", fill: "forwards" }
          );
        }
      };

      const spawnRipple = (x, y) => {
        if (!cfg.ripple || state.destroyed) return;
        const now = performance.now();
        if (now - state.lastRippleAt < 90 && Math.hypot(x - state.lastRippleX, y - state.lastRippleY) < 8) {
          return;
        }
        state.lastRippleAt = now;
        state.lastRippleX = x;
        state.lastRippleY = y;

        const outer = document.createElement("div");
        outer.className = "pp-rc-ripple-outer";
        const inner = document.createElement("div");
        inner.className = "pp-rc-ripple-inner";
        stage.appendChild(outer);
        stage.appendChild(inner);

        const a1 = outer.animate(
          [
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(0.22)", opacity: 0.98 },
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(1.18)", opacity: 0 }
          ],
          { duration: 440, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
        );
        const a2 = inner.animate(
          [
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(0.85)", opacity: 0.95 },
            { transform: "translate3d(" + x + "px, " + y + "px, 0) scale(1.6)", opacity: 0 }
          ],
          { duration: 280, easing: "ease-out", fill: "forwards" }
        );
        const remove = () => { outer.remove(); inner.remove(); };
        a1.onfinish = remove;
        a1.oncancel = remove;
        setTimeout(remove, 600);
        void a2;
      };

      const moveTo = (targetX, targetY, durationMs = 240) => {
        if (state.destroyed) return Promise.resolve();
        const tx = Math.round(Number(targetX));
        const ty = Math.round(Number(targetY));
        if (!Number.isFinite(tx) || !Number.isFinite(ty)) return Promise.resolve();
        if (!cfg.cursor) {
          state.x = tx;
          state.y = ty;
          return Promise.resolve();
        }
        const sx = state.visible ? state.x : Math.max(24, Math.min((window.innerWidth || 1280) - 24, tx - 90));
        const sy = state.visible ? state.y : Math.max(24, Math.min((window.innerHeight || 720) - 24, ty - 60));
        const dist = Math.hypot(tx - sx, ty - sy);
        const dur = Math.max(60, Math.min(480, durationMs || Math.round(120 + dist * 0.35)));
        if (dist < 2) {
          state.x = tx; state.y = ty;
          renderCursor(tx, ty, false);
          return Promise.resolve();
        }
        // Subtle quadratic arc control point for natural human-like sweep
        const cpx = (sx + tx) / 2 + Math.max(-42, Math.min(42, (ty - sy) * 0.14));
        const cpy = (sy + ty) / 2 - Math.max(-42, Math.min(42, (tx - sx) * 0.14));
        return new Promise((resolve) => {
          const start = performance.now();
          let lastTrail = 0;
          const tick = () => {
            if (state.destroyed) { resolve(); return; }
            const now = performance.now();
            const t = Math.min(1, (now - start) / dur);
            // Smooth cubic ease-in-out
            const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
            const omt = 1 - e;
            const cx = omt * omt * sx + 2 * omt * e * cpx + e * e * tx;
            const cy = omt * omt * sy + 2 * omt * e * cpy + e * e * ty;
            state.x = cx;
            state.y = cy;
            renderCursor(cx, cy, state.pressed);
            if (now - lastTrail > 28) {
              pushTrail(cx, cy);
              lastTrail = now;
            }
            if (t < 1) {
              state.animFrame = setTimeout(tick, 20);
            } else {
              state.x = tx;
              state.y = ty;
              renderCursor(tx, ty, state.pressed);
              resolve();
            }
          };
          tick();
        });
      };

      const clickAt = async (x, y, moveDurationMs = 240) => {
        if (state.destroyed) return;
        await moveTo(x, y, moveDurationMs);
        state.pressed = true;
        renderCursor(state.x, state.y, true);
        spawnRipple(state.x, state.y);
        await new Promise(r => setTimeout(r, 90));
        state.pressed = false;
        renderCursor(state.x, state.y, false);
      };

      const onPointerMove = (ev) => {
        if (state.destroyed) return;
        if (typeof ev.clientX !== "number" || typeof ev.clientY !== "number") return;
        const dist = Math.hypot(ev.clientX - state.x, ev.clientY - state.y);
        state.x = ev.clientX;
        state.y = ev.clientY;
        renderCursor(state.x, state.y, state.pressed);
        if (dist > 14) pushTrail(state.x, state.y);
      };
      const onPointerDown = (ev) => {
        if (state.destroyed) return;
        if (typeof ev.clientX === "number" && typeof ev.clientY === "number") {
          state.x = ev.clientX;
          state.y = ev.clientY;
        }
        state.pressed = true;
        renderCursor(state.x, state.y, true);
        spawnRipple(state.x, state.y);
      };
      const onPointerUp = () => {
        if (state.destroyed) return;
        state.pressed = false;
        renderCursor(state.x, state.y, false);
      };

      window.addEventListener("pointermove", onPointerMove, true);
      window.addEventListener("mousemove", onPointerMove, true);
      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("mousedown", onPointerDown, true);
      window.addEventListener("pointerup", onPointerUp, true);
      window.addEventListener("mouseup", onPointerUp, true);

      const destroy = () => {
        state.destroyed = true;
        if (state.animFrame) clearTimeout(state.animFrame);
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("mousemove", onPointerMove, true);
        window.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("mousedown", onPointerDown, true);
        window.removeEventListener("pointerup", onPointerUp, true);
        window.removeEventListener("mouseup", onPointerUp, true);
        host.remove();
        if (window[cfg.apiKey] === api) delete window[cfg.apiKey];
      };

      const api = {
        cursor: cfg.cursor,
        ripple: cfg.ripple,
        moveTo,
        clickAt,
        rippleAt: spawnRipple,
        position: () => ({ x: state.x, y: state.y, visible: state.visible }),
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
    return { installed: true, cursor: cfg.cursor, ripple: cfg.ripple };
  })()`;
}

export function buildCursorMoveScript(x: number, y: number, durationMs = 240): string {
  return `(async () => {
    const api = window[${JSON.stringify(RECORD_CURSOR_API_KEY)}];
    if (!api || typeof api.moveTo !== "function") return false;
    await api.moveTo(${Number(x)}, ${Number(y)}, ${Math.round(durationMs)});
    return true;
  })()`;
}

export function buildCursorClickScript(x: number, y: number, moveDurationMs = 240): string {
  return `(async () => {
    const api = window[${JSON.stringify(RECORD_CURSOR_API_KEY)}];
    if (!api || typeof api.clickAt !== "function") return false;
    await api.clickAt(${Number(x)}, ${Number(y)}, ${Math.round(moveDurationMs)});
    return true;
  })()`;
}

export function buildCursorRemoveScript(): string {
  return `(() => {
    const api = window[${JSON.stringify(RECORD_CURSOR_API_KEY)}];
    if (api && typeof api.destroy === "function") {
      try { api.destroy(); } catch {}
    }
    const host = document.getElementById(${JSON.stringify(RECORD_CURSOR_HOST_ID)});
    if (host) host.remove();
    return true;
  })()`;
}
