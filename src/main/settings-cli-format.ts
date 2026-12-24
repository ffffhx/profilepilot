import type { AppUpdateState } from "../shared/app-update";
import type { StartupSettings } from "../shared/startup-settings";
import type {
  AgentIntegrationDiagnostic,
  GlobalInstructionFile,
  ShellIntegrationStatus
} from "../shared/types";
import type { ProfilePilotSettingsCommand } from "./settings-management";

export function settingsCliHelpText(): string {
  return `ppilot settings · 应用设置、Agent 集成、全局指令与更新状态 CLI

用法：
  ppilot settings status [--json]
  ppilot settings startup [get|enable|disable] [--dry-run] [--json]
  ppilot settings overlay [get|enable|disable] [--dry-run] [--json]
  ppilot settings shell-integration [get|enable|disable] [--dry-run] [--json]
  ppilot settings integrations [status|inspect] [--json]
  ppilot settings wrapper <agent-browser> <enable|disable> [--dry-run] [--json]
  ppilot settings skill <profilepilot|agent-browser|profilepilot-cli> <enable|disable> [--dry-run] [--json]
  ppilot settings cli <enable|disable> [--dry-run] [--json]
  ppilot settings cli-skill <enable|disable> [--dry-run] [--json]
  ppilot settings input-guard [status|request-permission] [--json]
  ppilot settings instructions [list|read] [TARGET] [--json]
  ppilot settings instructions write <TARGET> (--content <TEXT> | --file <PATH|->) [--expected-revision <SHA256>] [--dry-run] [--json]
  ppilot settings instructions undo <TARGET> [--expected-revision <SHA256>] [--dry-run] [--json]
  ppilot settings instructions ensure-claude-shell [--dry-run] [--json]
  ppilot settings update-status [--json]
  ppilot app update-status [--json]

说明：
  - 全局指令 TARGET 支持 codex-agents（别名 agents / AGENTS.md，可编辑主源）与 claude-memory（别名 claude / CLAUDE.md，只读引用壳）。
  - instructions write 会保留版本冲突检查（--expected-revision）与自动备份历史，支持 --dry-run 预览；诊断日志绝不记录指令正文。
  - update-status 为只读查询；触发下载、打开外部下载链接/安装包以及确认安装重启保留在桌面 GUI 中。
  - macOS Input Guard 打开系统设置面板（openInputGuardSettings）保留为 GUI 动作，CLI 提供 status 与 request-permission。
`;
}

function formatStartupLine(startup: StartupSettings | undefined): string {
  if (!startup) return "开机自启动：未知";
  if (!startup.supported) return `开机自启动：不支持${startup.error ? `（${startup.error}）` : ""}`;
  const state = startup.requiresApproval ? "待系统允许" : startup.enabled ? "已开启" : "已关闭";
  return `开机自启动：${state}${startup.error ? ` · 错误：${startup.error}` : ""}`;
}

function formatShellLine(shell: ShellIntegrationStatus | undefined): string {
  if (!shell) return "Shell 集成：未知";
  if (!shell.supported) return "Shell 集成：不支持";
  const state = shell.installed ? (shell.managed ? "已启用（托管）" : "已启用（手动）") : "未启用";
  return `Shell 集成：${state} · ${shell.path}${shell.error ? ` · 错误：${shell.error}` : ""}`;
}

function formatUpdateLine(update: Partial<AppUpdateState> | null | undefined): string {
  if (!update) return "应用更新：不可用";
  const channel = update.channel === "development" ? "开发版" : "正式版";
  const commit = update.commit ? ` · ${update.commit.slice(0, 8)}` : "";
  const extra = update.nextVersion ? ` · 新版本 ${update.nextVersion}` : "";
  const percent = typeof update.percent === "number" && update.phase === "downloading" ? ` (${Math.floor(update.percent)}%)` : "";
  const err = update.error ? ` · 错误：${update.error}` : "";
  return `应用版本：${update.version || "unknown"} (${channel}${commit}) · 阶段：${update.phase || "unknown"}${extra}${percent}${err}`;
}

