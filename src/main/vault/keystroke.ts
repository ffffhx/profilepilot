import {
  classifySecretLength,
  VaultError,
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
  mode: "raw" | "totp" | "template";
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
 * Guard against control characters that could shift focus (`\t`) or trigger implicit form
 * submission (`\r`/`\n` on single-line `<input>` controls) when typing a secret.
 * Never echoes any secret content in error messages.
 */
export function validateSecretTextForTarget(
  secretText: string,
  options: { multiline?: boolean } = {}
): void {
  if (/[\t\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(secretText)) {
    throw new VaultError(
      "VAULT_UNSAFE_CONTROL_CHARACTER",
      "Refused to inject secret containing Tab or ASCII control characters (could shift keyboard focus or trigger unintended browser actions).",
      64
    );
  }
  if (!options.multiline && /[\r\n]/.test(secretText)) {
    throw new VaultError(
      "VAULT_UNSAFE_CONTROL_CHARACTER",
      "Refused to inject secret containing newline/carriage-return into a single-line input (could implicitly submit the form without --submit).",
      64
    );
  }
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
    multiline?: boolean;
    platform?: NodeJS.Platform;
    beforeStep?: () => Promise<void>;
  } = {}
): Promise<void> {
  validateSecretTextForTarget(secretText, { multiline: options.multiline });
  const platform = options.platform ?? process.platform;
  if (options.clear) {
    if (options.beforeStep) await options.beforeStep();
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
    if (options.beforeStep) await options.beforeStep();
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
    if (options.beforeStep) await options.beforeStep();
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
 * enabled, editable, and focusable, then focuses it, permanently marks it in an
 * in-memory WeakSet for downstream observation redaction, and optionally binds a
 * temporary token for post-resolve TOCTOU identity/document/focus verification.
 * Never returns any element value!
 */
export function focusEditableElementInPage(
  el: Element | null | undefined,
  opts?: { selectAll?: boolean; bindToken?: string; markSecret?: boolean }
): { ok: boolean; reason?: string; tag?: string; inputType?: string; multiline?: boolean } {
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
  const multiline = Boolean(htmlEl.isContentEditable) || tag === "TEXTAREA";
  const editable = multiline || (tag === "INPUT" && !nonTextTypes.has(String(htmlEl.type || "text").toLowerCase()));
  if (!editable) {
    return { ok: false, reason: "not-editable" };
  }
  if (typeof htmlEl.scrollIntoView === "function") {
    htmlEl.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
  if (typeof htmlEl.focus === "function") {
    htmlEl.focus({ preventScroll: true });
  }
  const doc = htmlEl.ownerDocument || document;
  let active: Element | null = doc.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const focused = active === htmlEl || (typeof htmlEl.contains === "function" && Boolean(active) && htmlEl.contains(active));
  if (!focused) {
    return { ok: false, reason: "not-focusable" };
  }
  const g = globalThis as Record<PropertyKey, unknown>;
  if (opts?.markSecret !== false) {
    const secretSym = Symbol.for("profilepilot.secretElements");
    let secretSet = g[secretSym] as WeakSet<Element> | undefined;
    if (!secretSet) {
      secretSet = new WeakSet<Element>();
      g[secretSym] = secretSet;
    }
    secretSet.add(htmlEl);
  }
  if (opts?.bindToken) {
    const bindSym = Symbol.for("profilepilot.fillSecretTargets");
    let map = g[bindSym] as Map<string, { el: Element; doc: Document }> | undefined;
    if (!map) {
      map = new Map<string, { el: Element; doc: Document }>();
      g[bindSym] = map;
    }
    map.set(opts.bindToken, { el: htmlEl, doc });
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
  return { ok: true, tag, inputType: tag === "INPUT" ? String(htmlEl.type || "text").toLowerCase() : undefined, multiline };
}

/**
 * Browser-side TOCTOU guard: verifies that the exact element bound before async
 * secret resolution is still connected in the same document, editable, visible,
 * enabled, and holds keyboard focus.
 */
export function verifyBoundTargetInPage(
  opts: { bindToken: string; release?: boolean; selectAll?: boolean }
): { ok: boolean; reason?: string } {
  const g = globalThis as Record<PropertyKey, unknown>;
  const bindSym = Symbol.for("profilepilot.fillSecretTargets");
  const map = g[bindSym] as Map<string, { el: Element; doc: Document }> | undefined;
  if (opts.release) {
    map?.delete(opts.bindToken);
    return { ok: true };
  }
  const entry = map?.get(opts.bindToken);
  if (!entry) return { ok: false, reason: "binding-missing" };
  const htmlEl = entry.el as HTMLElement & {
    disabled?: boolean;
    readOnly?: boolean;
    type?: string;
    select?: () => void;
  };
  if (!htmlEl || !htmlEl.isConnected) return { ok: false, reason: "detached" };
  const currentDoc = htmlEl.ownerDocument || document;
  if (currentDoc !== entry.doc || entry.doc !== document) {
    return { ok: false, reason: "document-changed" };
  }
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
  let active: Element | null = entry.doc.activeElement;
  while (active && active.shadowRoot && active.shadowRoot.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  const focused = active === htmlEl || (typeof htmlEl.contains === "function" && Boolean(active) && htmlEl.contains(active));
  if (!focused) {
    return { ok: false, reason: "focus-lost" };
  }
  if (opts.selectAll) {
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
  return { ok: true };
}

/**
 * Browser-side helper used strictly inside snapshot/observation redaction to find
 * current values of `<input type="password">` and any element marked by `fill-secret`.
 */
export function collectSensitiveFieldValuesInPage(): string[] {
  const g = globalThis as Record<PropertyKey, unknown>;
  const secretSet = g[Symbol.for("profilepilot.secretElements")] as WeakSet<Element> | undefined;
  const values = new Set<string>();
  const roots: Array<Document | ShadowRoot> = [document];
  for (let i = 0; i < roots.length; i += 1) {
    const nodes = roots[i].querySelectorAll("*");
    for (let j = 0; j < nodes.length; j += 1) {
      const node = nodes[j] as HTMLElement & { type?: string; value?: string };
      if (node.shadowRoot) roots.push(node.shadowRoot);
      const isPassword = node.tagName === "INPUT" && String(node.type || "").toLowerCase() === "password";
      const isMarked = Boolean(secretSet && secretSet.has(node));
      if (!isPassword && !isMarked) continue;
      const raw = node.isContentEditable
        ? String(node.innerText || node.textContent || "")
        : String(node.value || "");
      if (raw.length > 0) values.add(raw);
    }
  }
  return Array.from(values);
}

/**
 * Browser-side helper checking whether an element is a password input or was filled via `fill-secret`.
 */
export function isSensitiveElementInPage(el: Element | null | undefined): boolean {
  if (!el) return false;
  const htmlEl = el as HTMLElement & { type?: string };
  if (htmlEl.tagName === "INPUT" && String(htmlEl.type || "").toLowerCase() === "password") return true;
  const g = globalThis as Record<PropertyKey, unknown>;
  const secretSet = g[Symbol.for("profilepilot.secretElements")] as WeakSet<Element> | undefined;
  return Boolean(secretSet && secretSet.has(el));
}

export const FOCUS_EDITABLE_ELEMENT_FN = focusEditableElementInPage.toString();
export const VERIFY_BOUND_TARGET_FN = verifyBoundTargetInPage.toString();

export function buildFillSecretReceipt(input: {
  ref: string;
  secretAlias: string;
  secretLength: number;
  mode: "raw" | "totp" | "template";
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
