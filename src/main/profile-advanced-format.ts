import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "./profilepilot-management-protocol";

export function formatProfileAdvancedCliSuccess(
  response: Extract<ProfilePilotManagementResponse, { ok: true }>,
  action?: ProfilePilotManagementCommand["action"]
): string | null {
  const data = response.data as Record<string, unknown>;
  if (action === "profile.proxy.get" || action === "profile.proxy.set") {
    const profile = data.profile as Record<string, unknown> | undefined;
    const proxy = (data.dry_run ? data.planned_proxy : data.proxy) as Record<string, unknown> | undefined;
    const prefix = data.dry_run ? "[Dry Run] 代理预览" : action === "profile.proxy.get" ? "代理配置" : "代理已更新";
    const summary = formatProxySummary(proxy);
    const restart = data.dry_run && data.restart_required ? "（需先关闭运行中的 Profile）" : "";
    return `${prefix}：${String(profile?.name || "")} · ${summary}${restart}\n`;
  }
  if (action === "profile.bifrost.snapshot") {
    const bifrost = data.bifrost as Record<string, unknown>;
    const status = bifrost.running ? `运行中 (主端口 ${String(bifrost.mainPort ?? "-")})` : bifrost.installed ? "已安装（未运行）" : "未安装";
    const rules = Array.isArray(bifrost.localRules) ? bifrost.localRules.length : 0;
    const ports = Array.isArray(bifrost.ports) ? bifrost.ports.length : 0;
    return `Bifrost：${status} · 规则 ${rules} 条 · 端口绑定 ${ports} 个\n`;
  }
  if (action === "profile.bifrost.disable_rule") {
    const prefix = data.dry_run ? "[Dry Run] 计划停用 Bifrost 规则" : "已停用 Bifrost 规则";
    return `${prefix}：${String(data.rule_name || "")}\n`;
  }
  if (action === "profile.agent_settings") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `Agent 访问策略：${String(profile?.name || "")} · ${data.agent_access === "blocked" ? "已禁止" : "允许"}\n`;
  }
  if (action === "profile.tag") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `项目标签：${String(profile?.name || "")} · ${data.project_tag ? String(data.project_tag) : "（无）"}\n`;
  }
  if (action === "profile.mini_pin") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `${data.pinned ? "已固定到 Mini" : "已取消 Mini 固定"}：${String(profile?.name || "")}\n`;
  }
  if (action === "profile.order.get" || action === "profile.order.set") {
    const order = action === "profile.order.set"
      ? (data.order as string[])
      : (data.scope === "mini" ? data.mini_profile_order : data.main_profile_order) as string[] | undefined;
    if (action === "profile.order.get" && data.scope === "all") {
      const main = Array.isArray(data.main_profile_order) ? data.main_profile_order.join(", ") || "（默认）" : "（默认）";
      const mini = Array.isArray(data.mini_profile_order) ? data.mini_profile_order.join(", ") || "（默认）" : "（默认）";
      return `主列表顺序：${main}\nMini 顺序：${mini}\n`;
    }
    return `${data.scope === "mini" ? "Mini" : "主列表"}顺序：${Array.isArray(order) && order.length ? order.join(", ") : "（默认）"}\n`;
  }
  if (action === "profile.shortcut") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `快捷启动键：${String(profile?.name || "")} · ${data.quick_launch_shortcut ? String(data.quick_launch_shortcut) : "（未绑定）"}\n`;
  }
  if (action === "profile.readiness") {
    const receipt = data.readiness as Record<string, unknown>;
    const target = receipt.target as Record<string, unknown>;
    const blockers = Array.isArray(receipt.blockerCodes) ? receipt.blockerCodes : [];
    const unknowns = Array.isArray(receipt.unknownCodes) ? receipt.unknownCodes : [];
    return `就绪检查：${String(target?.profileName || "")} · ${String(receipt.overall || "unknown")}${blockers.length ? ` · 阻塞：${blockers.join(", ")}` : ""}${unknowns.length ? ` · 待确认：${unknowns.join(", ")}` : ""}\n`;
  }
  if (action === "profile.suggest_port") {
    return `建议 CDP 端口：${String(data.port)}（期望 ${String(data.preferred_port)}${data.preferred_available ? "，可用" : `，已被占用：${String(data.preferred_owner || "未知")}`}）\n`;
  }
  if (action === "profile.focus") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `已置前：${String(profile?.name || "")} · ${String(profile?.id || "")}\n`;
  }
  if (action === "profile.frontmost") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `前台状态：${String(profile?.name || "")} · ${data.frontmost ? "位于前台" : "不在前台"}（${String(data.window_activation || "unknown")}）\n`;
  }
  if (action === "profile.connect_system_chrome") {
    const profile = data.profile as Record<string, unknown> | undefined;
    return `已发起连接运行中的系统 Chrome：${String(profile?.name || "")}\n`;
  }
  if (action === "profile.external.list") {
    const list = Array.isArray(data.external_instances) ? data.external_instances as Array<Record<string, unknown>> : [];
    if (!list.length) return "当前没有发现外部 Chrome 实例。\n";
    return `${list.map((item) => `PID ${String(item.pid)}  ${String(item.browser)}  ${item.cdp_port ? `CDP ${item.cdp_port}` : "无 CDP"}  ${String(item.user_data_dir)}`).join("\n")}\n`;
  }
  if (action === "profile.external.focus") {
    return `已置前外部 Chrome 实例：${String(data.user_data_dir || "")}\n`;
  }
  if (action === "profile.external.close") {
    if (data.dry_run) {
      const instance = data.instance as Record<string, unknown> | undefined;
      return `[Dry Run] 计划关闭外部 Chrome 实例：PID ${String(instance?.pid ?? "?")} · ${String(instance?.user_data_dir || "")}\n`;
    }
    return `已关闭外部 Chrome 实例：${String(data.user_data_dir || "")}\n`;
  }
  if (action === "profile.cdp.clients") {
    const profile = data.profile as Record<string, unknown> | undefined;
    const clients = Array.isArray(data.clients) ? data.clients as Array<Record<string, unknown>> : [];
    if (!clients.length) return `Profile“${String(profile?.name || "")}”当前没有外部 CDP 客户端连接。\n`;
    return `${clients.map((c) => `PID ${String(c.pid)}  ${String(c.label)}${c.session ? `  session=${String(c.session)}` : ""}${c.agent ? `  agent=${String(c.agent)}` : ""}`).join("\n")}\n`;
  }
  if (action === "profile.cdp.disconnect") {
    if (data.dry_run) {
      const client = data.client as Record<string, unknown> | undefined;
      return `[Dry Run] 计划断开 CDP 客户端：PID ${String(client?.pid ?? "?")}（${String(client?.label || "")}）\n`;
    }
    return `已断开 CDP 客户端：PID ${String(data.disconnected_pid ?? "?")}\n`;
  }
  if (action === "profile.takeover") {
    if (data.dry_run) {
      return `[Dry Run] 计划接管 ${String(data.target_count ?? 0)} 条 Agent 连接（${String(data.profile_name || "")}）\n`;
    }
    return `接管完成（${String(data.profile_name || "")}）：成功 ${String(data.success_count ?? 0)}/${String(data.target_count ?? 0)}，失败 ${String(data.failure_count ?? 0)}\n`;
  }
  if (action === "profile.resume") {
    return `交还控制权完成（${String(data.profile_name || "")}）：成功 ${String(data.success_count ?? 0)}/${String(data.target_count ?? 0)}，失败 ${String(data.failure_count ?? 0)}\n`;
  }
  if (action === "profile.takeover_history") {
    const history = Array.isArray(data.history) ? data.history as Array<Record<string, unknown>> : [];
    if (!history.length) return "暂无 Agent 接管历史记录。\n";
    return `${history.map((e) => `${String(e.at || "")}  ${String(e.profileName || e.profileId || "")}${e.session ? `  session=${String(e.session)}` : ""}${e.agent ? `  ${String(e.agent)}` : ""}`).join("\n")}\n`;
  }
  if (action === "profile.sync_diff") {
    const diff = data.diff as { summary?: Record<string, unknown> } | undefined;
    const s = diff?.summary || {};
    return `账号同步差异：可同步 ${String(s.syncable_count ?? 0)}（变更 ${String(s.changed_count ?? 0)} / 目标缺失 ${String(s.target_missing_count ?? 0)}），一致 ${String(s.same_count ?? 0)}\n`;
  }
  if (action === "profile.clones.list") {
    const clones = Array.isArray(data.clones) ? data.clones as Array<Record<string, unknown>> : [];
    if (!clones.length) return "没有找到副本 Profile。\n";
    return `${clones.map((c) => `${c.running ? "运行中" : "未运行"}  ${String(c.name)}  ${String(c.id)}  源=${String(c.cloned_from_profile_id || "")}${c.project_tag ? `  #${String(c.project_tag)}` : ""}`).join("\n")}\n`;
  }
  if (action === "profile.clones.refresh") {
    if (data.dry_run) return `[Dry Run] 计划刷新 ${String(data.planned_count ?? 0)} 个副本\n`;
    return `副本刷新完成：已刷新 ${String(data.refreshed_count ?? 0)} 个，跳过 ${String(data.skipped_count ?? 0)} 个\n${data.login_message ? `${data.login_message}\n` : ""}`;
  }
  if (action === "profile.clones.reset") {
    if (data.dry_run) {
      const target = data.target_profile as Record<string, unknown> | undefined;
      return `[Dry Run] 计划重置副本“${String(target?.name || "")}”\n`;
    }
    return `副本重置完成：已覆盖 ${String(data.copied_count ?? 0)} 项，跳过 ${String(data.skipped_count ?? 0)} 项\n${data.login_message ? `${data.login_message}\n` : ""}`;
  }
  if (action === "profile.clones.recycle") {
    if (data.dry_run) {
      return `[Dry Run] 发现 ${String(data.candidate_count ?? 0)} 个超过 ${String(data.days ?? 0)} 天未使用的闲置副本\n`;
    }
    return `闲置副本回收完成（>= ${String(data.days ?? 0)} 天）：已删除 ${String(data.deleted_count ?? 0)} 个\n`;
  }
  if (action === "profile.clones.launch") {
    if (data.dry_run) return `[Dry Run] 计划启动 ${String(data.planned_count ?? 0)} 个空闲副本\n`;
    return `副本批量启动完成：成功 ${String(data.launched_count ?? 0)} 个，失败 ${String(data.failed_count ?? 0)} 个\n`;
  }
  return null;
}

