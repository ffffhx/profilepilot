import { spawnSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { NativeControlError } from "./errors";
import {
  buildCursorClickScript,
  buildCursorMoveScript,
  buildCursorOverlayInstallScript,
  buildCursorRemoveScript
} from "../browser-media/cursor-overlay";

export type RecordFormat = "mp4" | "webm" | "gif" | "frames";

export interface TabRecordTransport {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  check(): void;
}

export interface TabRecordStartOptions {
  format?: RecordFormat;
  outputPath?: string;
  fps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxDurationSec?: number;
  tabId?: number;
  /** Inject smooth animated cursor trajectory overlay during recording. */
  cursor?: boolean;
  /** Inject high-contrast click ripple overlay on clicks during recording. */
  ripple?: boolean;
  /** Also export a compact Feishu/Meego-friendly GIF alongside MP4/WebM (or pass explicit path via `gifPath`). */
  gif?: boolean;
  /** Optional explicit destination path for companion GIF output. */
  gifPath?: string;
  /** Enable crisp high-resolution capture defaults (PNG frames, 15fps, 1920x1080). */
  crisp?: boolean;
}

export interface TabRecordStopOptions {
  outputPath?: string;
  format?: RecordFormat;
  gif?: boolean;
  gifPath?: string;
  fallbackFrame?: () => Promise<string | undefined>;
}

interface CapturedFrame {
  file: string;
  timestampMs: number;
  bytes: number;
}

const MAX_FRAMES = 1800;
const MAX_TOTAL_BYTES = 192 * 1024 * 1024;
const ALLOWED_FORMATS = new Set<RecordFormat>(["mp4", "webm", "gif", "frames"]);

export function resolveFfmpegBinary(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PROFILEPILOT_FFMPEG_BIN?.trim();
  if (configured) return configured;
  return "ffmpeg";
}

function ffmpegCandidateBinaries(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.PROFILEPILOT_FFMPEG_BIN?.trim();
  if (configured) return [configured];
  const candidates = ["ffmpeg"];
  if (process.platform === "darwin") {
    for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
      if (existsSync(candidate)) candidates.push(candidate);
    }
  } else if (process.platform === "linux") {
    for (const candidate of ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
      if (existsSync(candidate)) candidates.push(candidate);
    }
  }
  return candidates;
}

export function isFfmpegAvailable(env: NodeJS.ProcessEnv = process.env): { available: boolean; binary: string; version?: string } {
  const candidates = ffmpegCandidateBinaries(env);
  for (const binary of candidates) {
    try {
      const probe = spawnSync(binary, ["-version"], { encoding: "utf8", timeout: 3000, windowsHide: true });
      if (probe.status === 0) {
        const firstLine = String(probe.stdout || "").split(/\r?\n/)[0]?.trim();
        return { available: true, binary, version: firstLine };
      }
    } catch {
      // Try next candidate.
    }
  }
  return { available: false, binary: candidates[0] || "ffmpeg" };
}

export function inferRecordFormat(outputPath?: string, explicitFormat?: string): RecordFormat {
  if (explicitFormat) {
    const normalized = explicitFormat.trim().toLowerCase() as RecordFormat;
    if (!ALLOWED_FORMATS.has(normalized)) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", `record format 只支持 mp4、webm、gif 或 frames，收到：${explicitFormat}`);
    }
    return normalized;
  }
  if (outputPath) {
    const ext = path.extname(outputPath).toLowerCase().replace(/^\./, "");
    if (ext === "mp4" || ext === "webm" || ext === "gif") return ext;
  }
  return "mp4";
}

/**
 * Tab-isolated CDP screencast recorder. Captures crisp, unredacted frames
 * strictly from the target tab's CDP `Page.startScreencast` stream — never
 * captures the OS screen or any other Chrome tab/window.
 */
