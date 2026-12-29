export interface SplitLongFlag {
  flag: string;
  hasInlineValue: boolean;
  inlineValue?: string;
}

/**
 * Extracts only the flag name from a CLI option token without any attached value,
 * safe to include in error messages without echoing potential secrets:
 * - `--passphrase=SECRET` -> `--passphrase`
 * - `-p=SECRET` -> `-p`
 * - `-pSECRET` -> `-p`
 * - `--foo` -> `--foo`
 */
export function extractFlagName(token: string): string {
  if (!token.startsWith("-") || token === "-" || token === "--") return token;
  if (token.startsWith("--")) {
    const eq = token.indexOf("=");
    return eq >= 0 ? token.slice(0, eq) : token;
  }
  const eq = token.indexOf("=");
  if (eq >= 0) return token.slice(0, eq);
  return token.length > 2 ? token.slice(0, 2) : token;
}

/**
 * Splits a `--flag` or `--flag=VALUE` token on the first `=`.
 * Returns `null` for non-long-option tokens and `--`.
 */
export function splitLongFlag(token: string): SplitLongFlag | null {
  if (!token.startsWith("--") || token === "--") return null;
  const eq = token.indexOf("=");
  if (eq < 0) return { flag: token, hasInlineValue: false };
  return {
    flag: token.slice(0, eq),
    hasInlineValue: true,
    inlineValue: token.slice(eq + 1)
  };
}

export interface ResolveLongFlagValueOptions {
  allowEmpty?: boolean;
  allowLeadingDash?: boolean;
  missingMessage?: string;
  onError: (message: string) => never;
}

/**
 * Resolves the value for a long option token (`--flag VALUE` or `--flag=VALUE`).
 * Inline `--flag=VALUE` may begin with `--` (matching desktop/gpui CLI contracts);
 * space-separated `--flag VALUE` rejects `--`-prefixed values unless `allowLeadingDash` is true.
 */
export function resolveLongFlagValue(
  args: readonly string[],
  index: number,
  parsed: SplitLongFlag,
  options: ResolveLongFlagValueOptions
): { value: string; nextIndex: number } {
  const missingMessage = options.missingMessage ?? `${parsed.flag} 需要值。`;
  if (parsed.hasInlineValue) {
    const value = parsed.inlineValue ?? "";
    if (!options.allowEmpty && value === "") options.onError(missingMessage);
    return { value, nextIndex: index };
  }
  const value = args[index + 1];
  if (
    value === undefined ||
    (!options.allowEmpty && value === "") ||
    (!options.allowLeadingDash && value.startsWith("--"))
  ) {
    options.onError(missingMessage);
  }
  return { value, nextIndex: index + 1 };
}

/**
 * Extracts and splices the first occurrence of a valued long flag (`--name VALUE` or `--name=VALUE`)
 * from a mutable argv array (stopping before `--`).
 */
export function takeLongFlag(
  args: string[],
  name: string,
  options: ResolveLongFlagValueOptions
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    const parsed = splitLongFlag(args[i]);
    if (!parsed || parsed.flag !== name) continue;
    const { value, nextIndex } = resolveLongFlagValue(args, i, parsed, options);
    args.splice(i, nextIndex - i + 1);
    return value;
  }
  return undefined;
}

/**
 * Extracts and splices the first occurrence of a boolean long flag (`--name`) from a mutable argv array.
 * Rejects `--name=VALUE` inline syntax on boolean switches.
 */
export function takeBooleanFlag(
  args: string[],
  name: string,
  onError: (message: string) => never
): boolean {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    const parsed = splitLongFlag(args[i]);
    if (!parsed || parsed.flag !== name) continue;
    if (parsed.hasInlineValue) onError(`${name} 是布尔开关，不接受值。`);
    args.splice(i, 1);
    return true;
  }
  return false;
}
