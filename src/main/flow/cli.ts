import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { commandGuidance, handleControlCliDiscovery, type ControlCliCommands } from "../control-cli-contract";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { compileTraceToFlow, parseRawTracePayload } from "./compiler";
import type { FlowHealMode, HealResolver } from "./healer";
import { createProfilePilotFlowAdapter, runFlow, type FlowExecutionAdapter } from "./runner";
import { isValidFlowName, validateFlow, type FlowIRv1 } from "./schema";
import { FlowStore } from "./store";

export const flowCommands: ControlCliCommands = {
  list: {
    summary: "列出本机私有存储中的所有 Flow（~/.profilepilot/flows）",
    options: ["--json"],
    example: ["list", "--json"]
  },
  show: {
    summary: "查看指定 Flow 的 IR 定义或历史版本",
    options: ["--version", "--json"],
    example: ["show", "cloud-invoice-export", "--json"],
    notes: ["支持 --version <N> 查看历史快照版本。"]
  },
  validate: {
    summary: "静态校验 Flow IR Schema、allowedOrigins 与明文凭据扫描",
    options: ["--json"],
    example: ["validate", "cloud-invoice-export", "--json"],
    notes: ["支持传入已保存的 Flow 名称或本地 .flow.json 文件路径。"]
  },
  compile: {
    summary: "从录制 Trace 提纯最短成功路径、参数化变量并脱敏编译为 Flow IR v1",
    options: ["--name", "--goal", "--param", "--var", "--allowed-origin", "--strict-secrets", "--output", "--no-save", "--json"],
    required: ["--name"],
    example: ["compile", "./trace.json", "--name", "cloud-invoice-export", "--param", "billingMonth=2026-12", "--json"],
    notes: [
      "兼容 control-trace JSONL 与标准事件 Trace JSON。",
      "可重复传入多个 --param KEY=VALUE（亦支持 --var KEY=VALUE 别名）；默认自动将疑似密码/Token/6位验证码脱敏为 {{secret:...}}，附加 --strict-secrets 则直接拒绝编译。"
    ]
  },
  run: {
    summary: "确定性回放 Flow（内置四级副作用硬闸门、Postcondition、sms.wait_code 内存密钥槽与有界只读自愈）",
    options: [
      "--session",
      "--profile",
      "--cdp",
      "--device",
      "--window",
      "--param",
      "--var",
      "--params-file",
      "--params-stdin",
      "--heal",
      "--dry-run",
      "--approve-writes",
      "--json"
    ],
    example: ["run", "cloud-invoice-export", "--param", "billingMonth=2026-12", "--dry-run", "--json"],
    notes: [
      "--profile / --session 走原生扩展后台路由；--cdp <端口> 走托管 Chrome / Electron Gateway 路由；--var 为 --param 的兼容别名。",
      "--heal 仅支持 off（默认）或 read-only；irreversible_critical 步骤永远禁止自愈且默认硬刹停（退出码 75）。",
      "附加 --approve-writes 显式放行不可逆高危写操作；遇到 unknown 执行态严禁自动重放或自愈（automaticReplay: false）。",
      "运行时密钥槽与 SMS 验证码仅驻留内存，绝不写入 runs/<runId>.receipt.json。"
    ]
  },
  patches: {
    summary: "治理 Canary 自愈补丁与版本回滚（list / approve / rollback）",
    options: ["--patch", "--to-version", "--json"],
    example: ["patches", "list", "cloud-invoice-export", "--json"],
    notes: [
      "ppilot flow patches list <name> [--json]",
      "ppilot flow patches approve <name> --patch <PATCH_ID> [--json]",
      "ppilot flow patches rollback <name> --to-version <N> [--json]"
    ]
  }
};

