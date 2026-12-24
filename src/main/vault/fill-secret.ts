import { splitLongFlag } from "../cli-flag-parser";
import { VaultStore } from "./store";
import {
  buildFillSecretReceipt,
  dispatchRealKeystrokes,
  type CdpKeyEventDispatcher,
  type FillSecretReceipt
} from "./keystroke";
import {
  assertValidVaultAlias,
  redactSecretText,
  VaultError,
  wipeBuffer
} from "./types";

export interface ParsedFillSecretInput {
  ref: string;
  secretAlias: string;
  totp: boolean;
  clear: boolean;
  submit: boolean;
  version?: string;
}

const FORBIDDEN_FLAGS = new Set(["--value", "-v", "--password", "--token", "--plaintext"]);
export const OBS_REF_RE = /^@?(?:e\d+|f\d+e\d+)$/;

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
  if (!secretAlias?.trim()) {
    throw new VaultError("VAULT_INVALID_ARGUMENT", "fill-secret requires --secret <alias>.", 64);
  }
  const safeAlias = assertValidVaultAlias(secretAlias.trim());
  const normalizedRef = OBS_REF_RE.test(refArg.trim()) ? refArg.trim().replace(/^@/, "") : refArg.trim();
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
 * Shared local-service secret resolution + real-keystroke dispatch + buffer wipe + redacted receipt.
 */
export async function resolveAndDispatchFillSecret(options: {
  vaultStore: VaultStore;
  ref: string;
  secretAlias: string;
  totp: boolean;
  clear: boolean;
  submit: boolean;
  dispatch: CdpKeyEventDispatcher;
}): Promise<FillSecretReceipt> {
  const resolved = await options.vaultStore.resolveSecretForExecution(options.secretAlias, { totp: options.totp });
  let secretText = "";
  try {
    secretText = resolved.valueBuffer.toString("utf8");
    await dispatchRealKeystrokes(options.dispatch, secretText, {
      clear: options.clear,
      submit: options.submit
    });
    return buildFillSecretReceipt({
      ref: OBS_REF_RE.test(options.ref) ? options.ref.replace(/^@/, "") : options.ref,
      secretAlias: options.secretAlias,
      secretLength: secretText.length,
      mode: resolved.mode,
      cleared: options.clear,
      submitted: options.submit
    });
  } catch (error) {
    if (error instanceof Error) {
      error.message = redactSecretText(error.message, [secretText]);
    }
    throw error;
  } finally {
    secretText = "";
    wipeBuffer(resolved.valueBuffer);
  }
}
