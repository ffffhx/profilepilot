import type { BrowserConnectionSnapshot } from "../shared/browser-connection";
import type { CdpLiveView, CdpLiveViewOptions, PublicProfile } from "../shared/types";
import type { BrowserServiceClient } from "./browser-service/client";
import { normalizeCdpPortInput } from "./cdp-client";
import { captureCdpLiveView } from "./cdp-live-view";
import { isLikelyExtensionId } from "./extension-scan";
import { uniqueStrings } from "./fs-util";
import {
  resolveProfile,
  toManagementProfile,
  type ManagementProfileManager
} from "./profile-management-commands";
import { ProfileManagerError } from "./profile-manager-error";

export interface BrowserConnectionManagementService {
  snapshot(): BrowserConnectionSnapshot;
  pair(profileId: string): Promise<{ code: string; expiresAt: string }>;
  authorize(profileId: string, profileName: string): Promise<{ url: string; expiresAt: string }>;
  beginInstallation(url: string): Promise<void>;
  disconnect(profileId: string): Promise<void>;
  request(profileId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  canPair?: (profileId: string) => boolean;
  onMutation?: () => void;
}

export function createBrowserConnectionManagementService(
  client: BrowserServiceClient,
  canPair?: (profileId: string) => boolean,
  onMutation?: () => void
): BrowserConnectionManagementService {
  return {
    snapshot: () => ({
      nativeBrowsers: client.states(),
      nativeInstallations: client.installationStates(),
      nativeService: client.serviceState()
    }),
    pair: (profileId) => client.pair(profileId),
    authorize: (profileId, profileName) => client.authorize(profileId, profileName),
    beginInstallation: (url) => client.beginInstallation(url),
    disconnect: (profileId) => client.disconnect(profileId),
    request: (profileId, method, params, timeoutMs) => client.request(profileId, method, params, timeoutMs),
    canPair,
    onMutation
  };
}

export type BrowserExtensionManagementCommand =
  | { action: "browser.extension.scan"; selector: string }
  | {
      action: "browser.extension.diff";
      source: string;
      target: string;
      extensionIds?: string[];
      includeData?: boolean;
      openInstallPages?: boolean;
    }
  | {
      action: "browser.extension.migrate";
      source: string;
      target: string;
      extensionIds?: string[];
      includeData?: boolean;
      openInstallPages?: boolean;
      onlyChanged?: boolean;
      dryRun?: boolean;
    }
  | {
      action: "browser.extension.delete";
      selector: string;
      extensionId: string;
      confirmed?: boolean;
      dryRun?: boolean;
    }
  | { action: "browser.native.snapshot" }
  | { action: "browser.native.pair"; selector: string }
  | { action: "browser.native.authorize"; selector: string; launch?: boolean }
  | { action: "browser.native.disconnect"; selector: string; confirmed?: boolean; dryRun?: boolean }
  | { action: "browser.native.live_view"; selector: string }
  | { action: "browser.live_view"; target: string; targetId?: string; screenshot?: boolean };

export interface BrowserExtensionManagementContext {
  profileManager: ManagementProfileManager;
  getBrowserConnectionService?: () => BrowserConnectionManagementService | undefined;
  captureCdpLiveView?: (port: number, options?: CdpLiveViewOptions) => Promise<CdpLiveView>;
  onMutation?: () => void;
}

const BROWSER_EXTENSION_AND_NATIVE_ACTIONS = new Set<string>([
  "browser.extension.scan",
  "browser.extension.diff",
  "browser.extension.migrate",
  "browser.extension.delete",
  "browser.native.snapshot",
  "browser.native.pair",
  "browser.native.authorize",
  "browser.native.disconnect",
  "browser.native.live_view",
  "browser.live_view"
]);

const NATIVE_PROFILE_ID_RE = /^native:[^/\\]{1,100}$/;

export function isBrowserExtensionOrNativeAction(action: string): boolean {
  return BROWSER_EXTENSION_AND_NATIVE_ACTIONS.has(action);
}

export function isValidNativeProfileId(profileId: string): boolean {
  if (!NATIVE_PROFILE_ID_RE.test(profileId)) return false;
  const dirName = profileId.slice("native:".length);
  return dirName !== "." && dirName !== "..";
}

function validateExtensionIds(extensionIds: string[] | undefined): string[] {
  if (!extensionIds || !extensionIds.length) return [];
  const normalized = uniqueStrings(extensionIds.map((item) => String(item || "").trim()).filter(Boolean));
  const invalid = normalized.filter((id) => !isLikelyExtensionId(id));
  if (invalid.length) {
    throw new ProfileManagerError(
      `无效的 Chrome 扩展 ID：${invalid.join(", ")}（应为 32 位 a-p 小写字母）。`,
      "INVALID_EXTENSION_ID"
    );
  }
  return normalized;
}

function requireBrowserConnection(
  options: BrowserExtensionManagementContext
): BrowserConnectionManagementService {
  const service = options.getBrowserConnectionService?.();
  if (!service) {
    throw new ProfileManagerError(
      "原生浏览器扩展连接服务尚未就绪，请更新或重启 ProfilePilot。",
      "BROWSER_CONNECTION_UNAVAILABLE"
    );
  }
  return service;
}

async function resolveNativeProfile(
  options: BrowserExtensionManagementContext,
  selectorInput: string,
  allowExtensionOnly = false
): Promise<{ profileId: string; profileName: string; profile: PublicProfile | null }> {
  const selector = String(selectorInput || "").trim();
  if (!selector) {
    throw new ProfileManagerError("请提供系统浏览器 Profile ID（如 native:Default）或名称。", "NATIVE_PROFILE_REQUIRED");
  }
  const state = await options.profileManager.getState();
  try {
    const profile = resolveProfile(state, selector);
    if (profile.source !== "native") {
      throw new ProfileManagerError(
        `Profile“${profile.name}”不是系统原生 Chrome Profile；原生扩展桥接仅支持系统 Profile（如 native:Default）。`,
        "NATIVE_PROFILE_REQUIRED"
      );
    }
    if (!isValidNativeProfileId(profile.id)) {
      throw new ProfileManagerError(`系统 Profile ID 无效：${profile.id}`, "NATIVE_PROFILE_ID_INVALID");
    }
    return { profileId: profile.id, profileName: profile.name, profile };
  } catch (error) {
    if (
      allowExtensionOnly &&
      error instanceof ProfileManagerError &&
      error.code === "PROFILE_NOT_FOUND" &&
      isValidNativeProfileId(selector)
    ) {
      const connection = options.getBrowserConnectionService?.();
      const connected = connection?.snapshot().nativeBrowsers.find((item) => item.profileId === selector);
      if (connected) {
        return { profileId: selector, profileName: selector.slice("native:".length), profile: null };
      }
    }
    throw error;
  }
}

export async function executeBrowserExtensionOrNativeCommand(
  command: BrowserExtensionManagementCommand,
  options: BrowserExtensionManagementContext
): Promise<unknown> {
  if (command.action === "browser.extension.scan") {
    if (!options.profileManager.scanProfileExtensions) {
      throw new ProfileManagerError("当前服务不支持插件扫描。", "EXTENSION_SCAN_UNAVAILABLE");
    }
    const state = await options.profileManager.getState();
    const profile = resolveProfile(state, command.selector);
    const scan = await options.profileManager.scanProfileExtensions(profile.id);
    return {
      profile: toManagementProfile(profile),
      profileId: scan.profileId,
      profileName: scan.profileName,
      profilePath: scan.profilePath,
      count: scan.extensions.length,
      extensions: scan.extensions
    };
  }

  if (command.action === "browser.extension.diff") {
    if (!options.profileManager.inspectExtensionMigrationDiff) {
      throw new ProfileManagerError("当前服务不支持插件差异对比。", "EXTENSION_DIFF_UNAVAILABLE");
    }
    const state = await options.profileManager.getState();
    const source = resolveProfile(state, command.source);
    const target = resolveProfile(state, command.target);
    if (source.id === target.id) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行插件差异对比。", "INVALID_MIGRATION_PROFILES");
    }
    const extensionIds = validateExtensionIds(command.extensionIds);
    const diff = await options.profileManager.inspectExtensionMigrationDiff({
      sourceProfileId: source.id,
      targetProfileId: target.id,
      extensionIds,
      includeData: Boolean(command.includeData),
      openInstallPages: Boolean(command.openInstallPages)
    });
    return {
      sourceProfile: toManagementProfile(source),
      targetProfile: toManagementProfile(target),
      ...diff
    };
  }

