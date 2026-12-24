export const FORM_VALIDATION_CODES = [
  "not_editable",
  "read_only",
  "disabled",
  "option_not_found",
  "ambiguous"
] as const;

export type FormValidationCode = (typeof FORM_VALIDATION_CODES)[number];

export const FORM_VALIDATION_ERROR_CODE_MAP: Record<FormValidationCode, string> = {
  not_editable: "BROWSER_FORM_NOT_EDITABLE",
  read_only: "BROWSER_FORM_READ_ONLY",
  disabled: "BROWSER_FORM_DISABLED",
  option_not_found: "BROWSER_FORM_OPTION_NOT_FOUND",
  ambiguous: "BROWSER_FORM_AMBIGUOUS"
};

export interface InterceptingElementInfo {
  tag: string;
  id?: string;
  className?: string;
  role?: string;
  ariaLabel?: string;
  text?: string;
  box?: { x: number; y: number; width: number; height: number };
  point?: { x: number; y: number };
}

export interface ClickHitTestResult {
  occluded: boolean;
  scrolledToCenter: boolean;
  interceptingElement?: InterceptingElementInfo;
}

export interface FormPreActionValidationResult {
  ok: boolean;
  validationCode?: FormValidationCode;
  message?: string;
  availableOptions?: Array<{ value: string; label: string }>;
  matchCount?: number;
}

export function formValidationErrorCode(
  validationCode: FormValidationCode,
  prefix: "BROWSER" | "NATIVE" = "BROWSER"
): string {
  const base = FORM_VALIDATION_ERROR_CODE_MAP[validationCode];
  return prefix === "NATIVE" ? base.replace(/^BROWSER_/, "NATIVE_") : base;
}

/**
 * Browser-serializable helper that builds a safe, compact InterceptingElementInfo
 * from a DOM Element and optional hit coordinates. Never extracts password values.
 */
export function describeInterceptingElementInPage(
  el: Element | null | undefined,
  point?: { x: number; y: number }
): InterceptingElementInfo | undefined {
  if (!el || typeof el.tagName !== "string") return undefined;
  const tag = el.tagName.toLowerCase();
  const id = typeof (el as HTMLElement).id === "string" && (el as HTMLElement).id.trim()
    ? (el as HTMLElement).id.trim().slice(0, 120)
    : undefined;
  const rawClass = typeof el.getAttribute === "function" ? el.getAttribute("class") : "";
  const className = typeof rawClass === "string" && rawClass.trim()
    ? rawClass.trim().replace(/\s+/g, " ").slice(0, 160)
    : undefined;
  const role = typeof el.getAttribute === "function" && el.getAttribute("role")
    ? String(el.getAttribute("role")).trim().slice(0, 64)
    : undefined;
  const ariaLabel = typeof el.getAttribute === "function" && el.getAttribute("aria-label")
    ? String(el.getAttribute("aria-label")).trim().replace(/\s+/g, " ").slice(0, 120)
    : undefined;
  const isPassword =
    tag === "input" &&
    String((el as HTMLInputElement).type || "").toLowerCase() === "password";
  const rawText = isPassword
    ? ""
    : String((el as HTMLElement).innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  const text = rawText ? rawText.slice(0, 120) : undefined;
  let box: { x: number; y: number; width: number; height: number } | undefined;
  if (typeof el.getBoundingClientRect === "function") {
    const r = el.getBoundingClientRect();
    if (Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height)) {
      box = {
        x: Math.round(r.x * 100) / 100,
        y: Math.round(r.y * 100) / 100,
        width: Math.round(r.width * 100) / 100,
        height: Math.round(r.height * 100) / 100
      };
    }
  }
  return {
    tag,
    ...(id ? { id } : {}),
    ...(className ? { className } : {}),
    ...(role ? { role } : {}),
    ...(ariaLabel ? { ariaLabel } : {}),
    ...(text ? { text } : {}),
    ...(box ? { box } : {}),
    ...(point
      ? {
          point: {
            x: Math.round(point.x * 100) / 100,
            y: Math.round(point.y * 100) / 100
          }
        }
      : {})
  };
}

