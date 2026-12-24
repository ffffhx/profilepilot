import type { ClickFeedbackOptions, ClickFeedbackTransport } from "./click-feedback";
import type { EncodeRunner, FfmpegProbe } from "./record-encode";
import type { RecordQualityPreset } from "./record-quality";
import type { BrowserTabRecorder, RecordFormat, TabRecordStopOptions } from "../native-control/recorder";

export type RecordRunStatus = "completed" | "step_failed" | "cancelled" | "encode_failed";

export interface RecordRunStepOutcome {
  index: number;
  label: string;
  ok: boolean;
  durationMs: number;
  result?: unknown;
  error?: string;
  code?: string;
  clickCoords?: { x: number; y: number };
}

export interface RecordRunCleanupReceipt {
  sessionClosed: boolean;
  overlayCleaned: boolean;
  clickFeedbackCleaned: boolean;
  tempFramesRemoved: boolean;
  tempFramesDir?: string;
  errors: string[];
}

export interface RecordRunRecordingReceipt {
  id?: string;
  format: RecordFormat;
  requestedFormat: RecordFormat;
  qualityPreset: RecordQualityPreset;
  captureFormat: "jpeg" | "png";
  fps: number;
  quality: number;
  maxWidth: number;
  maxHeight: number;
  sourceFrameCount: number;
  droppedFrames: number;
  durationMs: number;
  outputDurationMs: number;
  outputPath: string | null;
  bytes?: number;
  encoder?: string;
  codec?: string;
  pixelFormat?: string;
  gifPath?: string;
  gifBytes?: number;
  gifError?: string;
  degraded?: boolean;
  encodeError?: string;
  reason?: string;
}

export interface RecordRunReceipt {
  ok: boolean;
  status: RecordRunStatus;
  recording: RecordRunRecordingReceipt;
  sourceFrameCount: number;
  durationMs: number;
  outputDurationMs: number;
  outputPath: string | null;
  steps: {
    total: number;
    completed: number;
    passed: number;
    failed: number;
    bail: boolean;
    results: RecordRunStepOutcome[];
  };
  clickFeedback: {
    enabled: boolean;
    clicksTriggered: number;
    cleaned: boolean;
  };
  cleanup: RecordRunCleanupReceipt;
  error?: {
    stage: "start" | "steps" | "cancel" | "encode";
    code: string;
    message: string;
  };
}

export interface RecordRunStep<T = unknown> {
  label: string;
  execute: (ctx: {
    signal?: AbortSignal;
    pulseClick: (x: number, y: number) => Promise<void>;
  }) => Promise<{ ok?: boolean; result?: T; error?: string; code?: string; clickCoords?: { x: number; y: number } } | void>;
}

export interface RecordRunOptions {
  recorder: Pick<BrowserTabRecorder, "start" | "stop" | "status" | "suspend" | "isActive">;
  steps: ReadonlyArray<RecordRunStep>;
  outputPath?: string;
  format?: RecordFormat;
  qualityPreset?: RecordQualityPreset;
  quality?: number;
  crisp?: boolean;
  fps?: number;
  maxWidth?: number;
  maxHeight?: number;
  maxDurationSec?: number;
  tabId?: number;
  cursor?: boolean;
  ripple?: boolean;
  clickFeedback?: boolean;
  clickFeedbackOptions?: ClickFeedbackOptions;
  clickFeedbackTransport?: ClickFeedbackTransport;
  gif?: boolean;
  gifPath?: string;
  bail?: boolean;
  keepTempOnError?: boolean;
  fallbackFrame?: TabRecordStopOptions["fallbackFrame"];
  onSessionClose?: () => Promise<void>;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  encodeRunner?: EncodeRunner;
  ffmpegProbe?: FfmpegProbe;
}
