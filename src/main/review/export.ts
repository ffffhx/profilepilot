import type { ReviewFinding, ReviewReport, ReviewSnapshot } from "../../shared/review";
import { redactReviewText } from "./sources";

export interface ReviewRedactionStats {
  scrubbedFields: number;
  strippedLocations: number;
  omittedDirectory: boolean;
}

/**
 * Applies full review redaction plus export-grade PII & local filesystem path scrubbing.
 * Ensures exported review reports/snapshots/workflows never leak tokens, keys, passwords,
 * credentials in URIs, emails, phone numbers, or local user home paths.
 */
export function redactExportText(value: string): string {
  return redactReviewText(value)
    // Basic HTTP auth headers
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [已隐藏]")
    // Additional secret-bearing key/value fields not already matched by redactReviewText
    .replace(
      /((?:["']?)(?:client[_-]?secret|private[_-]?key|session[_-]?token|session[_-]?id|auth[_-]?token|bearer[_-]?token|api[_-]?token|token)(?:["']?)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;\n}]+)/gi,
      "$1[已隐藏]"
    )
    // Email addresses
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[已隐藏邮箱]")
    // International phone numbers (e.g. +86 138-1234-5678, +1 (415) 555-0199)
    .replace(/(?<![\w-])\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-]?)\d{3,4}[\s.-]?\d{4}\b/g, "[已隐藏电话]")
    // Mainland China 11-digit mobile numbers (boundary-guarded against UUID/hex/timestamps)
    .replace(/(?<![0-9A-Za-z_-])1[3-9]\d{9}(?![0-9A-Za-z_-])/g, "[已隐藏电话]")
    // macOS / Linux / Windows user home paths (including segments with spaces up to delimiter)
    .replace(/(?:\/Users\/|\/home\/)[^/\s"'`<>|]+(?:\/[^\s"'`<>|]*)*/g, "[本地路径]")
    .replace(/\b[A-Za-z]:\\Users\\[^\\\s"'`<>|]+(?:\\[^\s"'`<>|]*)*/g, "[本地路径]")
    .replace(/\b[A-Za-z]:\/Users\/[^/\s"'`<>|]+(?:\/[^\s"'`<>|]*)*/g, "[本地路径]");
}

function scrubString(value: string, stats: ReviewRedactionStats): string {
  const cleaned = redactExportText(value);
  if (cleaned !== value) stats.scrubbedFields += 1;
  return cleaned;
}

function scrubFinding(finding: ReviewFinding, stats: ReviewRedactionStats): ReviewFinding {
  return {
    ...finding,
    title: scrubString(finding.title, stats),
    observation: scrubString(finding.observation, stats),
    suggestion: scrubString(finding.suggestion, stats),
    verification: scrubString(finding.verification, stats),
    evidenceIds: [...finding.evidenceIds],
    ...(finding.workflow
      ? {
          workflow: {
            when: scrubString(finding.workflow.when, stats),
            inputs: finding.workflow.inputs.map((item) => scrubString(item, stats)),
            steps: finding.workflow.steps.map((item) => scrubString(item, stats)),
            exceptions: finding.workflow.exceptions.map((item) => scrubString(item, stats)),
            done: scrubString(finding.workflow.done, stats)
          }
        }
      : {})
  };
}

export function redactReviewReport(
  report: ReviewReport,
  options: { includeEvidence?: boolean } = {}
): { report: ReviewReport; redactionStats: ReviewRedactionStats } {
  const stats: ReviewRedactionStats = { scrubbedFields: 0, strippedLocations: 0, omittedDirectory: false };
  const includeEvidence = options.includeEvidence !== false;
  const evidence = includeEvidence
    ? report.evidence.map((row) => {
        const sanitizedLocation = `${row.source}/session:${row.session.slice(0, 8)}`;
        if (row.location !== sanitizedLocation) stats.strippedLocations += 1;
        return {
          ...row,
          label: scrubString(row.label, stats),
          text: scrubString(row.text, stats),
          location: sanitizedLocation
        };
      })
    : [];
  if (!includeEvidence && report.evidence.length > 0) {
    stats.strippedLocations += report.evidence.length;
  }

  const redacted: ReviewReport = {
    id: report.id,
    key: report.key,
    kind: report.kind,
    from: report.from,
    until: report.until,
    createdAt: report.createdAt,
    status: report.status,
    summary: scrubString(report.summary, stats),
    coverage: report.coverage.map((item) => ({
      ...item,
      note: scrubString(item.note, stats)
    })),
    findings: report.findings.map((finding) => scrubFinding(finding, stats)),
    evidence,
    suppressed: report.suppressed,
    ...(report.model ? { model: report.model } : {}),
    ...(report.usage ? { usage: { ...report.usage } } : {})
  };
  return { report: redacted, redactionStats: stats };
}

export interface RedactedReviewSnapshot {
  settings: ReviewSnapshot["settings"];
  reports: ReviewSnapshot["reports"];
  feedback: ReviewSnapshot["feedback"];
  running: boolean;
  model: string;
  configured: boolean;
  error?: string;
}

export function redactReviewSnapshot(snapshot: ReviewSnapshot): {
  snapshot: RedactedReviewSnapshot;
  redactionStats: ReviewRedactionStats;
} {
  const stats: ReviewRedactionStats = {
    scrubbedFields: 0,
    strippedLocations: 0,
    omittedDirectory: Boolean(snapshot.directory)
  };
  const redacted: RedactedReviewSnapshot = {
    settings: structuredClone(snapshot.settings),
    reports: snapshot.reports.map((item) => ({
      ...item,
      summary: scrubString(item.summary, stats)
    })),
    feedback: snapshot.feedback.map((item) => ({
      ...item,
      title: scrubString(item.title, stats),
      note: scrubString(item.note, stats)
    })),
    running: snapshot.running,
    model: snapshot.model,
    configured: snapshot.configured,
    ...(snapshot.error ? { error: scrubString(snapshot.error, stats) } : {})
  };
  return { snapshot: redacted, redactionStats: stats };
}

export function formatRedactedReviewMarkdown(report: ReviewReport): string {
  const lines: string[] = [
    `# ${report.kind === "daily" ? "每日复盘报告" : "每周整理报告"}（脱敏导出）`,
    "",
    `- 报告 ID：${report.id}`,
    `- 范围：${report.from} — ${report.until}`,
    `- 状态：${report.status}`,
    ...(report.model ? [`- 模型：${report.model}`] : []),
    ...(report.usage ? [`- 用量：输入 ${report.usage.inputTokens} / 输出 ${report.usage.outputTokens} tokens`] : []),
    "",
    "## 摘要",
    report.summary,
    ""
  ];
  if (report.coverage.length) {
    lines.push("## 来源覆盖", ...report.coverage.map((row) => `- ${row.source}: ${row.records} 条记录，${row.sessions} 个会话${row.partial ? "（部分覆盖）" : ""} — ${row.note}`), "");
  }
  if (report.findings.length) {
    lines.push("## 建议与工作流候选", "");
    for (const finding of report.findings) {
      lines.push(
        `### ${finding.title}`,
        `- 类型：${finding.kind} · 置信度：${finding.confidence} · ID：${finding.id} · Key：${finding.key}`,
        `- 观察：${finding.observation}`,
        `- 建议：${finding.suggestion}`,
        `- 验证：${finding.verification}`,
        ""
      );
      if (finding.workflow) {
        lines.push(
          "#### 工作流草稿",
          `- 适用场景：${finding.workflow.when}`,
          ...(finding.workflow.inputs.length ? [`- 输入：${finding.workflow.inputs.join("；")}`] : []),
          ...finding.workflow.steps.map((step, index) => `${index + 1}. ${step}`),
          ...(finding.workflow.exceptions.length ? [`- 例外：${finding.workflow.exceptions.join("；")}`] : []),
          `- 完成标准：${finding.workflow.done}`,
          ""
        );
      }
    }
  } else {
    lines.push("## 建议与工作流候选", "无新增建议。", "");
  }
  if (report.evidence.length) {
    lines.push("## 脱敏来源摘录", ...report.evidence.map((row) => `- [${row.source}] ${row.at} · ${row.label} (${row.location}): ${row.text}`), "");
  }
  return lines.join("\n");
}

export function formatRedactedWorkflowMarkdown(report: ReviewReport, finding: ReviewFinding): {
  content: string;
  redactionStats: ReviewRedactionStats;
} {
  if (!finding.workflow) throw new Error("该建议没有工作流草稿。");
  const { report: safeReport, redactionStats } = redactReviewReport(report, { includeEvidence: true });
  const safeFinding = safeReport.findings.find((item) => item.id === finding.id) || scrubFinding(finding, redactionStats);
  const workflow = safeFinding.workflow!;
  const content = [
    `# ${safeFinding.title}`,
    "",
    "工作流候选 · 已脱敏导出 · 尚未安装或自动执行",
    "",
    `适用场景：${workflow.when}`,
    "",
    "## 输入",
    ...workflow.inputs.map((row) => `- ${row}`),
    "",
    "## 步骤",
    ...workflow.steps.map((row, index) => `${index + 1}. ${row}`),
    "",
    "## 例外",
    ...workflow.exceptions.map((row) => `- ${row}`),
    "",
    "## 完成标准",
    workflow.done,
    "",
    "## 验证方法",
    safeFinding.verification,
    "",
    "## 来源（已脱敏）",
    ...safeReport.evidence
      .filter((row) => safeFinding.evidenceIds.includes(row.id))
      .map((row) => `- ${row.at} · ${row.label} · ${row.location}`),
    ""
  ].join("\n");
  return { content, redactionStats };
}
