import { googleSyncDefault } from "../shared/login-notice";
import { MAC_FULL_DISK_ACCESS_STEPS } from "../shared/native-extension-only";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "./profilepilot-management-protocol";
import { formatProfileAdvancedCliSuccess, profileAdvancedHelpSection } from "./profile-advanced-format";

export function formatProfileCliSuccess(
  response: Extract<ProfilePilotManagementResponse, { ok: true }>,
  action?: ProfilePilotManagementCommand["action"]
): string {
  const advanced = formatProfileAdvancedCliSuccess(response, action);
  if (advanced !== null) return advanced;
  const data = response.data as Record<string, unknown>;
  if (action === "profile.list") {
    const profiles = Array.isArray(data.profiles) ? data.profiles as Array<Record<string, unknown>> : [];
    const metadata = data.native_profile_metadata as { status?: unknown; error_code?: unknown } | undefined;
    const extensionOnly = Array.isArray(data.extension_only_profiles) ? data.extension_only_profiles as Array<Record<string, unknown>> : [];
    const extensionRows = extensionOnly.map((profile) => `${(profile.connected ? "已连接" : "未连接").padEnd(5)}  ${"仅扩展连接".padEnd(8)}  ${String(profile.name)}  ${String(profile.id)}  （只读${profile.connected ? "，可用 ppilot browser --profile 使用" : "，扩展当前未连接"}）`);
    const reason = metadata?.status === "permission_denied" ? "无读取权限" : metadata?.status === "invalid" ? "清单格式无法识别" : `读取失败${typeof metadata?.error_code === "string" ? ` ${metadata.error_code}` : ""}`;
    const grant = metadata?.status === "permission_denied" && process.platform === "darwin" ? `如需完整列表：${MAC_FULL_DISK_ACCESS_STEPS}\n` : "";
    const note = metadata && typeof metadata.status === "string"
      ? `注意：未能读取系统 Chrome 的 Profile 清单（${reason}），系统 Profile 的名称和管理操作暂不可用；${extensionRows.length ? "上面列出的是扩展上报的连接。" : "已连接的扩展可用 ppilot browser status 查看。"}\n${grant}`
      : "";
    if (!profiles.length && !extensionRows.length) return `没有可用 Profile。\n${note}`;
    const rows = profiles.map((profile) => {
      const state = profile.running ? "运行中" : "未运行";
      const access = profile.agent_access === "blocked" ? "Agent 禁止" : "Agent 可用";
      return `${profile.is_agent_default ? "[默认] " : ""}${state.padEnd(5)}  ${access.padEnd(8)}  ${String(profile.name)}  ${String(profile.id)}`;
    });
    return `${[...rows, ...extensionRows].join("\n")}\n${note}`;
  }
  if (action === "profile.default") {
    const saved = data.saved as { id: string; name: string } | null;
    return saved ? `默认 Profile：${saved.name} · ${saved.id}${data.profile ? "" : " · 当前不可用"}\n` : "尚未设置默认 Profile。\n";
  }
  if (action === "profile.get") {
    return `${formatProfileLine(data.profile as Record<string, unknown>)}\n`;
  }
  if (action === "profile.delete") {
    const deleted = data.deleted_profile as Record<string, unknown>;
    return `已删除 Profile“${String(deleted?.name || "")}”${data.recoverable ? "，数据已移入废纸篓" : ""}。\n`;
  }
  if (action === "profile.clone") {
    const syncStatus = data.sync_status as { summary?: string } | undefined;
    const dbscNote = typeof data.dbscWarning === "string" && data.dbscWarning ? `提示：${data.dbscWarning}\n` : "";
    if (data.dry_run) {
      const names = Array.isArray(data.planned_names) ? data.planned_names.join("、") : "";
      return `[Dry Run] 计划克隆 ${String(data.planned_count || 0)} 份（模式：${String(data.clone_mode)}）：${names}\n${syncStatus?.summary ? `${syncStatus.summary}\n` : ""}${dbscNote}`;
    }
    const created = Array.isArray(data.created) ? data.created as Array<Record<string, unknown>> : [];
    const lines = created.map((item) => `  - ${String(item.name)} · ${String(item.profile_id)}${item.port ? ` · CDP ${item.port}` : ""}${item.launched ? " · 已启动" : ""}`);
    return `克隆完成（${created.length} 份）：\n${lines.join("\n")}\n${syncStatus?.summary ? `${syncStatus.summary}\n` : ""}${dbscNote}`;
  }
  if (action === "profile.import") {
    const syncStatus = data.sync_status as { summary?: string } | undefined;
    const dbscNote = typeof data.dbscWarning === "string" && data.dbscWarning ? `提示：${data.dbscWarning}\n` : "";
    const items = Array.isArray(data.items) ? data.items as Array<Record<string, unknown>> : [];
    if (data.dry_run) {
      const lines = items.map((item) => `  - ${String((item.source_profile as Record<string, unknown>)?.id || "")} -> ${String(item.planned_name || "")} (${String(item.clone_mode || "")})`);
      return `[Dry Run] 计划导入 ${items.length} 个原生 Profile：\n${lines.join("\n")}\n${syncStatus?.summary ? `${syncStatus.summary}\n` : ""}${dbscNote}`;
    }
    const lines = items.map((item) => `  - ${String(item.name)} · ${String(item.profile_id)}${item.port ? ` · CDP ${item.port}` : ""}${item.launched ? " · 已启动" : ""}`);
    return `导入完成（${items.length} 个原生 Profile）：\n${lines.join("\n")}\n${syncStatus?.summary ? `${syncStatus.summary}\n` : ""}${dbscNote}`;
  }
  if (action === "profile.sync") {
    const syncStatus = data.sync_status as { summary?: string } | undefined;
    const dbscNote = typeof data.dbscWarning === "string" && data.dbscWarning ? `提示：${data.dbscWarning}\n` : "";
    const hasNotice = (data.account_sync as { login_notice?: unknown } | null)?.login_notice;
    const prefix = data.dry_run ? "[Dry Run] 账号同步预览" : hasNotice ? "本地数据同步完成" : "账号同步完成";
    return `${prefix}：${syncStatus?.summary || "完成"}\n${dbscNote}`;
  }
  const profile = data.profile as Record<string, unknown>;
  const changed = data.changed === false ? "无需变更" : "完成";
  const note = typeof data.launch_mode_note === "string" && data.launch_mode_note ? `\n说明：${data.launch_mode_note}` : "";
  return `${changed}：${formatProfileLine(profile)}${note}\n`;
}

