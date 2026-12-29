import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import packageMetadata from "../../package.json";
import {
  googleLoginIncluded,
  googleLoginSkipped,
  isGoogleLoginCookie,
  loginProgress,
  type LoginNotice
} from "../shared/login-notice";
import type {
  AccountSyncCopiedItem,
  AccountSyncDiffResult,
  AccountSyncRecord,
  AccountSyncRequest,
  AccountSyncResult,
  AccountSyncSkippedItem,
  AppState,
  BrowserKind,
  ClonedProfileInfo,
  CloneProfilesRequest,
  CloneProfilesResult,
  PublicProfile,
  Registry,
  StoredProfile
} from "../shared/types";
import {
  accountSyncCopySpecs,
  accountSyncDataScore,
  accountSyncRecordKey,
  applyAccountSyncRecordBaseline,
  assertAccountSyncDiskSpace,
  clearStagedLoginState,
  collectAccountSyncPathStats,
  consumeStagedLoginState,
  copyAccountSyncPath,
  inspectAccountLocalStateDiff,
  inspectAccountSyncPathDiff,
  mergeAccountLocalStateValues,
  prepareAccountSyncPreferences,
  recoverInterruptedAccountSyncArtifactsForProfile,
  shouldApplyAccountDiffItem,
  snapshotAccountSyncExtensionPreferences,
  snapshotAccountSyncSourceFingerprints,
  stagedCookiesFilePath,
  summarizeAccountSyncDiff,
  writeStagedLoginState,
  type StagedCookieCipher,
  type StagedLoginState
} from "./account-sync";
import { writeAgentBrowserRuntimeProfilesSync, type AgentBrowserRuntimeProfile } from "./agent-browser-lease";
import {
  browserGatewayRoot,
  browserGatewaySocketPath,
  ensureBrowserGatewayDaemon,
  requestBrowserGateway,
  type GatewayControlResponse
} from "./browser-gateway-client";
import type { GatewayProfileBinding } from "./browser-gateway-control";
import { findAvailableCdpPort, isPortAvailable, normalizeCdpPortInput, waitForCdp } from "./cdp-client";
import { exportLoginStateOverCdp, injectLoginStateOverCdp } from "./cdp-login-state";
import {
  browserKindDisplayName,
  buildLinuxChromeLaunchArgs,
  cleanStaleSingletonLocks,
  makeIsolatedProfileId,
  makeNativeProfileId,
  nativeChromeUserDataDir,
  normalizeBrowserKind,
  parseProfileId,
  resolveBrowserExecutable,
  resolveLinuxDisplayMode,
  resolveXvfbExecutable,
  sanitizeGatewayChromeLaunchArgs,
  scanNativeChromeProfiles
} from "./chrome-launch";
import { DefaultTargetStore } from "./default-targets";
import {
  assertPathContainedNoSymlink,
  assertSafePathSegment,
  defaultDataDir,
  exists,
  makeSlug,
  normalizeProfile,
  normalizeProfileName,
  normalizeSafeRelativePath,
  readJsonFile,
  sleep,
  writeJsonFileAtomic
} from "./fs-util";
import type { AccountSyncCopyPlan, AccountSyncDataLocation } from "./internal-types";
import { createLinuxStagedCookieCipher } from "./linux-staged-cookie-cipher";
import { executeProfileClone, executeProfileImport, executeProfileSync } from "./profile-clone-sync-commands";
import { executeProfileFleetCommand } from "./profile-fleet-commands";
import type { ManagementProfileManager, ProfileManagementContext } from "./profile-management-commands";
import { ProfileManagerError } from "./profile-manager-error";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import {
  PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
  type ProfilePilotManagementCommand,
  type ProfilePilotManagementResponse
} from "./profilepilot-management-protocol";

const COOKIE_RELATIVE_PATHS = new Set<string>([
  "Cookies",
  "Cookies-journal",
  "Cookies-wal",
  path.join("Network", "Cookies"),
  path.join("Network", "Cookies-journal"),
  path.join("Network", "Cookies-wal")
]);

const RAW_LOGIN_STORAGE_RELATIVE_PATHS = new Set<string>([
  "Local Storage",
  "Session Storage",
  "IndexedDB",
  "Storage",
  "WebStorage",
  "databases",
  "SharedStorage",
  "SharedStorage-wal",
  "Account Web Data",
  "Account Web Data-journal",
  "Account Web Data-wal",
  "Accounts",
  "Sync Data",
  "Sync App Settings",
  "trusted_vault.pb",
  "Trust Tokens",
  "Trust Tokens-journal",
  "GCM Store",
  "DIPS",
  "DIPS-wal",
  "Web Data",
  "Web Data-journal",
  "Web Data-wal"
]);

const LINUX_NATIVE_KEYRING_WARNING =
  "Linux 桌面原生 Chrome（native:*）的 Cookie 可能由 GNOME Keyring / KWallet（v11）加密，直接复制目录到隔离/无头 Profile 时可能无法跨密钥环解密。若目标站点未保持登录，请在已运行的浏览器上使用 ppilot browser profile state export 导出加密登录态包导入，或在目标 Profile 中直接登录。";

const LINUX_STOPPED_GOOGLE_EXCLUSION_NOTICE =
  "源 Profile 当前未运行，无法按域名过滤原始 Cookie/登录存储库；为默认排除 Google/YouTube 登录态，本次已跳过原始 Cookie 与登录存储文件。如需同步其他站点登录态，请先启动源 Profile（开启 CDP）后再同步；如需全量包含 Google 原始数据，请显式传入 --include-google。";

export interface HeadlessServiceOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataDir?: string;
  cookieCipher?: StagedCookieCipher;
}

interface XvfbRecord {
  pid: number;
  display: string;
}

interface HeadlessProfileView {
  id: string;
  name: string;
  source: "isolated" | "native";
  browser_kind: BrowserKind;
  dir_name: string;
  path: string;
  running: boolean;
  cdp_port: number | null;
  fixed_cdp_port: number | null;
  hide_automation: boolean;
  agent_access: "allowed" | "blocked";
  manageable: boolean;
  is_agent_default?: boolean;
  created_at: string | null;
  last_launched_at: string | null;
  display_mode?: "headless" | "headed";
  display?: string | null;
}

export function isHeadlessLinuxCliMode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (env.PROFILEPILOT_HEADLESS_MODE === "1" || env.PROFILEPILOT_HEADLESS_MODE === "true") {
    return true;
  }
  if (env.PROFILEPILOT_HEADLESS_MODE === "0" || env.PROFILEPILOT_HEADLESS_MODE === "false") {
    return false;
  }
  return platform === "linux";
}

export function supportsHeadlessManagementCommand(command: ProfilePilotManagementCommand): boolean {
  return (
    command.action === "ping" ||
    command.action === "profile.list" ||
    command.action === "profile.default" ||
    command.action === "profile.get" ||
    command.action === "profile.create" ||
    command.action === "profile.rename" ||
    command.action === "profile.configure" ||
    command.action === "profile.start" ||
    command.action === "profile.stop" ||
    command.action === "profile.delete" ||
    command.action === "profile.clone" ||
    command.action === "profile.import" ||
    command.action === "profile.sync" ||
    command.action === "profile.sync_diff" ||
    command.action === "profile.state.stage"
  );
}

