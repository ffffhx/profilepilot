const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");

const { loadTsModule } = require("./helpers/load-ts-module.js");

const {
  runProfilePilotCli,
  parseProfilePilotCliArgs
} = require("../dist/main/profilepilot-cli.js");
const {
  executeProfilePilotManagementCommand,
  startProfilePilotManagementServer
} = require("../dist/main/profilepilot-management-server.js");
const { initializeDiagnosticLogging } = require("../dist/main/diagnostic-log.js");
const { parseSettingsCliArgs, settingsCliHelpText } = require("../dist/main/settings-cli.js");
const { StartupSettingsManager } = require("../dist/main/startup-settings.js");

function createIo() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write(chunk) { stdout += String(chunk); return true; } },
    stderr: { write(chunk) { stderr += String(chunk); return true; } },
    out: () => stdout,
    err: () => stderr,
    json: () => JSON.parse(stdout),
    errJson: () => JSON.parse(stderr)
  };
}

function makeShortTempDir(prefix) {
  const base = process.platform === "darwin" && os.tmpdir().length > 32 ? "/tmp" : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function createFixture(t, overrides = {}) {
  const root = makeShortTempDir("pp-set-");
  const home = path.join(root, "h");
  const mgmtRoot = path.join(root, "m");
  const logRoot = path.join(root, "l");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(logRoot, { recursive: true });
  initializeDiagnosticLogging({ homeDir: home, env: { PROFILEPILOT_LOG_ROOT: logRoot }, captureConsole: false });

  // Load real global-instructions module isolated to temp home
  const instructionsMod = loadTsModule("src/main/global-instructions.ts", {
    stubs: { "node:os": { homedir: () => home } }
  });

  // Real StartupSettingsManager backed by in-memory login item API
  let loginItemEnabled = false;
  const startupManager = new StartupSettingsManager(
    path.join(root, "startup-settings.json"),
    {
      getLoginItemSettings: () => ({ openAtLogin: loginItemEnabled, executableWillLaunchAtLogin: loginItemEnabled }),
      setLoginItemSettings: (settings) => { loginItemEnabled = settings.openAtLogin === true; }
    },
    { platform: "win32", isPackaged: true, executablePath: "C:\\ProfilePilot\\ProfilePilot.exe", appPath: "C:\\ProfilePilot" }
  );

  // Controllable state for overlay, shell integration, wrappers, skills, CLI, input-guard, app update
  let agentOverlayEnabled = true;
  let shellStatus = {
    supported: true,
    installed: false,
    managed: false,
    path: path.join(home, ".zshenv"),
    error: null
  };
  let toolAvailability = overrides.toolAvailability ?? "installed";
  let wrapperInstalled = false;
  let skillInstalled = false;
  let skillUpToDate = false;
  let cliInstalled = false;
  let cliUpToDate = false;
  let inputGuardGranted = false;
  let inputGuardRequests = 0;
  let mutations = 0;
  const lifecycleCalls = [];

  const buildDiagnostic = () => ({
    inspectedAt: "2026-12-24T08:00:00.000Z",
    ready: cliInstalled && shellStatus.installed && skillInstalled,
    shellIntegration: { ...shellStatus },
    wrapperDirectory: path.join(home, ".profilepilot", "bin"),
    tools: [
      {
        key: "agent-browser",
        label: "ProfilePilot TypeScript 浏览器引擎",
        availability: toolAvailability,
        executablePath: toolAvailability === "installed" ? "/mock/agent-browser" : null,
        version: toolAvailability === "installed" ? "1.0.0" : null,
        source: toolAvailability === "installed" ? "binary" : null,
        installCommand: "install",
        verifyCommand: "verify",
        error: null
      }
    ],
    wrappers: [
      {
        key: "agent-browser",
        label: "agent-browser",
        wrapperPath: path.join(home, ".profilepilot", "bin", "wrapper.cjs"),
        launcherPath: path.join(home, ".profilepilot", "bin", "agent-browser"),
        wrapperInstalled,
        launcherInstalled: wrapperInstalled
      }
    ],
    skills: [
      {
        key: "profilepilot",
        label: "ProfilePilot Skill",
        skillId: "profilepilot",
        installed: skillInstalled,
        managed: skillInstalled,
        upToDate: skillUpToDate,
        installedTargetCount: skillInstalled ? 3 : 0,
        managedTargetCount: skillInstalled ? 3 : 0,
        targetCount: 3,
        installPath: path.join(home, ".agents", "skills", "profilepilot"),
        targets: [
          { host: "shared", label: "共享 Agent", path: path.join(home, ".agents", "skills", "profilepilot"), installed: skillInstalled, managed: skillInstalled, upToDate: skillUpToDate },
          { host: "codex", label: "Codex", path: path.join(home, ".codex", "skills", "profilepilot"), installed: skillInstalled, managed: skillInstalled, upToDate: skillUpToDate },
          { host: "claude", label: "Claude", path: path.join(home, ".claude", "skills", "profilepilot"), installed: skillInstalled, managed: skillInstalled, upToDate: skillUpToDate }
        ],
        error: null
      }
    ],
    managementCli: {
      installed: cliInstalled,
      bundleInstalled: cliInstalled,
      launcherInstalled: cliInstalled,
      upToDate: cliUpToDate,
      bundlePath: path.join(home, ".profilepilot", "cli", "profilepilot-cli.cjs"),
      launcherPath: path.join(home, ".profilepilot", "cli-bin", "ppilot"),
      skill: {
        key: "profilepilot",
        label: "ProfilePilot Skill",
        skillId: "profilepilot",
        installed: skillInstalled,
        managed: skillInstalled,
        upToDate: skillUpToDate,
        installedTargetCount: skillInstalled ? 3 : 0,
        managedTargetCount: skillInstalled ? 3 : 0,
        targetCount: 3,
        installPath: path.join(home, ".agents", "skills", "profilepilot"),
        targets: [],
        error: null
      },
      error: null
    },
    inputGuard: {
      platform: "darwin",
      supported: true,
      granted: inputGuardGranted,
      appName: "ProfilePilot Input Guard",
      appPath: path.join(home, "Applications", "ProfilePilot Input Guard.app"),
      inspectedAt: "2026-12-24T08:00:00.000Z",
      error: null
    }
  });

  const appUpdateState = {
    channel: "stable",
    version: "0.1.0",
    commit: "9916e75abcdef",
    phase: "available",
    nextVersion: "0.2.0",
    notes: "Bug fixes and CLI parity"
  };

  const settingsDeps = {
    getShellIntegrationStatus: async () => ({ ...shellStatus }),
    setShellIntegrationEnabled: async (enabled) => {
      if (!enabled && shellStatus.installed && !shellStatus.managed) {
        const err = new Error("manual shell integration");
        err.code = "SHELL_INTEGRATION_NOT_MANAGED";
        throw err;
      }
      shellStatus = { ...shellStatus, installed: enabled, managed: enabled };
      return { ...shellStatus };
    },
    inspectAgentIntegration: async () => buildDiagnostic(),
    setAgentWrapperEnabled: async (_tool, enabled) => {
      if (enabled && toolAvailability !== "installed") {
        const err = new Error("missing tool");
        err.code = "AGENT_TOOL_REQUIRED";
        throw err;
      }
      wrapperInstalled = enabled;
      if (enabled) shellStatus = { ...shellStatus, installed: true, managed: true };
      return buildDiagnostic();
    },
    setAgentSkillEnabled: async (_tool, enabled) => {
      skillInstalled = enabled;
      skillUpToDate = enabled;
      return buildDiagnostic();
    },
    setProfilePilotCliEnabled: async (enabled) => {
      cliInstalled = enabled;
      cliUpToDate = enabled;
      skillInstalled = enabled;
      skillUpToDate = enabled;
      if (enabled) shellStatus = { ...shellStatus, installed: true, managed: true };
      else if (!wrapperInstalled && shellStatus.managed) shellStatus = { ...shellStatus, installed: false, managed: false };
      return buildDiagnostic();
    },
    setProfilePilotCliSkillEnabled: async (enabled) => {
      cliInstalled = enabled;
      cliUpToDate = enabled;
      skillInstalled = enabled;
      skillUpToDate = enabled;
      return buildDiagnostic();
    },
    requestInputGuardPermission: async () => {
      inputGuardRequests += 1;
      inputGuardGranted = true;
      return buildDiagnostic().inputGuard;
    },
    readGlobalInstructions: () => instructionsMod.readGlobalInstructions(),
    writeGlobalInstruction: (req) => instructionsMod.writeGlobalInstruction(req),
    undoGlobalInstruction: (req) => instructionsMod.undoGlobalInstruction(req),
    ensureClaudeInstructionShell: () => instructionsMod.ensureClaudeInstructionShell()
  };

  const profileManager = {
    getState: async () => ({
      profiles: [],
      agentOverlayEnabled,
      shellIntegration: { ...shellStatus }
    }),
    setAgentOverlayEnabled: async (enabled) => {
      agentOverlayEnabled = Boolean(enabled);
    }
  };

  const serverOptions = {
    profileManager,
    getStartupSettingsManager: () => startupManager,
    getAppUpdateStatus: () => ({ ...appUpdateState }),
    settingsDeps,
    appVersion: "0.1.0",
    appLifecycle: {
      status: () => ({ channel: "stable", sourceRoot: null, watching: false }),
      request: (method) => lifecycleCalls.push(method)
    },
    onMutation: () => { mutations += 1; }
  };

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    home,
    mgmtRoot,
    logRoot,
    env: { ...process.env, PROFILEPILOT_MANAGEMENT_ROOT: mgmtRoot, PROFILEPILOT_LOG_ROOT: logRoot },
    serverOptions,
    getMutations: () => mutations,
    getLifecycleCalls: () => lifecycleCalls,
    getInputGuardRequests: () => inputGuardRequests,
    setShellStatus: (next) => { shellStatus = { ...shellStatus, ...next }; },
    setToolAvailability: (next) => { toolAvailability = next; },
    agentsPath: path.join(home, ".codex", "AGENTS.md"),
    claudePath: path.join(home, ".claude", "CLAUDE.md")
  };
}

