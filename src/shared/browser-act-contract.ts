import { COMMON_BROWSER_ACTIONS } from "./browser-contract";

export type BrowserActKind = typeof COMMON_BROWSER_ACTIONS[number];

export interface BrowserActTargetHint {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  href?: string;
  inputType?: string;
}

export interface BrowserActInput {
  kind: BrowserActKind;
  observationVersion: string;
  snapshotGeneration?: number;
  ref?: string;
  value?: string;
  files?: string[];
  requireVisible: boolean;
  relocate: boolean;
  target?: BrowserActTargetHint;
  delta?: boolean;
}

export type BrowserActRelocationReason = "not-visible" | "element-not-found" | "stale-ref";

export interface BrowserActMetadata {
  observationVersion: string;
  snapshotGeneration: number;
  visibilityChecked: boolean;
  relocated: boolean;
  relocationCount: number;
  relocationReason?: BrowserActRelocationReason;
  previousRef?: string;
  resolvedRef?: string;
  previousObservationVersion?: string;
}

const TARGET_HINT_KEYS = ["role", "name", "label", "text", "href", "inputType"] as const;

function parseTargetHint(
  raw: unknown,
  invalid: (message: string) => never
): BrowserActTargetHint | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    invalid("act.target 必须是包含语义定位提示（role/name/label/text/href/inputType）的 JSON 对象。");
  }
  const source = raw as Record<string, unknown>;
  const hint: BrowserActTargetHint = {};
  for (const key of Object.keys(source)) {
    if (!(TARGET_HINT_KEYS as readonly string[]).includes(key)) {
      invalid(`act.target 包含不支持的字段：${key}。`);
    }
    const val = source[key];
    if (val === undefined) continue;
    if (typeof val !== "string" || !val.trim() || val.length > 500) {
      invalid(`act.target.${key} 必须是非空字符串（不超过 500 字符）。`);
    }
    hint[key as keyof BrowserActTargetHint] = val.trim();
  }
  return Object.keys(hint).length > 0 ? hint : undefined;
}