  if (command.action === "browser.extension.migrate") {
    if (!options.profileManager.scanProfileExtensions || !options.profileManager.inspectExtensionMigrationDiff || !options.profileManager.migrateExtensions) {
      throw new ProfileManagerError("当前服务不支持插件迁移。", "EXTENSION_MIGRATE_UNAVAILABLE");
    }
    const state = await options.profileManager.getState();
    const source = resolveProfile(state, command.source);
    const target = resolveProfile(state, command.target);
    if (source.id === target.id) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行插件迁移。", "INVALID_MIGRATION_PROFILES");
    }
    const explicitIds = validateExtensionIds(command.extensionIds);
    const resolvedIds = explicitIds.length
      ? explicitIds
      : (await options.profileManager.scanProfileExtensions(source.id)).extensions.map((item) => item.id);
    const includeData = Boolean(command.includeData);
    const openInstallPages = Boolean(command.openInstallPages);
    const onlyChanged = command.onlyChanged !== false;

    if (command.dryRun === true) {
      if (!resolvedIds.length) {
        return {
          dryRun: true,
          changed: false,
          sourceProfile: toManagementProfile(source),
          targetProfile: toManagementProfile(target),
          selectedCount: 0,
          onlyChanged,
          includeData,
          openInstallPages,
          diff: {
            sourceProfileId: source.id,
            targetProfileId: target.id,
            includeData,
            items: [],
            targetOnlyItems: [],
            summary: {
              missingCount: 0,
              changedCount: 0,
              sameCount: 0,
              needsInstallPageCount: 0,
              cdpLoadCount: 0,
              manualLoadCount: 0,
              unsupportedCount: 0,
              targetOnlyCount: 0
            }
          }
        };
      }
      const diff = await options.profileManager.inspectExtensionMigrationDiff({
        sourceProfileId: source.id,
        targetProfileId: target.id,
        extensionIds: resolvedIds,
        includeData,
        openInstallPages,
        onlyChanged
      });
      return {
        dryRun: true,
        changed: false,
        sourceProfile: toManagementProfile(source),
        targetProfile: toManagementProfile(target),
        selectedCount: diff.items.length,
        onlyChanged,
        includeData,
        openInstallPages,
        diff
      };
    }

