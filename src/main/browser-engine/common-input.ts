import { readFileSync } from "node:fs";
import path from "node:path";
import { EngineError } from "./arguments";
import { parseCommonBrowserAction } from "../../shared/browser-contract";
import { parseBrowserActInput } from "../../shared/browser-act-contract";

/** Resolve files in the caller's cwd, not the persistent engine's startup cwd. */
export function normalizeCommonInput(args: string[], cwd = process.cwd(), stdin = () => readFileSync(0, "utf8")): string[] {
  const verb = args[0];
  if (verb === "screenshot" || verb === "record") {
    const out = [verb];
    const pathFlags = verb === "screenshot"
      ? new Set(["--output", "--out", "--screenshot-dir", "--redline-spec-file"])
      : new Set(["--output", "--out", "--file"]);
    const valueFlags = verb === "screenshot"
      ? new Set(["--output", "--out", "--screenshot-dir", "--screenshot-format", "--screenshot-quality", "--quality", "--selector", "--container", "--context-padding", "--redline", "--redline-spec-file", "--redline-title"])
      : new Set(["--output", "--out", "--format", "--fps", "--quality", "--quality-preset", "--max-width", "--max-height", "--max-duration", "--file", "--steps", "--commands-json"]);
    let positionalIndex = 0;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg.startsWith("--")) {
        const split = arg.indexOf("=");
        const flag = split < 0 ? arg : arg.slice(0, split);
        if (flag === "--gif" && verb === "record") {
          if (split >= 0) {
            const val = arg.slice(split + 1);
            out.push(val ? `--gif=${path.resolve(cwd, val)}` : arg);
          } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
            out.push("--gif", path.resolve(cwd, args[++i]));
          } else {
            out.push(arg);
          }
          continue;
        }
        if (pathFlags.has(flag)) {
          if (split >= 0) {
            const val = arg.slice(split + 1);
            out.push(val ? `${flag}=${path.resolve(cwd, val)}` : arg);
          } else if (i + 1 < args.length) {
            out.push(flag, path.resolve(cwd, args[++i]));
          } else {
            out.push(flag);
          }
          continue;
        }
        out.push(arg);
        if (split < 0 && valueFlags.has(flag) && i + 1 < args.length) {
          out.push(args[++i]);
        }
        continue;
      }
      if (verb === "screenshot" && positionalIndex === 0 && !arg.startsWith("-")) {
        out.push(path.resolve(cwd, arg));
      } else if (verb === "record" && positionalIndex === 1 && !arg.startsWith("-")) {
        out.push(path.resolve(cwd, arg));
      } else {
        out.push(arg);
      }
      positionalIndex++;
    }
    return out;
  }
  const hasJsonParamFlag = args.slice(1).some((arg) =>
    arg === "--params" ||
    arg === "--params-file" ||
    arg === "--params-stdin" ||
    arg.startsWith("--params=") ||
    arg.startsWith("--params-file=")
  );
  if (!["observe", "action", "act"].includes(verb) && !(["read", "pointer"].includes(verb) && hasJsonParamFlag)) {
    return args;
  }
  let payload: string | undefined, output: string | undefined, rootSelector: string | undefined;
  let deltaFlag = false;
  const invalid = (reason: string): never => { throw new EngineError(reason, "BROWSER_INVALID_ARGUMENTS"); };
  for (let i = 1; i < args.length; i++) {
    const split = args[i].indexOf("=");
    const flag = split < 0 ? args[i] : args[i].slice(0, split);
    const value = () => {
      const v = split < 0 ? args[++i] : args[i].slice(split + 1);
      if (!v || v.startsWith("--")) invalid(`${flag} 需要值。`);
      return v;
    };
    if (["--params", "--params-file", "--params-stdin"].includes(flag)) {
      if (payload !== undefined) invalid("只选择一种 JSON 输入方式。");
      try { payload = flag === "--params-stdin" ? stdin() : flag === "--params-file" ? readFileSync(path.resolve(cwd, value()), "utf8") : value(); }
      catch { invalid("无法读取参数文件或标准输入，请检查路径和权限。"); }
    } else if ((flag === "--output" || flag === "--out") && verb === "observe") {
      if (output !== undefined) invalid("不要同时指定多个 --output / --out。");
      output = path.resolve(cwd, value());
    } else if (flag === "--root" && verb === "observe") {
      if (rootSelector !== undefined) invalid("不要重复指定 --root。");
      rootSelector = value();
    } else if ((flag === "--delta" || flag === "--diff") && ["observe", "action", "act"].includes(verb)) {
      if (split >= 0) invalid(`${flag} 不接受参数值。`);
      deltaFlag = true;
    } else invalid(`不支持 ${verb} 参数 ${flag}。`);
  }
  if ((verb === "action" || verb === "act" || verb === "pointer") && payload === undefined) invalid(`${verb} 需要 --params-file、--params-stdin 或 --params。`);
  if ((payload?.length || 0) > 4 * 1024 * 1024) invalid("JSON 输入过大。");
  let input: any;
  try { input = JSON.parse((payload || "{}").replace(/^\uFEFF/, "")); } catch { invalid("参数必须是有效的 UTF-8 JSON。"); }
  if (verb === "action") {
    input = parseCommonBrowserAction(input);
    if (deltaFlag) {
      if (input.delta === false) invalid("action 不能同时传入 --delta/--diff 与 delta:false。");
      input.delta = true;
    }
  } else if (verb === "act") {
    input = parseBrowserActInput(input);
    if (deltaFlag) {
      if (input.delta === false) invalid("act 不能同时传入 --delta/--diff 与 delta:false。");
      input.delta = true;
    }
  } else if (verb === "observe") {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !["screenshot", "delta", "diff", "root"].includes(key)) ||
      (input.screenshot !== undefined && typeof input.screenshot !== "boolean") ||
      (input.delta !== undefined && typeof input.delta !== "boolean") ||
      (input.diff !== undefined && typeof input.diff !== "boolean") ||
      (input.root !== undefined && (typeof input.root !== "string" || !input.root.trim() || input.root.length > 2000))) {
      invalid("observe 仅接受可选的 screenshot(boolean)、delta/diff(boolean) 和 root(CSS|@ref)。");
    }
    if (typeof input.delta === "boolean" && typeof input.diff === "boolean" && input.delta !== input.diff) {
      invalid("observe 不能同时传入不一致的 delta 与 diff。");
    }
    const normalizedDelta = typeof input.delta === "boolean" ? input.delta : typeof input.diff === "boolean" ? input.diff : undefined;
    if (deltaFlag && normalizedDelta === false) invalid("observe 不能同时传入 --delta/--diff 与 delta:false/diff:false。");
    if (rootSelector !== undefined && input.root !== undefined && input.root.trim() !== rootSelector.trim()) {
      invalid("observe 不能同时传入不一致的 --root 与 params.root。");
    }
    const normalizedRoot = (rootSelector ?? input.root)?.trim();
    const cleaned: Record<string, unknown> = {};
    if (input.screenshot !== undefined) cleaned.screenshot = input.screenshot;
    if (deltaFlag || normalizedDelta === true) cleaned.delta = true;
    else if (normalizedDelta === false) cleaned.delta = false;
    if (normalizedRoot) cleaned.root = normalizedRoot;
    input = cleaned;
  } else if (!input || typeof input !== "object" || Array.isArray(input)) {
    invalid(`${verb} 参数必须是 JSON 对象。`);
  }
  return [verb, "--params", JSON.stringify(input), ...(output ? ["--output", output] : [])];
}
