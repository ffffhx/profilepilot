import { buildFfmpegArgs, type RecordFormat } from "../native-control/recorder";

export type RecordQualityPreset = "standard" | "hd";

export interface RecordQualityPresetSpec {
  preset: RecordQualityPreset;
  captureFormat: "jpeg" | "png";
  crisp: boolean;
  fps: number;
  quality: number;
  maxWidth: number;
  maxHeight: number;
  mp4Crf: number;
  mp4MaxRate?: string;
  mp4BufSize?: string;
  webmCrf: number;
  gifMaxWidth: number;
  gifMaxFps: number;
}

export const RECORD_QUALITY_PRESETS: Record<RecordQualityPreset, RecordQualityPresetSpec> = {
  standard: {
    preset: "standard",
    captureFormat: "jpeg",
    crisp: false,
    fps: 12,
    quality: 90,
    maxWidth: 1440,
    maxHeight: 900,
    mp4Crf: 18,
    webmCrf: 28,
    gifMaxWidth: 960,
    gifMaxFps: 12
  },
  hd: {
    preset: "hd",
    captureFormat: "png",
    crisp: true,
    fps: 20,
    quality: 96,
    maxWidth: 1920,
    maxHeight: 1080,
    mp4Crf: 15,
    mp4MaxRate: "8M",
    mp4BufSize: "16M",
    webmCrf: 22,
    gifMaxWidth: 1280,
    gifMaxFps: 15
  }
};

export interface ParsedQualityOption {
  qualityPreset?: RecordQualityPreset;
  quality?: number;
}

/**
 * Accepts either a named preset (`"standard"` | `"hd"`) or a legacy numeric
 * JPEG quality (`10`–`100`) so existing callers remain 100% compatible.
 */
export function parseRecordQualityOption(
  raw: unknown,
  onInvalid: (message: string) => never
): ParsedQualityOption {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 10 || raw > 100) {
      onInvalid("record quality 必须是 standard、hd 或 10–100 的整数。");
    }
    return { quality: raw };
  }
  const text = String(raw).trim().toLowerCase();
  if (text === "standard" || text === "hd") {
    return { qualityPreset: text };
  }
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (!Number.isSafeInteger(num) || num < 10 || num > 100) {
      onInvalid("record quality 必须是 standard、hd 或 10–100 的整数。");
    }
    return { quality: num };
  }
  onInvalid(`record quality 只支持 standard、hd 或 10–100 的整数，收到：${String(raw)}`);
}

export interface RecordQualityInput {
  qualityPreset?: RecordQualityPreset;
  crisp?: boolean;
  fps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface ResolvedRecordQuality {
  qualityPreset: RecordQualityPreset;
  captureFormat: "jpeg" | "png";
  crisp: boolean;
  fps: number;
  quality: number;
  maxWidth: number;
  maxHeight: number;
}

/**
 * Resolves effective capture parameters while preserving explicit overrides
 * and legacy `--crisp` / default `BrowserTabRecorder` behavior.
 */
export function resolveRecordQualityConfig(input: RecordQualityInput = {}): ResolvedRecordQuality {
  const qualityPreset: RecordQualityPreset = input.qualityPreset === "hd" ? "hd" : "standard";
  const spec = RECORD_QUALITY_PRESETS[qualityPreset];
  const crisp = input.crisp !== undefined ? Boolean(input.crisp) : spec.crisp;
  const captureFormat: "jpeg" | "png" = crisp ? "png" : "jpeg";

  // Preserve legacy `--crisp` defaults when caller did not ask for `hd` preset.
  const defaultFps = qualityPreset === "hd" ? spec.fps : crisp ? 15 : spec.fps;
  const defaultQuality = qualityPreset === "hd" ? spec.quality : crisp ? 95 : spec.quality;
  const defaultMaxWidth = qualityPreset === "hd" ? spec.maxWidth : crisp ? 1920 : spec.maxWidth;
  const defaultMaxHeight = qualityPreset === "hd" ? spec.maxHeight : crisp ? 1080 : spec.maxHeight;

  return {
    qualityPreset,
    captureFormat,
    crisp,
    fps: input.fps ?? defaultFps,
    quality: input.quality ?? defaultQuality,
    maxWidth: input.maxWidth ?? defaultMaxWidth,
    maxHeight: input.maxHeight ?? defaultMaxHeight
  };
}

/**
 * Builds ffmpeg arguments for the chosen quality preset.
 * `standard` delegates directly to `buildFfmpegArgs` in `recorder.ts` so
 * existing compact output behavior is 100% preserved.
 */
export function buildPresetFfmpegArgs(
  concatPath: string,
  outputPath: string,
  format: Exclude<RecordFormat, "frames">,
  fps: number,
  preset: RecordQualityPreset = "standard"
): string[] {
  if (preset !== "hd") {
    return buildFfmpegArgs(concatPath, outputPath, format, fps);
  }
  const spec = RECORD_QUALITY_PRESETS.hd;
  const clampedFps = Math.max(1, Math.min(30, Math.round(fps)));
  const base = ["-y", "-f", "concat", "-safe", "0", "-i", concatPath];
  if (format === "mp4") {
    return [
      ...base,
      "-vf",
      `fps=${clampedFps},scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      String(spec.mp4Crf),
      "-maxrate",
      spec.mp4MaxRate!,
      "-bufsize",
      spec.mp4BufSize!,
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outputPath
    ];
  }
  if (format === "webm") {
    return [
      ...base,
      "-vf",
      `fps=${clampedFps},scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos`,
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "0",
      "-crf",
      String(spec.webmCrf),
      outputPath
    ];
  }
  const gifFps = Math.max(1, Math.min(spec.gifMaxFps, clampedFps));
  return [
    ...base,
    "-vf",
    `fps=${gifFps},scale='min(${spec.gifMaxWidth},trunc(iw/2)*2)':-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
    outputPath
  ];
}
