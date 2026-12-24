const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");

const { loadCli } = require("./cli-test-build.cjs");
const { TaskStore } = loadCli("src/main/tasks/store.ts");
const { TaskService } = loadCli("src/main/tasks/service.ts");
const {
  parseTaskManagementCommand,
  executeTaskManagementCommand
} = loadCli("src/main/tasks/management.ts");
const {
  runProfilePilotCli,
  parseProfilePilotCliArgs
} = loadCli("src/main/profilepilot-cli.ts");
const { startProfilePilotManagementServer } = loadCli("src/main/profilepilot-management-server.ts");
const { initializeDiagnosticLogging } = loadCli("src/main/diagnostic-log.ts");
const { validateReviewAnswer } = loadCli("src/main/review/analyze.ts");
const { redactExportText, redactReviewReport } = loadCli("src/main/review/export.ts");
const { computeScheduleHints } = loadCli("src/main/schedules-review-hints.ts");

function createIo() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write(chunk) { stdout += String(chunk); return true; } },
    stderr: { write(chunk) { stderr += String(chunk); return true; } },
    out: () => stdout,
    err: () => stderr,
    json: () => JSON.parse(stdout)
  };
}

function createFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-sr-"));
  const logs = path.join(root, "logs");
  initializeDiagnosticLogging({ homeDir: root, env: { PROFILEPILOT_LOG_ROOT: logs }, captureConsole: false });
  const store = new TaskStore(path.join(root, "tasks"));
  let clock = options.clock ?? Date.parse("2026-11-15T13:10:00.000Z");

  const sampleAt = "2026-11-15T12:00:00.000Z";
  if (options.seedReviewTask !== false) {
    store.data.tasks.push({
      id: randomUUID(),
      title: "连接浏览器并核对状态",
      prompt: "先检查连接再读取状态",
      profileId: "__device__",
      profileName: "不绑定浏览器",
      status: "completed",
      createdAt: sampleAt,
      updatedAt: sampleAt,
      sessionId: "pp-task-review-seed",
      authorization: "",
      attachments: [],
      materials: [],
      events: [
        { id: randomUUID(), at: sampleAt, kind: "user", text: "请先核对目标连接，再读取状态。" },
        { id: randomUUID(), at: sampleAt, kind: "assistant", text: "连接状态核实完成，已成功读取目标。" }
      ],
      items: [],
      plan: [],
      receipts: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, elapsedMs: 0, actions: 0 },
      limits: { minutes: 30, actions: 200, budgetUsd: 5 },
      needsReconciliation: false
    });
    store.save();
  }

  let reviewCalls = 0;
  const service = new TaskService(store, {
    browser: { observe: async () => ({}), execute: async () => "ok", tabs: async () => [], control: async () => {} },
    apiKey: () => "fixture-secret-key",
    prepareProfile: async () => ({ name: "Test browser", port: 9223 }),
    profileName: async (id) => id === "__device__" ? "不绑定浏览器" : "Test browser",
    changed: () => {},
    notify: () => {},
    clock: () => clock
  });
  service.tick = async () => {};

  // Inject deterministic analyzer on ReviewService for fast unit testing
  service.reviews.dependencies.analyze = options.analyze || (async (input) => {
    reviewCalls += 1;
    const evidenceId = input.evidence[0]?.id;
    const answer = {
      summary: "每日复盘摘要：建议操作前先检查连接状态。",
      findings: evidenceId ? [{
        key: "workflow.precheck-connection",
        kind: "workflow",
        title: "操作前先核对连接状态",
        observation: "多次任务先检查连接再操作更稳妥。",
        suggestion: "在执行前固定增加连接检查步骤。",
        verification: "观察后续失败重试次数是否下降。",
        evidenceIds: [evidenceId],
        confidence: "high",
        workflow: {
          when: "需要操作浏览器或设备前",
          inputs: ["目标标识"],
          steps: ["检查连接状态", "执行目标操作并核实结果"],
          exceptions: ["遇到接管时等待用户交还"],
          done: "确认目标状态符合预期"
        }
      }] : []
    };
    return {
      ...validateReviewAnswer(answer, input),
      usage: { inputTokens: 120, outputTokens: 80 },
      model: "fixture-model"
    };
  });

  t.after(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const request = async (command) => {
    try {
      const parsed = parseTaskManagementCommand(command);
      const data = await executeTaskManagementCommand(parsed, service, async (selector) => {
        if (selector === "Test browser" || selector === "isolated:test") return "isolated:test";
        throw new Error(`Profile not found: ${selector}`);
      });
      return { version: 1, id: randomUUID(), ok: true, data };
    } catch (error) {
      return {
        version: 1,
        id: randomUUID(),
        ok: false,
        error: { code: error.code || "PROFILEPILOT_MANAGEMENT_ERROR", message: error.message || String(error) }
      };
    }
  };

  const runCli = async (args, extraRuntime = {}) => {
    const io = createIo();
    const code = await runProfilePilotCli(args, io, { request, pollIntervalMs: 10, ...extraRuntime });
    return { code, io };
  };

  return {
    root,
    logs,
    store,
    service,
    request,
    runCli,
    reviewCalls: () => reviewCalls,
    setClock: (ms) => { clock = ms; }
  };
}

