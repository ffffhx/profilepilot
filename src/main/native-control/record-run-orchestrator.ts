import fs from "node:fs/promises";
import path from "node:path";
import { ClickFeedbackController } from "../browser-media/click-feedback";
import { computeConcatPlan, encodeRecordedFrames, readManifestFrames } from "../browser-media/record-encode";
import { resolveRecordQualityConfig } from "../browser-media/record-quality";
import type {
  RecordRunCleanupReceipt,
  RecordRunOptions,
  RecordRunReceipt,
  RecordRunStatus,
  RecordRunStep,
  RecordRunStepOutcome
} from "../browser-media/record-run-types";
import { inferRecordFormat, type RecordFormat, type TabRecordStartOptions } from "./recorder";

export type {
  RecordRunCleanupReceipt,
  RecordRunOptions,
  RecordRunReceipt,
  RecordRunRecordingReceipt,
  RecordRunStatus,
  RecordRunStep,
  RecordRunStepOutcome
} from "../browser-media/record-run-types";

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  const { name, code } = error as { name?: string; code?: string };
  return name === "AbortError" || code === "ABORT_ERR" || code === "RECORD_CANCELLED";
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = Object.assign(new Error("Recording run cancelled"), { name: "AbortError", code: "RECORD_CANCELLED" });
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error("Recording run cancelled"), { name: "AbortError", code: "RECORD_CANCELLED" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener("abort", onAbort); resolve(val); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); }
    );
  });
}

/**
 * Creates an AbortController wired to process SIGINT/SIGTERM for CLI `record run`
 * invocations, returning a dispose callback to cleanly detach signal listeners.
 */
export function bindProcessCancellation(proc: Pick<NodeJS.Process, "on" | "off"> = process): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onSignal = (sig: NodeJS.Signals) => {
    if (!controller.signal.aborted) {
      controller.abort(Object.assign(new Error(`Recording run cancelled by ${sig}`), { name: "AbortError", code: "RECORD_CANCELLED" }));
    }
  };
  proc.on("SIGINT", onSignal);
  proc.on("SIGTERM", onSignal);
  return {
    signal: controller.signal,
    dispose: () => {
      proc.off("SIGINT", onSignal);
      proc.off("SIGTERM", onSignal);
    }
  };
}

/**
 * Orchestrates one-shot `record run` (`start -> steps -> finalize/encode -> cleanup`).
 * Emits structured receipts and guarantees zero orphan sessions, overlays, or temp files
 * across all 4 lifecycle paths: completed, step_failed, cancelled, and encode_failed.
 */
