export interface InlinePageErrorEntry {
  kind: "pageerror" | "console";
  message: string;
  url?: string;
  line?: number;
}

export interface InlineHttpErrorEntry {
  status?: number;
  method?: string;
  url: string;
  message?: string;
}

export interface InlineActionErrors {
  pageErrorCount: number;
  httpErrorCount: number;
  pageErrors: InlinePageErrorEntry[];
  httpErrors: InlineHttpErrorEntry[];
  truncated?: boolean;
}

export interface RawInlinePageError {
  kind: "pageerror" | "console";
  message: string;
  url?: string;
  line?: number;
}

export interface RawInlineHttpError {
  status?: number;
  method?: string;
  url: string;
  message?: string;
}

export const DEFAULT_INLINE_ERROR_MAX_ENTRIES = 5;

const SENSITIVE_PARAM_RE =
  /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|auth|authorization|api[_-]?key|apikey|x[_-]?api[_-]?key|secret|client[_-]?secret|password|passwd|pwd|jwt|session(?:[_-]?id)?|sid|sig|signature|cookie|credential|code|key)$/i;

/**
 * Sanitize a URL for inline error output: strip userinfo credentials and redact
 * any sensitive query or hash parameters while preserving origin/path/safe params.
 */
export function sanitizeInlineUrl(rawUrl: string, maxLen = 300): string {
  const input = String(rawUrl || "").trim();
  if (!input) return "";
  try {
    const parsed = new URL(input);
    parsed.username = "";
    parsed.password = "";
    const redactedParams = new URLSearchParams();
    for (const [k, v] of parsed.searchParams.entries()) {
      redactedParams.append(k, SENSITIVE_PARAM_RE.test(k) ? "[redacted]" : v.slice(0, 80));
    }
    const qs = redactedParams.toString();
    let hash = parsed.hash || "";
    if (hash) {
      hash = hash.replace(/([#&?])([^=&#]+)=([^&#]*)/g, (part, delim, name) => {
        let decoded = name;
        try {
          decoded = decodeURIComponent(name.replace(/\+/g, " "));
        } catch {
          // keep raw name
        }
        return SENSITIVE_PARAM_RE.test(decoded) ? `${delim}${name}=[redacted]` : part;
      });
    }
    const rebuilt = `${parsed.origin}${parsed.pathname}${qs ? `?${qs}` : ""}${hash}`;
    return rebuilt.slice(0, maxLen);
  } catch {
    return input
      .replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#]*@/i, "$1")
      .replace(/([?&#])([^=&#]+)=([^&#]*)/g, (part, delim, name) => {
        let decoded = name;
        try {
          decoded = decodeURIComponent(name.replace(/\+/g, " "));
        } catch {
          // keep raw name
        }
        return SENSITIVE_PARAM_RE.test(decoded) ? `${delim}${name}=[redacted]` : part;
      })
      .slice(0, maxLen);
  }
}

/**
 * Strip raw auth tokens, JWTs, cookies, API keys, and URL credentials from
 * error/console messages before returning them inline in an action response.
 */
export function sanitizeInlineMessage(raw: string, maxLen = 240): string {
  const text = String(raw || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  return text
    // Redact embedded URLs first so query tokens don't leak.
    .replace(/https?:\/\/[^\s<>"')\]]+/gi, (match) => sanitizeInlineUrl(match, 200))
    // Authorization scheme tokens (Bearer, Basic, Token, Digest).
    .replace(/\b(Bearer|Basic|Token|Digest)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]")
    // Header-style Authorization / Cookie / Set-Cookie values.
    .replace(/\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key)\s*:\s*[^;,}\]]+/gi, "$1: [redacted]")
    // Raw JWT tokens.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[redacted-jwt]")
    // Well-known API token prefixes (OpenAI, GitHub, Slack, Google, AWS).
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted-token]")
    // Key=value / JSON "key":"value" secret pairs.
    .replace(
      /("?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|api[_-]?key|apikey|client[_-]?secret|secret|password|passwd|authorization|token)"?\s*[:=]\s*["']?)([^"',;\s}\]]+)/gi,
      "$1[redacted]"
    )
    .slice(0, maxLen);
}

/**
 * Build a compact, bounded, secret-free inlineErrors summary.
 * Returns undefined when no page/console or HTTP >= 400 errors occurred.
 */
export function buildInlineActionErrors(input: {
  pageErrors?: RawInlinePageError[];
  httpErrors?: RawInlineHttpError[];
  maxEntries?: number;
}): InlineActionErrors | undefined {
  const maxEntries = Math.max(1, Math.min(20, input.maxEntries ?? DEFAULT_INLINE_ERROR_MAX_ENTRIES));
  const rawPage = (input.pageErrors || []).filter((e) => e && typeof e.message === "string" && e.message.trim().length > 0);
  const rawHttp = (input.httpErrors || []).filter(
    (e) => e && ((typeof e.status === "number" && e.status >= 400) || (e.status === undefined && Boolean(e.message)))
  );

  const pageErrorCount = rawPage.length;
  const httpErrorCount = rawHttp.length;
  if (pageErrorCount === 0 && httpErrorCount === 0) return undefined;

  const pageErrors: InlinePageErrorEntry[] = rawPage.slice(0, maxEntries).map((entry) => {
    const cleanUrl = entry.url ? sanitizeInlineUrl(entry.url) : undefined;
    return {
      kind: entry.kind,
      message: sanitizeInlineMessage(entry.message, 240),
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(typeof entry.line === "number" && Number.isFinite(entry.line) ? { line: entry.line } : {})
    };
  });

  const httpErrors: InlineHttpErrorEntry[] = rawHttp.slice(0, maxEntries).map((entry) => {
    const cleanMessage = entry.message ? sanitizeInlineMessage(entry.message, 160) : undefined;
    return {
      ...(typeof entry.status === "number" ? { status: entry.status } : {}),
      ...(entry.method ? { method: String(entry.method).toUpperCase().slice(0, 16) } : {}),
      url: sanitizeInlineUrl(entry.url || ""),
      ...(cleanMessage ? { message: cleanMessage } : {})
    };
  });

  const truncated = pageErrorCount > maxEntries || httpErrorCount > maxEntries;
  return {
    pageErrorCount,
    httpErrorCount,
    pageErrors,
    httpErrors,
    ...(truncated ? { truncated: true } : {})
  };
}

/**
 * Read newly collected in-page errors/HTTP failures since a captured sequence number.
 */
export function buildInlineErrorDrainScript(sinceSeq: number): string {
  return `(() => {
    const store = window.__ppilotInlineErrors_v1;
    if (!store) return { seq: 0, pageErrors: [], httpErrors: [] };
    const since = ${JSON.stringify(Math.max(0, Math.floor(sinceSeq)))};
    return {
      seq: store.seq || 0,
      pageErrors: (store.pageErrors || []).filter((e) => e.seq > since),
      httpErrors: (store.httpErrors || []).filter((e) => e.seq > since)
    };
  })()`;
}
