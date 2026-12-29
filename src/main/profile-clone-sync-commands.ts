import { googleSyncDefault, googleSyncOptIn, loginSummary, needsLoginNotice, type LoginNotice } from "../shared/login-notice";
import type {
  AccountSyncDiffResult,
  AccountSyncResult,
  ExtensionMigrationDiffResult,
  ExtensionMigrationResult,
  PublicProfile
} from "../shared/types";
import { normalizeCdpPortInput } from "./cdp-client";
import { browserOAuthRoutingHint } from "./control-routing";
import { ProfileManagerError } from "./profile-manager-error";
import type { ProfilePilotManagementCommand } from "./profilepilot-management-protocol";
import {
  assertCliManageable,
  resolveProfile,
  toManagementProfile,
  type ProfileManagementContext
} from "./profile-management-commands";

export function buildDbscAbeGuidance(
  platform: NodeJS.Platform,
  options: {
    operation: "clone" | "import" | "account-sync";
    cloneMode?: "windows-native-template" | "account-copy";
    nativeDefaultConnected?: boolean;
  }
) {
  const abeLimited = platform === "win32" || options.cloneMode === "windows-native-template";
  const dbscWarning = abeLimited
    ? "Hardware-bound DBSC (Device Bound Session Credentials) and Windows Chrome ABE (App-Bound Encryption) sessions (e.g., Google / OAuth) cannot be ported across cloned profiles or machines. For Google or high-risk OAuth flows, attach directly to live `native:Default` via the ProfilePilot extension (`ppilot browser --profile native:Default ...`)."
    : "Hardware-bound DBSC (Device Bound Session Credentials) sessions (e.g., Google / OAuth bound to Secure Enclave/TPM) cannot be ported across cloned profiles or machines. For Google or high-risk OAuth flows, attach directly to live `native:Default` via the ProfilePilot extension (`ppilot browser --profile native:Default ...`).";
  const oauthRoutingHint = browserOAuthRoutingHint({
    ...(typeof options.nativeDefaultConnected === "boolean" ? { nativeDefaultConnected: options.nativeDefaultConnected } : {})
  });
  return {
    abeLimited,
    dbscWarning,
    oauthRoutingHint
  };
}

function isNativeDefaultConnected(options: ProfileManagementContext): boolean | undefined {
  try {
    const states = options.getNativeBrowserStates?.();
    if (!Array.isArray(states)) return undefined;
    return states.some((item) => item.profileId === "native:Default" && item.connected === true);
  } catch {
    return undefined;
  }
}