export class BrowserTabRecorder {
  private active = false;
  private id = "";
  private tabId?: number;
  private format: RecordFormat = "mp4";
  private captureFormat: "jpeg" | "png" = "jpeg";
  private fps = 12;
  private quality = 90;
  private crisp = false;
  private cursorEnabled = false;
  private rippleEnabled = false;
  private companionGif = false;
  private companionGifPath?: string;
  private newDocScriptId?: string;
  private outputPath?: string;
  private framesDir = "";
  private startedAtMs = 0;
  private frames: CapturedFrame[] = [];
  private totalBytes = 0;
  private droppedFrames = 0;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private maxDurationTimer?: NodeJS.Timeout;
  private stopReason?: string;

  constructor(
    private readonly transport: TabRecordTransport,
    private readonly artifactDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {}

  isActive(): boolean {
    return this.active;
  }

  hasPointerOverlay(): boolean {
    return this.active && (this.cursorEnabled || this.rippleEnabled);
  }

  overlaySettings(): { cursor: boolean; ripple: boolean } {
    return { cursor: this.cursorEnabled, ripple: this.rippleEnabled };
  }

  status() {
    const ffmpeg = isFfmpegAvailable(this.env);
    return {
      active: this.active,
      ...(this.id ? { id: this.id } : {}),
      ...(this.tabId !== undefined ? { tabId: this.tabId } : {}),
      format: this.format,
      captureFormat: this.captureFormat,
      fps: this.fps,
      quality: this.quality,
      crisp: this.crisp,
      cursor: this.cursorEnabled,
      ripple: this.rippleEnabled,
      gif: this.companionGif || this.format === "gif",
      ...(this.companionGifPath ? { gifPath: this.companionGifPath } : {}),
      frameCount: this.frames.length,
      droppedFrames: this.droppedFrames,
      bytes: this.totalBytes,
      durationMs: this.startedAtMs ? Math.max(0, Date.now() - this.startedAtMs) : 0,
      ...(this.outputPath ? { outputPath: this.outputPath } : {}),
      ...(this.framesDir ? { framesDir: this.framesDir } : {}),
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      tabIsolated: true,
      unredacted: true,
      ffmpegAvailable: ffmpeg.available
    };
  }

  async start(options: TabRecordStartOptions = {}) {
    this.transport.check();
    if (this.active) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "当前会话已在录制中，请先 record stop 后再开始新录制。");
    }
    const format = inferRecordFormat(options.outputPath, options.format);
    const crisp = options.crisp === true;
    const fps = options.fps ?? (crisp ? 15 : 12);
    const quality = options.quality ?? (crisp ? 95 : 90);
    const maxWidth = options.maxWidth ?? (crisp ? 1920 : 1440);
    const maxHeight = options.maxHeight ?? (crisp ? 1080 : 900);
    const maxDurationSec = options.maxDurationSec ?? 120;
    const cursorEnabled = options.cursor === true;
    const rippleEnabled = options.ripple === true;
    const companionGif = Boolean(options.gif || options.gifPath);
    const companionGifPath = options.gifPath ? path.resolve(options.gifPath) : undefined;
    const captureFormat: "jpeg" | "png" = crisp ? "png" : "jpeg";

