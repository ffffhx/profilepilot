import type { ReviewReport, ReviewReportInfo, ReviewSettings, ReviewSnapshot } from "../shared/review";
import type { ParsedReviewCliCommand } from "./review-cli-parse";
import type { ReviewScheduleHints } from "./schedules-review-hints";

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function reviewCliHelpText(): string {
  return `ppilot review · 自动使用复盘命令（兼容 ppilot reviews）

用法：
  ppilot review status [--json]
  ppilot review configure [选项] [--dry-run] [--json]
  ppilot review enable [--dry-run] [--json]
  ppilot review disable [--dry-run] [--json]
  ppilot review reset [--dry-run] --yes [--json]
  ppilot review run <daily|weekly> [--wait] [--timeout <秒>] [--dry-run] [--json]
  ppilot review reports [--kind daily|weekly] [--status complete|failed|running] [--limit <N>] [--json]  （别名：list）
  ppilot review report <报告ID> [--json]                                                                 （别名：show）
  ppilot review feedback <报告ID> <建议ID> <accepted|dismissed|existing|pending> [--note <备注>] [--json]
  ppilot review feedback list [--json]
  ppilot review save-template <报告ID> <建议ID> [--dry-run] [--json]                                     （别名：to-template / template）
  ppilot review export-workflow <报告ID> <建议ID> [--redacted] [--out <路径>] [--dry-run] [--json]
  ppilot review export [<报告ID>|--latest|--snapshot] [--format json|markdown] [--no-evidence] [--out <路径>] [--dry-run] [--json]

configure 选项：
  --enable | --disable                  开启或关闭自动复盘
  --time <HH:MM>                        每日复盘时间（24 小时制，如 21:00）
  --timezone <IANA时区>                 时区（如 Asia/Shanghai）
  --weekly-day <0-6|sun..sat>           每周整理日（0/sun=周日 .. 6/sat=周六）
  --source <来源=on|off>                单项开关来源（trace|profilepilot|codex|claude，可多次传入）
  --sources <来源列表>                   显式指定启用来源的逗号列表（如 trace,profilepilot）
  --dry-run                             仅校验并预览生效配置与下次窗口，不写入

说明：
  - 本机 Codex 与 Claude Code 会话默认关闭，仅在显式开启后读取有限片段并脱敏分析。
  - review export 始终执行脱敏导出（隐藏密钥/令牌/连接串/邮箱/电话/本机目录路径）；可用 --out 写入本地文件（权限 0600）。
  - review reset 仅重置自动复盘安排为默认值（不删除已有报告和反馈），需显式传入 --yes 或先用 --dry-run 预览。
`;
}

function formatSettingsSummary(settings: ReviewSettings, hints?: ReviewScheduleHints): string {
  const sources = Object.entries(settings.sources)
    .map(([key, enabled]) => `${key}=${enabled ? "on" : "off"}`)
    .join(", ");
  const lines = [
    `自动复盘：${settings.enabled ? "已开启" : "已关闭"}`,
    `每日时间：${settings.time} · 时区：${settings.timezone} · 每周整理：${WEEKDAY_LABELS[settings.weeklyDay] ?? settings.weeklyDay}`,
    `记录来源：${sources}`
  ];
  if (hints) {
    lines.push(`下次日报：${hints.daily.nextWindow.localUntil} · 下次周报：${hints.weekly.nextWindow.localUntil}`);
    lines.push(`说明：${hints.hint}`);
  }
  return lines.join("\n");
}

function formatSingleReport(report: ReviewReport): string {
  const lines = [
    `${report.kind === "daily" ? "每日复盘" : "每周整理"} (${report.id}) · ${report.status}`,
    `范围：${report.from} — ${report.until}`,
    `摘要：${report.summary}`
  ];
  if (report.findings?.length) {
    lines.push("建议：");
    for (const finding of report.findings) {
      lines.push(`  - [${finding.kind}/${finding.confidence}] ${finding.title} (${finding.id})`, `    建议：${finding.suggestion}`);
    }
  } else {
    lines.push("建议：无新增建议。");
  }
  return `${lines.join("\n")}\n`;
}