test("CLI parser covers all S01-15 subcommands, aliases, and rejects invalid arguments", () => {
  assert.deepEqual(parseSettingsCliArgs(["status", "--json"]), { json: true, command: { action: "settings.status" } });
  assert.deepEqual(parseSettingsCliArgs(["startup"]), { json: false, command: { action: "settings.startup.get" } });
  assert.deepEqual(parseSettingsCliArgs(["startup", "get", "--json"]), { json: true, command: { action: "settings.startup.get" } });
  assert.deepEqual(parseSettingsCliArgs(["startup", "enable", "--dry-run"]), {
    json: false,
    command: { action: "settings.startup.set", enabled: true, dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["startup", "disable"]), {
    json: false,
    command: { action: "settings.startup.set", enabled: false }
  });
  assert.deepEqual(parseSettingsCliArgs(["overlay"]), { json: false, command: { action: "settings.overlay.get" } });
  assert.deepEqual(parseSettingsCliArgs(["overlay", "disable", "--json"]), {
    json: true,
    command: { action: "settings.overlay.set", enabled: false }
  });
  assert.deepEqual(parseSettingsCliArgs(["shell-integration", "enable", "--dry-run"]), {
    json: false,
    command: { action: "settings.shell_integration.set", enabled: true, dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["integrations"]), { json: false, command: { action: "settings.integrations.inspect" } });
  assert.deepEqual(parseSettingsCliArgs(["integrations", "inspect", "--json"]), { json: true, command: { action: "settings.integrations.inspect" } });
  assert.deepEqual(parseSettingsCliArgs(["wrapper", "agent-browser", "enable", "--dry-run"]), {
    json: false,
    command: { action: "settings.wrapper.set", tool: "agent-browser", enabled: true, dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["skill", "profilepilot", "disable", "--dry-run"]), {
    json: false,
    command: { action: "settings.skill.set", tool: "profilepilot", enabled: false, dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["skill", "agent-browser", "enable"]), {
    json: false,
    command: { action: "settings.skill.set", tool: "agent-browser", enabled: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["cli", "enable", "--dry-run"]), {
    json: false,
    command: { action: "settings.cli.set", enabled: true, dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["cli-skill", "disable"]), {
    json: false,
    command: { action: "settings.cli_skill.set", enabled: false }
  });
  assert.deepEqual(parseSettingsCliArgs(["input-guard"]), { json: false, command: { action: "settings.input_guard.status" } });
  assert.deepEqual(parseSettingsCliArgs(["input-guard", "request-permission", "--json"]), {
    json: true,
    command: { action: "settings.input_guard.request_permission" }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions"]), {
    json: false,
    view: "list",
    command: { action: "settings.instructions.read" }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions", "read", "AGENTS.md", "--json"]), {
    json: true,
    view: "read",
    command: { action: "settings.instructions.read", target: "codex-agents" }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions", "write", "agents", "--content", "- leading dash", "--expected-revision", "abc123", "--dry-run"]), {
    json: false,
    command: {
      action: "settings.instructions.write",
      target: "codex-agents",
      content: "- leading dash",
      expectedRevision: "abc123",
      dryRun: true
    }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions", "write", "codex-agents", "--file", "-", "--json"]), {
    json: true,
    contentFile: "-",
    command: { action: "settings.instructions.write", target: "codex-agents", content: "" }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions", "undo", "claude", "--dry-run"]), {
    json: false,
    command: { action: "settings.instructions.undo", target: "claude-memory", dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["instructions", "ensure-claude-shell", "--dry-run"]), {
    json: false,
    command: { action: "settings.instructions.ensure_claude_shell", dryRun: true }
  });
  assert.deepEqual(parseSettingsCliArgs(["update-status", "--json"]), {
    json: true,
    command: { action: "settings.update_status" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["app", "update-status", "--json"]), {
    json: true,
    command: { action: "settings.update_status" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["settings", "status", "--json"]), {
    json: true,
    command: { action: "settings.status" }
  });

  // Help & negative validation cases
  assert.equal(parseSettingsCliArgs([]).help, true);
  assert.equal(parseSettingsCliArgs(["--help"]).help, true);
  assert.match(settingsCliHelpText(), /ppilot settings status/);
  assert.throws(() => parseSettingsCliArgs(["unknown"]), /不支持/);
  assert.throws(() => parseSettingsCliArgs(["startup", "get", "--dry-run"]), /只读/);
  assert.throws(() => parseSettingsCliArgs(["wrapper", "playwright-cli", "enable"]), /不支持的 Wrapper/);
  assert.throws(() => parseSettingsCliArgs(["skill", "unknown-tool", "enable"]), /不支持的 Skill/);
  assert.throws(() => parseSettingsCliArgs(["cli", "status"]), /用法/);
  assert.throws(() => parseSettingsCliArgs(["input-guard", "open"]), /用法/);
  assert.throws(() => parseSettingsCliArgs(["instructions", "read", "bogus-target"]), /不支持的全局指令目标/);
  assert.throws(() => parseSettingsCliArgs(["instructions", "write", "codex-agents"]), /--content.*--file/);
  assert.throws(() => parseSettingsCliArgs(["instructions", "write", "codex-agents", "--content", "a", "--file", "b.md"]), /不能同时使用/);
  assert.throws(() => parseSettingsCliArgs(["instructions", "write", "codex-agents", "--content", "x".repeat(1024 * 1024 + 1)]), /1MB/);
  assert.throws(() => parseProfilePilotCliArgs(["app", "kill"]), /status\|quit\|restart\|update-status/);
});

test("ppilot app <status|quit|restart> remains 100% backward compatible alongside update-status", async (t) => {
  const f = createFixture(t);
  for (const method of ["status", "quit", "restart"]) {
    const parsed = parseProfilePilotCliArgs(["app", method, "--json"]);
    assert.deepEqual(parsed, { json: true, command: { action: "app", method } });
    const data = await executeProfilePilotManagementCommand(parsed.command, f.serverOptions);
    assert.equal(data.pid, process.pid);
    assert.equal(data.channel, "stable");
    assert.equal(data.accepted, method === "status" ? undefined : true);
  }
  assert.deepEqual(f.getLifecycleCalls(), ["quit", "restart"]);

  // Both protocol forms of update-status return identical read-only update metadata
  const viaSettings = await executeProfilePilotManagementCommand({ action: "settings.update_status" }, f.serverOptions);
  const viaApp = await executeProfilePilotManagementCommand({ action: "app", method: "update-status" }, f.serverOptions);
  assert.deepEqual(viaApp, viaSettings);
  assert.equal(viaSettings.version, "0.1.0");
  assert.equal(viaSettings.nextVersion, "0.2.0");
  assert.equal(viaSettings.readOnly, true);
  assert.deepEqual(viaSettings.guiOnlyActions, ["open"]);

  // Missing update service returns structured error
  await assert.rejects(
    executeProfilePilotManagementCommand({ action: "settings.update_status" }, { profileManager: f.serverOptions.profileManager }),
    (err) => err?.code === "APP_UPDATE_UNAVAILABLE"
  );
});

test("E2E over management socket: startup, overlay, shell-integration, integrations, wrapper, skill, cli, cli-skill, input-guard, status & update-status", async (t) => {
  const f = createFixture(t);
  const handle = await startProfilePilotManagementServer({
    ...f.serverOptions,
    homeDir: f.home,
    env: f.env
  });
  t.after(() => handle.close());

  const run = async (args, stdin) => {
    const io = createIo();
    const code = await runProfilePilotCli(args, io, { homeDir: f.home, env: f.env, stdin });
    return { code, io };
  };

  // 1. Combined status
  {
    const { code, io } = await run(["settings", "status", "--json"]);
    assert.equal(code, 0);
    const data = io.json().data;
    assert.equal(data.startup.enabled, false);
    assert.equal(data.overlay.enabled, true);
    assert.equal(data.shellIntegration.installed, false);
    assert.equal(data.integrations.ready, false);
    assert.equal(data.appUpdate.nextVersion, "0.2.0");
    assert.equal(Array.isArray(data.instructions.files), true);
    assert.equal("content" in data.instructions.files[0], false, "settings status must not dump raw instruction content");
    assert.equal(f.getMutations(), 0);
  }

  // 2. Startup dry-run & live toggle
  {
    const dry = await run(["settings", "startup", "enable", "--dry-run", "--json"]);
    assert.equal(dry.code, 0);
    assert.equal(dry.io.json().data.dryRun, true);
    assert.equal(dry.io.json().data.changed, true);
    assert.equal(dry.io.json().data.startup.enabled, false);
    assert.equal(f.getMutations(), 0);

    const on = await run(["settings", "startup", "enable", "--json"]);
    assert.equal(on.code, 0);
    assert.equal(on.io.json().data.startup.enabled, true);
    assert.equal(on.io.json().data.changed, true);
    assert.equal(f.getMutations(), 1);

    const get = await run(["settings", "startup", "get", "--json"]);
    assert.equal(get.code, 0);
    assert.equal(get.io.json().data.startup.enabled, true);

    const off = await run(["settings", "startup", "disable", "--json"]);
    assert.equal(off.code, 0);
    assert.equal(off.io.json().data.startup.enabled, false);
  }

  // 3. Overlay dry-run & live toggle
  {
    const dry = await run(["settings", "overlay", "disable", "--dry-run", "--json"]);
    assert.equal(dry.code, 0);
    assert.equal(dry.io.json().data.dryRun, true);
    assert.equal(dry.io.json().data.enabled, true);
    assert.equal(dry.io.json().data.planned.enabled, false);

    const off = await run(["settings", "overlay", "disable", "--json"]);
    assert.equal(off.code, 0);
    assert.equal(off.io.json().data.enabled, false);
    assert.equal(off.io.json().data.previous, true);

    const get = await run(["settings", "overlay", "--json"]);
    assert.equal(get.code, 0);
    assert.equal(get.io.json().data.enabled, false);
  }

  // 4. Shell integration dry-run unmanaged blocker & live toggle
  {
    f.setShellStatus({ installed: true, managed: false });
    const dryBlocked = await run(["settings", "shell-integration", "disable", "--dry-run", "--json"]);
    assert.equal(dryBlocked.code, 0);
    assert.equal(dryBlocked.io.json().data.canApply, false);
    assert.equal(dryBlocked.io.json().data.blockerCode, "SHELL_INTEGRATION_NOT_MANAGED");

    const liveBlocked = await run(["settings", "shell-integration", "disable", "--json"]);
    assert.equal(liveBlocked.code, 1);
    assert.equal(liveBlocked.io.errJson().error.code, "SHELL_INTEGRATION_NOT_MANAGED");

    f.setShellStatus({ installed: false, managed: false });
    const enabled = await run(["settings", "shell-integration", "enable", "--json"]);
    assert.equal(enabled.code, 0);
    assert.equal(enabled.io.json().data.shellIntegration.installed, true);
    assert.equal(enabled.io.json().data.shellIntegration.managed, true);
  }

  // 5. Wrapper dry-run blocker + live enable/disable
  {
    f.setToolAvailability("missing");
    const dryMissing = await run(["settings", "wrapper", "agent-browser", "enable", "--dry-run", "--json"]);
    assert.equal(dryMissing.code, 0);
    assert.equal(dryMissing.io.json().data.canApply, false);
    assert.equal(dryMissing.io.json().data.blockerCode, "AGENT_TOOL_REQUIRED");

    f.setToolAvailability("installed");
    const on = await run(["settings", "wrapper", "agent-browser", "enable", "--json"]);
    assert.equal(on.code, 0);
    assert.equal(on.io.json().data.changed, true);
    assert.equal(on.io.json().data.integrations.wrappers[0].wrapperInstalled, true);

    const off = await run(["settings", "wrapper", "agent-browser", "disable", "--json"]);
    assert.equal(off.code, 0);
    assert.equal(off.io.json().data.integrations.wrappers[0].wrapperInstalled, false);
  }

  // 6. Skill, CLI & CLI-Skill dry-run + live
  {
    const drySkill = await run(["settings", "skill", "profilepilot", "enable", "--dry-run", "--json"]);
    assert.equal(drySkill.code, 0);
    assert.equal(drySkill.io.json().data.dryRun, true);
    assert.equal(drySkill.io.json().data.currentlyInstalled, false);

    const onSkill = await run(["settings", "skill", "profilepilot", "enable", "--json"]);
    assert.equal(onSkill.code, 0);
    assert.equal(onSkill.io.json().data.integrations.skills[0].installed, true);

    const dryCli = await run(["settings", "cli", "enable", "--dry-run", "--json"]);
    assert.equal(dryCli.code, 0);
    assert.equal(dryCli.io.json().data.dryRun, true);
    assert.equal(dryCli.io.json().data.currentlyInstalled, false);

    const onCli = await run(["settings", "cli", "enable", "--json"]);
    assert.equal(onCli.code, 0);
    assert.equal(onCli.io.json().data.integrations.managementCli.installed, true);
    assert.equal(onCli.io.json().data.integrations.ready, true);

    const offCliSkill = await run(["settings", "cli-skill", "disable", "--json"]);
    assert.equal(offCliSkill.code, 0);
    assert.equal(offCliSkill.io.json().data.integrations.managementCli.installed, false);
  }

  // 7. Input guard status & request-permission
  {
    const status = await run(["settings", "input-guard", "status", "--json"]);
    assert.equal(status.code, 0);
    assert.equal(status.io.json().data.inputGuard.granted, false);
    assert.deepEqual(status.io.json().data.guiOnlyActions, ["openInputGuardSettings"]);

    const requested = await run(["settings", "input-guard", "request-permission", "--json"]);
    assert.equal(requested.code, 0);
    assert.equal(f.getInputGuardRequests(), 1);
    assert.equal(requested.io.json().data.inputGuard.granted, true);
  }

  // 8. Human-readable output for update-status (both settings and app namespaces) & help
  {
    const upd1 = await run(["settings", "update-status"]);
    assert.equal(upd1.code, 0);
    assert.match(upd1.io.out(), /0\.1\.0/);
    assert.match(upd1.io.out(), /0\.2\.0/);
    assert.match(upd1.io.out(), /GUI/);

    const upd2 = await run(["app", "update-status"]);
    assert.equal(upd2.code, 0);
    assert.equal(upd2.io.out(), upd1.io.out());

    const help = await run(["settings", "--help"]);
    assert.equal(help.code, 0);
    assert.match(help.io.out(), /ppilot settings instructions write/);
  }
});

test("Global instructions write/undo/ensure-claude-shell preserve revision/backup safety, --dry-run, stdin/file input, and redact diagnostic logs", async (t) => {
  const f = createFixture(t);
  const handle = await startProfilePilotManagementServer({
    ...f.serverOptions,
    homeDir: f.home,
    env: f.env
  });
  t.after(() => handle.close());

  const run = async (args, stdin) => {
    const io = createIo();
    const code = await runProfilePilotCli(args, io, { homeDir: f.home, env: f.env, stdin });
    return { code, io };
  };

  // Initial list: neither file exists yet
  const initial = await run(["settings", "instructions", "list", "--json"]);
  assert.equal(initial.code, 0);
  const initialAgents = initial.io.json().data.files.find((x) => x.id === "codex-agents");
  assert.equal(initialAgents.exists, false);

  // Dry-run write previews backup + claude shell creation without touching disk
  const secretV1 = "# Global Rules\nSECRET_GLOBAL_INSTRUCTION_TOKEN_987654321\n";
  const dryWrite = await run([
    "settings", "instructions", "write", "codex-agents",
    "--content", secretV1,
    "--expected-revision", initialAgents.revision,
    "--dry-run", "--json"
  ]);
  assert.equal(dryWrite.code, 0);
  assert.equal(dryWrite.io.json().data.dryRun, true);
  assert.equal(dryWrite.io.json().data.changed, true);
  assert.equal(dryWrite.io.json().data.willCreateBackup, true);
  assert.equal(dryWrite.io.json().data.willCreateClaudeShell, true);
  assert.equal(fs.existsSync(f.agentsPath), false, "dry-run must not write AGENTS.md");
  assert.equal(fs.existsSync(f.claudePath), false, "dry-run must not write CLAUDE.md");

  // Live write creates AGENTS.md, backup, and CLAUDE.md reference shell
  const liveWrite = await run([
    "settings", "instructions", "write", "codex-agents",
    "--content", secretV1,
    "--expected-revision", initialAgents.revision,
    "--json"
  ]);
  assert.equal(liveWrite.code, 0);
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), secretV1);
  assert.equal(fs.existsSync(f.claudePath), true);
  const revV1 = liveWrite.io.json().data.file.revision;

  // Read back specific target
  const readOne = await run(["settings", "instructions", "read", "codex-agents", "--json"]);
  assert.equal(readOne.code, 0);
  assert.equal(readOne.io.json().data.file.content, secretV1);

  // Stale expected-revision is rejected on both dry-run and live write
  const secretConflict = "SECRET_CONFLICT_SENTINEL_112233\n";
  const staleDry = await run([
    "settings", "instructions", "write", "codex-agents",
    "--content", secretConflict,
    "--expected-revision", initialAgents.revision,
    "--dry-run", "--json"
  ]);
  assert.equal(staleDry.code, 1);
  assert.equal(staleDry.io.errJson().error.code, "GLOBAL_INSTRUCTION_CONFLICT");

  const staleLive = await run([
    "settings", "instructions", "write", "codex-agents",
    "--content", secretConflict,
    "--expected-revision", initialAgents.revision,
    "--json"
  ]);
  assert.equal(staleLive.code, 1);
  assert.equal(staleLive.io.errJson().error.code, "GLOBAL_INSTRUCTION_CONFLICT");
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), secretV1);

  // Writing read-only claude-memory fails on both dry-run and live
  const roDry = await run([
    "settings", "instructions", "write", "claude-memory",
    "--content", "nope",
    "--dry-run", "--json"
  ]);
  assert.equal(roDry.code, 1);
  assert.equal(roDry.io.errJson().error.code, "GLOBAL_INSTRUCTION_READONLY_REFERENCE");

  // Write via --file <PATH> and via --file - (stdin)
  const srcFile = path.join(f.root, "new-rules.md");
  fs.writeFileSync(srcFile, "from-file-v2\n", "utf8");
  const fromFile = await run([
    "settings", "instructions", "write", "codex-agents",
    "--file", srcFile,
    "--expected-revision", revV1,
    "--json"
  ]);
  assert.equal(fromFile.code, 0);
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), "from-file-v2\n");
  const revV2 = fromFile.io.json().data.file.revision;

  const fromStdin = await run(
    ["settings", "instructions", "write", "codex-agents", "--file", "-", "--expected-revision", revV2, "--json"],
    Readable.from(["from-stdin-v3\n"])
  );
  assert.equal(fromStdin.code, 0);
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), "from-stdin-v3\n");
  const revV3 = fromStdin.io.json().data.file.revision;

  // Undo --dry-run does not modify file or consume backup; live undo restores v2
  const undoDry = await run([
    "settings", "instructions", "undo", "codex-agents",
    "--expected-revision", revV3,
    "--dry-run", "--json"
  ]);
  assert.equal(undoDry.code, 0);
  assert.equal(undoDry.io.json().data.dryRun, true);
  assert.equal(undoDry.io.json().data.canUndo, true);
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), "from-stdin-v3\n");

  const undoLive = await run([
    "settings", "instructions", "undo", "codex-agents",
    "--expected-revision", revV3,
    "--json"
  ]);
  assert.equal(undoLive.code, 0);
  assert.equal(fs.readFileSync(f.agentsPath, "utf8"), "from-file-v2\n");

  // Diverge CLAUDE.md and test ensure-claude-shell --dry-run & live repair
  fs.writeFileSync(f.claudePath, "custom divergent content\n", "utf8");
  const shellDry = await run(["settings", "instructions", "ensure-claude-shell", "--dry-run", "--json"]);
  assert.equal(shellDry.code, 0);
  assert.equal(shellDry.io.json().data.dryRun, true);
  assert.equal(shellDry.io.json().data.diverged, true);
  assert.equal(shellDry.io.json().data.changed, true);
  assert.equal(fs.readFileSync(f.claudePath, "utf8"), "custom divergent content\n");

  const shellLive = await run(["settings", "instructions", "ensure-claude-shell", "--json"]);
  assert.equal(shellLive.code, 0);
  assert.equal(shellLive.io.json().data.changed, true);
  assert.equal(shellLive.io.json().data.file.isReferenceShell, true);

  const shellIdempotent = await run(["settings", "instructions", "ensure-claude-shell", "--json"]);
  assert.equal(shellIdempotent.code, 0);
  assert.equal(shellIdempotent.io.json().data.changed, false);

  // Verify diagnostic logs recorded metadata but NEVER leaked raw instruction content
  const logFiles = fs.readdirSync(f.logRoot).filter((name) => name.endsWith(".jsonl") || name.endsWith(".log"));
  assert.ok(logFiles.length > 0, "diagnostic log file should exist");
  const allLogs = logFiles.map((name) => fs.readFileSync(path.join(f.logRoot, name), "utf8")).join("\n");
  assert.match(allLogs, /settings\.instructions\.write/);
  assert.match(allLogs, /"content_redacted":true/);
  assert.equal(allLogs.includes("SECRET_GLOBAL_INSTRUCTION_TOKEN_987654321"), false, "diagnostic logs must redact instruction content");
  assert.equal(allLogs.includes("SECRET_CONFLICT_SENTINEL_112233"), false, "diagnostic logs must redact failed instruction content");
  assert.equal(allLogs.includes("from-stdin-v3"), false, "diagnostic logs must never record stdin instruction text");
});