    if (!resolvedIds.length) {
      throw new ProfileManagerError("源 Profile 没有可迁移的插件。", "NO_EXTENSIONS_SELECTED");
    }

    const result = await options.profileManager.migrateExtensions({
      sourceProfileId: source.id,
      targetProfileId: target.id,
      extensionIds: resolvedIds,
      includeData,
      openInstallPages,
      onlyChanged
    });
    options.onMutation?.();
    const changed =
      result.copiedExtensions.length > 0 ||
      result.loadedLocalExtensions.length > 0 ||
      result.dataCopies.length > 0;
    return {
      dryRun: false,
      changed,
      sourceProfile: toManagementProfile(source),
      targetProfile: toManagementProfile(target),
      sourceProfileId: result.sourceProfileId,
      targetProfileId: result.targetProfileId,
      selectedCount: result.selectedCount,
      copiedExtensions: result.copiedExtensions,
      loadedLocalExtensions: result.loadedLocalExtensions,
      dataCopies: result.dataCopies,
      webStoreInstallUrls: result.webStoreInstallUrls,
      manualLoadExtensions: result.manualLoadExtensions,
      skippedExtensions: result.skippedExtensions,
      openedInstallPages: result.openedInstallPages,
      reopenedTarget: result.reopenedTarget,
      reopenedSource: result.reopenedSource,
      restoredTargetTabs: result.restoredTargetTabs,
      restoredSourceTabs: result.restoredSourceTabs
    };
  }

  if (command.action === "browser.extension.delete") {
    if (!options.profileManager.scanProfileExtensions || !options.profileManager.deleteProfileExtension) {
      throw new ProfileManagerError("当前服务不支持删除插件。", "EXTENSION_DELETE_UNAVAILABLE");
    }
    const extensionId = String(command.extensionId || "").trim();
    if (!isLikelyExtensionId(extensionId)) {
      throw new ProfileManagerError("请提供有效的 32 位 Chrome 扩展 ID。", "INVALID_EXTENSION_DELETE_REQUEST");
    }
    if (command.dryRun === true && command.confirmed === true) {
      throw new ProfileManagerError("delete 不能同时指定 --yes 和 --dry-run。", "INVALID_EXTENSION_DELETE_REQUEST");
    }
    const state = await options.profileManager.getState();
    const profile = resolveProfile(state, command.selector);
    const scan = await options.profileManager.scanProfileExtensions(profile.id);
    const extension = scan.extensions.find((item) => item.id === extensionId);
    if (!extension) {
      throw new ProfileManagerError("没有在这个 Profile 里找到要删除的插件。", "EXTENSION_NOT_FOUND");
    }
    if (command.dryRun === true) {
      return {
        dryRun: true,
        changed: false,
        profile: toManagementProfile(profile),
        profileId: profile.id,
        profileName: profile.name,
        extensionId: extension.id,
        extensionName: extension.name,
        version: extension.version,
        profileRunning: profile.running,
        blockedReason: profile.running ? "删除插件前请先关闭这个 Profile。" : null,
        path: extension.path,
        dataPaths: extension.dataPaths
      };
    }
    if (command.confirmed !== true) {
      throw new ProfileManagerError(
        `删除插件“${extension.name}”属于破坏性操作，需要显式确认。请添加 --yes，或先使用 --dry-run 预览。`,
        "EXTENSION_DELETE_CONFIRMATION_REQUIRED"
      );
    }
    const result = await options.profileManager.deleteProfileExtension(profile.id, extensionId);
    options.onMutation?.();
    return {
      dryRun: false,
      changed: true,
      profileId: result.profileId,
      profileName: result.profileName,
      extensionId: result.extensionId,
      extensionName: result.extensionName,
      deletedPaths: result.deletedPaths,
      remainingCount: result.scan.extensions.length
    };
  }

  if (command.action === "browser.native.snapshot") {
    const connection = requireBrowserConnection(options);
    return connection.snapshot();
  }

  if (command.action === "browser.native.pair") {
    const connection = requireBrowserConnection(options);
    const { profileId, profileName } = await resolveNativeProfile(options, command.selector, false);
    if (connection.canPair && !connection.canPair(profileId)) {
      throw new ProfileManagerError("请先暂停此 Profile 上的任务，再重新配对。", "NATIVE_BROWSER_TASK_RUNNING");
    }
    const pairing = await connection.pair(profileId);
    return {
      profileId,
      profileName,
      code: pairing.code,
      expiresAt: pairing.expiresAt
    };
  }

  if (command.action === "browser.native.authorize") {
    const connection = requireBrowserConnection(options);
    const { profileId, profileName } = await resolveNativeProfile(options, command.selector, false);
    if (connection.canPair && !connection.canPair(profileId)) {
      throw new ProfileManagerError("请先暂停此 Profile 上的任务，再重新配对。", "NATIVE_BROWSER_TASK_RUNNING");
    }
    const request = await connection.authorize(profileId, profileName);
    const shouldLaunch = command.launch !== false;
    if (shouldLaunch) {
      if (!options.profileManager.launchProfileWithUrls) {
        throw new ProfileManagerError("当前服务不支持打开浏览器授权页面。", "NATIVE_AUTHORIZE_LAUNCH_UNAVAILABLE");
      }
      await options.profileManager.launchProfileWithUrls(profileId, [request.url]);
    }
    await connection.beginInstallation(request.url);
    options.onMutation?.();
    return {
      profileId,
      profileName,
      expiresAt: request.expiresAt,
      launched: shouldLaunch
    };
  }

  if (command.action === "browser.native.disconnect") {
    const connection = requireBrowserConnection(options);
    if (command.dryRun === true && command.confirmed === true) {
      throw new ProfileManagerError("disconnect 不能同时指定 --yes 和 --dry-run。", "NATIVE_DISCONNECT_OPTIONS_INVALID");
    }
    const { profileId, profileName } = await resolveNativeProfile(options, command.selector, true);
    const snapshot = connection.snapshot();
    const state = snapshot.nativeBrowsers.find((item) => item.profileId === profileId);
    if (command.dryRun === true) {
      return {
        dryRun: true,
        changed: false,
        profileId,
        profileName,
        connected: Boolean(state?.connected),
        ownership: state?.ownership ?? null,
        ownerSessionId: state?.ownerSessionId ?? null
      };
    }
    if (command.confirmed !== true) {
      throw new ProfileManagerError(
        `断开“${profileName}”(${profileId}) 的原生浏览器扩展连接需要显式确认。请添加 --yes，或先使用 --dry-run 预览。`,
        "NATIVE_DISCONNECT_CONFIRMATION_REQUIRED"
      );
    }
    await connection.disconnect(profileId);
    connection.onMutation?.();
    options.onMutation?.();
    return {
      dryRun: false,
      changed: true,
      profileId,
      profileName,
      disconnected: true
    };
  }

  if (command.action === "browser.native.live_view") {
    const connection = requireBrowserConnection(options);
    const { profileId, profileName } = await resolveNativeProfile(options, command.selector, true);
    const state = connection.snapshot().nativeBrowsers.find((item) => item.profileId === profileId);
    if (!state?.connected) {
      throw new ProfileManagerError("请先到配套工具连接浏览器扩展。", "NATIVE_BROWSER_NOT_CONNECTED");
    }
    if (!state.capabilities?.includes("liveView")) {
      throw new ProfileManagerError("请在配套工具中更新浏览器扩展后查看实时画面。", "NATIVE_LIVE_VIEW_UNSUPPORTED");
    }
    const liveView = (await connection.request(profileId, "liveView", {}, 5000)) as CdpLiveView;
    return {
      profileId,
      profileName,
      liveView
    };
  }

  if (command.action === "browser.live_view") {
    const target = String(command.target || "").trim();
    if (!target) {
      throw new ProfileManagerError("请提供 Profile 名称/ID 或 CDP 端口。", "LIVE_VIEW_TARGET_REQUIRED");
    }
    const capture = options.captureCdpLiveView || captureCdpLiveView;
    const liveViewOptions: CdpLiveViewOptions = {
      screenshot: command.screenshot !== false,
      ...(command.targetId ? { targetId: command.targetId } : {})
    };
    const state = await options.profileManager.getState();

    if (/^\d+$/.test(target)) {
      const port = normalizeCdpPortInput(Number(target));
      if (port === null) {
        throw new ProfileManagerError("CDP 端口必须是 1024-65535 之间的整数。", "INVALID_CDP_PORT");
      }
      const matchedProfile = state.profiles.find((profile) => profile.cdpPort === port) || null;
      const liveView = await capture(port, liveViewOptions);
      return {
        profileId: matchedProfile?.id ?? null,
        profileName: matchedProfile?.name ?? null,
        port,
        source: "cdp",
        liveView
      };
    }

    const profile = resolveProfile(state, target);
    if (profile.cdpPort !== null && profile.cdpPort !== undefined) {
      const liveView = await capture(profile.cdpPort, liveViewOptions);
      return {
        profileId: profile.id,
        profileName: profile.name,
        port: profile.cdpPort,
        source: "cdp",
        liveView
      };
    }

    if (profile.source === "native") {
      const connection = options.getBrowserConnectionService?.();
      const nativeState = connection?.snapshot().nativeBrowsers.find((item) => item.profileId === profile.id);
      if (connection && nativeState?.connected && nativeState.capabilities?.includes("liveView")) {
        const liveView = (await connection.request(profile.id, "liveView", {}, 5000)) as CdpLiveView;
        return {
          profileId: profile.id,
          profileName: profile.name,
          port: liveView.port ?? null,
          source: "native",
          liveView
        };
      }
      throw new ProfileManagerError(
        `系统 Profile“${profile.name}”(${profile.id}) 未连接原生扩展或不支持 liveView；请先连接扩展，或改用 ppilot browser native live-view ${profile.id}。`,
        "NATIVE_BROWSER_NOT_CONNECTED"
      );
    }

    throw new ProfileManagerError(
      `Profile“${profile.name}”当前未以 CDP 模式运行。请先运行 ppilot browser profile start ${profile.id} --cdp 启动，或直接传入 CDP 端口。`,
      "PROFILE_CDP_NOT_RUNNING"
    );
  }

  throw new ProfileManagerError("未知的浏览器扩展或原生桥接命令。", "MANAGEMENT_COMMAND_UNKNOWN");
}
