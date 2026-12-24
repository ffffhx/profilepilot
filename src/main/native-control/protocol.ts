export const NATIVE_CONTROL_METHODS = [
  "status", "tabs", "tabs.cleanup", "claim", "observe", "read", "action", "act", "fill-secret", "pointer", "screenshot",
  "open", "switch", "newTab", "closeTab", "dialog", "cdp", "debug", "network", "route", "console", "errors", "trace", "profiler", "events", "history", "download", "control", "sites", "site",
  "wait", "batch", "assert", "record",
  "cookies.export", "cookies.import",
  "extension-ui", "extension.reload", "downloads.start", "downloads.search", "downloads.wait", "downloads.cancel", "downloads.disarm"
] as const;

export type NativeControlMethod = typeof NATIVE_CONTROL_METHODS[number];

export function isNativeControlMethod(method: unknown): method is NativeControlMethod {
  return typeof method === "string" && (NATIVE_CONTROL_METHODS as readonly string[]).includes(method);
}