export const flowHelp = `ppilot flow · ProfilePilot 原生跨端 AI 肌肉记忆引擎 (v0.1)

用法：
  ppilot flow list [--json]
  ppilot flow show <名称> [--version <版本号>] [--json]
  ppilot flow validate <名称|文件路径> [--json]
  ppilot flow compile <Trace文件> --name <名称> [--goal <目标>]
                      [--param KEY=VALUE | --var KEY=VALUE]... [--allowed-origin ORIGIN]...
                      [--strict-secrets] [--output <文件>] [--no-save] [--json]
  ppilot flow run <名称|文件路径> [--session TASK] [--profile ID] [--cdp PORT] [--device ID] [--window ID]
                  [--param KEY=VALUE | --var KEY=VALUE]... [--params-file <JSON文件> | --params-stdin]
                  [--heal off|read-only] [--dry-run] [--approve-writes] [--json]
  ppilot flow patches list <名称> [--json]
  ppilot flow patches approve <名称> --patch <补丁ID> [--json]
  ppilot flow patches rollback <名称> --to-version <版本号> [--json]
  ppilot flow schema [命令] [--json]
  ppilot flow help [命令]

安全与契约：
  - 所有流程与回执保存在 ~/.profilepilot/flows/（0o600 私有原子写入），严禁落盘任何密钥或短信验证码。
  - irreversible_critical 步骤默认硬刹停并返回待确认摘要（退出码 75），仅在显式 --approve-writes 下放行。
  - unknown 执行态严格遵守 automaticReplay: false，立即中止并要求人工对账，禁止盲重放或自愈。
  - --heal read-only 仅对允许自愈的非高危步骤生效，命中后产出 Canary Patch，需审批后晋升为稳定版。
  - 所有带值参数均支持 --flag VALUE 与 --flag=VALUE；退出码：0 成功，2 参数/校验错误，75 需确认/对账/超时，1 执行失败。
`;

export interface FlowCliRuntime {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  flowsDir?: string;
  stdin?: Readable;
  request?: (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;
  adapter?: FlowExecutionAdapter;
  healResolver?: HealResolver;
}

class CliUsageError extends Error {
  public readonly code = "FLOW_INVALID_ARGUMENTS";
  constructor(message: string) {
    super(message);
  }
}

interface ParsedFlags {
  positionals: string[];
  values: Map<string, string>;
  multi: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCommandArgs(
  args: string[],
  spec: {
    booleans?: string[];
    valueFlags?: string[];
    multiFlags?: string[];
  }
): ParsedFlags {
  const boolSet = new Set(spec.booleans || []);
  const valSet = new Set(spec.valueFlags || []);
  const multiSet = new Set(spec.multiFlags || []);
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const multi = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    const eq = token.indexOf("=");
    const key = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : undefined;

    if (boolSet.has(key)) {
      if (inlineValue !== undefined) {
        throw new CliUsageError(`${key} 是布尔开关，不接受参数值。`);
      }
      booleans.add(key);
      continue;
    }

    if (multiSet.has(key)) {
      const value = inlineValue !== undefined ? inlineValue : args[++i];
      if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
        throw new CliUsageError(`${key} 缺少参数值。`);
      }
      const list = multi.get(key) || [];
      list.push(value);
      multi.set(key, list);
      continue;
    }

    if (valSet.has(key)) {
      if (values.has(key)) {
        throw new CliUsageError(`参数重复：${key}`);
      }
      const value = inlineValue !== undefined ? inlineValue : args[++i];
      if (value === undefined || value === "" || (inlineValue === undefined && value.startsWith("--"))) {
        throw new CliUsageError(`${key} 缺少参数值。`);
      }
      values.set(key, value);
      continue;
    }

    throw new CliUsageError(`未知参数：${key}`);
  }

  return { positionals, values, multi, booleans };
}

function parseKeyValueParams(items: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq <= 0) {
      throw new CliUsageError(`--param 格式必须为 KEY=VALUE，当前为：${item}`);
    }
    const key = item.slice(0, eq).trim();
    const val = item.slice(eq + 1);
    if (!key) {
      throw new CliUsageError(`--param 键名不能为空：${item}`);
    }
    out[key] = val;
  }
  return out;
}

function loadFlowFromNameOrFile(target: string, store: FlowStore): { raw: unknown; sourcePath: string; fromStore: boolean } {
  const trimmed = target.trim();
  if (!trimmed) throw new CliUsageError("请提供 Flow 名称或文件路径。");

  // Prefer explicit file path if it looks like a path or exists on disk
  const looksLikePath = trimmed.includes("/") || trimmed.includes("\\") || trimmed.endsWith(".json");
  if (looksLikePath || fs.existsSync(trimmed)) {
    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved)) {
      throw Object.assign(new Error(`未找到 Flow 文件：${resolved}`), { code: "FLOW_NOT_FOUND" });
    }
    const raw = JSON.parse(fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, ""));
    return { raw, sourcePath: resolved, fromStore: false };
  }

  if (!isValidFlowName(trimmed)) {
    throw Object.assign(new Error(`无效的 Flow 名称或不存在的文件：${trimmed}`), { code: "FLOW_INVALID_NAME" });
  }
  const flow = store.getFlow(trimmed);
  if (!flow) {
    throw Object.assign(new Error(`未找到已保存的 Flow "${trimmed}"。`), { code: "FLOW_NOT_FOUND" });
  }
  return { raw: flow, sourcePath: path.join(store.rootDir, `${trimmed}.flow.json`), fromStore: true };
}

