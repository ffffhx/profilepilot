import {
  classifySecretLength,
  type SecretLengthClass
} from "./types";

export type CdpKeyEventDispatcher = (method: "Input.dispatchKeyEvent", params: Record<string, unknown>) => Promise<unknown>;

export interface KeystrokeDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
}

export interface FillSecretReceipt {
  ok: true;
  ref: string;
  secretAlias: string;
  redacted: true;
  lengthClass: SecretLengthClass;
  mode: "raw" | "totp";
  cleared: boolean;
  submitted: boolean;
  actionOutcome: "completed";
}

const SHIFT_MODIFIER = 8;
const CTRL_MODIFIER = 2;
const META_MODIFIER = 4;

const SHIFTED_SYMBOLS: Record<string, [string, number]> = {
  "!": ["Digit1", 49],
  "@": ["Digit2", 50],
  "#": ["Digit3", 51],
  "$": ["Digit4", 52],
  "%": ["Digit5", 53],
  "^": ["Digit6", 54],
  "&": ["Digit7", 55],
  "*": ["Digit8", 56],
  "(": ["Digit9", 57],
  ")": ["Digit0", 48],
  "_": ["Minus", 189],
  "+": ["Equal", 187],
  "{": ["BracketLeft", 219],
  "}": ["BracketRight", 221],
  "|": ["Backslash", 220],
  ":": ["Semicolon", 186],
  "\"": ["Quote", 222],
  "<": ["Comma", 188],
  ">": ["Period", 190],
  "?": ["Slash", 191],
  "~": ["Backquote", 192]
};

const UNSHIFTED_SYMBOLS: Record<string, [string, number]> = {
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
  "\\": ["Backslash", 220],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
  "`": ["Backquote", 192],
  " ": ["Space", 32]
};

