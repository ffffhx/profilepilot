import type { AppState, BifrostSnapshot, PublicProfile, StoredProfile } from "../shared/types";
import type { NativeBrowserState } from "../shared/browser-connection";
import { extensionOnlyNativeProfiles } from "../shared/native-extension-only";
import type { ProfileManager } from "./profile-manager";
import { normalizeCdpPortInput } from "./cdp-client";
import { ProfileManagerError } from "./profile-manager-error";
import type { TaskService } from "./tasks/service";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import {
  executeProfileClone,
  executeProfileImport,
  executeProfileSync
} from "./profile-clone-sync-commands";
import { executeProfileAdvancedCommand } from "./profile-advanced-commands";
import { isProfileAdvancedAction, isProfileAdvancedCommand } from "./profile-advanced-protocol";

export type ManagementProfileManager = Pick<
  ProfileManager,
  "getState" | "setDefaultProfile" | "createProfile" | "renameProfile" | "configureProfileBrowser" | "launchProfile" | "launchProfileWithCdp" | "closeProfile" | "deleteProfile"
> & Partial<Pick<
  ProfileManager,
  | "cloneProfiles"
  | "inspectAccountSyncDiff"
  | "syncAccount"
  | "scanProfileExtensions"
  | "inspectExtensionMigrationDiff"
  | "migrateExtensions"
  | "deleteProfileExtension"
  | "launchProfileWithUrls"
  | "setAgentOverlayEnabled"
  | "setProfileProxy"
  | "getBifrostSnapshot"
  | "disableBifrostRule"
  | "setProfileAgentSettings"
  | "setProfileTag"
  | "setMiniProfilePinned"
  | "setMainProfileOrder"
  | "setMiniProfileOrder"
  | "setQuickLaunchShortcut"
  | "suggestCdpPort"
  | "focusProfile"
  | "isProfileFrontmost"
  | "connectRunningSystemChrome"
  | "focusExternalInstance"
  | "closeExternalInstance"
  | "disconnectCdpClient"
  | "takeoverAgentConnections"
  | "resumeAgentConnections"
  | "getTakeoverHistory"
  | "refreshClones"
  | "resetClone"
  | "recycleIdleClones"
  | "launchClones"
  | "stageLoginState"
  | "consumeLastStagedStateApplied"
>>;

export type ProfileManagementCommand = Extract<
  ProfilePilotManagementCommand,
  { action: `profile.${string}` }
>;

export interface ProfileManagementContext {
  profileManager: ManagementProfileManager;
  getTaskService?: () => TaskService | undefined;
  getNativeBrowserStates?: () => NativeBrowserState[];
  getBifrostSnapshot?: () => Promise<BifrostSnapshot>;
  setQuickLaunchShortcut?: (id: string, shortcut: string | null) => Promise<void>;
  onMutation?: () => void;
  platform?: NodeJS.Platform;
}

const PROFILE_MANAGEMENT_ACTIONS = new Set<string>([
  "profile.list",
  "profile.default",
  "profile.get",
  "profile.create",
  "profile.rename",
  "profile.configure",
  "profile.start",
  "profile.stop",
  "profile.delete",
  "profile.clone",
  "profile.import",
  "profile.sync",
  "profile.state.stage"
]);

export function isProfileManagementAction(action: string): boolean {
  return PROFILE_MANAGEMENT_ACTIONS.has(action) || isProfileAdvancedAction(action);
}