test("R01-R07: schedule save/get/list/update/enable/disable/run/delete with timezone, catch-up hints & dry-run", async (t) => {
  const f = createFixture(t);

  // 1) Dry-run create with wall-clock time in America/New_York (EST = UTC-5 in Nov)
  const dryCreate = await f.runCli([
    "schedule", "create",
    "--name", "美东早间巡检",
    "--prompt", "巡检后台监控并汇总异常",
    "--profile", "Test browser",
    "--at", "2026-11-16T09:00",
    "--timezone", "America/New_York",
    "--repeat", "weekdays",
    "--catch-up", "run_within_window",
    "--minutes", "15",
    "--actions", "50",
    "--budget", "2.5",
    "--mode", "plan",
    "--dry-run",
    "--json"
  ]);
  assert.equal(dryCreate.code, 0, dryCreate.io.err());
  const dryBody = dryCreate.io.json();
  assert.equal(dryBody.ok, true);
  assert.equal(dryBody.data.dryRun, true);
  assert.equal(dryBody.data.created, true);
  assert.equal(dryBody.data.schedule.at, "2026-11-16T14:00:00.000Z");
  assert.equal(dryBody.data.schedule.task.profileId, "isolated:test");
  assert.equal(dryBody.data.schedule.task.limits.minutes, 15);
  assert.equal(dryBody.data.hints.catchUpPolicy, "run_within_window");
  assert.equal(dryBody.data.hints.effectiveWindowMs, 6 * 60 * 60 * 1000);
  assert.equal(f.store.data.schedules.length, 0, "dry-run must not persist schedule");

  // 2) DST nonexistent spring-forward local time rejected cleanly
  const dstBad = await f.runCli([
    "schedule", "save",
    "--name", "DST Gap",
    "--prompt", "test",
    "--at", "2026-03-08T02:30",
    "--timezone", "America/New_York",
    "--json"
  ]);
  assert.equal(dstBad.code, 1);
  assert.match(dstBad.io.err(), /夏令时|不存在/);

  // 3) Invalid timezone rejected with exit code 2
  const tzBad = await f.runCli([
    "schedule", "save",
    "--name", "Bad TZ",
    "--prompt", "test",
    "--at", "2026-11-16T09:00",
    "--timezone", "Mars/Olympus",
    "--json"
  ]);
  assert.equal(tzBad.code, 2);
  assert.match(tzBad.io.err(), /无效的 IANA 时区/);

  // 4) Create via --prompt-file (with UTF-8 BOM)
  const promptPath = path.join(f.root, "prompt.txt");
  fs.writeFileSync(promptPath, "\uFEFF整理今日待办并输出摘要", "utf8");
  const created = await f.runCli([
    "schedule", "save",
    "--name", "每日晨报",
    "--prompt-file", promptPath,
    "--at", "2026-11-16T09:30",
    "--timezone", "Asia/Shanghai",
    "--repeat", "daily",
    "--catch-up", "run_within_window",
    "--json"
  ]);
  assert.equal(created.code, 0, created.io.err());
  const scheduleId = created.io.json().data.schedule.id;
  assert.equal(created.io.json().data.schedule.at, "2026-11-16T01:30:00.000Z");
  assert.equal(created.io.json().data.schedule.task.prompt, "整理今日待办并输出摘要");
  assert.equal(f.store.data.schedules.length, 1);

  // 5) List (both JSON and human) + filters
  const listed = await f.runCli(["schedule", "list", "--enabled", "--json"]);
  assert.equal(listed.code, 0);
  const listData = listed.io.json().data;
  assert.equal(listData.schedules.length, 1);
  assert.equal(listData.items.length, 1);
  assert.equal(listData.summary.enabled, 1);
  assert.equal(listData.policy.graceWindowMs, 5 * 60 * 1000);
  assert.equal(listData.policy.catchUpWindowMs, 6 * 60 * 60 * 1000);

  const listedDisabled = await f.runCli(["schedule", "list", "--disabled", "--json"]);
  assert.equal(listedDisabled.io.json().data.schedules.length, 0);

  const humanList = await f.runCli(["schedule", "list"]);
  assert.equal(humanList.code, 0);
  assert.match(humanList.io.out(), /每日晨报/);
  assert.match(humanList.io.out(), /唤醒后补跑/);

  // 6) Partial update preserves unmodified fields and updates timezone + catch-up policy
  const updated = await f.runCli([
    "schedule", "update", scheduleId,
    "--timezone", "UTC",
    "--catch-up", "skip",
    "--json"
  ]);
  assert.equal(updated.code, 0, updated.io.err());
  assert.equal(updated.io.json().data.schedule.name, "每日晨报");
  assert.equal(updated.io.json().data.schedule.timezone, "UTC");
  assert.equal(updated.io.json().data.schedule.catchUpPolicy, "skip");
  assert.equal(updated.io.json().data.hints.effectiveWindowMs, 5 * 60 * 1000);

  // 7) Disable, advance clock past scheduled time, dry-run enable & real enable auto-advances `at`
  const disabled = await f.runCli(["schedule", "pause", scheduleId, "--json"]);
  assert.equal(disabled.code, 0);
  assert.equal(disabled.io.json().data.schedule.enabled, false);

  f.setClock(Date.parse("2026-11-17T03:00:00.000Z"));
  const dryEnable = await f.runCli(["schedule", "enable", scheduleId, "--dry-run", "--json"]);
  assert.equal(dryEnable.code, 0);
  assert.equal(dryEnable.io.json().data.dryRun, true);
  assert.equal(dryEnable.io.json().data.advancedAt, true);
  assert.equal(f.store.data.schedules[0].enabled, false, "dry-run enable must not mutate");

  const reenabled = await f.runCli(["schedule", "enable", scheduleId, "--json"]);
  assert.equal(reenabled.code, 0);
  assert.equal(reenabled.io.json().data.schedule.enabled, true);
  assert.equal(reenabled.io.json().data.advancedAt, true);
  assert.ok(Date.parse(reenabled.io.json().data.schedule.at) > Date.parse("2026-11-17T03:00:00.000Z"));

  // 8) Run-now dry-run vs real execution & `schedule get` inspection with lastTask
  const beforeTasks = f.store.data.tasks.length;
  const dryRunNow = await f.runCli(["schedule", "run", scheduleId, "--dry-run", "--json"]);
  assert.equal(dryRunNow.code, 0);
  assert.equal(dryRunNow.io.json().data.dryRun, true);
  assert.equal(f.store.data.tasks.length, beforeTasks);

  const ranNow = await f.runCli(["schedule", "trigger", scheduleId, "--json"]);
  assert.equal(ranNow.code, 0, ranNow.io.err());
  const runBody = ranNow.io.json().data;
  assert.equal(f.store.data.tasks.length, beforeTasks + 1);
  assert.equal(runBody.schedule.lastTaskId, runBody.task.id);
  assert.equal(f.store.get(runBody.task.id).scheduledBy, scheduleId);

  const inspected = await f.runCli(["schedule", "get", scheduleId, "--json"]);
  assert.equal(inspected.code, 0);
  assert.equal(inspected.io.json().data.lastTask.id, runBody.task.id);
  assert.ok(inspected.io.json().data.hints.localAt.includes("UTC"));

  // 9) Delete guard (--yes required unless --dry-run)
  const deleteNoYes = await f.runCli(["schedule", "delete", scheduleId, "--json"]);
  assert.equal(deleteNoYes.code, 2);
  assert.equal(f.store.data.schedules.length, 1);

  const deleteDry = await f.runCli(["schedule", "delete", scheduleId, "--dry-run", "--json"]);
  assert.equal(deleteDry.code, 0);
  assert.equal(deleteDry.io.json().data.dryRun, true);
  assert.equal(deleteDry.io.json().data.deleted, false);
  assert.equal(f.store.data.schedules.length, 1);

  const deleted = await f.runCli(["schedule", "remove", scheduleId, "--yes", "--json"]);
  assert.equal(deleted.code, 0);
  assert.equal(deleted.io.json().data.deleted, true);
  assert.equal(f.store.data.schedules.length, 0);
});