function formatIntegrationsSummary(diag: AgentIntegrationDiagnostic | undefined): string[] {
  if (!diag) return ["Agent 集成：未知"];
  const lines = [
    `Agent 集成就绪：${diag.ready ? "是" : "否"}`,
    `  ${formatShellLine(diag.shellIntegration)}`,
    `  CLI (ppilot)：${diag.managementCli.installed ? (diag.managementCli.upToDate ? "已安装（最新）" : "已安装（可更新）") : "未安装"} · ${diag.managementCli.launcherPath}`
  ];
  for (const wrapper of diag.wrappers) {
    const installed = wrapper.wrapperInstalled && wrapper.launcherInstalled;
    lines.push(`  Wrapper (${wrapper.key})：${installed ? "已安装" : "未安装"} · ${wrapper.launcherPath}`);
  }
  for (const skill of diag.skills) {
    lines.push(`  Skill (${skill.skillId})：${skill.installed ? (skill.upToDate ? "已安装（最新）" : "已安装（可更新）") : "未安装"} (${skill.installedTargetCount}/${skill.targetCount})`);
  }
  const guard = diag.inputGuard;
  const guardState = !guard.supported ? "当前系统无需授权" : guard.granted ? "已授权" : "未授权";
  lines.push(`  Input Guard：${guardState}${guard.error ? ` · 错误：${guard.error}` : ""}`);
  return lines;
}

