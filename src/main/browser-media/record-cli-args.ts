import { readFileSync } from "node:fs";
import path from "node:path";
import { splitLongFlag } from "../cli-flag-parser";
import { loadBatchPlanFromInput } from "../native-control/batch";
import { splitCommand } from "../browser-engine/arguments";
import type { RecordFormat } from "../native-control/recorder";
import { parseRecordQualityOption, type RecordQualityPreset } from "./record-quality";

export type RecordSubcommand = "start" | "stop" | "status" | "run";

export interface ParsedRecordCliArgs {
  action: RecordSubcommand;
  outputPath?: string;
  format?: RecordFormat;
  fps?: number;
  quality?: number;
  qualityPreset?: RecordQualityPreset;
  maxWidth?: number;
  maxHeight?: number;
  maxDurationSec?: number;
  cursor?: boolean;
  ripple?: boolean;
  clickFeedback?: boolean;
  crisp?: boolean;
  gif?: boolean;
  gifPath?: string;
  // `record run` step input options
  stepsFile?: string;
  stepsInline?: string;
  stepsStdin?: boolean;
  bail?: boolean;
  keepTempOnError?: boolean;
  extraPositionals: string[];
}

export interface ParseRecordCliOptions {
  /** Existing `--output`/`--out` already extracted by an outer CLI parser. */
  initialOutputPath?: string;
  /** Resolve output/gif/steps paths to absolute paths (used by Extension CLI). */
  resolvePaths?: boolean;
  /** Default subcommand when none is passed (`undefined` requires explicit subcommand). */
  defaultAction?: RecordSubcommand;
  /** Custom error thrower matching the caller's error class (NativeControlError or EngineError). */
  onError: (message: string) => never;
}

const VALID_ACTIONS = new Set<RecordSubcommand>(["start", "stop", "status", "run"]);

/**
 * Shared flag parser for `record start|stop|status|run` across both Extension CLI
 * and Gateway Engine. Preserves 100% of existing flags while adding `run`,
 * `--quality hd|standard`, `--quality-preset`, and `--click-feedback/--no-click-feedback`.
 */