/**
 * Evaluates pre-click hit-testing in page context, scrolling the element to center
 * and re-checking once if initially occluded (e.g. under a sticky header/footer).
 * Designed to be passed directly to `locator.evaluate(checkClickHitTestInPage)`.
 */
export function checkClickHitTestInPage(el: Element): ClickHitTestResult {
  const describe = (node: Element | null | undefined, pt?: { x: number; y: number }): InterceptingElementInfo | undefined => {
    if (!node || typeof node.tagName !== "string") return undefined;
    const tag = node.tagName.toLowerCase();
    const id = typeof (node as HTMLElement).id === "string" && (node as HTMLElement).id.trim()
      ? (node as HTMLElement).id.trim().slice(0, 120)
      : undefined;
    const rawClass = typeof node.getAttribute === "function" ? node.getAttribute("class") : "";
    const className = typeof rawClass === "string" && rawClass.trim()
      ? rawClass.trim().replace(/\s+/g, " ").slice(0, 160)
      : undefined;
    const role = node.getAttribute?.("role")?.trim().slice(0, 64) || undefined;
    const ariaLabel = node.getAttribute?.("aria-label")?.trim().replace(/\s+/g, " ").slice(0, 120) || undefined;
    const isPassword = tag === "input" && String((node as HTMLInputElement).type || "").toLowerCase() === "password";
    const rawText = isPassword ? "" : String((node as HTMLElement).innerText || node.textContent || "").replace(/\s+/g, " ").trim();
    const text = rawText ? rawText.slice(0, 120) : undefined;
    const r = node.getBoundingClientRect();
    const box = Number.isFinite(r.x) && Number.isFinite(r.y)
      ? {
          x: Math.round(r.x * 100) / 100,
          y: Math.round(r.y * 100) / 100,
          width: Math.round(r.width * 100) / 100,
          height: Math.round(r.height * 100) / 100
        }
      : undefined;
    return {
      tag,
      ...(id ? { id } : {}),
      ...(className ? { className } : {}),
      ...(role ? { role } : {}),
      ...(ariaLabel ? { ariaLabel } : {}),
      ...(text ? { text } : {}),
      ...(box ? { box } : {}),
      ...(pt ? { point: { x: Math.round(pt.x * 100) / 100, y: Math.round(pt.y * 100) / 100 } } : {})
    };
  };

  const probe = () => {
    const rect = el.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) {
      return { ok: true, offscreen: false, hit: null as Element | null, pt: { x: rect.x, y: rect.y } };
    }
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const offscreen = cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight;
    if (offscreen) {
      return { ok: false, offscreen: true, hit: null as Element | null, pt: { x: cx, y: cy } };
    }
    let hit: Element | null = document.elementFromPoint(cx, cy);
    while (hit && (hit as HTMLElement).shadowRoot) {
      const inner = (hit as HTMLElement).shadowRoot!.elementFromPoint(cx, cy);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const ok = Boolean(hit && (hit === el || el.contains(hit) || (hit.tagName === "LABEL" && (hit as HTMLLabelElement).control === el)));
    return { ok, offscreen: false, hit, pt: { x: cx, y: cy } };
  };

  let first = probe();
  if (first.ok) {
    return { occluded: false, scrolledToCenter: false };
  }

  // Scroll to center and re-check once before reporting occlusion.
  try {
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    void (el as HTMLElement).offsetHeight;
  } catch {
    // ignore scroll errors
  }

  const second = probe();
  if (second.ok) {
    return { occluded: false, scrolledToCenter: true };
  }
  const culprit = second.hit || first.hit;
  return {
    occluded: true,
    scrolledToCenter: true,
    interceptingElement: describe(culprit, second.pt)
  };
}