export async function executeProfileManagementCommand(
  command: ProfileManagementCommand,
  options: ProfileManagementContext
): Promise<unknown> {
  if (isProfileAdvancedCommand(command)) {
    return executeProfileAdvancedCommand(command, options);
  }
  const manager = options.profileManager;
  const platform = options.platform || process.platform;

  if (command.action === "profile.default") {
    if (command.selector !== undefined) {
      if (command.selector !== null && typeof command.selector !== "string") throw new Error("Profile 名称或 ID 无效。");
      await manager.setDefaultProfile(command.selector === null ? null : resolveProfile(await manager.getState(), command.selector).id);
      options.onMutation?.();
    }
    const state = await manager.getState();
    const profile = state.profiles.find((item) => item.id === state.defaultProfile?.id);
    return {
      saved: state.defaultProfile || null,
      profile: profile ? toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)) : null
    };
  }

  if (command.action === "profile.list") {
    const state = await manager.getState();
    const metadata = state.nativeProfileListRead;
    const nativeProfileListRead = metadata && metadata.status !== "ok" && metadata.status !== "missing"
      ? { native_profile_metadata: { status: metadata.status, error_code: metadata.errorCode } }
      : {};
    let nativeStates: NativeBrowserState[] = [];
    try { nativeStates = options.getNativeBrowserStates?.() || []; } catch { nativeStates = []; }
    const extensionOnly = extensionOnlyNativeProfiles(state.profiles, nativeStates, metadata).map((item) => ({
      id: item.profileId,
      name: item.dirName,
      source: "native",
      connection: "extension",
      connected: item.state.connected,
      manageable: false,
      metadata_available: false
    }));
    return {
      defaultProfile: state.defaultProfile || null,
      profiles: state.profiles.map((profile) => ({
        ...toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)),
        is_agent_default: profile.id === state.defaultProfile?.id
      })),
      ...nativeProfileListRead,
      ...(extensionOnly.length ? { extension_only_profiles: extensionOnly } : {})
    };
  }

  if (command.action === "profile.get") {
    const state = await manager.getState();
    const profile = resolveProfile(state, command.selector);
    return { profile: toManagementProfile(profile, options.getTaskService?.()?.profileAvailability(profile.id)) };
  }

  if (command.action === "profile.create") {
    const created = command.browserKind
      ? await manager.createProfile({ name: command.name, browserKind: command.browserKind })
      : await manager.createProfile(command.name);
    const state = await manager.getState();
    const profile = resolveCreatedProfile(state, created);
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(profile) };
  }

  if (command.action === "profile.clone") return executeProfileClone(command, options, platform);
  if (command.action === "profile.import") return executeProfileImport(command, options, platform);
  if (command.action === "profile.sync") return executeProfileSync(command, options, platform);
  if (command.action === "profile.state.stage") {
    const state = await manager.getState();
    const target = resolveProfile(state, command.selector);
    assertCliManageable(target);
    if (!manager.stageLoginState) {
      throw new ProfileManagerError("当前 Profile 管理服务不支持登录态导入，请更新并重启 ProfilePilot。", "PROFILE_STATE_STAGE_UNAVAILABLE");
    }
    const result = await manager.stageLoginState(target.id, {
      cookies: Array.isArray(command.cookies) ? command.cookies : [],
      origins: Array.isArray(command.origins) ? command.origins : [],
      ...(command.replace === true ? { replace: true } : {})
    });
    options.onMutation?.();
    const after = await manager.getState();
    return {
      profile: toManagementProfile(resolveProfile(after, target.id)),
      ...result
    };
  }

  const before = await manager.getState();
  const profile = resolveProfile(before, command.selector);
  assertCliManageable(profile);

  if (command.action === "profile.configure") {
    if (typeof command.hideAutomation !== "boolean") {
      throw new ProfileManagerError("hideAutomation 必须是布尔值。", "PROFILE_BROWSER_SETTINGS_INVALID");
    }
    const changed = (profile.hideAutomation === true) !== command.hideAutomation;
    await manager.configureProfileBrowser(profile.id, command.hideAutomation);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed, restart_required: changed && profile.running, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }

  if (command.action === "profile.rename") {
    await manager.renameProfile(profile.id, command.name);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }

  if (command.action === "profile.start") return executeProfileStart(command, profile, options);

  if (command.action === "profile.stop") {
    if (!profile.running) {
      return { changed: false, profile: toManagementProfile(profile) };
    }
    await manager.closeProfile(profile.id);
    const state = await manager.getState();
    options.onMutation?.();
    return { changed: true, profile: toManagementProfile(resolveProfile(state, profile.id)) };
  }

  if (command.confirmed !== true) {
    throw new ProfileManagerError(
      `删除 Profile“${profile.name}”需要显式确认。请重新执行并添加 --yes。`,
      "PROFILE_DELETE_CONFIRMATION_REQUIRED"
    );
  }
  const result = await manager.deleteProfile(profile.id);
  options.onMutation?.();
  return {
    changed: true,
    deleted_profile: toManagementProfile(result.deletedProfile),
    recoverable: Boolean(result.trashPath),
    trash_path: result.trashPath
  };
}