export function describeKeystroke(ch: string): KeystrokeDescriptor {
  if (ch >= "a" && ch <= "z") {
    const upper = ch.toUpperCase();
    return { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), modifiers: 0 };
  }
  if (ch >= "A" && ch <= "Z") {
    return { key: ch, code: `Key${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), modifiers: SHIFT_MODIFIER };
  }
  if (ch >= "0" && ch <= "9") {
    return { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), modifiers: 0 };
  }
  if (ch === "\n" || ch === "\r") {
    return { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0 };
  }
  if (ch === "\t") {
    return { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 0 };
  }
  if (SHIFTED_SYMBOLS[ch]) {
    const [code, vk] = SHIFTED_SYMBOLS[ch];
    return { key: ch, code, windowsVirtualKeyCode: vk, modifiers: SHIFT_MODIFIER };
  }
  if (UNSHIFTED_SYMBOLS[ch]) {
    const [code, vk] = UNSHIFTED_SYMBOLS[ch];
    return { key: ch, code, windowsVirtualKeyCode: vk, modifiers: 0 };
  }
  return { key: ch, code: "", windowsVirtualKeyCode: 0, modifiers: 0 };
}

/**
 * Dispatch real keyboard input events via CDP `Input.dispatchKeyEvent` (`keyDown` -> `char` -> `keyUp`)
 * so React/Vue controlled inputs and anti-bot keystroke listeners observe authentic trusted events.
 *
 * Notice: `keyDown` intentionally omits `text` while `char` supplies `text` so Chromium inserts each
 * character exactly once while firing `keydown`, `keypress`/`beforeinput`/`input`, and `keyup`.
 */
export async function dispatchRealKeystrokes(
  sendCdp: CdpKeyEventDispatcher,
  secretText: string,
  options: {
    clear?: boolean;
    submit?: boolean;
    platform?: NodeJS.Platform;
  } = {}
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (options.clear) {
    const selectAllModifier = platform === "darwin" ? META_MODIFIER : CTRL_MODIFIER;
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: selectAllModifier
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      modifiers: selectAllModifier
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
      modifiers: 0
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Backspace",
      code: "Backspace",
      windowsVirtualKeyCode: 8,
      nativeVirtualKeyCode: 8,
      modifiers: 0
    });
  }

  for (const ch of secretText) {
    const desc = describeKeystroke(ch);
    const charText = ch === "\n" ? "\r" : ch;
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode, nativeVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
      modifiers: desc.modifiers
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "char",
      text: charText,
      unmodifiedText: charText,
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode, nativeVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
      modifiers: desc.modifiers
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode, nativeVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
      modifiers: desc.modifiers
    });
  }

  if (options.submit) {
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers: 0
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "char",
      text: "\r",
      unmodifiedText: "\r",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers: 0
    });
    await sendCdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      modifiers: 0
    });
  }
}

/**
 * Browser-side DOM function that verifies a target element is connected, visible,
 * enabled, editable, and focusable, then focuses it (and selects existing text if
 * `selectAll` is requested). Never returns any element value!
 */
export function focusEditableElementInPage(
  el: Element | null | undefined,
  opts?: { selectAll?: boolean }
): { ok: boolean; reason?: string; tag?: string; inputType?: string } {
  if (!el || !el.isConnected) return { ok: false, reason: "detached" };
  const htmlEl = el as HTMLElement & {
    disabled?: boolean;
    readOnly?: boolean;
    type?: string;
    select?: () => void;
  };
  const style = getComputedStyle(htmlEl);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) === 0) {
    return { ok: false, reason: "hidden" };
  }
  if (htmlEl.closest('[inert],[aria-hidden="true"],[data-profilepilot-overlay]')) {
    return { ok: false, reason: "inert" };
  }
  const rect = htmlEl.getBoundingClientRect();
  if (!(rect.width > 0 && rect.height > 0)) {
    return { ok: false, reason: "zero-size" };
  }
  if (htmlEl.disabled || (typeof htmlEl.matches === "function" && htmlEl.matches(":disabled")) || htmlEl.getAttribute("aria-disabled") === "true") {
    return { ok: false, reason: "disabled" };
  }
  if (htmlEl.readOnly || htmlEl.getAttribute("aria-readonly") === "true") {
    return { ok: false, reason: "readonly" };
  }
  const tag = (htmlEl.tagName || "").toUpperCase();
  const nonTextTypes = new Set(["hidden", "button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"]);
  const editable = Boolean(htmlEl.isContentEditable) || tag === "TEXTAREA" || (tag === "INPUT" && !nonTextTypes.has(String(htmlEl.type || "text").toLowerCase()));
  if (!editable) {
    return { ok: false, reason: "not-editable" };
  }
  if (typeof htmlEl.scrollIntoView === "function") {
    htmlEl.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
  if (typeof htmlEl.focus === "function") {
    htmlEl.focus({ preventScroll: true });
  }
  let active: Element | null = htmlEl.ownerDocument ? htmlEl.ownerDocument.activeElement : document.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const focused = active === htmlEl || (typeof htmlEl.contains === "function" && Boolean(active) && htmlEl.contains(active));
  if (!focused) {
    return { ok: false, reason: "not-focusable" };
  }
  if (opts?.selectAll) {
    if (typeof htmlEl.select === "function") {
      try { htmlEl.select(); } catch { /* ignore */ }
    } else if (htmlEl.isContentEditable && typeof window !== "undefined" && window.getSelection && document.createRange) {
      try {
        const range = document.createRange();
        range.selectNodeContents(htmlEl);
        const sel = window.getSelection();
        if (sel) { sel.removeAllRanges(); sel.addRange(range); }
      } catch { /* ignore */ }
    }
  }
  return { ok: true, tag, inputType: tag === "INPUT" ? String(htmlEl.type || "text").toLowerCase() : undefined };
}

export const FOCUS_EDITABLE_ELEMENT_FN = focusEditableElementInPage.toString();

export function buildFillSecretReceipt(input: {
  ref: string;
  secretAlias: string;
  secretLength: number;
  mode: "raw" | "totp";
  cleared: boolean;
  submitted: boolean;
}): FillSecretReceipt {
  return {
    ok: true,
    ref: input.ref,
    secretAlias: input.secretAlias,
    redacted: true,
    lengthClass: classifySecretLength(input.secretLength),
    mode: input.mode,
    cleared: input.cleared,
    submitted: input.submitted,
    actionOutcome: "completed"
  };
}