export function formatReviewOutput(parsed: ParsedReviewCliCommand, data: Record<string, unknown>): string {
  const action = parsed.command?.action;
  if (parsed.localView === "feedback-list") {
    const list = Array.isArray(data.feedback) ? data.feedback as ReviewSnapshot["feedback"] : [];
    if (!list.length) return "暂无已保存的复盘反馈。\n";
    return `${list.map((item) => `[${item.value}] ${item.title} (${item.key}) · ${item.at}${item.note ? `\n  备注：${item.note}` : ""}`).join("\n")}\n`;
  }
  if (action === "task.review.status") {
    const snap = data as unknown as ReviewSnapshot & { hints?: ReviewScheduleHints };
    const lines = [
      formatSettingsSummary(snap.settings, snap.hints),
      `模型：${snap.configured ? snap.model : "尚未配置密钥"} · 运行状态：${snap.running ? "进行中" : "空闲"}`,
      `报告总数：${snap.reports.length} · 反馈总数：${snap.feedback.length}`
    ];
    if (snap.error) lines.push(`注意：${snap.error}`);
    return `${lines.join("\n")}\n`;
  }
  if (action === "task.review.configure" || action === "task.review.reset") {
    if (data.dryRun) {
      const proposed = data.proposed as ReviewSettings;
      return `[Dry Run] ${data.reset ? "重置" : "更新"}复盘配置预览（${data.changed ? "有变更" : "无变更"}，未写入）：\n${formatSettingsSummary(proposed, data.hints as ReviewScheduleHints | undefined)}\n`;
    }
    const snap = data as unknown as ReviewSnapshot & { hints?: ReviewScheduleHints; reset?: boolean };
    return `${snap.reset ? "复盘配置已重置为默认值：" : "复盘配置已保存："}\n${formatSettingsSummary(snap.settings, snap.hints)}\n`;
  }
  if (action === "task.review.run") {
    if (data.dryRun) {
      const win = data.window as { key?: string; from?: string; until?: string };
      return `[Dry Run] 将运行 ${String(data.kind)} 复盘（窗口 ${win?.key || ""}：${win?.from || ""} — ${win?.until || ""}），当前模型：${String(data.model || "未配置")}。\n`;
    }
    if (data.report && typeof data.report === "object") return formatSingleReport(data.report as ReviewReport);
    return "已触发复盘，正在后台运行。可使用 ppilot review status 或 ppilot review reports 查看进度。\n";
  }
  if (action === "task.review.reports") {
    const reports = Array.isArray(data.reports) ? data.reports as ReviewReportInfo[] : [];
    if (!reports.length) return "没有匹配的复盘报告。\n";
    return `${reports.map((row) => `${row.id} · [${row.kind}/${row.status}] ${row.from} — ${row.until}\n  ${row.summary}`).join("\n\n")}\n`;
  }
  if (action === "task.review.report") return formatSingleReport(data as unknown as ReviewReport);
  if (action === "task.review.feedback") return "复盘反馈已保存，后续复盘将自动参考。\n";
  if (action === "task.review.save_template") {
    const tpl = data.template as { id?: string; name?: string } | undefined;
    return data.dryRun
      ? `[Dry Run] 将保存为任务模板「${tpl?.name || ""}」（未写入）。\n`
      : `已保存为任务模板「${tpl?.name || ""}」${tpl?.id ? ` (${tpl.id})` : ""}。\n`;
  }
  if (action === "task.review.export_workflow") {
    if (data.dryRun) return `[Dry Run] 将导出工作流草稿（${data.redacted ? "已脱敏" : "本地草稿"}）至 ${String(data.plannedPath || data.path || "")}。\n`;
    if (data.writtenPath) return `工作流草稿已写入：${String(data.writtenPath)}\n`;
    if (data.path) return `工作流草稿已保存：${String(data.path)}\n`;
    return `${String(data.content || "")}\n`;
  }
  if (action === "task.review.export") {
    if (data.dryRun) return `[Dry Run] 脱敏导出预览：scope=${String(data.scope)} format=${String(data.format)} bytes=${String(data.bytes)} redacted=true\n`;
    if (data.writtenPath) return `脱敏复盘导出已写入：${String(data.writtenPath)}（${String(data.bytes || 0)} 字节）\n`;
    const content = String(data.content || "");
    return content.endsWith("\n") ? content : `${content}\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}
