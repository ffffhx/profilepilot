import type { AppUpdateState } from "../shared/app-update";
import type { StartupSettings } from "../shared/startup-settings";
import type {
  AgentIntegrationDiagnostic,
  AgentSkillKey,
  BrowserDriverKind,
  ShellIntegrationStatus
} from "../shared/types";
import {
  ensureClaudeInstructionShell,
  readGlobalInstructions,
  undoGlobalInstruction,
  writeGlobalInstruction
} from "./global-instructions";
import {
  INPUT_GUARD_ACCESSIBILITY_SETTINGS_URL,
  requestInputGuardPermission
} from "./input-guard-companion";
import { ProfileManagerError } from "./profile-manager-error";
import type { ManagementProfileManager } from "./profile-management-commands";
import {
  executeInstructionsSettingsCommand,
  MAX_GLOBAL_INSTRUCTION_BYTES,
  summarizeInstructions,
  SUPPORTED_INSTRUCTION_TARGETS,
  type SettingsInstructionsCommand,
  type SettingsInstructionsDeps
} from "./settings-instructions-management";
import {
  getShellIntegrationStatus,
  inspectAgentIntegration,
  setAgentSkillEnabled,
  setAgentWrapperEnabled,
  setProfilePilotCliEnabled,
  setProfilePilotCliSkillEnabled,
  setShellIntegrationEnabled
} from "./shell-integration";

export { MAX_GLOBAL_INSTRUCTION_BYTES, SUPPORTED_INSTRUCTION_TARGETS };
export const SUPPORTED_WRAPPER_TOOLS: readonly BrowserDriverKind[] = ["agent-browser"];
export const SUPPORTED_SKILL_TOOLS: readonly AgentSkillKey[] = ["profilepilot", "agent-browser", "profilepilot-cli"];

export type ProfilePilotSettingsCommand =
  | SettingsInstructionsCommand
  | { action: "settings.status" }
  | { action: "settings.startup.get" }
  | { action: "settings.startup.set"; enabled: boolean; dryRun?: boolean }
  | { action: "settings.overlay.get" }
  | { action: "settings.overlay.set"; enabled: boolean; dryRun?: boolean }
  | { action: "settings.shell_integration.get" }
  | { action: "settings.shell_integration.set"; enabled: boolean; dryRun?: boolean }
  | { action: "settings.integrations.inspect" }
  | { action: "settings.wrapper.set"; tool: BrowserDriverKind; enabled: boolean; dryRun?: boolean }
  | { action: "settings.skill.set"; tool: AgentSkillKey; enabled: boolean; dryRun?: boolean }
  | { action: "settings.cli.set"; enabled: boolean; dryRun?: boolean }
  | { action: "settings.cli_skill.set"; enabled: boolean; dryRun?: boolean }
  | { action: "settings.input_guard.status" }
  | { action: "settings.input_guard.request_permission" }
  | { action: "settings.update_status" };

export interface StartupSettingsPort {
  get(): StartupSettings;
  setEnabled(enabled: boolean): StartupSettings;
}

export interface SettingsManagementDependencies extends SettingsInstructionsDeps {
  getShellIntegrationStatus: () => Promise<ShellIntegrationStatus>;
  setShellIntegrationEnabled: (enabled: boolean) => Promise<ShellIntegrationStatus>;
  inspectAgentIntegration: () => Promise<AgentIntegrationDiagnostic>;
  setAgentWrapperEnabled: (tool: BrowserDriverKind, enabled: boolean) => Promise<AgentIntegrationDiagnostic>;
  setAgentSkillEnabled: (tool: AgentSkillKey, enabled: boolean) => Promise<AgentIntegrationDiagnostic>;
  setProfilePilotCliEnabled: (enabled: boolean) => Promise<AgentIntegrationDiagnostic>;
  setProfilePilotCliSkillEnabled: (enabled: boolean) => Promise<AgentIntegrationDiagnostic>;
  requestInputGuardPermission: () => Promise<unknown>;
}

export interface SettingsManagementContext {
  profileManager: ManagementProfileManager;
  getStartupSettingsManager?: () => StartupSettingsPort | undefined;
  getAppUpdateStatus?: () => AppUpdateState | undefined;
  settingsDeps?: Partial<SettingsManagementDependencies>;
  onMutation?: () => void;
}