async function executeProfileStart(
  command: Extract<ProfileManagementCommand, { action: "profile.start" }>,
  profile: PublicProfile,
  options: ProfileManagementContext
): Promise<Record<string, unknown>> {
  if (command.cdp !== undefined && typeof command.cdp !== "boolean") {
    throw new ProfileManagerError("cdp 必须是布尔值。", "PROFILE_START_OPTIONS_INVALID");
  }
  const requestedPort = command.cdpPort === undefined ? null : normalizeCdpPortInput(command.cdpPort);
  if (command.cdp === false && requestedPort !== null) {
    throw new ProfileManagerError("指定 cdpPort 时必须启用 CDP 启动。", "PROFILE_START_OPTIONS_INVALID");
  }
  const wantCdp = command.cdp === true || requestedPort !== null;
  const requestedMode: "cdp" | "standard" = wantCdp ? "cdp" : "standard";

  if (profile.running) {
    const runningCdp = profile.cdpPort !== null && profile.cdpPort !== undefined;
    if (!wantCdp) {
      const effectiveMode = runningCdp ? "cdp" : "standard";
      return {
        changed: false,
        requested_launch_mode: requestedMode,
        effective_launch_mode: effectiveMode,
        launch_mode_reason: "already_running_preserved",
        cdp_auto_enabled: false,
        launch_mode_note: runningCdp
          ? `Profile is already running in CDP mode on port ${profile.cdpPort}; existing mode preserved without restart.`
          : "Profile is already running in standard mode; existing mode preserved.",
        profile: toManagementProfile(profile)
      };
    }
    if (!runningCdp) {
      throw new ProfileManagerError(
        `Profile“${profile.name}”正在以普通模式运行，未开启 CDP。请先停止（ppilot browser profile stop），再使用 --cdp 启动。`,
        "PROFILE_CDP_RESTART_REQUIRED"
      );
    }
    if (requestedPort !== null && profile.cdpPort !== requestedPort) {
      throw new ProfileManagerError(
        `Profile“${profile.name}”已在 CDP 端口 ${profile.cdpPort} 运行，与请求的端口 ${requestedPort} 不一致。请先停止后再更换端口启动。`,
        "PROFILE_CDP_PORT_MISMATCH"
      );
    }
    return {
      changed: false,
      requested_launch_mode: requestedMode,
      effective_launch_mode: "cdp",
      launch_mode_reason: "already_running_preserved",
      cdp_auto_enabled: false,
      launch_mode_note: `Profile is already running in CDP mode on port ${profile.cdpPort}; existing mode preserved.`,
      profile: toManagementProfile(profile)
    };
  }

  options.profileManager.consumeLastStagedStateApplied?.(profile.id);
  if (wantCdp) await options.profileManager.launchProfileWithCdp(profile.id, requestedPort);
  else await options.profileManager.launchProfile(profile.id);
  const stagedStateApplied = options.profileManager.consumeLastStagedStateApplied?.(profile.id);
  const state = await options.profileManager.getState();
  const after = resolveProfile(state, profile.id);
  options.onMutation?.();

  const effectiveCdp = after.cdpPort !== null && after.cdpPort !== undefined;
  const effectiveMode: "cdp" | "standard" = effectiveCdp ? "cdp" : "standard";
  const cdpAutoEnabled = !wantCdp && effectiveCdp;
  const launchModeReason = wantCdp
    ? "requested_cdp"
    : cdpAutoEnabled
      ? "migrated_extensions_auto_cdp"
      : "requested_standard";
  const launchModeNote = cdpAutoEnabled
    ? `Migrated unpacked extensions required runtime CDP loading on this browser version; CDP was auto-enabled on port ${after.cdpPort}.`
    : null;

  return {
    changed: true,
    requested_launch_mode: requestedMode,
    effective_launch_mode: effectiveMode,
    launch_mode_reason: launchModeReason,
    cdp_auto_enabled: cdpAutoEnabled,
    launch_mode_note: launchModeNote,
    ...(stagedStateApplied ? { staged_state_applied: stagedStateApplied } : {}),
    profile: toManagementProfile(after)
  };
}