test("R07: catch-up hints accurately classify grace window, 6-hour catch-up window, and missed schedules", () => {
  const nowMs = Date.parse("2026-11-16T10:00:00.000Z");
  const legacySkipSchedule = {
    id: randomUUID(),
    name: "Legacy skip",
    task: { prompt: "ping", profileId: "__device__" },
    at: "2026-11-16T09:45:00.000Z", // 15m overdue (> 5m grace)
    timezone: "UTC",
    repeat: "daily",
    enabled: true
    // Intentionally omits catchUpPolicy (legacy schema!)
  };
  const skipHints = computeScheduleHints(legacySkipSchedule, nowMs);
  assert.equal(skipHints.catchUpPolicy, "skip");
  assert.equal(skipHints.missed, true);
  assert.equal(skipHints.wouldCatchUpNow, false);
  assert.equal(skipHints.overdueMs, 15 * 60 * 1000);

  const catchUpSchedule = {
    ...legacySkipSchedule,
    catchUpPolicy: "run_within_window",
    at: "2026-11-16T07:00:00.000Z" // 3h overdue (<= 6h catch-up window)
  };
  const catchUpHints = computeScheduleHints(catchUpSchedule, nowMs);
  assert.equal(catchUpHints.catchUpPolicy, "run_within_window");
  assert.equal(catchUpHints.wouldCatchUpNow, true);
  assert.equal(catchUpHints.missed, false);
});