export async function executeProfileClone(
  command: Extract<ProfilePilotManagementCommand, { action: "profile.clone" }>,
  options: ProfileManagementContext,
  platform: NodeJS.Platform
): Promise<Record<string, unknown>> {
  const count = command.count === undefined ? 1 : Math.floor(Number(command.count));
  if (!Number.isInteger(count) || count < 1 || count > 20) {
    throw new ProfileManagerError("副本份数必须是 1-20 之间的整数。", "INVALID_CLONE_COUNT");
  }
  const basePort = command.basePort === undefined ? null : normalizeCdpPortInput(command.basePort);
  const includeExtensions = command.includeExtensions === true;
  const launchAfter = command.launchAfter === true;
  const dryRun = command.dryRun === true;

  const state = await options.profileManager.getState();
  const source = resolveProfile(state, command.source);
  const mode = cloneModeForPlatform(platform, source);
  const prefix = String(command.namePrefix || source.name).trim().slice(0, 70) || source.name;
  const plannedNames = planCloneNames(prefix, count, state.profiles);
  const sourceRestartRequired = platform === "win32" && source.running && source.source !== "native";
  const portabilityGuidance = buildDbscAbeGuidance(platform, {
    operation: "clone",
    cloneMode: mode,
    nativeDefaultConnected: isNativeDefaultConnected(options)
  });

  if (dryRun) {
    let extensionCount: number | null = null;
    if (includeExtensions && options.profileManager.scanProfileExtensions) {
      const scan = await options.profileManager.scanProfileExtensions(source.id);
      extensionCount = scan.extensions.length;
    }
    return {
      dry_run: true,
      changed: false,
      operation: "clone",
      source_profile: toManagementProfile(source),
      clone_mode: mode,
      planned_count: count,
      planned_names: plannedNames,
      base_port: basePort ?? 9223,
      include_extensions: includeExtensions,
      ...(extensionCount !== null ? { source_extension_count: extensionCount } : {}),
      launch_after: launchAfter,
      source_restart_required: sourceRestartRequired,
      ...portabilityGuidance,
      sync_status: {
        local_data_synced: false,
        local_data_state: "preview_only",
        live_web_auth_verified: false,
        verification_required: true,
        abe_limited: portabilityGuidance.abeLimited,
        dbsc_warning: portabilityGuidance.dbscWarning,
        recommended_profile: "native:Default",
        summary: "Dry run only: no clone profile was created or copied."
      }
    };
  }

  if (!options.profileManager.cloneProfiles) {
    throw new ProfileManagerError("当前 Profile 管理服务不支持克隆操作，请更新并重启 ProfilePilot。", "PROFILE_CLONE_UNAVAILABLE");
  }
  const result = await options.profileManager.cloneProfiles({
    sourceProfileId: source.id,
    count,
    namePrefix: prefix,
    basePort,
    includeExtensions,
    launchAfter
  });
  options.onMutation?.();
  const created = result.created.map((item) => {
    const matched = result.state.profiles.find((p) => p.id === item.profileId);
    return {
      profile_id: item.profileId,
      name: item.name,
      port: item.port,
      launched: item.launched,
      ...(item.loginNotice && { login_notice: item.loginNotice }),
      ...(matched ? { profile: toManagementProfile(matched) } : {})
    };
  });
  const loginMessage = loginSummary(result.created.map(item => item.loginNotice));
  const dataScope = mode === "windows-native-template"
    ? (includeExtensions ? "windows_native_bookmarks_template_and_extensions" : "windows_native_bookmarks_template")
    : (includeExtensions ? "profile_data_and_extensions" : "profile_data");

  return {
    dry_run: false,
    changed: created.length > 0,
    operation: "clone",
    source_profile: toManagementProfile(source),
    clone_mode: mode,
    created_count: created.length,
    created,
    profile: created[0]?.profile ?? null,
    ...portabilityGuidance,
    sync_status: {
      local_data_synced: true,
      local_data_state: "synced",
      data_scope: dataScope,
      live_web_auth_verified: false,
      verification_required: true,
      abe_limited: portabilityGuidance.abeLimited,
      dbsc_warning: portabilityGuidance.dbscWarning,
      recommended_profile: "native:Default",
      summary: loginMessage || (mode === "windows-native-template"
        ? `Created ${created.length} lightweight Windows native template profile(s). Sign in on target websites or verify active auth after launching.`
        : `Copied local profile/account data into ${created.length} managed clone(s). Live third-party website authentication is NOT verified until opened and checked on target sites.`)
    }
  };
}