    if (!Number.isFinite(fps) || fps < 1 || fps > 30) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "record fps 必须在 1–30 之间。");
    }
    if (!Number.isSafeInteger(quality) || quality < 10 || quality > 100) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "record quality 必须在 10–100 之间。");
    }
    if (!Number.isSafeInteger(maxWidth) || maxWidth < 160 || maxWidth > 3840) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "record maxWidth 必须在 160–3840 之间。");
    }
    if (!Number.isSafeInteger(maxHeight) || maxHeight < 120 || maxHeight > 2160) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "record maxHeight 必须在 120–2160 之间。");
    }
    if (!Number.isFinite(maxDurationSec) || maxDurationSec < 1 || maxDurationSec > 600) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "record maxDurationSec 必须在 1–600 秒之间。");
    }

    const id = `rec-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const framesDir = path.join(this.artifactDir, "recordings", id);
    await fs.mkdir(framesDir, { recursive: true, mode: 0o700 });

    let installedScriptId: string | undefined;
    let overlayInjected = false;
    try {
      await this.transport.send("Page.enable", {});

      if (cursorEnabled || rippleEnabled) {
        const installScript = buildCursorOverlayInstallScript({ cursor: cursorEnabled, ripple: rippleEnabled });
        try {
          const added = await this.transport.send("Page.addScriptToEvaluateOnNewDocument", { source: installScript });
          if (typeof added?.identifier === "string") installedScriptId = added.identifier;
        } catch {
          // Non-fatal on restricted targets; still inject into the active document.
        }
        await this.transport.send("Runtime.evaluate", { expression: installScript, returnByValue: true });
        overlayInjected = true;
      }

      const everyNthFrame = Math.max(1, Math.round(60 / fps));
      await this.transport.send("Page.startScreencast", {
        format: captureFormat,
        ...(captureFormat === "jpeg" ? { quality } : {}),
        maxWidth,
        maxHeight,
        everyNthFrame
      });
    } catch (error) {
      // Guarantee clean page & filesystem teardown if start fails midway.
      if (installedScriptId) {
        await this.transport.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: installedScriptId }).catch(() => {});
      }
      if (overlayInjected) {
        await this.transport.send("Runtime.evaluate", { expression: buildCursorRemoveScript(), returnByValue: true }).catch(() => {});
      }
      await fs.rm(framesDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    this.active = true;
    this.id = id;
    this.tabId = options.tabId;
    this.format = format;
    this.captureFormat = captureFormat;
    this.fps = fps;
    this.quality = quality;
    this.crisp = crisp;
    this.cursorEnabled = cursorEnabled;
    this.rippleEnabled = rippleEnabled;
    this.companionGif = companionGif;
    this.companionGifPath = companionGifPath;
    this.newDocScriptId = installedScriptId;
    this.outputPath = options.outputPath ? path.resolve(options.outputPath) : undefined;
    this.framesDir = framesDir;
    this.startedAtMs = Date.now();
    this.frames = [];
    this.totalBytes = 0;
    this.droppedFrames = 0;
    this.stopReason = undefined;
    this.clearTimer();
    this.maxDurationTimer = setTimeout(() => {
      if (this.active) {
        this.stopReason = "max-duration-reached";
        void this.stopScreencastAndOverlayBestEffort();
      }
    }, maxDurationSec * 1000);
    this.maxDurationTimer.unref?.();

    const ffmpeg = isFfmpegAvailable(this.env);
    return {
      recording: true,
      id,
      tabId: this.tabId,
      tabIsolated: true,
      unredacted: true,
      format,
      captureFormat,
      fps,
      quality,
      crisp,
      cursor: cursorEnabled,
      ripple: rippleEnabled,
      gif: companionGif || format === "gif",
      ...(companionGifPath ? { gifPath: companionGifPath } : {}),
      maxWidth,
      maxHeight,
      maxDurationSec,
      startedAt: new Date(this.startedAtMs).toISOString(),
      ...(this.outputPath ? { outputPath: this.outputPath } : {}),
      ffmpegAvailable: ffmpeg.available,
      ...(!ffmpeg.available && format !== "frames"
        ? {
            warning:
              "未检测到 ffmpeg；停止录制时将保留目标标签页帧序列与 manifest.json，安装 ffmpeg 后可自动封装为 mp4/webm/gif。"
          }
        : {})
    };
  }

  /**
   * Smoothly glide the injected recording cursor to `(x, y)` before a pointer
   * move/hover/focus action. Best-effort: never throws to interrupt page actions.
   */
  async animatePointerTo(x: number, y: number, durationMs = 220): Promise<void> {
    if (!this.active || !this.cursorEnabled) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    try {
      this.transport.check();
      await this.transport.send("Runtime.evaluate", {
        expression: buildCursorMoveScript(x, y, durationMs),
        awaitPromise: true,
        returnByValue: true
      });
    } catch {
      // Best-effort visual indicator only.
    }
  }

  /**
   * Smoothly glide cursor to `(x, y)` and trigger a high-contrast click ripple
   * so both the trajectory and click target are clearly visible in the video/GIF.
   */
  async animateClickAt(x: number, y: number, moveDurationMs = 240): Promise<void> {
    if (!this.active || (!this.cursorEnabled && !this.rippleEnabled)) return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    try {
      this.transport.check();
      await this.transport.send("Runtime.evaluate", {
        expression: buildCursorClickScript(x, y, moveDurationMs),
        awaitPromise: true,
        returnByValue: true
      });
    } catch {
      // Best-effort visual indicator only.
    }
  }

  onCdpEvent(method: string, params: any): void {
    if (!this.active || method !== "Page.screencastFrame" || !params) return;
    const ackId = params.sessionId;
    const data = typeof params.data === "string" ? params.data : "";
    const tsMs =
      typeof params.metadata?.timestamp === "number" && Number.isFinite(params.metadata.timestamp)
        ? Math.round(params.metadata.timestamp * 1000)
        : Date.now();
    if (ackId !== undefined) {
      void this.transport.send("Page.screencastFrameAck", { sessionId: ackId }).catch(() => {});
    }
    if (!data) return;
    const buf = Buffer.from(data, "base64");
    if (this.frames.length >= MAX_FRAMES || this.totalBytes + buf.length > MAX_TOTAL_BYTES) {
      this.droppedFrames++;
      return;
    }
    const index = this.frames.length + 1;
    const ext = this.captureFormat === "png" ? "png" : "jpg";
    const file = path.join(this.framesDir, `frame-${String(index).padStart(5, "0")}.${ext}`);
    this.frames.push({ file, timestampMs: tsMs, bytes: buf.length });
    this.totalBytes += buf.length;
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(() => fs.writeFile(file, buf, { mode: 0o600 }))
      .catch(() => {});
  }

  suspend(reason: string): void {
    if (!this.active && !this.newDocScriptId && !this.cursorEnabled && !this.rippleEnabled) return;
    if (this.active) {
      this.stopReason = reason;
      this.active = false;
    }
    this.clearTimer();
    void this.stopScreencastAndOverlayBestEffort();
  }

  private clearTimer(): void {
    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = undefined;
    }
  }

  private async cleanupOverlayBestEffort(): Promise<boolean> {
    const scriptId = this.newDocScriptId;
    this.newDocScriptId = undefined;
    const hadOverlay = this.cursorEnabled || this.rippleEnabled || Boolean(scriptId);
    if (!hadOverlay) return true;
    try {
      this.transport.check();
      if (scriptId) {
        await this.transport.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptId }).catch(() => {});
      }
      await this.transport.send("Runtime.evaluate", { expression: buildCursorRemoveScript(), returnByValue: true });
      return true;
    } catch {
      return false;
    }
  }

  private async stopScreencastBestEffort(): Promise<void> {
    try {
      this.transport.check();
      await this.transport.send("Page.stopScreencast", {});
    } catch {
      // Session may already be detached or handed off.
    }
  }

  private async stopScreencastAndOverlayBestEffort(): Promise<boolean> {
    await this.stopScreencastBestEffort();
    return this.cleanupOverlayBestEffort();
  }

  async stop(options: TabRecordStopOptions = {}) {
    if (!this.id) {
      throw new NativeControlError("NATIVE_INVALID_REQUEST", "当前会话没有进行中的录制；请先运行 record start。");
    }
    const wasActive = this.active;
    this.active = false;
    this.clearTimer();
    let overlayCleaned = true;
    try {
      if (wasActive) {
        await this.stopScreencastBestEffort();
      }
    } finally {
      overlayCleaned = await this.cleanupOverlayBestEffort();
    }
    await this.writeQueue.catch(() => {});

    // On static or background-throttled tabs Chrome screencast may emit 0 frames
    // or lag behind the final state; capture one safe tab frame so the final UI
    // state is always visible at the end of the recording.
    const lastFrameTs = this.frames.length > 0 ? this.frames[this.frames.length - 1].timestampMs : 0;
    const needsFinalFrame = this.frames.length === 0 || (Date.now() - lastFrameTs > 350);
    if (needsFinalFrame && options.fallbackFrame) {
      try {
        const base64 = await options.fallbackFrame();
        if (base64) {
          const buf = Buffer.from(base64, "base64");
          const isPng = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
          const nextIndex = this.frames.length + 1;
          const file = path.join(this.framesDir, `frame-${String(nextIndex).padStart(5, "0")}.${isPng ? "png" : "jpg"}`);
          await fs.writeFile(file, buf, { mode: 0o600 });
          this.frames.push({ file, timestampMs: Date.now(), bytes: buf.length });
          this.totalBytes += buf.length;
        }
      } catch {
        // Fallback capture is optional; still complete cleanly.
      }
    }

    const durationMs = Math.max(0, Date.now() - this.startedAtMs);
    const targetFormat = inferRecordFormat(options.outputPath || this.outputPath, options.format || this.format);
    const desiredOutput = options.outputPath
      ? path.resolve(options.outputPath)
      : this.outputPath
        ? this.outputPath
        : path.join(this.artifactDir, "recordings", `${this.id}.${targetFormat === "frames" ? "json" : targetFormat}`);
    const wantCompanionGif = targetFormat !== "gif" && targetFormat !== "frames" && Boolean(options.gif || options.gifPath || this.companionGif || this.companionGifPath);
    const desiredGifPath = wantCompanionGif
      ? (options.gifPath
          ? path.resolve(options.gifPath)
          : this.companionGifPath
            ? this.companionGifPath
            : desiredOutput.replace(/\.[^.]+$/, "") + ".gif")
      : undefined;

    const manifestPath = path.join(this.framesDir, "manifest.json");
    const manifest = {
      id: this.id,
      tabId: this.tabId,
      tabIsolated: true,
      unredacted: true,
      format: targetFormat,
      captureFormat: this.captureFormat,
      fps: this.fps,
      cursor: this.cursorEnabled,
      ripple: this.rippleEnabled,
      startedAt: new Date(this.startedAtMs).toISOString(),
      stoppedAt: new Date().toISOString(),
      durationMs,
      frameCount: this.frames.length,
      droppedFrames: this.droppedFrames,
      stopReason: this.stopReason,
      frames: this.frames.map((f, idx) => ({
        index: idx + 1,
        file: path.basename(f.file),
        timestampMs: f.timestampMs,
        bytes: f.bytes
      }))
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const baseResult = {
      recording: false,
      id: this.id,
      tabId: this.tabId,
      tabIsolated: true,
      unredacted: true,
      cursor: this.cursorEnabled,
      ripple: this.rippleEnabled,
      overlayCleaned,
      frameCount: this.frames.length,
      droppedFrames: this.droppedFrames,
      durationMs,
      ...(this.stopReason ? { stopReason: this.stopReason } : {})
    };

    if (this.frames.length === 0) {
      return {
        ...baseResult,
        format: targetFormat,
        degraded: true,
        reason: "no_frames_captured",
        framesDir: this.framesDir,
        manifestPath
      };
    }

    if (targetFormat === "frames") {
      return {
        ...baseResult,
        format: "frames",
        path: manifestPath,
        framesDir: this.framesDir,
        manifestPath,
        bytes: this.totalBytes
      };
    }

    const ffmpeg = isFfmpegAvailable(this.env);
    if (!ffmpeg.available) {
      return {
        ...baseResult,
        format: "frames",
        requestedFormat: targetFormat,
        degraded: true,
        reason: "ffmpeg_not_found",
        installHint:
          process.platform === "darwin"
            ? "未安装 ffmpeg，已保留目标标签页原始帧序列。安装命令：brew install ffmpeg（或设置 PROFILEPILOT_FFMPEG_BIN）"
            : process.platform === "win32"
              ? "未安装 ffmpeg，已保留目标标签页原始帧序列。安装命令：winget install Gyan.FFmpeg（或设置 PROFILEPILOT_FFMPEG_BIN）"
              : "未安装 ffmpeg，已保留目标标签页原始帧序列。请通过系统包管理器安装 ffmpeg（或设置 PROFILEPILOT_FFMPEG_BIN）。",
        framesDir: this.framesDir,
        manifestPath,
        bytes: this.totalBytes
      };
    }

    const concatPath = path.join(this.framesDir, "frames.ffconcat");
    const lines: string[] = ["ffconcat version 1.0"];
    const defaultStepSec = 1 / Math.max(1, this.fps);
    for (let i = 0; i < this.frames.length; i++) {
      const f = this.frames[i];
      const next = this.frames[i + 1];
      const deltaSec = next ? Math.max(0.03, Math.min(5, (next.timestampMs - f.timestampMs) / 1000)) : defaultStepSec;
      const escaped = f.file.replace(/'/g, "'\\''");
      lines.push(`file '${escaped}'`);
      lines.push(`duration ${deltaSec.toFixed(3)}`);
    }
    const lastEscaped = this.frames[this.frames.length - 1].file.replace(/'/g, "'\\''");
    lines.push(`file '${lastEscaped}'`);
    await fs.writeFile(concatPath, lines.join("\n") + "\n", { mode: 0o600 });

    await fs.mkdir(path.dirname(desiredOutput), { recursive: true, mode: 0o700 });
    const args = buildFfmpegArgs(concatPath, desiredOutput, targetFormat, this.fps);
    const encoded = await runFfmpeg(ffmpeg.binary, args);
    if (!encoded.ok) {
      return {
        ...baseResult,
        format: "frames",
        requestedFormat: targetFormat,
        degraded: true,
        reason: "ffmpeg_encode_failed",
        encodeError: encoded.stderr.slice(-1000),
        framesDir: this.framesDir,
        manifestPath,
        bytes: this.totalBytes
      };
    }

    let gifResult: { gifPath?: string; gifBytes?: number; gifError?: string } = {};
    if (desiredGifPath) {
      await fs.mkdir(path.dirname(desiredGifPath), { recursive: true, mode: 0o700 });
      const gifArgs = buildFfmpegArgs(concatPath, desiredGifPath, "gif", this.fps);
      const gifEncoded = await runFfmpeg(ffmpeg.binary, gifArgs);
      if (gifEncoded.ok) {
        const gifStat = await fs.stat(desiredGifPath);
        gifResult = { gifPath: desiredGifPath, gifBytes: gifStat.size };
      } else {
        gifResult = { gifError: gifEncoded.stderr.slice(-600) };
      }
    }

    const stat = await fs.stat(desiredOutput);
    await fs.rm(this.framesDir, { recursive: true, force: true }).catch(() => {});
    return {
      ...baseResult,
      format: targetFormat,
      path: desiredOutput,
      bytes: stat.size,
      encoder: "ffmpeg",
      ...(targetFormat === "mp4" ? { codec: "h264", pixelFormat: "yuv420p" } : {}),
      ...gifResult
    };
  }
}

export function buildFfmpegArgs(concatPath: string, outputPath: string, format: Exclude<RecordFormat, "frames">, fps: number): string[] {
  const base = ["-y", "-f", "concat", "-safe", "0", "-i", concatPath];
  if (format === "mp4") {
    return [
      ...base,
      "-vf",
      `fps=${Math.max(1, Math.min(30, Math.round(fps)))},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "18",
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
      `fps=${Math.max(1, Math.min(30, Math.round(fps)))},scale=trunc(iw/2)*2:trunc(ih/2)*2`,
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "0",
      "-crf",
      "28",
      outputPath
    ];
  }
  // Compact Feishu/Meego-friendly GIF: capped width 960px, two-pass diff palette.
  const gifFps = Math.max(1, Math.min(12, Math.round(fps)));
  return [
    ...base,
    "-vf",
    `fps=${gifFps},scale='min(960,trunc(iw/2)*2)':-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`,
    outputPath
  ];
}

function runFfmpeg(binary: string, args: string[]): Promise<{ ok: boolean; stderr: string }> {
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