export async function runOrchestratedRecording(options: RecordRunOptions): Promise<RecordRunReceipt> {
  const env = options.env ?? process.env;
  const bail = options.bail !== false;
  const clickFeedbackEnabled = options.clickFeedback !== false;
  const keepTempOnError = options.keepTempOnError === true;
  const requestedFormat = inferRecordFormat(options.outputPath, options.format);
  const resolvedQuality = resolveRecordQualityConfig({
    qualityPreset: options.qualityPreset,
    crisp: options.crisp,
    fps: options.fps,
    quality: options.quality,
    maxWidth: options.maxWidth,
    maxHeight: options.maxHeight
  });

  const clickController =
    clickFeedbackEnabled && options.clickFeedbackTransport
      ? new ClickFeedbackController(options.clickFeedbackTransport, options.clickFeedbackOptions)
      : undefined;

  const cleanup: RecordRunCleanupReceipt = {
    sessionClosed: false,
    overlayCleaned: true,
    clickFeedbackCleaned: true,
    tempFramesRemoved: false,
    errors: []
  };

  const stepResults: RecordRunStepOutcome[] = [];
  let started = false;
  let recordingId: string | undefined;
  let framesDir: string | undefined;
  let status: RecordRunStatus = "completed";
  let runError: RecordRunReceipt["error"] | undefined;
  let outputPath: string | null = null;
  let outputFormat: RecordFormat = requestedFormat;
  let outputDurationMs = 0;
  let durationMs = 0;
  let sourceFrameCount = 0;
  let droppedFrames = 0;
  let outputBytes: number | undefined;
  let encoder: string | undefined;
  let codec: string | undefined;
  let pixelFormat: string | undefined;
  let gifPath: string | undefined;
  let gifBytes: number | undefined;
  let gifError: string | undefined;
  let degraded: boolean | undefined;
  let encodeError: string | undefined;
  let reason: string | undefined;
  let clicksTriggered = 0;
  let cancelled = Boolean(options.signal?.aborted);
  const runStartedAt = Date.now();

  const pulseClick = async (x: number, y: number): Promise<void> => {
    if (!clickFeedbackEnabled) return;
    if (clickController) {
      if (await clickController.pulseAt(x, y)) {
        clicksTriggered = Math.max(clicksTriggered, clickController.stats().clicksTriggered);
      }
    } else if (Number.isFinite(x) && Number.isFinite(y)) {
      clicksTriggered += 1;
    }
  };

  const startOptions: TabRecordStartOptions = {
    format: requestedFormat,
    outputPath: options.outputPath,
    fps: resolvedQuality.fps,
    quality: resolvedQuality.quality,
    maxWidth: resolvedQuality.maxWidth,
    maxHeight: resolvedQuality.maxHeight,
    maxDurationSec: options.maxDurationSec,
    tabId: options.tabId,
    cursor: options.cursor,
    ripple: options.ripple,
    gif: options.gif,
    gifPath: options.gifPath,
    crisp: resolvedQuality.crisp
  };

  try {
    if (cancelled) {
      status = "cancelled";
      runError = { stage: "cancel", code: "RECORD_CANCELLED", message: "Recording run was cancelled before start." };
    } else {
      try {
        const startRes = await options.recorder.start(startOptions);
        started = true;
        recordingId = startRes?.id;
        framesDir = options.recorder.status()?.framesDir;
        if (clickController) await clickController.install();
      } catch (error) {
        status = isAbortError(error, options.signal) ? "cancelled" : "step_failed";
        runError = {
          stage: status === "cancelled" ? "cancel" : "start",
          code: status === "cancelled" ? "RECORD_CANCELLED" : (error as { code?: string })?.code || "RECORD_START_FAILED",
          message: error instanceof Error ? error.message : String(error)
        };
      }
    }

    if (started && !cancelled) {
      for (let i = 0; i < options.steps.length; i++) {
        if (options.signal?.aborted) {
          cancelled = true;
          status = "cancelled";
          runError = { stage: "cancel", code: "RECORD_CANCELLED", message: `Cancelled before step ${i + 1} (${options.steps[i].label}).` };
          break;
        }
        const step = options.steps[i];
        const t0 = Date.now();
        try {
          const outcome = await raceWithAbort(step.execute({ signal: options.signal, pulseClick }), options.signal);
          const stepOk = outcome ? outcome.ok !== false : true;
          if (outcome?.clickCoords) await pulseClick(outcome.clickCoords.x, outcome.clickCoords.y);
          stepResults.push({
            index: i,
            label: step.label,
            ok: stepOk,
            durationMs: Date.now() - t0,
            ...(outcome && "result" in outcome ? { result: outcome.result } : {}),
            ...(outcome?.error ? { error: outcome.error } : {}),
            ...(outcome?.code ? { code: outcome.code } : {}),
            ...(outcome?.clickCoords ? { clickCoords: outcome.clickCoords } : {})
          });
          if (!stepOk) {
            status = "step_failed";
            runError ??= { stage: "steps", code: outcome?.code || "RECORD_STEP_FAILED", message: outcome?.error || `Step ${i + 1} (${step.label}) failed.` };
            if (bail) break;
          }
        } catch (error) {
          const wasCancelled = isAbortError(error, options.signal);
          const msg = error instanceof Error ? error.message : String(error);
          const code = wasCancelled ? "RECORD_CANCELLED" : (error as { code?: string })?.code || "RECORD_STEP_FAILED";
          stepResults.push({ index: i, label: step.label, ok: false, durationMs: Date.now() - t0, code, error: msg });
          if (wasCancelled) {
            cancelled = true;
            status = "cancelled";
            runError = { stage: "cancel", code: "RECORD_CANCELLED", message: msg };
            break;
          }
          status = "step_failed";
          runError ??= { stage: "steps", code, message: msg };
          if (bail) break;
        }
      }
    }

    if (started) {
      let stopResult: any;
      if (cancelled) {
        try {
          stopResult = await options.recorder.stop({ format: "frames" });
          sourceFrameCount = Number(stopResult?.frameCount ?? 0);
          droppedFrames = Number(stopResult?.droppedFrames ?? 0);
          durationMs = Number(stopResult?.durationMs ?? Math.max(0, Date.now() - runStartedAt));
          cleanup.overlayCleaned = stopResult?.overlayCleaned !== false;
          framesDir = stopResult?.framesDir || framesDir;
        } catch (error) {
          cleanup.errors.push(`stop-on-cancel: ${error instanceof Error ? error.message : String(error)}`);
          options.recorder.suspend("cancelled");
        }
      } else {
        try {
          stopResult = await options.recorder.stop({ format: "frames", fallbackFrame: options.fallbackFrame });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          status = "encode_failed";
          encodeError = msg;
          reason = "recorder_stop_failed";
          runError = { stage: "encode", code: "RECORD_ENCODE_FAILED", message: msg };
        }

        if (stopResult) {
          sourceFrameCount = Number(stopResult.frameCount ?? 0);
          droppedFrames = Number(stopResult.droppedFrames ?? 0);
          durationMs = Number(stopResult.durationMs ?? Math.max(0, Date.now() - runStartedAt));
          cleanup.overlayCleaned = stopResult.overlayCleaned !== false;
          framesDir = stopResult.framesDir || framesDir;

          if (requestedFormat === "frames") {
            outputFormat = "frames";
            outputPath = stopResult.path || stopResult.manifestPath || null;
            outputBytes = stopResult.bytes;
            if (stopResult.manifestPath && sourceFrameCount > 0) {
              const frames = await readManifestFrames(stopResult.manifestPath).catch(() => []);
              outputDurationMs = frames.length ? computeConcatPlan(framesDir || path.dirname(stopResult.manifestPath), frames, resolvedQuality.fps).outputDurationMs : durationMs;
            }
          } else if (sourceFrameCount === 0) {
            degraded = true;
            reason = "no_frames_captured";
            encodeError = "No frames were captured during recording.";
            if (status === "completed") {
              status = "encode_failed";
              runError = { stage: "encode", code: "RECORD_NO_FRAMES", message: encodeError };
            }
          } else {
            const encoded = await encodeRecordedFrames({
              manifestPath: stopResult.manifestPath,
              framesDir: framesDir || path.dirname(stopResult.manifestPath),
              recordingId,
              outputPath: options.outputPath,
              requestedFormat,
              fps: resolvedQuality.fps,
              qualityPreset: resolvedQuality.qualityPreset,
              gif: options.gif,
              gifPath: options.gifPath,
              env,
              encodeRunner: options.encodeRunner,
              ffmpegProbe: options.ffmpegProbe
            });
            outputFormat = encoded.format;
            outputPath = encoded.outputPath;
            outputDurationMs = encoded.outputDurationMs;
            outputBytes = encoded.bytes;
            encoder = encoded.encoder;
            codec = encoded.codec;
            pixelFormat = encoded.pixelFormat;
            gifPath = encoded.gifPath;
            gifBytes = encoded.gifBytes;
            gifError = encoded.gifError;
            degraded = encoded.degraded;
            reason = encoded.reason;
            encodeError = encoded.encodeError;
            if (!encoded.ok && status === "completed") {
              status = "encode_failed";
              runError = { stage: "encode", code: "RECORD_ENCODE_FAILED", message: encoded.encodeError || "Encoding failed." };
            }
          }
        }
      }
    }
  } finally {
    if (clickController) {
      const cf = await clickController.cleanup();
      cleanup.clickFeedbackCleaned = cf.cleaned;
      clicksTriggered = Math.max(clicksTriggered, cf.clicksTriggered);
      if (!cf.cleaned) cleanup.errors.push("click-feedback cleanup failed");
    }
    if (options.recorder.isActive()) {
      try {
        options.recorder.suspend(cancelled ? "cancelled" : "cleanup");
      } catch (error) {
        cleanup.errors.push(`recorder-suspend: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (options.onSessionClose) {
      try {
        await options.onSessionClose();
        cleanup.sessionClosed = true;
      } catch (error) {
        cleanup.errors.push(`session-close: ${error instanceof Error ? error.message : String(error)}`);
        cleanup.sessionClosed = false;
      }
    } else {
      cleanup.sessionClosed = !options.recorder.isActive();
    }
    if (framesDir) {
      cleanup.tempFramesDir = framesDir;
      const keepFrames =
        (requestedFormat === "frames" && !cancelled && status !== "encode_failed") ||
        (keepTempOnError && status === "encode_failed");
      if (!keepFrames) {
        try {
          await fs.rm(framesDir, { recursive: true, force: true });
          cleanup.tempFramesRemoved = true;
        } catch (error) {
          cleanup.errors.push(`temp-frames-rm: ${error instanceof Error ? error.message : String(error)}`);
          cleanup.tempFramesRemoved = false;
        }
      }
    } else {
      cleanup.tempFramesRemoved = true;
    }
  }

  const passed = stepResults.filter((s) => s.ok).length;
  const failed = stepResults.filter((s) => !s.ok).length;
  if (!durationMs && started) durationMs = Math.max(0, Date.now() - runStartedAt);

  return {
    ok: status === "completed",
    status,
    recording: {
      ...(recordingId ? { id: recordingId } : {}),
      format: outputFormat,
      requestedFormat,
      qualityPreset: resolvedQuality.qualityPreset,
      captureFormat: resolvedQuality.captureFormat,
      fps: resolvedQuality.fps,
      quality: resolvedQuality.quality,
      maxWidth: resolvedQuality.maxWidth,
      maxHeight: resolvedQuality.maxHeight,
      sourceFrameCount,
      droppedFrames,
      durationMs,
      outputDurationMs,
      outputPath,
      ...(outputBytes !== undefined ? { bytes: outputBytes } : {}),
      ...(encoder ? { encoder } : {}),
      ...(codec ? { codec } : {}),
      ...(pixelFormat ? { pixelFormat } : {}),
      ...(gifPath ? { gifPath } : {}),
      ...(gifBytes !== undefined ? { gifBytes } : {}),
      ...(gifError ? { gifError } : {}),
      ...(degraded !== undefined ? { degraded } : {}),
      ...(encodeError ? { encodeError } : {}),
      ...(reason ? { reason } : {})
    },
    sourceFrameCount,
    durationMs,
    outputDurationMs,
    outputPath,
    steps: { total: options.steps.length, completed: stepResults.length, passed, failed, bail, results: stepResults },
    clickFeedback: { enabled: clickFeedbackEnabled, clicksTriggered, cleaned: cleanup.clickFeedbackCleaned },
    cleanup,
    ...(runError ? { error: runError } : {})
  };
}
