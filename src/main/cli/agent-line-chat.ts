import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ManagementTask, ProfilePilotManagementCommand, ProfilePilotTaskCommand } from "../profilepilot-management-protocol";

export interface LineChatIo {
  stdout: Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };
  stderr: Pick<NodeJS.WriteStream, "write">;
}

export interface LineChatHost {
  signal: AbortSignal;
  io: LineChatIo;
  pollMs: number;
  requestData<T>(command: ProfilePilotManagementCommand): Promise<T>;
  createCommand(profile: string, prompt: string): ProfilePilotTaskCommand;
  createTaskView(): { read(id: string): Promise<{ task: ManagementTask; hasMore: boolean }> };
  stopped(task: ManagementTask): boolean;
  taskExit(task: ManagementTask): number;
  createError(message: string, code: string, exitCode?: number): Error;
  isCliError(error: unknown): error is Error & { code: string; exitCode: number };
}

function aborted(): Error { return Object.assign(new Error("终端连接已中断。"), { name: "AbortError" }); }
function checkSignal(signal: AbortSignal): void { if (signal.aborted) throw aborted(); }

class ChatInput {
  readonly lines: Array<{ text: string; decisionId?: string }> = [];
  decisionId?: string;
  closed = false;
  private wake?: () => void;
  private reader: Interface;
  constructor(private stdin: Readable & { isTTY?: boolean }, io: LineChatIo, interrupt: () => void) {
    this.reader = createInterface({ input: stdin, output: io.stdout as Writable, terminal: Boolean(stdin.isTTY && io.stdout.isTTY) });
    this.reader.on("line", text => { this.lines.push({ text, decisionId: this.decisionId }); this.wake?.(); });
    this.reader.on("close", () => { this.closed = true; this.wake?.(); });
    this.reader.on("SIGINT", interrupt);
  }
  async wait(signal: AbortSignal, ms?: number): Promise<void> {
    checkSignal(signal);
    if (this.lines.length || this.closed) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => { clearTimeout(timer); this.wake = undefined; signal.removeEventListener("abort", cancel); };
      const finish = (): void => { cleanup(); resolve(); };
      const cancel = (): void => { cleanup(); reject(aborted()); };
      this.wake = finish;
      signal.addEventListener("abort", cancel, { once: true });
      if (ms !== undefined) timer = setTimeout(finish, ms);
    });
  }
  close(): void { this.reader.close(); this.reader.removeAllListeners(); this.stdin.pause(); }
}

async function chooseChatProfile(host: LineChatHost, input: ChatInput): Promise<string | undefined> {
  const result = await host.requestData<{ profiles: Array<{ id: string; name: string; source: string; agent_access: string }> }>({ action: "profile.list" });
  const profiles = result.profiles.filter(profile => profile.agent_access !== "blocked" && ["isolated", "native"].includes(profile.source));
  if (!profiles.length) throw host.createError("没有可用的 Agent Profile。请先在桌面应用中创建 Profile 或允许 Agent 连接。", "NO_AGENT_PROFILE");
  host.io.stdout.write(`选择本次对话使用的 Profile：\n${profiles.map((profile, index) => `  ${index + 1}. ${profile.name} (${profile.id})`).join("\n")}\n`);
  for (;;) {
    host.io.stdout.write("Profile 编号或名称（/exit 退出）> ");
    while (!input.lines.length && !input.closed) await input.wait(host.signal);
    checkSignal(host.signal);
    if (!input.lines.length) return;
    const choice = input.lines.shift()!.text.trim();
    if (choice === "/exit") return;
    if (choice === "/help") { host.io.stdout.write("输入列表编号、唯一名称或完整 ID 选择 Profile；选择后即可输入任务并与 Agent 对话。\n"); continue; }
    const number = /^[1-9]\d*$/.test(choice) ? Number(choice) : NaN;
    const byId = profiles.find(profile => profile.id === choice);
    const matches = profiles.filter(profile => profile.name === choice);
    const selected = byId || (Number.isSafeInteger(number) ? profiles[number - 1] : matches.length === 1 ? matches[0] : undefined);
    if (selected) { host.io.stdout.write(`已选择：${selected.name}\n`); return selected.id; }
    host.io.stderr.write("请选择列表中的编号、唯一名称或完整 ID。\n");
  }
}