export function formatProfileLine(profile: Record<string, unknown> | undefined): string {
  if (!profile) return "Profile 状态未知";
  const mode = typeof profile.effective_launch_mode === "string" ? profile.effective_launch_mode : null;
  const cdp = typeof profile.cdp_port === "number" ? ` · CDP ${profile.cdp_port}` : "";
  const modeLabel = profile.running
    ? (mode === "cdp" || typeof profile.cdp_port === "number" ? `运行中（CDP${typeof profile.cdp_port === "number" ? ` ${profile.cdp_port}` : ""}）` : "运行中（普通模式）")
    : "未运行";
  return `${String(profile.name)} · ${modeLabel}${!profile.running ? cdp : ""} · ${String(profile.id)}`;
}

export function profileCliHelpText(): string {
  return `ppilot browser profile · Profile 管理命令（兼容 ppilot profile）

子命令分工（不要混用）：
  create       新建空的独立 Profile（不复制任何 Cookie、书签或登录数据）
  clone        从已有独立或系统原生 Profile 复制出 1-20 份独立副本（自动分配固定 CDP 端口）
  import       将系统原生浏览器 Profile（如 native:Default，或 --all）安全导入为新的独立 Profile
  sync         在两个已有 Profile 之间同步本地账号/Profile 数据（兼容别名 account-sync；支持 --dry-run）

常用命令：
  ppilot browser profile default [名称|ID|--clear] [--json]
  ppilot browser profile list [--json]
  ppilot browser profile get <名称|ID> [--json]
  ppilot browser profile create --name <名称> [--browser chrome|edge|brave|chromium] [--json]
  ppilot browser profile clone <源名称|ID> [--name <前缀>] [--count <1-20>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]
  ppilot browser profile import <原生名称|ID>|--all [--name <前缀>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]
  ppilot browser profile sync <源名称|ID> <目标名称|ID> [--all] [--include-extensions] [--only-extensions] [--include-google] [--launch] [--dry-run] [--json]
  ppilot browser profile account-sync <源名称|ID> <目标名称|ID> [...]
  ppilot browser profile state export [<源名称|ID>] --out <文件> [--domains <d1,d2>] [--include-google] [--passphrase-stdin|--passphrase-env <VAR>] [--cdp <端口>] [--json]
  ppilot browser profile state import <目标名称|ID> --in <文件> [--replace] [--launch] [--shred-input] [--passphrase-stdin|--passphrase-env <VAR>] [--json]
  ppilot browser profile rename <名称|ID> <新名称> [--json]
  ppilot browser profile configure <名称|ID> --hide-automation <on|off> [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--background] [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--headless|--headed] [--xvfb] [--no-sandbox] [--json]
  ppilot browser profile stop <名称|ID> [--json]
  ppilot browser profile delete <名称|ID> --yes [--json]
${profileAdvancedHelpSection()}
重要说明：
  - macOS 从系统 Chrome 复制时请查看 sync_status.summary 和每个目标的 login_notice；本地数据复制完成不等于网站已登录。
  - macOS 从系统 Chrome 克隆（含刷新、重置副本）不带 Google 账号的登录，以免来源资料的 Google 被登出；需要时请在副本里单独登录。
  - macOS 从系统 Chrome 同步（profile sync）：${googleSyncDefault}确实要带请加 --include-google；结果里的 google_login 说明这次怎样处理。
  - clone / import / sync 复制或同步的是本地 Profile/账号数据（sync_status.local_data_synced），不会自动验证第三方网站实时登录态（live_web_auth_verified: false）；仍需打开目标站点确认登录是否有效。
  - DBSC/ABE 提示：硬件绑定的 DBSC/ABE 登录态（如 Google / 高风控 OAuth）无法跨克隆或跨机移植；涉及 Google/OAuth 登录流时，优先附着实时运行的 native:Default（ppilot browser --profile native:Default）。
  - start 响应会返回 effective_launch_mode 与 launch_mode_reason：若已迁移的未打包扩展在 Chrome 137+ 需要运行时加载，普通 start 也会自动开启 CDP；若 Profile 已在运行，则保持原模式不强行重启。
  - 修改/同步目标仅支持 ProfilePilot 创建的独立 Profile（manageable: true）；系统原生 Profile 只能作为查询或 clone/import/sync 的来源。
`;
}