export function resolveProfile(state: AppState, selectorInput: string): PublicProfile {
  const selector = String(selectorInput || "").trim();
  if (!selector) {
    throw new ProfileManagerError("请提供 Profile 名称或 ID。", "PROFILE_SELECTOR_REQUIRED");
  }
  const byId = state.profiles.find((profile) => profile.id === selector);
  if (byId) return byId;
  const exact = state.profiles.filter((profile) => profile.name === selector);
  const matches = exact.length
    ? exact
    : state.profiles.filter((profile) => profile.name.toLocaleLowerCase() === selector.toLocaleLowerCase());
  if (!matches.length) {
    throw new ProfileManagerError(`没有找到 Profile“${selector}”。`, "PROFILE_NOT_FOUND");
  }
  if (matches.length > 1) {
    const error = new ProfileManagerError(
      `有多个 Profile 都叫“${selector}”，请改用 Profile ID。`,
      "PROFILE_NAME_AMBIGUOUS"
    ) as ProfileManagerError & { details?: unknown };
    error.details = { candidates: matches.map((profile) => ({ id: profile.id, name: profile.name })) };
    throw error;
  }
  return matches[0];
}

function resolveCreatedProfile(state: AppState, created: StoredProfile): PublicProfile {
  const profile = state.profiles.find((item) => item.source === "isolated" && item.dirName === created.dirName);
  if (!profile) {
    throw new ProfileManagerError("Profile 已创建，但刷新状态时没有找到它。", "PROFILE_CREATE_STATE_MISSING");
  }
  return profile;
}

export function assertCliManageable(profile: PublicProfile): void {
  if (profile.source !== "isolated" || !profile.id.startsWith("isolated:")) {
    throw new ProfileManagerError(
      "ProfilePilot CLI 的 Profile 管理命令只允许修改本工具创建的独立 Profile；系统和子 Profile 只能查询。",
      "PROFILE_CLI_MANAGED_ONLY"
    );
  }
}

export function toManagementProfile(
  profile: PublicProfile,
  availability?: { ready: boolean; reason?: string; code?: string }
): Record<string, unknown> {
  const proxyKind = profile.bifrostProxy
    ? "bifrost"
    : profile.upstreamProxy
      ? "upstream"
      : profile.directConnection
        ? "direct"
        : "system";
  const occupancy = profile.agentBrowserOccupancy || null;
  const effectiveLaunchMode = !profile.running
    ? "stopped"
    : profile.cdpPort !== null && profile.cdpPort !== undefined
      ? "cdp"
      : "standard";
  return {
    id: profile.id,
    name: profile.name,
    source: profile.source,
    manageable: profile.source === "isolated" && profile.id.startsWith("isolated:"),
    running: profile.running,
    effective_launch_mode: effectiveLaunchMode,
    cdp_port: profile.cdpPort,
    fixed_cdp_port: profile.fixedCdpPort,
    proxy_kind: proxyKind,
    cloned_from_profile_id: profile.clonedFromProfileId ?? null,
    cloned_from_name: profile.clonedFromName ?? null,
    clone_count: typeof profile.cloneCount === "number" ? profile.cloneCount : 0,
    project_tag: profile.projectTag,
    agent_access: profile.agentAccessDisabled ? "blocked" : "allowed",
    hide_automation: profile.hideAutomation === true,
    ...(availability ? { task_ready: availability.ready, task_unavailable_reason: availability.reason, task_unavailable_code: availability.code } : {}),
    occupancy: occupancy ? {
      session: occupancy.session,
      ownership: occupancy.ownership,
      agent: occupancy.agent,
      project: occupancy.project,
      updated_at: occupancy.updatedAt
    } : null,
    created_at: profile.createdAt,
    last_launched_at: profile.lastLaunchedAt
  };
}