const SETTINGS_ACTIONS = new Set<string>([
  "settings.status",
  "settings.startup.get",
  "settings.startup.set",
  "settings.overlay.get",
  "settings.overlay.set",
  "settings.shell_integration.get",
  "settings.shell_integration.set",
  "settings.integrations.inspect",
  "settings.wrapper.set",
  "settings.skill.set",
  "settings.cli.set",
  "settings.cli_skill.set",
  "settings.input_guard.status",
  "settings.input_guard.request_permission",
  "settings.instructions.read",
  "settings.instructions.write",
  "settings.instructions.undo",
  "settings.instructions.ensure_claude_shell",
  "settings.update_status"
]);

export function isSettingsManagementAction(action: string): boolean {
  return SETTINGS_ACTIONS.has(action);
}

export function isSettingsRedactedErrorAction(action: string): boolean {
  return action.startsWith("settings.instructions.");
}

export function settingsCommandLogMetadata(command: ProfilePilotSettingsCommand): Record<string, unknown> {
  const base: Record<string, unknown> = { action: command.action };
  if ("dryRun" in command && command.dryRun === true) base.dry_run = true;
  if ("enabled" in command && typeof command.enabled === "boolean") base.enabled = command.enabled;
  if ("tool" in command && typeof command.tool === "string") base.tool = command.tool;
  if ("target" in command && typeof command.target === "string") base.target = command.target;
  if (command.action === "settings.instructions.write") {
    base.content_bytes = typeof command.content === "string" ? Buffer.byteLength(command.content, "utf8") : 0;
    base.content_redacted = true;
    if (command.expectedRevision) base.has_expected_revision = true;
  }
  if (command.action === "settings.instructions.undo" && command.expectedRevision) {
    base.has_expected_revision = true;
  }
  return base;
}

function resolveDeps(overrides?: Partial<SettingsManagementDependencies>): SettingsManagementDependencies {
  return {
    getShellIntegrationStatus: overrides?.getShellIntegrationStatus ?? getShellIntegrationStatus,
    setShellIntegrationEnabled: overrides?.setShellIntegrationEnabled ?? setShellIntegrationEnabled,
    inspectAgentIntegration: overrides?.inspectAgentIntegration ?? inspectAgentIntegration,
    setAgentWrapperEnabled: overrides?.setAgentWrapperEnabled ?? setAgentWrapperEnabled,
    setAgentSkillEnabled: overrides?.setAgentSkillEnabled ?? setAgentSkillEnabled,
    setProfilePilotCliEnabled: overrides?.setProfilePilotCliEnabled ?? setProfilePilotCliEnabled,
    setProfilePilotCliSkillEnabled: overrides?.setProfilePilotCliSkillEnabled ?? setProfilePilotCliSkillEnabled,
    requestInputGuardPermission: overrides?.requestInputGuardPermission ?? (() => requestInputGuardPermission()),
    readGlobalInstructions: overrides?.readGlobalInstructions ?? readGlobalInstructions,
    writeGlobalInstruction: overrides?.writeGlobalInstruction ?? writeGlobalInstruction,
    undoGlobalInstruction: overrides?.undoGlobalInstruction ?? undoGlobalInstruction,
    ensureClaudeInstructionShell: overrides?.ensureClaudeInstructionShell ?? ensureClaudeInstructionShell
  };
}

function assertBoolean(value: unknown, label: string): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new ProfileManagerError(`${label}必须是布尔值。`, "INVALID_SETTINGS_ARGUMENT");
  }
}

