import type {
  AgentControlNoticeReason,
  ProfileProxyConfig,
  ProfileReadinessExpectation
} from "../shared/types";
import { parseProxyEndpoint, redactProxyEndpoint } from "../shared/proxy-endpoint";

export type ProfileAdvancedManagementCommand =
  | { action: "profile.proxy.get"; selector: string }
  | { action: "profile.proxy.set"; selector: string; config: ProfileProxyConfig | null; dryRun?: boolean }
  | { action: "profile.bifrost.snapshot" }
  | { action: "profile.bifrost.disable_rule"; ruleName: string; dryRun?: boolean }
  | { action: "profile.agent_settings"; selector: string; agentAccessDisabled?: boolean }
  | { action: "profile.tag"; selector: string; tag?: string | null }
  | { action: "profile.mini_pin"; selector: string; pinned: boolean }
  | { action: "profile.order.get"; scope?: "main" | "mini" | "all" }
  | { action: "profile.order.set"; scope: "main" | "mini"; selectors: string[]; clear?: boolean }
  | { action: "profile.shortcut"; selector: string; shortcut?: string | null }
  | { action: "profile.readiness"; selector: string; expectation?: ProfileReadinessExpectation }
  | { action: "profile.suggest_port"; preferredPort?: number | null }
  | { action: "profile.focus"; selector: string }
  | { action: "profile.frontmost"; selector: string }
  | { action: "profile.connect_system_chrome"; selector: string }
  | { action: "profile.external.list" }
  | { action: "profile.external.focus"; userDataDir: string }
  | { action: "profile.external.close"; userDataDir: string; confirmed?: boolean; dryRun?: boolean }
  | { action: "profile.cdp.clients"; selector: string }
  | { action: "profile.cdp.disconnect"; selector: string; pid: number; confirmed?: boolean; dryRun?: boolean }
  | {
      action: "profile.takeover";
      selector: string;
      session?: string;
      pids?: number[];
      reason?: AgentControlNoticeReason;
      dryRun?: boolean;
    }
  | { action: "profile.resume"; selector: string; session?: string; pids?: number[] }
  | { action: "profile.takeover_history"; selector?: string; limit?: number }
  | { action: "profile.sync_diff"; source: string; target: string; onlyChanged?: boolean }
  | { action: "profile.clones.list"; source?: string }
  | { action: "profile.clones.refresh"; source: string; dryRun?: boolean }
  | { action: "profile.clones.reset"; selector: string; confirmed?: boolean; dryRun?: boolean }
  | { action: "profile.clones.recycle"; days: number; confirmed?: boolean; dryRun?: boolean }
  | { action: "profile.clones.launch"; source: string; dryRun?: boolean };

export const PROFILE_ADVANCED_ACTIONS = new Set<string>([
  "profile.proxy.get",
  "profile.proxy.set",
  "profile.bifrost.snapshot",
  "profile.bifrost.disable_rule",
  "profile.agent_settings",
  "profile.tag",
  "profile.mini_pin",
  "profile.order.get",
  "profile.order.set",
  "profile.shortcut",
  "profile.readiness",
  "profile.suggest_port",
  "profile.focus",
  "profile.frontmost",
  "profile.connect_system_chrome",
  "profile.external.list",
  "profile.external.focus",
  "profile.external.close",
  "profile.cdp.clients",
  "profile.cdp.disconnect",
  "profile.takeover",
  "profile.resume",
  "profile.takeover_history",
  "profile.sync_diff",
  "profile.clones.list",
  "profile.clones.refresh",
  "profile.clones.reset",
  "profile.clones.recycle",
  "profile.clones.launch"
]);

export function isProfileAdvancedAction(action: string): boolean {
  return PROFILE_ADVANCED_ACTIONS.has(action);
}

export function isProfileAdvancedCommand(
  command: { action: string }
): command is ProfileAdvancedManagementCommand {
  return PROFILE_ADVANCED_ACTIONS.has(command.action);
}

export function profileAdvancedCommandTimeoutMs(
  action: string | undefined,
  defaultTimeoutMs: number
): number | null {
  if (
    action === "profile.clones.refresh" ||
    action === "profile.clones.reset" ||
    action === "profile.clones.recycle" ||
    action === "profile.clones.launch"
  ) {
    return Math.max(defaultTimeoutMs, 180_000);
  }
  return null;
}

const PROXY_CREDENTIAL_PATTERN = /((?:https?|socks5h?):\/\/)([^/\s@]+)@/gi;

export function scrubProxySecretsInText(value: string): string {
  return value.replace(PROXY_CREDENTIAL_PATTERN, "$1");
}

export function sanitizeProfileAdvancedMetadata(
  command: ProfileAdvancedManagementCommand
): Record<string, unknown> {
  if (command.action === "profile.proxy.set") {
    const config = command.config;
    if (!config) {
      return { action: command.action, profile_selector: command.selector, proxy_kind: "system", dry_run: command.dryRun === true };
    }
    if (config.kind === "upstream") {
      const parsed = parseProxyEndpoint(config.server);
      return {
        action: command.action,
        profile_selector: command.selector,
        proxy_kind: "upstream",
        endpoint: redactProxyEndpoint(config.server),
        has_credentials: Boolean(parsed && (parsed.username !== undefined || parsed.password !== undefined)),
        has_bypass_list: Boolean(config.bypassList),
        dry_run: command.dryRun === true
      };
    }
    if (config.kind === "bifrost") {
      return {
        action: command.action,
        profile_selector: command.selector,
        proxy_kind: "bifrost",
        listener_port: config.listenerPort,
        rule_count: (config.rules?.length ?? 0) + (config.groupRules?.length ?? 0),
        dry_run: command.dryRun === true
      };
    }
    return { action: command.action, profile_selector: command.selector, proxy_kind: "direct", dry_run: command.dryRun === true };
  }
  if (command.action === "profile.bifrost.disable_rule") {
    return { action: command.action, rule_name: command.ruleName, dry_run: command.dryRun === true };
  }
  if (command.action === "profile.order.set") {
    return { action: command.action, scope: command.scope, count: command.selectors.length, clear: command.clear === true };
  }
  if (command.action === "profile.external.focus" || command.action === "profile.external.close") {
    return {
      action: command.action,
      user_data_dir: command.userDataDir,
      ...("dryRun" in command && command.dryRun === true ? { dry_run: true } : {})
    };
  }
  if (command.action === "profile.cdp.disconnect") {
    return { action: command.action, profile_selector: command.selector, pid: command.pid, dry_run: command.dryRun === true };
  }
  if (command.action === "profile.sync_diff") {
    return { action: command.action, source_profile: command.source, target_profile: command.target, only_changed: command.onlyChanged !== false };
  }
  if (command.action === "profile.clones.recycle") {
    return { action: command.action, days: command.days, dry_run: command.dryRun === true };
  }
  return {
    action: command.action,
    ...("selector" in command && command.selector ? { profile_selector: command.selector } : {}),
    ...("source" in command && command.source ? { source_profile: command.source } : {}),
    ...("dryRun" in command && command.dryRun === true ? { dry_run: true } : {})
  };
}