/**
 * Deterministic pre-action form validation evaluated in page context BEFORE
 * dispatching blind input events.
 * Designed to be passed directly to `locator.evaluate(validateFormElementInPage, payload)`.
 */
export function validateFormElementInPage(
  el: Element,
  payload: { verb: string; values?: string[] }
): FormPreActionValidationResult {
  const htmlEl = el as HTMLElement;
  const tag = (el.tagName || "").toUpperCase();
  const isDisabled = Boolean(
    (el as HTMLInputElement).disabled ||
      (typeof el.matches === "function" && el.matches(":disabled")) ||
      el.getAttribute("aria-disabled") === "true"
  );
  if (isDisabled) {
    return {
      ok: false,
      validationCode: "disabled",
      message: `Target element <${tag.toLowerCase()}> is disabled; action was not executed.`
    };
  }

  const verb = payload.verb;
  if (verb === "fill" || verb === "type") {
    const inputType = tag === "INPUT" ? String((el as HTMLInputElement).type || "text").toLowerCase() : "";
    const nonEditableInputTypes = new Set([
      "button",
      "submit",
      "reset",
      "checkbox",
      "radio",
      "image",
      "hidden",
      "file",
      "range",
      "color"
    ]);
    const role = (el.getAttribute("role") || "").toLowerCase();
    const isEditableControl =
      tag === "TEXTAREA" ||
      (tag === "INPUT" && !nonEditableInputTypes.has(inputType)) ||
      htmlEl.isContentEditable === true ||
      ["textbox", "searchbox", "spinbutton"].includes(role);

    if (!isEditableControl) {
      return {
        ok: false,
        validationCode: "not_editable",
        message: `Target element <${tag.toLowerCase()}${inputType ? ` type="${inputType}"` : ""}> is not editable; action was not executed.`
      };
    }

    const isReadOnly = Boolean(
      (el as HTMLInputElement).readOnly === true ||
        el.getAttribute("aria-readonly") === "true"
    );
    if (isReadOnly) {
      return {
        ok: false,
        validationCode: "read_only",
        message: `Target element <${tag.toLowerCase()}> is read-only; action was not executed.`
      };
    }
  }

  if (verb === "select" && tag === "SELECT") {
    const selectEl = el as HTMLSelectElement;
    const enabledOptions = Array.from(selectEl.options || []).filter(
      (o) => !o.disabled && !(typeof o.matches === "function" && o.matches(":disabled"))
    );
    const availableOptions = enabledOptions.slice(0, 20).map((o) => ({
      value: o.value,
      label: String(o.label || o.textContent || "").replace(/\s+/g, " ").trim()
    }));
    const requested = payload.values || [];
    for (const desired of requested) {
      const exactValueMatches = enabledOptions.filter((o) => o.value === desired);
      if (exactValueMatches.length === 1) continue;
      if (exactValueMatches.length > 1) {
        return {
          ok: false,
          validationCode: "ambiguous",
          message: `Option value "${desired}" matched ${exactValueMatches.length} enabled options ambiguously.`,
          matchCount: exactValueMatches.length,
          availableOptions
        };
      }
      const normDesired = desired.replace(/\s+/g, " ").trim();
      const exactLabelMatches = enabledOptions.filter(
        (o) => String(o.label || o.textContent || "").replace(/\s+/g, " ").trim() === normDesired
      );
      if (exactLabelMatches.length === 1) continue;
      if (exactLabelMatches.length > 1) {
        return {
          ok: false,
          validationCode: "ambiguous",
          message: `Option label "${desired}" matched ${exactLabelMatches.length} enabled options ambiguously.`,
          matchCount: exactLabelMatches.length,
          availableOptions
        };
      }
      return {
        ok: false,
        validationCode: "option_not_found",
        message: `Option "${desired}" was not found among enabled <select> options.`,
        availableOptions
      };
    }
  }

  return { ok: true };
}
