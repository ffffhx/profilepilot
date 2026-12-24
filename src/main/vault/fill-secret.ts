import { splitLongFlag } from "../cli-flag-parser";
import { VaultStore } from "./store";
import {
  buildFillSecretReceipt,
  dispatchRealKeystrokes,
  validateSecretTextForTarget,
  type CdpKeyEventDispatcher,
  type FillSecretReceipt
} from "./keystroke";
import {
  assertValidVaultAlias,
  isValidVaultAlias,
  redactSecretText,
  VaultError,
  wipeBuffer
} from "./types";

export interface ParsedFillSecretInput {
  ref: string;
  secretAlias?: string;
  template?: string;
  totp: boolean;
  clear: boolean;
  submit: boolean;
  version?: string;
}

const FORBIDDEN_FLAGS = new Set(["--value", "-v", "--password", "--token", "--plaintext"]);
export const OBS_REF_RE = /^@?(?:e\d+|f\d+e\d+)$/;
export const VAULT_TEMPLATE_TOKEN_RE = /\{\{\s*(secret|totp):vault\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\s*\}\}/g;

export function validateVaultTemplate(template: string): Array<{ alias: string; totp: boolean }> {
  if (typeof template !== "string" || !template.length || template.length > 4096) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "fill-secret --template must be a non-empty string (<= 4096 chars).", 64);
  }
  const refs: Array<{ alias: string; totp: boolean }> = [];
  const regex = new RegExp(VAULT_TEMPLATE_TOKEN_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(template)) !== null) {
    const alias = match[2];
    if (!isValidVaultAlias(alias)) {
      throw new VaultError("VAULT_INVALID_ALIAS", `Invalid vault alias in --template: '${alias}'.`, 64);
    }
    refs.push({ alias, totp: match[1] === "totp" });
  }
  if (refs.length === 0) {
    throw new VaultError(
      "VAULT_INVALID_ARGUMENT",
      "fill-secret --template must contain at least one {{secret:vault/<alias>}} or {{totp:vault/<alias>}} placeholder.",
      64
    );
  }
  return refs;
}

/**
 * Shared strict argument parser for `ppilot browser fill-secret` (both Extension & Gateway).
 * Strictly refuses any raw plaintext secret flags or extra positional secret arguments.
 */
export function parseFillSecretCliArgs(
  args: string[],
  defaults: Partial<Record<string, unknown>> = {}
): ParsedFillSecretInput {
  if (defaults.value !== undefined || defaults.password !== undefined || defaults.plaintext !== undefined) {
    throw new VaultError(
      "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
      "fill-secret forbids raw plaintext credentials; store the secret in ppilot vault and pass --secret <alias>.",
      64
    );
  }
  let refArg: string | undefined = typeof defaults.ref === "string" ? defaults.ref : undefined;
  let secretAlias: string | undefined = typeof defaults.secretAlias === "string"
    ? defaults.secretAlias
    : typeof defaults.secret === "string"
      ? defaults.secret
      : undefined;
  let template: string | undefined = typeof defaults.template === "string" ? defaults.template : undefined;
  let totp = defaults.totp === true;
  let clear = defaults.clear === true;
  let submit = defaults.submit === true;
  let version: string | undefined = typeof defaults.version === "string" ? defaults.version : undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-v") {
      throw new VaultError(
        "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
        "fill-secret forbids raw plaintext arguments; store the secret in ppilot vault and pass --secret <alias>.",
        64
      );
    }
    const parsed = splitLongFlag(arg);
    if (!parsed) {
      if (arg.startsWith("-")) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", `Unsupported fill-secret option: ${arg}`, 64);
      }
      if (refArg !== undefined) {
        throw new VaultError(
          "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
          "fill-secret accepts only one target ref/selector (never pass plaintext values on argv).",
          64
        );
      }
      refArg = arg;
      continue;
    }
    if (FORBIDDEN_FLAGS.has(parsed.flag)) {
      throw new VaultError(
        "VAULT_PLAINTEXT_ARGV_FORBIDDEN",
        `fill-secret refuses ${parsed.flag}; store the secret in ppilot vault and pass --secret <alias>.`,
        64
      );
    }
    const takeVal = () => {
      const val = parsed.hasInlineValue ? parsed.inlineValue : args[++i];
      if (val === undefined || !val.length) {
        throw new VaultError("VAULT_INVALID_ARGUMENT", `${parsed.flag} requires a value.`, 64);
      }
      return val;
    };
    if (parsed.flag === "--secret") secretAlias = takeVal();
    else if (parsed.flag === "--template") template = takeVal();
    else if (parsed.flag === "--version") version = takeVal();
    else if (parsed.flag === "--totp") {
      if (parsed.hasInlineValue) throw new VaultError("VAULT_INVALID_ARGUMENT", "--totp does not accept a value.", 64);
      totp = true;
    } else if (parsed.flag === "--clear") {
      if (parsed.hasInlineValue) throw new VaultError("VAULT_INVALID_ARGUMENT", "--clear does not accept a value.", 64);
      clear = true;
    } else if (parsed.flag === "--submit") {
      if (parsed.hasInlineValue) throw new VaultError("VAULT_INVALID_ARGUMENT", "--submit does not accept a value.", 64);
      submit = true;
    } else {
      throw new VaultError("VAULT_INVALID_ARGUMENT", `Unsupported fill-secret option: ${arg}`, 64);
    }
  }

  if (!refArg?.trim()) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "fill-secret requires a non-empty target ref or CSS selector.", 64);
  }
  if (secretAlias && template) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "Specify either --secret <alias> or --template <vault-template>, not both.", 64);
  }
  if (!secretAlias?.trim() && !template?.trim()) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "fill-secret requires --secret <alias> (or --template <vault-template>).", 64);
  }

  const normalizedRef = OBS_REF_RE.test(refArg.trim()) ? refArg.trim().replace(/^@/, "") : refArg.trim();
  if (template !== undefined) {
    validateVaultTemplate(template);
    return {
      ref: normalizedRef,
      template,
      totp,
      clear,
      submit,
      ...(version !== undefined ? { version } : {})
    };
  }
  const safeAlias = assertValidVaultAlias(secretAlias!.trim());
  return {
    ref: normalizedRef,
    secretAlias: safeAlias,
    totp,
    clear,
    submit,
    ...(version !== undefined ? { version } : {})
  };
}