async function readStreamUtf8(input: Readable, maxBytes = 256 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of input) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new CliUsageError(`标准输入参数超过 ${maxBytes} 字节上限。`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeOut(
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  json: boolean,
  payload: unknown,
  humanText: string,
  isError = false
): void {
  const stream = isError ? io.stderr : io.stdout;
  if (json) {
    stream.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stream.write(humanText.endsWith("\n") ? humanText : `${humanText}\n`);
  }
}

export async function runFlowCli(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  runtime: FlowCliRuntime = {}
): Promise<number> {
  const jsonFlag = args.includes("--json");
  const subcommand = args[0];

  try {
    if (!args.length || subcommand === "--help" || subcommand === "-h") {
      io.stdout.write(flowHelp);
      return 0;
    }
    if (subcommand === "help" && !args[1]) {
      io.stdout.write(flowHelp);
      return 0;
    }
    if (handleControlCliDiscovery("flow", args, flowCommands, io)) {
      return 0;
    }

    const store = new FlowStore({
      homeDir: runtime.homeDir,
      env: runtime.env,
      flowsDir: runtime.flowsDir
    });

    if (subcommand === "list") {
      const parsed = parseCommandArgs(args.slice(1), { booleans: ["--json"] });
      if (parsed.positionals.length > 0) {
        throw new CliUsageError("ppilot flow list 不接受位置参数。");
      }
      const flows = store.listFlows();
      const lines = flows.length
        ? flows.map(f => `${f.name}  v${f.flowVersion}  [${f.status}]  ${f.stepsCount}步  ${f.revision.slice(0, 19)}`)
        : ["当前没有已保存的 Flow。"];
      writeOut(io, parsed.booleans.has("--json"), { ok: true, flowsDir: store.rootDir, flows }, lines.join("\n"));
      return 0;
    }

    if (subcommand === "show") {
      const parsed = parseCommandArgs(args.slice(1), { booleans: ["--json"], valueFlags: ["--version"] });
      if (parsed.positionals.length !== 1) {
        throw new CliUsageError("用法：ppilot flow show <名称> [--version <版本号>] [--json]");
      }
      const name = parsed.positionals[0];
      let flow: FlowIRv1 | null;
      if (parsed.values.has("--version")) {
        const verRaw = parsed.values.get("--version")!;
        if (!/^\d+$/.test(verRaw) || Number(verRaw) < 1) {
          throw new CliUsageError("--version 必须是正整数。");
        }
        flow = store.getFlowVersion(name, Number(verRaw));
      } else {
        flow = store.getFlow(name);
      }
      if (!flow) {
        throw Object.assign(new Error(`未找到 Flow "${name}"。`), { code: "FLOW_NOT_FOUND" });
      }
      const versions = store.listVersions(name);
      const patches = store.listPatches(name);
      const human = [
        `Flow: ${flow.name} (v${flow.flowVersion ?? 1}, ${flow.status})`,
        `Revision: ${flow.revision}`,
        `Origins: ${flow.allowedOrigins.join(", ") || "(未配置)"}`,
        `Steps (${flow.steps.length}):`,
        ...flow.steps.map((s, idx) => `  ${idx + 1}. [${s.route}/${s.effect}] ${s.id}: ${s.intent} (${s.op.kind})`),
        `Versions: ${versions.map(v => `v${v.flowVersion}`).join(", ") || "v1"} · Patches: ${patches.length}`
      ].join("\n");
      writeOut(io, parsed.booleans.has("--json"), { ok: true, flow, versions, patches }, human);
      return 0;
    }

    if (subcommand === "validate") {
      const parsed = parseCommandArgs(args.slice(1), { booleans: ["--json"] });
      if (parsed.positionals.length !== 1) {
        throw new CliUsageError("用法：ppilot flow validate <名称|文件路径> [--json]");
      }
      const { raw, sourcePath } = loadFlowFromNameOrFile(parsed.positionals[0], store);
      const result = validateFlow(raw);
      const payload = {
        ok: result.ok,
        sourcePath,
        flowName: result.flow?.name,
        revision: result.flow?.revision,
        errors: result.errors,
        warnings: result.warnings
      };
      if (!result.ok) {
        const human = [
          `校验失败：${sourcePath}`,
          ...result.errors.map(e => `  [ERROR] ${e.path} (${e.code}): ${e.message}`)
        ].join("\n");
        writeOut(io, parsed.booleans.has("--json"), payload, human, !parsed.booleans.has("--json"));
        return 2;
      }
      const human = [
        `校验通过：${result.flow!.name} (${result.flow!.steps.length} 步)`,
        ...result.warnings.map(w => `  [WARN] ${w.path} (${w.code}): ${w.message}`)
      ].join("\n");
      writeOut(io, parsed.booleans.has("--json"), payload, human);
      return 0;
    }

    if (subcommand === "compile") {
      const parsed = parseCommandArgs(args.slice(1), {
        booleans: ["--json", "--strict-secrets", "--no-save"],
        valueFlags: ["--name", "--goal", "--output"],
        multiFlags: ["--param", "--var", "--allowed-origin"]
      });
      if (parsed.positionals.length !== 1) {
        throw new CliUsageError("用法：ppilot flow compile <Trace文件> --name <名称> [--param KEY=VALUE] [--json]");
      }
      const tracePath = path.resolve(parsed.positionals[0]);
      if (!fs.existsSync(tracePath)) {
        throw Object.assign(new Error(`未找到 Trace 文件：${tracePath}`), { code: "FLOW_TRACE_NOT_FOUND" });
      }
      const rawText = fs.readFileSync(tracePath, "utf8");
      const { events, meta } = parseRawTracePayload(rawText);
      const name = parsed.values.get("--name") || meta.name;
      if (!name) {
        throw new CliUsageError("compile 需要 --name <Flow名称>。");
      }
      const rawParamArgs = [...(parsed.multi.get("--param") || []), ...(parsed.multi.get("--var") || [])];
      const compiled = compileTraceToFlow(
        { ...meta, events },
        {
          name,
          goal: parsed.values.get("--goal") || meta.goal,
          params: parseKeyValueParams(rawParamArgs),
          allowedOrigins: parsed.multi.get("--allowed-origin"),
          secretMode: parsed.booleans.has("--strict-secrets") ? "reject" : "sanitize"
        }
      );

      let savedFlow = compiled.flow;
      let savedPath: string | undefined;
      if (!parsed.booleans.has("--no-save")) {
        savedFlow = store.saveFlow(compiled.flow);
        savedPath = path.join(store.rootDir, `${savedFlow.name}.flow.json`);
      }
      if (parsed.values.has("--output")) {
        const outPath = path.resolve(parsed.values.get("--output")!);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(savedFlow, null, 2)}\n`, { mode: 0o600 });
        savedPath = outPath;
      }

      const human = [
        `编译完成：${savedFlow.name} (v${savedFlow.flowVersion ?? 1})`,
        `提纯统计：原始 ${compiled.stats.rawEvents} 条 → 保留 ${compiled.stats.keptSteps} 步（去失败 ${compiled.stats.prunedFailed} / 去重试 ${compiled.stats.prunedRetries} / 去噪 ${compiled.stats.prunedNoise} / 去死路 ${compiled.stats.prunedDeadEnds} / 合并输入 ${compiled.stats.mergedFills}）`,
        ...(compiled.stats.sanitizedSecrets.length
          ? [`敏感脱敏：自动拦截 ${compiled.stats.sanitizedSecrets.length} 处凭据并转为 {{secret:...}}`]
          : []),
        ...(savedPath ? [`保存路径：${savedPath}`] : [])
      ].join("\n");
      writeOut(
        io,
        parsed.booleans.has("--json"),
        { ok: true, flow: savedFlow, stats: compiled.stats, savedPath },
        human
      );
      return 0;
    }

    if (subcommand === "run") {
      const parsed = parseCommandArgs(args.slice(1), {
        booleans: ["--json", "--dry-run", "--approve-writes", "--params-stdin"],
        valueFlags: ["--session", "--profile", "--cdp", "--device", "--window", "--params-file", "--heal"],
        multiFlags: ["--param", "--var"]
      });
      if (parsed.positionals.length !== 1) {
        throw new CliUsageError("用法：ppilot flow run <名称|文件路径> [--param KEY=VALUE] [--heal off|read-only] [--dry-run] [--approve-writes] [--json]");
      }
      const healRaw = parsed.values.get("--heal") || "off";
      if (healRaw !== "off" && healRaw !== "read-only") {
        throw new CliUsageError("--heal 只支持 off 或 read-only。");
      }
      let cdpPort: number | undefined;
      if (parsed.values.has("--cdp")) {
        const rawCdp = parsed.values.get("--cdp")!;
        if (!/^\d+$/.test(rawCdp) || Number(rawCdp) < 1 || Number(rawCdp) > 65535) {
          throw new CliUsageError("--cdp 需要有效的 ProfilePilot 逻辑端口（1–65535）。");
        }
        cdpPort = Number(rawCdp);
      }
      if (cdpPort !== undefined && parsed.values.has("--profile")) {
        throw new CliUsageError("--cdp（Gateway 路由）与 --profile（扩展路由）不能同时指定。");
      }
      if (parsed.values.has("--params-file") && parsed.booleans.has("--params-stdin")) {
        throw new CliUsageError("--params-file 与 --params-stdin 不能同时使用。");
      }

      let mergedParams: Record<string, unknown> = {};
      if (parsed.values.has("--params-file")) {
        const pFile = path.resolve(parsed.values.get("--params-file")!);
        if (!fs.existsSync(pFile)) {
          throw new CliUsageError(`未找到参数文件：${pFile}`);
        }
        const loaded = JSON.parse(fs.readFileSync(pFile, "utf8").replace(/^\uFEFF/, ""));
        if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
          throw new CliUsageError("--params-file 必须是 JSON 对象。");
        }
        mergedParams = { ...loaded };
      } else if (parsed.booleans.has("--params-stdin")) {
        const rawStdin = await readStreamUtf8(runtime.stdin || process.stdin);
        const loaded = JSON.parse(rawStdin.replace(/^\uFEFF/, ""));
        if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
          throw new CliUsageError("--params-stdin 必须是 JSON 对象。");
        }
        mergedParams = { ...loaded };
      }
      const rawRunParams = [...(parsed.multi.get("--param") || []), ...(parsed.multi.get("--var") || [])];
      Object.assign(mergedParams, parseKeyValueParams(rawRunParams));

      const { raw } = loadFlowFromNameOrFile(parsed.positionals[0], store);
      const validated = validateFlow(raw);
      if (!validated.ok || !validated.flow) {
        const payload = {
          ok: false,
          code: validated.errors[0]?.code || "FLOW_SCHEMA_INVALID",
          errors: validated.errors
        };
        writeOut(
          io,
          parsed.booleans.has("--json"),
          payload,
          `Flow 校验失败：${validated.errors.map(e => `${e.path}: ${e.message}`).join("; ")}`,
          !parsed.booleans.has("--json")
        );
        return 2;
      }

      const adapter = runtime.adapter || createProfilePilotFlowAdapter({
        request: runtime.request,
        env: runtime.env,
        cdpPort,
        profile: parsed.values.get("--profile"),
        session: parsed.values.get("--session"),
        flowName: validated.flow.name
      });
      const result = await runFlow(validated.flow, {
        params: mergedParams,
        healMode: healRaw as FlowHealMode,
        dryRun: parsed.booleans.has("--dry-run"),
        approveWrites: parsed.booleans.has("--approve-writes"),
        session: parsed.values.get("--session"),
        profile: parsed.values.get("--profile"),
        device: parsed.values.get("--device"),
        windowId: parsed.values.get("--window"),
        store,
        adapter,
        healResolver: runtime.healResolver
      });

      const humanLines: string[] = [];
      if (result.status === "dry_run" && result.plan) {
        humanLines.push(`Dry-Run 预演：${result.flowName} (${result.plan.length} 步，未执行真实操作)`);
        for (const [idx, step] of result.plan.entries()) {
          const gate = step.requiresApproval ? " [需 --approve-writes]" : "";
          humanLines.push(`  ${idx + 1}. [${step.route}/${step.effect}] ${step.id}: ${step.opSummary}${gate}`);
        }
      } else if (result.status === "paused_for_approval" && result.pausedStep) {
        humanLines.push(`高危写操作硬刹停：${result.pausedStep.id} (${result.pausedStep.effect})`);
        humanLines.push(`  意图：${result.pausedStep.intent}`);
        humanLines.push(`  操作：${result.pausedStep.opSummary}`);
        if (result.approvalHint) humanLines.push(`  下一步：${result.approvalHint}`);
      } else if (result.status === "completed") {
        humanLines.push(`执行完成：${result.flowName} (${result.receipt.steps.length} 步，耗时 ${result.receipt.durationMs}ms)`);
        if (result.canaryPatches?.length) {
          humanLines.push(`  产生 Canary 自愈补丁：${result.canaryPatches.map(p => p.patchId).join(", ")}`);
        }
      } else {
        humanLines.push(`执行中止 [${result.status}]：${result.message || result.code || "未知错误"}`);
      }
      if (result.receiptPath) humanLines.push(`回执：${result.receiptPath}`);

      writeOut(
        io,
        parsed.booleans.has("--json"),
        result,
        humanLines.join("\n"),
        !parsed.booleans.has("--json") && !result.ok
      );
      return result.exitCode;
    }

    if (subcommand === "patches") {
      const action = args[1];
      if (!action || action === "--help" || action === "-h" || action === "help") {
        io.stdout.write(flowHelp);
        return 0;
      }
      if (action === "list") {
        const parsed = parseCommandArgs(args.slice(2), { booleans: ["--json"] });
        if (parsed.positionals.length !== 1) {
          throw new CliUsageError("用法：ppilot flow patches list <名称> [--json]");
        }
        const name = parsed.positionals[0];
        const patches = store.listPatches(name);
        const versions = store.listVersions(name);
        const lines = patches.length
          ? patches.map(p => `${p.patchId}  [${p.status}]  step=${p.stepId}  passes=${p.passCount}/${p.requiredPasses}  ${p.reason}`)
          : [`Flow "${name}" 暂无自愈补丁。`];
        writeOut(io, parsed.booleans.has("--json"), { ok: true, flowName: name, patches, versions }, lines.join("\n"));
        return 0;
      }
      if (action === "approve") {
        const parsed = parseCommandArgs(args.slice(2), { booleans: ["--json"], valueFlags: ["--patch"] });
        if (parsed.positionals.length !== 1 || !parsed.values.has("--patch")) {
          throw new CliUsageError("用法：ppilot flow patches approve <名称> --patch <补丁ID> [--json]");
        }
        const name = parsed.positionals[0];
        const patchId = parsed.values.get("--patch")!;
        const { flow, patch } = store.approvePatch(name, patchId);
        const human = `已审批晋升补丁 ${patch.patchId} → ${flow.name} v${flow.flowVersion} (${flow.revision.slice(0, 19)})`;
        writeOut(io, parsed.booleans.has("--json"), { ok: true, flow, patch }, human);
        return 0;
      }
      if (action === "rollback") {
        const parsed = parseCommandArgs(args.slice(2), { booleans: ["--json"], valueFlags: ["--to-version"] });
        if (parsed.positionals.length !== 1 || !parsed.values.has("--to-version")) {
          throw new CliUsageError("用法：ppilot flow patches rollback <名称> --to-version <版本号> [--json]");
        }
        const name = parsed.positionals[0];
        const rawVer = parsed.values.get("--to-version")!;
        if (!/^\d+$/.test(rawVer) || Number(rawVer) < 1) {
          throw new CliUsageError("--to-version 必须是正整数。");
        }
        const rolled = store.rollbackFlow(name, Number(rawVer));
        const human = `已将 ${rolled.flow.name} 从 v${rolled.rolledBackFromVersion} 回滚至历史 v${rolled.restoredTargetVersion}（新版本 v${rolled.flow.flowVersion}）`;
        writeOut(io, parsed.booleans.has("--json"), { ok: true, ...rolled }, human);
        return 0;
      }
      throw new CliUsageError(`未知 patches 子命令：${action}；支持 list、approve、rollback。`);
    }

    throw new CliUsageError(`未知 flow 命令：${subcommand}；请使用 list、show、validate、compile、run、patches 或 help。`);
  } catch (error) {
    const code = (error as { code?: string })?.code || "FLOW_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    const isUsage = error instanceof CliUsageError || code === "FLOW_INVALID_ARGUMENTS" || code === "FLOW_INVALID_NAME" || code === "FLOW_SCHEMA_INVALID";
    const exitCode = isUsage ? 2 : 1;
    const payload = {
      ok: false,
      code,
      error: { code, message },
      guidance: commandGuidance("flow", Object.hasOwn(flowCommands, subcommand) ? subcommand : undefined, flowCommands)
    };
    writeOut(io, jsonFlag, payload, `[ProfilePilot flow] ${message} (${code})`, true);
    return exitCode;
  }
}