export async function executeProfileImport(
  command: Extract<ProfilePilotManagementCommand, { action: "profile.import" }>,
  options: ProfileManagementContext,
  platform: NodeJS.Platform
): Promise<Record<string, unknown>> {
  const allNative = command.allNative === true;
  if (allNative && command.source) {
    throw new ProfileManagerError("import 不能同时指定具体源 Profile 和 --all。", "PROFILE_IMPORT_OPTIONS_INVALID");
  }
  if (!allNative && !command.source) {
    throw new ProfileManagerError("import 需要原生浏览器 Profile 名称/ID，或传入 --all。", "PROFILE_IMPORT_SOURCE_REQUIRED");
  }
  const basePort = command.basePort === undefined ? null : normalizeCdpPortInput(command.basePort);
  const includeExtensions = command.includeExtensions === true;
  const launchAfter = command.launchAfter === true;
  const dryRun = command.dryRun === true;

  const state = await options.profileManager.getState();
  const sources: PublicProfile[] = allNative
    ? state.profiles.filter((profile) => profile.source === "native")
    : [resolveProfile(state, command.source as string)];

  if (!sources.length) {
    throw new ProfileManagerError("未发现可导入的系统原生浏览器 Profile。", "PROFILE_IMPORT_NO_NATIVE_PROFILES");
  }
  for (const source of sources) {
    if (source.source !== "native") {
      throw new ProfileManagerError(
        `Profile“${source.name}”不是系统原生浏览器 Profile。复制独立 Profile 请改用 profile clone，同步到已有 Profile 请改用 profile sync。`,
        "PROFILE_IMPORT_NATIVE_REQUIRED"
      );
    }
  }

  const usedNames = new Set(state.profiles.map((profile) => profile.name));
  const plannedItems = sources.map((source) => {
    const rawPrefix = command.namePrefix
      ? (sources.length > 1 ? `${command.namePrefix}-${source.name}` : command.namePrefix)
      : source.name;
    const prefix = String(rawPrefix).trim().slice(0, 70) || source.name;
    const plannedName = nextUniqueCloneName(prefix, usedNames);
    usedNames.add(plannedName);
    return { source, prefix, plannedName, mode: cloneModeForPlatform(platform, source) };
  });

  const anyWindowsTemplate = plannedItems.some((item) => item.mode === "windows-native-template");
  const portabilityGuidance = buildDbscAbeGuidance(platform, {
    operation: "import",
    cloneMode: anyWindowsTemplate ? "windows-native-template" : "account-copy",
    nativeDefaultConnected: isNativeDefaultConnected(options)
  });

  if (dryRun) {
    return {
      dry_run: true,
      changed: false,
      operation: "import",
      planned_count: plannedItems.length,
      base_port: basePort ?? 9223,
      include_extensions: includeExtensions,
      launch_after: launchAfter,
      items: plannedItems.map((item) => ({
        source_profile: toManagementProfile(item.source),
        clone_mode: item.mode,
        planned_name: item.plannedName
      })),
      ...portabilityGuidance,
      sync_status: {
        local_data_synced: false,
        local_data_state: "preview_only",
        live_web_auth_verified: false,
        verification_required: true,
        abe_limited: portabilityGuidance.abeLimited,
        dbsc_warning: portabilityGuidance.dbscWarning,
        recommended_profile: "native:Default",
        summary: `Dry run only: ${plannedItems.length} native profile(s) matched; no managed profile was created or copied.`
      }
    };
  }

  if (!options.profileManager.cloneProfiles) {
    throw new ProfileManagerError("当前 Profile 管理服务不支持导入操作，请更新并重启 ProfilePilot。", "PROFILE_IMPORT_UNAVAILABLE");
  }

  let nextPortSeed = basePort ?? 9223;
  const importedItems: Array<Record<string, unknown>> = [];
  const loginNotices: LoginNotice[] = [];
  for (const item of plannedItems) {
    const result = await options.profileManager.cloneProfiles({
      sourceProfileId: item.source.id,
      count: 1,
      namePrefix: item.prefix,
      basePort: nextPortSeed,
      includeExtensions,
      launchAfter
    });
    const createdInfo = result.created[0];
    if (createdInfo?.loginNotice) loginNotices.push(createdInfo.loginNotice);
    if (createdInfo?.port) nextPortSeed = createdInfo.port + 1;
    const matched = createdInfo ? result.state.profiles.find((p) => p.id === createdInfo.profileId) : undefined;
    importedItems.push({
      source_profile: toManagementProfile(item.source),
      clone_mode: item.mode,
      profile_id: createdInfo?.profileId ?? null,
      name: createdInfo?.name ?? item.plannedName,
      port: createdInfo?.port ?? null,
      launched: createdInfo?.launched ?? false,
      ...(createdInfo?.loginNotice && { login_notice: createdInfo.loginNotice }),
      ...(matched ? { profile: toManagementProfile(matched) } : {})
    });
  }
  options.onMutation?.();

  return {
    dry_run: false,
    changed: importedItems.length > 0,
    operation: "import",
    imported_count: importedItems.length,
    items: importedItems,
    profile: (importedItems[0]?.profile as Record<string, unknown> | undefined) ?? null,
    ...portabilityGuidance,
    sync_status: {
      local_data_synced: true,
      local_data_state: "synced",
      live_web_auth_verified: false,
      verification_required: true,
      abe_limited: portabilityGuidance.abeLimited,
      dbsc_warning: portabilityGuidance.dbscWarning,
      recommended_profile: "native:Default",
      summary: loginSummary(loginNotices) || (anyWindowsTemplate
        ? `Imported ${importedItems.length} native profile(s) using Windows lightweight template pipeline. Live third-party web auth is NOT verified until checked on target sites.`
        : `Imported local profile/account data from ${importedItems.length} native profile(s). Live third-party website authentication is NOT verified until opened and checked on target sites.`)
    }
  };
}

