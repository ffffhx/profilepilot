import { promises as fs } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { ProfilePilotTaskCommand } from "../profilepilot-management-protocol";
import type { ExtendedAgentVerb, ParsedExtendedAgentCommand } from "./agent-management-parser";

export const EXTENDED_HELP: Record<ExtendedAgentVerb, string> = {
  search: `ppilot agent search <关键词> [--limit <1..100>] [--json]\n  在任务标题、内容与事件中检索匹配记录。`,
  status: `ppilot agent status <任务ID> [--json]\n  查看任务详情、后台终端进程、子 Agent 活动、关联分支任务及上下文统计。`,
  queue: `ppilot agent queue <任务ID> [--remove <消息ID>] [--json]\n  查看或移除任务的持久排队消息。`,
  rename: `ppilot agent rename <任务ID> <新标题> [--json]\n  修改任务标题（同步更新 SDK 会话标题）。`,
  pin: `ppilot agent pin <任务ID> [--off] [--json]\n  置顶任务（--off 取消置顶；也可用 ppilot agent unpin <任务ID>）。`,
  unpin: `ppilot agent unpin <任务ID> [--json]\n  取消任务置顶。`,
  archive: `ppilot agent archive <任务ID> [--off] [--json]\n  归档任务（--off 取消归档；也可用 ppilot agent unarchive <任务ID>）。`,
  unarchive: `ppilot agent unarchive <任务ID> [--json]\n  将任务移出归档。`,
  delete: `ppilot agent delete <任务ID> [--dry-run|--yes] [--json]\n  删除已结束且无后台服务的任务；必须传 --yes 确认，或 --dry-run 预检。`,
  fork: `ppilot agent fork <任务ID> [--title <标题>] [--event <用户事件ID>] [--json]\n  从已暂停/结束的任务（或指定用户消息检查点）创建分支会话。`,
  rewind: `ppilot agent rewind <任务ID> --event <用户事件ID> [--dry-run|--yes] [--json]\n  回退任务对话到指定用户消息之前（不撤销已发生的外部操作）；需 --yes 或 --dry-run。`,
  compact: `ppilot agent compact <任务ID> [--instructions <补充要求>] [--json]\n  压缩任务对话上下文为中文摘要，保留完整历史。`,
  "retry-items": `ppilot agent retry-items <任务ID> (--item <项目ID>...|--all-unfinished) [--dry-run] [--follow] [--json]\n  针对已结束任务的未完成批次项创建继续任务。`,
  mode: `ppilot agent mode <任务ID> <manual|plan|acceptEdits> [--model <模型>] [--json]\n  设置任务执行权限模式（可选同时切换模型）。`,
  model: `ppilot agent model <任务ID> <模型名称> [--json]\n  设置任务后续执行使用的模型。`,
  limits: `ppilot agent limits <任务ID> [--minutes <1..1440>] [--actions <1..10000>] [--budget <USD>] [--json]\n  调整任务运行限制（保留累计用量）。`,
  permissions: `ppilot agent permissions <任务ID> [--revoke <规则ID|all>] [--dry-run] [--yes] [--json]\n  查看或撤销任务的会话级授权规则；--revoke all 需 --yes 或 --dry-run。`,
  focus: `ppilot agent focus <任务ID> [--json]\n  将任务关联的浏览器窗口聚焦到前台。`,
  usage: `ppilot agent usage [--source <all|model|jev|helper|review>] [--task <任务ID>] [--json]\n  查询本机累计 Token 用量与估算费用汇总。`,
  export: `ppilot agent export <task|task-markdown|diagnostics> [任务ID] [--out <文件路径>] [--json]\n  导出脱敏任务 JSON、可读 Markdown 或脱敏诊断数据（--out 以 0600 权限写入文件）。`,
  settings: `ppilot agent settings get [--json]\nppilot agent settings update [--model <模型>] [--base-url <URL>] [--auth-mode apiKey|bearer] [--max-concurrent <1..6>] [--retention-days <1..3650>] [--save-screenshots on|off] [--notifications on|off] [--input-price <USD>] [--output-price <USD>] [--api-key-env <ENV>|--api-key-stdin|--clear-api-key --yes] [--json]`,
  models: `ppilot agent models [--json]\n  查询当前模型服务返回的可用模型列表。`,
  "test-connection": `ppilot agent test-connection [--json]\n  测试当前内置 Agent 模型连接与凭据。`,
  jev: `ppilot agent jev <status|test> [--json]\nppilot agent jev update --enabled <on|off> [--provider typesafe|vercel] [--mode driver|advisory] [--api-key-env <ENV>|--api-key-stdin|--clear-api-key --yes] [--json]`,
  memory: `ppilot agent memory <list|get|enable|disable> (--profile <名称|ID>|--device-only) [--json]\nppilot agent memory write (--profile <名称|ID>|--device-only) <文件名.md> (--content <文本>|--file <路径|->) [--revision <sha256|new>] [--json]\nppilot agent memory delete (--profile <名称|ID>|--device-only) <文件名.md> [--revision <sha256>] [--dry-run|--yes] [--json]`,
  material: `ppilot agent material list [--json]\nppilot agent material save --name <名称> [--id <ID>] [--scope <适用范围>] (--content <文本>|--file <路径|->) [--json]\nppilot agent material delete <资料ID> [--dry-run|--yes] [--json]`,
  template: `ppilot agent template list [--json]\nppilot agent template save --from-task <任务ID> [--id <ID>] [--name <名称>] [--json]\nppilot agent template save --name <名称> [--id <ID>] [--profile <名称|ID>|--device-only] (--prompt <文本>|--prompt-file <路径|->) [--authorization <说明>] [--mode <模式>] [--model <模型>] [--minutes N] [--actions N] [--budget USD] [--item <项>]... [--material <ID>]... [--attachment <ID>]... [--json]\nppilot agent template delete <模板ID> [--dry-run|--yes] [--json]`,
  skills: `ppilot agent skills [--json]\n  列出当前已发现的内置任务 Skill 目录及加载问题。`,
  attachment: `ppilot agent attachment list [--task <任务ID>] [--json]\nppilot agent attachment import <文件路径>... [--task <任务ID>] [--json]\nppilot agent attachment delete <附件ID> [--dry-run|--yes] [--json]`,
  artifact: `ppilot agent artifact preview <附件或输出ID> [--task <任务ID>] [--json]\n  预览任务附件或输出文件内容（文本/图片/PDF）。`
};