export function topLevelCliHelpText(version: string): string {
  return `ppilot · ProfilePilot CLI ${version}

用法：
  ppilot                                      进入对话并选择 Profile
  ppilot --profile <名称|ID>                   使用指定 Profile 对话
  ppilot --resume <任务ID>                     继续已有对话
  ppilot browser <method>                     ppilot browser CLI：扩展 / Gateway 统一浏览器控制
  ppilot browser --help                       浏览器命令与会话说明
  ppilot browser profile --help               Profile 管理详细用法（create vs clone / import / sync）
  ppilot gateway <start|status|ping|stop>     管理独立 Browser Gateway 守护进程（纯 Node，无头 Linux 无需 Electron）
  ppilot electron --help                      Electron 应用窗口控制与会话说明
  ppilot desktop --help                       本机 Windows / macOS 桌面、原生窗口与控件
  ppilot skydive --help                       Skydive 浮窗（Blossom）、屏幕标注（Ink）与 Agent 光标
  ppilot gpui --help                          GPUI 应用元素树、交互、截图与性能调试
  ppilot remote --help                        远程电脑、浏览器、Electron 与 Windows 控件
  ppilot phone --help                         ppilot phone CLI：Android / iPhone 设备、会话与手机控制
  ppilot mobile --help                        ProfilePilot 移动版连接服务（开启/配置、安全配对文件、已授权设备管理与撤销）
  ppilot phone wrap --help                    为脚本或工具建立手机控制会话
  ppilot phone adb --help                     ADB 兼容命令
  ppilot flow --help                          ppilot flow CLI v1.0：跨 6 端 AI 肌肉记忆（录制、编译、校验、回放、导入导出与自愈治理）
  ppilot vault --help                         本地零明文凭据保险箱（OS Keychain / DPAPI / 1Password 绑定与 RFC6238 TOTP）
  ppilot <run|chat|list|show|watch|reply|resume|pause|cancel|takeover|send> [参数]
  ppilot agent --help                         内置 Agent 完整非交互管理命令（检索/状态/归档/分支/回退/压缩/批次重试/配置/记忆/资料/模板/附件/导出/用量）
  ppilot schedule --help                      定时任务管理（list/get/save/enable/disable/run/delete、时区与补跑策略）
  ppilot review --help                        自动使用复盘（status/configure/enable/disable/reset/run/reports/feedback/save-template/export）
  ppilot template list [--json]
  ppilot material list [--json]
  ppilot chat --help
  ppilot status [--json]
  ppilot app <status|quit|restart|update-status> [--json]
  ppilot settings --help                      应用设置、开机自启动、Overlay、Shell/Agent 集成、全局指令与更新状态
  ppilot trace report [--since 14d] [--task-kind real|verification] [--json]
  控制命令的路由前可加 --task-kind real|verification --task-id TASK --operation-id STEP；恢复步骤可加 --recovery-of STEP。
  ppilot doctor [--profile ID | --device ID | --electron NAME_OR_ID | --window ID | --gpui TARGET_ID]
                [--route browser|phone|electron|desktop|gpui] [--session TASK] [--json]
  ppilot logs [--level <级别>] [--since <时间>] [--limit <数量>] [--follow] [--json]
  ppilot browser profile default [名称|ID|--clear] [--json]
  ppilot browser profile list [--json]
  ppilot browser profile get <名称|ID> [--json]
  ppilot browser profile create --name <名称> [--browser chrome|edge|brave|chromium] [--json]   新建空 Profile（不复制登录数据）
  ppilot browser profile clone <源名称|ID> [--name <前缀>] [--count <1-20>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]
  ppilot browser profile import <原生名称|ID>|--all [--name <前缀>] [--base-port <端口>] [--include-extensions] [--launch] [--dry-run] [--json]
  ppilot browser profile sync <源名称|ID> <目标名称|ID> [--all] [--include-extensions] [--only-extensions] [--include-google] [--launch] [--dry-run] [--json]
  ppilot browser profile state <export|import> --help                         跨机加密登录态包导出与导入（scrypt + AES-256-GCM，零明文落盘）
  ppilot browser profile rename <名称|ID> <新名称> [--json]
  ppilot browser profile configure <名称|ID> --hide-automation <on|off> [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--background] [--json]
  ppilot browser profile start <名称|ID> [--cdp [端口]] [--headless|--headed] [--xvfb] [--no-sandbox] [--json]
  ppilot browser profile stop <名称|ID> [--json]
  ppilot browser profile delete <名称|ID> --yes [--json]

说明：
  ppilot profile <操作> 保留为 ppilot browser profile <操作> 的兼容入口；account-sync 为 sync 的兼容别名。
  create 仅建空目录；clone 复制任意已有 Profile 为新副本；import 专门导入系统原生 Profile；sync 在两个已有 Profile 间同步本地数据。
  对话需要交互终端；任务与桌面应用同步，桌面应用需保持运行。
  logs 可在桌面应用未运行时读取本地脱敏诊断日志；--since 支持 30m、2h、7d 或 ISO 时间。
  doctor 检查桌面应用连接、版本、运行环境和最近 24 小时错误。
  修改/同步目标仅支持 ProfilePilot 创建的独立 Profile；系统 Profile 可查询并作为 clone/import/sync 的来源。
  --hide-automation 持久保存 Chromium 自动化标记设置，下次启动生效，不保证通过网站验证。
  CLI 通过本机受保护 Socket 调用正在运行的 ProfilePilot，不会直接修改 profiles.json。
`;
}
