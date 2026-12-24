import type { ScheduleCatchUpPolicy, ScheduleRepeat, TaskSchedule } from "../shared/tasks";
import type { ScheduleHints } from "./schedules-review-hints";

const REPEAT_LABELS: Record<ScheduleRepeat, string> = { once: "仅一次", daily: "每天", weekdays: "工作日", weekly: "每周" };
const CATCH_UP_LABELS: Record<ScheduleCatchUpPolicy, string> = {
  skip: "跳过错过时间（5 分钟宽限）",
  run_within_window: "唤醒后补跑（6 小时内）"
};

export function scheduleCliHelpText(): string {
  return `ppilot schedule · 定时任务管理命令（兼容 ppilot schedules）

用法：
  ppilot schedule list [--enabled|--disabled] [--missed] [--json]
  ppilot schedule get <计划ID> [--json]
  ppilot schedule save [选项] [--dry-run] [--json]          （别名：create / update）
  ppilot schedule enable <计划ID> [--dry-run] [--json]
  ppilot schedule disable <计划ID> [--dry-run] [--json]     （别名：pause）
  ppilot schedule run <计划ID> [--dry-run] [--json]         （别名：trigger）
  ppilot schedule delete <计划ID> [--dry-run] --yes [--json] （别名：remove）

save / create / update 选项：
  --id <UUID>                          编辑已有计划（支持局部更新，未传字段沿用原值）
  --name <名称>                         计划名称（新建必填，1-100 字符）
  --prompt <文本>                       任务提示词（新建必填，与 --prompt-file 二选一）
  --prompt-file <路径|->                从 UTF-8 文件或标准输入(-)读取任务提示词
  --profile <名称|ID|__device__|none>   执行 Profile（默认 __device__ 不绑定浏览器）
  --at <ISO时间|YYYY-MM-DDTHH:MM>       执行时间（支持 ISO 8601 或按 --timezone 解析的本地时间）
  --timezone <IANA时区>                 时区（如 Asia/Shanghai、America/New_York；默认本机时区）
  --repeat <once|daily|weekdays|weekly> 重复频率（默认 once）
  --catch-up <skip|run_within_window>   错过计划策略（skip 跳过 / run_within_window 6 小时内补跑）
  --enabled | --disabled                启用或停用（新建默认启用）
  --authorization <说明>                任务授权说明
  --mode <manual|plan|acceptEdits>      权限模式
  --model <模型名>                       覆盖模型名称
  --minutes <1..1440>                   运行时间上限（分钟）
  --actions <1..10000>                  操作次数上限
  --budget <USD>                        预算上限（大于 0，最多 1000 USD）
  --material-id <ID>                    附加资料 ID（可重复指定）
  --attachment-id <ID>                  附加文件 ID（可重复指定）
  --item <文本>                         预设检查项（可重复指定）
  --dry-run                             仅校验参数并预览解析后的本地/UTC 时间与补跑策略，不写入

说明：
  - 定时任务仅在 ProfilePilot 本机应用运行时触发；重新启用已过期的暂停计划会自动推进至下一个有效时间点。
  - 删除属于破坏性操作，必须显式传入 --yes；使用 --dry-run 可先预览待删除的计划。
`;
}

export function formatScheduleBlock(schedule: TaskSchedule, hints?: ScheduleHints): string {
  const lines = [
    `${schedule.name} (${schedule.id}) · ${schedule.enabled ? "已启用" : "已停用"}${hints?.missed ? " · 已错过计划" : ""}`,
    `  执行时间：${hints?.localAt || schedule.at} (${schedule.at})`,
    `  频率与策略：${REPEAT_LABELS[schedule.repeat] || schedule.repeat} · ${CATCH_UP_LABELS[hints?.catchUpPolicy || schedule.catchUpPolicy || "skip"]}`,
    `  目标 Profile：${schedule.task.profileId || "__device__"}`,
    `  任务内容：${schedule.task.prompt.slice(0, 160)}${schedule.task.prompt.length > 160 ? "…" : ""}`
  ];
  if (hints?.nextOccurrenceAt && hints.nextOccurrenceAt !== schedule.at) {
    lines.push(`  下次预计：${hints.nextOccurrenceAt}`);
  }
  if (schedule.lastRunAt || schedule.lastTaskId) {
    lines.push(`  上次执行：${schedule.lastRunAt || "-"}${schedule.lastTaskId ? ` · 任务 ${schedule.lastTaskId}` : ""}`);
  }
  if (hints?.hint) lines.push(`  提示：${hints.hint}`);
  return lines.join("\n");
}

export function formatScheduleSuccess(action: string, data: Record<string, unknown>): string {
  if (action === "schedule.list") {
    const items = Array.isArray(data.items) ? data.items as Array<{ schedule: TaskSchedule; hints?: ScheduleHints }> : [];
    const summary = data.summary as { total?: number; enabled?: number; disabled?: number; missed?: number } | undefined;
    if (!items.length) return "没有匹配的定时任务。\n";
    const header = summary
      ? `共 ${summary.total ?? items.length} 个定时任务（启用 ${summary.enabled ?? 0} · 停用 ${summary.disabled ?? 0} · 错过 ${summary.missed ?? 0}）：\n`
      : "";
    return `${header}${items.map((item) => formatScheduleBlock(item.schedule, item.hints)).join("\n\n")}\n`;
  }
  if (action === "schedule.get") {
    return `${formatScheduleBlock(data.schedule as TaskSchedule, data.hints as ScheduleHints | undefined)}\n`;
  }
  if (action === "schedule.save") {
    const prefix = data.dryRun ? "[Dry Run] 定时任务校验通过（未写入）：\n" : data.created ? "定时任务已创建：\n" : "定时任务已更新：\n";
    return `${prefix}${formatScheduleBlock(data.schedule as TaskSchedule, data.hints as ScheduleHints | undefined)}\n`;
  }
  if (action === "schedule.set_enabled") {
    const schedule = data.schedule as TaskSchedule;
    const prefix = data.dryRun
      ? `[Dry Run] 计划将${schedule.enabled ? "启用" : "停用"}${data.advancedAt ? "（已自动推进过期时间）" : ""}：\n`
      : `定时任务已${schedule.enabled ? "启用" : "停用"}${data.advancedAt ? "（已自动推进至下一个有效时间点）" : ""}：\n`;
    return `${prefix}${formatScheduleBlock(schedule, data.hints as ScheduleHints | undefined)}\n`;
  }
  if (action === "schedule.run") {
    const schedule = data.schedule as TaskSchedule;
    if (data.dryRun) {
      return `[Dry Run] 将立即触发定时任务“${schedule.name}”(${schedule.id})，使用 Profile ${schedule.task.profileId || "__device__"}。\n`;
    }
    const task = data.task as { id?: string; status?: string } | undefined;
    return `已立即触发定时任务“${schedule.name}”(${schedule.id}) -> 任务 ${task?.id || ""}（${task?.status || "queued"}）。\n查看进度：ppilot watch ${task?.id || ""}\n`;
  }
  if (action === "schedule.delete") {
    if (data.dryRun) {
      const schedule = data.schedule as TaskSchedule;
      return `[Dry Run] 将删除定时任务“${schedule.name}”(${schedule.id})。确认删除请追加 --yes 并去掉 --dry-run。\n`;
    }
    return `已删除定时任务 ${String(data.id || "")}。\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}