function formatProxySummary(proxy: Record<string, unknown> | undefined): string {
  if (!proxy || proxy.kind === "system") return "跟随系统代理";
  if (proxy.kind === "direct") return "直接联网（绕过系统代理）";
  if (proxy.kind === "upstream") {
    const up = proxy.upstream as Record<string, unknown> | undefined;
    return `上游代理 ${String(up?.server || "")}${up?.has_credentials ? "（含鉴权，已脱敏）" : ""}${up?.bypass_list ? ` · 绕过 ${String(up.bypass_list)}` : ""}`;
  }
  const bf = proxy.bifrost as Record<string, unknown> | undefined;
  const ruleCount = (Array.isArray(bf?.rules) ? bf.rules.length : 0) + (Array.isArray(bf?.group_rules) ? bf.group_rules.length : 0);
  return `Bifrost 127.0.0.1:${String(bf?.listener_port ?? "?")} · ${ruleCount} 条规则`;
}

export function profileAdvancedHelpSection(): string {
  return `
高级代理、Bifrost 与外观/策略管理：
  ppilot browser profile proxy get <名称|ID> [--json]
  ppilot browser profile proxy set <名称|ID> --mode <system|direct|upstream|bifrost> [--server <URL> [--bypass <LIST>]] [--port <PORT> --rule <NAME> [--group-rule <G/R>]] [--dry-run] [--json]
  ppilot browser profile proxy clear <名称|ID> [--dry-run] [--json]
  ppilot browser bifrost status [--json]                                      （同 ppilot browser profile bifrost status）
  ppilot browser bifrost disable-rule <规则名> [--dry-run] [--json]
  ppilot browser profile agent-access <名称|ID> [allow|block] [--json]
  ppilot browser profile tag <名称|ID> [<标签>|--clear] [--json]
  ppilot browser profile pin <名称|ID> [--off] [--json]                       / unpin <名称|ID>
  ppilot browser profile order [main|mini] [<名称|ID>...|--clear] [--json]    / order set --scope <main|mini> ...
  ppilot browser profile shortcut <名称|ID> [<快捷键>|--clear] [--json]

就绪检查、端口建议、窗口与系统 Chrome：
  ppilot browser profile readiness <名称|ID> [--port <PORT>] [--proxy-kind <KIND>] [--require-agent-control] [--require-foreground] [--target-url <SUBSTR>] [--json]
  ppilot browser profile suggest-port [期望端口] [--json]
  ppilot browser profile focus <名称|ID> [--json]
  ppilot browser profile frontmost <名称|ID> [--json]
  ppilot browser profile connect-system <原生名称|ID> [--json]

外部实例、CDP 客户端与 Agent 接管：
  ppilot browser profile external <list|focus <DIR>|close <DIR> [--dry-run] --yes> [--json]
  ppilot browser profile cdp clients <名称|ID> [--json]
  ppilot browser profile cdp disconnect <名称|ID> <PID> [--dry-run] --yes [--json]
  ppilot browser profile takeover <名称|ID> [--session <S>] [--pid <PID>] [--reason <REASON>] [--dry-run] [--json]
  ppilot browser profile resume <名称|ID> [--session <S>] [--pid <PID>] [--json]
  ppilot browser profile takeover-history [--profile <名称|ID>] [--limit <N>] [--json]

副本池与同步差异：
  ppilot browser profile sync-diff <源名称|ID> <目标名称|ID> [--all] [--json]
  ppilot browser profile clones list [<源名称|ID>] [--json]
  ppilot browser profile clones refresh <源名称|ID> [--dry-run] [--json]      （别名 refresh-clones）
  ppilot browser profile clones reset <副本名称|ID> [--dry-run] --yes [--json]（别名 reset-clone）
  ppilot browser profile clones recycle --days <N> [--dry-run] --yes [--json] （别名 recycle-clones）
  ppilot browser profile clones launch <源名称|ID> [--dry-run] [--json]       （别名 launch-clones）
`;
}
