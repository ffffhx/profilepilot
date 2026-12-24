import path from "node:path";
import { z } from "zod";
import { DEVICE_ONLY_PROFILE_ID } from "../../shared/tasks";
import { ProfileManagerError } from "../profile-manager-error";
import {
  formatRedactedReviewMarkdown,
  formatRedactedWorkflowMarkdown,
  redactReviewReport,
  redactReviewSnapshot
} from "../review/export";
import { reviewWindow } from "../review/schedule";
import { reviewSettingsPatchSchema, workflowTemplatePrompt } from "../review/service";
import { computeReviewHints, defaultReviewSettings } from "../schedules-review-hints";
import type { TaskService } from "./service";

const uuid = z.string().uuid();
const findingIdSchema = z.string().regex(/^[a-f0-9]{24}$/);
const reviewFeedbackValue = z.enum(["accepted", "dismissed", "existing", "pending"]);
const reviewKindSchema = z.enum(["daily", "weekly"]);
const reviewStatusFilter = z.enum(["complete", "failed", "running"]);

const exportFields = {
  id: uuid.optional(),
  latest: z.boolean().optional(),
  scope: z.enum(["report", "snapshot"]).optional(),
  format: z.enum(["json", "markdown"]).optional(),
  includeEvidence: z.boolean().optional(),
  dryRun: z.boolean().optional()
};

const reviewCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("task.review.status") }).strict(),
  z.object({ action: z.literal("review.status") }).strict(),
  z.object({ action: z.literal("task.review.configure"), input: reviewSettingsPatchSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("review.configure"), input: reviewSettingsPatchSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.review.reset"), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("review.reset"), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.review.run"), kind: reviewKindSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("review.run"), kind: reviewKindSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.review.reports"), kind: reviewKindSchema.optional(), status: reviewStatusFilter.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal("review.reports"), kind: reviewKindSchema.optional(), status: reviewStatusFilter.optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal("task.review.report"), id: uuid }).strict(),
  z.object({ action: z.literal("review.report"), id: uuid }).strict(),
  z.object({ action: z.literal("task.review.feedback"), id: uuid, findingId: findingIdSchema, value: reviewFeedbackValue, note: z.string().max(1000).optional() }).strict(),
  z.object({ action: z.literal("review.feedback"), id: uuid, findingId: findingIdSchema, value: reviewFeedbackValue, note: z.string().max(1000).optional() }).strict(),
  z.object({ action: z.literal("task.review.save_template"), id: uuid, findingId: findingIdSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("review.save_template"), id: uuid, findingId: findingIdSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.review.export_workflow"), id: uuid, findingId: findingIdSchema, redacted: z.boolean().optional(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("review.export_workflow"), id: uuid, findingId: findingIdSchema, redacted: z.boolean().optional(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.review.export"), ...exportFields }).strict(),
  z.object({ action: z.literal("review.export"), ...exportFields }).strict()
]);

export type ReviewManagementCommand = z.infer<typeof reviewCommandSchema>;

export function isReviewManagementAction(action: unknown): boolean {
  return typeof action === "string" && (action.startsWith("review.") || action.startsWith("task.review."));
}

export function parseReviewManagementCommand(input: unknown): ReviewManagementCommand {
  try {
    return reviewCommandSchema.parse(input);
  } catch {
    throw new ProfileManagerError("复盘命令参数无效，请检查 ID、时区、来源或导出参数。", "TASK_COMMAND_INVALID");
  }
}

