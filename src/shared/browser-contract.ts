export const BROWSER_CONTRACT_VERSION = 1;
export const COMMON_BROWSER_ACTIONS = ["click", "hover", "fill", "select", "check", "uncheck", "press", "scroll", "upload"] as const;
export interface CommonBrowserAction {
  kind: typeof COMMON_BROWSER_ACTIONS[number]; version: string; ref?: string; value?: string; files?: string[]; delta?: boolean;
}
export function parseCommonBrowserAction(value: unknown): CommonBrowserAction {
  const p = value as CommonBrowserAction & { diff?: unknown };
  const invalid = (message: string): never => { throw Object.assign(new Error(message), { code: "BROWSER_INVALID_ARGUMENTS" }); };
  if (!p || typeof p !== "object" || Array.isArray(p)) invalid("action 参数必须是 JSON 对象。");
  if (!(COMMON_BROWSER_ACTIONS as readonly string[]).includes(p.kind)) invalid(`action.kind 必须为 ${COMMON_BROWSER_ACTIONS.join("、")}。`);
  if (typeof p.version !== "string" || !p.version || p.version.length > 200) invalid("action 需要最近 observe 或动作返回的 observation.version；不要从失败结果提取引用。");
  if (p.ref !== undefined && (typeof p.ref !== "string" || !/^@?(?:e\d+|f\d+e\d+)$/.test(p.ref))) invalid("ref 必须是本次 observe 返回的元素引用。");
  if (!["press", "scroll"].includes(p.kind) && !p.ref) invalid(`${p.kind} 需要 ref。`);
  if (["fill", "select", "press"].includes(p.kind) && typeof p.value !== "string") invalid(`${p.kind} 需要字符串 value（fill 允许空字符串）。`);
  if (p.kind === "scroll" && p.value !== undefined && !["up", "down", "left", "right"].includes(p.value)) invalid("scroll.value 必须为 up/down/left/right。");
  if (p.kind === "upload" && (!Array.isArray(p.files) || !p.files.length || p.files.length > 64 || p.files.some(f => typeof f !== "string" || !f || f.includes("\0")))) invalid("upload 需要 1–64 个明确选择的本地绝对文件路径 files。");
  if (p.delta !== undefined && typeof p.delta !== "boolean") invalid("action.delta 必须是布尔值。");
  if (p.diff !== undefined && typeof p.diff !== "boolean") invalid("action.diff 必须是布尔值。");
  if (typeof p.delta === "boolean" && typeof p.diff === "boolean" && p.delta !== p.diff) invalid("action 不能同时传入不一致的 delta 与 diff。");
  const delta = p.delta ?? (typeof p.diff === "boolean" ? p.diff : undefined);
  return {
    kind: p.kind,
    version: p.version,
    ...(p.ref !== undefined ? { ref: p.ref } : {}),
    ...(p.value !== undefined ? { value: p.value } : {}),
    ...(p.files ? { files: [...p.files] } : {}),
    ...(delta !== undefined ? { delta } : {})
  };
}

export const browserContract = {
  version: BROWSER_CONTRACT_VERSION,
  operations: {
    observe: {
      result: ["version", "at", "url", "snapshot", "fast.candidates", "availability"],
      input: {
        screenshot: "boolean (optional)",
        delta: "boolean (optional; alias: diff, return unchanged or bounded added/changed/removed hunks against prior observationVersion)",
        root: "string (optional; CSS selector or @ref to scope observation to a modal/dialog/form/container subtree)"
      },
      output: "--output PNG_PATH (optional)"
    },
    action: { required: ["kind", "version"], kinds: COMMON_BROWSER_ACTIONS, parameters: { ref: "observation element reference", value: "text/value/key/direction", files: "absolute paths for upload", delta: "optional boolean (alias: diff) to return post-action delta observation" },
      result: ["actionOutcome", "observationStatus", "observation", "observationError", "nextStep"] },
    screenshot: { result: ["path or image data", "capturedAt"], coordinateObservation: false }
  },
  rules: { input: "UTF-8 JSON via --params-file/--params-stdin/--params", consumeVersionAfterAction: true, automaticReplay: false, automaticResume: false },
  examples: [
    { kind: "fill", version: "FROM_OBSERVE", ref: "e1", value: "中文文本" },
    { kind: "upload", version: "FROM_OBSERVE", ref: "e2", files: ["ABSOLUTE_FILE_PATH"] }
  ]
} as const;
export const commonBrowserHelp = `Common contract v${BROWSER_CONTRACT_VERSION} (extension / Gateway / Electron):
  capabilities | schema [COMMAND]          Local command/capability contract
  COMMAND --help | help COMMAND            Help for the selected connection
  observe [--delta|--diff] [--root CSS|@ref] [--output PATH]
                                           JSON DOM, version, refs, disambiguation hints and availability
  action [--delta|--diff] --params-file ACTION.json
                                           ${COMMON_BROWSER_ACTIONS.join(" | ")}
  act [--delta|--diff] --params-file ACT.json
                                           Observation-version & visibility gated action (bounded single non-execution relocate)
  action --params-stdin                     UTF-8 JSON; no shell escaping of values
Every action carries the current observation version. Successful actions wait 500ms
and return a fresh observation/version/refs. Use it for the next action.
If observationStatus is unavailable, check control or observe; never replay input.
actionOutcome=completed acknowledges input, not the site's business result.
PowerShell legacy commands must quote refs, e.g. click '@e3'; prefer JSON files.
Native CDP and existing route-specific commands remain available.
`;
