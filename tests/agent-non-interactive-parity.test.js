const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { loadCli } = require("./cli-test-build.cjs");

const { parseAgentCliArgs, agentCliHelp } = loadCli("src/main/profilepilot-agent-cli.ts");
const { runProfilePilotCli } = loadCli("src/main/profilepilot-cli.ts");
const { TaskStore } = loadCli("src/main/tasks/store.ts");
const { TaskService } = loadCli("src/main/tasks/service.ts");
const { startProfilePilotManagementServer } = loadCli("src/main/profilepilot-management-server.ts");

const ID = "619fcb7e-ab0c-4322-884b-2183e9be920e";
const ID2 = "11111111-2222-4333-8444-555555555555";
const EV = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function captureIo() {
  let stdout = "", stderr = "";
  const stdin = new PassThrough();
  const signals = new EventEmitter();
  return {
    io: {
      stdout: { write: chunk => { stdout += String(chunk); return true; } },
      stderr: { write: chunk => { stderr += String(chunk); return true; } }
    },
    stdin,
    signals,
    out: () => stdout,
    err: () => stderr
  };
}

test("enhanced run/list/reply/send/resume parser supports full GUI options while preserving sibling backward compatibility", () => {
  // Sibling backward compatibility: basic run & list emit identical minimal payloads
  const basicRun = parseAgentCliArgs(["run", "--profile", "工作", "检查页面"]);
  assert.deepEqual(basicRun, { local: "agent", verb: "run", json: false, profile: "工作", prompt: "检查页面" });
  assert.deepEqual(parseAgentCliArgs(["list", "--offset", "0", "--limit", "10"]).command, { action: "task.list", offset: 0, limit: 10 });
  assert.throws(() => parseAgentCliArgs(["run", "无 profile 任务"]));

  // Enhanced run options
  const richRun = parseAgentCliArgs([
    "run", "--device-only", "整理报告",
    "--mode", "plan", "--model", "claude-sonnet-4-6",
    "--item", "项目一", "--item", "项目二",
    "--material", ID, "--attachment", ID2,
    "--skill", "daily-digest", "--skill-param", "date=2026-12-24", "--skill-param", "lang=zh",
    "--grant-origin", "https://example.com", "--grant-effects", "submit,send", "--grant-max-actions", "5",
    "--json"
  ]);
  assert.equal(richRun.profile, "__device__");
  assert.equal(richRun.mode, "plan");
  assert.equal(richRun.model, "claude-sonnet-4-6");
  assert.deepEqual(richRun.items, ["项目一", "项目二"]);
  assert.deepEqual(richRun.materialIds, [ID]);
  assert.deepEqual(richRun.attachmentIds, [ID2]);
  assert.deepEqual(richRun.skill, { id: "daily-digest", parameters: { date: "2026-12-24", lang: "zh" } });
  assert.deepEqual(richRun.grant, { origin: "https://example.com", effects: ["submit", "send"], maxActions: 5 });

  // Enhanced list filters
  const filteredList = parseAgentCliArgs(["list", "--status", "paused", "--profile", "工作", "--pinned", "--active", "--json"]);
  assert.deepEqual(filteredList.command, { action: "task.list", status: "paused", profile: "工作", pinned: true, archived: false });

  // Enhanced reply/send/resume options
  const scopedReply = parseAgentCliArgs(["reply", ID, "--decision", ID2, "--approve", "--scope", "session", "--attachment", EV]);
  assert.deepEqual(scopedReply.command, { action: "task.reply", id: ID, decisionId: ID2, answer: "", approved: true, scope: "session", attachmentIds: [EV] });
  assert.deepEqual(parseAgentCliArgs(["send", ID, "补充", "--attachment", EV]).command, { action: "task.control", id: ID, control: "queue", message: "补充", attachmentIds: [EV] });
  assert.deepEqual(parseAgentCliArgs(["resume", ID, "--message", "继续", "--attachment", EV]).command, { action: "task.control", id: ID, control: "resume", message: "继续", attachmentIds: [EV] });

  // Validation rejects conflicts and malformed values
  for (const invalid of [
    ["run", "--profile", "工作", "--device-only", "x"],
    ["run", "--device-only", "--mode", "yolo", "x"],
    ["run", "--device-only", "--skill-param", "a=b", "x"],
    ["run", "--device-only", "--skill", "s", "--skill-param", "badparam", "x"],
    ["run", "--device-only", "--grant-origin", "https://example.com", "x"],
    ["run", "--device-only", "--grant-origin", "https://example.com", "--grant-effects", "purchase", "--grant-max-actions", "1", "x"],
    ["list", "--pinned", "--unpinned"],
    ["list", "--archived", "--active"],
    ["list", "--status", "unknown"],
    ["reply", ID, "--decision", ID2, "--approve", "--scope", "forever"]
  ]) {
    assert.throws(() => parseAgentCliArgs(invalid), undefined, invalid.join(" "));
  }
});