export function executeReviewManagementCommand(
  command: ReviewManagementCommand,
  service: TaskService
): unknown {
  const nowMs = service.dependencies.clock?.() ?? Date.now();
  const action = command.action.startsWith("task.") ? command.action.slice(5) : command.action;

  if (action === "review.status") {
    const snapshot = service.reviews.snapshot();
    return { ...snapshot, hints: computeReviewHints(snapshot.settings, snapshot.reports, nowMs) };
  }

  if (action === "review.configure") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.configure" | "review.configure" }>;
    if (cmd.dryRun) {
      const preview = service.reviews.previewConfigure(cmd.input);
      const snapshot = service.reviews.snapshot();
      return { dryRun: true, ...preview, hints: computeReviewHints(preview.proposed, snapshot.reports, nowMs) };
    }
    const snapshot = service.reviews.configure(cmd.input);
    return { ...snapshot, hints: computeReviewHints(snapshot.settings, snapshot.reports, nowMs) };
  }

  if (action === "review.reset") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.reset" | "review.reset" }>;
    const defaults = defaultReviewSettings();
    if (cmd.dryRun) {
      const preview = service.reviews.previewConfigure(defaults);
      const snapshot = service.reviews.snapshot();
      return { dryRun: true, reset: true, ...preview, hints: computeReviewHints(preview.proposed, snapshot.reports, nowMs) };
    }
    const snapshot = service.reviews.configure(defaults);
    return { ...snapshot, reset: true, hints: computeReviewHints(snapshot.settings, snapshot.reports, nowMs) };
  }

  if (action === "review.run") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.run" | "review.run" }>;
    const current = service.reviews.snapshot();
    if (cmd.dryRun) {
      const window = reviewWindow(current.settings, cmd.kind, nowMs);
      return {
        dryRun: true,
        kind: cmd.kind,
        running: current.running,
        configured: current.configured,
        model: current.model,
        settings: current.settings,
        window: { key: window.key, from: new Date(window.from).toISOString(), until: new Date(window.until).toISOString() },
        hints: computeReviewHints(current.settings, current.reports, nowMs)
      };
    }
    if (current.running) throw new ProfileManagerError("已有复盘正在进行，请读取状态等待完成。", "REVIEW_ALREADY_RUNNING");
    // Analysis outlives one socket request. Reconcile through status/report;
    // a transport timeout never launches a second analysis automatically.
    void service.reviews.run(cmd.kind).catch(() => {});
    const after = service.reviews.snapshot();
    return { ...after, hints: computeReviewHints(after.settings, after.reports, nowMs) };
  }

  if (action === "review.reports") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.reports" | "review.reports" }>;
    const snapshot = service.reviews.snapshot();
    const filtered = snapshot.reports.filter((item) => {
      if (cmd.kind && item.kind !== cmd.kind) return false;
      if (cmd.status && item.status !== cmd.status) return false;
      return true;
    });
    return {
      reports: cmd.limit ? filtered.slice(0, cmd.limit) : filtered,
      total: filtered.length,
      running: snapshot.running,
      timezone: snapshot.settings.timezone
    };
  }

  if (action === "review.report") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.report" | "review.report" }>;
    return service.reviews.report(cmd.id);
  }

  if (action === "review.feedback") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.feedback" | "review.feedback" }>;
    return service.reviews.feedback(cmd.id, cmd.findingId, cmd.value, cmd.note);
  }

  if (action === "review.save_template") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.save_template" | "review.save_template" }>;
    if (cmd.dryRun) {
      const report = service.reviews.report(cmd.id);
      const finding = report.findings.find((item) => item.id === cmd.findingId);
      if (!finding?.workflow) throw new ProfileManagerError("该建议没有工作流草稿。", "REVIEW_WORKFLOW_MISSING");
      return {
        dryRun: true,
        template: {
          name: finding.title.trim().slice(0, 100) || "复盘工作流模板",
          task: { prompt: workflowTemplatePrompt(finding).slice(0, 30000), profileId: DEVICE_ONLY_PROFILE_ID }
        }
      };
    }
    return { template: service.reviews.saveAsTemplate(cmd.id, cmd.findingId) };
  }

  if (action === "review.export_workflow") {
    const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.export_workflow" | "review.export_workflow" }>;
    const report = service.reviews.report(cmd.id);
    const finding = report.findings.find((item) => item.id === cmd.findingId);
    if (!finding?.workflow) throw new ProfileManagerError("该建议没有工作流草稿。", "REVIEW_WORKFLOW_MISSING");
    if (cmd.redacted) {
      const { content, redactionStats } = formatRedactedWorkflowMarkdown(report, finding);
      const plannedPath = path.join(service.reviews.directory, "drafts", `${report.id}-${finding.id}-redacted.md`);
      return { ...(cmd.dryRun ? { dryRun: true } : {}), redacted: true, reportId: report.id, findingId: finding.id, plannedPath, content, redactionStats };
    }
    if (cmd.dryRun) {
      const { content } = formatRedactedWorkflowMarkdown(report, finding);
      return { dryRun: true, redacted: false, reportId: report.id, findingId: finding.id, path: path.join(service.reviews.directory, "drafts", `${report.id}-${finding.id}.md`), previewLength: content.length };
    }
    const exported = service.reviews.exportWorkflow(cmd.id, cmd.findingId);
    return { ...exported, redacted: false, reportId: report.id, findingId: finding.id };
  }

  const cmd = command as Extract<ReviewManagementCommand, { action: "task.review.export" | "review.export" }>;
  const scope = cmd.scope || "report";
  const format = cmd.format || "json";
  if (scope === "snapshot") {
    const { snapshot, redactionStats } = redactReviewSnapshot(service.reviews.snapshot());
    const content = format === "markdown"
      ? [
          "# 使用复盘概览（脱敏导出）",
          "",
          `- 自动复盘：${snapshot.settings.enabled ? "已开启" : "已关闭"}`,
          `- 每日时间：${snapshot.settings.time}（${snapshot.settings.timezone}）`,
          `- 模型：${snapshot.model || "未配置"}`,
          `- 报告数量：${snapshot.reports.length}`,
          `- 反馈记录：${snapshot.feedback.length}`,
          "",
          "## 报告列表",
          ...(snapshot.reports.length
            ? snapshot.reports.map((row) => `- [${row.kind}/${row.status}] ${row.id} (${row.from} — ${row.until}): ${row.summary}`)
            : ["- 暂无报告"]),
          ""
        ].join("\n")
      : JSON.stringify(snapshot, null, 2);
    return {
      ...(cmd.dryRun ? { dryRun: true } : {}),
      redacted: true,
      scope: "snapshot",
      format,
      bytes: Buffer.byteLength(content, "utf8"),
      redactionStats,
      ...(cmd.dryRun ? {} : { content, ...(format === "json" ? { snapshot } : {}) })
    };
  }

  const snap = service.reviews.snapshot();
  const targetId = cmd.id || snap.reports.find((row) => row.status === "complete")?.id || snap.reports[0]?.id;
  if (!targetId) throw new ProfileManagerError("尚无可供导出的复盘报告。", "REVIEW_REPORT_NOT_FOUND");
  const rawReport = service.reviews.report(targetId);
  const { report: redactedReport, redactionStats } = redactReviewReport(rawReport, { includeEvidence: cmd.includeEvidence !== false });
  const content = format === "markdown" ? formatRedactedReviewMarkdown(redactedReport) : JSON.stringify(redactedReport, null, 2);
  return {
    ...(cmd.dryRun ? { dryRun: true } : {}),
    redacted: true,
    scope: "report",
    format,
    reportId: redactedReport.id,
    bytes: Buffer.byteLength(content, "utf8"),
    redactionStats,
    ...(cmd.dryRun ? {} : { content, ...(format === "json" ? { report: redactedReport } : {}) })
  };
}