export function extendedAgentHelpOverview(): string {
  return `内置 Agent 非交互管理命令（ppilot agent <子命令> --help 查看详情）：
  检索与状态：search · status · queue · usage · export · focus
  组织与清理：rename · pin · unpin · archive · unarchive · delete
  会话与批次：fork · rewind · compact · retry-items
  模式与权限：mode · model · limits · permissions
  配置与模型：settings · models · test-connection · jev
  资产与记忆：memory · material · template · skills · attachment · artifact`;
}

async function readStreamUtf8(stdin: Readable, signal: AbortSignal, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const cleanup = (): void => {
      stdin.off("data", onData); stdin.off("end", onEnd); stdin.off("error", onError); stdin.off("close", onClose);
      signal.removeEventListener("abort", onAbort); stdin.pause();
    };
    const fail = (error: Error): void => { cleanup(); reject(error); };
    const onAbort = (): void => fail(Object.assign(new Error("终端连接已中断。"), { name: "AbortError" }));
    const onError = (error: Error): void => fail(error);
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      bytes += buf.length;
      if (bytes > maxBytes) { fail(new Error(`输入超过 ${Math.round(maxBytes / 1024)} KiB 限制。`)); return; }
      chunks.push(buf);
    };
    const onEnd = (): void => { cleanup(); resolve(Buffer.concat(chunks).toString("utf8")); };
    const onClose = (): void => stdin.readableEnded ? onEnd() : fail(new Error("读取标准输入时连接关闭。"));
    if (signal.aborted) { reject(Object.assign(new Error("终端连接已中断。"), { name: "AbortError" })); return; }
    if (stdin.readableEnded) { resolve(""); return; }
    if (stdin.destroyed) { reject(new Error("标准输入已关闭。")); return; }
    stdin.on("data", onData); stdin.once("end", onEnd); stdin.once("error", onError); stdin.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true }); stdin.resume();
  });
}

async function readTextSource(source: string, stdin: Readable, signal: AbortSignal, maxBytes = 512 * 1024): Promise<string> {
  const raw = source === "-"
    ? await readStreamUtf8(stdin, signal, maxBytes)
    : await fs.readFile(source, "utf8");
  return raw.replace(/^\uFEFF/, "");
}