test("extended agent parser enforces destructive guards, validates flags, and provides topic help", () => {
  // Destructive commands MUST require --yes or --dry-run and reject both together
  const guarded = [
    ["delete", ID],
    ["rewind", ID, "--event", EV],
    ["permissions", ID, "--revoke", "all"],
    ["memory", "delete", "--profile", "工作", "MEMORY.md"],
    ["material", "delete", ID],
    ["template", "delete", ID],
    ["attachment", "delete", ID]
  ];
  for (const cmd of guarded) {
    assert.throws(() => parseAgentCliArgs(cmd), undefined, `must require guard: ${cmd.join(" ")}`);
    assert.throws(() => parseAgentCliArgs([...cmd, "--dry-run", "--yes"]), undefined, `must reject both: ${cmd.join(" ")}`);
    const dry = parseAgentCliArgs([...cmd, "--dry-run", "--json"]);
    assert.equal(dry.command.dryRun, true, `dryRun expected: ${cmd.join(" ")}`);
    const confirmed = parseAgentCliArgs([...cmd, "--yes", "--json"]);
    assert.equal(confirmed.command.dryRun, undefined, `confirmed expected: ${cmd.join(" ")}`);
  }

  // Secret clearing requires --yes
  assert.throws(() => parseAgentCliArgs(["settings", "update", "--clear-api-key"]));
  assert.equal(parseAgentCliArgs(["settings", "update", "--clear-api-key", "--yes"]).command.input.apiKey, "");
  assert.throws(() => parseAgentCliArgs(["jev", "update", "--enabled", "off", "--clear-api-key"]));
  assert.equal(parseAgentCliArgs(["jev", "update", "--enabled", "off", "--clear-api-key", "--yes"]).command.input.apiKey, "");
  assert.throws(() => parseAgentCliArgs(["settings", "update", "--api-key-env", "A", "--api-key-stdin"]));

  // Additional argument validations
  for (const bad of [
    ["mode", ID, "bad"],
    ["limits", ID],
    ["retry-items", ID],
    ["retry-items", ID, "--item", ID2, "--all-unfinished"],
    ["usage", "--source", "bogus"],
    ["export", "unknown", ID],
    ["export", "task"],
    ["export", "diagnostics", ID],
    ["memory", "list"],
    ["memory", "write", "--profile", "工作", "MEMORY.md"],
    ["material", "save", "--name", "m"],
    ["template", "save", "--name", "t"],
    ["settings", "update"],
    ["jev", "update", "--provider", "vercel"],
    ["attachment", "import"],
    ["artifact", "open", ID]
  ]) {
    assert.throws(() => parseAgentCliArgs(bad), undefined, bad.join(" "));
  }

  // Every extended verb exposes --help
  const verbs = [
    "search", "status", "queue", "rename", "pin", "unpin", "archive", "unarchive",
    "delete", "fork", "rewind", "compact", "retry-items", "mode", "model", "limits",
    "permissions", "focus", "usage", "export", "settings", "models", "test-connection",
    "jev", "memory", "material", "template", "skills", "attachment", "artifact"
  ];
  const fullHelp = agentCliHelp();
  assert.match(fullHelp, /内置 Agent 非交互管理命令/);
  for (const verb of verbs) {
    const parsed = parseAgentCliArgs([verb, "--help"]);
    assert.equal(parsed.verb, "help");
    assert.equal(parsed.topic, verb);
    assert.match(agentCliHelp(verb), new RegExp(verb));
  }
});

