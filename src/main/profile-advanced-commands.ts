import type {
  BifrostSnapshot,
  ProfileProxyConfig,
  ProfileReadinessReceipt,
  PublicProfile
} from "../shared/types";
import { parseProxyEndpoint, redactProxyEndpoint } from "../shared/proxy-endpoint";
import { normalizeQuickLaunchShortcut } from "../shared/quick-launch-shortcut";
import {
  canHotUpdateProfileBifrostProxy,
  validateBifrostProxyConfig,
  validateUpstreamProxyConfig
} from "./bifrost-proxy";
import { normalizeCdpPortInput } from "./cdp-client";
import { ProfileManagerError } from "./profile-manager-error";
import { buildProfileReadinessReceipt } from "./profile-readiness";
import { resolveCanonicalSessionIdentity } from "./session-identity";
import {
  scrubProxySecretsInText,
  type ProfileAdvancedManagementCommand
} from "./profile-advanced-protocol";
import { executeProfileFleetCommand } from "./profile-fleet-commands";
import {
  assertCliManageable,
  resolveProfile,
  toManagementProfile,
  type ProfileManagementContext
} from "./profile-management-commands";

export async function executeProfileAdvancedCommand(
  command: ProfileAdvancedManagementCommand,
  options: ProfileManagementContext
): Promise<unknown> {
  const manager = options.profileManager;
  const platform = options.platform || process.platform;

  switch (command.action) {
    case "profile.proxy.get": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      return { profile: toManagementProfile(profile), proxy: formatRedactedProfileProxy(profile) };
    }

    case "profile.proxy.set": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      assertCliManageable(profile);
      const validated = validateRequestedProxyConfig(command.config);
      const hotUpdateSupported = Boolean(
        profile.running &&
        validated?.kind === "bifrost" &&
        canHotUpdateProfileBifrostProxy(profile.bifrostProxy, validated)
      );
      const restartRequired = Boolean(profile.running && !hotUpdateSupported);
      if (command.dryRun === true) {
        return {
          dry_run: true,
          changed: false,
          profile: toManagementProfile(profile),
          current_proxy: formatRedactedProfileProxy(profile),
          planned_proxy: formatRedactedProxyConfig(validated),
          hot_update_supported: hotUpdateSupported,
          restart_required: restartRequired
        };
      }
      if (!manager.setProfileProxy) {
        throw unavailable("PROFILE_PROXY_UNAVAILABLE", "当前 Profile 管理服务不支持代理分流配置。");
      }
      try {
        await manager.setProfileProxy(profile.id, validated);
      } catch (error) {
        if (error instanceof Error) {
          error.message = scrubProxySecretsInText(error.message);
        }
        throw error;
      }
      const after = await manager.getState();
      const updated = resolveProfile(after, profile.id);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: true,
        profile: toManagementProfile(updated),
        proxy: formatRedactedProfileProxy(updated)
      };
    }

    case "profile.bifrost.snapshot": {
      return { bifrost: await readRedactedBifrostSnapshot(options) };
    }

    case "profile.bifrost.disable_rule": {
      const ruleName = String(command.ruleName || "").trim();
      if (!ruleName) {
        throw new ProfileManagerError("请提供要停用的 Bifrost 规则名称。", "BIFROST_RULE_REQUIRED");
      }
      if (command.dryRun === true) {
        const snapshot = await readRedactedBifrostSnapshot(options);
        return {
          dry_run: true,
          changed: false,
          rule_name: ruleName,
          currently_active: Boolean(snapshot.mainRules?.some((rule) => rule.name === ruleName)),
          known_local_rule: snapshot.localRules.includes(ruleName),
          bifrost: snapshot
        };
      }
      if (!manager.disableBifrostRule) {
        throw unavailable("BIFROST_UNAVAILABLE", "当前 Profile 管理服务不支持停用 Bifrost 规则。");
      }
      await manager.disableBifrostRule(ruleName);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: true,
        rule_name: ruleName,
        bifrost: await readRedactedBifrostSnapshot(options)
      };
    }

    case "profile.agent_settings": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (command.agentAccessDisabled === undefined) {
        return {
          changed: false,
          profile: toManagementProfile(profile),
          agent_access: profile.agentAccessDisabled ? "blocked" : "allowed",
          agent_access_disabled: profile.agentAccessDisabled === true
        };
      }
      assertCliManageable(profile);
      if (!manager.setProfileAgentSettings) {
        throw unavailable("AGENT_SETTINGS_UNAVAILABLE", "当前 Profile 管理服务不支持 Agent 访问策略设置。");
      }
      const changed = (profile.agentAccessDisabled === true) !== command.agentAccessDisabled;
      await manager.setProfileAgentSettings(profile.id, { agentAccessDisabled: command.agentAccessDisabled });
      const after = await manager.getState();
      const updated = resolveProfile(after, profile.id);
      options.onMutation?.();
      return {
        changed,
        profile: toManagementProfile(updated),
        agent_access: updated.agentAccessDisabled ? "blocked" : "allowed",
        agent_access_disabled: updated.agentAccessDisabled === true
      };
    }

    case "profile.tag": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (command.tag === undefined) {
        return { changed: false, profile: toManagementProfile(profile), project_tag: profile.projectTag ?? null };
      }
      assertCliManageable(profile);
      if (!manager.setProfileTag) {
        throw unavailable("PROFILE_TAG_UNAVAILABLE", "当前 Profile 管理服务不支持项目标签设置。");
      }
      const normalizedTag = command.tag === null ? "" : String(command.tag).trim().slice(0, 40);
      const changed = (profile.projectTag ?? null) !== (normalizedTag || null);
      await manager.setProfileTag(profile.id, normalizedTag);
      const after = await manager.getState();
      const updated = resolveProfile(after, profile.id);
      options.onMutation?.();
      return { changed, profile: toManagementProfile(updated), project_tag: updated.projectTag ?? null };
    }

    case "profile.mini_pin": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (!manager.setMiniProfilePinned) {
        throw unavailable("MINI_PIN_UNAVAILABLE", "当前 Profile 管理服务不支持 Mini 固定设置。");
      }
      const changed = Boolean(profile.pinnedToMini) !== command.pinned;
      await manager.setMiniProfilePinned(profile.id, command.pinned);
      const after = await manager.getState();
      const updated = resolveProfile(after, profile.id);
      options.onMutation?.();
      return {
        changed,
        pinned: updated.pinnedToMini === true,
        mini_profile_ids: after.miniProfileIds ?? [],
        profile: toManagementProfile(updated)
      };
    }

    case "profile.order.get": {
      const state = await manager.getState();
      const scope = command.scope || "all";
      return {
        scope,
        ...(scope === "all" || scope === "main" ? { main_profile_order: state.mainProfileOrder ?? [] } : {}),
        ...(scope === "all" || scope === "mini" ? { mini_profile_order: state.miniProfileOrder ?? [] } : {})
      };
    }

    case "profile.order.set": {
      const state = await manager.getState();
      const resolvedIds: string[] = [];
      if (!command.clear) {
        for (const selector of command.selectors) {
          const id = resolveProfile(state, selector).id;
          if (!resolvedIds.includes(id)) resolvedIds.push(id);
        }
      }
      if (command.scope === "main") {
        if (!manager.setMainProfileOrder) {
          throw unavailable("PROFILE_ORDER_UNAVAILABLE", "当前 Profile 管理服务不支持主列表排序。");
        }
        await manager.setMainProfileOrder(resolvedIds);
      } else {
        if (!manager.setMiniProfileOrder) {
          throw unavailable("PROFILE_ORDER_UNAVAILABLE", "当前 Profile 管理服务不支持 Mini 列表排序。");
        }
        await manager.setMiniProfileOrder(resolvedIds);
      }
      const after = await manager.getState();
      options.onMutation?.();
      return {
        changed: true,
        scope: command.scope,
        order: command.scope === "main" ? (after.mainProfileOrder ?? resolvedIds) : (after.miniProfileOrder ?? resolvedIds)
      };
    }

    case "profile.shortcut": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (command.shortcut === undefined) {
        return {
          changed: false,
          profile: toManagementProfile(profile),
          quick_launch_shortcut: profile.quickLaunchShortcut ?? null
        };
      }
      const normalized = command.shortcut === null ? null : normalizeQuickLaunchShortcut(command.shortcut, platform);
      if (command.shortcut !== null && !normalized) {
        throw new ProfileManagerError(
          "请提供包含 Ctrl、Alt 或 Command 等修饰键的组合键，或功能键（如 CommandOrControl+Alt+1）。",
          "QUICK_LAUNCH_INVALID"
        );
      }
      if (options.setQuickLaunchShortcut) {
        await options.setQuickLaunchShortcut(profile.id, normalized);
      } else if (manager.setQuickLaunchShortcut) {
        await manager.setQuickLaunchShortcut(profile.id, normalized);
      } else {
        throw unavailable("QUICK_LAUNCH_UNAVAILABLE", "当前 Profile 管理服务不支持快捷键设置。");
      }
      const after = await manager.getState();
      const updated = resolveProfile(after, profile.id);
      options.onMutation?.();
      return {
        changed: (profile.quickLaunchShortcut ?? null) !== (updated.quickLaunchShortcut ?? null),
        profile: toManagementProfile(updated),
        quick_launch_shortcut: updated.quickLaunchShortcut ?? null
      };
    }

    case "profile.readiness": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      const needsExtensions = Boolean(command.expectation?.requiredExtensions?.length);
      const rawBifrostReader = options.getBifrostSnapshot || manager.getBifrostSnapshot?.bind(manager);
      const [proxySnapshot, extensions, sessionIdentity] = await Promise.all([
        rawBifrostReader ? rawBifrostReader().catch(() => null) : Promise.resolve(null),
        needsExtensions && manager.scanProfileExtensions
          ? manager.scanProfileExtensions(profile.id).then((res) => res.extensions)
          : Promise.resolve(undefined),
        resolveCanonicalSessionIdentity(
          profile.gatewayControl?.ownerSessionId || profile.agentBrowserOccupancy?.session
        ).catch(() => null)
      ]);
      const receipt = redactReadinessReceipt(buildProfileReadinessReceipt({
        profile,
        expectation: command.expectation,
        proxySnapshot,
        extensions,
        sessionIdentity
      }));
      return { profile: toManagementProfile(profile), readiness: receipt };
    }

    case "profile.suggest_port": {
      if (!manager.suggestCdpPort) {
        throw unavailable("SUGGEST_PORT_UNAVAILABLE", "当前 Profile 管理服务不支持端口建议。");
      }
      const preferredPort = command.preferredPort === undefined || command.preferredPort === null
        ? null
        : normalizeCdpPortInput(command.preferredPort);
      const suggestion = await manager.suggestCdpPort(preferredPort);
      return {
        preferred_port: suggestion.preferredPort,
        port: suggestion.port,
        preferred_available: suggestion.preferredAvailable,
        preferred_owner: suggestion.preferredOwner,
        signal: suggestion.signal
      };
    }

    case "profile.focus": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (!manager.focusProfile) {
        throw unavailable("FOCUS_PROFILE_UNAVAILABLE", "当前 Profile 管理服务不支持窗口置前。");
      }
      await manager.focusProfile(profile.id);
      return { focused: true, profile: toManagementProfile(profile) };
    }

    case "profile.frontmost": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (!manager.isProfileFrontmost) {
        throw unavailable("FRONTMOST_CHECK_UNAVAILABLE", "当前 Profile 管理服务不支持前台状态检查。");
      }
      const frontmost = await manager.isProfileFrontmost(profile.id);
      return { frontmost, window_activation: profile.windowActivation, profile: toManagementProfile(profile) };
    }

    case "profile.connect_system_chrome": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      if (!manager.connectRunningSystemChrome) {
        throw unavailable("CONNECT_SYSTEM_CHROME_UNAVAILABLE", "当前 Profile 管理服务不支持连接已运行系统 Chrome。");
      }
      await manager.connectRunningSystemChrome(profile.id);
      const after = await manager.getState();
      options.onMutation?.();
      return { connected: true, profile: toManagementProfile(resolveProfile(after, profile.id)) };
    }

    default:
      return executeProfileFleetCommand(command, options);
  }
}

