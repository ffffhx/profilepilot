import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";

const DATA_URL_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i;

export interface WriteScreenshotOutputOptions {
  /** Base64 image data (raw base64 or data:image/... URL) or raw image Buffer. */
  data: string | Buffer;
  /** Explicit `--output` path; omit to auto-save to an isolated artifacts directory. */
  outputPath?: string;
  /** Artifact scope under `<home>/.profilepilot/<scope>/artifacts` when `artifactsDir` is not provided. */
  scope?: string;
  /** Explicit directory for auto-saved screenshot artifacts (overrides `homeDir` + `scope`). */
  artifactsDir?: string;
  /** Override ProfilePilot home directory for auto-saved artifacts. */
  homeDir?: string;
  /** Optional MIME type hint (e.g. `image/png`, `image/jpeg`) used to pick the auto-saved file extension. */
  mimeType?: string;
  /** Default extension when MIME type is omitted or unrecognized (defaults to `png`). */
  defaultExtension?: string;
  /**
   * Whether an explicit `outputPath` may overwrite an existing file.
   * Defaults to `false` (`wx` exclusive creation). Auto-saved paths always use `wx`.
   */
  allowOverwriteExplicit?: boolean;
}

export interface WriteScreenshotOutputResult {
  path: string;
  bytes: number;
  autoSaved: boolean;
}

export function screenshotExtensionFromMimeType(mimeType?: string, defaultExtension = "png"): string {
  const normalized = String(mimeType || "").trim().toLowerCase();
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/png") return "png";
  if (normalized === "image/webp") return "webp";
  return defaultExtension.replace(/^\./, "") || "png";
}

function decodeScreenshotData(
  data: string | Buffer,
  mimeType?: string
): { bytes: Buffer; detectedMimeType?: string } {
  if (Buffer.isBuffer(data)) {
    return { bytes: data, detectedMimeType: mimeType };
  }
  const match = DATA_URL_IMAGE_RE.exec(data);
  if (match) {
    return {
      bytes: Buffer.from(data.slice(match[0].length), "base64"),
      detectedMimeType: mimeType || match[1]
    };
  }
  return {
    bytes: Buffer.from(data, "base64"),
    detectedMimeType: mimeType
  };
}

export async function writeScreenshotOutput(
  options: WriteScreenshotOutputOptions
): Promise<WriteScreenshotOutputResult> {
  const { bytes, detectedMimeType } = decodeScreenshotData(options.data, options.mimeType);
  if (options.outputPath) {
    const targetPath = path.resolve(options.outputPath);
    const flag = options.allowOverwriteExplicit === true ? "w" : "wx";
    await fs.writeFile(targetPath, bytes, { flag, mode: 0o600 });
    return { path: targetPath, bytes: bytes.length, autoSaved: false };
  }

  const ext = screenshotExtensionFromMimeType(detectedMimeType, options.defaultExtension ?? "png");
  const artifactsDir = options.artifactsDir
    ? path.resolve(options.artifactsDir)
    : path.join(
        options.homeDir || resolveProfilePilotHomeDir(),
        ".profilepilot",
        options.scope || "screenshots",
        "artifacts"
      );
  await fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(artifactsDir, `${randomUUID()}.${ext}`);
  await fs.writeFile(targetPath, bytes, { flag: "wx", mode: 0o600 });
  return { path: targetPath, bytes: bytes.length, autoSaved: true };
}