test("R08-R11: review status/configure/enable/disable/reset/run/reports/feedback/save-template/export-workflow", async (t) => {
  const f = createFixture(t);

  // 1) Initial status + review schedule hints
  const status = await f.runCli(["review", "status", "--json"]);
  assert.equal(status.code, 0, status.io.err());
  const statusData = status.io.json().data;
  assert.equal(statusData.settings.enabled, false);
  assert.equal(statusData.settings.sources.codex, false);
  assert.equal(statusData.settings.sources.claude, false);
  assert.equal(statusData.hints.maxDailyCatchUpDays, 7);
  assert.ok(statusData.hints.daily.nextWindow.localUntil);

  // 2) Configure --dry-run validates without writing
  const dryCfg = await f.runCli([
    "review", "configure",
    "--enable",
    "--time", "19:45",
    "--timezone", "America/New_York",
    "--weekly-day", "fri",
    "--source", "codex=on",
    "--dry-run",
    "--json"
  ]);
  assert.equal(dryCfg.code, 0, dryCfg.io.err());
  assert.equal(dryCfg.io.json().data.dryRun, true);
  assert.equal(dryCfg.io.json().data.proposed.weeklyDay, 5);
  assert.equal(dryCfg.io.json().data.proposed.sources.codex, true);
  assert.equal(dryCfg.io.json().data.proposed.sources.trace, true);
  assert.equal(f.service.reviews.snapshot().settings.enabled, false, "dry-run configure must not mutate");

  // 3) Real configure with partial source merge
  const cfg = await f.runCli([
    "review", "configure",
    "--time", "20:30",
    "--timezone", "Asia/Shanghai",
    "--weekly-day", "2",
    "--source", "codex=on",
    "--json"
  ]);
  assert.equal(cfg.code, 0, cfg.io.err());
  assert.equal(cfg.io.json().data.settings.time, "20:30");
  assert.equal(cfg.io.json().data.settings.weeklyDay, 2);
  assert.equal(cfg.io.json().data.settings.sources.codex, true);
  assert.equal(cfg.io.json().data.settings.sources.profilepilot, true);

  // 4) Enable / disable shortcuts
  const enabled = await f.runCli(["review", "enable", "--json"]);
  assert.equal(enabled.code, 0);
  assert.equal(enabled.io.json().data.settings.enabled, true);

  const disabled = await f.runCli(["review", "disable", "--json"]);
  assert.equal(disabled.code, 0);
  assert.equal(disabled.io.json().data.settings.enabled, false);

  // 5) Explicit --sources list & argument validation
  const sourcesOnly = await f.runCli(["review", "configure", "--sources", "trace,profilepilot", "--json"]);
  assert.equal(sourcesOnly.code, 0);
  assert.deepEqual(sourcesOnly.io.json().data.settings.sources, {
    trace: true,
    profilepilot: true,
    codex: false,
    claude: false
  });
  assert.equal((await f.runCli(["review", "configure", "--time", "25:00", "--json"])).code, 2);
  assert.equal((await f.runCli(["review", "configure", "--source", "codex=on", "--sources", "trace", "--json"])).code, 2);

  // 6) Run dry-run vs real --wait
  const dryRun = await f.runCli(["review", "run", "daily", "--dry-run", "--json"]);
  assert.equal(dryRun.code, 0);
  assert.equal(dryRun.io.json().data.dryRun, true);
  assert.equal(f.reviewCalls(), 0);
  assert.equal((await f.runCli(["review", "run", "daily", "--dry-run", "--wait", "--json"])).code, 2);

  const ran = await f.runCli(["review", "run", "daily", "--wait", "--timeout", "10", "--json"]);
  assert.equal(ran.code, 0, ran.io.err());
  const report = ran.io.json().data.report;
  assert.equal(report.status, "complete");
  assert.equal(report.findings.length, 1);
  const findingId = report.findings[0].id;

  // 7) Reports listing & single report inspection
  const reports = await f.runCli(["review", "reports", "--kind", "daily", "--status", "complete", "--limit", "5", "--json"]);
  assert.equal(reports.code, 0);
  assert.equal(reports.io.json().data.reports.length, 1);
  assert.equal(reports.io.json().data.reports[0].id, report.id);

  const fetched = await f.runCli(["review", "show", report.id, "--json"]);
  assert.equal(fetched.code, 0);
  assert.equal(fetched.io.json().data.id, report.id);

  // 8) Feedback submission (with secret redaction in note) & feedback list
  const fb = await f.runCli([
    "review", "feedback", report.id, findingId, "accepted",
    "--note", "采纳，注意不要记录 Bearer secret-token-999",
    "--json"
  ]);
  assert.equal(fb.code, 0, fb.io.err());
  const fbList = await f.runCli(["review", "feedback", "list", "--json"]);
  assert.equal(fbList.code, 0);
  assert.equal(fbList.io.json().data.feedback.length, 1);
  assert.equal(fbList.io.json().data.feedback[0].value, "accepted");
  assert.equal(fbList.io.json().data.feedback[0].note.includes("secret-token-999"), false);

  // 9) Convert finding to reusable task template (dry-run & real)
  const dryTpl = await f.runCli(["review", "save-template", report.id, findingId, "--dry-run", "--json"]);
  assert.equal(dryTpl.code, 0);
  assert.equal(dryTpl.io.json().data.dryRun, true);
  assert.equal(f.store.data.templates.length, 0);

  const savedTpl = await f.runCli(["review", "to-template", report.id, findingId, "--json"]);
  assert.equal(savedTpl.code, 0, savedTpl.io.err());
  assert.equal(f.store.data.templates.length, 1);
  assert.equal(savedTpl.io.json().data.template.name, "操作前先核对连接状态");

  // 10) Export workflow draft (GUI parity + redacted file export with 0600)
  const wfLocal = await f.runCli(["review", "export-workflow", report.id, findingId, "--json"]);
  assert.equal(wfLocal.code, 0, wfLocal.io.err());
  assert.ok(fs.existsSync(wfLocal.io.json().data.path));

  const outWorkflow = path.join(f.root, "exports", "workflow-redacted.md");
  const wfRedacted = await f.runCli(["review", "export-workflow", report.id, findingId, "--redacted", "--out", outWorkflow, "--json"]);
  assert.equal(wfRedacted.code, 0, wfRedacted.io.err());
  assert.equal(wfRedacted.io.json().data.redacted, true);
  assert.equal(wfRedacted.io.json().data.writtenPath, path.resolve(outWorkflow));
  assert.match(fs.readFileSync(outWorkflow, "utf8"), /已脱敏导出/);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(outWorkflow).mode & 0o777, 0o600);
  }

  // 11) Reset guard (--yes required unless --dry-run), preserves reports & feedback
  assert.equal((await f.runCli(["review", "reset", "--json"])).code, 2);
  const dryReset = await f.runCli(["review", "reset", "--dry-run", "--json"]);
  assert.equal(dryReset.code, 0);
  assert.equal(dryReset.io.json().data.dryRun, true);
  assert.equal(f.service.reviews.snapshot().settings.time, "20:30");

  const reset = await f.runCli(["review", "reset", "--yes", "--json"]);
  assert.equal(reset.code, 0, reset.io.err());
  assert.equal(reset.io.json().data.settings.time, "21:00");
  assert.equal(reset.io.json().data.settings.enabled, false);
  assert.equal(reset.io.json().data.reports.length, 1, "reset must preserve existing reports");
  assert.equal(reset.io.json().data.feedback.length, 1, "reset must preserve existing feedback");
});

