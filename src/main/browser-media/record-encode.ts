import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { isFfmpegAvailable, type RecordFormat } from "../native-control/recorder";
import { buildPresetFfmpegArgs, type RecordQualityPreset } from "./record-quality";

export interface ManifestFrame {
  file: string;
  timestampMs: number;
  bytes?: number;
}

export interface EncodeRunnerResult {
  ok: boolean;
  stderr: string;
}

export type EncodeRunner = (binary: string, args: string[]) => Promise<EncodeRunnerResult>;
export type FfmpegProbe = (env: NodeJS.ProcessEnv) => { available: boolean; binary: string; version?: string };

export interface EncodeFramesOptions {
  manifestPath: string;
  framesDir: string;
  recordingId?: string;
  outputPath?: string;
  requestedFormat: Exclude<RecordFormat, "frames">;
  fps: number;
  qualityPreset: RecordQualityPreset;
  gif?: boolean;
  gifPath?: string;
  env?: NodeJS.ProcessEnv;
  encodeRunner?: EncodeRunner;
  ffmpegProbe?: FfmpegProbe;
}

export interface EncodeFramesResult {
  ok: boolean;
  format: RecordFormat;
  outputPath: string | null;
  outputDurationMs: number;
  bytes?: number;
  encoder?: string;
  codec?: string;
  pixelFormat?: string;
  gifPath?: string;
  gifBytes?: number;
  gifError?: string;
  degraded?: boolean;
  reason?: string;
  encodeError?: string;
}

export function defaultRunFfmpeg(binary: string, args: string[]): Promise<EncodeRunnerResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 16384) stderr += chunk;
    });
    child.on("error", (err) => resolve({ ok: false, stderr: String(err.message || err) }));
    child.on("close", (code) => resolve({ ok: code === 0, stderr }));
  });
}

export function computeConcatPlan(
  framesDir: string,
  frames: ManifestFrame[],
  fps: number
): { concatText: string; outputDurationMs: number } {
  const lines: string[] = ["ffconcat version 1.0"];
  const defaultStepSec = 1 / Math.max(1, fps);
  let totalSec = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const next = frames[i + 1];
    const deltaSec = next
      ? Math.max(0.03, Math.min(5, (next.timestampMs - f.timestampMs) / 1000))
      : defaultStepSec;
    totalSec += deltaSec;
    const absFile = path.isAbsolute(f.file) ? f.file : path.join(framesDir, f.file);
    lines.push(`file '${absFile.replace(/'/g, "'\\''")}'`);
    lines.push(`duration ${deltaSec.toFixed(3)}`);
  }
  const last = frames[frames.length - 1];
  const lastAbs = path.isAbsolute(last.file) ? last.file : path.join(framesDir, last.file);
  lines.push(`file '${lastAbs.replace(/'/g, "'\\''")}'`);
  return {
    concatText: lines.join("\n") + "\n",
    outputDurationMs: Math.round(totalSec * 1000)
  };
}

export async function readManifestFrames(manifestPath: string): Promise<ManifestFrame[]> {
  const raw = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  return Array.isArray(raw?.frames) ? raw.frames : [];
}

/**
 * Encodes captured frames using preset-aware ffmpeg arguments (`standard` or `hd`),
 * computing exact output duration from frame timestamps and surfacing encode failures cleanly.
 */
export async function encodeRecordedFrames(options: EncodeFramesOptions): Promise<EncodeFramesResult> {
  const env = options.env ?? process.env;
  const frames = await readManifestFrames(options.manifestPath);
  if (frames.length === 0) {
    return {
      ok: false,
      format: "frames",
      outputPath: null,
      outputDurationMs: 0,
      degraded: true,
      reason: "no_frames_captured",
      encodeError: "No frames were captured during recording."
    };
  }

  const concatPlan = computeConcatPlan(options.framesDir, frames, options.fps);
  const probe = (options.ffmpegProbe ?? isFfmpegAvailable)(env);
  if (!probe.available) {
    return {
      ok: false,
      format: "frames",
      outputPath: null,
      outputDurationMs: concatPlan.outputDurationMs,
      degraded: true,
      reason: "ffmpeg_not_found",
      encodeError: `ffmpeg binary not found (${probe.binary}).`
    };
  }

  const concatPath = path.join(options.framesDir, "frames.ffconcat");
  await fs.writeFile(concatPath, concatPlan.concatText, { mode: 0o600 });

  const desiredOutput = options.outputPath
    ? path.resolve(options.outputPath)
    : path.join(
        path.dirname(options.framesDir),
        `${options.recordingId || `rec-${Date.now()}`}.${options.requestedFormat}`
      );
  await fs.mkdir(path.dirname(desiredOutput), { recursive: true, mode: 0o700 });

  const ffmpegArgs = buildPresetFfmpegArgs(
    concatPath,
    desiredOutput,
    options.requestedFormat,
    options.fps,
    options.qualityPreset
  );
  const runEnc = options.encodeRunner ?? defaultRunFfmpeg;
  const encoded = await runEnc(probe.binary, ffmpegArgs);
  if (!encoded.ok) {
    await fs.rm(desiredOutput, { force: true }).catch(() => {});
    return {
      ok: false,
      format: "frames",
      outputPath: null,
      outputDurationMs: concatPlan.outputDurationMs,
      degraded: true,
      reason: "ffmpeg_encode_failed",
      encodeError: encoded.stderr.slice(-1000) || "ffmpeg exited with non-zero status"
    };
  }

  const stat = await fs.stat(desiredOutput).catch(() => undefined);
  let gifPath: string | undefined;
  let gifBytes: number | undefined;
  let gifError: string | undefined;

  if (options.requestedFormat !== "gif" && Boolean(options.gif || options.gifPath)) {
    const desiredGif = options.gifPath
      ? path.resolve(options.gifPath)
      : desiredOutput.replace(/\.[^.]+$/, "") + ".gif";
    await fs.mkdir(path.dirname(desiredGif), { recursive: true, mode: 0o700 });
    const gifArgs = buildPresetFfmpegArgs(concatPath, desiredGif, "gif", options.fps, options.qualityPreset);
    const gifRes = await runEnc(probe.binary, gifArgs);
    if (gifRes.ok) {
      const gStat = await fs.stat(desiredGif).catch(() => undefined);
      gifPath = desiredGif;
      gifBytes = gStat?.size;
    } else {
      gifError = gifRes.stderr.slice(-600);
    }
  }

  return {
    ok: true,
    format: options.requestedFormat,
    outputPath: desiredOutput,
    outputDurationMs: concatPlan.outputDurationMs,
    bytes: stat?.size,
    encoder: "ffmpeg",
    ...(options.requestedFormat === "mp4" ? { codec: "h264", pixelFormat: "yuv420p" } : {}),
    ...(gifPath ? { gifPath } : {}),
    ...(gifBytes !== undefined ? { gifBytes } : {}),
    ...(gifError ? { gifError } : {})
  };
}