function validateRequestedProxyConfig(config: ProfileProxyConfig | null): ProfileProxyConfig | null {
  if (config === null) return null;
  if (config.kind === "direct") return { kind: "direct" };
  if (config.kind === "bifrost") return { kind: "bifrost", ...validateBifrostProxyConfig(config) };
  if (config.kind === "upstream") return { kind: "upstream", ...validateUpstreamProxyConfig(config) };
  throw new ProfileManagerError("不支持的代理分流模式。", "INVALID_PROXY_MODE");
}

function formatRedactedProfileProxy(profile: PublicProfile): Record<string, unknown> {
  if (profile.bifrostProxy) return formatRedactedProxyConfig({ kind: "bifrost", ...profile.bifrostProxy });
  if (profile.upstreamProxy) return formatRedactedProxyConfig({ kind: "upstream", ...profile.upstreamProxy });
  if (profile.directConnection) return formatRedactedProxyConfig({ kind: "direct" });
  return formatRedactedProxyConfig(null);
}

function formatRedactedProxyConfig(config: ProfileProxyConfig | null): Record<string, unknown> {
  if (!config) return { kind: "system", bifrost: null, upstream: null, direct: false };
  if (config.kind === "direct") return { kind: "direct", bifrost: null, upstream: null, direct: true };
  if (config.kind === "bifrost") {
    return {
      kind: "bifrost",
      bifrost: {
        listener_port: config.listenerPort,
        rules: [...config.rules],
        group_rules: [...config.groupRules],
        disabled_rules: [...(config.disabledRules || [])],
        disabled_group_rules: [...(config.disabledGroupRules || [])]
      },
      upstream: null,
      direct: false
    };
  }
  const parsed = parseProxyEndpoint(config.server);
  return {
    kind: "upstream",
    bifrost: null,
    upstream: {
      server: redactProxyEndpoint(config.server) || scrubProxySecretsInText(config.server),
      has_credentials: Boolean(parsed && (parsed.username !== undefined || parsed.password !== undefined)),
      bypass_list: config.bypassList ?? null
    },
    direct: false
  };
}

