import { app, safeStorage, shell } from "electron";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeQuickLaunchShortcut, normalizeQuickLaunchShortcuts } from "../shared/quick-launch-shortcut";
import type { AccountSyncCopiedItem, AccountSyncDiffResult, AccountSyncRecord, AccountSyncRequest, AccountSyncResult, AccountSyncSkippedItem, AgentControlNotice, AgentControlNoticeReason, AgentOverlayRevealEvent, AgentTakeoverEvent, AppState, BifrostSnapshot, BrowserKind, CdpClientInfo, CdpPortSuggestion, CloneProfilesRequest, CloneProfilesResult, ClonedProfileInfo, CreateProfileInput, DeleteProfileOptions, DeleteProfileResult, ExtensionDeleteResult, ExtensionMigrationCopiedExtension, ExtensionMigrationDataCopy, ExtensionMigrationDiffItem, ExtensionMigrationDiffResult, ExtensionMigrationLoadedExtension, ExtensionMigrationManualLoadExtension, ExtensionMigrationRequest, ExtensionMigrationResult, ExtensionMigrationSkippedExtension, ExtensionScanResult, ExternalChromeInstance, LaunchClonesResult, LaunchProfileOptions, OperationPauseSignal, OperationProgressUpdate, ProfileAgentSettings, ProfileBifrostProxyConfig, ProfileExtensionInfo, ProfileProxyConfig, PublicProfile, RecycleIdleClonesResult, RefreshClonesResult, Registry, StoredMigratedExtension, StoredProfile, TakeoverAgentConnectionsResult } from "../shared/types";
import { accountSyncCopySpecs, accountSyncDataScore, accountSyncRecordKey, applyAccountSyncRecordBaseline, assertAccountSyncDiskSpace, chromeCookieToCdpCookieParam, clearStagedLoginState, collectAccountSyncPathStats, consumeStagedCookies, consumeStagedLoginState, copyAccountSyncPath, copyWindowsLegacyOsCryptKey, filterCookiesByDomains, inspectAccountLocalStateDiff, inspectAccountSyncPathDiff, isGoogleLoginCookie, mergeAccountLocalStateValues, prepareAccountSyncPreferences, pruneServiceWorkerCacheStorage, recoverInterruptedAccountSyncArtifactsForProfile, shouldApplyAccountDiffItem, snapshotAccountSyncExtensionPreferences, snapshotAccountSyncSourceFingerprints, stagedCookiesFilePath, summarizeAccountSyncDiff, writeStagedCookies, writeStagedLoginState, type CdpCookieParam, type CdpCookieRecord, type ChromeCookieRecord, type StagedCookieCipher, type StagedLoginState } from "./account-sync";
import { injectLoginStateOverCdp } from "./cdp-login-state";
import { createLinuxStagedCookieCipher } from "./linux-staged-cookie-cipher";
import { releaseAgentBrowserProfileLeaseSync, releaseAgentBrowserProfileLeasesForSessionSync, setAgentBrowserProfileLeasesDelegatedSync } from "./agent-browser-lease";
import { agentBrowserSessionActivityPaths, clearAgentBrowserCommandStateSync, clearAgentBrowserControlWaitStateSync, waitForAgentBrowserCommandSettled } from "./agent-browser-session";
import { AgentOverlayManager, type AgentOverlayCompleteRequest, type AgentOverlayResumeRequest, type AgentOverlayRevealRequest, type AgentOverlayStopRequest } from "./agent-overlay";
import { resolveSignal } from "./agent-signals";
import { canHotUpdateProfileBifrostProxy, destroyProfileBifrostProxy, directConnectionChromeArgs, disableBifrostRule as disableMainBifrostRule, ensureBifrostMainProxy, ensureProfileBifrostProxy, getBifrostSnapshot as readBifrostSnapshot, startBifrostIfNeeded, validateBifrostProxyConfig, validateUpstreamProxyConfig, type BifrostRuleReference } from "./bifrost-proxy";
import { clearBrowserGatewayDaemonIdentity, ensureBrowserGatewayDaemon, requestBrowserGateway, type GatewayControlResponse } from "./browser-gateway-client";
import { CdpBrowserClient, describePortOwner, findAvailableCdpPort, isPortAvailable, normalizeCdpPortInput, requestCdpVersionInfo, waitForCdp } from "./cdp-client";
import { appendUniqueExtraUrls, bringCdpPageToFront, closeFreshBlankPagesOverCdp, loadUnpackedExtensionsOverCdp, snapshotPageTargetIds, snapshotRestorableTabUrls } from "./cdp-page";
import { browserKindDisplayName, cleanStaleSingletonLocks, focusProfileWindow, getDirectChromeCommand, isAnyMacProcessFrontmost, launchBrowser, launchChrome, launchDetached, makeIsolatedProfileId, makeIsolatedSubProfileId, makeNativeProfileId, nativeChromeUserDataDir, normalizeBrowserKind, openChromeUrl, parseProfileId, removeNativeProfileFromLocalState, removeProfileFromLocalStateIn, resolveBrowserExecutable, resolveIsolatedProfileDataPath, sanitizeGatewayChromeLaunchArgs, scanNativeChromeProfiles } from "./chrome-launch";
import { canAutoLoadUnpackedExtensions, canLoadLocalExtensionViaCdp, canPersistExtensionInstall, copyExtensionDataPath, copyExtensionPackageToProfile, extensionDataDiffers, getMigratedExtensionLaunchPlan, getProtectedDeveloperModeRecord, hasSecurePreferencesSuperMac, inspectExtensionMigrationItem, isExtensionMigrationActionItem, isManualLoadSkipReason, isProfileRelativeExtensionSetting, makeStoredMigratedExtensionId, manualLoadExtensionReason, readProtectedExtensionInstallRecord, removeExtensionReferencesFromProfilePreferences, summarizeExtensionMigrationDiff, writeProtectedExtensionInstallRecord } from "./extension-migration";
import { extensionDeleteRelativePaths, isLikelyExtensionId, scanProfileExtensions } from "./extension-scan";
import { copyPath, throwIfAborted, waitIfPaused } from "./fs-copy";
import { chromeProfileDirName, defaultDataDir, execFileAsync, exists, isProcessGoneError, isRecord, isSafePathSegment, isSameFilesystemPath, makePathSegment, makeSlug, normalizeAccountSyncRecords, normalizeNativeProfileMetadata, normalizeProfile, normalizeProfileName, normalizeSafeRelativePath, shouldCopyLocalExtensionPackagePath, sleep, uniqueStrings } from "./fs-util";
import { AccountSyncCopyPlan, AccountSyncDataLocation, ProfileRef, ProfileRestartPlan } from "./internal-types";
import { nativeControlRoot, requestNativeControl } from "./native-control/cli";
import { emptyRuntimeProfile, findExternalChromeInstances, getCdpClientsByPort, getChromeProcessPids, isChromeRunning } from "./process-scan";
import { agentControlNoticePaths, errorMessage, externalUserDataDirFromProfileId, filterCdpDriverClients, gatewayControlClient, gatewayControlsByPort, gatewayProfilesFromResponse, inferAgentNameForTakeover, isAgentDrivenCdpClient, isManagedBrowserDriverClient, makeAgentControlNotice, makeExternalProfileId, mergeGatewayControlClient, normalizeAgentControlNoticeReason, normalizePidFilter, normalizeSessionFilter, normalizeTakeoverHistory, persistedGatewayOwnsSession, safeAgentBrowserSessionName, shouldTerminateAgentControlReason, takeoverFailureMessage, uniqueCdpClientsByPid, writeAgentControlNoticeFile } from "./profile-connections";
import { normalizeMiniProfileIds, normalizeProfileOrder } from "./profile-layout";
import { ProfileRuntimeMaintenance } from "./profile-maintenance";
import { ProfileManagerError } from "./profile-manager-error";
import { googleLoginIncluded, googleLoginSkipped, loginFailure, loginProgress, needsLoginNotice, type LoginNotice } from "../shared/login-notice";
import { DefaultTargetStore } from "./default-targets";
import type { InputGuardFactory } from "./input-guard";
import { ProfileStateReader, type CollectedProfileState, type ControlAdmissionState } from "./profile-state";
import type { WindowsControlSample } from './windows-platform';
import { requestWindowsProcessClose, windowsForegroundProcessId } from "./windows-platform";
export { AgentControlClientsStatus,agentBrowserRuntimeProfilesFromPublicProfiles,agentControlNoticePaths,agentControlStatusForClients,areAllAgentControlClientsPaused,compatibilityCdpPorts,gatewayManagedPortSet,gatewayOverlayControl,makeAgentControlNotice,pendingUserActionFromControlNoticeSync,shouldAutoDisconnectStaleAgentBrowserClient,stripManagedCdpRuntimeMetadata } from "./profile-connections";

export { ProfileManagerError } from "./profile-manager-error";

export const APP_TITLE = "ProfilePilot";
const CHROME_REMOTE_DEBUGGING_URL = "chrome://inspect/#remote-debugging";
const MINI_PROFILE_LIMIT = 3;
// 前台操作发生在 UI 已经拿到一次完整状态之后。短时复用这份运行时信息，
// 避免用户点击“显示”时为了找同一个 Profile 再扫描整机进程、端口和文件锁。
const FOCUS_PROFILE_CACHE_TTL_MS = 60_000;
// Gateway takeover may spend up to five seconds draining a CDP command and a
// further five seconds clearing device emulation. Keep the caller alive long
// enough to receive the authoritative ownership result instead of reporting a
// misleading three-second connection timeout.
const GATEWAY_SESSION_CONTROL_TIMEOUT_MS = 12_000;

function assertDisposableE2eProfile(profileId: string): void {
  if (process.env.CPM_E2E_DISPOSABLE_PROFILES !== "1") {
    return;
  }

  const ref = parseProfileId(profileId);
  if (ref.source === "native") {
    throw new ProfileManagerError(
      "E2E 已启用临时 Profile 保护，禁止启动、聚焦、关闭或删除系统 Chrome Profile。",
      "E2E_NATIVE_PROFILE_BLOCKED"
    );
  }
}

interface ProfileManagerEvents {
  onAgentTakeover?: (event: AgentTakeoverEvent) => void;
  onAgentOverlayReveal?: (event: AgentOverlayRevealEvent) => void;
}

export interface ProfileManagerOptions {
  inputGuardFactory?: InputGuardFactory;
  cookieCipher?: StagedCookieCipher | null;
  exportExtensionCookies?: (profileId: string, domains?: string[]) => Promise<ChromeCookieRecord[] | null>;
  exportCdpCookies?: (cdpPort: number, domains?: string[]) => Promise<CdpCookieRecord[] | null>;
  injectCdpCookies?: (cdpPort: number, cookies: CdpCookieParam[]) => Promise<void>;
}

interface TakeoverTarget {
  profileId: string;
  profileName: string;
  clients: CdpClientInfo[];
}

interface TakeoverAgentConnectionsOptions {
  session?: string;
  pids?: number[];
  reason?: AgentControlNoticeReason;
}

interface AccountSyncExecutionOptions {
  allowWindowsCrossDataDir?: boolean;
  copyWindowsLegacyEncryptionKey?: boolean;
  // Clone, clone refresh and clone reset: never carry Google. A sync the user asks for
  // carries it only when the request says includeGoogleLogin.
  skipGoogleLogin?: boolean;
}

type AvailableCdpPortFinder = (startPort: number) => Promise<number>;

export interface FixedCdpPortRepair {
  profileId: string;
  profileName: string;
  previousPort: number;
  port: number;
}

export function registeredCdpPortReservations(
  registry: Registry,
  excludedProfileId?: string
): Set<number> {
  const reserved = new Set<number>();
  for (const profile of registry.profiles) {
    if (profile.id !== excludedProfileId && profile.fixedCdpPort) {
      reserved.add(profile.fixedCdpPort);
    }
    if (profile.bifrostProxy?.listenerPort) {
      reserved.add(profile.bifrostProxy.listenerPort);
    }
  }
  return reserved;
}

export async function findAvailableUnreservedCdpPort(
  startPort: number,
  reservedPorts: ReadonlySet<number>,
  findAvailable: AvailableCdpPortFinder = findAvailableCdpPort
): Promise<number> {
  let candidate = normalizeCdpPortInput(startPort) ?? 9223;
  while (candidate <= 65535) {
    while (reservedPorts.has(candidate) && candidate <= 65535) {
      candidate += 1;
    }
    if (candidate > 65535) break;

    const port = await findAvailable(candidate);
    if (!reservedPorts.has(port)) {
      return port;
    }
    candidate = port + 1;
  }
  throw new ProfileManagerError("没有找到未被其他 Profile 预留的 CDP 端口。", "NO_CDP_PORT_AVAILABLE");
}

export async function repairDuplicateFixedCdpPorts(
  registry: Registry,
  activeProfileByPort: ReadonlyMap<number, string> = new Map(),
  findAvailable: AvailableCdpPortFinder = findAvailableCdpPort
): Promise<FixedCdpPortRepair[]> {
  const profilesByPort = new Map<number, StoredProfile[]>();
  for (const profile of registry.profiles) {
    if (!profile.fixedCdpPort) continue;
    const profiles = profilesByPort.get(profile.fixedCdpPort) || [];
    profiles.push(profile);
    profilesByPort.set(profile.fixedCdpPort, profiles);
  }

  const reserved = registeredCdpPortReservations(registry);
  const repairs: FixedCdpPortRepair[] = [];
  for (const [previousPort, profiles] of profilesByPort) {
    if (profiles.length < 2) continue;
    const activeProfileId = activeProfileByPort.get(previousPort);
    const winner = profiles.find((profile) => profile.id === activeProfileId) || profiles[0];
    for (const profile of profiles) {
      if (profile === winner) continue;
      const startPort = previousPort < 65535 ? previousPort + 1 : 9223;
      const port = await findAvailableUnreservedCdpPort(startPort, reserved, findAvailable);
      profile.fixedCdpPort = port;
      reserved.add(port);
      repairs.push({
        profileId: profile.id,
        profileName: profile.name,
        previousPort,
        port
      });
    }
  }
  return repairs;
}

function describeRegisteredCdpPortOwner(registry: Registry, port: number, excludedProfileId?: string): string | null {
  const fixedOwner = registry.profiles.find(
    (profile) => profile.id !== excludedProfileId && profile.fixedCdpPort === port
  );
  if (fixedOwner) {
    return `${fixedOwner.name} 的固定 CDP 端口`;
  }
  const bifrostOwner = registry.profiles.find((profile) => profile.bifrostProxy?.listenerPort === port);
  return bifrostOwner ? `${bifrostOwner.name} 的 Bifrost 入口` : null;
}

const WINDOWS_NATIVE_AGENT_TEMPLATE_SPECS = [
  { label: "书签", relativePath: "Bookmarks" },
  { label: "书签备份", relativePath: "Bookmarks.bak" }
] as const;

export class ProfileManager {
  private readonly profilesDir: string;
  private readonly registryPath: string;
  private readonly stateReader: ProfileStateReader;
  private readonly runtimeMaintenance: ProfileRuntimeMaintenance;
  private readonly agentOverlayManager: AgentOverlayManager;
  private readonly cookieCipher: StagedCookieCipher | null;
  private readonly customExportExtensionCookies?: ProfileManagerOptions["exportExtensionCookies"];
  private readonly customExportCdpCookies?: ProfileManagerOptions["exportCdpCookies"];
  private readonly customInjectCdpCookies?: ProfileManagerOptions["injectCdpCookies"];
  // 防止同一 Profile 被并发启动（两次快速点击各自通过“未运行”检查后同时拉起 Chrome）。
  private readonly inFlightLaunches = new Set<string>();
  // 防止同一 Profile 被并发删除（并发删除时回滚会把对方已删的条目错误恢复，造成 registry 与磁盘不一致）。
  private readonly inFlightDeletions = new Set<string>();
  // 所有登记操作共用读取—修改—写入队列，包括固定端口预留和回滚。
  private registryUpdateChain: Promise<unknown> = Promise.resolve();
  private focusProfileCache = new Map<string, PublicProfile>();
  private focusProfileCacheUpdatedAt = 0;
  // Presentation only: navigation can reuse the last complete scan. Commands
  // and explicit refreshes still call getState() and validate current state.
  private displayState: AppState | null = null;
  private initialStateInFlight: Promise<AppState> | null = null;
  private stateScanSequence = 0;
  private displayStateSequence = 0;

  constructor(
    private readonly dataDir = defaultDataDir(),
    private readonly events: ProfileManagerEvents = {},
    options: ProfileManagerOptions = {}
  ) {
    this.profilesDir = path.join(dataDir, "profiles");
    this.registryPath = path.join(dataDir, "profiles.json");
    this.cookieCipher = options.cookieCipher !== undefined
      ? options.cookieCipher
      : defaultStagedCookieCipher(process.platform);
    this.customExportExtensionCookies = options.exportExtensionCookies;
    this.customExportCdpCookies = options.exportCdpCookies;
    this.customInjectCdpCookies = options.injectCdpCookies;
    this.agentOverlayManager = new AgentOverlayManager({
      inputGuardFactory: options.inputGuardFactory,
      // 控制权提示是本产品的中文操作协议，不在 app.ready 之前读取 Electron locale，
      // 避免启动阶段取不到语言时把左侧状态文案错误回退成英文。
      locale: "zh",
      onStop: (request) => this.stopAgentOverlaySession(request),
      onResume: (request) => this.resumeAgentOverlaySession(request),
      onComplete: (request) => this.completeAgentOverlaySession(request),
      onReveal: (request) => this.revealAgentOverlayProfile(request),
      onActivateTarget: (request) => this.activateAgentOverlayTarget(request.port)
    });
    this.stateReader = new ProfileStateReader({
      dataDir, profilesDir: this.profilesDir,
      loadRegistry: strict => this.loadRegistry(strict),
      readGatewayStatus: () => this.readGatewayStatus(),
      getActivity: clients => this.agentOverlayManager.getActivity(clients)
    });
    this.runtimeMaintenance = new ProfileRuntimeMaintenance({
      repairRegistry: async () => { await this.loadRegistryWithUniqueFixedCdpPorts(await this.readGatewayStatus()); },
      collect: () => this.collectState(),
      disconnect: async client => {
        await this.terminateCdpClient(client.pid);
        await this.removeAgentBrowserSessionFiles(client);
      },
      overlay: this.agentOverlayManager
    });
  }

  private acquireLaunchLock(profileId: string): void {
    if (this.inFlightLaunches.has(profileId)) {
      throw new ProfileManagerError("这个 Profile 正在启动中，请稍候再试。", "PROFILE_LAUNCH_IN_FLIGHT");
    }
    this.inFlightLaunches.add(profileId);
  }