export class HeadlessProfileService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly dataDir: string;
  private readonly profilesDir: string;
  private readonly registryPath: string;
  private readonly effectivePlatform: NodeJS.Platform;
  private readonly cookieCipher: StagedCookieCipher;

  constructor(options: HeadlessServiceOptions = {}) {
    this.env = options.env || process.env;
    this.homeDir = options.homeDir
      ? path.resolve(options.homeDir)
      : resolveProfilePilotHomeDir(undefined, this.env);
    this.dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : this.env.CPM_DATA_DIR?.trim()
        ? path.resolve(this.env.CPM_DATA_DIR.trim())
        : defaultDataDir(this.env);
    this.profilesDir = path.join(this.dataDir, "profiles");
    this.registryPath = path.join(this.dataDir, "profiles.json");
    this.effectivePlatform =
      options.platform ||
      (this.env.PROFILEPILOT_HEADLESS_MODE === "1" || this.env.PROFILEPILOT_HEADLESS_MODE === "true"
        ? "linux"
        : process.platform);
    this.cookieCipher =
      options.cookieCipher ??
      createLinuxStagedCookieCipher({
        homeDir: this.homeDir,
        env: this.env,
        platform: this.effectivePlatform
      });
  }

  async execute(command: ProfilePilotManagementCommand): Promise<ProfilePilotManagementResponse> {
    const id = randomUUID();
    try {
      const data = await this.dispatch(command);
      return {
        version: PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
        id,
        ok: true,
        data
      };
    } catch (error) {
      const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
      return {
        version: PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: typeof candidate?.code === "string" ? candidate.code : "PROFILEPILOT_HEADLESS_ERROR",
          message: typeof candidate?.message === "string" ? candidate.message : String(error),
          ...(candidate?.details === undefined ? {} : { details: candidate.details })
        }
      };
    }
  }

  private async dispatch(command: ProfilePilotManagementCommand): Promise<unknown> {
    if (command.action === "ping") {
      const gateway = await this.probeGatewayStatus();
      return {
        service: "ProfilePilot",
        mode: "headless-linux",
        app_version: packageMetadata.version,
        protocol_version: PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION,
        pid: process.pid,
        data_dir: this.dataDir,
        gateway
      };
    }

    if (command.action === "profile.list") {
      const { profiles, defaultProfile } = await this.collectProfiles();
      return {
        defaultProfile,
        profiles: profiles.map((profile) => ({
          ...profile,
          is_agent_default: profile.id === defaultProfile?.id
        }))
      };
    }

    if (command.action === "profile.default") {
      const defaults = new DefaultTargetStore(this.dataDir);
      if (command.selector !== undefined) {
        if (command.selector === null) {
          defaults.setProfile(null);
        } else {
          const { profiles } = await this.collectProfiles();
          const target = this.resolveProfileView(profiles, command.selector);
          defaults.setProfile({ id: target.id, name: target.name });
        }
      }
      const { profiles, defaultProfile } = await this.collectProfiles();
      const matched = defaultProfile ? profiles.find((item) => item.id === defaultProfile.id) || null : null;
      return { saved: defaultProfile, profile: matched };
    }

    if (command.action === "profile.get") {
      const { profiles } = await this.collectProfiles();
      return { profile: this.resolveProfileView(profiles, command.selector) };
    }

    if (command.action === "profile.create") {
      const name = normalizeProfileName(command.name);
      const browserKind = normalizeBrowserKind(command.browserKind);
      await fs.mkdir(this.profilesDir, { recursive: true });
      const registry = await this.loadRegistry();
      const id = randomUUID();
      const dirName = `${makeSlug(name)}-${id.slice(0, 8)}`;
      const profilePath = path.join(this.profilesDir, dirName);
      const stored: StoredProfile = {
        id,
        name,
        dirName,
        browserKind,
        createdAt: new Date().toISOString(),
        lastLaunchedAt: null
      };
      await fs.mkdir(profilePath, { recursive: false });
      try {
        registry.profiles.push(stored);
        await this.saveRegistry(registry);
      } catch (error) {
        await fs.rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      await this.syncRuntimeProfiles(registry);
      const { profiles } = await this.collectProfiles();
      return {
        changed: true,
        profile: this.resolveProfileView(profiles, makeIsolatedProfileId(id))
      };
    }

    if (command.action === "profile.rename") {
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);
      const nextName = normalizeProfileName(command.name);
      const registry = await this.loadRegistry();
      const stored = this.findStoredProfile(registry, target.id);
      stored.name = nextName;
      await this.saveRegistry(registry);
      await this.syncRuntimeProfiles(registry);
      const after = await this.collectProfiles();
      return { changed: true, profile: this.resolveProfileView(after.profiles, target.id) };
    }

    if (command.action === "profile.configure") {
      if (typeof command.hideAutomation !== "boolean") {
        throw new ProfileManagerError("hideAutomation 必须是布尔值。", "PROFILE_BROWSER_SETTINGS_INVALID");
      }
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);
      const changed = target.hide_automation !== command.hideAutomation;
      const registry = await this.loadRegistry();
      const stored = this.findStoredProfile(registry, target.id);
      if (command.hideAutomation) stored.hideAutomation = true;
      else delete stored.hideAutomation;
      await this.saveRegistry(registry);
      const after = await this.collectProfiles();
      return {
        changed,
        restart_required: changed && target.running,
        profile: this.resolveProfileView(after.profiles, target.id)
      };
    }

    if (command.action === "profile.start") {
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);

      const requestedPort = command.cdpPort === undefined ? null : normalizeCdpPortInput(command.cdpPort);
      if (command.cdp === false && requestedPort !== null) {
        throw new ProfileManagerError("指定 cdpPort 时必须启用 CDP 启动。", "PROFILE_START_OPTIONS_INVALID");
      }

      if (target.running) {
        if (requestedPort !== null && target.cdp_port !== requestedPort) {
          throw new ProfileManagerError(
            `Profile“${target.name}”已在 CDP 端口 ${target.cdp_port} 运行，与请求的端口 ${requestedPort} 不一致。请先停止后再更换端口启动。`,
            "PROFILE_CDP_PORT_MISMATCH"
          );
        }
        let stagedStateApplied: { cookiesApplied: number; originsApplied: number; originsSkipped: string[] } | undefined;
        if (target.cdp_port !== null) {
          stagedStateApplied = await this.consumeStagedStateOverCdp(target.id, target.cdp_port);
        }
        return {
          changed: false,
          profile: target,
          ...(stagedStateApplied ? { staged_state_applied: stagedStateApplied } : {})
        };
      }

      const registry = await this.loadRegistry();
      const stored = this.findStoredProfile(registry, target.id);
      const browserKind = normalizeBrowserKind(stored.browserKind);
      const executable = resolveBrowserExecutable(browserKind, this.env, this.effectivePlatform);
      if (!executable) {
        throw new ProfileManagerError(
          `找不到可供启动的 ${browserKindDisplayName(browserKind)} 二进制。请安装 Google Chrome / Chromium，或设置 CHROME_BINARY。`,
          browserKind === "chrome" ? "CHROME_NOT_FOUND" : "BROWSER_NOT_FOUND"
        );
      }

      const displayResolution = resolveLinuxDisplayMode({
        headless: command.headless,
        headed: command.headed,
        xvfb: command.xvfb,
        noSandbox: command.noSandbox,
        env: this.env,
        platform: this.effectivePlatform
      });

      const reserved = new Set<number>();
      for (const candidate of registry.profiles) {
        if (candidate.id !== stored.id && candidate.fixedCdpPort) {
          reserved.add(candidate.fixedCdpPort);
        }
      }
      if (requestedPort !== null && reserved.has(requestedPort)) {
        throw new ProfileManagerError(`CDP 端口 ${requestedPort} 已被其他 Profile 预留。`, "CDP_PORT_RESERVED");
      }

      const preferredPort = requestedPort ?? stored.fixedCdpPort ?? stored.lastCdpPort ?? 9223;
      const cdpPort = requestedPort !== null
        ? requestedPort
        : await this.pickFreeUnreservedPort(preferredPort, reserved);

      if (!(await isPortAvailable(cdpPort))) {
        throw new ProfileManagerError(`CDP 端口 ${cdpPort} 已被占用。`, "CDP_PORT_IN_USE");
      }

      const safeDirName = assertSafePathSegment(stored.dirName, "Profile 目录名");
      const profilePath = path.join(this.profilesDir, safeDirName);
      await fs.mkdir(this.profilesDir, { recursive: true });
      await assertPathContainedNoSymlink(this.profilesDir, profilePath, { allowMissingTail: true });
      await fs.mkdir(profilePath, { recursive: true });
      await assertPathContainedNoSymlink(this.profilesDir, profilePath, { allowMissingTail: false });
      await cleanStaleSingletonLocks(profilePath);

      let xvfbRecord: XvfbRecord | null = null;
      const launchEnv: Record<string, string> = {};
      if (displayResolution.needsXvfb) {
        xvfbRecord = await this.startManagedXvfb(cdpPort);
        launchEnv.DISPLAY = xvfbRecord.display;
      } else if (displayResolution.display) {
        launchEnv.DISPLAY = displayResolution.display;
      }
      if (displayResolution.waylandDisplay) {
        launchEnv.WAYLAND_DISPLAY = displayResolution.waylandDisplay;
      }
      if (this.env.FAKE_CHROME_ARGS_FILE) {
        launchEnv.FAKE_CHROME_ARGS_FILE = this.env.FAKE_CHROME_ARGS_FILE;
      }

      const baseArgs = sanitizeGatewayChromeLaunchArgs([
        `--user-data-dir=${profilePath}`,
        "--no-first-run",
        ...(stored.hideAutomation === true ? ["--disable-blink-features=AutomationControlled"] : [])
      ], { env: this.env });
      const { args: chromeArgs } = buildLinuxChromeLaunchArgs(baseArgs, {
        headless: command.headless,
        headed: command.headed,
        xvfb: command.xvfb,
        noSandbox: command.noSandbox,
        env: { ...this.env, ...launchEnv },
        platform: this.effectivePlatform
      });

      try {
        await ensureBrowserGatewayDaemon({ homeDir: this.homeDir, env: this.env });
        await requestBrowserGateway({
          action: "launch-profile",
          profileId: makeIsolatedProfileId(stored.id),
          profileName: stored.name,
          publicPort: cdpPort,
          agentAccessDisabled: stored.agentAccessDisabled === true,
          executable,
          args: chromeArgs,
          ...(Object.keys(launchEnv).length ? { env: launchEnv } : {})
        }, { homeDir: this.homeDir, timeoutMs: 10_000 });
        await waitForCdp(cdpPort, 8_000, this.homeDir);
      } catch (error) {
        await requestBrowserGateway(
          { action: "unregister-profile", publicPort: cdpPort, closeChrome: true },
          { homeDir: this.homeDir, timeoutMs: 3_000 }
        ).catch(() => undefined);
        if (xvfbRecord) {
          this.stopManagedXvfb(cdpPort);
        }
        throw error;
      }

      stored.lastLaunchedAt = new Date().toISOString();
      stored.lastCdpPort = cdpPort;
      if (!stored.fixedCdpPort) {
        stored.fixedCdpPort = cdpPort;
      }
      await this.saveRegistry(registry);
      await this.syncRuntimeProfiles(registry);

      const stagedStateApplied = await this.consumeStagedStateOverCdp(makeIsolatedProfileId(stored.id), cdpPort);

      const after = await this.collectProfiles();
      const startedView = this.resolveProfileView(after.profiles, target.id);
      return {
        changed: true,
        staged_state_applied: stagedStateApplied,
        profile: {
          ...startedView,
          display_mode: displayResolution.mode,
          display: launchEnv.DISPLAY || displayResolution.waylandDisplay || null
        }
      };
    }

    if (command.action === "profile.stop") {
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);

      if (!target.running || target.cdp_port === null) {
        this.stopManagedXvfb(target.fixed_cdp_port ?? undefined);
        return { changed: false, profile: target };
      }

      const port = target.cdp_port;
      await requestBrowserGateway(
        { action: "unregister-profile", publicPort: port, closeChrome: true },
        { homeDir: this.homeDir, timeoutMs: 8_000 }
      ).catch(() => undefined);
      this.stopManagedXvfb(port);

      const registry = await this.loadRegistry();
      await this.syncRuntimeProfiles(registry);
      const after = await this.collectProfiles();
      return { changed: true, profile: this.resolveProfileView(after.profiles, target.id) };
    }

    if (command.action === "profile.delete") {
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);
      if (command.confirmed !== true) {
        throw new ProfileManagerError(
          `删除 Profile“${target.name}”需要显式确认。请重新执行并添加 --yes。`,
          "PROFILE_DELETE_CONFIRMATION_REQUIRED"
        );
      }
      if (target.running && target.cdp_port !== null) {
        await requestBrowserGateway(
          { action: "unregister-profile", publicPort: target.cdp_port, closeChrome: true },
          { homeDir: this.homeDir, timeoutMs: 8_000 }
        ).catch(() => undefined);
        this.stopManagedXvfb(target.cdp_port);
      }

      const registry = await this.loadRegistry();
      const stored = this.findStoredProfile(registry, target.id);
      const safeDirName = assertSafePathSegment(stored.dirName, "Profile 目录名");
      const profilePath = path.join(this.profilesDir, safeDirName);
      await assertPathContainedNoSymlink(this.profilesDir, profilePath, { allowMissingTail: true });
      registry.profiles = registry.profiles.filter((item) => item.id !== stored.id);
      await this.saveRegistry(registry);
      await fs.rm(profilePath, { recursive: true, force: true });
      await clearStagedLoginState(this.dataDir, target.id);
      const defaults = new DefaultTargetStore(this.dataDir);
      if (defaults.profile()?.id === target.id) {
        defaults.setProfile(null);
      }
      await this.syncRuntimeProfiles(registry);

      return {
        changed: true,
        deleted_profile: { ...target, running: false, cdp_port: null },
        recoverable: false,
        trash_path: null
      };
    }

    if (command.action === "profile.clone") {
      return executeProfileClone(command, this.createManagementContext(), this.effectivePlatform);
    }

    if (command.action === "profile.import") {
      return executeProfileImport(command, this.createManagementContext(), this.effectivePlatform);
    }

    if (command.action === "profile.sync") {
      return executeProfileSync(command, this.createManagementContext(), this.effectivePlatform);
    }

    if (command.action === "profile.sync_diff") {
      return executeProfileFleetCommand(command, this.createManagementContext());
    }

    if (command.action === "profile.state.stage") {
      const { profiles } = await this.collectProfiles();
      const target = this.resolveProfileView(profiles, command.selector);
      this.assertManageable(target);
      const staged = await this.stageLoginState(target.id, {
        cookies: Array.isArray(command.cookies) ? command.cookies : [],
        origins: Array.isArray(command.origins) ? command.origins : [],
        ...(command.replace === true ? { replace: true } : {})
      });
      const after = await this.collectProfiles();
      return {
        profile: this.resolveProfileView(after.profiles, target.id),
        ...staged
      };
    }

    throw new ProfileManagerError("无头 Linux 模式下不支持此管理命令。", "MANAGEMENT_COMMAND_UNSUPPORTED");
  }

  private async consumeStagedStateOverCdp(
    profileId: string,
    cdpPort: number
  ): Promise<{ cookiesApplied: number; originsApplied: number; originsSkipped: string[] }> {
    let applied = { cookiesApplied: 0, originsApplied: 0, originsSkipped: [] as string[] };
    await consumeStagedLoginState(
      this.dataDir,
      profileId,
      async (state) => {
        const result = await injectLoginStateOverCdp(cdpPort, state, { homeDir: this.homeDir });
        applied = {
          cookiesApplied: result.cookiesApplied,
          originsApplied: result.originsApplied,
          originsSkipped: result.originsSkipped
        };
      },
      this.cookieCipher,
      { requireEncryption: true }
    );
    return applied;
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
    const { profiles } = await this.collectProfiles();
    const target = this.resolveProfileView(profiles, profileId);
    this.assertManageable(target);

    if (target.running) {
      if (target.cdp_port === null) {
        throw new ProfileManagerError(
          `Profile“${target.name}”正在运行但未开启 CDP，无法直接注入登录态。`,
          "PROFILE_CDP_REQUIRED"
        );
      }
      const injected = await injectLoginStateOverCdp(target.cdp_port, stagedState, { homeDir: this.homeDir });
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

  private createManagementContext(): ProfileManagementContext {
    return {
      profileManager: this.createManagementProfileManager(),
      platform: this.effectivePlatform
    };
  }

  private createManagementProfileManager(): ManagementProfileManager {
    return {
      getState: () => this.getAppState(),
      setDefaultProfile: async (profileId) => {
        await this.dispatch({ action: "profile.default", selector: profileId });
      },
      createProfile: async (input) => {
        const name = typeof input === "string" ? input : input.name;
        const browserKind = typeof input === "string" ? undefined : input.browserKind;
        return this.createStoredProfile(name, browserKind);
      },
      renameProfile: async (profileId, name) => {
        await this.dispatch({ action: "profile.rename", selector: profileId, name });
      },
      configureProfileBrowser: async (profileId, hideAutomation) => {
        await this.dispatch({ action: "profile.configure", selector: profileId, hideAutomation });
      },
      launchProfile: async (profileId) => {
        await this.dispatch({ action: "profile.start", selector: profileId, cdp: true });
      },
      launchProfileWithCdp: async (profileId, portInput) => {
        await this.dispatch({
          action: "profile.start",
          selector: profileId,
          cdp: true,
          ...(portInput !== null && portInput !== undefined ? { cdpPort: portInput } : {})
        });
      },
      closeProfile: async (profileId) => {
        await this.dispatch({ action: "profile.stop", selector: profileId });
      },
      deleteProfile: async (profileId) => {
        const stateBefore = await this.getAppState();
        const deletedProfile = stateBefore.profiles.find((p) => p.id === profileId);
        await this.dispatch({ action: "profile.delete", selector: profileId, confirmed: true });
        const stateAfter = await this.getAppState();
        if (!deletedProfile) {
          throw new ProfileManagerError(`没有找到 Profile“${profileId}”。`, "PROFILE_NOT_FOUND");
        }
        return { deletedProfile, trashPath: null, state: stateAfter };
      },
      cloneProfiles: (request) => this.cloneProfiles(request),
      inspectAccountSyncDiff: (request) => this.inspectAccountSyncDiff(request),
      syncAccount: (request) => this.syncAccount(request),
      stageLoginState: (profileId, state) => this.stageLoginState(profileId, state)
    };
  }

  private async getAppState(): Promise<AppState> {
    const registry = await this.loadRegistry();
    const { profiles: views, defaultProfile } = await this.collectProfiles();
    const cloneCounts = new Map<string, number>();
    const storedById = new Map<string, StoredProfile>();
    for (const stored of registry.profiles) {
      storedById.set(makeIsolatedProfileId(stored.id), stored);
      if (stored.clonedFromProfileId) {
        cloneCounts.set(stored.clonedFromProfileId, (cloneCounts.get(stored.clonedFromProfileId) || 0) + 1);
      }
    }

    const nameById = new Map<string, string>();
    for (const view of views) {
      nameById.set(view.id, view.name);
    }

    const publicProfiles: PublicProfile[] = views.map((view) => {
      const stored = storedById.get(view.id);
      const userDataDir = view.source === "native" ? nativeChromeUserDataDir() : view.path;
      const profileDataPath = view.source === "native" ? view.path : path.join(view.path, "Default");
      const clonedFromId = stored?.clonedFromProfileId ?? null;
      return {
        id: view.id,
        name: view.name,
        source: view.source,
        browserKind: view.browser_kind,
        dirName: view.dir_name,
        path: view.path,
        userDataDir,
        profileDataPath,
        createdAt: view.created_at,
        lastLaunchedAt: view.last_launched_at,
        userName: null,
        isDefault: view.source === "native" && view.dir_name === "Default",
        deletable: view.manageable,
        running: view.running,
        windowActivation: "not_running",
        pids: [],
        cdpPort: view.cdp_port,
        cdpUrl: view.cdp_port ? `http://127.0.0.1:${view.cdp_port}` : null,
        fixedCdpPort: view.fixed_cdp_port,
        bifrostProxy: null,
        upstreamProxy: null,
        directConnection: false,
        listeningPorts: view.cdp_port ? [view.cdp_port] : [],
        pinnedToMini: false,
        quickLaunchShortcut: null,
        clonedFromProfileId: clonedFromId,
        clonedFromName: clonedFromId ? nameById.get(clonedFromId) ?? null : null,
        cloneCount: cloneCounts.get(view.id) ?? 0,
        projectTag: stored?.projectTag ?? null,
        agentAccessDisabled: view.agent_access === "blocked",
        hideAutomation: view.hide_automation,
        cdpClients: [],
        gatewayControl: null,
        agentBrowserOccupancy: null,
        livePrimaryUrl: null,
        liveTabCount: null,
        cdpContention: null,
        agentActivity: null
      };
    });

    const accountSyncRecords = Object.values(registry.accountSyncRecords || {});
    const runningProfiles = publicProfiles.filter((p) => p.running);
    const nativeCount = publicProfiles.filter((p) => p.source === "native").length;
    const isolatedCount = publicProfiles.filter((p) => p.source === "isolated").length;
    return {
      defaultProfile,
      platform: this.effectivePlatform,
      appTitle: "ProfilePilot",
      dataDir: this.dataDir,
      profilesDir: this.profilesDir,
      profiles: publicProfiles,
      nativeProfileCount: nativeCount,
      isolatedProfileCount: isolatedCount,
      nativeChromeProfiles: [],
      runningProfiles,
      currentProfile: runningProfiles[0] ?? null,
      chromeLauncher: resolveBrowserExecutable("chrome", this.env, this.effectivePlatform) || "",
      accountSyncRecords,
      externalInstances: [],
      miniProfileIds: [],
      miniProfileOrder: [],
      mainProfileOrder: [],
      agentOverlayEnabled: false,
      shellIntegration: {
        supported: false,
        installed: false,
        managed: false,
        path: "",
        error: null
      }
    };
  }

  private async createStoredProfile(
    rawName: string,
    rawBrowserKind?: BrowserKind,
    cloneMeta?: { clonedFromProfileId: string; fixedCdpPort?: number }
  ): Promise<StoredProfile> {
    const name = normalizeProfileName(rawName);
    const browserKind = normalizeBrowserKind(rawBrowserKind);
    await fs.mkdir(this.profilesDir, { recursive: true });
    const registry = await this.loadRegistry();
    const id = randomUUID();
    const dirName = `${makeSlug(name)}-${id.slice(0, 8)}`;
    const profilePath = path.join(this.profilesDir, dirName);
    const stored: StoredProfile = {
      id,
      name,
      dirName,
      browserKind,
      createdAt: new Date().toISOString(),
      lastLaunchedAt: null,
      ...(cloneMeta?.fixedCdpPort ? { fixedCdpPort: cloneMeta.fixedCdpPort } : {}),
      ...(cloneMeta?.clonedFromProfileId ? { clonedFromProfileId: cloneMeta.clonedFromProfileId } : {})
    };
    await fs.mkdir(profilePath, { recursive: false });
    try {
      registry.profiles.push(stored);
      await this.saveRegistry(registry);
    } catch (error) {
      await fs.rm(profilePath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    await this.syncRuntimeProfiles(registry);
    return stored;
  }

  private async resolveAccountSyncLocation(
    profile: PublicProfile,
    ensureProfilePath: boolean
  ): Promise<AccountSyncDataLocation> {
    if (profile.source === "native") {
      const safeNativeDir = assertSafePathSegment(profile.dirName, "原生 Profile 目录名");
      const userDataPath = nativeChromeUserDataDir();
      await assertPathContainedNoSymlink(userDataPath, profile.path, { allowMissingTail: false });
      return {
        userDataPath,
        profilePath: profile.path,
        profileDirName: safeNativeDir
      };
    }

    assertSafePathSegment(profile.dirName, "Profile 目录名");
    const rootPath = path.resolve(profile.path);
    await assertPathContainedNoSymlink(this.profilesDir, rootPath, { allowMissingTail: ensureProfilePath });
    if (ensureProfilePath) {
      await fs.mkdir(rootPath, { recursive: true });
      await assertPathContainedNoSymlink(this.profilesDir, rootPath, { allowMissingTail: false });
    }
    const defaultProfilePath = path.join(rootPath, "Default");
    await assertPathContainedNoSymlink(rootPath, defaultProfilePath, { allowMissingTail: true });

    const rootScore = await accountSyncDataScore(rootPath);
    const defaultScore = await accountSyncDataScore(defaultProfilePath);
    const profilePath = defaultScore > 0 || rootScore === 0 ? defaultProfilePath : rootPath;

    await assertPathContainedNoSymlink(rootPath, profilePath, { allowMissingTail: true });
    if (ensureProfilePath) {
      await fs.mkdir(profilePath, { recursive: true });
      await assertPathContainedNoSymlink(rootPath, profilePath, { allowMissingTail: false });
    }

    const relativeDir = path.relative(rootPath, profilePath);
    const profileDirName =
      !relativeDir || relativeDir === "." || relativeDir.startsWith("..") ? "Default" : path.basename(profilePath);
    return {
      userDataPath: rootPath,
      profilePath,
      profileDirName
    };
  }

  async inspectAccountSyncDiff(request: AccountSyncRequest): Promise<AccountSyncDiffResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步。", "INVALID_ACCOUNT_SYNC_PROFILES");
    }

    const state = await this.getAppState();
    const sourceProfile = state.profiles.find((p) => p.id === sourceProfileId);
    const targetProfile = state.profiles.find((p) => p.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }

    const sourceLocation = await this.resolveAccountSyncLocation(sourceProfile, false);
    const targetLocation = await this.resolveAccountSyncLocation(targetProfile, false);
    const accountSyncRecord =
      request.onlyChanged !== false
        ? state.accountSyncRecords.find(
            (record) => record.sourceProfileId === sourceProfileId && record.targetProfileId === targetProfileId
          ) || null
        : null;

    const fileItems = await Promise.all(
      accountSyncCopySpecs().map((spec) => inspectAccountSyncPathDiff(sourceLocation, targetLocation, spec))
    );
    const localStateItem = await inspectAccountLocalStateDiff(sourceLocation, targetLocation);
    const items = accountSyncRecord
      ? await applyAccountSyncRecordBaseline([...fileItems, localStateItem], sourceLocation, accountSyncRecord)
      : [...fileItems, localStateItem];

    return {
      sourceProfileId,
      targetProfileId,
      items,
      summary: summarizeAccountSyncDiff(items)
    };
  }

  async syncAccount(
    request: AccountSyncRequest,
    executionOptions: { skipGoogleLogin?: boolean } = {}
  ): Promise<AccountSyncResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const targetProfileId = String(request.targetProfileId || "");
    const launchTarget = Boolean(request.launchTarget);
    const onlyChanged = request.onlyChanged !== false;

    if (!sourceProfileId || !targetProfileId || sourceProfileId === targetProfileId) {
      throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步。", "INVALID_ACCOUNT_SYNC_PROFILES");
    }

    const state = await this.getAppState();
    const sourceProfile = state.profiles.find((p) => p.id === sourceProfileId);
    const targetProfile = state.profiles.find((p) => p.id === targetProfileId);
    if (!sourceProfile || !targetProfile) {
      throw new ProfileManagerError("没有找到源 Profile 或目标 Profile。", "PROFILE_NOT_FOUND");
    }
    if (targetProfile.source !== "isolated") {
      throw new ProfileManagerError(
        "只允许向 ProfilePilot 独立 Profile 同步账号数据。",
        "PROFILE_CLI_MANAGED_ONLY"
      );
    }

    const skipGoogle = Boolean(executionOptions.skipGoogleLogin) || request.includeGoogleLogin !== true;
    const isLinuxNativeSource = this.effectivePlatform === "linux" && sourceProfile.source === "native";

    let protocolExport: {
      cookies: StagedLoginState["cookies"];
      origins: StagedLoginState["origins"];
      excludedGoogleCount: number;
      excludedGoogleOriginCount: number;
      hasGoogleIncluded: boolean;
    } | null = null;

    if (sourceProfile.running && sourceProfile.cdpPort !== null) {
      const exported = await exportLoginStateOverCdp(sourceProfile.cdpPort, {
        homeDir: this.homeDir,
        includeGoogle: !skipGoogle
      });
      const hasGoogleIncluded =
        !skipGoogle &&
        (exported.cookies.some((cookie) => isGoogleLoginCookie(cookie)) ||
          exported.origins.some((entry) => isGoogleLoginCookie({ url: entry.origin })));
      protocolExport = {
        cookies: exported.cookies,
        origins: exported.origins,
        excludedGoogleCount: exported.excludedGoogleCount,
        excludedGoogleOriginCount: exported.excludedGoogleOriginCount,
        hasGoogleIncluded
      };
    }

    const buildLoginNotice = (applied: boolean, skippedRawGoogleStorage = false): LoginNotice | undefined => {
      if (protocolExport) {
        let notice = loginProgress(applied);
        if (protocolExport.excludedGoogleCount > 0 || protocolExport.excludedGoogleOriginCount > 0) {
          notice = googleLoginSkipped(notice, executionOptions.skipGoogleLogin ? "clone" : "sync");
        } else if (protocolExport.hasGoogleIncluded) {
          notice = googleLoginIncluded(notice);
        }
        return notice;
      }
      if (skippedRawGoogleStorage) {
        const suffix = isLinuxNativeSource ? ` ${LINUX_NATIVE_KEYRING_WARNING}` : "";
        return {
          status: "unverified",
          googleSkipped: true,
          message: `${LINUX_STOPPED_GOOGLE_EXCLUSION_NOTICE}${suffix}`
        };
      }
      if (isLinuxNativeSource) {
        return {
          status: "unverified",
          message: `${loginProgress(true).message} ${LINUX_NATIVE_KEYRING_WARNING}`
        };
      }
      return undefined;
    };

    const sourceLocation = await this.resolveAccountSyncLocation(sourceProfile, false);

    // Running source (CDP) + running target (CDP): hot-inject decrypted cookies + localStorage
    // directly over CDP without restarting target.
    if (protocolExport !== null && targetProfile.running && targetProfile.cdpPort !== null) {
      await injectLoginStateOverCdp(
        targetProfile.cdpPort,
        { cookies: protocolExport.cookies, origins: protocolExport.origins },
        { homeDir: this.homeDir }
      );

      const copiedItems: AccountSyncCopiedItem[] = [
        {
          label: "协议级登录态同步（CDP Cookies + localStorage）",
          relativePath: "Protocol / Storage.getCookies"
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
      const loginNotice = buildLoginNotice(true);
      return {
        sourceProfileId,
        targetProfileId,
        copiedItems,
        skippedItems,
        launchedTarget: false,
        restoredTargetTabs: 0,
        ...(loginNotice ? { loginNotice } : {}),
        state: await this.getAppState()
      };
    }

    const accountDiff = await this.inspectAccountSyncDiff(request);
    const accountDiffByPath = new Map(accountDiff.items.map((item) => [item.relativePath, item]));
    const hasDiskSourceItems = accountDiff.items.some((item) => item.status !== "source_missing");
    if (!hasDiskSourceItems && protocolExport === null) {
      throw new ProfileManagerError("源 Profile 里没有找到可同步的账号数据。", "ACCOUNT_SYNC_SOURCE_EMPTY");
    }

    if (targetProfile.running) {
      await this.dispatch({ action: "profile.stop", selector: targetProfile.id });
    }

    const targetLocation = await this.resolveAccountSyncLocation(targetProfile, true);
    await recoverInterruptedAccountSyncArtifactsForProfile(targetLocation.profilePath);

    const copiedItems: AccountSyncCopiedItem[] = [];
    const skippedItems: AccountSyncSkippedItem[] = [];
    const targetExtensionPreferences = await snapshotAccountSyncExtensionPreferences(targetLocation.profilePath);
    const copySpecs = accountSyncCopySpecs();
    const skipCookieFiles = protocolExport !== null || skipGoogle;
    const skipRawLocalStorage = protocolExport !== null || skipGoogle;
    const skipRawGoogleStorage = skipGoogle;
    let skippedRawGoogleStorageCount = 0;
    const copyPlans: AccountSyncCopyPlan[] = [];

    for (const [index, spec] of copySpecs.entries()) {
      const sourcePath = path.join(sourceLocation.profilePath, spec.relativePath);
      const diffItem = accountDiffByPath.get(spec.relativePath) || null;
      const sourceExists = diffItem?.status !== "source_missing" && (await exists(sourcePath));

      if (skipCookieFiles && COOKIE_RELATIVE_PATHS.has(spec.relativePath)) {
        if (sourceExists && protocolExport === null) {
          skippedRawGoogleStorageCount += 1;
        }
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason:
            protocolExport !== null
              ? "已改用协议级解密 Cookies 同步，跳过原始加密 Cookie 文件"
              : "默认排除 Google/YouTube 登录态：源 Profile 未运行无法按域名过滤，已跳过原始 Cookie 文件（启动源 Profile 走 CDP 同步或加 --include-google）"
        });
        continue;
      }

      if (skipRawLocalStorage && spec.relativePath === "Local Storage") {
        if (sourceExists && protocolExport === null) {
          skippedRawGoogleStorageCount += 1;
        }
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason:
            protocolExport !== null
              ? "已改用协议级过滤后的 localStorage 同步，跳过未过滤的原始 Local Storage 目录"
              : "默认排除 Google/YouTube 登录态：源 Profile 未运行无法按域名过滤，已跳过原始 Local Storage（启动源 Profile 走 CDP 同步或加 --include-google）"
        });
        continue;
      }

      if (skipRawGoogleStorage && RAW_LOGIN_STORAGE_RELATIVE_PATHS.has(spec.relativePath)) {
        if (sourceExists) {
          skippedRawGoogleStorageCount += 1;
        }
        skippedItems.push({
          label: spec.label,
          relativePath: spec.relativePath,
          reason:
            "默认排除 Google/YouTube 登录态：已跳过未过滤的原始登录存储数据（如需包含请显式传入 --include-google）"
        });
        continue;
      }

      if (!sourceExists) {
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

      await assertPathContainedNoSymlink(sourceLocation.profilePath, sourcePath, { allowMissingTail: false });
      const targetPath = path.join(targetLocation.profilePath, normalizeSafeRelativePath(spec.relativePath));
      await assertPathContainedNoSymlink(targetLocation.profilePath, targetPath, { allowMissingTail: true });
      const stats = await collectAccountSyncPathStats(sourcePath);
      copyPlans.push({ spec, index, sourcePath, targetPath, stats });
    }

    await assertAccountSyncDiskSpace(targetLocation.profilePath, copyPlans);

    for (const plan of copyPlans) {
      await copyAccountSyncPath(
        plan.sourcePath,
        plan.targetPath,
        undefined,
        undefined,
        undefined,
        plan.stats,
        (stagingPath) => prepareAccountSyncPreferences(stagingPath, plan.spec.relativePath, targetExtensionPreferences),
        targetLocation.profilePath
      );
      copiedItems.push({
        label: plan.spec.label,
        relativePath: plan.spec.relativePath
      });
    }

    const localStateDiff = accountDiffByPath.get("Local State") || null;
    if (skipRawGoogleStorage) {
      if (localStateDiff && localStateDiff.status !== "source_missing") {
        skippedRawGoogleStorageCount += 1;
      }
      skippedItems.push({
        label: "浏览器账号状态",
        relativePath: "Local State",
        reason: "默认排除 Google/YouTube 登录态：已跳过包含 Google 账号元数据的 Local State（如需包含请显式传入 --include-google）"
      });
    } else {
      const shouldMergeLocalState = shouldApplyAccountDiffItem(localStateDiff, onlyChanged);
      const localStateMerged = shouldMergeLocalState
        ? await mergeAccountLocalStateValues(sourceLocation, targetLocation)
        : false;
      if (localStateMerged || (shouldMergeLocalState && localStateDiff?.status === "target_missing")) {
        copiedItems.push({
          label: "浏览器账号状态",
          relativePath: "Local State"
        });
      } else {
        skippedItems.push({
          label: "浏览器账号状态",
          relativePath: "Local State",
          reason: localStateDiff?.reason || "源 Profile 中没有生成，本次无需同步"
        });
      }
    }

    if (protocolExport !== null) {
      await writeStagedLoginState(
        this.dataDir,
        targetProfile.id,
        { cookies: protocolExport.cookies, origins: protocolExport.origins },
        this.cookieCipher,
        { requireEncryption: true, mergeExisting: true }
      );
      copiedItems.push({
        label: "协议级登录态暂存（已加密）",
        relativePath: "Protocol / Storage.getCookies"
      });
    }

    skippedItems.push({
      label: "插件安装状态",
      relativePath: "Preferences / Secure Preferences",
      reason: "账号同步已保留目标 Profile 原有插件状态，未复制源 Profile 的插件安装记录"
    });

    let launchedTarget = false;
    let stagedApplied = false;
    if (launchTarget) {
      await this.dispatch({ action: "profile.start", selector: targetProfile.id, cdp: true });
      launchedTarget = true;
      stagedApplied = protocolExport !== null;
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

    const loginNotice = buildLoginNotice(stagedApplied, skippedRawGoogleStorageCount > 0);
    return {
      sourceProfileId,
      targetProfileId,
      copiedItems,
      skippedItems,
      launchedTarget,
      restoredTargetTabs: 0,
      ...(loginNotice ? { loginNotice } : {}),
      state: await this.getAppState()
    };
  }

  async cloneProfiles(request: CloneProfilesRequest): Promise<CloneProfilesResult> {
    const sourceProfileId = String(request.sourceProfileId || "");
    const count = Math.floor(Number(request.count));
    if (!Number.isInteger(count) || count < 1 || count > 20) {
      throw new ProfileManagerError("副本份数必须是 1-20 之间的整数。", "INVALID_CLONE_COUNT");
    }
    if (request.includeExtensions === true) {
      throw new ProfileManagerError(
        "无头 Linux 模式暂不支持插件迁移（--include-extensions）。请省略该参数后重试。",
        "HEADLESS_EXTENSIONS_UNSUPPORTED"
      );
    }
    const launchAfter = Boolean(request.launchAfter);

    const state = await this.getAppState();
    const source = state.profiles.find((p) => p.id === sourceProfileId);
    if (!source) {
      throw new ProfileManagerError("没有找到作为模板或副本来源的 Profile。", "PROFILE_NOT_FOUND");
    }

    const prefix = normalizeProfileName(request.namePrefix || source.name).slice(0, 70);
    let nextPortSeed = normalizeCdpPortInput(request.basePort) ?? 9223;
    const usedNames = new Set(state.profiles.map((p) => p.name));
    const created: ClonedProfileInfo[] = [];

    for (let i = 0; i < count; i += 1) {
      let n = 1;
      let name = `${prefix}-${n}`;
      while (usedNames.has(name)) {
        n += 1;
        name = `${prefix}-${n}`;
      }
      usedNames.add(name);

      const registry = await this.loadRegistry();
      const reserved = new Set<number>();
      for (const candidate of registry.profiles) {
        if (candidate.fixedCdpPort) reserved.add(candidate.fixedCdpPort);
      }
      const port = await this.pickFreeUnreservedPort(nextPortSeed, reserved);
      nextPortSeed = port + 1;

      const createdProfile = await this.createStoredProfile(name, normalizeBrowserKind(source.browserKind), {
        clonedFromProfileId: source.id,
        fixedCdpPort: port
      });
      const targetId = makeIsolatedProfileId(createdProfile.id);

      try {
        const sync = await this.syncAccount(
          { sourceProfileId: source.id, targetProfileId: targetId, launchTarget: false, onlyChanged: false },
          { skipGoogleLogin: true }
        );
        let launched = false;
        let loginNotice = sync.loginNotice;
        if (launchAfter) {
          await this.dispatch({ action: "profile.start", selector: targetId, cdp: true, cdpPort: port });
          launched = true;
          if (loginNotice && loginNotice.status === "pending") {
            const refreshed = loginProgress(true);
            loginNotice = loginNotice.googleSkipped
              ? googleLoginSkipped(refreshed, "clone")
              : loginNotice.googleIncluded
                ? googleLoginIncluded(refreshed)
                : refreshed;
          }
        }
        created.push({
          profileId: targetId,
          name,
          port,
          launched,
          ...(loginNotice ? { loginNotice } : {})
        });
      } catch (error) {
        await this.dispatch({ action: "profile.delete", selector: targetId, confirmed: true }).catch(() => undefined);
        throw error;
      }
    }

    return {
      sourceProfileId: source.id,
      created,
      state: await this.getAppState()
    };
  }

  private async recordAccountSync(record: AccountSyncRecord): Promise<void> {
    const registry = await this.loadRegistry();
    const records = { ...(registry.accountSyncRecords || {}) };
    records[accountSyncRecordKey(record.sourceProfileId, record.targetProfileId)] = record;
    registry.accountSyncRecords = records;
    await this.saveRegistry(registry);
  }

  private async probeGatewayStatus(): Promise<{
    running: boolean;
    pid: number | null;
    protocol_version: number | null;
    ports: number[];
    managed_ports: number[];
    socket_path: string;
  }> {
    const socketPath = browserGatewaySocketPath(this.homeDir, this.env);
    try {
      const ping = await requestBrowserGateway({ action: "ping" }, { homeDir: this.homeDir, timeoutMs: 1_500 });
      return {
        running: ping.shuttingDown !== true,
        pid: typeof ping.pid === "number" ? ping.pid : null,
        protocol_version: typeof ping.protocolVersion === "number" ? ping.protocolVersion : null,
        ports: Array.isArray(ping.ports) ? ping.ports.map(Number).filter(Number.isFinite) : [],
        managed_ports: Array.isArray(ping.managedPorts) ? ping.managedPorts.map(Number).filter(Number.isFinite) : [],
        socket_path: socketPath
      };
    } catch {
      return {
        running: false,
        pid: null,
        protocol_version: null,
        ports: [],
        managed_ports: [],
        socket_path: socketPath
      };
    }
  }

  private async readGatewayActiveProfiles(): Promise<Map<string, GatewayProfileBinding>> {
    const byId = new Map<string, GatewayProfileBinding>();
    try {
      const status = await requestBrowserGateway({ action: "status" }, { homeDir: this.homeDir, timeoutMs: 1_500 });
      const activePorts = new Set(Array.isArray(status.ports) ? status.ports.map(Number) : []);
      const state = status.state as { profiles?: GatewayProfileBinding[] } | undefined;
      for (const binding of state?.profiles || []) {
        if (binding?.profileId && activePorts.has(binding.publicPort)) {
          byId.set(binding.profileId, binding);
        }
      }
    } catch {
      // Gateway daemon is not running yet.
    }
    return byId;
  }

  private async collectProfiles(): Promise<{
    profiles: HeadlessProfileView[];
    defaultProfile: { id: string; name: string } | null;
  }> {
    const registry = await this.loadRegistry();
    const activeById = await this.readGatewayActiveProfiles();
    const profiles: HeadlessProfileView[] = [];

    for (const stored of registry.profiles) {
      if (!stored.dirName || stored.dirName.includes("/") || stored.dirName.includes("\\") || stored.dirName === "." || stored.dirName === "..") {
        continue;
      }
      const id = makeIsolatedProfileId(stored.id);
      const binding = activeById.get(id);
      profiles.push({
        id,
        name: stored.name,
        source: "isolated",
        browser_kind: normalizeBrowserKind(stored.browserKind),
        dir_name: stored.dirName,
        path: path.join(this.profilesDir, stored.dirName),
        running: Boolean(binding),
        cdp_port: binding ? binding.publicPort : null,
        fixed_cdp_port: stored.fixedCdpPort ?? null,
        hide_automation: stored.hideAutomation === true,
        agent_access: stored.agentAccessDisabled === true ? "blocked" : "allowed",
        manageable: true,
        created_at: stored.createdAt,
        last_launched_at: stored.lastLaunchedAt
      });
    }

    // Best-effort read-only discovery of native Linux Chrome profiles if present.
    if (this.effectivePlatform === "linux" && !this.env.CPM_DATA_DIR) {
      try {
        const nativeProfiles = await scanNativeChromeProfiles();
        for (const nativeProfile of nativeProfiles) {
          profiles.push({
            id: makeNativeProfileId(nativeProfile.dirName),
            name: nativeProfile.name,
            source: "native",
            browser_kind: "chrome",
            dir_name: nativeProfile.dirName,
            path: nativeProfile.path,
            running: false,
            cdp_port: null,
            fixed_cdp_port: null,
            hide_automation: false,
            agent_access: "allowed",
            manageable: false,
            created_at: null,
            last_launched_at: null
          });
        }
      } catch {
        // Native Chrome config may not exist on a fresh headless server.
      }
    }

    const defaultProfile = new DefaultTargetStore(this.dataDir).profile();
    return { profiles, defaultProfile };
  }

  private async syncRuntimeProfiles(registry: Registry): Promise<void> {
    const activeById = await this.readGatewayActiveProfiles();
    const runtimeProfiles: AgentBrowserRuntimeProfile[] = [];
    for (const stored of registry.profiles) {
      const profileId = makeIsolatedProfileId(stored.id);
      const active = activeById.get(profileId);
      const cdpPort = active?.publicPort ?? stored.fixedCdpPort ?? stored.lastCdpPort;
      if (!cdpPort) continue;
      runtimeProfiles.push({
        profileId,
        profileName: stored.name,
        cdpPort,
        source: "isolated",
        running: Boolean(active),
        ...(stored.agentAccessDisabled === true ? { agentAccessDisabled: true } : {}),
        ...(stored.lastLaunchedAt ? { lastLaunchedAt: stored.lastLaunchedAt } : {})
      });
    }
    try {
      writeAgentBrowserRuntimeProfilesSync(runtimeProfiles, this.homeDir);
    } catch {
      // Best-effort catalog update.
    }
  }

  private resolveProfileView(profiles: HeadlessProfileView[], selector: string): HeadlessProfileView {
    const normalized = String(selector || "").trim();
    if (!normalized) {
      throw new ProfileManagerError("请提供 Profile 名称或 ID。", "PROFILE_SELECTOR_REQUIRED");
    }
    const byId = profiles.find((item) => item.id === normalized || item.id === `isolated:${normalized}`);
    if (byId) return byId;
    const byName = profiles.filter((item) => item.name === normalized);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new ProfileManagerError(`存在多个同名 Profile“${normalized}”，请改用 ID。`, "PROFILE_SELECTOR_AMBIGUOUS");
    }
    const byDir = profiles.filter((item) => item.dir_name === normalized);
    if (byDir.length === 1) return byDir[0];
    throw new ProfileManagerError(`没有找到 Profile“${normalized}”。`, "PROFILE_NOT_FOUND");
  }

  private assertManageable(profile: HeadlessProfileView): void {
    if (!profile.manageable) {
      throw new ProfileManagerError(
        `Profile“${profile.name}”不是 ProfilePilot 创建的独立 Profile，不能通过 CLI 修改。`,
        "PROFILE_CLI_MANAGED_ONLY"
      );
    }
  }

  private findStoredProfile(registry: Registry, profileId: string): StoredProfile {
    const ref = parseProfileId(profileId);
    const id = ref.source === "isolated" ? ref.id : profileId;
    const found = registry.profiles.find((item) => item.id === id);
    if (!found) {
      throw new ProfileManagerError(`没有找到 Profile“${profileId}”。`, "PROFILE_NOT_FOUND");
    }
    return found;
  }

  private async loadRegistry(): Promise<Registry> {
    const raw = await readJsonFile<Partial<Registry>>(this.registryPath);
    const profiles = Array.isArray(raw?.profiles)
      ? raw.profiles.map(normalizeProfile).filter((item): item is StoredProfile => Boolean(item))
      : [];
    return {
      profiles,
      ...(raw?.nativeProfiles ? { nativeProfiles: raw.nativeProfiles } : {}),
      ...(raw?.accountSyncRecords ? { accountSyncRecords: raw.accountSyncRecords } : {}),
      ...(raw?.miniProfileIds ? { miniProfileIds: raw.miniProfileIds } : {}),
      ...(raw?.miniProfileOrder ? { miniProfileOrder: raw.miniProfileOrder } : {}),
      ...(raw?.mainProfileOrder ? { mainProfileOrder: raw.mainProfileOrder } : {}),
      ...(raw?.quickLaunchShortcuts ? { quickLaunchShortcuts: raw.quickLaunchShortcuts } : {})
    };
  }

  private async saveRegistry(registry: Registry): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    await writeJsonFileAtomic(this.registryPath, registry);
  }

  private async pickFreeUnreservedPort(startPort: number, reserved: ReadonlySet<number>): Promise<number> {
    let candidate = Math.max(1024, startPort);
    while (candidate <= 65535) {
      while (reserved.has(candidate) && candidate <= 65535) candidate += 1;
      if (candidate > 65535) break;
      const port = await findAvailableCdpPort(candidate);
      if (!reserved.has(port)) return port;
      candidate = port + 1;
    }
    throw new ProfileManagerError("没有找到可用的 CDP 端口。", "NO_CDP_PORT_AVAILABLE");
  }

  private xvfbRecordPath(port: number): string {
    return path.join(browserGatewayRoot(this.homeDir, this.env), `xvfb-${port}.json`);
  }

  private async startManagedXvfb(port: number): Promise<XvfbRecord> {
    const xvfbBin = resolveXvfbExecutable(this.env, this.effectivePlatform);
    if (!xvfbBin) {
      throw new ProfileManagerError(
        "已请求有头模式（--headed / --xvfb），但当前环境没有 $DISPLAY / $WAYLAND_DISPLAY 且未安装 Xvfb。请安装 xvfb（如 sudo apt install xvfb），或设置 DISPLAY，或省略 --headed 以默认无头模式启动。",
        "XVFB_NOT_FOUND"
      );
    }
    let displayNum = 99;
    while (displayNum < 250) {
      if (!existsSync(`/tmp/.X${displayNum}-lock`) && !existsSync(`/tmp/.X11-unix/X${displayNum}`)) {
        break;
      }
      displayNum += 1;
    }
    if (displayNum >= 250) {
      throw new ProfileManagerError("没有可用的 Xvfb 显示编号（:99–:249 均已占用）。", "XVFB_NO_DISPLAY_AVAILABLE");
    }
    const display = `:${displayNum}`;
    const child = spawn(xvfbBin, [display, "-screen", "0", "1280x800x24", "-nolisten", "tcp"], {
      detached: true,
      stdio: "ignore"
    });
    let spawnError: Error | undefined;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.unref();

    const socketPath = `/tmp/.X11-unix/X${displayNum}`;
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const currentSpawnError = spawnError;
      if (currentSpawnError) {
        throw new ProfileManagerError(`启动 Xvfb 失败：${currentSpawnError.message}`, "XVFB_START_FAILED");
      }
      if (child.exitCode !== null) {
        throw new ProfileManagerError(`Xvfb 意外退出（exit ${child.exitCode}）。`, "XVFB_START_FAILED");
      }
      if (existsSync(socketPath)) {
        const record: XvfbRecord = { pid: child.pid || 0, display };
        const recordPath = this.xvfbRecordPath(port);
        await fs.mkdir(path.dirname(recordPath), { recursive: true, mode: 0o700 });
        writeFileSync(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
        return record;
      }
      await sleep(50);
    }
    if (child.pid) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // Ignore if already gone.
      }
    }
    throw new ProfileManagerError(`等待 Xvfb (${display}) 就绪超时。`, "XVFB_START_TIMEOUT");
  }

  private stopManagedXvfb(port?: number): void {
    if (!port) return;
    const recordPath = this.xvfbRecordPath(port);
    try {
      const parsed = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<XvfbRecord>;
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, "SIGTERM");
        } catch {
          // Already exited.
        }
      }
    } catch {
      // No managed Xvfb for this port.
    } finally {
      rmSync(recordPath, { force: true });
    }
  }
}

