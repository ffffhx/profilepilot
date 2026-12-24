import type { ReviewReport, ReviewSnapshot } from "../shared/review";
import { formatReviewOutput, reviewCliHelpText } from "./review-cli-format";
import { parseReviewCliArgs, type ParsedReviewCliCommand } from "./review-cli-parse";
import {
  CLI_COMMAND_FAILED_EXIT_CODE,
  CLI_USAGE_EXIT_CODE,
  dispatchManagementRequest,
  writeCliError,
  writeSecureOutputFile,
  type CliIo,
  type ManagementRequester
} from "./schedules-review-cli-io";

export { parseReviewCliArgs, type ParsedReviewCliCommand } from "./review-cli-parse";
export { reviewCliHelpText } from "./review-cli-format";

async function waitForReviewCompletion(
  request: ManagementRequester,
  io: CliIo,
  json: boolean,
  beforeIds: Set<string>,
  timeoutSec: number,
  pollIntervalMs: number
): Promise<{ exitCode: number; report?: ReviewReport; snapshot?: ReviewSnapshot }> {
  const deadline = Date.now() + timeoutSec * 1000;
  for (;;) {
    const polled = await dispatchManagementRequest(request, { action: "task.review.status" }, io, json);
    if (!polled.response) return { exitCode: polled.exitCode };
    const snap = polled.response.data as ReviewSnapshot;
    if (!snap.running) {
      const target = snap.reports.find((row) => !beforeIds.has(row.id)) || snap.reports[0];
      if (!target) return { exitCode: 0, snapshot: snap };
      const fetched = await dispatchManagementRequest(request, { action: "task.review.report", id: target.id }, io, json);
      if (!fetched.response) return { exitCode: fetched.exitCode };
      const report = fetched.response.data as ReviewReport;
      return { exitCode: report.status === "failed" ? CLI_COMMAND_FAILED_EXIT_CODE : 0, report, snapshot: snap };
    }
    if (Date.now() >= deadline) {
      writeCliError(io, json, "REVIEW_WAIT_TIMEOUT", `等待复盘完成超时（${timeoutSec} 秒）；复盘仍在后台执行，请稍后使用 ppilot review status 查看。`);
      return { exitCode: CLI_COMMAND_FAILED_EXIT_CODE };
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

export async function runReviewCli(
  args: string[],
  io: CliIo,
  runtime: { request: ManagementRequester; pollIntervalMs?: number }
): Promise<number> {
  const wantsJson = args.includes("--json");
  let parsed: ParsedReviewCliCommand;
  try {
    parsed = parseReviewCliArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeCliError(io, wantsJson, "INVALID_ARGUMENTS", message);
    return CLI_USAGE_EXIT_CODE;
  }
  if (parsed.help || !parsed.command) {
    io.stdout.write(reviewCliHelpText());
    return 0;
  }

  let beforeIds = new Set<string>();
  if (parsed.wait && parsed.command.action === "task.review.run") {
    const pre = await dispatchManagementRequest(runtime.request, { action: "task.review.status" }, io, parsed.json);
    if (!pre.response) return pre.exitCode;
    const preSnap = pre.response.data as ReviewSnapshot;
    beforeIds = new Set(preSnap.reports.map((row) => row.id));
  }

  const dispatched = await dispatchManagementRequest(runtime.request, parsed.command, io, parsed.json);
  if (!dispatched.response) return dispatched.exitCode;

  let data = dispatched.response.data as Record<string, unknown>;
  let exitCode = 0;

  if (parsed.wait && parsed.command.action === "task.review.run") {
    const waited = await waitForReviewCompletion(
      runtime.request,
      io,
      parsed.json,
      beforeIds,
      parsed.timeoutSec ?? 180,
      runtime.pollIntervalMs ?? 1000
    );
    if (!waited.report && !waited.snapshot) return waited.exitCode;
    exitCode = waited.exitCode;
    data = { ...data, waited: true, ...(waited.report ? { report: waited.report } : {}), ...(waited.snapshot ? { snapshot: waited.snapshot } : {}) };
  }

  if (parsed.outPath && !data.dryRun && typeof data.content === "string") {
    try {
      const writtenPath = await writeSecureOutputFile(parsed.outPath, data.content);
      data = { ...data, writtenPath };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeCliError(io, parsed.json, "REVIEW_EXPORT_WRITE_FAILED", message);
      return CLI_COMMAND_FAILED_EXIT_CODE;
    }
  }

  if (parsed.localView === "feedback-list" && parsed.json) {
    io.stdout.write(`${JSON.stringify({ ...dispatched.response, data: { feedback: data.feedback || [] } }, null, 2)}\n`);
    return exitCode;
  }
  if (parsed.json) io.stdout.write(`${JSON.stringify({ ...dispatched.response, data }, null, 2)}\n`);
  else io.stdout.write(formatReviewOutput(parsed, data));
  return exitCode;
}