export async function prepareExtendedAgentCommand(
  parsed: ParsedExtendedAgentCommand,
  runtime: { stdin: Readable; signal: AbortSignal; cwd?: string; env?: NodeJS.ProcessEnv }
): Promise<ProfilePilotTaskCommand> {
  const command = structuredClone(parsed.command!) as Record<string, unknown>;
  const deferred = parsed.deferred;
  if (!deferred) return command as ProfilePilotTaskCommand;

  if (deferred.contentFile) {
    const content = await readTextSource(deferred.contentFile, runtime.stdin, runtime.signal);
    if (command.action === "material.save" && !content.trim()) throw new Error("资料内容不能为空。");
    command.content = command.action === "material.save" ? content.trim() : content;
  }
  if (deferred.promptFile) {
    const prompt = (await readTextSource(deferred.promptFile, runtime.stdin, runtime.signal)).trim();
    if (!prompt) throw new Error("模板任务文本不能为空。");
    const task = command.task as Record<string, unknown>;
    task.prompt = prompt;
  }
  if (deferred.apiKeyEnv) {
    const env = runtime.env || process.env;
    const key = env[deferred.apiKeyEnv];
    if (!key || !key.trim()) throw new Error(`环境变量 ${deferred.apiKeyEnv} 未设置或为空。`);
    const input = command.input as Record<string, unknown>;
    input.apiKey = key.trim();
  }
  if (deferred.apiKeyStdin) {
    const key = (await readStreamUtf8(runtime.stdin, runtime.signal, 16 * 1024)).replace(/^\uFEFF/, "").trim();
    if (!key) throw new Error("标准输入未提供有效的 API 密钥。");
    const input = command.input as Record<string, unknown>;
    input.apiKey = key;
  }
  if (deferred.attachmentPaths) {
    const baseDir = runtime.cwd || process.cwd();
    command.paths = deferred.attachmentPaths.map(filePath => path.isAbsolute(filePath) ? filePath : path.resolve(baseDir, filePath));
  }
  return command as ProfilePilotTaskCommand;
}

export async function finalizeExtendedAgentResult(
  parsed: ParsedExtendedAgentCommand,
  data: Record<string, unknown>,
  cwd?: string
): Promise<Record<string, unknown>> {
  if (parsed.verb === "export" && parsed.deferred?.outPath && typeof data.content === "string") {
    const target = path.isAbsolute(parsed.deferred.outPath)
      ? parsed.deferred.outPath
      : path.resolve(cwd || process.cwd(), parsed.deferred.outPath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data.content, { encoding: "utf8", mode: 0o600 });
    return {
      kind: data.kind,
      format: data.format,
      ...(data.taskId ? { taskId: data.taskId } : {}),
      writtenPath: target,
      bytes: Buffer.byteLength(data.content, "utf8")
    };
  }
  return data;
}