test("R11: redacted export strictly strips secrets, tokens, URIs, PII, and local filesystem paths", async (t) => {
  const f = createFixture(t);
  const ran = await f.runCli(["review", "run", "daily", "--wait", "--json"]);
  assert.equal(ran.code, 0);
  const reportId = ran.io.json().data.report.id;

  // Inject synthetic unredacted secrets/PII/paths directly into the stored report JSON
  // to prove export enforces defense-in-depth redaction even on dirty disk data!
  const reportFile = path.join(f.service.reviews.directory, `${reportId}.json`);
  const dirtyReport = JSON.parse(fs.readFileSync(reportFile, "utf8"));
  const secrets = [
    "MIIEpAIBAAKCAQEAdirtykeybytes",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "sk-ant-api03-secretsecretsecretsecret00001",
    "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
    "ghp_1234567890abcdef1234567890abcdef",
    "SuperBearerSecretToken999",
    "dXNlcjpwYXNzMTIzNDU2",
    "DbPassSuperSecret",
    "topSecretApiKeyValue",
    "alice.dev@corp.example.com",
    "13912345678",
    "/Users/alice/private/secret.txt",
    "/home/bob/.ssh/id_rsa",
    "C:\\Users\\charlie\\secrets\\env.txt"
  ];
  dirtyReport.summary = [
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAdirtykeybytes\n-----END RSA PRIVATE KEY-----",
    "JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "Anthropic sk-ant-api03-secretsecretsecretsecret00001 Google AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe GH ghp_1234567890abcdef1234567890abcdef",
    "Authorization: Bearer SuperBearerSecretToken999 | Basic dXNlcjpwYXNzMTIzNDU2",
    "DB postgres://admin:DbPassSuperSecret@db.internal:5432/prod?sslmode=require",
    'api_key="topSecretApiKeyValue" email alice.dev@corp.example.com phone 13912345678',
    "paths /Users/alice/private/secret.txt and /home/bob/.ssh/id_rsa and C:\\Users\\charlie\\secrets\\env.txt"
  ].join("\n");
  dirtyReport.evidence[0].location = "/Users/alice/.codex/sessions/2026/11/15/rollout-private.jsonl · 第 4 条记录";
  dirtyReport.evidence[0].text = "联系 alice.dev@corp.example.com 电话 +86 138-0013-8000 token=topSecretApiKeyValue";
  fs.writeFileSync(reportFile, JSON.stringify(dirtyReport, null, 2), "utf8");

  // 1) JSON report export
  const jsonExport = await f.runCli(["review", "export", reportId, "--format", "json", "--json"]);
  assert.equal(jsonExport.code, 0, jsonExport.io.err());
  const jsonPayload = jsonExport.io.json().data;
  assert.equal(jsonPayload.redacted, true);
  assert.ok(jsonPayload.redactionStats.scrubbedFields >= 2);
  assert.ok(jsonPayload.redactionStats.strippedLocations >= 1);
  const serializedJson = JSON.stringify(jsonPayload);
  for (const leaked of [...secrets, "138-0013-8000", "rollout-private.jsonl", f.service.reviews.directory]) {
    assert.equal(serializedJson.includes(leaked), false, `JSON export leaked: ${leaked}`);
  }
  assert.match(jsonPayload.report.evidence[0].location, /^profilepilot\/session:[a-f0-9]{8}$/);

  // 2) Markdown export to file + symlink refusal
  const mdPath = path.join(f.root, "exports", "report.md");
  const mdExport = await f.runCli(["review", "export", "--latest", "--format", "markdown", "--no-evidence", "--out", mdPath, "--json"]);
  assert.equal(mdExport.code, 0, mdExport.io.err());
  const mdContent = fs.readFileSync(mdPath, "utf8");
  for (const leaked of [...secrets, "rollout-private.jsonl"]) {
    assert.equal(mdContent.includes(leaked), false, `Markdown export leaked: ${leaked}`);
  }
  assert.equal(mdContent.includes("脱敏来源摘录"), false, "--no-evidence omits evidence section");

  // Symlink refusal check
  const symlinkPath = path.join(f.root, "exports", "link.md");
  fs.symlinkSync(mdPath, symlinkPath);
  const symlinkExport = await f.runCli(["review", "export", reportId, "--out", symlinkPath, "--json"]);
  assert.equal(symlinkExport.code, 1);
  assert.match(symlinkExport.io.err(), /符号链接/);

  // 3) Snapshot export omits local `directory`
  const snapExport = await f.runCli(["review", "export", "--snapshot", "--format", "json", "--json"]);
  assert.equal(snapExport.code, 0, snapExport.io.err());
  assert.equal(snapExport.io.json().data.redactionStats.omittedDirectory, true);
  assert.equal(snapExport.io.json().data.snapshot.directory, undefined);
  assert.equal(JSON.stringify(snapExport.io.json().data).includes(f.service.reviews.directory), false);

  // 4) Dry-run export does not write --out file
  const dryOut = path.join(f.root, "exports", "should-not-exist.md");
  const dryExport = await f.runCli(["review", "export", reportId, "--format", "markdown", "--out", dryOut, "--dry-run", "--json"]);
  assert.equal(dryExport.code, 0);
  assert.equal(dryExport.io.json().data.dryRun, true);
  assert.equal(fs.existsSync(dryOut), false);

  // Unit sanity check on redactExportText + redactReviewReport directly
  assert.equal(redactExportText("Contact bob@test.io at /Users/bob/file.txt").includes("bob@test.io"), false);
  assert.equal(redactReviewReport(dirtyReport).report.evidence[0].location.includes("/Users/alice"), false);
});