export function parseBrowserActInput(
  value: unknown,
  errorCode = "BROWSER_INVALID_ARGUMENTS"
): BrowserActInput {
  const invalid = (message: string): never => {
    throw Object.assign(new Error(message), { code: errorCode });
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid("act 参数必须是 JSON 对象。");
  }
  const p = value as Record<string, unknown>;
  if (typeof p.kind !== "string" || !(COMMON_BROWSER_ACTIONS as readonly string[]).includes(p.kind)) {
    invalid(`act.kind 必须为 ${COMMON_BROWSER_ACTIONS.join("、")}。`);
  }
  const kind = p.kind as BrowserActKind;

  const rawObsVer = p.observationVersion;
  const rawLegacyVer = p.version;
  if (rawObsVer !== undefined && (typeof rawObsVer !== "string" || !rawObsVer.trim() || rawObsVer.length > 200)) {
    invalid("act.observationVersion 必须是来自最近 observe/snapshot 的非空字符串。");
  }
  if (rawLegacyVer !== undefined && (typeof rawLegacyVer !== "string" || !rawLegacyVer.trim() || rawLegacyVer.length > 200)) {
    invalid("act.version 必须是来自最近 observe/snapshot 的非空字符串。");
  }
  if (typeof rawObsVer === "string" && typeof rawLegacyVer === "string" && rawObsVer !== rawLegacyVer) {
    invalid("act 不能同时传入不一致的 observationVersion 与 version。");
  }
  const observationVersion = rawObsVer ?? rawLegacyVer;
  if (typeof observationVersion !== "string" || !observationVersion) {
    return invalid("act 需要最近 observe/snapshot 返回的 observationVersion；不要从失败结果提取引用。");
  }

  const rawSnapGen = p.snapshotGeneration;
  const rawGen = p.generation;
  const parseGen = (v: unknown, label: string): number | undefined => {
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) {
      return invalid(`act.${label} 必须是正整数。`);
    }
    return v;
  };
  const snapGen = parseGen(rawSnapGen, "snapshotGeneration");
  const gen = parseGen(rawGen, "generation");
  if (snapGen !== undefined && gen !== undefined && snapGen !== gen) {
    invalid("act 不能同时传入不一致的 snapshotGeneration 与 generation。");
  }
  const snapshotGeneration = snapGen ?? gen;

  if (p.ref !== undefined && (typeof p.ref !== "string" || !/^@?(?:e\d+|f\d+e\d+)$/.test(p.ref))) {
    invalid("act.ref 必须是本次 observe/snapshot 返回的元素引用。");
  }
  const ref = p.ref as string | undefined;
  if (!["press", "scroll"].includes(kind) && !ref) {
    invalid(`${kind} 需要 ref。`);
  }

  if (["fill", "select", "press"].includes(kind) && typeof p.value !== "string") {
    invalid(`${kind} 需要字符串 value（fill 允许空字符串）。`);
  }
  if (p.value !== undefined && typeof p.value !== "string") {
    invalid("act.value 必须是字符串。");
  }
  const val = p.value as string | undefined;
  if (kind === "scroll" && val !== undefined && !["up", "down", "left", "right"].includes(val)) {
    invalid("scroll.value 必须为 up/down/left/right。");
  }

  if (
    kind === "upload" &&
    (
      !Array.isArray(p.files) ||
      !p.files.length ||
      p.files.length > 64 ||
      p.files.some((f) => typeof f !== "string" || !f || f.includes("\0"))
    )
  ) {
    invalid("upload 需要 1–64 个明确选择的本地绝对文件路径 files。");
  }
  const files = kind === "upload" ? [...(p.files as string[])] : undefined;

  if (p.requireVisible !== undefined && typeof p.requireVisible !== "boolean") {
    invalid("act.requireVisible 必须是布尔值。");
  }
  if (p.relocate !== undefined && typeof p.relocate !== "boolean") {
    invalid("act.relocate 必须是布尔值。");
  }
  if (p.delta !== undefined && typeof p.delta !== "boolean") {
    invalid("act.delta 必须是布尔值。");
  }
  if (p.diff !== undefined && typeof p.diff !== "boolean") {
    invalid("act.diff 必须是布尔值。");
  }
  if (typeof p.delta === "boolean" && typeof p.diff === "boolean" && p.delta !== p.diff) {
    invalid("act 不能同时传入不一致的 delta 与 diff。");
  }
  const delta = typeof p.delta === "boolean" ? p.delta : typeof p.diff === "boolean" ? p.diff : undefined;
  const requireVisible = p.requireVisible !== undefined ? (p.requireVisible as boolean) : kind !== "upload";
  const relocate = p.relocate !== undefined ? (p.relocate as boolean) : true;
  const target = parseTargetHint(p.target, invalid);

  return {
    kind,
    observationVersion,
    ...(snapshotGeneration !== undefined ? { snapshotGeneration } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(val !== undefined ? { value: val } : {}),
    ...(files ? { files } : {}),
    requireVisible,
    relocate,
    ...(target ? { target } : {}),
    ...(delta !== undefined ? { delta } : {})
  };
}

export const browserActOperationContract = {
  required: ["kind", "observationVersion"],
  kinds: COMMON_BROWSER_ACTIONS,
  parameters: {
    observationVersion: "observation/snapshot version (alias: version)",
    snapshotGeneration: "optional positive snapshot generation",
    ref: "observation element reference",
    value: "text/value/key/direction",
    files: "absolute paths for upload",
    requireVisible: "boolean (default true except upload)",
    relocate: "boolean (default true; max 1 non-execution relocate)",
    target: "optional {role,name,label,text,href,inputType}",
    delta: "optional boolean (alias: diff) to return post-action delta observation"
  },
  result: ["actionOutcome", "observationVersion", "snapshotGeneration", "visibilityChecked", "relocated", "relocationCount", "observationStatus", "observation", "nextStep"]
} as const;