export async function runLineChat(
  options: { id?: string; profile?: string; prompt?: string },
  host: LineChatHost,
  stdin: Readable & { isTTY?: boolean },
  interrupt: () => void,
  rememberId: (id: string) => void
): Promise<number> {
  const input = new ChatInput(stdin, host.io, interrupt);
  let id = options.id;
  let profile = options.profile;
  let task: ManagementTask | undefined;
  let view = host.createTaskView();
  let promptKey = "";
  host.io.stdout.write("ppilot · ProfilePilot Agent\n输入 /help 查看命令，Ctrl+C 或 /exit 退出连接。\n");
  try {
    if (!id && !profile) {
      profile = await chooseChatProfile(host, input);
      if (!profile) return 0;
    }
    if (id) rememberId(id);
    else if (options.prompt) {
      task = (await host.requestData<{ task: ManagementTask }>(host.createCommand(profile!, options.prompt))).task;
      id = task.id; rememberId(id);
    }
    for (;;) {
      checkSignal(host.signal);
      let more = false;
      if (id) { const page = await view.read(id); task = page.task; more = page.hasMore; }
      if (more) continue;
      if (input.closed && !input.lines.length) return task ? host.taskExit(task) : 0;
      const ready = !task || host.stopped(task);
      const key = ready ? task?.pending?.id || task?.status || "new" : "running";
      input.decisionId = ready ? task?.pending?.id : undefined;
      if (key !== promptKey) {
        const message = !task ? "任务 > " : task.pending?.kind === "confirmation" ? "确认操作？输入 yes 或 no > "
          : task.pending?.kind === "handoff" ? "请完成浏览器操作，输入 yes 交还浏览器 > "
          : task.pending ? "回复 > " : ready ? "继续任务的消息（或 /exit）> " : "运行中，可输入补充说明或 /pause。\n";
        host.io.stdout.write(message); promptKey = key;
      }
      if (!input.lines.length) { await input.wait(host.signal, host.pollMs); continue; }
      const submitted = input.lines.shift()!;
      const line = submitted.text.trim();
      if (!line) { promptKey = ""; continue; }
      const [slash, ...rest] = line.split(/\s+/);
      if (slash === "/exit") return task ? host.taskExit(task) : 0;
      if (slash === "/help") { host.io.stdout.write("/pause 暂停 · /resume [说明] 继续 · /cancel 取消任务 · /exit 退出连接\n普通文本会创建任务、回复问题或继续当前任务；确认操作需输入 yes/no。\n"); promptKey = ""; continue; }
      try {
        let command: ProfilePilotTaskCommand;
        // A queued answer belongs to the decision shown when it was typed.
        // After another answer clears that decision it must not become a new
        // instruction that resumes or steers the task.
        if (!line.startsWith("/") && submitted.decisionId && submitted.decisionId !== task?.pending?.id) {
          throw host.createError("刚才的问题已处理，旧的回复不会作为新任务指令执行。请根据当前状态重新输入。", "STALE_CHAT_DECISION", 2);
        }
        if (line.startsWith("/")) {
          if (!["/pause", "/resume", "/cancel"].includes(slash)) throw host.createError("未知命令，输入 /help 查看帮助。", "INVALID_CHAT_COMMAND", 2);
          if (!id) throw host.createError("请先输入任务文本。", "NO_ACTIVE_TASK", 2);
          if (slash !== "/resume" && rest.length) throw host.createError(`${slash} 不接受参数。`, "INVALID_CHAT_COMMAND", 2);
          command = { action: "task.control", id, control: slash.slice(1) as "pause" | "resume" | "cancel", ...(rest.length ? { message: rest.join(" ") } : {}) };
        } else if (!id) command = host.createCommand(profile!, line);
        else if (task?.pending) {
          if (!ready) throw host.createError("正在结束当前执行，请等待出现回复提示后再操作。", "TASK_DRAINING");
          const pending = task.pending;
          if (submitted.decisionId !== pending.id) throw host.createError("待回复的问题已改变，请阅读当前问题后重新输入。之前输入的文本不会批准新操作。", "STALE_CHAT_DECISION", 2);
          if (pending.kind === "confirmation" || pending.kind === "handoff") {
            if (!/^(yes|no)$/i.test(line) || pending.kind === "handoff" && !/^yes$/i.test(line)) {
              throw host.createError(pending.kind === "handoff" ? "交还浏览器需要明确输入 yes；尚未完成可用 /exit 离开。" : "请明确输入 yes 或 no；空白和其他文本不会批准操作。", "EXPLICIT_APPROVAL_REQUIRED", 2);
            }
            command = { action: "task.reply", id, decisionId: pending.id, answer: "", approved: /^yes$/i.test(line) };
          } else command = { action: "task.reply", id, decisionId: pending.id, answer: line };
        } else command = { action: "task.control", id, control: ready ? "resume" : "queue", message: line, requestId: randomUUID() };
        input.decisionId = undefined;
        const result = await host.requestData<{ task: ManagementTask }>(command);
        task = result.task;
        if (!id) { id = task.id; rememberId(id); view = host.createTaskView(); }
      } catch (error) {
        if (!host.isCliError(error)) throw error;
        host.io.stderr.write(`[ProfilePilot] ${error.message} (${error.code})\n`);
      }
      promptKey = "";
    }
  } finally { input.close(); }
}