test("Management server socket E2E + sibling-branch backward compatibility & sandbox EPERM guard", async (t) => {
  const f = createFixture(t);
  const controlRoot = path.join(f.root, "c");
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: controlRoot };
  const handle = await startProfilePilotManagementServer({
    profileManager: {
      getState: async () => ({ profiles: [{ id: "isolated:test", name: "Test browser", source: "isolated" }] }),
      deleteProfile: async () => { throw new Error("unexpected"); }
    },
    getTaskService: () => f.service,
    homeDir: f.root,
    env,
    appVersion: "test-version"
  });
  t.after(async () => { await handle.close(); });

  // 1) Real socket round-trip via runProfilePilotCli (no mocked request!)
  const ioSave = createIo();
  const saveCode = await runProfilePilotCli([
    "schedule", "save",
    "--name", "Socket 联调计划",
    "--prompt", "SOCKET_PRIVATE_PROMPT_SECRET_XYZ",
    "--at", "2026-11-20T08:00",
    "--timezone", "Asia/Shanghai",
    "--json"
  ], ioSave, { homeDir: f.root, env });
  assert.equal(saveCode, 0, ioSave.err());
  const schedId = ioSave.json().data.schedule.id;

  const ioReview = createIo();
  const reviewCode = await runProfilePilotCli(["review", "status", "--json"], ioReview, { homeDir: f.root, env });
  assert.equal(reviewCode, 0, ioReview.err());
  assert.equal(ioReview.json().data.settings.enabled, false);

  // Diagnostic logs (when initialized in shared runtime) must NOT leak schedule prompt text
  const logFile = path.join(f.logs, "profilepilot.log.jsonl");
  if (fs.existsSync(logFile)) {
    const logText = fs.readFileSync(logFile, "utf8");
    assert.equal(logText.includes("SOCKET_PRIVATE_PROMPT_SECRET_XYZ"), false);
  }

  // 2) Sibling-branch backward compatibility checks (Fix A, Protect B)
  assert.deepEqual(parseProfilePilotCliArgs(["schedule", "list", "--json"]), {
    json: true,
    command: { action: "schedule.list" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["schedule", "delete", schedId, "--yes"]), {
    json: false,
    command: { action: "schedule.delete", id: schedId }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "list", "--json"]), {
    json: true,
    command: { action: "profile.list" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["template", "list", "--json"]), {
    json: true,
    command: { action: "template.list" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["material", "list", "--json"]), {
    json: true,
    command: { action: "material.list" }
  });
  assert.equal(parseProfilePilotCliArgs(["agent", "list", "--json"]).local, "agent");

  // Legacy flat schedule.save and strict rejection of enabledAt on review configure still hold
  const legacyFlat = await f.request({
    action: "schedule.save",
    name: "Legacy flat payload",
    task: { prompt: "flat prompt", profileId: "__device__" },
    at: "2026-11-21T08:00:00.000Z",
    timezone: "UTC",
    repeat: "once",
    enabled: true
  });
  assert.equal(legacyFlat.ok, true);
  assert.equal((await f.request({ action: "task.review.configure", input: { enabledAt: "2020-01-01T00:00:00Z" } })).ok, false);
  assert.equal((await f.request({
    action: "schedule.save",
    input: { name: "A", task: { prompt: "x" }, at: "2026-11-21T08:00:00.000Z", timezone: "UTC" },
    name: "B"
  })).error.code, "TASK_COMMAND_INVALID");

  // 3) Sandbox EPERM returns exit code 69 with structured recovery payload
  const epermRequest = async () => {
    const err = new Error("connect EPERM /tmp/control.sock");
    err.code = "EPERM";
    throw err;
  };
  for (const cmd of [["schedule", "list", "--json"], ["review", "status", "--json"]]) {
    const io = createIo();
    const code = await runProfilePilotCli(cmd, io, { request: epermRequest });
    assert.equal(code, 69);
    const body = JSON.parse(io.err());
    assert.equal(body.code, "SANDBOX_SOCKET_EPERM");
    assert.equal(body.retryable, false);
    assert.equal(body.actionOutcome, "not-executed");
  }
});

test("CLI ergonomics: help text, stdin --prompt-file -, concurrent review guard, and raw markdown stdout export", async (t) => {
  let releaseAnalyze;
  const startedAnalyze = new Promise((resolve) => {
    releaseAnalyze = resolve;
  });
  let finishAnalyze;
  const f = createFixture(t, {
    analyze: async (input) => {
      releaseAnalyze();
      await new Promise((resolve) => { finishAnalyze = resolve; });
      return { summary: "完成分析", findings: [] };
    }
  });

  // Help outputs exit 0
  const schedHelp = await f.runCli(["schedule", "--help"]);
  assert.equal(schedHelp.code, 0);
  assert.match(schedHelp.io.out(), /ppilot schedule/);
  const reviewHelp = await f.runCli(["review", "--help"]);
  assert.equal(reviewHelp.code, 0);
  assert.match(reviewHelp.io.out(), /ppilot review/);

  // Stdin prompt-file "-"
  const stdin = Readable.from(["来自标准输入的定时任务内容\n"]);
  const fromStdin = await f.runCli([
    "schedule", "save",
    "--name", "Stdin 计划",
    "--prompt-file", "-",
    "--at", "2026-11-18T10:00",
    "--timezone", "Asia/Shanghai",
    "--json"
  ], { stdin });
  assert.equal(fromStdin.code, 0, fromStdin.io.err());
  assert.equal(fromStdin.io.json().data.schedule.task.prompt, "来自标准输入的定时任务内容");

  // Exporting report when none exists fails cleanly
  const noReport = await f.runCli(["review", "export", "--latest", "--json"]);
  assert.equal(noReport.code, 1);
  assert.match(noReport.io.err(), /REVIEW_REPORT_NOT_FOUND/);

  // Concurrent review run returns REVIEW_ALREADY_RUNNING
  const firstRun = await f.runCli(["review", "run", "daily", "--json"]);
  assert.equal(firstRun.code, 0, firstRun.io.err());
  await startedAnalyze;
  const secondRun = await f.runCli(["review", "run", "weekly", "--json"]);
  assert.equal(secondRun.code, 1);
  assert.match(secondRun.io.err(), /REVIEW_ALREADY_RUNNING/);
  finishAnalyze();
  // Wait for background run to settle
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Pipe-friendly raw markdown export without --json
  const rawMd = await f.runCli(["review", "export", "--latest", "--format", "markdown"]);
  assert.equal(rawMd.code, 0, rawMd.io.err());
  assert.match(rawMd.io.out(), /^# 每日复盘报告（脱敏导出）/);
});
