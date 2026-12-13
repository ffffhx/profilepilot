import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Read and validate a persisted JSON file, degrading to fallback on missing or corrupt content. */
export function readJsonFileSafe<T>(filePath: string, parse: (raw: unknown) => T, fallback: T): T {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return fallback;
  }
}

/** Atomically write JSON via a unique temporary file in the same directory. */
export function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  options?: { pretty?: boolean; mode?: number }
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify(value, null, options?.pretty ? 2 : undefined);
  try {
    fs.writeFileSync(temporary, payload, { mode: options?.mode ?? 0o600 });
    fs.renameSync(temporary, filePath);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Best-effort cleanup of temp file. */ }
    throw error;
  }
}