/**
 * Shared local-service secret resolution (single alias or safe vault template),
 * control-character validation, post-resolve TOCTOU target re-verification,
 * real-keystroke dispatch, buffer wipe, and redacted receipt.
 */
export async function resolveAndDispatchFillSecret(options: {
  vaultStore: VaultStore;
  ref: string;
  secretAlias?: string;
  template?: string;
  totp: boolean;
  clear: boolean;
  submit: boolean;
  multiline?: boolean;
  dispatch: CdpKeyEventDispatcher;
  verifyTarget?: () => Promise<{ ok: boolean; reason?: string }>;
}): Promise<FillSecretReceipt> {
  const buffersToWipe: Buffer[] = [];
  const secretPieces: string[] = [];
  let secretText = "";
  let receiptAlias = options.secretAlias || "";
  let mode: "raw" | "totp" | "template" = options.totp ? "totp" : "raw";

  try {
    if (options.template !== undefined) {
      const refs = validateVaultTemplate(options.template);
      receiptAlias = refs.map((r) => r.alias).join(",");
      mode = "template";
      const regex = new RegExp(VAULT_TEMPLATE_TOKEN_RE.source, "g");
      let lastIdx = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(options.template)) !== null) {
        secretText += options.template.slice(lastIdx, match.index);
        const isTotp = match[1] === "totp" || options.totp;
        const alias = match[2];
        const resolved = await options.vaultStore.resolveSecretForExecution(alias, { totp: isTotp });
        buffersToWipe.push(resolved.valueBuffer);
        const piece = resolved.valueBuffer.toString("utf8");
        secretPieces.push(piece);
        secretText += piece;
        lastIdx = match.index + match[0].length;
      }
      secretText += options.template.slice(lastIdx);
    } else {
      const safeAlias = assertValidVaultAlias(options.secretAlias);
      receiptAlias = safeAlias;
      const resolved = await options.vaultStore.resolveSecretForExecution(safeAlias, { totp: options.totp });
      buffersToWipe.push(resolved.valueBuffer);
      mode = resolved.mode;
      secretText = resolved.valueBuffer.toString("utf8");
      secretPieces.push(secretText);
    }

    // P1-5: Reject Tab / control characters (and CR/LF on single-line inputs) BEFORE typing anything.
    validateSecretTextForTarget(secretText, { multiline: options.multiline });

    const assertTargetStillBound = async () => {
      if (!options.verifyTarget) return;
      const status = await options.verifyTarget();
      if (!status?.ok) {
        throw new VaultError(
          "VAULT_TARGET_DRIFT",
          `Target element changed, detached, or lost focus (${status?.reason || "focus-lost"}); aborted secret injection.`,
          1
        );
      }
    };

    // P1-4: Re-verify bound target identity, document, and focus IMMEDIATELY after async secret resolution.
    await assertTargetStillBound();

    await dispatchRealKeystrokes(options.dispatch, secretText, {
      clear: options.clear,
      submit: options.submit,
      multiline: options.multiline,
      beforeStep: options.verifyTarget ? assertTargetStillBound : undefined
    });

    return buildFillSecretReceipt({
      ref: OBS_REF_RE.test(options.ref) ? options.ref.replace(/^@/, "") : options.ref,
      secretAlias: receiptAlias,
      secretLength: secretText.length,
      mode,
      cleared: options.clear,
      submitted: options.submit
    });
  } catch (error) {
    if (error instanceof Error) {
      error.message = redactSecretText(error.message, [secretText, ...secretPieces]);
    }
    throw error;
  } finally {
    secretText = "";
    secretPieces.length = 0;
    for (const buf of buffersToWipe) {
      wipeBuffer(buf);
    }
  }
}