export async function executeProfileSync(
  command: Extract<ProfilePilotManagementCommand, { action: "profile.sync" }>,
  options: ProfileManagementContext,
  platform: NodeJS.Platform = process.platform
): Promise<Record<string, unknown>> {
  const onlyChanged = command.onlyChanged !== false;
  const onlyExtensions = command.onlyExtensions === true;
  const includeExtensions = onlyExtensions || command.includeExtensions === true;
  const syncAccountPart = !onlyExtensions;
  const launchTarget = command.launchTarget === true;
  const dryRun = command.dryRun === true;
  const includeGoogleLogin = command.includeGoogleLogin === true;
  if (includeGoogleLogin && onlyExtensions) {
    throw new ProfileManagerError("--include-google 只对账号数据同步有效，不能和 --only-extensions 一起用。", "PROFILE_SYNC_GOOGLE_OPTION_INVALID");
  }

  const state = await options.profileManager.getState();
  const source = resolveProfile(state, command.source);
  const target = resolveProfile(state, command.target);
  if (source.id === target.id) {
    throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步。", "INVALID_ACCOUNT_SYNC_PROFILES");
  }
  assertCliManageable(target);
  // States the Google policy of this run; whether Google cookies were actually present is in login_notice.
  const linuxRunningCdpFilter = platform === "linux" && source.running && target.source === "isolated";
  const googleLogin = !syncAccountPart ? null
    : !(needsLoginNotice(platform, source, target) || linuxRunningCdpFilter)
      ? { policy: "not_filtered", note: "这对来源和目标不在默认跳过 Google 的范围内（只覆盖 macOS 系统 Chrome 到独立 Profile 或 Linux 运行中 CDP 同步），Google 登录照旧随账号数据处理。" }
      : includeGoogleLogin
        ? { policy: "included_on_request", note: `已按 --include-google 带上 Google 账号的登录。${googleSyncOptIn}` }
        : { policy: "skipped_by_default", note: `${googleSyncDefault}确实要带请加 --include-google。` };
  const portabilityGuidance = buildDbscAbeGuidance(platform, {
    operation: "account-sync",
    nativeDefaultConnected: isNativeDefaultConnected(options)
  });

  if (dryRun) {
    let accountDiff: AccountSyncDiffResult | null = null;
    if (syncAccountPart) {
      if (!options.profileManager.inspectAccountSyncDiff) {
        throw new ProfileManagerError("当前 Profile 管理服务不支持账号同步预览。", "PROFILE_SYNC_UNAVAILABLE");
      }
      accountDiff = await options.profileManager.inspectAccountSyncDiff({
        sourceProfileId: source.id,
        targetProfileId: target.id,
        launchTarget: false,
        onlyChanged
      });
    }
    let extensionDiff: ExtensionMigrationDiffResult | null = null;
    if (includeExtensions && options.profileManager.scanProfileExtensions && options.profileManager.inspectExtensionMigrationDiff) {
      const scan = await options.profileManager.scanProfileExtensions(source.id);
      const extensionIds = scan.extensions.map((ext) => ext.id);
      if (extensionIds.length) {
        extensionDiff = await options.profileManager.inspectExtensionMigrationDiff({
          sourceProfileId: source.id,
          targetProfileId: target.id,
          extensionIds,
          includeData: false,
          openInstallPages: false,
          onlyChanged
        });
      }
    }
    const syncableCount = accountDiff ? accountDiff.summary.syncableCount : 0;
    return {
      dry_run: true,
      changed: false,
      operation: "account-sync",
      source_profile: toManagementProfile(source),
      target_profile: toManagementProfile(target),
      only_changed: onlyChanged,
      account_sync: accountDiff ? formatAccountDiff(accountDiff) : null,
      ...(googleLogin && { google_login: googleLogin }),
      extension_sync: extensionDiff ? formatExtensionDiff(extensionDiff) : null,
      ...portabilityGuidance,
      sync_status: {
        local_data_synced: false,
        local_data_state: !syncAccountPart
          ? "skipped_extensions_only"
          : syncableCount > 0 ? "preview_changes_pending" : "preview_up_to_date",
        live_web_auth_verified: false,
        verification_required: true,
        abe_limited: portabilityGuidance.abeLimited,
        dbsc_warning: portabilityGuidance.dbscWarning,
        recommended_profile: "native:Default",
        summary: !syncAccountPart
          ? "Dry run only (extensions only): no local profile/account data or extensions were modified."
          : `Dry run only: ${syncableCount} local profile/account item(s) would be synced (${accountDiff?.summary.sameCount ?? 0} already up to date). Live third-party web auth is not checked by dry run.${googleLogin && googleLogin.policy !== "not_filtered" ? ` ${googleLogin.note}` : ""}`
      }
    };
  }

  let accountResult: AccountSyncResult | null = null;
  if (syncAccountPart) {
    if (!options.profileManager.syncAccount) {
      throw new ProfileManagerError("当前 Profile 管理服务不支持账号同步，请更新并重启 ProfilePilot。", "PROFILE_SYNC_UNAVAILABLE");
    }
    accountResult = await options.profileManager.syncAccount({
      sourceProfileId: source.id,
      targetProfileId: target.id,
      launchTarget: launchTarget && !includeExtensions,
      onlyChanged,
      ...(includeGoogleLogin && { includeGoogleLogin: true })
    });
  }

  let extensionResult: ExtensionMigrationResult | null = null;
  if (includeExtensions) {
    if (!options.profileManager.scanProfileExtensions || !options.profileManager.migrateExtensions) {
      throw new ProfileManagerError("当前 Profile 管理服务不支持插件同步，请更新并重启 ProfilePilot。", "PROFILE_SYNC_UNAVAILABLE");
    }
    const scan = await options.profileManager.scanProfileExtensions(source.id);
    const extensionIds = scan.extensions.map((ext) => ext.id);
    if (extensionIds.length) {
      extensionResult = await options.profileManager.migrateExtensions({
        sourceProfileId: source.id,
        targetProfileId: target.id,
        extensionIds,
        includeData: false,
        openInstallPages: false,
        onlyChanged
      });
    }
    if (launchTarget) {
      if (target.running && target.cdpPort !== null) {
        await options.profileManager.launchProfileWithCdp(target.id, target.cdpPort);
      } else {
        await options.profileManager.launchProfile(target.id);
      }
    }
  }

  const afterState = await options.profileManager.getState();
  const updatedTarget = resolveProfile(afterState, target.id);
  options.onMutation?.();

  const copiedCount = accountResult?.copiedItems.length ?? 0;
  const skippedCount = accountResult?.skippedItems.length ?? 0;
  const protocolCookiesSynced = Boolean(
    accountResult?.copiedItems.some((item) => item.relativePath.startsWith("Protocol /"))
  );
  const extCopiedCount = extensionResult?.copiedExtensions.length ?? 0;
  const changed = copiedCount > 0 || extCopiedCount > 0;
  const localDataState = !syncAccountPart
    ? "skipped_extensions_only"
    : copiedCount > 0 ? "synced" : "already_up_to_date";

  return {
    dry_run: false,
    changed,
    operation: "account-sync",
    source_profile: toManagementProfile(source),
    target_profile: toManagementProfile(updatedTarget),
    only_changed: onlyChanged,
    account_sync: accountResult ? {
      executed: true,
      copied_count: copiedCount,
      skipped_count: skippedCount,
      copied_items: accountResult.copiedItems.map((item) => ({ label: item.label, relative_path: item.relativePath })),
      skipped_items: accountResult.skippedItems.map((item) => ({ label: item.label, relative_path: item.relativePath, reason: item.reason })),
      ...(accountResult.loginNotice && { login_notice: accountResult.loginNotice }),
      protocol_cookies_synced: accountResult.loginNotice
        ? accountResult.loginNotice.status === "unverified" : protocolCookiesSynced,
      launched_target: accountResult.launchedTarget || (launchTarget && includeExtensions),
      restored_target_tabs: accountResult.restoredTargetTabs
    } : null,
    ...(googleLogin && { google_login: googleLogin }),
    extension_sync: includeExtensions ? {
      executed: true,
      copied_count: extCopiedCount,
      loaded_count: extensionResult?.loadedLocalExtensions.length ?? 0,
      skipped_count: extensionResult?.skippedExtensions.length ?? 0,
      manual_load_count: extensionResult?.manualLoadExtensions.length ?? 0
    } : null,
    ...portabilityGuidance,
    sync_status: {
      local_data_synced: syncAccountPart,
      local_data_state: localDataState,
      live_web_auth_verified: false,
      verification_required: true,
      abe_limited: portabilityGuidance.abeLimited,
      dbsc_warning: portabilityGuidance.dbscWarning,
      recommended_profile: "native:Default",
      summary: accountResult?.loginNotice?.message || (!syncAccountPart
        ? `Extension sync completed (${extCopiedCount} copied). Local profile/account data was skipped (--only-extensions); live third-party web auth is NOT verified.`
        : copiedCount > 0
          ? `Local profile/account data synced (${copiedCount} item(s) copied, ${skippedCount} skipped). Live third-party website authentication is NOT verified by sync; open target site(s) to confirm active login.`
          : `Local profile/account data already up to date (0 items copied, ${skippedCount} skipped). Live third-party website authentication is NOT verified by sync; open target site(s) to confirm active login.`)
    }
  };
}

