import { readFileSync } from "node:fs";
import { NativeControlError } from "./errors";

export interface BatchStep {
  op:
    | "open"
    | "wait"
    | "observe"
    | "click"
    | "fill"
    | "press"
    | "scroll"
    | "screenshot"
    | "assert"
    | "route"
    | "network"
    | "eval";
  [key: string]: unknown;
}

export interface BatchPlan {
  steps: BatchStep[];
  bail: boolean;
}

const ALLOWED_BATCH_OPS = new Set([
  "open",
  "wait",
  "observe",
  "click",
  "fill",
  "press",
  "scroll",
  "screenshot",
  "assert",
  "route",
  "network",
  "eval"
]);

function invalidBatch(message: string): never {
  throw new NativeControlError("NATIVE_INVALID_REQUEST", message);
}

function parseYamlScalar(raw: string): unknown {
  const value = raw.trim();
  if (!value) return "";
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    if (value.startsWith('"')) {
      try {
        return JSON.parse(value);
      } catch {
        return value.slice(1, -1);
      }
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if ((value.startsWith("{") && value.endsWith("}")) || (value.startsWith("[") && value.endsWith("]"))) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Minimal, zero-dependency YAML parser for batch step files:
 * supports top-level `bail:` / `steps:` mapping OR top-level `- op: ...` list,
 * nested scalar lists (`text:\n  - foo`), inline JSON objects/arrays, and comments.
 */
export function parseBatchYamlOrJson(rawText: string): unknown {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) invalidBatch("batch 输入为空。");
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch (error) {
      invalidBatch(`batch JSON 语法无效：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const root: Record<string, unknown> = {};
  const steps: Array<Record<string, unknown>> = [];
  let inTopList = false;
  let inStepsSection = false;
  let currentStep: Record<string, unknown> | null = null;
  let currentListKey: string | null = null;
  let currentListIndent = -1;

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const cleaned = stripYamlComment(lines[lineNo]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    const content = cleaned.trim();

    if (currentStep && currentListKey && content.startsWith("- ") && indent > currentListIndent) {
      const existing = currentStep[currentListKey];
      if (!Array.isArray(existing)) currentStep[currentListKey] = [];
      (currentStep[currentListKey] as unknown[]).push(parseYamlScalar(content.slice(2)));
      continue;
    }
    currentListKey = null;
    currentListIndent = -1;

    if (content.startsWith("- ") || content === "-") {
      if (indent === 0) inTopList = true;
      if (!inTopList && !inStepsSection) {
        invalidBatch(`batch YAML 第 ${lineNo + 1} 行格式无效：列表项必须在顶层或 steps: 下。`);
      }
      const afterDash = content.slice(1).trim();
      if (afterDash.startsWith("{") && afterDash.endsWith("}")) {
        const obj = parseYamlScalar(afterDash);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          invalidBatch(`batch YAML 第 ${lineNo + 1} 行步骤必须是对象。`);
        }
        currentStep = obj as Record<string, unknown>;
        steps.push(currentStep);
        continue;
      }
      currentStep = {};
      steps.push(currentStep);
      if (afterDash) {
        const colon = afterDash.indexOf(":");
        if (colon <= 0) invalidBatch(`batch YAML 第 ${lineNo + 1} 行缺少键值分隔符 ':'。`);
        const key = afterDash.slice(0, colon).trim();
        const rest = afterDash.slice(colon + 1).trim();
        if (rest === "") {
          currentStep[key] = [];
          currentListKey = key;
          currentListIndent = indent;
        } else {
          currentStep[key] = parseYamlScalar(rest);
        }
      }
      continue;
    }

    const colon = content.indexOf(":");
    if (colon <= 0) invalidBatch(`batch YAML 第 ${lineNo + 1} 行语法无效：${content}`);
    const key = content.slice(0, colon).trim();
    const rest = content.slice(colon + 1).trim();

    if (indent === 0 && !inTopList) {
      currentStep = null;
      if (key === "steps") {
        inStepsSection = true;
        if (rest) {
          const parsed = parseYamlScalar(rest);
          if (Array.isArray(parsed)) root.steps = parsed;
        }
      } else {
        inStepsSection = false;
        root[key] = parseYamlScalar(rest);
      }
      continue;
    }

    if (!currentStep) invalidBatch(`batch YAML 第 ${lineNo + 1} 行缩进字段缺少所属步骤。`);
    if (rest === "") {
      currentStep[key] = [];
      currentListKey = key;
      currentListIndent = indent;
    } else {
      currentStep[key] = parseYamlScalar(rest);
    }
  }

  if (inTopList) return steps;
  if (!Array.isArray(root.steps) && steps.length) root.steps = steps;
  return root;
}

export function normalizeBatchPlan(input: unknown, bailOverride?: boolean): BatchPlan {
  let rawSteps: unknown;
  let bail = true;
  if (Array.isArray(input)) {
    rawSteps = input;
  } else if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    rawSteps = obj.steps;
    if (typeof obj.bail === "boolean") bail = obj.bail;
    else if (typeof obj.stopOnError === "boolean") bail = obj.stopOnError;
  } else {
    invalidBatch("batch 输入必须是步骤数组或包含 steps 数组的 JSON/YAML 对象。");
  }
  if (typeof bailOverride === "boolean") bail = bailOverride;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 100) {
    invalidBatch("batch 需要 1 到 100 条步骤。");
  }
  const steps: BatchStep[] = rawSteps.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      invalidBatch(`batch 第 ${index + 1} 步必须是对象。`);
    }
    const item = raw as Record<string, unknown>;
    const rawOp = item.op ?? item.action ?? item.cmd ?? item.kind;
    if (typeof rawOp !== "string" || !ALLOWED_BATCH_OPS.has(rawOp)) {
      invalidBatch(
        `batch 第 ${index + 1} 步不支持操作 "${String(rawOp ?? "")}"；支持：${[...ALLOWED_BATCH_OPS].join(", ")}。`
      );
    }
    return { ...item, op: rawOp as BatchStep["op"] };
  });
  return { steps, bail };
}

export function loadBatchPlanFromInput(options: {
  file?: string;
  inline?: string;
  stdin?: boolean;
  positional?: string;
  bail?: boolean;
}): BatchPlan {
  let rawText: string | undefined;
  if (options.file !== undefined) {
    try {
      rawText = readFileSync(options.file, "utf8");
    } catch (error) {
      invalidBatch(`无法读取 batch 文件 ${options.file}：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (options.stdin) {
    try {
      rawText = readFileSync(0, "utf8");
    } catch (error) {
      invalidBatch(`无法读取 batch 标准输入：${error instanceof Error ? error.message : String(error)}`);
    }
  } else if (options.inline !== undefined) {
    rawText = options.inline;
  } else if (options.positional !== undefined) {
    const trimmed = options.positional.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      rawText = trimmed;
    } else {
      try {
        rawText = readFileSync(options.positional, "utf8");
      } catch (error) {
        invalidBatch(`无法读取 batch 文件 ${options.positional}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } else {
    invalidBatch("batch 需要 --file PATH、--steps JSON、--stdin 或位置 JSON/文件路径。");
  }
  const parsed = parseBatchYamlOrJson(rawText);
  return normalizeBatchPlan(parsed, options.bail);
}