test("end-to-end built-in Agent non-interactive management parity (T01-23) over real management server", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pp-agent-parity-"));
  const controlRoot = path.join(root, "ctrl");
  const env = { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: controlRoot, TEST_AGENT_API_KEY: "sk-env-secret-123", TEST_JEV_KEY: "jev-env-secret-456" };
  const store = new TaskStore(path.join(root, "tasks"));
  let savedApiKey = "";
  let savedJevKey = "";
  const focusedIds = [];
  const service = new TaskService(store, {
    browser: { observe: async () => ({}), execute: async () => "ok", tabs: async () => [], control: async () => {} },
    apiKey: () => savedApiKey,
    saveSettings: patch => {
      const { apiKey, ...rest } = patch;
      if (apiKey !== undefined) savedApiKey = apiKey;
      store.data.settings = { ...store.data.settings, ...rest, hasApiKey: Boolean(savedApiKey) };
      service.publish([]);
    },
    listModels: async () => ["claude-sonnet-4-6", "deepseek-chat"],
    testConnection: async () => savedApiKey ? "模型连接成功。" : (() => { throw new Error("请先保存 API 密钥。"); })(),
    saveJevSettings: input => {
      if (input.apiKey !== undefined) savedJevKey = input.apiKey;
      store.data.settings.jevProvider = input.provider || store.data.settings.jevProvider || "typesafe";
      store.data.settings.jevMode = input.mode || store.data.settings.jevMode || "driver";
      store.data.settings.hasJevApiKey = Boolean(savedJevKey);
      store.data.settings.jevEnabled = input.enabled && Boolean(savedJevKey);
      service.publish([]);
    },
    testJevConnection: async () => savedJevKey ? "Jev 连接成功。" : (() => { throw new Error("缺少 Jev 密钥。"); })(),
    focusTaskBrowser: async id => { focusedIds.push(id); },
    prepareProfile: async () => ({ name: "工作浏览器", port: 9223 }),
    profileName: async () => "工作浏览器",
    changed: () => {},
    notify: () => {}
  });
  service.tick = async () => {};

  const server = await startProfilePilotManagementServer({
    homeDir: root,
    env,
    getTaskService: () => service,
    profileManager: { getState: async () => ({ profiles: [{ id: "isolated:work", name: "工作浏览器", source: "isolated", running: true }] }) }
  });
  t.after(async () => {
    await server.close();
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const runJson = async (args, opts = {}) => {
    const c = captureIo();
    if (opts.stdinText !== undefined) c.stdin.end(Buffer.from(opts.stdinText, "utf8"));
    const code = await runProfilePilotCli(["agent", ...args, "--json"], c.io, { homeDir: root, env, cwd: root, stdin: c.stdin, signals: c.signals, pollIntervalMs: 1 });
    return { code, body: c.out().trim() ? JSON.parse(c.out()) : null, err: c.err() };
  };
  const runHuman = async args => {
    const c = captureIo();
    const code = await runProfilePilotCli(["agent", ...args], c.io, { homeDir: root, env, cwd: root, stdin: c.stdin, signals: c.signals, pollIntervalMs: 1 });
    return { code, out: c.out(), err: c.err() };
  };

  // T16 & T17: settings, models, test-connection, jev
  const setGet = await runJson(["settings", "get"]);
  assert.equal(setGet.code, 0);
  assert.equal(setGet.body.data.settings.hasApiKey, false);

  const setUpd = await runJson(["settings", "update", "--model", "deepseek-chat", "--max-concurrent", "4", "--notifications", "off", "--api-key-env", "TEST_AGENT_API_KEY"]);
  assert.equal(setUpd.code, 0);
  assert.equal(setUpd.body.data.settings.model, "deepseek-chat");
  assert.equal(setUpd.body.data.settings.maxConcurrent, 4);
  assert.equal(setUpd.body.data.settings.notifications, false);
  assert.equal(setUpd.body.data.settings.hasApiKey, true);
  assert.equal(savedApiKey, "sk-env-secret-123");

  const missingEnv = await runJson(["settings", "update", "--api-key-env", "NONEXISTENT_KEY_VAR"]);
  assert.equal(missingEnv.code, 2);
  assert.equal(missingEnv.body.ok, false);

  const models = await runJson(["models"]);
  assert.deepEqual(models.body.data.models, ["claude-sonnet-4-6", "deepseek-chat"]);
  const conn = await runJson(["test-connection"]);
  assert.equal(conn.code, 0);
  assert.match(conn.body.data.message, /成功/);

  const jevUpd = await runJson(["jev", "update", "--enabled", "on", "--provider", "vercel", "--mode", "advisory", "--api-key-env", "TEST_JEV_KEY"]);
  assert.equal(jevUpd.code, 0);
  assert.deepEqual(jevUpd.body.data.jev, { enabled: true, provider: "vercel", mode: "advisory", hasApiKey: true });
  const jevStatus = await runJson(["jev", "status"]);
  assert.equal(jevStatus.body.data.jev.enabled, true);
  const jevTest = await runJson(["jev", "test"]);
  assert.equal(jevTest.code, 0);
  const jevClear = await runJson(["jev", "update", "--enabled", "off", "--clear-api-key", "--yes"]);
  assert.equal(jevClear.body.data.jev.hasApiKey, false);

  // T19: Materials save (--file), list (no raw content leak), delete (--dry-run + --yes)
  const matFile = path.join(root, "bio.txt");
  await fsp.writeFile(matFile, "SECRET_MATERIAL_BODY_XYZ", "utf8");
  const matSave = await runJson(["material", "save", "--name", "工作简介", "--scope", "汇报", "--file", matFile]);
  assert.equal(matSave.code, 0);
  const matId = matSave.body.data.material.id;
  const matList = await runJson(["material", "list"]);
  assert.equal(matList.body.data.materials.length, 1);
  assert.equal(JSON.stringify(matList.body).includes("SECRET_MATERIAL_BODY_XYZ"), false);

  // T21: Attachments import (relative path), list, artifact preview, delete guard
  const sampleFile = path.join(root, "notes.txt");
  await fsp.writeFile(sampleFile, "Hello attachment preview", "utf8");
  const attImp = await runJson(["attachment", "import", "notes.txt"]);
  assert.equal(attImp.code, 0);
  const attId = attImp.body.data.attachments[0].id;
  const attPreview = await runJson(["artifact", "preview", attId]);
  assert.equal(attPreview.code, 0);
  assert.equal(attPreview.body.data.preview.text, "Hello attachment preview");

  // T01 & T02 & T03 & T04: Create rich task, list with filters, search, status
  const created = await runJson([
    "run", "--profile", "工作浏览器", "核对 UNIQUE_TOKEN_9981 清单",
    "--mode", "acceptEdits", "--model", "deepseek-chat",
    "--item", "核对A", "--item", "核对B",
    "--material", matId, "--attachment", attId,
    "--minutes", "45", "--actions", "120", "--budget", "3.5"
  ]);
  assert.equal(created.code, 0);
  const taskId = created.body.data.task.id;
  assert.equal(created.body.data.task.items.length, 2);

  // Attachment delete dry-run must report deletable=false while referenced by task
  const attDryBlocked = await runJson(["attachment", "delete", attId, "--dry-run"]);
  assert.equal(attDryBlocked.code, 0);
  assert.equal(attDryBlocked.body.data.deletable, false);
  assert.deepEqual(attDryBlocked.body.data.references.tasks, [taskId]);

  const searched = await runJson(["search", "UNIQUE_TOKEN_9981"]);
  assert.equal(searched.code, 0);
  assert.equal(searched.body.data.results[0].taskId, taskId);

  const statusRes = await runJson(["status", taskId]);
  assert.equal(statusRes.code, 0);
  assert.equal(statusRes.body.data.task.id, taskId);
  assert.ok(statusRes.body.data.context.events >= 1);

  // T23: focus browser
  const focused = await runJson(["focus", taskId]);
  assert.equal(focused.code, 0);
  assert.deepEqual(focusedIds, [taskId]);

  // T07: persistent message queue list & remove
  await runJson(["send", taskId, "排队指令一"]);
  const qList = await runJson(["queue", taskId]);
  assert.equal(qList.code, 0);
  assert.equal(qList.body.data.queue.length, 1);
  const qRem = await runJson(["queue", taskId, "--remove", qList.body.data.queue[0].id]);
  assert.equal(qRem.body.data.queue.length, 0);

  // T08: rename, pin/unpin, list filters
  assert.equal((await runJson(["rename", taskId, "月度核对任务"])).body.data.task.title, "月度核对任务");
  assert.equal((await runJson(["pin", taskId])).body.data.pinned, true);
  assert.equal((await runJson(["list", "--pinned"])).body.data.total, 1);
  assert.equal((await runJson(["unpin", taskId])).body.data.pinned, false);
  assert.equal((await runJson(["list", "--pinned"])).body.data.total, 0);

  // Pause so editable operations (mode, model, limits, fork, rewind, permissions) succeed
  assert.equal((await runJson(["pause", taskId])).code, 0);

  // T14: mode, model, limits
  assert.equal((await runJson(["mode", taskId, "plan", "--model", "claude-sonnet-4-6"])).body.data.task.mode, "plan");
  assert.equal((await runJson(["model", taskId, "deepseek-chat"])).body.data.task.model, "deepseek-chat");
  const limRes = await runJson(["limits", taskId, "--minutes", "60", "--actions", "250", "--budget", "9.5"]);
  assert.deepEqual(limRes.body.data.task.limits, { minutes: 60, actions: 250, budgetUsd: 9.5 });

  // T15: permissions list, dry-run revoke, confirmed revoke
  const ruleId = randomUUID();
  store.get(taskId).permissionRules = [{ id: ruleId, kind: "browser", scope: '["https://example.com","submit","click"]', label: "https://example.com · submit · click", createdAt: new Date().toISOString() }];
  const permDry = await runJson(["permissions", taskId, "--revoke", "all", "--dry-run"]);
  assert.equal(permDry.body.data.toRevoke.length, 1);
  assert.equal(store.get(taskId).permissionRules.length, 1);
  const permRev = await runJson(["permissions", taskId, "--revoke", "all", "--yes"]);
  assert.equal(permRev.body.data.rules.length, 0);

  // T10 & T11: fork & rewind (dry-run + confirmed)
  const forked = await runJson(["fork", taskId, "--title", "实验分支"]);
  assert.equal(forked.code, 0);
  const forkId = forked.body.data.task.id;
  assert.equal(forked.body.data.task.title, "实验分支");
  const userEventId = store.get(forkId).events.find(e => e.kind === "user").id;
  const rwDry = await runJson(["rewind", forkId, "--event", userEventId, "--dry-run"]);
  assert.equal(rwDry.code, 0);
  assert.equal(rwDry.body.data.dryRun, true);
  assert.ok(rwDry.body.data.truncatedEvents >= 1);
  const rwRun = await runJson(["rewind", forkId, "--event", userEventId, "--yes"]);
  assert.equal(rwRun.code, 0);
  assert.match(rwRun.body.data.draft, /UNIQUE_TOKEN_9981/);

  // T20: templates save (--from-task & direct), list, delete (--dry-run + --yes) & skills
  const tplFromTask = await runJson(["template", "save", "--from-task", taskId, "--name", "复用核对模板"]);
  assert.equal(tplFromTask.code, 0);
  const tplId = tplFromTask.body.data.template.id;
  const tplDirect = await runJson(["template", "save", "--name", "纯设备模板", "--device-only", "--prompt", "检查本机状态"]);
  assert.equal(tplDirect.code, 0);
  const tplList = await runJson(["template", "list"]);
  assert.equal(tplList.body.data.templates.length, 2);
  assert.equal((await runJson(["template", "delete", tplId, "--dry-run"])).body.data.deletable, true);
  assert.equal((await runJson(["template", "delete", tplId, "--yes"])).body.data.deleted, true);
  assert.equal((await runJson(["template", "delete", tplDirect.body.data.template.id, "--yes"])).body.data.deleted, true);
  const skillsRes = await runJson(["skills"]);
  assert.equal(skillsRes.code, 0);
  assert.ok(Array.isArray(skillsRes.body.data.skills));

  // T18: Profile Memory list, toggle, write (--content & --file), delete (--dry-run + --yes)
  const memGet = await runJson(["memory", "list", "--profile", "工作浏览器"]);
  assert.equal(memGet.code, 0);
  assert.equal(memGet.body.data.memory.enabled, true);
  assert.equal((await runJson(["memory", "disable", "--profile", "工作浏览器"])).body.data.memory.enabled, false);
  assert.equal((await runJson(["memory", "enable", "--profile", "工作浏览器"])).body.data.memory.enabled, true);
  const memWrite = await runJson(["memory", "write", "--profile", "工作浏览器", "MEMORY.md", "--content", "# 偏好\n- 使用中文", "--revision", "new"]);
  assert.equal(memWrite.code, 0);
  assert.equal(memWrite.body.data.memory.files.length, 1);
  const memDry = await runJson(["memory", "delete", "--profile", "工作浏览器", "MEMORY.md", "--dry-run"]);
  assert.equal(memDry.body.data.deletable, true);
  const memDel = await runJson(["memory", "delete", "--profile", "工作浏览器", "MEMORY.md", "--yes"]);
  assert.equal(memDel.body.data.deleted, true);
  assert.equal(memDel.body.data.memory.files.length, 0);

  // T22 & T23: export (markdown to --out, task json, diagnostics) & usage
  const outMd = path.join(root, "exports", "task.md");
  const expMd = await runJson(["export", "task-markdown", taskId, "--out", outMd]);
  assert.equal(expMd.code, 0);
  assert.equal(expMd.body.data.writtenPath, outMd);
  assert.match(await fsp.readFile(outMd, "utf8"), /月度核对任务/);
  const expDiag = await runJson(["export", "diagnostics"]);
  assert.equal(expDiag.code, 0);
  assert.equal(JSON.parse(expDiag.body.data.content).tasks.length, 2);

  store.get(taskId).usage.inputTokens = 1200;
  store.get(taskId).usage.outputTokens = 300;
  const usageRes = await runJson(["usage", "--source", "all", "--task", taskId]);
  assert.equal(usageRes.code, 0);
  assert.equal(usageRes.body.data.totals.total, 1500);

  // T13: retry-items (--all-unfinished --dry-run + execute) after cancelling/completing source task
  store.get(taskId).status = "partial";
  store.get(taskId).items[0].status = "completed";
  store.get(taskId).items[1].status = "failed";
  const retryDry = await runJson(["retry-items", taskId, "--all-unfinished", "--dry-run"]);
  assert.equal(retryDry.code, 0);
  assert.equal(retryDry.body.data.retryable, true);
  assert.equal(retryDry.body.data.items.length, 1);
  assert.equal(retryDry.body.data.items[0].label, "核对B");
  const retried = await runJson(["retry-items", taskId, "--all-unfinished"]);
  assert.equal(retried.code, 0);
  const retryTaskId = retried.body.data.task.id;
  assert.equal(store.get(retryTaskId).sourceTaskId, taskId);

  // T08 & T09: archive, unarchive, delete (--dry-run blocked on queued, then cancel + --dry-run deletable + --yes)
  const delBlocked = await runJson(["delete", retryTaskId, "--dry-run"]);
  assert.equal(delBlocked.code, 0);
  assert.equal(delBlocked.body.data.deletable, false);

  assert.equal((await runJson(["archive", retryTaskId])).body.data.archived, true);
  assert.equal((await runJson(["list", "--archived"])).body.data.total, 1);
  assert.equal((await runJson(["unarchive", retryTaskId])).body.data.archived, false);

  const delReady = await runJson(["delete", retryTaskId, "--dry-run"]);
  assert.equal(delReady.body.data.deletable, true);
  assert.equal((await runJson(["delete", retryTaskId, "--yes"])).body.data.deleted, true);

  // Clean up remaining tasks & verify material/attachment delete now succeed
  assert.equal((await runJson(["cancel", forkId])).code, 0);
  assert.equal((await runJson(["delete", forkId, "--yes"])).body.data.deleted, true);
  assert.equal((await runJson(["delete", taskId, "--yes"])).body.data.deleted, true);
  assert.equal((await runJson(["attachment", "delete", attId, "--yes"])).body.data.deleted, true);
  assert.equal((await runJson(["material", "delete", matId, "--dry-run"])).body.data.deletable, true);
  assert.equal((await runJson(["material", "delete", matId, "--yes"])).body.data.deleted, true);

  // Human output smoke check
  const humanSkills = await runHuman(["skills"]);
  assert.equal(humanSkills.code, 0);
  assert.equal(humanSkills.err, "");
  const humanUsage = await runHuman(["usage"]);
  assert.equal(humanUsage.code, 0);
  assert.match(humanUsage.out, /Token 用量/);
});