export function formatSettingsOutput(
  command: ProfilePilotSettingsCommand,
  data: Record<string, unknown>,
  view: "list" | "read" = "list"
): string {
  const dryPrefix = data.dryRun === true ? "[Dry Run] " : "";

  if (command.action === "settings.status") {
    const startup = data.startup as StartupSettings | undefined;
    const overlay = data.overlay as { enabled?: boolean } | undefined;
    const integrations = data.integrations as AgentIntegrationDiagnostic | undefined;
    const appUpdate = data.appUpdate as Partial<AppUpdateState> | null | undefined;
    const lines = [
      formatStartupLine(startup),
      `Agent Overlay：${overlay?.enabled ? "已开启" : "已关闭"}`,
      ...formatIntegrationsSummary(integrations),
      formatUpdateLine(appUpdate)
    ];
    return `${lines.join("\n")}\n`;
  }

  if (command.action === "settings.startup.get") {
    return `${formatStartupLine(data.startup as StartupSettings | undefined)}\n`;
  }
  if (command.action === "settings.startup.set") {
    const planned = (data.planned as { enabled?: boolean } | undefined)?.enabled;
    const label = data.dryRun ? `计划将开机自启动设为${planned ? "开启" : "关闭"}` : formatStartupLine(data.startup as StartupSettings | undefined);
    return `${dryPrefix}${label}${data.changed === false ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.overlay.get") {
    return `Agent Overlay：${data.enabled ? "已开启" : "已关闭"}\n`;
  }
  if (command.action === "settings.overlay.set") {
    const target = data.dryRun ? (data.planned as { enabled?: boolean } | undefined)?.enabled : data.enabled;
    return `${dryPrefix}Agent Overlay：${target ? "开启" : "关闭"}${data.changed === false ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.shell_integration.get") {
    return `${formatShellLine(data.shellIntegration as ShellIntegrationStatus | undefined)}\n`;
  }
  if (command.action === "settings.shell_integration.set") {
    if (data.dryRun) {
      const target = (data.planned as { enabled?: boolean } | undefined)?.enabled;
      const blocker = typeof data.blockerCode === "string" ? ` · 阻断：${data.blockerCode}` : "";
      return `${dryPrefix}计划将 Shell 集成设为${target ? "启用" : "停用"}${blocker}${data.changed === false && !blocker ? "（无变更）" : ""}\n`;
    }
    return `${formatShellLine(data.shellIntegration as ShellIntegrationStatus | undefined)}${data.changed === false ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.integrations.inspect") {
    return `${formatIntegrationsSummary(data as unknown as AgentIntegrationDiagnostic).join("\n")}\n`;
  }

  if (command.action === "settings.wrapper.set") {
    const blocker = typeof data.blockerCode === "string" ? ` · 阻断：${data.blockerCode}` : "";
    return `${dryPrefix}Wrapper (${String(data.tool)})：${data.enabled ? "启用" : "停用"}${blocker}${data.changed === false && !blocker ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.skill.set") {
    return `${dryPrefix}Skill (${String(data.tool)} -> ${String(data.skillId || "profilepilot")})：${data.enabled ? "启用" : "停用"}${data.changed === false ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.cli.set" || command.action === "settings.cli_skill.set") {
    const label = command.action === "settings.cli.set" ? "ProfilePilot CLI" : "ProfilePilot CLI Skill";
    return `${dryPrefix}${label}：${data.enabled ? "启用" : "停用"}${data.changed === false ? "（无变更）" : ""}\n`;
  }

  if (command.action === "settings.input_guard.status" || command.action === "settings.input_guard.request_permission") {
    const guard = data.inputGuard as AgentIntegrationDiagnostic["inputGuard"] | undefined;
    const state = !guard?.supported ? "当前系统无需授权" : guard.granted ? "已授权" : "未授权";
    const extra = guard?.supported && !guard.granted ? `\n提示：如需打开系统设置面板请在桌面 GUI 操作（${String(data.settingsUrl || "")}）。` : "";
    return `Input Guard：${state}${guard?.appPath ? ` · ${guard.appPath}` : ""}${guard?.error ? ` · 错误：${guard.error}` : ""}${extra}\n`;
  }

  if (command.action === "settings.instructions.read") {
    const files = Array.isArray(data.files) ? (data.files as GlobalInstructionFile[]) : [];
    const targetFile = data.file as GlobalInstructionFile | undefined;
    if (view === "read") {
      const selected = targetFile ? [targetFile] : files;
      return `${selected.map((file) => [
        `=== ${file.id} (${file.path}) ===`,
        `状态：${file.exists ? `${file.sizeBytes} bytes` : "不存在"} · revision=${file.revision.slice(0, 12)} · ${file.editable ? "可编辑" : "只读引用壳"}`,
        file.content
      ].join("\n")).join("\n\n")}\n`;
    }
    const lines = files.map((file) => {
      const diag = file.diagnostics?.length ? ` · 诊断：${file.diagnostics.map((d) => d.code).join(",")}` : "";
      return `${file.id}  ${file.exists ? `${file.sizeBytes}B` : "不存在"}  ${file.editable ? "editable" : "readonly"}  rev:${file.revision.slice(0, 12)}  ${file.path}${diag}`;
    });
    const undoIds = Array.isArray(data.undoAvailableIds) && data.undoAvailableIds.length
      ? (data.undoAvailableIds as string[]).join(", ")
      : "无";
    lines.push(`可撤销目标：${undoIds}`);
    return `${lines.join("\n")}\n`;
  }

  if (command.action === "settings.instructions.write") {
    if (data.dryRun) {
      return `${dryPrefix}全局指令写入预览 (${String(data.target)})：${data.changed ? "有变更" : "无变更"} · ${String(data.previousSizeBytes)}B -> ${String(data.nextSizeBytes)}B · 备份：${data.willCreateBackup ? "是" : "否"}${data.willCreateClaudeShell ? " · 将自动补建 CLAUDE.md 引用壳" : ""}\n`;
    }
    const file = data.file as GlobalInstructionFile | null | undefined;
    return `已写入全局指令 ${String(data.target)}（${file?.sizeBytes ?? 0}B · rev:${String(file?.revision || "").slice(0, 12)}）。\n`;
  }

  if (command.action === "settings.instructions.undo") {
    if (data.dryRun) {
      return `${dryPrefix}全局指令撤销预览 (${String(data.target)})：可回滚到最近备份（${String(data.lastBackupAt || "未知时间")}）。\n`;
    }
    const file = data.file as GlobalInstructionFile | null | undefined;
    return `已撤销全局指令 ${String(data.target)}（当前 ${file?.exists ? `${file.sizeBytes}B` : "不存在"} · rev:${String(file?.revision || "").slice(0, 12)}）。\n`;
  }

  if (command.action === "settings.instructions.ensure_claude_shell") {
    if (data.dryRun) {
      return `${dryPrefix}Claude 引用壳检查：${data.alreadyReferenceShell ? "已就绪（无变更）" : `将修复 ${String(data.path || "")}（备份：是）`}\n`;
    }
    return `Claude 引用壳已就绪${data.changed === false ? "（无变更）" : ""}。\n`;
  }

  if (command.action === "settings.update_status") {
    return `${formatUpdateLine(data as Partial<AppUpdateState>)}\n说明：${String(data.guiOnlyNote || "更新下载与安装仅在桌面 GUI 提供。")}\n`;
  }

  return `${JSON.stringify(data, null, 2)}\n`;
}