export function parseRecordCliArgs(
  rawArgs: readonly string[],
  options: ParseRecordCliOptions
): ParsedRecordCliArgs {
  const { onError, resolvePaths = false } = options;
  const rest = [...rawArgs];
  const maybePath = (val: string) => (resolvePaths ? path.resolve(val) : val);

  const subRaw = rest.length && !rest[0].startsWith("-") ? rest.shift()! : options.defaultAction;
  if (!subRaw || !VALID_ACTIONS.has(subRaw as RecordSubcommand)) {
    onError("record 需要子命令：start、stop、status 或 run。");
  }
  const action = subRaw as RecordSubcommand;

  let outputArg = options.initialOutputPath;
  let positionalOut: string | undefined;
  let format: RecordFormat | undefined;
  let fps: number | undefined;
  let quality: number | undefined;
  let qualityPreset: RecordQualityPreset | undefined;
  let maxWidth: number | undefined;
  let maxHeight: number | undefined;
  let maxDurationSec: number | undefined;
  let cursor: boolean | undefined;
  let ripple: boolean | undefined;
  let clickFeedback: boolean | undefined;
  let crisp: boolean | undefined;
  let gif: boolean | undefined;
  let gifPath: string | undefined;
  let stepsFile: string | undefined;
  let stepsInline: string | undefined;
  let stepsStdin = false;
  let bailFlag = false;
  let continueFlag = false;
  let keepTempOnError = false;
  const extraPositionals: string[] = [];

  while (rest.length) {
    const arg = rest.shift()!;
    const parsed = splitLongFlag(arg);
    if (!parsed) {
      if (arg.startsWith("-")) onError(`未知 record 参数：${arg}。`);
      if (positionalOut === undefined) {
        positionalOut = arg;
      } else if (action === "run") {
        extraPositionals.push(arg);
      } else {
        onError(`未知 record 参数：${arg}。`);
      }
      continue;
    }

    const key = parsed.flag;
    const takeVal = (label = key): string => {
      const val = parsed.hasInlineValue ? parsed.inlineValue : rest.shift();
      if (val === undefined || !val.length) return onError(`${label} 需要参数。`);
      return val;
    };
    const requireBool = () => {
      if (parsed.hasInlineValue) onError(`${key} 不接受参数值。`);
    };

    if (key === "--output" || key === "--out") {
      if (outputArg !== undefined) onError("不要同时指定 --output 和 --out。");
      outputArg = takeVal();
    } else if (key === "--format") {
      format = takeVal() as RecordFormat;
    } else if (key === "--fps") {
      fps = Number(takeVal());
    } else if (key === "--quality") {
      const q = parseRecordQualityOption(takeVal(), onError);
      if (q.qualityPreset !== undefined) qualityPreset = q.qualityPreset;
      if (q.quality !== undefined) quality = q.quality;
    } else if (key === "--quality-preset") {
      const val = takeVal().trim().toLowerCase();
      if (val !== "standard" && val !== "hd") {
        return onError(`--quality-preset 只支持 standard 或 hd，收到：${val}`);
      }
      qualityPreset = val as RecordQualityPreset;
    } else if (key === "--max-width") {
      maxWidth = Number(takeVal());
    } else if (key === "--max-height") {
      maxHeight = Number(takeVal());
    } else if (key === "--max-duration") {
      maxDurationSec = Number(takeVal());
    } else if (key === "--cursor") {
      requireBool();
      if (cursor === false) onError("record 不能同时指定 --cursor 和 --no-cursor。");
      cursor = true;
    } else if (key === "--no-cursor") {
      requireBool();
      if (cursor === true) onError("record 不能同时指定 --cursor 和 --no-cursor。");
      cursor = false;
    } else if (key === "--ripple") {
      requireBool();
      if (ripple === false) onError("record 不能同时指定 --ripple 和 --no-ripple。");
      ripple = true;
    } else if (key === "--no-ripple") {
      requireBool();
      if (ripple === true) onError("record 不能同时指定 --ripple 和 --no-ripple。");
      ripple = false;
    } else if (key === "--click-feedback") {
      requireBool();
      if (clickFeedback === false) onError("record 不能同时指定 --click-feedback 和 --no-click-feedback。");
      clickFeedback = true;
    } else if (key === "--no-click-feedback") {
      requireBool();
      if (clickFeedback === true) onError("record 不能同时指定 --click-feedback 和 --no-click-feedback。");
      clickFeedback = false;
    } else if (key === "--crisp") {
      requireBool();
      crisp = true;
    } else if (key === "--gif") {
      gif = true;
      if (parsed.hasInlineValue) {
        if (!parsed.inlineValue) return onError("--gif 路径不能为空。");
        gifPath = maybePath(parsed.inlineValue);
      } else if (rest.length && !rest[0].startsWith("-")) {
        gifPath = maybePath(rest.shift()!);
      }
    } else if (action === "run" && key === "--file") {
      stepsFile = maybePath(takeVal("--file"));
    } else if (action === "run" && (key === "--steps" || key === "--commands-json")) {
      stepsInline = takeVal(key);
    } else if (action === "run" && key === "--stdin") {
      requireBool();
      stepsStdin = true;
    } else if (action === "run" && key === "--bail") {
      requireBool();
      bailFlag = true;
    } else if (action === "run" && key === "--continue-on-error") {
      requireBool();
      continueFlag = true;
    } else if (action === "run" && key === "--keep-temp-on-error") {
      requireBool();
      keepTempOnError = true;
    } else {
      onError(`未知 record 参数：${arg}。`);
    }
  }

  if (bailFlag && continueFlag) {
    onError("record run 不能同时指定 --bail 和 --continue-on-error。");
  }

  if (outputArg !== undefined && positionalOut !== undefined) {
    if (action === "run") {
      // When --out/--output is already given, a positional arg on `record run` can serve as steps input.
      extraPositionals.unshift(positionalOut);
      positionalOut = undefined;
    } else {
      onError("record 不要同时指定位置输出路径和 --output/--out。");
    }
  }

  const finalOut = outputArg ?? positionalOut;
  return {
    action,
    ...(finalOut !== undefined ? { outputPath: maybePath(finalOut) } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(qualityPreset !== undefined ? { qualityPreset } : {}),
    ...(maxWidth !== undefined ? { maxWidth } : {}),
    ...(maxHeight !== undefined ? { maxHeight } : {}),
    ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(ripple !== undefined ? { ripple } : {}),
    ...(clickFeedback !== undefined ? { clickFeedback } : {}),
    ...(crisp !== undefined ? { crisp } : {}),
    ...(gif !== undefined ? { gif } : {}),
    ...(gifPath !== undefined ? { gifPath } : {}),
    ...(stepsFile !== undefined ? { stepsFile } : {}),
    ...(stepsInline !== undefined ? { stepsInline } : {}),
    ...(stepsStdin ? { stepsStdin: true } : {}),
    ...(bailFlag ? { bail: true } : continueFlag ? { bail: false } : {}),
    ...(keepTempOnError ? { keepTempOnError: true } : {}),
    extraPositionals
  };
}

/**
 * Normalizes Gateway `record run` step input (JSON array of command arrays,
 * `{ steps, bail }` object, `--file`, or positional command strings) into
 * command-token arrays compatible with `BrowserEngine`.
 */
export function parseGatewayRecordSteps(
  parsed: ParsedRecordCliArgs,
  onError: (message: string) => never
): { commands: string[][]; bail: boolean } {
  let rawText: string | undefined;
  let bail = parsed.bail ?? true;
  if (parsed.stepsFile !== undefined) {
    try {
      rawText = readFileSync(parsed.stepsFile, "utf8");
    } catch (error) {
      onError(`无法读取 record run 步骤文件 ${parsed.stepsFile}：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (parsed.stepsInline !== undefined) {
    rawText = parsed.stepsInline;
  } else if (parsed.extraPositionals.length > 0) {
    const commands = parsed.extraPositionals.map((line) => splitCommand(line));
    if (!commands.length || commands.length > 100 || commands.some((c) => !c.length)) {
      onError("record run 需要 1–100 条有效命令步骤。");
    }
    return { commands, bail };
  } else {
    onError("record run 需要通过 --steps、--file、--stdin 或位置命令参数提供步骤。");
  }

  let data: unknown;
  try {
    data = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch (error) {
    onError(`record run 步骤 JSON 无效：${error instanceof Error ? error.message : String(error)}`);
  }

  let rows: unknown;
  if (Array.isArray(data)) {
    rows = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    rows = obj.steps ?? obj.commands;
    if (parsed.bail === undefined && typeof obj.bail === "boolean") bail = obj.bail;
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 100) {
    onError("record run 需要 1–100 条命令步骤。");
  }
  const commands: string[][] = rows.map((row, idx) => {
    if (typeof row === "string") {
      const tokens = splitCommand(row);
      if (!tokens.length) onError(`record run 第 ${idx + 1} 步不能为空。`);
      return tokens;
    }
    if (Array.isArray(row) && row.length > 0 && row.every((token) => typeof token === "string")) {
      return row as string[];
    }
    onError(`record run 第 ${idx + 1} 步必须是命令字符串或字符串数组。`);
  });
  return { commands, bail };
}

/**
 * Applies parsed `record` CLI flags onto Extension `params` (and loads `record run`
 * steps via `loadBatchPlanFromInput`) so `native-control/cli.ts` stays concise.
 */
export function applyExtensionRecordCliArgs(
  args: readonly string[],
  params: Record<string, any>,
  initialOutputPath: string | undefined,
  onError: (message: string) => never
): void {
  const parsed = parseRecordCliArgs(args, {
    initialOutputPath,
    resolvePaths: true,
    defaultAction: typeof params.action === "string" ? (params.action as RecordSubcommand) : undefined,
    onError
  });
  params.action = parsed.action;
  for (const key of [
    "format", "fps", "quality", "qualityPreset", "maxWidth", "maxHeight", "maxDurationSec",
    "cursor", "ripple", "clickFeedback", "crisp", "gif", "gifPath", "outputPath"
  ] as const) {
    if (parsed[key] !== undefined) params[key] = parsed[key];
  }
  if (parsed.keepTempOnError) params.keepTempOnError = true;
  if (parsed.action === "run") {
    if (parsed.extraPositionals.length > 1) {
      onError(`未知 record run 参数：${parsed.extraPositionals.slice(1).join(" ")}。`);
    }
    const sources = [
      parsed.stepsFile !== undefined,
      parsed.stepsInline !== undefined,
      Boolean(parsed.stepsStdin),
      parsed.extraPositionals.length > 0
    ].filter(Boolean).length;
    if (sources > 1) onError("record run 只接受一种步骤输入来源（--file、--steps、--stdin 或位置参数）。");
    if (sources === 1 || !Array.isArray(params.steps)) {
      const plan = loadBatchPlanFromInput({
        file: parsed.stepsFile,
        inline: parsed.stepsInline,
        stdin: parsed.stepsStdin,
        positional: parsed.extraPositionals[0],
        bail: parsed.bail
      });
      params.steps = plan.steps;
      params.bail = plan.bail;
    } else if (parsed.bail !== undefined) {
      params.bail = parsed.bail;
    }
  }
}