export async function runGatewayCli(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const json = args.includes("--json");
  const positionals = args.filter((arg) => arg !== "--json");
  const sub = positionals[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    io.stdout.write(`ppilot gateway · Standalone Browser Gateway Daemon (pure Node, no Electron required)

Usage:
  ppilot gateway start [--json]     Start (or verify) the local browser-gateway-daemon
  ppilot gateway status [--json]    Inspect daemon status, active CDP ports, and sessions
  ppilot gateway ping [--json]      Check daemon liveness and protocol version
  ppilot gateway stop [--json]      Gracefully stop the local browser-gateway-daemon
`);
    return 0;
  }

  const resolvedHome = homeDir ? path.resolve(homeDir) : resolveProfilePilotHomeDir(undefined, env);
  const socketPath = browserGatewaySocketPath(resolvedHome, env);

  const writeOut = (payload: Record<string, unknown>, human: string, isError = false): void => {
    const stream = isError ? io.stderr : io.stdout;
    if (json) stream.write(`${JSON.stringify(payload, null, 2)}\n`);
    else stream.write(`${human}\n`);
  };

  if (sub === "start") {
    try {
      const res = await ensureBrowserGatewayDaemon({ homeDir: resolvedHome, env });
      const payload = {
        ok: true,
        running: true,
        pid: res.pid ?? null,
        protocolVersion: res.protocolVersion ?? null,
        ports: Array.isArray(res.ports) ? res.ports : [],
        managedPorts: Array.isArray(res.managedPorts) ? res.managedPorts : [],
        socketPath
      };
      writeOut(
        payload,
        `ProfilePilot Gateway 运行中 · PID ${String(payload.pid ?? "?")} · Protocol v${String(payload.protocolVersion ?? "?")} · ${socketPath}`
      );
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeOut({ ok: false, error: { code: "GATEWAY_START_FAILED", message } }, `[ProfilePilot] Gateway 启动失败：${message}`, true);
      return 1;
    }
  }

  if (sub === "ping") {
    try {
      const res: GatewayControlResponse = await requestBrowserGateway({ action: "ping" }, { homeDir: resolvedHome, timeoutMs: 2_000 });
      const payload = {
        ok: true,
        running: res.shuttingDown !== true,
        pid: res.pid ?? null,
        protocolVersion: res.protocolVersion ?? null,
        ports: Array.isArray(res.ports) ? res.ports : [],
        managedPorts: Array.isArray(res.managedPorts) ? res.managedPorts : [],
        socketPath
      };
      writeOut(
        payload,
        `ProfilePilot Gateway 在线 · PID ${String(payload.pid ?? "?")} · Protocol v${String(payload.protocolVersion ?? "?")}`
      );
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeOut(
        { ok: false, running: false, socketPath, error: { code: "GATEWAY_UNAVAILABLE", message } },
        `[ProfilePilot] Gateway 未运行：${message}`,
        true
      );
      return 69;
    }
  }

  if (sub === "status") {
    try {
      const res = await requestBrowserGateway({ action: "status" }, { homeDir: resolvedHome, timeoutMs: 2_500 });
      const payload = {
        ok: true,
        running: res.shuttingDown !== true,
        pid: res.pid ?? null,
        protocolVersion: res.protocolVersion ?? null,
        ports: Array.isArray(res.ports) ? res.ports : [],
        managedPorts: Array.isArray(res.managedPorts) ? res.managedPorts : [],
        managedProfiles: Array.isArray(res.managedProfiles) ? res.managedProfiles : [],
        state: res.state ?? null,
        socketPath
      };
      writeOut(
        payload,
        `ProfilePilot Gateway 运行中 · PID ${String(payload.pid ?? "?")} · 活跃端口：${(payload.ports as number[]).join(", ") || "无"}`
      );
      return 0;
    } catch {
      writeOut(
        { ok: true, running: false, pid: null, ports: [], managedPorts: [], socketPath },
        `ProfilePilot Gateway 未运行 · ${socketPath}`
      );
      return 0;
    }
  }

  if (sub === "stop") {
    let targetPid: number | undefined;
    try {
      const ping = await requestBrowserGateway({ action: "ping" }, { homeDir: resolvedHome, timeoutMs: 1_500 });
      if (typeof ping.pid === "number") targetPid = ping.pid;
    } catch {
      writeOut({ ok: true, stopped: true, alreadyStopped: true, socketPath }, "ProfilePilot Gateway 未运行。");
      return 0;
    }
    try {
      await requestBrowserGateway({ action: "shutdown", expectedPid: targetPid }, { homeDir: resolvedHome, timeoutMs: 3_000 });
    } catch {
      // Shutdown closes the socket quickly.
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      try {
        await requestBrowserGateway({ action: "ping" }, { homeDir: resolvedHome, timeoutMs: 250 });
        await sleep(50);
      } catch {
        break;
      }
    }
    writeOut({ ok: true, stopped: true, pid: targetPid ?? null, socketPath }, "ProfilePilot Gateway 已停止。");
    return 0;
  }

  writeOut(
    { ok: false, error: { code: "INVALID_ARGUMENTS", message: `未知 gateway 子命令：${sub}` } },
    `[ProfilePilot] 未知 gateway 子命令：${sub}。用法：ppilot gateway <start|status|ping|stop> [--json]`,
    true
  );
  return 2;
}