  private signalPids(pids: number[], signal: NodeJS.Signals): void {
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (!isProcessGoneError(error)) {
          throw error;
        }
      }
    }
  }

  getCachedState(): AppState | null {
    return this.displayState;
  }

  getInitialState(): Promise<AppState> {
    if (this.displayState) return Promise.resolve(this.displayState);
    if (!this.initialStateInFlight) {
      this.initialStateInFlight = this.getState().finally(() => {
        this.initialStateInFlight = null;
      });
    }
    return this.initialStateInFlight;
  }

  async getState(): Promise<AppState> {
    return (await this.collectState()).state;
  }

  // A control decision must not turn a best-effort display scan into proof that
  // a process is unmanaged or idle. This path does not update presentation
  // caches or run registry/lease/overlay maintenance.
  async getStateForControlAdmission(windowsSample?: Promise<WindowsControlSample>): Promise<ControlAdmissionState> {
    const collected = await this.stateReader.collectForControlAdmission(windowsSample);
    if (!collected.controlDiscovery) throw new Error('PROFILE_DISCOVERY_INCOMPLETE');
    return collected;
  }

  private async collectState(): Promise<CollectedProfileState> {
    const scanSequence = ++this.stateScanSequence;
    const collected = await this.stateReader.collect();
    this.rememberProfilesForFocus(collected.state.profiles);
    if (scanSequence >= this.displayStateSequence) {
      this.displayState = collected.state;
      this.displayStateSequence = scanSequence;
    }
    return collected;
  }

  /** Explicit maintenance, called by the lifecycle coordinator and mutation handlers. */
  refreshRuntime(): Promise<AppState> {
    return this.runtimeMaintenance.refresh();
  }

  async createProfile(input: string | CreateProfileInput, browserKindInput?: BrowserKind): Promise<StoredProfile> {
    const rawName = typeof input === "string" ? input : input?.name;
    const browserKind = normalizeBrowserKind(
      browserKindInput ?? (typeof input === "object" && input !== null ? input.browserKind : undefined)
    );
    const name = normalizeProfileName(rawName);

    await this.ensureStore();
    const id = randomUUID();
    const dirName = `${makeSlug(name)}-${id.slice(0, 8)}`;
    const now = new Date().toISOString();
    const profile: StoredProfile = {
      id,
      name,
      dirName,
      browserKind,
      createdAt: now,
      lastLaunchedAt: null
    };

    const profilePath = this.isolatedProfilePath(profile);
    await fs.mkdir(profilePath, { recursive: false });
    try {
      await this.updateRegistry((registry) => { registry.profiles.push(profile); });
    } catch (error) {
      // 登记失败时清理刚建好的目录，避免留下未登记的孤儿 Profile 目录。
      await fs.rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    return profile;
  }

  async renameProfile(profileId: string, nameInput: string): Promise<void> {
    const ref = parseProfileId(profileId);
    const name = normalizeProfileName(nameInput);
    if (ref.source === "native") {
      const profile = (await scanNativeChromeProfiles()).find((item) => item.dirName === ref.dirName);
      if (!profile) {
        throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
      }

      await this.updateRegistry((registry) => {
        registry.nativeProfiles = {
          ...(registry.nativeProfiles || {}),
          [profile.dirName]: {
            ...(registry.nativeProfiles?.[profile.dirName] || {}),
            lastLaunchedAt: registry.nativeProfiles?.[profile.dirName]?.lastLaunchedAt || null,
            name
          }
        };
      });
      return;
    }

    await this.updateRegistry((registry) => {
      this.findIsolatedProfile(registry, this.requireIsolatedId(ref)).name = name;
    });
  }

  async configureProfileBrowser(profileId: string, hideAutomation: boolean): Promise<void> {
    if (typeof hideAutomation !== "boolean") {
      throw new ProfileManagerError("hideAutomation 必须是布尔值。", "PROFILE_BROWSER_SETTINGS_INVALID");
    }
    const ref = parseProfileId(profileId);
    const id = this.requireIsolatedId(ref);
    await this.updateRegistry((registry) => {
      const profile = this.findIsolatedProfile(registry, id);
      if (hideAutomation) profile.hideAutomation = true;
      else delete profile.hideAutomation;
    });
  }

  async launchProfile(profileId: string, options: LaunchProfileOptions = {}): Promise<void> {
    assertDisposableE2eProfile(profileId);
    this.acquireLaunchLock(profileId);
    try {
      await this.recoverAccountSyncArtifactsBeforeLaunch(profileId);
      const ref = parseProfileId(profileId);

      if (ref.source === "native") {
        await this.launchNativeProfile(ref.dirName);
        return;
      }

      if (ref.source === "isolated-sub") {
        await this.launchIsolatedSubProfile(ref.parentId, ref.dirName);
        return;
      }

      await this.launchIsolatedProfile(this.requireIsolatedId(ref), options);
    } finally {
      this.inFlightLaunches.delete(profileId);
    }
  }

  // 启动隔离目录里的额外子 profile：带上 user-data-dir + profile-directory 单独拉起该子 profile 的窗口。
  // 实例已在运行时，Chrome 单例握手会在现有实例里打开这个子 profile 的窗口。
  private async launchIsolatedSubProfile(parentId: string, dirName: string): Promise<void> {
    const registry = await this.loadRegistry();
    const parent = this.findIsolatedProfile(registry, parentId);
    const userDataDir = this.isolatedProfilePath(parent);
    await launchBrowser(
      [`--user-data-dir=${userDataDir}`, `--profile-directory=${dirName}`, "--no-first-run"],
      normalizeBrowserKind(parent.browserKind)
    );
  }

  async launchProfileWithCdp(profileId: string, portInput?: number | null, options: LaunchProfileOptions = {}): Promise<void> {
    const ref = parseProfileId(profileId);
    if (ref.source === "native") {
      throw new ProfileManagerError(
        "CDP 启动只支持工具独立 Profile。请先创建独立 Profile，再用于 Agent/browser 自动化。",
        "CDP_NATIVE_UNSUPPORTED"
      );
    }

    this.acquireLaunchLock(profileId);
    try {
      await this.recoverAccountSyncArtifactsBeforeLaunch(profileId);
      await this.launchIsolatedProfileWithCdp(this.requireIsolatedId(ref), portInput, options);
    } finally {
      this.inFlightLaunches.delete(profileId);
    }
  }

  async connectRunningSystemChrome(profileId: string): Promise<void> {
    assertDisposableE2eProfile(profileId);
    const ref = parseProfileId(profileId);
    if (ref.source !== "native") {
      throw new ProfileManagerError("连接已运行系统 Chrome 只支持系统 Profile。", "NATIVE_PROFILE_REQUIRED");
    }

    const state = await this.getState();
    const profile = state.profiles.find((item) => item.id === makeNativeProfileId(ref.dirName));
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
    }
    if (!profile.running) {
      throw new ProfileManagerError("请先启动这个系统 Profile，再连接已运行系统 Chrome。", "PROFILE_NOT_RUNNING");
    }

    if (process.platform === "darwin") {
      await this.focusProfile(profileId);
      await sleep(250);
      await openChromeUrl(CHROME_REMOTE_DEBUGGING_URL);
      return;
    }

    await this.launchProfileWithUrls(profileId, [CHROME_REMOTE_DEBUGGING_URL]);
  }

  async suggestCdpPort(preferredPortInput?: number | null): Promise<CdpPortSuggestion> {
    const preferredPort = normalizeCdpPortInput(preferredPortInput) ?? 9223;
    const registry = await this.loadRegistry();
    const reserved = registeredCdpPortReservations(registry);
    const port = await findAvailableUnreservedCdpPort(preferredPort, reserved);
    const preferredAvailable = port === preferredPort;
    const registeredOwner = preferredAvailable ? null : describeRegisteredCdpPortOwner(registry, preferredPort);
    const preferredOwner = preferredAvailable ? null : registeredOwner || await describePortOwner(preferredPort);
    return {
      preferredPort,
      port,
      preferredAvailable,
      preferredOwner,
      // 端口被占时给出 CDP_PORT_UNAVAILABLE 硬停信号：保留建议命令，但要求先征得用户同意。
      signal: resolveSignal({ kind: "cdp-port", available: preferredAvailable, preferredPort, suggestedPort: port, owner: preferredOwner })
    };
  }

  async prepareProfileForAgent(profileId: string): Promise<number> {
    const ref = parseProfileId(profileId);
    if (ref.source !== "isolated") {
      throw new ProfileManagerError(
        "只有 ProfilePilot 创建的独立 Profile 可以绑定 Agent 端口。",
        "AGENT_PROFILE_ISOLATED_REQUIRED"
      );
    }
    const registry = await this.loadRegistry();
    const profile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
    if (profile.agentAccessDisabled === true) {
      throw new ProfileManagerError("这个 Profile 已禁止 Agent 连接。", "PROFILE_AGENT_ACCESS_DISABLED");
    }
    if (
      profile.fixedCdpPort &&
      registry.profiles.find((candidate) => candidate.fixedCdpPort === profile.fixedCdpPort)?.id === profile.id
    ) {
      return profile.fixedCdpPort;
    }

    const profilePath = this.isolatedProfilePath(profile);
    const runtime = (await this.stateReader.getRuntime([profilePath], [])).get(profilePath) || emptyRuntimeProfile();
    if (runtime.pids.length) {
      if (!runtime.cdpPort) {
        throw new ProfileManagerError(
          "这个 Profile 正在以普通模式运行。请先关闭，再回到 Agent 工具接入中准备。",
          "AGENT_PROFILE_RESTART_REQUIRED"
        );
      }
      await this.updateRegistry((latest) => {
        const reserved = registeredCdpPortReservations(latest, profile.id);
        if (reserved.has(runtime.cdpPort!)) {
          throw new ProfileManagerError("运行端口已由另一个 Profile 预留。", "CDP_PORT_RESERVED");
        }
        this.findIsolatedProfile(latest, profile.id).fixedCdpPort = runtime.cdpPort;
      });
      return runtime.cdpPort;
    }

    return this.reserveAvailableFixedCdpPort(profile.id, profile.fixedCdpPort ?? 9223);
  }

  async getBifrostSnapshot(): Promise<BifrostSnapshot> {
    // 收集直连上游做探活，同时只读取 Profile 实际引用的 Bifrost 规则，
    // 把 localhost / PPE / BOE 语义化去向带回列表。
    const endpoints = new Set<string>();
    const ruleReferences: BifrostRuleReference[] = [];
    for (const profile of (await this.loadRegistry()).profiles) {
      if (profile.upstreamProxy?.server) endpoints.add(profile.upstreamProxy.server);
      profile.bifrostProxy?.rules.forEach((ref) => ruleReferences.push({ kind: "local", ref }));
      profile.bifrostProxy?.groupRules.forEach((ref) => ruleReferences.push({ kind: "group", ref }));
    }
    return readBifrostSnapshot(process.env, [...endpoints], ruleReferences);
  }

  async disableBifrostRule(ruleName: string): Promise<void> {
    await disableMainBifrostRule(ruleName, process.env);
  }

  // 统一的 Profile 代理配置入口：union 判别式决定写入 bifrostProxy 还是 upstreamProxy，两者互斥。
  async setProfileProxy(profileId: string, configInput: ProfileProxyConfig | null): Promise<void> {
    const ref = parseProfileId(profileId);
    if (ref.source !== "isolated") {
      throw new ProfileManagerError(
        "代理分流只支持 ProfilePilot 创建的独立 Profile。",
        "BIFROST_PROXY_ISOLATED_REQUIRED"
      );
    }

    const currentProfile = (await this.getState()).profiles.find((profile) => profile.id === profileId);
    const bifrostConfig = configInput?.kind === "bifrost" ? validateBifrostProxyConfig(configInput) : null;
    const upstreamConfig = configInput?.kind === "upstream" ? validateUpstreamProxyConfig(configInput) : null;
    const directConnection = configInput?.kind === "direct";
    const rollback: { profileId?: string; config?: ProfileBifrostProxyConfig } = {};
    try {
      await this.updateRegistry(async (registry) => {
        const profile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
        const hotUpdate = Boolean(
          currentProfile?.running &&
          canHotUpdateProfileBifrostProxy(profile.bifrostProxy, bifrostConfig)
        );

        if (currentProfile?.running && !hotUpdate) {
          throw new ProfileManagerError(
            "运行中只支持在入口端口不变时热更新 Bifrost 规则。停用分流、切换代理模式或修改入口端口前，请先关闭这个 Profile。",
            "PROFILE_RUNNING"
          );
        }

        if (bifrostConfig) {
          this.assertProxyListenerPortFree(registry, profile.id, bifrostConfig.listenerPort);
        }

        if (hotUpdate && bifrostConfig && profile.bifrostProxy) {
          rollback.profileId = profile.id;
          rollback.config = profile.bifrostProxy;
          await ensureProfileBifrostProxy(profile.id, bifrostConfig, process.env);
          profile.bifrostProxy = bifrostConfig;
          profile.upstreamProxy = null;
          profile.directConnection = false;
          return;
        }

        // 切换模式或换端口时，回收旧的 Bifrost 端口绑定。
        const previousPort = profile.bifrostProxy?.listenerPort ?? null;
        if (previousPort !== null && previousPort !== bifrostConfig?.listenerPort) {
          await destroyProfileBifrostProxy(profile.id, previousPort);
        }
        profile.bifrostProxy = bifrostConfig;
        profile.upstreamProxy = upstreamConfig;
        profile.directConnection = directConnection;
      });
    } catch (error) {
      if (rollback.profileId && rollback.config) {
        await ensureProfileBifrostProxy(rollback.profileId, rollback.config, process.env).catch(() => undefined);
      }
      throw error;
    }
  }

  async setProfileAgentSettings(profileId: string, settingsInput: ProfileAgentSettings): Promise<void> {
    const ref = parseProfileId(profileId);
    if (ref.source !== "isolated") {
      throw new ProfileManagerError(
        "Agent 使用设置只支持 ProfilePilot 创建的独立 Profile。",
        "AGENT_SETTINGS_ISOLATED_REQUIRED"
      );
    }
    const agentAccessDisabled = settingsInput?.agentAccessDisabled === true;
    const current = (await this.getState()).profiles.find((profile) => profile.id === profileId) || null;
    const { profile, previousAgentAccessDisabled } = await this.updateRegistry((registry) => {
      const profile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
      const previousAgentAccessDisabled = profile.agentAccessDisabled === true;
      profile.agentAccessDisabled = agentAccessDisabled;
      return { profile, previousAgentAccessDisabled };
    });

    const publicPort = current?.cdpPort ?? profile.fixedCdpPort ?? null;
    const gatewayManaged = Boolean(publicPort && current?.gatewayControl);
    let gatewayPolicyRpcApplied = false;
    try {
      if (publicPort && gatewayManaged) {
        const gatewayStatus = await requestBrowserGateway(
          { action: "status" },
          { timeoutMs: 3_000 }
        );
        if (Number(gatewayStatus.protocolVersion) >= 12) {
          gatewayPolicyRpcApplied = true;
          await requestBrowserGateway({
            action: "update-profile-agent-settings",
            publicPort,
            profileId,
            profileName: profile.name,
            agentAccessDisabled
          }, { timeoutMs: 5_000 });
        } else if (agentAccessDisabled) {
          // 活跃 Chrome pipe 会让旧 Gateway 延迟协议升级。先用旧协议已有的 stop
          // 权威撤销执行权，再结束驱动进程；新 wrapper 会从注册表持续拒绝后续连接。
          const sessionId = current?.gatewayControl?.ownerSessionId;
          if (sessionId) {
            await requestBrowserGateway({
              action: "control",
              sessionId,
              command: "stop"
            }, { timeoutMs: 5_000 }).catch((error) => {
              const code = (error as { code?: unknown } | null)?.code;
              if (code !== "AGENT_TASK_STOPPED") throw error;
            });
          }
          for (const client of current?.cdpClients.filter(isManagedBrowserDriverClient) || []) {
            await this.terminateCdpClient(client.pid);
            await this.removeAgentBrowserSessionFiles(client).catch(() => undefined);
          }
        }
      } else if (agentAccessDisabled && current?.cdpClients.length) {
        for (const client of current.cdpClients.filter(isManagedBrowserDriverClient)) {
          await this.disconnectCdpClient(profileId, client.pid);
        }
      }
    } catch (error) {
      await this.updateRegistry((registry) => {
        const latest = this.findIsolatedProfile(registry, profile.id);
        if (latest.agentAccessDisabled === agentAccessDisabled) {
          latest.agentAccessDisabled = previousAgentAccessDisabled;
        }
      }).catch(() => undefined);
      if (publicPort && gatewayPolicyRpcApplied) {
        await requestBrowserGateway({
          action: "update-profile-agent-settings",
          publicPort,
          profileId,
          profileName: profile.name,
          agentAccessDisabled: previousAgentAccessDisabled
        }, { timeoutMs: 3_000 }).catch(() => undefined);
      }
      throw new ProfileManagerError(
        `无法应用 Agent 连接策略：${errorMessage(error)}`,
        "AGENT_SETTINGS_APPLY_FAILED"
      );
    }
  }

  private assertProxyListenerPortFree(registry: Registry, profileId: string, listenerPort: number): void {
    const portOwner = registry.profiles.find(
      (candidate) => candidate.id !== profileId && candidate.bifrostProxy?.listenerPort === listenerPort
    );
    if (portOwner) {
      throw new ProfileManagerError(
        `Bifrost 入口端口 ${listenerPort} 已绑定给 Profile“${portOwner.name}”。`,
        "BIFROST_PORT_IN_USE"
      );
    }
    const cdpOwner = registry.profiles.find((candidate) => candidate.fixedCdpPort === listenerPort);
    if (cdpOwner) {
      throw new ProfileManagerError(
        `端口 ${listenerPort} 已作为 Profile“${cdpOwner.name}”的固定 CDP 端口。`,
        "BIFROST_PORT_IN_USE"
      );
    }
  }

  async setMiniProfilePinned(profileId: string, pinned: boolean): Promise<void> {
    const state = await this.getState();
    const validProfileIds = new Set(state.profiles.map((profile) => profile.id));
    if (!validProfileIds.has(profileId)) {
      throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    }

    await this.updateRegistry((registry) => {
      const current = normalizeMiniProfileIds(registry.miniProfileIds, validProfileIds);
      const hasProfile = current.includes(profileId);
      const next = pinned
        ? hasProfile
          ? current
          : [...current, profileId]
        : current.filter((id) => id !== profileId);

      if (next.length > MINI_PROFILE_LIMIT) {
        throw new ProfileManagerError(`Mini 最多只能固定 ${MINI_PROFILE_LIMIT} 个 Profile。`, "MINI_PROFILE_LIMIT");
      }

      registry.miniProfileIds = next;
    });
  }

  // 持久化悬浮窗里 Profile 行的拖拽排序。传入的是期望的完整显示顺序（可只含一部分，
  // 未列出的 Profile 展示时排在后面、保持自然顺序）。
  async setMiniProfileOrder(ids: string[]): Promise<void> {
    const state = await this.getState();
    const validProfileIds = new Set(state.profiles.map((profile) => profile.id));
    const order = normalizeProfileOrder(ids, validProfileIds);

    await this.updateRegistry((registry) => {
      registry.miniProfileOrder = order;
    });
  }

  // 持久化主窗口 Profile 表格的拖拽排序。传入的是期望的完整显示顺序（可只含一部分，
  // 未列出的 Profile 展示时排在后面、保持自然顺序）。语义与 setMiniProfileOrder 一致。
  async setDefaultProfile(id: string | null): Promise<void> {
    const defaults = new DefaultTargetStore(this.dataDir);
    if (id === null) { defaults.setProfile(null); return; }
    const profile = (await this.getState()).profiles.find(item => item.id === id);
    if (!profile) throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    defaults.setProfile({ id: profile.id, name: profile.name });
  }

  async setMainProfileOrder(ids: string[]): Promise<void> {
    const state = await this.getState();
    const validProfileIds = new Set(state.profiles.map((profile) => profile.id));
    const order = normalizeProfileOrder(ids, validProfileIds);

    await this.updateRegistry((registry) => {
      registry.mainProfileOrder = order;
    });
  }

  async setQuickLaunchShortcut(profileId: string, value: string | null): Promise<void> {
    const state = await this.getState();
    const validProfileIds = new Set(state.profiles.map((profile) => profile.id));
    if (!validProfileIds.has(profileId)) {
      throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    }
    const shortcut = normalizeQuickLaunchShortcut(value, process.platform);
    if (value !== null && !shortcut) {
      throw new ProfileManagerError("请按下包含 Ctrl、Alt 或 Command 等修饰键的组合键，或使用功能键。", "QUICK_LAUNCH_INVALID");
    }
    await this.updateRegistry((registry) => {
      const shortcuts = normalizeQuickLaunchShortcuts(registry.quickLaunchShortcuts, undefined, process.platform, validProfileIds);
      const owner = Object.entries(shortcuts).find(([id, key]) => id !== profileId && key === shortcut);
      if (owner) {
        const name = state.profiles.find((profile) => profile.id === owner[0])?.name || owner[0];
        throw new ProfileManagerError(`这个快捷键已绑定到“${name}”，请先清除原绑定。`, "QUICK_LAUNCH_CONFLICT");
      }
      if (shortcut) shortcuts[profileId] = shortcut;
      else delete shortcuts[profileId];
      registry.quickLaunchShortcuts = shortcuts;
    });
  }

  async closeProfile(profileId: string): Promise<void> {
    assertDisposableE2eProfile(profileId);
    const profile = await this.getPublicProfile(profileId);
    if (!profile.running || !profile.pids.length) {
      throw new ProfileManagerError("这个 Profile 当前未运行。", "PROFILE_NOT_RUNNING");
    }

    // 优雅关闭：让 Chrome 自己把 Cookies / 登录态 / 会话落盘并合并 WAL 后再退出，
    // 避免强杀打断写入导致登录态丢失（需要手动重开才恢复）。给足时间窗口。
    await this.requestGracefulClose(profile);
    if (await this.waitUntilProfileStops(profile.id, 9000)) {
      await this.finalizeClosedProfile(profile);
      return;
    }

    // 优雅退出超时（可能卡在 beforeunload 弹窗等）：补发 SIGTERM 再等一会。
    const afterGraceful = await this.getPublicProfile(profileId);
    if (!afterGraceful.running || !afterGraceful.pids.length) {
      await this.finalizeClosedProfile(profile);
      return;
    }
    this.signalPids(afterGraceful.pids, "SIGTERM");
    if (await this.waitUntilProfileStops(profile.id, 4000)) {
      await this.finalizeClosedProfile(profile);
      return;
    }

    // 仍未退出，强制结束残留进程，避免 UI 误报“已关闭”但 Chrome 仍在运行。
    const still = await this.getPublicProfile(profileId);
    if (!still.running || !still.pids.length) {
      await this.finalizeClosedProfile(profile);
      return;
    }
    this.signalPids(still.pids, "SIGKILL");
    if (!(await this.waitUntilProfileStops(profile.id, 1500))) {
      throw new ProfileManagerError("无法结束这个 Profile 的 Chrome 进程，请手动关闭后重试。", "PROFILE_CLOSE_FAILED");
    }
    await this.finalizeClosedProfile(profile);
  }

  // 结束某条 CDP 驱动连接：只对持有连接的那个客户端进程（agent-browser / Codex 内核等）
  // 发信号让它退出，从而断开对该 Profile CDP 端口的连接；Chrome 本身不受影响、不会关闭。
  async disconnectCdpClient(profileId: string, pid: number): Promise<void> {
    const profile = await this.getPublicProfile(profileId);
    // 只允许结束“当前确实连着这个 Profile CDP 端口的外部驱动”——cdpClients 已排除
    // Chrome 自身与 ProfilePilot 自连接，据此校验，避免被传入任意 pid 误杀无关进程。
    const client = profile.cdpClients.find((item) => item.pid === pid);
    if (!client) {
      throw new ProfileManagerError("这个驱动连接已经不在了。", "CDP_CLIENT_NOT_CONNECTED");
    }

    if (isAgentDrivenCdpClient(client)) {
      await this.writeAgentControlNotice({ profileId: profile.id, profileName: profile.name }, client, "user_disconnect").catch((error) => {
        console.warn("[profilepilot] 写入 Agent 控制权 notice 失败：", error);
      });
    }
    await this.terminateCdpClient(pid);
    await this.removeAgentBrowserSessionFiles(client).catch(() => undefined);
  }

  private async removeAgentBrowserSessionFiles(client: CdpClientInfo): Promise<void> {
    const session = safeAgentBrowserSessionName(client.session);
    if (!session) {
      return;
    }
    this.releaseAgentBrowserProfileLeases(session);
    clearAgentBrowserControlWaitStateSync(session, undefined, os.homedir());
    const agentBrowserDir = path.join(os.homedir(), ".agent-browser");
    const pidPath = path.join(agentBrowserDir, `${session}.pid`);
    const sockPath = path.join(agentBrowserDir, `${session}.sock`);
    const pidText = await fs.readFile(pidPath, "utf8").catch(() => "");
    if (pidText.trim() && pidText.trim() !== String(client.pid)) {
      return;
    }
    await Promise.all([
      fs.rm(pidPath, { force: true }).catch(() => undefined),
      fs.rm(sockPath, { force: true }).catch(() => undefined),
      ...agentBrowserSessionActivityPaths(os.homedir(), session).map((filePath) =>
        fs.rm(filePath, { force: true }).catch(() => undefined)
      )
    ]);
  }

  private async writeAgentControlNotice(
    target: { profileId: string; profileName: string },
    client: CdpClientInfo,
    reason: AgentControlNoticeReason,
    at = new Date().toISOString(),
    handoffState?: AgentControlNotice["handoffState"]
  ): Promise<void> {
    const paths = agentControlNoticePaths(os.homedir(), client.session, client.pid);
    let controlVersion = 1;
    for (const filePath of paths) {
      try {
        const current = JSON.parse(await fs.readFile(filePath, "utf8")) as Partial<AgentControlNotice>;
        if (Number.isSafeInteger(current.controlVersion) && Number(current.controlVersion) >= controlVersion) {
          controlVersion = Number(current.controlVersion) + 1;
        }
      } catch {
        // First control transition for this Session/path.
      }
    }
    const notice = makeAgentControlNotice(target, client, reason, at, { controlVersion, handoffState });
    await Promise.all(paths.map((filePath) => writeAgentControlNoticeFile(filePath, notice)));
  }

  async resumeAgentConnections(
    profileId: string,
    filter?: { session?: string; pids?: number[] }
  ): Promise<{ targetCount: number; successCount: number; failures: TakeoverAgentConnectionsResult["failures"] }> {
    const target = await this.resolveTakeoverTarget(profileId);
    const requestedSession = normalizeSessionFilter(filter?.session);
    const requestedPids = normalizePidFilter(filter?.pids);
    const clients = uniqueCdpClientsByPid(
      target.clients
        .filter(isAgentDrivenCdpClient)
        .filter((client) => !requestedSession || client.session === requestedSession)
        .filter((client) => !requestedPids || requestedPids.has(client.pid))
    );
    const failures: TakeoverAgentConnectionsResult["failures"] = [];
    let successCount = 0;
    const gatewaySessions = new Set<string>();

    for (const client of clients) {
      try {
        if (client.session && !gatewaySessions.has(client.session)) {
          await this.controlGatewaySession(client.session, "return");
          gatewaySessions.add(client.session);
        }
        // 先恢复排它绑定的常规续期，再发交还事件；这样等待方一醒来就不会落在无锁窗口。
        if (client.session) {
          this.setAgentBrowserProfileLeasesDelegated(client.session, false);
        }
        await this.writeAgentControlNotice(target, client, "user_return");
        successCount += 1;
      } catch (error) {
        if (client.session) {
          this.setAgentBrowserProfileLeasesDelegated(client.session, true);
          await this.controlGatewaySession(client.session, "takeover").catch(() => undefined);
        }
        failures.push({
          pid: client.pid,
          label: client.label,
          session: client.session,
          agent: client.agent || inferAgentNameForTakeover(client),
          error: errorMessage(error)
        });
      }
    }

    return { targetCount: clients.length, successCount, failures };
  }

  async completeAgentConnections(
    profileId: string,
    filter: { session: string; pids?: number[] }
  ): Promise<{ targetCount: number; successCount: number; failures: TakeoverAgentConnectionsResult["failures"] }> {
    const target = await this.resolveTakeoverTarget(profileId);
    const requestedSession = normalizeSessionFilter(filter.session);
    const requestedPids = normalizePidFilter(filter.pids);
    const clients = uniqueCdpClientsByPid(
      target.clients
        .filter(isManagedBrowserDriverClient)
        .filter((client) => Boolean(requestedSession) && client.session === requestedSession)
        .filter((client) => !requestedPids || requestedPids.has(client.pid))
    );
    const failures: TakeoverAgentConnectionsResult["failures"] = [];
    let successCount = 0;
    const gatewaySessions = new Set<string>();

    for (const client of clients) {
      try {
        const gatewayManaged = client.session && !gatewaySessions.has(client.session)
          ? await this.isGatewaySessionManaged(client.session)
          : false;
        if (client.session && gatewayManaged) {
          await this.writeAgentControlNotice(target, client, "agent_complete", new Date().toISOString(), "requested");
          await this.controlGatewaySession(client.session, "complete");
          if (await this.isGatewaySessionManaged(client.session)) {
            // 兼容仍持有 Chrome pipe、暂时不能热升级的旧 Gateway。
            await this.controlGatewaySession(client.session, "stop");
          }
          gatewaySessions.add(client.session);
        }
        // 任务完成是终态。Gateway 已先撤销连接；随后结束 daemon、释放租约并清除
        // 活动/等待/控制文件，避免“CDP 已关闭但 Profile 仍被旧 Session 占用”。
        await this.retireCompletedAgentBrowserClient(client);
        successCount += 1;
      } catch (error) {
        failures.push({
          pid: client.pid,
          label: client.label,
          session: client.session,
          agent: client.agent || inferAgentNameForTakeover(client),
          error: errorMessage(error)
        });
      }
    }

    return { targetCount: clients.length, successCount, failures };
  }

  private async retireCompletedAgentBrowserClient(client: CdpClientInfo): Promise<void> {
    let terminationError: unknown;
    try {
      await this.terminateCdpClient(client.pid);
    } catch (error) {
      terminationError = error;
    }

    const session = safeAgentBrowserSessionName(client.session);
    if (session) {
      // Gateway 已停止该 Session，因此即使 daemon 退出异常，也必须先释放 Profile，
      // 不能让不可恢复的进程残留继续占满候选池。
      this.releaseAgentBrowserProfileLeases(session);
      clearAgentBrowserControlWaitStateSync(session, undefined, os.homedir());
      clearAgentBrowserCommandStateSync(session, undefined, os.homedir());
      clearBrowserGatewayDaemonIdentity(session, os.homedir());
      await this.removeAgentBrowserSessionFiles(client).catch(() => undefined);
    }
    await Promise.all(
      agentControlNoticePaths(os.homedir(), client.session, client.pid).map((filePath) =>
        fs.rm(filePath, { force: true }).catch(() => undefined)
      )
    );

    if (terminationError) {
      throw terminationError;
    }
  }

  async takeoverAgentConnections(
    profileId: string,
    filter?: string | TakeoverAgentConnectionsOptions
  ): Promise<TakeoverAgentConnectionsResult> {
    const target = await this.resolveTakeoverTarget(profileId);
    const requestedSession = normalizeSessionFilter(typeof filter === "string" ? filter : filter?.session);
    const requestedPids = typeof filter === "string" ? null : normalizePidFilter(filter?.pids);
    const reason = typeof filter === "string" ? "user_takeover" : normalizeAgentControlNoticeReason(filter?.reason) || "user_takeover";
    const clients = uniqueCdpClientsByPid(
      target.clients
        .filter(isAgentDrivenCdpClient)
        .filter((client) => !requestedSession || client.session === requestedSession)
        .filter((client) => !requestedPids || requestedPids.has(client.pid))
    );
    const takeovers: AgentTakeoverEvent[] = [];
    const failures: TakeoverAgentConnectionsResult["failures"] = [];
    const gatewaySessions = new Set<string>();

    for (const client of clients) {
      try {
        const at = new Date().toISOString();
        // 接管分两阶段：requested 立即封锁新命令；当前命令退出后才写 quiesced 并开放用户输入。
        const cooperativeTakeover = reason === "user_takeover";
        await this.writeAgentControlNotice(
          target,
          client,
          reason,
          at,
          cooperativeTakeover ? "requested" : "quiesced"
        );
        if (client.session && !gatewaySessions.has(client.session)) {
          await this.controlGatewaySession(
            client.session,
            reason === "user_takeover" ? "takeover" : "stop"
          );
          gatewaySessions.add(client.session);
        }
        if (shouldTerminateAgentControlReason(reason)) {
          await this.terminateCdpClient(client.pid);
          await this.removeAgentBrowserSessionFiles(client).catch(() => undefined);
        } else if (cooperativeTakeover) {
          const settled = client.session
            ? await this.waitForAgentBrowserCommandSettled(client.session)
            : true;
          if (!settled) {
            throw new Error("当前 agent-browser 命令尚未结束；浏览器仍保持锁定，请稍后重试接管或结束任务。");
          }
          if (client.session) {
            // 临时接管仍保留原 Session 的 Profile 排它绑定，防止其他 Session 趁机进入。
            this.setAgentBrowserProfileLeasesDelegated(client.session, true);
          }
          await this.writeAgentControlNotice(target, client, reason, at, "quiesced");
        }
        const takeover: AgentTakeoverEvent = {
          profileId: target.profileId,
          profileName: target.profileName,
          session: client.session || requestedSession,
          sessionTitle: client.title,
          agent: client.agent || inferAgentNameForTakeover(client),
          at
        };
        await this.recordTakeoverEvent(takeover);
        this.events.onAgentTakeover?.(takeover);
        takeovers.push(takeover);
      } catch (error) {
        failures.push({
          pid: client.pid,
          label: client.label,
          session: client.session,
          agent: client.agent || inferAgentNameForTakeover(client),
          error: errorMessage(error)
        });
      }
    }

    return {
      profileId: target.profileId,
      profileName: target.profileName,
      session: requestedSession,
      targetCount: clients.length,
      successCount: takeovers.length,
      failureCount: failures.length,
      allStopped: clients.length > 0 && failures.length === 0,
      takeovers,
      failures
    };
  }

  private async controlGatewaySession(
    sessionId: string,
    command: "takeover" | "complete" | "return" | "stop"
  ): Promise<boolean> {
    try {
      await requestBrowserGateway(
        { action: "control", sessionId, command },
        { timeoutMs: GATEWAY_SESSION_CONTROL_TIMEOUT_MS }
      );
      return true;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "GATEWAY_PROFILE_NOT_FOUND") return false;
      if (command === "takeover" && code === "AGENT_COMMAND_BUSY") {
        // Older Gateway daemons wait for a busy CDP command, then reject the
        // takeover. They cannot be hot-restarted while they still own Chrome's
        // debugging pipe, so end that Gateway Session as a compatibility
        // fallback. The browser stays open and a later Agent command can
        // acquire a fresh session through the same logical port.
        await requestBrowserGateway(
          { action: "control", sessionId, command: "stop" },
          { timeoutMs: GATEWAY_SESSION_CONTROL_TIMEOUT_MS }
        );
        return true;
      }
      if (!persistedGatewayOwnsSession(sessionId)) return false;
      throw error;
    }
  }

  private async isGatewaySessionManaged(sessionId: string): Promise<boolean> {
    try {
      const response = await requestBrowserGateway({ action: "status" }, { timeoutMs: 800 });
      return gatewayProfilesFromResponse(response).some((profile) => profile.ownerSessionId === sessionId);
    } catch (error) {
      if (!persistedGatewayOwnsSession(sessionId)) return false;
      throw error;
    }
  }

  async setAgentOverlayEnabled(enabled: boolean): Promise<void> {
    await this.updateRegistry((registry) => {
      registry.agentOverlayEnabled = Boolean(enabled);
    });
    if (!enabled) {
      this.agentOverlayManager.sync({ enabled: false, ports: [] });
    }
  }

  async disposeAgentOverlay(): Promise<void> {
    await this.runtimeMaintenance.dispose();
  }

  async getTakeoverHistory(): Promise<AgentTakeoverEvent[]> {
    const registry = await this.loadRegistry();
    return [...(registry.takeoverHistory || [])].reverse();
  }

  private revealAgentOverlayProfile(request: AgentOverlayRevealRequest): void {
    this.events.onAgentOverlayReveal?.({
      profileId: request.profileId,
      profileName: request.profileName,
      at: new Date().toISOString()
    });
  }

  private async activateAgentOverlayTarget(publicPort: number): Promise<void> {
    await requestBrowserGateway({ action: "activate-agent-target", publicPort }, { timeoutMs: 3_000 });
  }

  private async stopAgentOverlaySession(request: AgentOverlayStopRequest): Promise<void> {
    const pids = request.stopAll ? undefined : (request.pids?.length ? request.pids : [request.pid]);
    const result = await this.takeoverAgentConnections(request.profileId, {
      session: request.session,
      pids,
      reason: request.reason
    });
    if (result.successCount > 0 && result.allStopped) {
      return;
    }
    if (result.successCount > 0) {
      throw new ProfileManagerError(
        takeoverFailureMessage(result),
        "CDP_CLIENT_DISCONNECT_FAILED"
      );
    }
    const requestedClient = result.failures.find((failure) => failure.pid === request.pid);
    if (requestedClient) {
      throw new ProfileManagerError(requestedClient.error, "CDP_CLIENT_DISCONNECT_FAILED");
    }
    throw new ProfileManagerError("这个驱动连接已经不在了。", "CDP_CLIENT_NOT_CONNECTED");
  }

  private async resumeAgentOverlaySession(request: AgentOverlayResumeRequest): Promise<void> {
    const pids = request.resumeAll ? undefined : (request.pids?.length ? request.pids : [request.pid]);
    const result = await this.resumeAgentConnections(request.profileId, {
      session: request.session,
      pids
    });
    if (result.targetCount > 0 && result.successCount === result.targetCount) {
      return;
    }
    if (result.successCount > 0) {
      throw new ProfileManagerError(
        `已交还 ${result.successCount}/${result.targetCount} 条 Agent 会话，其余会话通知失败。`,
        "CDP_CLIENT_DISCONNECT_FAILED"
      );
    }
    const requestedClient = result.failures.find((failure) => failure.pid === request.pid);
    if (requestedClient) {
      throw new ProfileManagerError(requestedClient.error, "CDP_CLIENT_DISCONNECT_FAILED");
    }
    throw new ProfileManagerError("原 Agent 驱动连接已经不在了。", "CDP_CLIENT_NOT_CONNECTED");
  }

  private async completeAgentOverlaySession(request: AgentOverlayCompleteRequest): Promise<void> {
    const result = await this.completeAgentConnections(request.profileId, {
      session: request.session,
      pids: request.pids?.length ? request.pids : [request.pid]
    });
    if (result.targetCount > 0 && result.successCount === result.targetCount) {
      return;
    }
    const requestedClient = result.failures.find((failure) => failure.pid === request.pid);
    if (requestedClient) {
      throw new ProfileManagerError(requestedClient.error, "CDP_CLIENT_DISCONNECT_FAILED");
    }
    throw new ProfileManagerError("已完成任务的 agent-browser Session 已经关闭。", "CDP_CLIENT_NOT_CONNECTED");
  }

  private async recordTakeoverEvent(event: AgentTakeoverEvent): Promise<void> {
    await this.updateRegistry((registry) => {
      registry.takeoverHistory = normalizeTakeoverHistory([...(registry.takeoverHistory || []), event]);
    });
  }

  private async waitUntilPidGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (isProcessGoneError(error)) {
          return true;
        }
      }
      await sleep(150);
    }
    return false;
  }

  // 发起一次优雅关闭请求。macOS 上的系统 Chrome 优先用 AppleScript `quit`
  //（等同 ⌘Q 的干净退出），失败再退回 SIGTERM；其它情况直接发 SIGTERM。
  private async requestGracefulClose(profile: PublicProfile): Promise<void> {
    if (profile.source === "native" && process.platform === "darwin") {
      try {
        const appName = process.env.CHROME_APP_NAME || "Google Chrome";
        await execFileAsync("osascript", ["-e", `tell application "${appName}" to quit`], { timeout: 4000 });
        return;
      } catch {
        // AppleScript 退出失败或超时，退回信号方式。
      }
    }
    if (process.platform === "win32") {
      const requested = await requestWindowsProcessClose(profile.pids);
      if (requested) {
        return;
      }
    }
    this.signalPids(profile.pids, "SIGTERM");
  }

  // Chrome 进程从进程表消失，不代表文件锁已释放、Cookies WAL 已合并完成。
  // 关闭后稍作等待再返回，避免随后的重新启动读到尚未落盘的半成品状态。
  private async settleAfterClose(): Promise<void> {
    await sleep(900);
  }

  private async finalizeClosedProfile(profile: PublicProfile): Promise<void> {
    if (profile.cdpPort !== null) {
      for (const client of profile.cdpClients) {
        if (client.session && client.label.toLowerCase().startsWith("agent-browser")) {
          this.releaseAgentBrowserProfileLease(profile.cdpPort, client.session);
        }
      }
    }
    await this.settleAfterClose();
  }

  private releaseAgentBrowserProfileLease(cdpPort: number, session: string): boolean {
    return releaseAgentBrowserProfileLeaseSync(cdpPort, session, os.homedir());
  }

  private releaseAgentBrowserProfileLeases(session: string): number[] {
    return releaseAgentBrowserProfileLeasesForSessionSync(session, os.homedir());
  }

  private setAgentBrowserProfileLeasesDelegated(session: string, delegated: boolean): number[] {
    return setAgentBrowserProfileLeasesDelegatedSync(session, delegated, os.homedir());
  }

  private waitForAgentBrowserCommandSettled(session: string): Promise<boolean> {
    return waitForAgentBrowserCommandSettled(session, os.homedir());
  }

  private async closeChromeBeforeNativeDelete(): Promise<void> {
    const state = await this.getState();
    for (const profile of state.profiles.filter((item) => item.running)) {
      await this.closeProfileIfRunning(profile.id);
    }

    for (const instance of state.externalInstances.filter((item) => item.browser.startsWith("Google Chrome"))) {
      await this.closeExternalInstance(instance.userDataDir).catch((error) => {
        if (error instanceof ProfileManagerError && error.code === "EXTERNAL_INSTANCE_NOT_RUNNING") {
          return;
        }
        throw error;
      });
    }

    if (process.platform === "darwin") {
      try {
        const appName = process.env.CHROME_APP_NAME || "Google Chrome";
        await execFileAsync("osascript", ["-e", `tell application "${appName}" to quit`], { timeout: 4000 });
      } catch {
        // 若 AppleScript 没有权限或超时，继续用进程信号兜底。
      }
    }
    if (process.platform === "win32") {
      await requestWindowsProcessClose(await getChromeProcessPids()).catch(() => false);
    }

    if (await this.waitUntilChromeStops(7000)) {
      await this.settleAfterClose();
      return;
    }

    const remainingPids = await getChromeProcessPids();
    if (remainingPids.length) {
      this.signalPids(remainingPids, "SIGTERM");
    }
    if (await this.waitUntilChromeStops(4000)) {
      await this.settleAfterClose();
      return;
    }

    const stuckPids = await getChromeProcessPids();
    if (stuckPids.length) {
      this.signalPids(stuckPids, "SIGKILL");
    }
    if (!(await this.waitUntilChromeStops(1500))) {
      throw new ProfileManagerError("无法结束正在运行的 Chrome，请手动关闭后重试。", "CHROME_CLOSE_FAILED");
    }
    await this.settleAfterClose();
  }

  private async waitUntilChromeStops(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await isChromeRunning())) {
        return true;
      }
      await sleep(250);
    }

    return !(await isChromeRunning());
  }

  private async captureProfileRestartPlan(profile: PublicProfile): Promise<ProfileRestartPlan> {
    const urls = profile.cdpPort ? await snapshotRestorableTabUrls(profile.cdpPort).catch(() => []) : [];
    return {
      profileId: profile.id,
      profileName: profile.name,
      cdpPort: profile.cdpPort,
      urls
    };
  }

  private async closeProfileIfRunning(profileId: string): Promise<void> {
    const profile = await this.getPublicProfile(profileId);
    if (!profile.running || !profile.pids.length) {
      return;
    }

    await this.closeProfile(profileId);
  }

  private async restoreProfileFromRestartPlan(plan: ProfileRestartPlan, extraUrls: string[] = []): Promise<number> {
    await this.recoverAccountSyncArtifactsBeforeLaunch(plan.profileId);
    this.acquireLaunchLock(plan.profileId);
    try {
      const urls = appendUniqueExtraUrls(plan.urls, extraUrls);
      const ref = parseProfileId(plan.profileId);

      if (ref.source === "native") {
        if (urls.length) {
          await this.launchNativeProfileWithUrls(ref.dirName, urls);
        } else {
          await this.launchNativeProfile(ref.dirName);
        }
        return plan.urls.length;
      }

      if (urls.length) {
        await this.launchIsolatedProfileWithUrls(this.requireIsolatedId(ref), urls, {
          cdpPort: plan.cdpPort,
          forceCdp: Boolean(plan.cdpPort)
        });
      } else if (plan.cdpPort) {
        await this.launchIsolatedProfileWithCdp(this.requireIsolatedId(ref), plan.cdpPort);
      } else {
        await this.launchIsolatedProfile(this.requireIsolatedId(ref));
      }
      return plan.urls.length;
    } finally {
      this.inFlightLaunches.delete(plan.profileId);
    }
  }

  async focusProfile(profileId: string): Promise<void> {
    assertDisposableE2eProfile(profileId);
    const cachedProfile = this.getCachedProfileForFocus(profileId);
    let profile = cachedProfile || await this.getPublicProfile(profileId);
    if (!profile.running || !profile.pids.length) {
      throw new ProfileManagerError("这个 Profile 当前未运行。", "PROFILE_NOT_RUNNING");
    }

    if (await this.tryFocusPublicProfile(profile)) {
      return;
    }

    // 缓存里的 PID 可能刚好在点击前失效。快速激活失败时重新扫描一次，
    // 保留原有的进程校验和异常恢复能力，再用最新信息重试。
    if (cachedProfile) {
      profile = await this.getPublicProfile(profileId);
      if (!profile.running || !profile.pids.length) {
        throw new ProfileManagerError("这个 Profile 当前未运行。", "PROFILE_NOT_RUNNING");
      }
      if (await this.tryFocusPublicProfile(profile)) {
        return;
      }
    }

    // CDP 和原生激活仍未确认目标进程在前台时，向同一 user-data-dir / profile-directory
    // 再发一次启动命令，由 Chrome 单例通道转交给现有实例处理，并继续验证前台进程。
    if (await this.focusViaChromeSingleton(profile)) {
      return;
    }

    // 静默激活和单例握手都试过了，走到这里说明确认不了前台，直接报错给出指引。
    if (profile.source === "native") {
      throw new ProfileManagerError(
        process.platform === "win32"
          ? "Windows 没有把这个系统 Chrome Profile 精确显示到最前面。请先点击一次目标 Chrome 窗口，或关闭其它 Chrome 实例后重试。"
          : "macOS 没有把这个系统 Chrome Profile 精确显示到最前面。多个 Google Chrome.app 实例同时运行时，系统的应用级激活可能会落到其它 Profile；请给 ProfilePilot 授予“辅助功能”权限，或先关闭其它 Chrome 实例后重试。",
        "FOCUS_PROFILE_UNCONFIRMED"
      );
    }

    throw new ProfileManagerError(
      process.platform === "win32"
        ? "Windows 没有把这个独立 Profile 精确显示到最前面。若同时开了多个 Chrome 实例，请先用 CDP 启动这个 Profile 后重试。"
        : "macOS 没有把这个独立 Profile 精确显示到最前面。若同一个 Google Chrome.app 同时开了多个实例，请先用 CDP 启动这个 Profile，或给 ProfilePilot 授予“辅助功能”权限后重试。",
      "FOCUS_PROFILE_UNCONFIRMED"
    );
  }

  private async tryFocusPublicProfile(profile: PublicProfile): Promise<boolean> {
    if (profile.cdpPort) {
      await bringCdpPageToFront(profile.cdpPort).catch(() => false);
    }

    // CDP 返回成功不代表 Windows 已切到目标进程；先只读前台 PID，已到前台就结束，
    // 无需再次激活窗口。没有 CDP 时也能跳过已在前台的实例。
    if (process.platform === "win32") {
      const foregroundPid = await windowsForegroundProcessId();
      if (foregroundPid !== null && profile.pids.includes(foregroundPid)) {
        return true;
      }
    }

    // Windows helper 激活后会等待并验证前台 PID。macOS 保留原有的独立确认。
    const raisedQuietly = await focusProfileWindow(profile.pids).catch(() => false);
    return raisedQuietly && (
      process.platform === "win32" || await isAnyMacProcessFrontmost(profile.pids)
    );
  }

  // 单例握手置前：向目标实例的 user-data-dir（隔离 Profile）或 profile-directory（系统 Profile）
  // 再发一次启动命令。新进程发现单例已存在，把参数转交给运行中的实例后退出；实例随即自我激活。
  // 副作用：实例会把握手当一次新启动——已有窗口时在窗口里多开一个新标签页（NTP）。
  // 对带 CDP 的实例：握手前记下已有页面，握手后把新冒出来的空白标签关掉，恢复用户原来的标签；
  // 原本没有窗口时新开的窗口正是我们要的，不清理。无 CDP 的实例（系统 Profile）无法清理，
  // 好在上层已先试过无副作用的系统级激活，只有多实例互切失败时才落到这里。
  // 返回是否确认目标实例已到前台。
  private async focusViaChromeSingleton(profile: PublicProfile): Promise<boolean> {
    if (process.platform !== "darwin" && process.platform !== "win32") {
      return false;
    }
    const command = resolveBrowserExecutable(normalizeBrowserKind(profile.browserKind));
    if (!command) {
      return false;
    }

    const knownPageIds = profile.cdpPort ? await snapshotPageTargetIds(profile.cdpPort) : null;

    const args =
      profile.source === "isolated"
        ? [`--user-data-dir=${profile.path}`, "--no-first-run"]
        : profile.source === "isolated-sub"
          ? [`--user-data-dir=${profile.userDataDir}`, `--profile-directory=${profile.dirName}`, "--no-first-run"]
          : [`--profile-directory=${profile.dirName}`, "--no-first-run"];
    launchDetached(command, args);

    const deadline = Date.now() + 2500;
    let confirmed = false;
    while (Date.now() < deadline) {
      if (await isAnyMacProcessFrontmost(profile.pids)) {
        confirmed = true;
        break;
      }
      await sleep(250);
    }

    if (profile.cdpPort && knownPageIds && knownPageIds.size > 0) {
      await closeFreshBlankPagesOverCdp(profile.cdpPort, knownPageIds).catch(() => undefined);
    }

    return confirmed;
  }

  async isProfileFrontmost(profileId: string): Promise<boolean> {
    const profile = this.getCachedProfileForFocus(profileId) || await this.getPublicProfile(profileId);
    if (!profile.running || !profile.pids.length) {
      return false;
    }

    return isAnyMacProcessFrontmost(profile.pids);
  }

  async focusExternalInstance(userDataDir: string): Promise<void> {
    const instance = await this.locateExternalInstance(userDataDir);
    if (!instance) {
      throw new ProfileManagerError("这个外部实例已不在运行。", "EXTERNAL_INSTANCE_NOT_RUNNING");
    }

    await focusProfileWindow([instance.pid]);
  }

  async closeExternalInstance(userDataDir: string): Promise<void> {
    const instance = await this.locateExternalInstance(userDataDir);
    if (!instance) {
      throw new ProfileManagerError("这个外部实例已不在运行。", "EXTERNAL_INSTANCE_NOT_RUNNING");
    }

    if (process.platform === "win32") {
      await requestWindowsProcessClose([instance.pid]);
    } else {
      this.signalPids([instance.pid], "SIGTERM");
    }
    if (await this.waitUntilExternalStops(userDataDir, 1800)) {
      return;
    }

    // 优雅关闭超时，强制结束。
    const still = await this.locateExternalInstance(userDataDir);
    if (still) {
      this.signalPids([still.pid], "SIGKILL");
      await this.waitUntilExternalStops(userDataDir, 1200);
    }
  }

  private async waitUntilExternalStops(userDataDir: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await this.locateExternalInstance(userDataDir))) {
        return true;
      }
      await sleep(200);
    }
    return false;
  }

  // 操作前重新扫描，按 user-data-dir 拿最新 PID，避免界面里的旧 PID 误伤无关进程。
  private async locateExternalInstance(userDataDir: string): Promise<ExternalChromeInstance | null> {
    const registry = await this.loadRegistry();
    const isolatedPaths = registry.profiles.map((profile) => this.isolatedProfilePath(profile));
    const instances = await findExternalChromeInstances([...isolatedPaths, nativeChromeUserDataDir(), this.dataDir]);
    return instances.find((instance) => instance.userDataDir === userDataDir) || null;
  }

  private async resolveTakeoverTarget(profileId: string): Promise<TakeoverTarget> {
    if (profileId.startsWith("local-app:")) {
      const status = await requestBrowserGateway({ action: "status" });
      const profile = gatewayProfilesFromResponse(status).find(item => item.profileId === profileId);
      const control = profile && gatewayControlsByPort(status).get(Number(profile.publicPort));
      if (!profile || !control) throw new ProfileManagerError("Electron Agent 连接已断开。", "CDP_CLIENT_NOT_CONNECTED");
      const client = gatewayControlClient(control);
      return { profileId, profileName: String(profile.profileName), clients: client ? [client] : [] };
    }
    const externalUserDataDir = externalUserDataDirFromProfileId(profileId);
    if (externalUserDataDir) {
      const instance = await this.locateExternalInstance(externalUserDataDir);
      if (!instance || instance.cdpPort === null) {
        throw new ProfileManagerError("这个外部实例已经不在了。", "EXTERNAL_INSTANCE_NOT_FOUND");
      }
      const cdpClientsByPort = await getCdpClientsByPort([instance.cdpPort]);
      return {
        profileId: makeExternalProfileId(instance.userDataDir),
        profileName: instance.label,
        clients: filterCdpDriverClients(
          cdpClientsByPort.get(instance.cdpPort) || [],
          [instance.pid],
          new Set(app.getAppMetrics().map((metric) => metric.pid))
        )
      };
    }

    const profile = await this.getPublicProfile(profileId);
    return {
      profileId: profile.id,
      profileName: profile.name,
      clients: profile.gatewayControl?.sessionStatus === "active"
        ? mergeGatewayControlClient(profile.cdpClients, profile.gatewayControl)
        : profile.cdpClients
    };
  }

  async openProfileFolder(profileId: string): Promise<void> {
    const ref = parseProfileId(profileId);
    const profilePath = await this.pathForRef(ref);
    await fs.mkdir(profilePath, { recursive: true });

    const error = await shell.openPath(profilePath);
    if (error) {
      throw new ProfileManagerError(`打开目录失败：${error}`, "OPEN_FOLDER_FAILED");
    }
  }

  async openProfileExtensionsPage(profileId: string): Promise<void> {
    await this.launchProfileWithUrls(profileId, ["chrome://extensions/"]);
  }

  async openPath(targetPathInput: string): Promise<void> {
    const targetPath = String(targetPathInput || "").trim();
    if (!targetPath) {
      throw new ProfileManagerError("没有可打开的路径。", "INVALID_PATH");
    }

    // 渲染层传入的路径不可信：限制只能打开用户目录或本工具数据目录内的路径，
    // 防止被构造成打开系统任意位置。
    const resolved = path.resolve(targetPath);
    const allowedRoots = [path.resolve(os.homedir()), path.resolve(this.dataDir)];
    const allowed = allowedRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
    if (!allowed) {
      throw new ProfileManagerError("只允许打开用户目录内的路径。", "PATH_NOT_ALLOWED");
    }

    if (!(await exists(resolved))) {
      throw new ProfileManagerError(`路径不存在：${resolved}`, "PATH_NOT_FOUND");
    }

    const error = await shell.openPath(resolved);
    if (error) {
      throw new ProfileManagerError(`打开路径失败：${error}`, "OPEN_PATH_FAILED");
    }
  }

  async deleteProfile(profileId: string, options: DeleteProfileOptions = {}): Promise<DeleteProfileResult> {
    assertDisposableE2eProfile(profileId);
    if (this.inFlightDeletions.has(profileId)) {
      throw new ProfileManagerError("这个 Profile 正在删除中，请稍候。", "PROFILE_DELETE_IN_FLIGHT");
    }
    this.inFlightDeletions.add(profileId);
    try {
      const ref = parseProfileId(profileId);
      if (ref.source === "native") {
        return await this.deleteNativeProfile(ref.dirName, options);
      }
      if (ref.source === "isolated-sub") {
        return await this.deleteIsolatedSubProfile(ref.parentId, ref.dirName);
      }
      return await this.deleteIsolatedProfile(this.requireIsolatedId(ref));
    } finally {
      this.inFlightDeletions.delete(profileId);
    }
  }

  async scanProfileExtensions(profileId: string): Promise<ExtensionScanResult> {
    const profile = await this.getPublicProfile(profileId);
    const profileDataPath = await this.resolveChromeProfileDataPath(profile);
    const extensions = await scanProfileExtensions(profileDataPath);

    return {
      profileId: profile.id,
      profileName: profile.name,
      profilePath: profileDataPath,
      extensions
    };
  }

  async inspectAccountSyncDiff(
    request: AccountSyncRequest,
    executionOptions: AccountSyncExecutionOptions = {}
  ): Promise<AccountSyncDiffResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步。", "INVALID_ACCOUNT_SYNC_PROFILES");
    }

    const state = await this.getState();
    const sourceProfile = state.profiles.find((profile) => profile.id === sourceProfileId);
    const targetProfile = state.profiles.find((profile) => profile.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }
    const allowCrossDataDir = Boolean(
      executionOptions.allowWindowsCrossDataDir ||
      (sourceProfile.source === "isolated" && targetProfile.source === "isolated") ||
      (sourceProfile.source === "native" && targetProfile.source === "isolated" && (await this.canExportExtensionCookies(sourceProfile.id)))
    );
    assertWindowsAccountSyncSupported(
      process.platform,
      sourceProfile,
      targetProfile,
      allowCrossDataDir
    );

    const sourceLocation = await this.resolveAccountSyncLocation(sourceProfile, false);
    const targetLocation = await this.resolveAccountSyncLocation(targetProfile, false);
    const accountSyncRecord =
      request.onlyChanged !== false
        ? state.accountSyncRecords.find((record) => record.sourceProfileId === sourceProfileId && record.targetProfileId === targetProfileId) ||
          null
        : null;
    const fileItems = await Promise.all(
      accountSyncCopySpecs().map((spec) => inspectAccountSyncPathDiff(sourceLocation, targetLocation, spec))
    );
    const preferenceItems = await Promise.all([inspectAccountLocalStateDiff(sourceLocation, targetLocation)]);
    const items = accountSyncRecord
      ? await applyAccountSyncRecordBaseline([...fileItems, ...preferenceItems], sourceLocation, accountSyncRecord)
      : [...fileItems, ...preferenceItems];

    return {
      sourceProfileId,
      targetProfileId,
      items,
      summary: summarizeAccountSyncDiff(items)
    };
  }

  async inspectExtensionMigrationDiff(request: ExtensionMigrationRequest): Promise<ExtensionMigrationDiffResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    const includeData = Boolean(request.includeData);
    const openInstallPages = Boolean(request.openInstallPages);
    const requestedExtensionIds = uniqueStrings(request.extensionIds || []).filter(isLikelyExtensionId);

    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行插件同步。", "INVALID_MIGRATION_PROFILES");
    }

    const state = await this.getState();
    const sourceProfile = state.profiles.find((profile) => profile.id === sourceProfileId);
    const targetProfile = state.profiles.find((profile) => profile.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }

    const sourceProfileDataPath = await this.resolveChromeProfileDataPath(sourceProfile);
    const targetProfileDataPath = await this.resolveChromeProfileDataPath(targetProfile);
    const [sourceScan, targetScan] = await Promise.all([
      this.scanProfileExtensions(sourceProfileId),
      this.scanProfileExtensions(targetProfileId)
    ]);
    const selectedExtensions = (requestedExtensionIds.length
      ? requestedExtensionIds
          .map((id) => sourceScan.extensions.find((extension) => extension.id === id))
          .filter(Boolean)
      : sourceScan.extensions) as ProfileExtensionInfo[];
    const targetById = new Map(targetScan.extensions.map((extension) => [extension.id, extension]));
    const items: ExtensionMigrationDiffItem[] = [];
    for (const extension of selectedExtensions) {
      const targetExtension = targetById.get(extension.id) || null;
      const dataChanged = includeData
        ? await extensionDataDiffers(sourceProfileDataPath, targetProfileDataPath, extension)
        : false;
      items.push(
        inspectExtensionMigrationItem(
          extension,
          targetExtension,
          targetProfile,
          dataChanged,
          openInstallPages
        )
      );
    }

    const selectedIds = new Set(selectedExtensions.map((extension) => extension.id));
    const targetOnlyItems = targetScan.extensions
      .filter((extension) => !selectedIds.has(extension.id))
      .map((extension) => ({
        id: extension.id,
        name: extension.name,
        version: extension.version
      }));

    return {
      sourceProfileId,
      targetProfileId,
      includeData,
      items,
      targetOnlyItems,
      summary: summarizeExtensionMigrationDiff(items, targetOnlyItems.length)
    };
  }

  async migrateExtensions(
    request: ExtensionMigrationRequest,
    onProgress?: (progress: OperationProgressUpdate) => void
  ): Promise<ExtensionMigrationResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    const extensionIds = uniqueStrings(request.extensionIds || []).filter(isLikelyExtensionId);
    const includeData = Boolean(request.includeData);
    const openInstallPages = Boolean(request.openInstallPages);
    const onlyChanged = request.onlyChanged !== false;
    const report = (message: string, step: string, stepIndex: number, stepCount = 6): void => {
      onProgress?.({ message, step, stepIndex, stepCount });
    };

    report("正在检查源 Profile 和目标 Profile…", "检查 Profile", 1);

    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行插件同步。", "INVALID_MIGRATION_PROFILES");
    }
    if (!extensionIds.length) {
      throw new ProfileManagerError("请至少选择一个要同步的插件。", "NO_EXTENSIONS_SELECTED");
    }

    const state = await this.getState();
    const sourceProfile = state.profiles.find((profile) => profile.id === sourceProfileId);
    const targetProfile = state.profiles.find((profile) => profile.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }
    if (targetProfile.running) {
      report(`正在记录并关闭目标 ${targetProfile.name}…`, "关闭目标", 2);
    }
    const targetRestartPlan = targetProfile.running ? await this.captureProfileRestartPlan(targetProfile) : null;
    const sourceRestartPlan =
      includeData && sourceProfile.running ? await this.captureProfileRestartPlan(sourceProfile) : null;
    if (targetProfile.running) {
      await this.closeProfileIfRunning(targetProfileId);
    }
    if (includeData && sourceProfile.running) {
      report(`正在记录并关闭源 ${sourceProfile.name} 以读取插件数据…`, "关闭源", 2);
      await this.closeProfileIfRunning(sourceProfileId);
    }

    report("正在扫描源 Profile 的插件列表…", "扫描插件", 2);
    const scan = await this.scanProfileExtensions(sourceProfileId);
    const sourceProfileDataPath = await this.resolveChromeProfileDataPath(sourceProfile);
    const targetProfileDataPath = await this.resolveChromeProfileDataPath(targetProfile, true);
    const selectedExtensions = extensionIds
      .map((id) => scan.extensions.find((extension) => extension.id === id))
      .filter(Boolean) as ProfileExtensionInfo[];
    if (!selectedExtensions.length) {
      throw new ProfileManagerError("在源 Profile 里没有找到已选择的插件。", "EXTENSIONS_NOT_FOUND");
    }

    report(`已确认覆盖 ${targetProfile.name}，正在准备同步插件…`, "确认覆盖", 3);
    const migrationDiff = onlyChanged ? await this.inspectExtensionMigrationDiff(request) : null;
    const migrationDiffById = new Map((migrationDiff?.items || []).map((item) => [item.id, item]));
    const actionExtensionIds = new Set((migrationDiff?.items || []).filter(isExtensionMigrationActionItem).map((item) => item.id));
    const effectiveExtensions = onlyChanged
      ? selectedExtensions.filter((extension) => actionExtensionIds.has(extension.id))
      : selectedExtensions;
    const copiedExtensions: ExtensionMigrationCopiedExtension[] = [];
    const loadedLocalExtensions: ExtensionMigrationLoadedExtension[] = [];
    const dataCopies: ExtensionMigrationDataCopy[] = [];
    const skippedExtensions: ExtensionMigrationSkippedExtension[] = onlyChanged
      ? selectedExtensions
          .filter((extension) => !actionExtensionIds.has(extension.id))
          .map((extension) => ({
            id: extension.id,
            name: extension.name,
            reason: migrationDiffById.get(extension.id)?.reason || "目标已一致，本次无需同步"
          }))
      : [];
    const manualLoadExtensions: ExtensionMigrationManualLoadExtension[] = [];
    const webStoreInstallUrls: string[] = [];
    const now = new Date().toISOString();
    const extensionsForRegistry: StoredMigratedExtension[] = [];
    const canAutoLoadUnpacked = await canAutoLoadUnpackedExtensions();

    const recordManualLoadExtension = async (
      extension: ProfileExtensionInfo,
      reason = manualLoadExtensionReason(extension)
    ): Promise<void> => {
      await this.removeMigratedExtensionReference(targetProfile, extension.id);
      if (extension.path && !manualLoadExtensions.some((item) => item.id === extension.id)) {
        manualLoadExtensions.push({
          id: extension.id,
          name: extension.name,
          path: extension.path
        });
      }
      skippedExtensions.push({
        id: extension.id,
        name: extension.name,
        reason
      });
    };

    const registerLocalExtensionForRuntimeLoad = async (extension: ProfileExtensionInfo): Promise<boolean> => {
      if (!extension.path) {
        return false;
      }
      if (!(await exists(path.join(extension.path, "manifest.json")))) {
        skippedExtensions.push({
          id: extension.id,
          name: extension.name,
          reason: "源插件目录缺少 manifest.json，无法登记为运行时加载"
        });
        return false;
      }

      report(`正在登记本地插件运行时加载：${extension.name}`, "同步插件", 4);
      loadedLocalExtensions.push({
        id: extension.id,
        loadedId: extension.id,
        name: extension.name,
        version: extension.version,
        path: extension.path,
        via: "cdp_runtime"
      });
      extensionsForRegistry.push({
        id: makeStoredMigratedExtensionId(extension.id),
        sourceProfileId,
        sourceExtensionId: extension.id,
        name: extension.name,
        version: extension.version,
        path: extension.path,
        migratedAt: now,
        includeData
      });
      return true;
    };

    const persistExtensionInstall = async (extension: ProfileExtensionInfo): Promise<boolean> => {
      if (!extension.path) {
        return false;
      }
      if (!(await exists(path.join(extension.path, "manifest.json")))) {
        skippedExtensions.push({
          id: extension.id,
          name: extension.name,
          reason: "源插件目录缺少 manifest.json，无法写入持久安装记录"
        });
        return false;
      }

      if (await hasSecurePreferencesSuperMac(targetProfileDataPath)) {
        return false;
      }

      const installRecord = await readProtectedExtensionInstallRecord(sourceProfileDataPath, extension.id);
      if (!installRecord) {
        return false;
      }

      report(`正在写入插件持久安装记录：${extension.name}`, "同步插件", 4);
      let installedPath = extension.path;
      if (extension.fromWebStore || isProfileRelativeExtensionSetting(installRecord.setting)) {
        installedPath = await copyExtensionPackageToProfile(extension, sourceProfileDataPath, targetProfileDataPath);
      }

      const developerModeRecord = extension.fromWebStore ? null : await getProtectedDeveloperModeRecord(targetProfileDataPath);
      await removeExtensionReferencesFromProfilePreferences(targetProfileDataPath, extension.id);
      const wrote = await writeProtectedExtensionInstallRecord(targetProfileDataPath, extension.id, installRecord, developerModeRecord);
      if (!wrote) {
        return false;
      }
      await this.removeMigratedExtensionReference(targetProfile, extension.id);

      copiedExtensions.push({
        id: extension.id,
        name: extension.name,
        version: extension.version,
        path: installedPath,
        fromWebStore: extension.fromWebStore
      });
      await copyExtensionData(extension);
      return true;
    };

    // 复制插件的可同步数据（Local/Sync Extension Settings、IndexedDB 等）。
    // 商店重装后扩展 ID 与源一致，预先铺好数据目录，装完即可读到原配置。
    const copyExtensionData = async (extension: ProfileExtensionInfo): Promise<void> => {
      if (!includeData) {
        return;
      }
      for (const dataPath of extension.dataPaths) {
        report(`正在同步插件数据：${extension.name} · ${dataPath.label}`, "同步插件", 4);
        const copied = await copyExtensionDataPath(sourceProfileDataPath, targetProfileDataPath, dataPath.relativePath);
        if (copied) {
          dataCopies.push({
            id: extension.id,
            name: extension.name,
            relativePath: dataPath.relativePath
          });
        }
      }
    };

    try {
      for (const [index, extension] of effectiveExtensions.entries()) {
        report(`正在同步插件 ${index + 1}/${effectiveExtensions.length}：${extension.name}`, "同步插件", 4);
        const diffItem = migrationDiffById.get(extension.id) || null;
        if (onlyChanged && diffItem?.status === "same") {
          skippedExtensions.push({
            id: extension.id,
            name: extension.name,
            reason: "目标已一致，本次无需同步"
          });
          continue;
        }

        if (diffItem?.status === "manual_load_required") {
          await recordManualLoadExtension(extension);
          continue;
        }

        if (canPersistExtensionInstall(extension)) {
          if (await persistExtensionInstall(extension)) {
            continue;
          }
        }

        if (diffItem?.status === "needs_install_page") {
          if (extension.storeUrl) {
            webStoreInstallUrls.push(extension.storeUrl);
          }
          // 即便走商店安装，也先把配置数据铺好，避免装完是一个空配置的插件。
          await copyExtensionData(extension);
          skippedExtensions.push({
            id: extension.id,
            name: extension.name,
            reason: openInstallPages ? "需要在打开的安装页确认安装" : "需要打开安装页后手动确认安装"
          });
          continue;
        }

        if (canLoadLocalExtensionViaCdp(extension, targetProfile)) {
          await copyExtensionData(extension);
          await registerLocalExtensionForRuntimeLoad(extension);
          continue;
        }

        if (extension.path && !canAutoLoadUnpacked) {
          if (extension.fromWebStore && extension.storeUrl) {
            webStoreInstallUrls.push(extension.storeUrl);
            // 官方 Chrome 只能从商店重装，但配置数据仍可预先复制（ID 一致）。
            await copyExtensionData(extension);
            skippedExtensions.push({
              id: extension.id,
              name: extension.name,
              reason: openInstallPages ? "官方 Chrome 不支持静默挂载，已打开安装页确认安装" : "官方 Chrome 不支持静默挂载，需要打开安装页确认安装"
            });
          } else {
            await recordManualLoadExtension(extension);
          }
          continue;
        }

        if (extension.canCopyLocally && extension.path) {
          if (targetProfile.source !== "isolated") {
            if (extension.fromWebStore && extension.storeUrl) {
              webStoreInstallUrls.push(extension.storeUrl);
            }

            skippedExtensions.push({
              id: extension.id,
              name: extension.name,
              reason: extension.fromWebStore
                ? "商店插件静默挂载需要目标是工具独立 Profile"
                : "本地插件只能持久挂载到工具独立 Profile"
            });
          } else {
            const copiedPath = await this.copyLocalExtensionToIsolatedProfile(extension, targetProfile);
            copiedExtensions.push({
              id: extension.id,
              name: extension.name,
              version: extension.version,
              path: copiedPath,
              fromWebStore: extension.fromWebStore
            });
            extensionsForRegistry.push({
              id: makeStoredMigratedExtensionId(extension.id),
              sourceProfileId,
              sourceExtensionId: extension.id,
              name: extension.name,
              version: extension.version,
              path: copiedPath,
              migratedAt: now,
              includeData
            });
          }
        } else if (extension.fromWebStore && extension.storeUrl) {
          webStoreInstallUrls.push(extension.storeUrl);
          skippedExtensions.push({
            id: extension.id,
            name: extension.name,
            reason: "源 Profile 里没有找到可静默复制的插件目录"
          });
        } else if (!extension.fromWebStore) {
          skippedExtensions.push({
            id: extension.id,
            name: extension.name,
            reason: "没有找到可复制的插件目录"
          });
        }

        await copyExtensionData(extension);
      }

      if (extensionsForRegistry.length) {
        report(`正在写入 ${targetProfile.name} 的插件启动配置…`, "写入配置", 5);
        await this.mergeMigratedExtensions(targetProfile, extensionsForRegistry);
      }

      let openedInstallPages = false;
      let reopenedTarget = false;
      let reopenedSource = false;
      let restoredTargetTabs = 0;
      let restoredSourceTabs = 0;
      const manualLoadNeeded = skippedExtensions.some((extension) => isManualLoadSkipReason(extension.reason));
      const pagesToOpen = uniqueStrings([...webStoreInstallUrls, ...(manualLoadNeeded ? ["chrome://extensions/"] : [])]);
      const installPagesToOpen = openInstallPages ? pagesToOpen : [];
      if (targetRestartPlan) {
        report(
          installPagesToOpen.length
            ? `正在恢复 ${targetProfile.name} 的标签页并打开确认页面…`
            : `正在重新打开 ${targetProfile.name} 并恢复标签页…`,
          "完成",
          6
        );
        restoredTargetTabs = await this.restoreProfileFromRestartPlan(targetRestartPlan, installPagesToOpen);
        reopenedTarget = true;
        openedInstallPages = installPagesToOpen.length > 0;
      } else if (installPagesToOpen.length) {
        report(`正在打开 ${targetProfile.name} 需要确认的页面…`, "写入配置", 5);
        await this.launchProfileWithUrls(targetProfile.id, installPagesToOpen);
        reopenedTarget = true;
        openedInstallPages = true;
      }

      if (sourceRestartPlan) {
        report(`正在重新打开源 ${sourceProfile.name} 并恢复标签页…`, "完成", 6);
        restoredSourceTabs = await this.restoreProfileFromRestartPlan(sourceRestartPlan);
        reopenedSource = true;
      }

      report("正在刷新同步结果…", "完成", 6);
      return {
        sourceProfileId,
        targetProfileId,
        selectedCount: effectiveExtensions.length,
        copiedExtensions,
        loadedLocalExtensions,
        dataCopies,
        webStoreInstallUrls: uniqueStrings(webStoreInstallUrls),
        manualLoadExtensions,
        skippedExtensions,
        openedInstallPages,
        reopenedTarget,
        reopenedSource,
        restoredTargetTabs,
        restoredSourceTabs,
        state: await this.getState()
      };
    } catch (error) {
      try {
        await this.discardMigratedExtensions(targetProfile, extensionsForRegistry);
      } catch (rollbackError) {
        // 回滚失败不掩盖原始迁移错误，但记录下来，便于排查残留状态。
        console.error("[profilepilot] 插件迁移回滚失败：", rollbackError);
      }
      throw error;
    }
  }

  async deleteProfileExtension(profileIdInput: string, extensionIdInput: string): Promise<ExtensionDeleteResult> {
    const profileId = String(profileIdInput || "");
    const extensionId = String(extensionIdInput || "");
    if (!profileId || !isLikelyExtensionId(extensionId)) {
      throw new ProfileManagerError("请选择要删除的 Profile 和插件。", "INVALID_EXTENSION_DELETE_REQUEST");
    }

    const state = await this.getState();
    const profile = state.profiles.find((item) => item.id === profileId);
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    }
    if (profile.running) {
      throw new ProfileManagerError("删除插件前请先关闭这个 Profile，然后刷新列表。", "PROFILE_RUNNING");
    }

    const scan = await this.scanProfileExtensions(profileId);
    const extension = scan.extensions.find((item) => item.id === extensionId);
    if (!extension) {
      throw new ProfileManagerError("没有在这个 Profile 里找到要删除的插件。", "EXTENSION_NOT_FOUND");
    }

    const profileDataPath = await this.resolveChromeProfileDataPath(profile);
    const deletedPaths: string[] = [];

    for (const relativePath of extensionDeleteRelativePaths(extensionId)) {
      const targetPath = path.join(profileDataPath, normalizeSafeRelativePath(relativePath));
      if (await exists(targetPath)) {
        await fs.rm(targetPath, { recursive: true, force: true });
        deletedPaths.push(targetPath);
      }
    }

    if (profile.source === "isolated") {
      const migratedExtensionPath = path.join(profile.path, "Migrated Extensions", extensionId);
      if (await exists(migratedExtensionPath)) {
        await fs.rm(migratedExtensionPath, { recursive: true, force: true });
        deletedPaths.push(migratedExtensionPath);
      }
    }

    await removeExtensionReferencesFromProfilePreferences(profileDataPath, extensionId);
    await this.removeMigratedExtensionReference(profile, extensionId);

    return {
      profileId: profile.id,
      profileName: profile.name,
      extensionId,
      extensionName: extension.name,
      deletedPaths,
      scan: await this.scanProfileExtensions(profileId),
      state: await this.getState()
    };
  }

  async syncAccount(
    request: AccountSyncRequest,
    onProgress?: (progress: OperationProgressUpdate) => void,
    abortSignal?: AbortSignal,
    pauseSignal?: OperationPauseSignal,
    executionOptions: AccountSyncExecutionOptions = {}
  ): Promise<AccountSyncResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    const launchTarget = Boolean(request.launchTarget);
    const onlyChanged = request.onlyChanged !== false;
    const report = (message: string, step: string, stepIndex: number, stepCount = 6): void => {
      onProgress?.({ message, step, stepIndex, stepCount });
    };

    report("正在检查源 Profile 和目标 Profile…", "检查 Profile", 1);
    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);

    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步。", "INVALID_ACCOUNT_SYNC_PROFILES");
    }

    const state = await this.getState();
    const sourceProfile = state.profiles.find((profile) => profile.id === sourceProfileId);
    const targetProfile = state.profiles.find((profile) => profile.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }
    const reportLogin = needsLoginNotice(process.platform, sourceProfile, targetProfile);
    let unavailable = loginFailure("unavailable");
    const noteExportFailure = (error: unknown): void => {
      const code = isRecord(error) ? error.code : undefined;
      unavailable = loginFailure(code === "NATIVE_DISCONNECTED" || code === "NATIVE_BROWSER_NOT_CONNECTED"
        ? "disconnected" : "export_failed");
    };
    const exportedCookies = targetProfile.source === "isolated"
      ? await this.exportCookiesFromSourceProtocol(sourceProfile, reportLogin ? noteExportFailure : undefined)
      : null;
    // Same scope as the login notice (macOS system Chrome), so every skip is reported.
    const skipGoogle = Boolean(executionOptions.skipGoogleLogin) || request.includeGoogleLogin !== true;
    const filterGoogleProtocolCookies =
      reportLogin ||
      process.platform === "linux" ||
      (process.platform === "win32" && sourceProfile.source === "native" && targetProfile.source === "isolated") ||
      Boolean(executionOptions.skipGoogleLogin);
    const protocolCookies = exportedCookies && filterGoogleProtocolCookies && skipGoogle
      ? { ...exportedCookies, cookies: exportedCookies.cookies.filter((cookie) => !isGoogleLoginCookie(cookie)) }
      : exportedCookies;
    const googleSkipped = Boolean(protocolCookies && exportedCookies && protocolCookies.cookies.length < exportedCookies.cookies.length);
    const googleIncluded = Boolean(filterGoogleProtocolCookies && !skipGoogle && exportedCookies?.cookies.some((cookie) => isGoogleLoginCookie(cookie)));
    const noticeWithGoogle = (notice?: LoginNotice): LoginNotice | undefined =>
      !notice ? notice
        : googleSkipped ? googleLoginSkipped(notice, executionOptions.skipGoogleLogin ? "clone" : "sync")
          : googleIncluded ? googleLoginIncluded(notice) : notice;
    let loginNotice = reportLogin
      ? !protocolCookies ? unavailable
        : !protocolCookies.cookies.length ? loginFailure("empty") : loginProgress(false)
      : undefined;
    const allowCrossDataDir = Boolean(
      executionOptions.allowWindowsCrossDataDir ||
      (sourceProfile.source === "isolated" && targetProfile.source === "isolated") ||
      protocolCookies !== null
    );
    assertWindowsAccountSyncSupported(
      process.platform,
      sourceProfile,
      targetProfile,
      allowCrossDataDir
    );

    const isWindowsNativeProtocolSync =
      process.platform === "win32" && sourceProfile.source === "native" && protocolCookies !== null;
    const skipCookieFiles = Boolean(isWindowsNativeProtocolSync || (protocolCookies !== null && sourceProfile.running));
    const cookieRelativePaths = new Set<string>([
      "Cookies",
      "Cookies-journal",
      "Cookies-wal",
      path.join("Network", "Cookies"),
      path.join("Network", "Cookies-journal"),
      path.join("Network", "Cookies-wal")
    ]);

    const sourceLocation = await this.resolveAccountSyncLocation(sourceProfile, false);
    const accountDiff = await this.inspectAccountSyncDiff(request, {
      ...executionOptions,
      allowWindowsCrossDataDir: allowCrossDataDir
    });
    const accountDiffByPath = new Map(accountDiff.items.map((item) => [item.relativePath, item]));
    const hasDiskSourceItems = accountDiff.items.some((item) => item.status !== "source_missing");
    if (!hasDiskSourceItems && !protocolCookies) {
      throw new ProfileManagerError("源 Profile 里没有找到可同步的账号数据。", "ACCOUNT_SYNC_SOURCE_EMPTY");
    }

    const copySpecs = isWindowsNativeProtocolSync
      ? [...WINDOWS_NATIVE_AGENT_TEMPLATE_SPECS]
      : accountSyncCopySpecs();
    const localStateDiff = isWindowsNativeProtocolSync ? null : accountDiffByPath.get("Local State") || null;
    const shouldMergeLocalState = shouldApplyAccountDiffItem(localStateDiff, onlyChanged);
    const hasPlannedDiskWrites =
      shouldMergeLocalState ||
      copySpecs.some((spec) => {
        if (skipCookieFiles && cookieRelativePaths.has(spec.relativePath)) return false;
        const diffItem = accountDiffByPath.get(spec.relativePath) || null;
        return shouldApplyAccountDiffItem(diffItem, onlyChanged);
      });

    // Target is already running on Gateway and no disk SQLite overwrite is needed:
    // inject protocol cookies immediately via CDP Storage.setCookies without closing target.
    if (targetProfile.running && targetProfile.cdpPort !== null && protocolCookies !== null && !hasPlannedDiskWrites) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      report(`正在通过协议向 ${targetProfile.name} 实时注入 Cookies…`, "注入 Cookies", 5);
      if (protocolCookies.cookies.length > 0) {
        try {
          await this.injectCookiesOverCdp(targetProfile.cdpPort, protocolCookies.cookies);
          if (reportLogin) loginNotice = loginProgress(true);
        } catch (error) {
          if (!reportLogin) throw error;
          throw new ProfileManagerError(loginFailure("apply_failed").message, "LOGIN_APPLY_FAILED");
        }
      }
      await fs.rm(stagedCookiesFilePath(this.dataDir, targetProfile.id), { force: true }).catch(() => undefined);
      const copiedItems: AccountSyncCopiedItem[] = [
        {
          label: "协议级 Cookies 同步",
          relativePath: protocolCookies.via === "extension" ? "Protocol / chrome.cookies" : "Protocol / Storage.getCookies"
        }
      ];
      const skippedItems: AccountSyncSkippedItem[] = [];
      await this.recordAccountSync({
        sourceProfileId,
        targetProfileId,
        syncedAt: new Date().toISOString(),
        copiedCount: copiedItems.length,
        skippedCount: skippedItems.length,
        launchedTarget: false,
        sourceFingerprints: await snapshotAccountSyncSourceFingerprints(sourceLocation)
      });
      return {
        sourceProfileId,
        targetProfileId,
        copiedItems,
        skippedItems,
        launchedTarget: false,
        restoredTargetTabs: 0,
        ...(loginNotice && { loginNotice: noticeWithGoogle(loginNotice) }),
        state: await this.getState()
      };
    }

    const targetRestartPlan =
      targetProfile.running && launchTarget ? await this.captureProfileRestartPlan(targetProfile) : null;
    if (targetProfile.running) {
      report(`正在关闭 ${targetProfile.name} 以写入账号数据…`, "关闭目标", 2, 7);
      await this.closeProfileIfRunning(targetProfileId);
    }

    const targetLocation = await this.resolveAccountSyncLocation(targetProfile, true);
    await recoverInterruptedAccountSyncArtifactsForProfile(targetLocation.profilePath);

    report(`已确认覆盖 ${targetProfile.name}，正在准备复制账号数据…`, "确认覆盖", 2);
    const copiedItems: AccountSyncCopiedItem[] = [];
    const skippedItems: AccountSyncSkippedItem[] = [];
    const targetExtensionPreferences = await snapshotAccountSyncExtensionPreferences(targetLocation.profilePath);
    const copyPlans: AccountSyncCopyPlan[] = [];

    for (const [index, spec] of copySpecs.entries()) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      if (skipCookieFiles && cookieRelativePaths.has(spec.relativePath)) {
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason: "已改用协议级解密 Cookies 同步，跳过原始加密 Cookie 文件"
        });
        continue;
      }
      const itemPosition = `${index + 1}/${copySpecs.length}`;
      report(`正在预估账号数据大小 ${itemPosition}：${spec.label}…`, "磁盘预检测", 3);
      const sourcePath = path.join(sourceLocation.profilePath, spec.relativePath);
      const diffItem = accountDiffByPath.get(spec.relativePath) || null;
      if (diffItem?.status === "source_missing" || !(await exists(sourcePath))) {
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason: diffItem?.reason || "源 Profile 中没有生成，本次无需同步"
        });
        continue;
      }

      if (onlyChanged && diffItem?.status === "same") {
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason: "已一致，本次无需同步"
        });
        continue;
      }

      const targetPath = path.join(targetLocation.profilePath, normalizeSafeRelativePath(spec.relativePath));
      await waitIfPaused(pauseSignal, abortSignal);
      const stats = await collectAccountSyncPathStats(sourcePath, abortSignal, pauseSignal);
      copyPlans.push({ spec, index, sourcePath, targetPath, stats });
    }

    report("正在检查目标磁盘空间…", "磁盘预检测", 3);
    await assertAccountSyncDiskSpace(targetLocation.profilePath, copyPlans, abortSignal, pauseSignal);

    for (const plan of copyPlans) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      const itemPosition = `${plan.index + 1}/${copySpecs.length}`;
      const reportCopyProgress = (detail: string): void => {
        report(`正在复制账号数据 ${itemPosition}：${plan.spec.label}${detail ? ` · ${detail}` : ""}`, "复制账号数据", 3);
      };
      reportCopyProgress("准备中");
      await copyAccountSyncPath(
        plan.sourcePath, plan.targetPath, reportCopyProgress, abortSignal, pauseSignal, plan.stats,
        (stagingPath) => prepareAccountSyncPreferences(stagingPath, plan.spec.relativePath, targetExtensionPreferences)
      );
      copiedItems.push({
        label: plan.spec.label,
        relativePath: plan.spec.relativePath
      });
    }

    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);
    report("正在写入浏览器账号状态…", "写入浏览器状态", 5);
    const localStateMerged = shouldMergeLocalState
      ? await mergeAccountLocalStateValues(sourceLocation, targetLocation)
      : false;
    if (localStateMerged || (shouldMergeLocalState && localStateDiff?.status === "target_missing")) {
      copiedItems.push({
        label: "浏览器账号状态",
        relativePath: "Local State"
      });
    } else if (!isWindowsNativeProtocolSync) {
      skippedItems.push({
        label: "浏览器账号状态",
        relativePath: "Local State",
        reason: localStateDiff?.reason || "源 Profile 中没有生成，本次无需同步"
      });
    }

    const legacyEncryptionKeyCopied =
      process.platform === "win32" &&
      executionOptions.copyWindowsLegacyEncryptionKey !== false &&
      sourceProfile.source === "isolated" &&
      targetProfile.source === "isolated"
        ? await copyWindowsLegacyOsCryptKey(sourceLocation, targetLocation)
        : false;
    if (legacyEncryptionKeyCopied) {
      copiedItems.push({
        label: "Windows DPAPI 加密密钥",
        relativePath: "Local State / os_crypt.encrypted_key"
      });
    }

    if (protocolCookies !== null) {
      try {
        await writeStagedCookies(this.dataDir, targetProfile.id, protocolCookies.cookies, this.cookieCipher);
      } catch (error) {
        if (!reportLogin) throw error;
        throw new ProfileManagerError(loginFailure("staging_failed").message, "LOGIN_STAGING_FAILED");
      }
      copiedItems.push({
        label: "协议级 Cookies 同步",
        relativePath: protocolCookies.via === "extension" ? "Protocol / chrome.cookies" : "Protocol / Storage.getCookies"
      });
    }

    skippedItems.push({
      label: "插件安装状态",
      relativePath: "Preferences / Secure Preferences",
      reason: "账号同步已保留目标 Profile 原有插件状态，未复制源 Profile 的插件安装记录"
    });

    let launchedTarget = false;
    let restoredTargetTabs = 0;
    if (launchTarget) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      report(
        targetRestartPlan
          ? `正在重新打开 ${targetProfile.name} 并恢复标签页…`
          : `正在启动 ${targetProfile.name}…`,
        "完成",
        6
      );
      if (targetRestartPlan) {
        restoredTargetTabs = await this.restoreProfileFromRestartPlan(targetRestartPlan);
      } else {
        await this.launchProfile(targetProfileId);
      }
      launchedTarget = true;
    } else {
      report("正在刷新同步结果…", "完成", 6);
    }

    const finalState = await this.getState();
    if (protocolCookies !== null) {
      const updatedTarget = finalState.profiles.find((profile) => profile.id === targetProfileId);
      if (updatedTarget?.running && updatedTarget.cdpPort !== null) {
        const applied = await this.consumeStagedCookiesOverCdp(targetProfile.id, updatedTarget.cdpPort, reportLogin);
        if (reportLogin && applied > 0) loginNotice = loginProgress(true);
      }
    }

    await this.recordAccountSync({
      sourceProfileId,
      targetProfileId,
      syncedAt: new Date().toISOString(),
      copiedCount: copiedItems.length,
      skippedCount: skippedItems.length,
      launchedTarget,
      sourceFingerprints: await snapshotAccountSyncSourceFingerprints(sourceLocation)
    });

    return {
      sourceProfileId,
      targetProfileId,
      copiedItems,
      skippedItems,
      launchedTarget,
      restoredTargetTabs,
      ...(loginNotice && { loginNotice: noticeWithGoogle(loginNotice) }),
      state: finalState
    };
  }

  private async syncWindowsNativeAgentTemplate(
    sourceProfileId: string,
    targetProfileId: string,
    onProgress?: (progress: OperationProgressUpdate) => void,
    abortSignal?: AbortSignal,
    pauseSignal?: OperationPauseSignal
  ): Promise<AccountSyncResult> {
    const state = await this.getState();
    const sourceProfile = state.profiles.find((profile) => profile.id === sourceProfileId);
    const targetProfile = state.profiles.find((profile) => profile.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }
    if (process.platform !== "win32" || sourceProfile.source !== "native" || targetProfile.source !== "isolated") {
      throw new ProfileManagerError("轻量 Agent 模板只适用于 Windows 原生 Chrome 到独立 Profile。", "INVALID_AGENT_TEMPLATE_PROFILES");
    }

    const report = (message: string, step: string, stepIndex: number): void => {
      onProgress?.({ message, step, stepIndex, stepCount: 3 });
    };
    report("正在检查书签模板…", "检查模板", 1);
    throwIfAborted(abortSignal);
    await waitIfPaused(pauseSignal, abortSignal);
    if (targetProfile.running) {
      report(`正在关闭 ${targetProfile.name} 以更新模板…`, "关闭目标", 1);
      await this.closeProfileIfRunning(targetProfileId);
    }

    const sourceLocation = await this.resolveAccountSyncLocation(sourceProfile, false);
    const targetLocation = await this.resolveAccountSyncLocation(targetProfile, true);
    await recoverInterruptedAccountSyncArtifactsForProfile(targetLocation.profilePath);
    const copiedItems: AccountSyncCopiedItem[] = [];
    const skippedItems: AccountSyncSkippedItem[] = [];

    for (const [index, spec] of WINDOWS_NATIVE_AGENT_TEMPLATE_SPECS.entries()) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      const sourcePath = path.join(sourceLocation.profilePath, spec.relativePath);
      if (!(await exists(sourcePath))) {
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason: "源 Profile 中没有这个文件，本次无需复制"
        });
        continue;
      }

      const targetPath = path.join(targetLocation.profilePath, spec.relativePath);
      report(`正在复制${spec.label}（${index + 1}/${WINDOWS_NATIVE_AGENT_TEMPLATE_SPECS.length}）…`, "复制模板", 2);
      const stats = await collectAccountSyncPathStats(sourcePath, abortSignal, pauseSignal);
      await copyAccountSyncPath(sourcePath, targetPath, undefined, abortSignal, pauseSignal, stats);
      copiedItems.push({ label: spec.label, relativePath: spec.relativePath });
    }

    report("模板已更新；登录状态由这个 Agent 浏览器独立保存。", "完成", 3);
    return {
      sourceProfileId,
      targetProfileId,
      copiedItems,
      skippedItems,
      launchedTarget: false,
      restoredTargetTabs: 0,
      state: await this.getState()
    };
  }

  // Windows 原生 Chrome 使用轻量模板（书签 + 可选插件），避免复制无法解密的 Cookie 和大体积站点数据。
  // 其他平台及 ProfilePilot 隔离 Profile 继续复制可迁移数据；Windows 隔离 Profile 同时复用旧版 DPAPI 密钥。
  async cloneProfiles(
    request: CloneProfilesRequest,
    onProgress?: (progress: OperationProgressUpdate) => void,
    abortSignal?: AbortSignal,
    pauseSignal?: OperationPauseSignal
  ): Promise<CloneProfilesResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const count = Math.floor(Number(request.count));
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      throw new ProfileManagerError("副本份数必须是 1-20 之间的整数。", "INVALID_CLONE_COUNT");
    }
    const includeExtensions = Boolean(request.includeExtensions);
    const launchAfter = Boolean(request.launchAfter);

    const state = await this.getState();
    const source = state.profiles.find((profile) => profile.id === sourceProfileId);
    if (!source) {
      throw new ProfileManagerError("没有找到作为模板或副本来源的 Profile。", "PROFILE_NOT_FOUND");
    }
    const mode = cloneProfileMode(process.platform, source);

    const prefix = normalizeProfileName(request.namePrefix || source.name).slice(0, 70);
    let nextPortSeed = normalizeCdpPortInput(request.basePort) ?? 9223;
    const report = (message: string, stepIndex: number): void => {
      onProgress?.({ message, step: `克隆 ${stepIndex}/${count}`, stepIndex, stepCount: count });
    };

    const created: ClonedProfileInfo[] = [];
    const usedNames = new Set(state.profiles.map((profile) => profile.name));

    // Windows 会对运行中的 Chrome SQLite 文件（尤其 Network/Cookies）持独占锁。
    // 克隆前先优雅关闭源 Profile，整个批次结束后再恢复；macOS 保持原有的在线复制行为。
    const sourceRestartPlan = shouldRestartCloneSource(process.platform, source.running, source.source)
      ? await this.captureProfileRestartPlan(source)
      : null;
    let sourceClosedForClone = false;
    let cloneFailure: unknown = null;

    try {
      if (sourceRestartPlan) {
        report(`Windows 正在关闭源 ${source.name}，以释放浏览器数据文件…`, 1);
        await this.closeProfileIfRunning(sourceProfileId);
        sourceClosedForClone = true;
      }

      for (let i = 0; i < count; i += 1) {
        throwIfAborted(abortSignal);
        await waitIfPaused(pauseSignal, abortSignal);
        const name = nextUniqueCloneName(prefix, usedNames);
        usedNames.add(name);
        report(`正在创建副本 ${i + 1}/${count}：${name}…`, i + 1);
        const createdProfile = await this.createProfile({
          name,
          browserKind: normalizeBrowserKind(source.browserKind)
        });
        const targetId = makeIsolatedProfileId(createdProfile.id);
        try {
          let loginNotice: LoginNotice | undefined;
          if (mode === "windows-native-template") {
            report(`正在为 ${name} 复制轻量模板（${i + 1}/${count}）…`, i + 1);
            await this.syncWindowsNativeAgentTemplate(
              sourceProfileId,
              targetId,
              (update) => report(update.message, i + 1),
              abortSignal,
              pauseSignal
            );
            const protocolCookies = await this.exportCookiesFromSourceProtocol(source);
            if (protocolCookies !== null) {
              const filteredCookies = protocolCookies.cookies.filter((cookie) => !isGoogleLoginCookie(cookie));
              const googleSkipped = filteredCookies.length < protocolCookies.cookies.length;
              if (filteredCookies.length > 0) {
                await writeStagedCookies(this.dataDir, createdProfile.id, filteredCookies, this.cookieCipher);
              }
              if (googleSkipped) {
                loginNotice = googleLoginSkipped(
                  filteredCookies.length > 0 ? loginProgress(false) : loginFailure("empty"),
                  "clone"
                );
              }
            }
          } else {
            report(`正在为 ${name} 复制 Profile 数据（${i + 1}/${count}）…`, i + 1);
            const sync = await this.syncAccount(
              { sourceProfileId, targetProfileId: targetId, launchTarget: false, onlyChanged: false },
              (update) => report(update.message, i + 1),
              abortSignal,
              pauseSignal,
              {
                allowWindowsCrossDataDir: process.platform === "win32" && source.source === "isolated",
                copyWindowsLegacyEncryptionKey: process.platform === "win32" && source.source === "isolated",
                skipGoogleLogin: true
              }
            );
            loginNotice = sync?.loginNotice;
          }

          if (includeExtensions) {
            report(`正在为 ${name} 同步插件（${i + 1}/${count}）…`, i + 1);
            const scan = await this.scanProfileExtensions(sourceProfileId);
            const extensionIds = scan.extensions.map((extension) => extension.id);
            if (extensionIds.length) {
              await this.migrateExtensions(
                {
                  sourceProfileId,
                  targetProfileId: targetId,
                  extensionIds,
                  includeData: false,
                  openInstallPages: false,
                  onlyChanged: false
                },
                (update) => report(update.message, i + 1)
              );
            }
          }

          const port = await this.reserveAvailableFixedCdpPort(createdProfile.id, nextPortSeed, sourceProfileId);
          nextPortSeed = port + 1;

          let launched = false;
          if (launchAfter) {
            report(`正在以 CDP 启动 ${name}（${i + 1}/${count}）…`, i + 1);
            await this.launchProfileWithCdp(targetId, port);
            launched = true;
            nextPortSeed = port + 1;
          }
          created.push({ profileId: targetId, name, port, launched, ...(loginNotice && { loginNotice }) });
        } catch (error) {
          // 当前这份失败（含用户中止）：清理半成品；前面已成功的副本保留。
          await this.deleteProfile(targetId).catch(() => undefined);
          throw error;
        }
      }
    } catch (error) {
      cloneFailure = error;
      throw friendlyCloneError(error, source.name, process.platform);
    } finally {
      if (sourceRestartPlan && sourceClosedForClone) {
        try {
          report(`正在重新打开源 ${source.name}…`, Math.max(created.length, 1));
          await this.restoreProfileFromRestartPlan(sourceRestartPlan);
        } catch (restoreError) {
          if (!cloneFailure) {
            throw restoreError;
          }
          // 恢复失败不能覆盖真正的克隆错误，但需要留在诊断日志里。
          console.error(`[profilepilot] 克隆失败后未能重新打开源 Profile：${source.name}`, restoreError);
        }
      }
    }

    return { sourceProfileId, created, state: await this.getState() };
  }

  // 副本池：Windows 原生源只更新书签模板；其余来源增量刷新可迁移的 Profile 数据。
  async refreshClones(
    sourceProfileId: string,
    onProgress?: (progress: OperationProgressUpdate) => void,
    abortSignal?: AbortSignal,
    pauseSignal?: OperationPauseSignal
  ): Promise<RefreshClonesResult> {
    const sourceId = String(sourceProfileId || "");
    const state = await this.getState();
    const source = state.profiles.find((profile) => profile.id === sourceId);
    if (!source) {
      throw new ProfileManagerError("没有找到副本的源 Profile。", "PROFILE_NOT_FOUND");
    }
    const mode = cloneProfileMode(process.platform, source);
    const registry = await this.loadRegistry();
    const clones = registry.profiles.filter((profile) => profile.clonedFromProfileId === sourceId);
    if (!clones.length) {
      throw new ProfileManagerError("这个源 Profile 还没有任何副本。", "NO_CLONES");
    }

    const refreshed: RefreshClonesResult["refreshed"] = [];
    let skippedCount = 0;
    for (const [index, clone] of clones.entries()) {
      throwIfAborted(abortSignal);
      await waitIfPaused(pauseSignal, abortSignal);
      const targetId = makeIsolatedProfileId(clone.id);
      const report = (message: string): void => {
        onProgress?.({ message, step: `刷新 ${index + 1}/${clones.length}`, stepIndex: index + 1, stepCount: clones.length });
      };
      report(`正在刷新副本 ${index + 1}/${clones.length}：${clone.name}…`);
      try {
        const result = mode === "windows-native-template"
          ? await this.syncWindowsNativeAgentTemplate(
              sourceId,
              targetId,
              (update) => report(update.message),
              abortSignal,
              pauseSignal
            )
          : await this.syncAccount(
              { sourceProfileId: sourceId, targetProfileId: targetId, launchTarget: false, onlyChanged: true },
              (update) => report(update.message),
              abortSignal,
              pauseSignal,
              {
                allowWindowsCrossDataDir: process.platform === "win32" && source.source === "isolated",
                copyWindowsLegacyEncryptionKey: process.platform === "win32" && source.source === "isolated",
                skipGoogleLogin: true
              }
            );
        refreshed.push({ profileId: targetId, name: clone.name, copiedCount: result.copiedItems.length,
          ...(result.loginNotice && { loginNotice: result.loginNotice }) });
      } catch (error) {
        if (error instanceof ProfileManagerError && error.code === "ACCOUNT_SYNC_SOURCE_EMPTY") {
          skippedCount += 1;
          continue;
        }
        throw error;
      }
    }

    return { sourceProfileId: sourceId, refreshedCount: refreshed.length, skippedCount, refreshed, state: await this.getState() };
  }

  // 副本池：把某个副本重置为干净态——以它记录的源为准，重新覆盖一次登录态（onlyChanged:false）。
  async resetClone(
    profileId: string,
    onProgress?: (progress: OperationProgressUpdate) => void,
    abortSignal?: AbortSignal,
    pauseSignal?: OperationPauseSignal
  ): Promise<AccountSyncResult> {
    const ref = parseProfileId(profileId);
    if (ref.source !== "isolated") {
      throw new ProfileManagerError("只有副本（独立 Profile）支持重置。", "ISOLATED_PROFILE_REQUIRED");
    }
    const registry = await this.loadRegistry();
    const stored = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
    if (!stored.clonedFromProfileId) {
      throw new ProfileManagerError("这个 Profile 不是副本，没有可重置回去的源。", "NOT_A_CLONE");
    }

    const state = await this.getState();
    const source = state.profiles.find((profile) => profile.id === stored.clonedFromProfileId);
    if (!source) {
      throw new ProfileManagerError("没有找到副本的源 Profile。", "PROFILE_NOT_FOUND");
    }
    if (cloneProfileMode(process.platform, source) === "windows-native-template") {
      return this.syncWindowsNativeAgentTemplate(
        stored.clonedFromProfileId,
        profileId,
        onProgress,
        abortSignal,
        pauseSignal
      );
    }

    return this.syncAccount(
      { sourceProfileId: stored.clonedFromProfileId, targetProfileId: profileId, launchTarget: false, onlyChanged: false },
      onProgress,
      abortSignal,
      pauseSignal,
      {
        allowWindowsCrossDataDir: process.platform === "win32" && source.source === "isolated",
        copyWindowsLegacyEncryptionKey: process.platform === "win32" && source.source === "isolated",
        skipGoogleLogin: true
      }
    );
  }

  // 副本池：回收 N 天未使用的空闲副本（未运行、且最近启动/创建时间早于截止）。
  async recycleIdleClones(daysInput: number): Promise<RecycleIdleClonesResult> {
    const days = Math.floor(Number(daysInput));
    if (!Number.isInteger(days) || days < 0) {
      throw new ProfileManagerError("天数必须是大于等于 0 的整数。", "INVALID_RECYCLE_DAYS");
    }

    const state = await this.getState();
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const candidates = state.profiles.filter((profile) => {
      if (profile.source !== "isolated" || !profile.clonedFromProfileId || profile.running) {
        return false;
      }
      const reference = Date.parse(profile.lastLaunchedAt || profile.createdAt || "");
      return Number.isFinite(reference) && reference <= cutoff;
    });

    const deleted: RecycleIdleClonesResult["deleted"] = [];
    for (const profile of candidates) {
      try {
        await this.deleteProfile(profile.id);
        deleted.push({ profileId: profile.id, name: profile.name });
      } catch (error) {
        console.warn(`[profilepilot] 回收闲置副本失败：${profile.name}`, error);
      }
    }

    return { days, deleted, state: await this.getState() };
  }

  // 副本池：给某个副本设置/清除项目标签（纯展示，不影响登录态）。
  async setProfileTag(profileId: string, tagInput: string): Promise<void> {
    const tag = String(tagInput || "").trim().slice(0, 40);
    await this.setStoredCloneMeta(profileId, { projectTag: tag || null });
  }

  // 副本池：批量以 CDP 启动该源下所有未运行的副本（各用自己的固定端口）。
  async launchClones(
    sourceProfileId: string,
    onProgress?: (progress: OperationProgressUpdate) => void
  ): Promise<LaunchClonesResult> {
    const sourceId = String(sourceProfileId || "");
    const state = await this.getState();
    const clones = state.profiles.filter(
      (profile) => profile.source === "isolated" && profile.clonedFromProfileId === sourceId && !profile.running
    );
    if (!clones.length) {
      throw new ProfileManagerError("没有可启动的空闲副本。", "NO_IDLE_CLONES");
    }

    const launched: LaunchClonesResult["launched"] = [];
    const failed: LaunchClonesResult["failed"] = [];
    for (const [index, clone] of clones.entries()) {
      onProgress?.({
        message: `正在启动副本 ${index + 1}/${clones.length}：${clone.name}…`,
        step: `启动 ${index + 1}/${clones.length}`,
        stepIndex: index + 1,
        stepCount: clones.length
      });
      try {
        await this.launchProfileWithCdp(clone.id, clone.fixedCdpPort ?? null);
        launched.push({ profileId: clone.id, name: clone.name, port: clone.fixedCdpPort ?? null });
      } catch (error) {
        failed.push({ profileId: clone.id, name: clone.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }

    return { sourceProfileId: sourceId, launched, failed, state: await this.getState() };
  }

  // 改写独立 Profile 的副本元数据（克隆来源 / 项目标签），只动 registry。
  private async setStoredCloneMeta(
    profileId: string,
    meta: { clonedFromProfileId?: string | null; projectTag?: string | null }
  ): Promise<void> {
    const ref = parseProfileId(profileId);
    if (ref.source !== "isolated") {
      throw new ProfileManagerError("只有工具独立 Profile 才支持副本元数据。", "ISOLATED_PROFILE_REQUIRED");
    }
    await this.updateRegistry((registry) => {
      const profile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
      if (meta.clonedFromProfileId !== undefined) {
        profile.clonedFromProfileId = meta.clonedFromProfileId;
      }
      if (meta.projectTag !== undefined) {
        profile.projectTag = meta.projectTag;
      }
    });
  }

  private async launchNativeProfile(dirName: string): Promise<void> {
    const profiles = await scanNativeChromeProfiles();
    const profile = profiles.find((item) => item.dirName === dirName);
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
    }

    await launchChrome([`--profile-directory=${profile.dirName}`, "--no-first-run"]);
    await this.updateRegistry((registry) => {
      registry.nativeProfiles = {
        ...(registry.nativeProfiles || {}),
        [profile.dirName]: {
          ...(registry.nativeProfiles?.[profile.dirName] || {}),
          lastLaunchedAt: new Date().toISOString()
        }
      };
    });
  }

  private async launchIsolatedProfile(id: string, options: LaunchProfileOptions = {}): Promise<void> {
    const registry = await this.loadRegistry();
    const profile = this.findIsolatedProfile(registry, id);
    const cdpPort = await this.launchStoredIsolatedProfile(profile, {
      bypassProxy: options.bypassProxy,
      startBifrost: options.startBifrost
    });
    await this.recordIsolatedLaunch(id, cdpPort);
  }

  private async launchIsolatedProfileWithCdp(id: string, portInput?: number | null, options: LaunchProfileOptions = {}): Promise<void> {
    const registry = await this.loadRegistry();
    const profile = this.findIsolatedProfile(registry, id);

    // 用户没显式填端口时，回落到该 Profile 绑定的固定端口（用于 Agent 调试的恒定端点）。
    const requestedPort = normalizeCdpPortInput(portInput) ?? profile.fixedCdpPort ?? null;
    const cdpPort = await this.launchStoredIsolatedProfile(profile, {
      cdpPort: requestedPort,
      forceCdp: true,
      bypassProxy: options.bypassProxy,
      startBifrost: options.startBifrost
    });
    await this.recordIsolatedLaunch(id, cdpPort);
  }

  async launchProfileWithUrls(profileId: string, urls: string[]): Promise<void> {
    const ref = parseProfileId(profileId);
    if (!urls.length) {
      return;
    }

    if (ref.source === "native") {
      await this.launchNativeProfileWithUrls(ref.dirName, urls);
      return;
    }

    await this.launchIsolatedProfileWithUrls(this.requireIsolatedId(ref), urls);
  }

  private async launchNativeProfileWithUrls(dirName: string, urls: string[]): Promise<void> {
    const profiles = await scanNativeChromeProfiles();
    const profile = profiles.find((item) => item.dirName === dirName);
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
    }

    await launchChrome([`--profile-directory=${profile.dirName}`, "--no-first-run", ...urls]);
    await this.updateRegistry((registry) => {
      registry.nativeProfiles = {
        ...(registry.nativeProfiles || {}),
        [profile.dirName]: {
          ...(registry.nativeProfiles?.[profile.dirName] || {}),
          lastLaunchedAt: new Date().toISOString()
        }
      };
    });
  }

  private async launchIsolatedProfileWithUrls(
    id: string,
    urls: string[],
    options: { cdpPort?: number | null; forceCdp?: boolean } = {}
  ): Promise<void> {
    const registry = await this.loadRegistry();
    const profile = this.findIsolatedProfile(registry, id);
    const cdpPort = await this.launchStoredIsolatedProfile(profile, {
      urls,
      cdpPort: options.cdpPort,
      forceCdp: options.forceCdp
    });
    await this.recordIsolatedLaunch(id, cdpPort);
  }

  private async recordIsolatedLaunch(id: string, cdpPort: number | null): Promise<void> {
    await this.updateRegistry((registry) => {
      const profile = this.findIsolatedProfile(registry, id);
      profile.lastLaunchedAt = new Date().toISOString();
      if (cdpPort !== null) profile.lastCdpPort = cdpPort;
    });
  }

  private async launchStoredIsolatedProfile(
    profile: StoredProfile,
    options: {
      urls?: string[];
      cdpPort?: number | null;
      forceCdp?: boolean;
      bypassProxy?: boolean;
      startBifrost?: boolean;
    } = {}
  ): Promise<number | null> {
    const profilePath = this.isolatedProfilePath(profile);
    await fs.mkdir(profilePath, { recursive: true });
    const browserKind = normalizeBrowserKind(profile.browserKind);
    const launchPlan = await getMigratedExtensionLaunchPlan(profile);
    // bypassProxy 是代理不可用时的一次性直连逃生口：显式绕过系统代理，不改已保存配置。
    const proxyArgs = options.bypassProxy
      ? directConnectionChromeArgs(true)
      : await this.ensureProxyForLaunch(profile, { startBifrost: options.startBifrost });
    const reportLoginFailure = process.platform === "darwin" && !!profile.clonedFromProfileId?.startsWith("native:");
    const needsRuntimeCdp = launchPlan.runtimeLoadPaths.length > 0;
    const shouldStartCdp = Boolean(options.forceCdp || needsRuntimeCdp);
    let cdpPort: number | null = null;
    const cdpArgs: string[] = [];
    if (needsRuntimeCdp) {
      // Chrome 137+ requires --enable-unsafe-extension-debugging to permit Extensions.loadUnpacked over CDP.
      cdpArgs.push("--enable-unsafe-extension-debugging");
    }

    if (shouldStartCdp) {
      const preferredPort = options.cdpPort ?? profile.lastCdpPort ?? 9222;
      const registry = await this.loadRegistry();
      const reserved = registeredCdpPortReservations(registry, profile.id);
      if (options.cdpPort !== undefined && options.cdpPort !== null && reserved.has(options.cdpPort)) {
        const owner = describeRegisteredCdpPortOwner(registry, options.cdpPort, profile.id);
        const detail = owner ? `，已由${owner}预留` : "";
        throw new ProfileManagerError(`CDP 端口 ${options.cdpPort} 已被其他配置占用${detail}。`, "CDP_PORT_RESERVED");
      }
      const preferredGatewayProfile = await this.gatewayProfileForPort(preferredPort);
      if (preferredGatewayProfile?.profileId === makeIsolatedProfileId(profile.id)) {
        await this.consumeStagedCookiesOverCdp(profile.id, preferredPort, reportLoginFailure);
        return preferredPort;
      }
      cdpPort = options.cdpPort ?? (await findAvailableUnreservedCdpPort(preferredPort, reserved));
      const existingGatewayProfile = await this.gatewayProfileForPort(cdpPort);
      if (existingGatewayProfile?.profileId === makeIsolatedProfileId(profile.id)) {
        await this.consumeStagedCookiesOverCdp(profile.id, cdpPort, reportLoginFailure);
        return cdpPort;
      }
      if (!(await isPortAvailable(cdpPort))) {
        const owner = await describePortOwner(cdpPort);
        const detail = owner ? `，占用者：${owner}` : "";
        throw new ProfileManagerError(`CDP 端口 ${cdpPort} 已被占用${detail}。`, "CDP_PORT_IN_USE");
      }
    }

    const profileDataPath = await resolveIsolatedProfileDataPath(profilePath);
    await pruneServiceWorkerCacheStorage(profileDataPath).catch(() => false);

    // Clean stale SingletonLock/SingletonSocket/SingletonCookie right before launching
    // when process-scan confirms zero running PIDs for this isolated profile.
    const runtimeBeforeLaunch =
      (await this.stateReader.getRuntime([profilePath], [])).get(profilePath) || emptyRuntimeProfile();
    if (runtimeBeforeLaunch.pids.length === 0) {
      await cleanStaleSingletonLocks(profilePath);
    }

    const rawChromeArgs = [
      `--user-data-dir=${profilePath}`,
      "--no-first-run",
      ...(profile.hideAutomation === true ? ["--disable-blink-features=AutomationControlled"] : []),
      ...proxyArgs,
      ...launchPlan.launchArgs,
      ...cdpArgs,
      ...(options.urls || [])
    ];
    if (cdpPort !== null) {
      const chromeArgs = sanitizeGatewayChromeLaunchArgs(rawChromeArgs);
      const executable = resolveBrowserExecutable(browserKind);
      if (!executable) {
        throw new ProfileManagerError(
          `找不到可供 Gateway 启动的 ${browserKindDisplayName(browserKind)} 二进制。`,
          browserKind === "chrome" ? "CHROME_NOT_FOUND" : "BROWSER_NOT_FOUND"
        );
      }
      await ensureBrowserGatewayDaemon();
      await requestBrowserGateway({
        action: "launch-profile",
        profileId: makeIsolatedProfileId(profile.id),
        profileName: profile.name,
        publicPort: cdpPort,
        agentAccessDisabled: profile.agentAccessDisabled === true,
        executable,
        args: chromeArgs
      }, { timeoutMs: 8_000 });
    } else {
      await launchBrowser(rawChromeArgs, browserKind);
    }

    if (cdpPort !== null) {
      await waitForCdp(cdpPort, 6000);
      await this.consumeStagedCookiesOverCdp(profile.id, cdpPort, reportLoginFailure);
      if (launchPlan.runtimeLoadPaths.length) {
        await loadUnpackedExtensionsOverCdp(cdpPort, launchPlan.runtimeLoadPaths);
      }
    }

    return cdpPort;
  }

  // 启动前恢复该 Profile 的代理入口。IPC 序列化会丢掉 ProfileManagerError.code，
  // 这里把错误码内嵌进 message（[CODE] 前缀），渲染层据此提供“本次直连启动”的逃生口。
  private async ensureProxyForLaunch(
    profile: StoredProfile,
    options: { startBifrost?: boolean } = {}
  ): Promise<string[]> {
    try {
      if (profile.bifrostProxy) {
        if (options.startBifrost) {
          await startBifrostIfNeeded(process.env);
        }
        return await ensureProfileBifrostProxy(profile.id, profile.bifrostProxy, process.env);
      }
      if (profile.upstreamProxy) {
        return await ensureBifrostMainProxy(profile.upstreamProxy, {
          start: options.startBifrost,
          env: process.env
        });
      }
      if (profile.directConnection) {
        return directConnectionChromeArgs(true);
      }
      return [];
    } catch (error) {
      if (error instanceof ProfileManagerError && (error.code.startsWith("BIFROST_") || error.code.startsWith("UPSTREAM_"))) {
        throw new ProfileManagerError(`[${error.code}] ${error.message}`, error.code);
      }
      throw error;
    }
  }

  private async gatewayProfileForPort(publicPort: number): Promise<Record<string, unknown> | null> {
    try {
      const response = await requestBrowserGateway({ action: "status" }, { timeoutMs: 800 });
      const activePorts = Array.isArray(response.ports) ? response.ports.map(Number) : [];
      if (!activePorts.includes(publicPort)) return null;
      return gatewayProfilesFromResponse(response).find((profile) => Number(profile.publicPort) === publicPort) || null;
    } catch {
      return null;
    }
  }

  private async readGatewayStatus(): Promise<GatewayControlResponse | null> {
    try {
      return await requestBrowserGateway({ action: "status" }, { timeoutMs: 800 });
    } catch {
      return null;
    }
  }

  private async deleteNativeProfile(dirName: string, options: DeleteProfileOptions): Promise<DeleteProfileResult> {
    const state = await this.getState();
    const profile = state.profiles.find((item) => item.source === "native" && item.dirName === dirName);
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
    }
    if (profile.isDefault) {
      throw new ProfileManagerError("默认 Chrome Profile 受保护，不能删除。", "DEFAULT_PROFILE_PROTECTED");
    }
    if (profile.running) {
      await this.closeProfileIfRunning(profile.id);
    }
    if (await isChromeRunning()) {
      if (!options.quitChromeBeforeDelete) {
        throw new ProfileManagerError("删除 Chrome Profile 前请先退出 Chrome。", "CHROME_RUNNING");
      }
      await this.closeChromeBeforeNativeDelete();
    }
    if (await isChromeRunning()) {
      throw new ProfileManagerError("删除 Chrome Profile 前请先退出 Chrome。", "CHROME_RUNNING");
    }

    const trashPath = await this.moveToTrash(profile.path, profile.dirName);
    await removeNativeProfileFromLocalState(profile.dirName);
    await this.updateRegistry((registry) => {
      if (registry.nativeProfiles) {
        delete registry.nativeProfiles[profile.dirName];
      }
      const nextMiniProfileIds = (registry.miniProfileIds || []).filter((id) => id !== profile.id);
      if (nextMiniProfileIds.length !== (registry.miniProfileIds || []).length) {
        registry.miniProfileIds = nextMiniProfileIds;
      }
      const nextMiniProfileOrder = (registry.miniProfileOrder || []).filter((id) => id !== profile.id);
      if (nextMiniProfileOrder.length !== (registry.miniProfileOrder || []).length) {
        registry.miniProfileOrder = nextMiniProfileOrder;
      }
      const nextMainProfileOrder = (registry.mainProfileOrder || []).filter((id) => id !== profile.id);
      if (nextMainProfileOrder.length !== (registry.mainProfileOrder || []).length) {
        registry.mainProfileOrder = nextMainProfileOrder;
      }
      const prunedQuickLaunchShortcuts = pruneQuickLaunchShortcuts(registry.quickLaunchShortcuts, profile.id);
      if (prunedQuickLaunchShortcuts) {
        registry.quickLaunchShortcuts = prunedQuickLaunchShortcuts;
      }
    });

    return {
      deletedProfile: profile,
      trashPath,
      state: await this.getState()
    };
  }

  private async deleteIsolatedProfile(id: string): Promise<DeleteProfileResult> {
    const registry = await this.loadRegistry();
    const storedProfile = this.findIsolatedProfile(registry, id);
    const state = await this.getState();
    const profile = state.profiles.find((item) => item.source === "isolated" && item.id === makeIsolatedProfileId(id));
    if (profile?.running) {
      await this.closeProfileIfRunning(profile.id);
    }

    const publicProfile = profile || (await this.stateReader.toIsolatedPublicProfile(storedProfile, new Map()));
    let trashPath: string | null = null;
    await this.updateRegistry(async (registry) => {
      this.findIsolatedProfile(registry, id);
      const beforeDelete = structuredClone(registry);
      const nextProfiles = registry.profiles.filter((item) => item.id !== id);
      const deletedProfileId = makeIsolatedProfileId(id);
      const accountSyncRecords = Object.fromEntries(
        Object.entries(registry.accountSyncRecords || {}).filter(
          ([, record]) => record.sourceProfileId !== deletedProfileId && record.targetProfileId !== deletedProfileId
        )
      );

      // 先从 registry 移除条目（含同步记录），再移到废纸篓：
      // 这样即便移废纸篓后崩溃，剩下的也只是无害的孤儿目录，而不是“界面里有但目录已没”的孤儿条目。
      Object.assign(registry, {
        profiles: nextProfiles,
        accountSyncRecords,
        miniProfileIds: (registry.miniProfileIds || []).filter((profileId) => profileId !== deletedProfileId),
        miniProfileOrder: (registry.miniProfileOrder || []).filter((profileId) => profileId !== deletedProfileId),
        mainProfileOrder: (registry.mainProfileOrder || []).filter((profileId) => profileId !== deletedProfileId),
        quickLaunchShortcuts: pruneQuickLaunchShortcuts(registry.quickLaunchShortcuts, deletedProfileId) ?? registry.quickLaunchShortcuts
      });
      await this.saveRegistry(registry);
      try {
        trashPath = await this.moveToTrash(this.isolatedProfilePath(storedProfile), storedProfile.dirName);
      } catch (error) {
        // 移废纸篓失败：把刚移除的条目回滚回去，保持 registry 与磁盘一致。
        await this.saveRegistry(beforeDelete);
        throw error;
      }
    });
    if (storedProfile.bifrostProxy) {
      await destroyProfileBifrostProxy(storedProfile.id, storedProfile.bifrostProxy.listenerPort);
    }
    await fs.rm(stagedCookiesFilePath(this.dataDir, storedProfile.id), { force: true }).catch(() => undefined);

    return {
      deletedProfile: publicProfile,
      trashPath,
      state: await this.getState()
    };
  }

  // 删除隔离目录里的额外子 profile（Chrome 自己在父 user-data-dir 里新建的 Profile N）。
  // 与父实例共享同一个 Chrome 进程，删目录前必须关掉整个父实例释放目录锁；
  // 目录移废纸篓后，再从父目录的 Local State 里摘除记录（否则 Chrome 仍会显示它）。
  private async deleteIsolatedSubProfile(parentId: string, dirName: string): Promise<DeleteProfileResult> {
    // Default 是登记 Profile 本体，不从这里删；非法路径段直接拒绝。
    if (!isSafePathSegment(dirName) || dirName === "Default") {
      throw new ProfileManagerError("这个子 Profile 不能删除。", "SUB_PROFILE_NOT_DELETABLE");
    }

    const registry = await this.loadRegistry();
    const parent = this.findIsolatedProfile(registry, parentId);
    const userDataDir = this.isolatedProfilePath(parent);

    const subId = makeIsolatedSubProfileId(parentId, dirName);
    const state = await this.getState();
    const publicProfile = state.profiles.find((item) => item.id === subId);
    if (!publicProfile) {
      throw new ProfileManagerError("没有找到这个子 Profile。", "SUB_PROFILE_NOT_FOUND");
    }

    // 子 profile 与父实例共享进程；删目录前必须关掉整个父实例（会一并关掉父 Default 及其它子 profile 窗口）。
    await this.closeProfileIfRunning(makeIsolatedProfileId(parentId));

    const subPath = path.join(userDataDir, dirName);
    // 先移目录到废纸篓，再改 Local State（与 native 删同序）：即便中途崩溃，剩下的也只是无害孤儿。
    const trashPath = await this.moveToTrash(subPath, dirName);
    await removeProfileFromLocalStateIn(userDataDir, dirName);

    // 子 profile 若被指派过快捷键，顺手清掉。
    await this.updateRegistry((registry) => {
      const prunedQuickLaunchShortcuts = pruneQuickLaunchShortcuts(registry.quickLaunchShortcuts, subId);
      if (prunedQuickLaunchShortcuts) {
        registry.quickLaunchShortcuts = prunedQuickLaunchShortcuts;
      }
    });

    return {
      deletedProfile: publicProfile,
      trashPath,
      state: await this.getState()
    };
  }

  private async pathForRef(ref: ProfileRef): Promise<string> {
    if (ref.source === "native") {
      const profile = (await scanNativeChromeProfiles()).find((item) => item.dirName === ref.dirName);
      if (!profile) {
        throw new ProfileManagerError("没有找到这个 Chrome Profile。", "PROFILE_NOT_FOUND");
      }

      return profile.path;
    }

    const registry = await this.loadRegistry();
    return this.isolatedProfilePath(this.findIsolatedProfile(registry, this.requireIsolatedId(ref)));
  }

  private async ensureStore(): Promise<void> {
    await fs.mkdir(this.profilesDir, { recursive: true });
  }

  private updateRegistry<T>(mutate: (registry: Registry) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const registry = await this.loadRegistry();
      const before = JSON.stringify(registry);
      const result = await mutate(registry);
      if (JSON.stringify(registry) !== before || !(await exists(this.registryPath))) {
        await this.saveRegistry(registry);
      }
      return result;
    };
    const previous = this.registryUpdateChain || Promise.resolve();
    const next = previous.then(run, run);
    this.registryUpdateChain = next.catch(() => undefined);
    return next;
  }

  private reserveAvailableFixedCdpPort(
    storedProfileId: string,
    preferredPort: number,
    clonedFromProfileId?: string
  ): Promise<number> {
    return this.updateRegistry(async (registry) => {
      const profile = this.findIsolatedProfile(registry, storedProfileId);
      const currentPortOwner = profile.fixedCdpPort
        ? registry.profiles.find((candidate) => candidate.fixedCdpPort === profile.fixedCdpPort)
        : null;
      if (profile.fixedCdpPort && currentPortOwner?.id === profile.id) {
        if (clonedFromProfileId !== undefined && profile.clonedFromProfileId !== clonedFromProfileId) {
          profile.clonedFromProfileId = clonedFromProfileId;
        }
        return profile.fixedCdpPort;
      }

      const reserved = registeredCdpPortReservations(registry, profile.id);
      const port = await findAvailableUnreservedCdpPort(preferredPort, reserved);
      profile.fixedCdpPort = port;
      if (clonedFromProfileId !== undefined) {
        profile.clonedFromProfileId = clonedFromProfileId;
      }
      return port;
    });
  }

  private loadRegistryWithUniqueFixedCdpPorts(
    gatewayStatus: GatewayControlResponse | null
  ): Promise<Registry> {
    return this.updateRegistry(async (registry) => {
      const activePorts = new Set(Array.isArray(gatewayStatus?.ports) ? gatewayStatus.ports.map(Number) : []);
      const activeProfileByPort = new Map<number, string>();
      for (const binding of gatewayStatus ? gatewayProfilesFromResponse(gatewayStatus) : []) {
        const port = Number(binding.publicPort);
        if (!activePorts.has(port)) continue;
        const publicProfileId = String(binding.profileId || "");
        const stored = registry.profiles.find((profile) => makeIsolatedProfileId(profile.id) === publicProfileId);
        if (stored) activeProfileByPort.set(port, stored.id);
      }

      const repairs = await repairDuplicateFixedCdpPorts(registry, activeProfileByPort);
      if (repairs.length) {
        for (const repair of repairs) {
          console.warn(
            `[profilepilot] 修复重复 CDP 固定端口：${repair.profileName} ${repair.previousPort} -> ${repair.port}`
          );
        }
      }
      return registry;
    });
  }

  private async loadRegistry(strict = false): Promise<Registry> {
    try {
      const raw = await fs.readFile(this.registryPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<Registry>;
      const normalizedProfiles = Array.isArray(parsed.profiles)
        ? parsed.profiles.map((rawItem) => {
            const normalized = normalizeProfile(rawItem);
            if (normalized && isRecord(rawItem) && rawItem.browserKind !== undefined) {
              normalized.browserKind = normalizeBrowserKind(rawItem.browserKind);
            }
            return normalized;
          })
        : [];
      if (strict && (!Array.isArray(parsed.profiles) || normalizedProfiles.some(profile => !profile) ||
        new Set(normalizedProfiles.map(profile => profile?.id)).size !== normalizedProfiles.length ||
        new Set(normalizedProfiles.map(profile => profile?.dirName)).size !== normalizedProfiles.length)) throw new Error('PROFILE_REGISTRY_INCOMPLETE');
      const nativeProfiles =
        parsed.nativeProfiles && typeof parsed.nativeProfiles === "object"
          ? normalizeNativeProfileMetadata(parsed.nativeProfiles)
          : {};
      const accountSyncRecords =
        parsed.accountSyncRecords && typeof parsed.accountSyncRecords === "object"
          ? normalizeAccountSyncRecords(parsed.accountSyncRecords)
          : {};

      return {
        profiles: normalizedProfiles.filter(Boolean) as StoredProfile[],
        nativeProfiles,
        accountSyncRecords,
        takeoverHistory: normalizeTakeoverHistory(parsed.takeoverHistory),
        agentOverlayEnabled: parsed.agentOverlayEnabled !== false,
        miniProfileIds: normalizeMiniProfileIds(parsed.miniProfileIds),
        miniProfileOrder: normalizeProfileOrder(parsed.miniProfileOrder),
        mainProfileOrder: normalizeProfileOrder(parsed.mainProfileOrder),
        quickLaunchShortcuts: normalizeQuickLaunchShortcuts(parsed.quickLaunchShortcuts, parsed.quickLaunchSlots, process.platform)
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ProfileManagerError(
          `无法读取 Profile 注册表，已停止更新并保留原文件：${errorMessage(error)}`,
          "REGISTRY_READ_FAILED"
        );
      }
      return {
        profiles: [],
        nativeProfiles: {},
        accountSyncRecords: {},
        takeoverHistory: [],
        agentOverlayEnabled: true,
        miniProfileIds: [],
        miniProfileOrder: [],
        mainProfileOrder: []
      };
    }
  }

  private async saveRegistry(registry: Registry): Promise<void> {
    const snapshot = `${JSON.stringify(registry, null, 2)}\n`;
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmpPath = `${this.registryPath}.tmp-${process.pid}`;
    try {
      await fs.writeFile(tmpPath, snapshot, "utf8");
      await fs.rename(tmpPath, this.registryPath);
    } finally {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  private async recordAccountSync(record: AccountSyncRecord): Promise<void> {
    await this.updateRegistry((registry) => {
      registry.accountSyncRecords = {
        ...(registry.accountSyncRecords || {}),
        [accountSyncRecordKey(record.sourceProfileId, record.targetProfileId)]: record
      };
    });
  }

  private async recoverAccountSyncArtifactsBeforeLaunch(profileId: string): Promise<void> {
    const profilePath = await this.accountSyncProfilePathForLaunch(profileId);
    if (!profilePath) {
      return;
    }
    await recoverInterruptedAccountSyncArtifactsForProfile(profilePath);
  }

  private async accountSyncProfilePathForLaunch(profileId: string): Promise<string | null> {
    const ref = parseProfileId(profileId);
    if (ref.source === "native") {
      return path.join(nativeChromeUserDataDir(), ref.dirName);
    }
    if (ref.source === "isolated-sub") {
      const registry = await this.loadRegistry();
      const parent = this.findIsolatedProfile(registry, ref.parentId);
      return path.join(this.isolatedProfilePath(parent), ref.dirName);
    }
    if (ref.source !== "isolated") {
      return null;
    }
    const registry = await this.loadRegistry();
    const profile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
    return resolveIsolatedProfileDataPath(this.isolatedProfilePath(profile));
  }

  // 取登记独立 Profile 的 registry id；对 native / isolated-sub 抛错——这些操作只对登记 Profile 有效。
  private requireIsolatedId(ref: ReturnType<typeof parseProfileId>): string {
    if (ref.source !== "isolated") {
      throw new ProfileManagerError(
        "这个操作只支持本工具登记的独立 Profile；Chrome 里手动新建的子 Profile 暂不支持。",
        "UNSUPPORTED_SUB_PROFILE"
      );
    }
    return ref.id;
  }

  private async resolveChromeProfileDataPath(profile: PublicProfile, ensureProfilePath = false): Promise<string> {
    if (profile.source === "native") {
      return profile.path;
    }

    const profileDataPath = await resolveIsolatedProfileDataPath(profile.path);
    if (ensureProfilePath) {
      await fs.mkdir(profileDataPath, { recursive: true });
    }

    return profileDataPath;
  }

  private async copyLocalExtensionToIsolatedProfile(
    extension: ProfileExtensionInfo,
    targetProfile: PublicProfile
  ): Promise<string> {
    if (!extension.path) {
      throw new ProfileManagerError(`插件 ${extension.name} 没有可复制的插件包目录。`, "EXTENSION_PATH_MISSING");
    }

    const sourcePath = extension.path;
    const versionSlug = makePathSegment(extension.version || "unknown-version");
    const targetPath = path.join(targetProfile.path, "Migrated Extensions", extension.id, versionSlug);
    if (await isSameFilesystemPath(sourcePath, targetPath)) {
      return targetPath;
    }

    await fs.rm(targetPath, { recursive: true, force: true });
    await copyPath(sourcePath, targetPath, {
      shouldCopy: (candidatePath) => shouldCopyLocalExtensionPackagePath(sourcePath, candidatePath)
    });
    return targetPath;
  }

  private async mergeMigratedExtensions(
    targetProfile: PublicProfile,
    copiedExtensions: StoredMigratedExtension[]
  ): Promise<void> {
    if (targetProfile.source !== "isolated") {
      return;
    }

    const ref = parseProfileId(targetProfile.id);
    if (ref.source !== "isolated") {
      return;
    }

    await this.updateRegistry((registry) => {
      const storedProfile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
      const existing = storedProfile.migratedExtensions || [];
      const copiedIds = new Set(copiedExtensions.map((extension) => extension.id));
      storedProfile.migratedExtensions = [
        ...existing.filter((extension) => !copiedIds.has(extension.id)),
        ...copiedExtensions
      ].sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  private async discardMigratedExtensions(
    targetProfile: PublicProfile,
    copiedExtensions: StoredMigratedExtension[]
  ): Promise<void> {
    if (targetProfile.source !== "isolated" || !copiedExtensions.length) {
      return;
    }

    const ref = parseProfileId(targetProfile.id);
    if (ref.source !== "isolated") {
      return;
    }

    // 先以 registry 为真相源移除条目，成功后再尽力清理磁盘——避免“磁盘已清但 registry 还在”的不一致。
    await this.updateRegistry((registry) => {
      const storedProfile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
      const copiedIds = new Set(copiedExtensions.map((extension) => extension.id));
      storedProfile.migratedExtensions = (storedProfile.migratedExtensions || []).filter(
        (extension) => !copiedIds.has(extension.id)
      );
    });

    // registry 已更新，再清理磁盘上已复制的扩展目录（失败仅告警，不影响已完成的回滚）。
    const migratedExtensionsDir = path.join(targetProfile.path, "Migrated Extensions");
    for (const extension of copiedExtensions) {
      // 防御：扩展 id 来自扫描结果，跳过异常格式，避免拼出越界路径。
      if (!isSafePathSegment(extension.sourceExtensionId)) {
        continue;
      }
      const extensionDir = path.join(migratedExtensionsDir, extension.sourceExtensionId);
      try {
        await fs.rm(extensionDir, { recursive: true, force: true });
      } catch (error) {
        console.warn(
          `[profilepilot] 回滚迁移时清理磁盘文件失败：${extension.name} (${extension.sourceExtensionId})`,
          error
        );
      }
    }
  }

  private async removeMigratedExtensionReference(profile: PublicProfile, extensionId: string): Promise<void> {
    if (profile.source !== "isolated") {
      return;
    }

    const ref = parseProfileId(profile.id);
    if (ref.source !== "isolated") {
      return;
    }

    await this.updateRegistry((registry) => {
      const storedProfile = this.findIsolatedProfile(registry, this.requireIsolatedId(ref));
      storedProfile.migratedExtensions = (storedProfile.migratedExtensions || []).filter(
        (extension) => extension.sourceExtensionId !== extensionId && extension.id !== makeStoredMigratedExtensionId(extensionId)
      );
    });
  }

  private async resolveAccountSyncLocation(
    profile: PublicProfile,
    ensureProfilePath: boolean
  ): Promise<AccountSyncDataLocation> {
    if (profile.source === "native") {
      return {
        userDataPath: nativeChromeUserDataDir(),
        profilePath: profile.path,
        profileDirName: profile.dirName
      };
    }

    const rootPath = profile.path;
    const defaultProfilePath = path.join(rootPath, "Default");
    const rootScore = await accountSyncDataScore(rootPath);
    const defaultScore = await accountSyncDataScore(defaultProfilePath);
    const profilePath = defaultScore > 0 || rootScore === 0 ? defaultProfilePath : rootPath;

    if (ensureProfilePath) {
      await fs.mkdir(profilePath, { recursive: true });
    }

    return {
      userDataPath: rootPath,
      profilePath,
      profileDirName: chromeProfileDirName(rootPath, profilePath)
    };
  }

  private findIsolatedProfile(registry: Registry, id: string): StoredProfile {
    const profile = registry.profiles.find((item) => item.id === id);
    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    }

    return profile;
  }

  private isolatedProfilePath(profile: StoredProfile): string {
    return path.join(this.profilesDir, profile.dirName);
  }

  private async getPublicProfile(profileId: string): Promise<PublicProfile> {
    const expectedId = this.expectedPublicProfileId(profileId);
    const state = await this.getState();
    const profile = state.profiles.find((item) => item.id === expectedId);

    if (!profile) {
      throw new ProfileManagerError("没有找到这个 Profile。", "PROFILE_NOT_FOUND");
    }

    return profile;
  }

  private expectedPublicProfileId(profileId: string): string {
    const ref = parseProfileId(profileId);
    return (
      ref.source === "native"
        ? makeNativeProfileId(ref.dirName)
        : ref.source === "isolated-sub"
          ? makeIsolatedSubProfileId(ref.parentId, ref.dirName)
          : makeIsolatedProfileId(this.requireIsolatedId(ref))
    );
  }

  private rememberProfilesForFocus(profiles: PublicProfile[]): void {
    this.focusProfileCache = new Map(profiles.map((profile) => [profile.id, profile]));
    this.focusProfileCacheUpdatedAt = Date.now();
  }

  private getCachedProfileForFocus(profileId: string): PublicProfile | null {
    if (Date.now() - this.focusProfileCacheUpdatedAt > FOCUS_PROFILE_CACHE_TTL_MS) {
      return null;
    }

    const profile = this.focusProfileCache.get(this.expectedPublicProfileId(profileId));
    return profile?.running && profile.pids.length ? profile : null;
  }

  private async moveToTrash(sourcePath: string, dirName: string): Promise<string | null> {
    if (!(await exists(sourcePath))) {
      return null;
    }

    const trashRoot =
      process.platform === "darwin" ? path.join(os.homedir(), ".Trash") : path.join(this.dataDir, "trash");
    await fs.mkdir(trashRoot, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let targetPath = path.join(trashRoot, `${dirName}-${stamp}`);
    let counter = 1;
    while (await exists(targetPath)) {
      targetPath = path.join(trashRoot, `${dirName}-${stamp}-${counter}`);
      counter += 1;
    }

    await fs.rename(sourcePath, targetPath);
    return targetPath;
  }

  private async waitUntilProfileStops(profileId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      await sleep(150);
      const state = await this.getState();
      const profile = state.profiles.find((item) => item.id === profileId);
      if (!profile?.running) {
        return true;
      }
    }

    return false;
  }

  private async terminateCdpClient(pid: number): Promise<void> {
    this.signalPids([pid], "SIGTERM");
    if (await this.waitUntilPidGone(pid, 2500)) {
      return;
    }

    // 优雅退出超时，强制结束。
    this.signalPids([pid], "SIGKILL");
    if (!(await this.waitUntilPidGone(pid, 1500))) {
      throw new ProfileManagerError("无法结束这个驱动连接对应的进程，请手动处理。", "CDP_CLIENT_DISCONNECT_FAILED");
    }
  }

  private async canExportExtensionCookies(profileId: string): Promise<boolean> {
    if (this.customExportExtensionCookies) {
      const cookies = await this.customExportExtensionCookies(profileId).catch(() => null);
      return cookies !== null;
    }
    try {
      const status = await requestNativeControl(
        { requestId: `cookie-probe-${randomUUID()}`, method: "status" },
        nativeControlRoot(),
        2_500
      );
      const profiles = Array.isArray(status?.profiles) ? status.profiles : [];
      const match = profiles.find((entry: unknown) => isRecord(entry) && entry.profileId === profileId);
      return Boolean(match && match.connected === true);
    } catch {
      return false;
    }
  }

  private async exportExtensionCookiesFromProfile(
    profileId: string,
    domains?: string[],
    onFailure?: (error: unknown) => void
  ): Promise<ChromeCookieRecord[] | null> {
    try {
      if (this.customExportExtensionCookies) {
        const cookies = await this.customExportExtensionCookies(profileId, domains);
        return cookies ? filterCookiesByDomains(cookies, domains) : null;
      }
      const response = await requestNativeControl(
        {
          requestId: `cookies-export-${randomUUID()}`,
          profileId,
          method: "cookies.export",
          params: domains?.length ? { domains } : {}
        },
        nativeControlRoot(),
        15_000
      );
      const rawCookies = Array.isArray(response?.cookies)
        ? response.cookies
        : Array.isArray(response)
          ? response
          : null;
      return rawCookies ? filterCookiesByDomains(rawCookies as ChromeCookieRecord[], domains) : null;
    } catch (error) {
      if (this.customExportExtensionCookies && !onFailure) throw error;
      onFailure?.(error);
      return null;
    }
  }

  private async exportCdpCookiesFromPort(
    cdpPort: number,
    domains?: string[]
  ): Promise<CdpCookieRecord[] | null> {
    if (this.customExportCdpCookies) {
      const cookies = await this.customExportCdpCookies(cdpPort, domains);
      return cookies ? filterCookiesByDomains(cookies, domains) : null;
    }
    let client: CdpBrowserClient | null = null;
    try {
      const version = await requestCdpVersionInfo(cdpPort);
      if (!version.webSocketDebuggerUrl) {
        return null;
      }
      client = await CdpBrowserClient.connect(version.webSocketDebuggerUrl, 5_000);
      const response = await client.send<{ cookies?: CdpCookieRecord[] }>("Storage.getCookies", {}, 10_000);
      const cookies = Array.isArray(response?.cookies) ? response.cookies : [];
      return filterCookiesByDomains(cookies, domains);
    } catch {
      return null;
    } finally {
      client?.close();
    }
  }

  private async exportCookiesFromSourceProtocol(
    sourceProfile: PublicProfile,
    onFailure?: (error: unknown) => void
  ): Promise<{ cookies: CdpCookieParam[]; via: "extension" | "cdp" } | null> {
    if (sourceProfile.source === "native") {
      const exported = await this.exportExtensionCookiesFromProfile(sourceProfile.id, undefined, onFailure);
      if (!exported) return null;
      const cookies = exported
        .map((cookie) => chromeCookieToCdpCookieParam(cookie))
        .filter((cookie): cookie is CdpCookieParam => cookie !== null);
      return { cookies, via: "extension" };
    }
    if (sourceProfile.cdpPort !== null) {
      const exported = await this.exportCdpCookiesFromPort(sourceProfile.cdpPort);
      if (!exported) return null;
      const cookies = exported
        .map((cookie) => chromeCookieToCdpCookieParam(cookie as unknown as ChromeCookieRecord))
        .filter((cookie): cookie is CdpCookieParam => cookie !== null);
      return { cookies, via: "cdp" };
    }
    return null;
  }

  private async injectCookiesOverCdp(cdpPort: number, cookies: CdpCookieParam[]): Promise<void> {
    if (!cookies.length) return;
    if (this.customInjectCdpCookies) {
      await this.customInjectCdpCookies(cdpPort, cookies);
      return;
    }
    const version = await requestCdpVersionInfo(cdpPort);
    if (!version.webSocketDebuggerUrl) {
      throw new ProfileManagerError("无法获取目标 Gateway 浏览器的 CDP WebSocket 地址。", "CDP_WEBSOCKET_MISSING");
    }
    const client = await CdpBrowserClient.connect(version.webSocketDebuggerUrl, 5_000);
    try {
      await client.send("Storage.setCookies", { cookies }, 15_000);
    } finally {
      client.close();
    }
  }

  async stageLoginState(
    profileId: string,
    stagedState: StagedLoginState
  ): Promise<{
    deliveryMode: "live_cdp" | "staged_encrypted";
    cookiesApplied: number;
    originsApplied: number;
    originsSkipped: string[];
  }> {
    const state = await this.getState();
    const target = state.profiles.find((profile) => profile.id === profileId);
    if (!target) {
      throw new ProfileManagerError("没有找到目标 Profile。", "PROFILE_NOT_FOUND");
    }
    if (target.source !== "isolated") {
      throw new ProfileManagerError(
        "只允许向 ProfilePilot 独立 Profile 导入登录态。",
        "PROFILE_CLI_MANAGED_ONLY"
      );
    }
    if (target.running) {
      if (target.cdpPort === null) {
        throw new ProfileManagerError(
          `Profile“${target.name}”正在以普通模式运行，未开启 CDP。请先停止后再导入，或改用 --cdp 启动。`,
          "PROFILE_CDP_REQUIRED"
        );
      }
      const injected = await this.injectStagedStateOverCdp(target.cdpPort, stagedState);
      if (stagedState.replace === true) {
        await clearStagedLoginState(this.dataDir, target.id);
      }
      return {
        deliveryMode: "live_cdp",
        cookiesApplied: injected.cookiesApplied,
        originsApplied: injected.originsApplied,
        originsSkipped: injected.originsSkipped
      };
    }
    await writeStagedLoginState(this.dataDir, target.id, stagedState, this.cookieCipher, {
      requireEncryption: true,
      mergeExisting: stagedState.replace !== true
    });
    return {
      deliveryMode: "staged_encrypted",
      cookiesApplied: 0,
      originsApplied: 0,
      originsSkipped: []
    };
  }

  private readonly lastStagedConsumptionByProfileId = new Map<
    string,
    { cookiesApplied: number; originsApplied: number; originsSkipped: string[] }
  >();

  consumeLastStagedStateApplied(
    profileId: string
  ): { cookiesApplied: number; originsApplied: number; originsSkipped: string[] } | undefined {
    const key = profileId.replace(/^isolated:/, "");
    const found = this.lastStagedConsumptionByProfileId.get(key);
    this.lastStagedConsumptionByProfileId.delete(key);
    return found;
  }

  private async injectStagedStateOverCdp(
    cdpPort: number,
    state: StagedLoginState
  ): Promise<{ cookiesApplied: number; originsApplied: number; originsSkipped: string[] }> {
    if (this.customInjectCdpCookies && (!state.origins || state.origins.length === 0) && !state.replace) {
      if (state.cookies.length > 0) {
        await this.customInjectCdpCookies(cdpPort, state.cookies);
      }
      return { cookiesApplied: state.cookies.length, originsApplied: 0, originsSkipped: [] };
    }
    return injectLoginStateOverCdp(cdpPort, state);
  }

  private async consumeStagedCookiesOverCdp(profileId: string, cdpPort: number, reportLogin = false): Promise<number> {
    const key = profileId.replace(/^isolated:/, "");
    try {
      let applied = { cookiesApplied: 0, originsApplied: 0, originsSkipped: [] as string[] };
      const result = await consumeStagedLoginState(
        this.dataDir,
        profileId,
        async (state) => {
          const injected = await this.injectStagedStateOverCdp(cdpPort, state);
          applied = {
            cookiesApplied: injected.cookiesApplied,
            originsApplied: injected.originsApplied,
            originsSkipped: injected.originsSkipped
          };
        },
        this.cookieCipher,
        { requireEncryption: process.platform === "linux" }
      );
      this.lastStagedConsumptionByProfileId.set(key, applied);
      return result.cookies;
    } catch (error) {
      this.lastStagedConsumptionByProfileId.delete(key);
      if (!reportLogin) throw error;
      throw new ProfileManagerError(loginFailure("apply_failed").message, "LOGIN_APPLY_FAILED");
    }
  }
}

function defaultStagedCookieCipher(platform: NodeJS.Platform): StagedCookieCipher | null {
  const safe = electronSafeStorageCipher();
  if (safe && safe.isEncryptionAvailable()) {
    return safe;
  }
  if (platform === "linux") {
    return createLinuxStagedCookieCipher();
  }
  return safe;
}

function electronSafeStorageCipher(): StagedCookieCipher | null {
  if (
    !safeStorage ||
    typeof safeStorage.isEncryptionAvailable !== "function" ||
    typeof safeStorage.encryptString !== "function" ||
    typeof safeStorage.decryptString !== "function"
  ) {
    return null;
  }
  return {
    isEncryptionAvailable: () => {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encryptString: (plainText: string) => safeStorage.encryptString(plainText),
    decryptString: (encrypted: Buffer) => safeStorage.decryptString(encrypted)
  };
}

export function createProfileManager(
  onAgentTakeover?: (event: AgentTakeoverEvent) => void,
  onAgentOverlayReveal?: (event: AgentOverlayRevealEvent) => void,
  options: ProfileManagerOptions = {}
): ProfileManager {
  return new ProfileManager(process.env.CPM_DATA_DIR || defaultDataDir(), {
    onAgentTakeover,
    onAgentOverlayReveal
  }, options);
}

export function cloneProfileMode(
  platform: NodeJS.Platform,
  source: Pick<PublicProfile, "source">
): "windows-native-template" | "account-copy" {
  return platform === "win32" && source.source === "native" ? "windows-native-template" : "account-copy";
}

export function isWindowsCrossDataDirAccountSyncUnsupported(
  platform: NodeJS.Platform,
  source: Pick<PublicProfile, "userDataDir"> & { source?: PublicProfile["source"] },
  target: Pick<PublicProfile, "userDataDir"> & { source?: PublicProfile["source"] }
): boolean {
  if (platform !== "win32") {
    return false;
  }
  if (source.source === "isolated" && target.source === "isolated") {
    return false;
  }
  const sourceDir = path.win32.resolve(source.userDataDir).toLowerCase();
  const targetDir = path.win32.resolve(target.userDataDir).toLowerCase();
  return sourceDir !== targetDir;
}

function assertWindowsAccountSyncSupported(
  platform: NodeJS.Platform,
  source: Pick<PublicProfile, "userDataDir">,
  target: Pick<PublicProfile, "userDataDir">,
  allowCrossDataDir: boolean
): void {
  if (!allowCrossDataDir && isWindowsCrossDataDirAccountSyncUnsupported(platform, source, target)) {
    throw new ProfileManagerError(
      "Windows 无法把 Chrome 登录态可靠地复制到另一个 user-data-dir。请在独立 Agent 浏览器中登录一次；之后继续复用这个 Profile。",
      "WINDOWS_LOGIN_STATE_COPY_UNSUPPORTED"
    );
  }
}

export function shouldRestartCloneSource(
  platform: NodeJS.Platform,
  sourceRunning: boolean,
  source: PublicProfile["source"] = "isolated"
): boolean {
  return platform === "win32" && sourceRunning && source !== "native";
}

export function friendlyCloneError(error: unknown, sourceName: string, platform: NodeJS.Platform): unknown {
  const code = error && typeof error === "object" && "code" in error ? String(error.code || "") : "";
  if (platform !== "win32" || code !== "EBUSY") {
    return error;
  }
  return new ProfileManagerError(
    `Windows 仍在占用源 ${sourceName} 的浏览器数据。请完全退出这个 Chrome（包括后台进程）后重试。`,
    "CLONE_SOURCE_BUSY"
  );
}

// 为副本生成不与现有名字冲突的编号名：prefix-1、prefix-2…
function nextUniqueCloneName(prefix: string, used: Set<string>): string {
  let n = 1;
  let candidate = `${prefix}-${n}`;
  while (used.has(candidate)) {
    n += 1;
    candidate = `${prefix}-${n}`;
  }
  return candidate;
}

// 删除 Profile 时释放其快捷键。
function pruneQuickLaunchShortcuts(input: unknown, removedProfileId: string): Record<string, string> | null {
  const shortcuts = normalizeQuickLaunchShortcuts(input, undefined, process.platform);
  if (!Object.hasOwn(shortcuts, removedProfileId)) return null;
  delete shortcuts[removedProfileId];
  return shortcuts;
}