export function formatExtendedAgentOutput(verb: ExtendedAgentVerb, data: Record<string, unknown>): string {
  if (data.dryRun === true) {
    return `[Dry Run] ${verb}\n${JSON.stringify(data, null, 2)}\n`;
  }
  if (verb === "search") {
    const results = (data.results as Array<{ taskId: string; task: { title: string; status: string }; hit: { label: string; text: string } }>) || [];
    if (!results.length) return "未找到匹配任务。\n";
    return `${results.map(item => `${item.taskId} · ${item.task.status} · ${item.task.title}\n  [${item.hit.label}] ${item.hit.text}`).join("\n")}\n共 ${data.total} 条匹配。\n`;
  }
  if (verb === "status") {
    const task = data.task as { id: string; status: string; title: string; mode?: string; model?: string; profileName: string };
    const ctx = data.context as { events: number; characters: number; approximateTokens: number; compacted: boolean } | undefined;
    const procs = (data.processes as Array<{ id: string; status: string; command?: string }>) || [];
    const related = (data.relatedTasks as Array<{ id: string; title: string; status: string }>) || [];
    const lines = [
      `${task.id} · ${task.status} · ${task.title}`,
      `Profile：${task.profileName}${task.mode ? ` · 模式：${task.mode}` : ""}${task.model ? ` · 模型：${task.model}` : ""}`
    ];
    if (ctx) lines.push(`上下文：${ctx.events} 条事件 · ${ctx.characters} 字符（约 ${ctx.approximateTokens} tokens）${ctx.compacted ? " · 已压缩" : ""}`);
    if (procs.length) lines.push(`后台进程（${procs.length}）：${procs.map(p => `${p.id} [${p.status}]`).join(", ")}`);
    if (related.length) lines.push(`关联任务（${related.length}）：${related.map(r => `${r.id} (${r.status})`).join(", ")}`);
    return `${lines.join("\n")}\n`;
  }
  if (verb === "queue") {
    const queue = (data.queue as Array<{ id: string; message: string; createdAt: string }>) || [];
    if (!queue.length) return "消息队列为空。\n";
    return `${queue.map((entry, idx) => `${idx + 1}. ${entry.id} · ${entry.createdAt} · ${entry.message}`).join("\n")}\n`;
  }
  if (verb === "permissions") {
    const rules = (data.rules as Array<{ id: string; kind: string; label: string }>) || [];
    if (!rules.length) return "当前没有会话级授权规则。\n";
    return `${rules.map(rule => `${rule.id} · [${rule.kind}] ${rule.label}`).join("\n")}\n`;
  }
  if (verb === "delete") return `已删除任务：${String(data.id)}\n`;
  if (verb === "focus") return `已聚焦任务浏览器：${String(data.id)}\n`;
  if (verb === "compact") return `上下文已压缩：${String(data.beforeCharacters)} -> ${String(data.afterCharacters)} 字符。\n`;
  if (verb === "rewind") return `对话已回退。原用户草稿：\n${String(data.draft || "")}\n`;
  if (verb === "models") {
    const models = (data.models as string[]) || [];
    return models.length ? `${models.join("\n")}\n` : "未返回可用模型。\n";
  }
  if (verb === "test-connection" || (verb === "jev" && typeof data.message === "string")) {
    return `${String(data.message)}\n`;
  }
  if (verb === "export") {
    if (typeof data.writtenPath === "string") return `已导出（${String(data.kind)}，${String(data.bytes)} 字节）：${data.writtenPath}\n`;
    return `${String(data.content || "")}${String(data.content || "").endsWith("\n") ? "" : "\n"}`;
  }
  if (verb === "usage") {
    const totals = data.totals as { input: number; output: number; total: number };
    const costs = data.costs as { calls: number; amounts: Array<{ currency: string; min: number; max: number }> };
    const costText = costs.amounts.length
      ? costs.amounts.map(a => `${a.currency === "CNY" ? "¥" : "$"}${a.min.toFixed(6)}${Math.abs(a.max - a.min) > 1e-10 ? `–${a.max.toFixed(6)}` : ""}`).join(" + ")
      : "—";
    return `Token 用量（${String(data.source)}）：合计 ${totals.total}（输入 ${totals.input} · 输出 ${totals.output}）\n估算费用（${costs.calls} 次已计价调用）：${costText}\n`;
  }
  if (verb === "skills") {
    const skills = (data.skills as Array<{ id: string; version: string; title: string }>) || [];
    const issues = (data.issues as string[]) || [];
    const lines = skills.length ? skills.map(s => `${s.id}@${s.version} · ${s.title}`) : ["未发现内置任务 Skill。"];
    if (issues.length) lines.push(`警告：\n${issues.map(i => `  - ${i}`).join("\n")}`);
    return `${lines.join("\n")}\n`;
  }
  if (verb === "memory") {
    const mem = data.memory as { profileId: string; enabled: boolean; busy: boolean; files: Array<{ name: string; revision: string; updatedAt: string }> } | undefined;
    if (!mem) return `${JSON.stringify(data, null, 2)}\n`;
    const header = `Profile ${mem.profileId} · 记忆${mem.enabled ? "已启用" : "已停用"}${mem.busy ? "（运行中只读）" : ""}`;
    const files = mem.files.length ? mem.files.map(f => `  - ${f.name} · ${f.revision.slice(0, 12)} · ${f.updatedAt}`) : ["  （无记忆文件）"];
    return `${[header, ...files].join("\n")}\n`;
  }
  if (verb === "material" && Array.isArray(data.materials)) {
    const mats = data.materials as Array<{ id: string; name: string; scope: string; version: number }>;
    return mats.length ? `${mats.map(m => `${m.id} · v${m.version} · ${m.name}${m.scope ? ` (${m.scope})` : ""}`).join("\n")}\n` : "暂无个人资料。\n";
  }
  if (verb === "template" && Array.isArray(data.templates)) {
    const tpls = data.templates as Array<{ id: string; name: string; updatedAt: string }>;
    return tpls.length ? `${tpls.map(t => `${t.id} · ${t.name} · ${t.updatedAt}`).join("\n")}\n` : "暂无任务模板。\n";
  }
  if (verb === "attachment" && Array.isArray(data.attachments)) {
    const files = data.attachments as Array<{ id: string; name: string; size: number }>;
    return files.length ? `${files.map(f => `${f.id} · ${f.name} (${f.size} B)`).join("\n")}\n` : "暂无附件。\n";
  }
  if (verb === "artifact" && data.preview) {
    const preview = data.preview as { name: string; mime: string; text?: string; truncated?: boolean };
    return `${preview.name} (${preview.mime})${preview.truncated ? " [已截断]" : ""}\n${preview.text ?? "[二进制预览，请使用 --json 读取 dataUrl]"}\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}