async function readRedactedBifrostSnapshot(options: ProfileManagementContext): Promise<BifrostSnapshot> {
  const reader = options.getBifrostSnapshot || options.profileManager.getBifrostSnapshot?.bind(options.profileManager);
  if (!reader) {
    throw unavailable("BIFROST_UNAVAILABLE", "当前 Profile 管理服务不支持 Bifrost 状态查询。");
  }
  return redactBifrostSnapshot(await reader());
}

export function redactBifrostSnapshot(snapshot: BifrostSnapshot): BifrostSnapshot {
  const redactedUpstreamHealth: Record<string, boolean> | undefined = snapshot.upstreamHealth
    ? Object.fromEntries(
        Object.entries(snapshot.upstreamHealth).map(([key, value]) => [
          redactProxyEndpoint(key) || scrubProxySecretsInText(key),
          Boolean(value)
        ])
      )
    : undefined;
  return {
    ...snapshot,
    error: snapshot.error ? scrubProxySecretsInText(snapshot.error) : null,
    ...(redactedUpstreamHealth ? { upstreamHealth: redactedUpstreamHealth } : {}),
    ...(snapshot.systemProxy
      ? {
          systemProxy: {
            ...snapshot.systemProxy,
            routes: snapshot.systemProxy.routes.map((route) => ({
              ...route,
              endpoint: route.endpoint ? (redactProxyEndpoint(route.endpoint) || scrubProxySecretsInText(route.endpoint)) : null
            }))
          }
        }
      : {})
  };
}

function redactReadinessReceipt(receipt: ProfileReadinessReceipt): ProfileReadinessReceipt {
  return {
    ...receipt,
    checks: receipt.checks.map((item) => ({
      ...item,
      expected: item.expected ? scrubProxySecretsInText(item.expected) : item.expected,
      actual: scrubProxySecretsInText(item.actual),
      ...(item.evidence !== undefined
        ? { evidence: item.evidence ? scrubProxySecretsInText(item.evidence) : item.evidence }
        : {}),
      action: item.action ? scrubProxySecretsInText(item.action) : item.action
    }))
  };
}

function unavailable(code: string, message: string): ProfileManagerError {
  return new ProfileManagerError(`${message}请更新并重启 ProfilePilot。`, code);
}