function formatAccountDiff(diff: AccountSyncDiffResult): Record<string, unknown> {
  return {
    executed: false,
    summary: {
      changed_count: diff.summary.changedCount,
      same_count: diff.summary.sameCount,
      source_missing_count: diff.summary.sourceMissingCount,
      target_missing_count: diff.summary.targetMissingCount,
      syncable_count: diff.summary.syncableCount
    },
    items: diff.items.map((item) => ({
      label: item.label,
      relative_path: item.relativePath,
      status: item.status,
      reason: item.reason
    }))
  };
}

function formatExtensionDiff(diff: ExtensionMigrationDiffResult): Record<string, unknown> {
  return {
    executed: false,
    summary: {
      missing_count: diff.summary.missingCount,
      changed_count: diff.summary.changedCount,
      same_count: diff.summary.sameCount,
      actionable_count: diff.summary.missingCount + diff.summary.changedCount,
      cdp_load_count: diff.summary.cdpLoadCount,
      manual_load_count: diff.summary.manualLoadCount,
      needs_install_page_count: diff.summary.needsInstallPageCount
    }
  };
}

function cloneModeForPlatform(
  platform: NodeJS.Platform,
  source: Pick<PublicProfile, "source">
): "windows-native-template" | "account-copy" {
  return platform === "win32" && source.source === "native" ? "windows-native-template" : "account-copy";
}

function planCloneNames(prefix: string, count: number, existingProfiles: PublicProfile[]): string[] {
  const used = new Set(existingProfiles.map((profile) => profile.name));
  const planned: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const name = nextUniqueCloneName(prefix, used);
    used.add(name);
    planned.push(name);
  }
  return planned;
}

function nextUniqueCloneName(prefix: string, used: Set<string>): string {
  let n = 1;
  let candidate = `${prefix}-${n}`;
  while (used.has(candidate)) {
    n += 1;
    candidate = `${prefix}-${n}`;
  }
  return candidate;
}