export async function executeSettingsManagementCommand(
  command: ProfilePilotSettingsCommand,
  context: SettingsManagementContext
): Promise<unknown> {
  const deps = resolveDeps(context.settingsDeps);
  if (command.action.startsWith("settings.instructions.")) {
    return executeInstructionsSettingsCommand(command as SettingsInstructionsCommand, deps, context.onMutation);
  }

  if (command.action === "settings.status") {
    const [state, integrations, instructionsSnapshot] = await Promise.all([
      context.profileManager.getState(),
      deps.inspectAgentIntegration(),
      deps.readGlobalInstructions()
    ]);
    const startupManager = context.getStartupSettingsManager?.();
    const startup: StartupSettings = startupManager
      ? startupManager.get()
      : { supported: false, enabled: false, requiresApproval: false, error: "开机自启动服务尚未就绪。" };
    return {
      inspectedAt: new Date().toISOString(),
      startup,
      overlay: { enabled: state.agentOverlayEnabled !== false },
      shellIntegration: integrations.shellIntegration,
      integrations,
      instructions: summarizeInstructions(instructionsSnapshot),
      appUpdate: context.getAppUpdateStatus?.() ?? null,
      guiOnlyActions: ["appUpdate.open", "openInputGuardSettings"]
    };
  }

  if (command.action === "settings.startup.get" || command.action === "settings.startup.set") {
    const startupManager = context.getStartupSettingsManager?.();
    if (!startupManager) {
      throw new ProfileManagerError("当前应用未提供开机自启动设置服务。", "STARTUP_SETTINGS_UNAVAILABLE");
    }
    if (command.action === "settings.startup.get") return { startup: startupManager.get() };
    assertBoolean(command.enabled, "开机自启动开关");
    const before = startupManager.get();
    if (command.dryRun) {
      return {
        dryRun: true,
        supported: before.supported,
        changed: before.supported && before.enabled !== command.enabled,
        current: before,
        planned: { enabled: command.enabled },
        startup: before
      };
    }
    const after = startupManager.setEnabled(command.enabled);
    context.onMutation?.();
    return { dryRun: false, changed: before.enabled !== after.enabled, previous: before, startup: after };
  }

  if (command.action === "settings.overlay.get" || command.action === "settings.overlay.set") {
    const beforeState = await context.profileManager.getState();
    const previous = beforeState.agentOverlayEnabled !== false;
    if (command.action === "settings.overlay.get") return { enabled: previous };
    assertBoolean(command.enabled, "Agent Overlay 开关");
    if (command.dryRun) {
      return { dryRun: true, enabled: previous, planned: { enabled: command.enabled }, changed: previous !== command.enabled };
    }
    if (!context.profileManager.setAgentOverlayEnabled) {
      throw new ProfileManagerError("当前应用未提供 Agent Overlay 设置服务。", "OVERLAY_SETTINGS_UNAVAILABLE");
    }
    await context.profileManager.setAgentOverlayEnabled(command.enabled);
    context.onMutation?.();
    const enabled = (await context.profileManager.getState()).agentOverlayEnabled !== false;
    return { dryRun: false, enabled, previous, changed: previous !== enabled };
  }

  if (command.action === "settings.shell_integration.get") {
    return { shellIntegration: await deps.getShellIntegrationStatus() };
  }

  if (command.action === "settings.shell_integration.set") {
    assertBoolean(command.enabled, "Shell 集成开关");
    const before = await deps.getShellIntegrationStatus();
    if (command.dryRun) {
      const blockerCode = !before.supported
        ? "SHELL_INTEGRATION_UNSUPPORTED"
        : (!command.enabled && before.installed && !before.managed ? "SHELL_INTEGRATION_NOT_MANAGED" : undefined);
      const canApply = !blockerCode;
      return {
        dryRun: true,
        current: before,
        planned: { enabled: command.enabled },
        changed: canApply && before.installed !== command.enabled,
        canApply,
        ...(blockerCode ? { blockerCode } : {}),
        shellIntegration: before
      };
    }
    const after = await deps.setShellIntegrationEnabled(command.enabled);
    context.onMutation?.();
    return { dryRun: false, changed: before.installed !== after.installed, previous: before, shellIntegration: after };
  }

  if (command.action === "settings.integrations.inspect") {
    return deps.inspectAgentIntegration();
  }

  if (command.action === "settings.wrapper.set") {
    if (typeof command.tool !== "string" || !(SUPPORTED_WRAPPER_TOOLS as readonly string[]).includes(command.tool)) {
      throw new ProfileManagerError(`不支持的 Agent 工具：${String(command.tool)}`, "AGENT_TOOL_UNSUPPORTED");
    }
    assertBoolean(command.enabled, "Wrapper 开关");
    const before = await deps.inspectAgentIntegration();
    const beforeWrapper = before.wrappers.find((item) => item.key === command.tool);
    const beforeInstalled = Boolean(beforeWrapper?.wrapperInstalled && beforeWrapper?.launcherInstalled);
    const toolInfo = before.tools.find((item) => item.key === command.tool);
    if (command.dryRun) {
      const missingTool = command.enabled && toolInfo?.availability !== "installed";
      return {
        dryRun: true,
        tool: command.tool,
        enabled: command.enabled,
        currentlyInstalled: beforeInstalled,
        changed: !missingTool && beforeInstalled !== command.enabled,
        canApply: !missingTool,
        ...(missingTool ? { blockerCode: "AGENT_TOOL_REQUIRED" } : {}),
        integrations: before
      };
    }
    const after = await deps.setAgentWrapperEnabled(command.tool, command.enabled);
    context.onMutation?.();
    const afterWrapper = after.wrappers.find((item) => item.key === command.tool);
    const afterInstalled = Boolean(afterWrapper?.wrapperInstalled && afterWrapper?.launcherInstalled);
    return { dryRun: false, tool: command.tool, enabled: command.enabled, changed: beforeInstalled !== afterInstalled, integrations: after };
  }

  if (command.action === "settings.skill.set") {
    if (typeof command.tool !== "string" || !(SUPPORTED_SKILL_TOOLS as readonly string[]).includes(command.tool)) {
      throw new ProfileManagerError(`不支持的 Agent 工具：${String(command.tool)}`, "AGENT_TOOL_UNSUPPORTED");
    }
    assertBoolean(command.enabled, "Skill 开关");
    const before = await deps.inspectAgentIntegration();
    const beforeSkill = before.skills[0] || before.managementCli.skill;
    if (command.dryRun) {
      return {
        dryRun: true,
        tool: command.tool,
        skillId: "profilepilot",
        enabled: command.enabled,
        currentlyInstalled: Boolean(beforeSkill?.installed),
        currentlyUpToDate: Boolean(beforeSkill?.upToDate),
        changed: Boolean(beforeSkill?.installed) !== command.enabled || (command.enabled && !beforeSkill?.upToDate),
        targets: beforeSkill?.targets || [],
        integrations: before
      };
    }
    const after = await deps.setAgentSkillEnabled(command.tool, command.enabled);
    context.onMutation?.();
    const afterSkill = after.skills[0] || after.managementCli.skill;
    return {
      dryRun: false,
      tool: command.tool,
      skillId: "profilepilot",
      enabled: command.enabled,
      changed: Boolean(beforeSkill?.installed) !== Boolean(afterSkill?.installed)
        || Boolean(beforeSkill?.upToDate) !== Boolean(afterSkill?.upToDate),
      integrations: after
    };
  }

  if (command.action === "settings.cli.set" || command.action === "settings.cli_skill.set") {
    assertBoolean(command.enabled, command.action === "settings.cli.set" ? "CLI 开关" : "CLI Skill 开关");
    const before = await deps.inspectAgentIntegration();
    const plannedEffects = command.enabled
      ? ["install-cli-bundle-and-launchers", "enable-shell-integration", "install-profilepilot-skill"]
      : ["archive-profilepilot-skill", "remove-cli-bundle-and-launchers", "disable-managed-shell-integration-if-unused"];
    if (command.dryRun) {
      return {
        dryRun: true,
        enabled: command.enabled,
        currentlyInstalled: before.managementCli.installed,
        currentlyUpToDate: before.managementCli.upToDate,
        changed: before.managementCli.installed !== command.enabled || (command.enabled && !before.managementCli.upToDate),
        plannedEffects,
        integrations: before
      };
    }
    const after = command.action === "settings.cli.set"
      ? await deps.setProfilePilotCliEnabled(command.enabled)
      : await deps.setProfilePilotCliSkillEnabled(command.enabled);
    context.onMutation?.();
    return {
      dryRun: false,
      enabled: command.enabled,
      changed: before.managementCli.installed !== after.managementCli.installed
        || before.managementCli.upToDate !== after.managementCli.upToDate,
      integrations: after
    };
  }

  if (command.action === "settings.input_guard.status") {
    const integrations = await deps.inspectAgentIntegration();
    return { inputGuard: integrations.inputGuard, settingsUrl: INPUT_GUARD_ACCESSIBILITY_SETTINGS_URL, guiOnlyActions: ["openInputGuardSettings"] };
  }

  if (command.action === "settings.input_guard.request_permission") {
    await deps.requestInputGuardPermission();
    const integrations = await deps.inspectAgentIntegration();
    context.onMutation?.();
    return {
      inputGuard: integrations.inputGuard,
      integrations,
      settingsUrl: INPUT_GUARD_ACCESSIBILITY_SETTINGS_URL,
      guiOnlyActions: ["openInputGuardSettings"]
    };
  }

  if (command.action === "settings.update_status") {
    const update = context.getAppUpdateStatus?.();
    if (!update) {
      throw new ProfileManagerError("当前应用未初始化更新状态服务。", "APP_UPDATE_UNAVAILABLE");
    }
    return {
      ...update,
      readOnly: true,
      guiOnlyActions: ["open"],
      guiOnlyNote: "CLI 仅提供只读更新状态查询；下载、打开安装包或外部下载链接与确认重启安装仅在桌面 GUI 中提供。"
    };
  }

  throw new ProfileManagerError("未知的设置管理命令。", "MANAGEMENT_COMMAND_UNKNOWN");
}
