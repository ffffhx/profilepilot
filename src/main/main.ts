import { registerBrowserConnection } from "./browser-service/desktop";
import { createBrowserConnectionManagementService } from "./browser-extensions-management";
import type { BrowserServiceClient } from "./browser-service/client";
import { TASK_CHANNEL } from "../shared/tasks";
import { normalizeQuickLaunchShortcut } from "../shared/quick-launch-shortcut";
import { QuickLaunchShortcuts } from "./quick-launch-shortcuts";
import { promises as fs, watch, type FSWatcher } from "node:fs";
import { app, BrowserWindow, crashReporter, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, Notification, screen, session, shell, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Rectangle } from "electron";
import path from "node:path";
import { IPC_CHANNELS } from "../shared/ipc";
import { isWorkspaceShell, protectWorkspaceShell } from "./workspace-shell";
import { installWorkspaceDiagnostics } from "./workspace-diagnostics";
import { mainWindowInitialVisibility, waitForMainWindowFirstPaint } from "./main-window-first-paint";
import { registerTaskService } from "./tasks/ipc";
import { registerMobile } from "./mobile/ipc";
import type { MobileService } from "./mobile/service";
import { registerLocalApps } from "./local-apps/ipc";
import { registerDesktop } from "./desktop/ipc";
import { registerSkydive } from "./skydive/ipc";
import type { SkydiveService } from "./skydive/service";
import { registerGpui } from "./gpui/ipc";
import { registerFlows } from "./flow/ipc";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "./profilepilot-management-protocol";
import { WindowsInputRuntime, closeInputControl } from "./desktop/input-runtime";
import { initializeAppUpdates, finishRequestedAppUpdate, getAppUpdateStatus } from './app-update';
import { createRuntimeDesktopAdmission, createWindowsDesktopDiscovery } from "./desktop/runtime-admission";
import type { WindowsControlSample } from "./windows-platform";
import { closeWindowsSampler } from "./windows-sampler";
import type { DesktopStatus } from "../shared/desktop";
import type { DesktopService } from "./desktop/service";
import { registerPhones } from "./phones/ipc";
import type { PhonesService } from "./phones/service";
import type { TaskService } from "./tasks/service";
import type {
  AccountSyncDiffResult,
  AccountSyncRequest,
  AccountSyncResult,
  AgentOverlayRevealEvent,
  AgentTakeoverEvent,
  CloneProfilesRequest,
  CloneProfilesResult,
  CreateProfileInput,
  RefreshClonesResult,
  RecycleIdleClonesResult,
  LaunchClonesResult,
  AppState,
  BifrostSnapshot,
  BrowserDriverKind,
  CancelOperationRequest,
  CdpLiveView,
  CdpLiveViewOptions,
  ControlOperationRequest,
  DeleteProfileOptions,
  DeleteProfileResult,
  ExtensionDeleteResult,
  ExtensionMigrationDiffResult,
  ExtensionMigrationRequest,
  ExtensionMigrationResult,
  ExtensionScanResult,
  GlobalInstructionUpdateRequest,
  GlobalInstructionUndoRequest,
  GlobalInstructionsSnapshot,
  LaunchProfileOptions,
  OperationPauseSignal,
  OperationProgress,
  OperationProgressUpdate,
  ProfileAgentSettings,
  ProfileReadinessReceipt,
  ProfileReadinessRequest,
  ProfileProxyConfig,
  PublicProfile,
  TakeoverAgentConnectionsRequest,
  TakeoverAgentConnectionsResponse
} from "../shared/types";
import { captureCdpLiveView } from "./cdp-live-view";
import { startE2eDriver } from "./e2e-driver";
import { defaultDataDir } from "./fs-util";
import { StartupSettingsManager, createTestLoginItemApi } from "./startup-settings";
import { ShutdownCoordinator } from "./shutdown-coordinator";
import { ensureClaudeInstructionShell, readGlobalInstructions, undoGlobalInstruction, writeGlobalInstruction } from "./global-instructions";
import {
  inspectAgentIntegration,
  refreshAgentBrowserWrapperIfInstalled,
  setAgentSkillEnabled,
  setAgentWrapperEnabled,
  setProfilePilotCliEnabled,
  setProfilePilotCliSkillEnabled,
  setShellIntegrationEnabled
} from "./shell-integration";
import { APP_TITLE, createProfileManager } from "./profile-manager";
import { resolveSystemProxySnapshot } from "./system-proxy";
import {
  ensureBrowserGatewayDaemon,
  browserGatewayRoot,
  subscribeBrowserGatewayEvents,
  type GatewayEventSubscription
} from "./browser-gateway-client";
import { buildProfileReadinessReceipt } from "./profile-readiness";
import { resolveCanonicalSessionIdentity } from "./session-identity";
import {
  INPUT_GUARD_ACCESSIBILITY_SETTINGS_URL,
  requestInputGuardPermission
} from "./input-guard-companion";
import {
  executeProfilePilotManagementCommand,
  startProfilePilotManagementServer,
  type ProfilePilotManagementServerHandle
} from "./profilepilot-management-server";
import {
  initializeDiagnosticLogging,
  installProcessCrashLogging,
  startRuntimeStateTracking,
  stopRuntimeStateTracking,
  writeDiagnosticLog
} from "./diagnostic-log";

const E2E_DRIVER_SOCKET = process.env.CPM_E2E_DRIVER_SOCKET || "";
const IS_E2E_DRIVER_TEST = Boolean(E2E_DRIVER_SOCKET);
const IS_ELECTRON_SMOKE_TEST = process.env.CPM_ELECTRON_SMOKE_TEST === "1";
const IS_BACKGROUND_E2E = process.env.CPM_E2E_MODE === "background";
const START_IN_BACKGROUND = process.argv.includes("--background");
if (process.platform === "darwin" && (START_IN_BACKGROUND || IS_BACKGROUND_E2E)) {
  app.setActivationPolicy("accessory");
}
initializeDiagnosticLogging({ appVersion: app.getVersion() });
installProcessCrashLogging();
installElectronCrashLogging();
const windowsInputRuntime = process.platform === "win32" ? new WindowsInputRuntime() : undefined;
const profileManager = createProfileManager(broadcastAgentTakeover, revealAgentOverlayProfile,
  windowsInputRuntime ? { inputGuardFactory: windowsInputRuntime.browserGuard } : {});
let taskService: TaskService | undefined;
let browserConnection: BrowserServiceClient | undefined;
let phonesService: PhonesService | undefined;
let desktopService: DesktopService | undefined;
let skydiveService: SkydiveService | undefined;
let localAppsService: ReturnType<typeof registerLocalApps> | undefined;
let gpuiService: ReturnType<typeof registerGpui> | undefined;
let flowsService: ReturnType<typeof registerFlows> | undefined;
let mobileService: MobileService | undefined;
let startupSettingsManager: StartupSettingsManager;
let shutdownReason = "electron";
let appQuitting = false;
let mainWindow: BrowserWindow | null = null;
let mainWindowFirstPaint: ReturnType<typeof waitForMainWindowFirstPaint> | null = null;
let mainWindowAppearance = "";
let miniWindow: BrowserWindow | null = null;
let appTray: Tray | null = null;
let appWindowRequestsReady = false;
let pendingShowMainWindow = false;
let miniOutsideClickWindows: BrowserWindow[] = [];
let miniOutsideClickUpdateTimer: NodeJS.Timeout | null = null;
let miniWindowSaveTimer: NodeJS.Timeout | null = null;
const APP_ICON_PATH = path.join(__dirname, "../../public/assets/profilepilot-icon-512.png");
const APP_USER_MODEL_ID = "io.github.ffffhx.profilepilot";
// Windows Explorer needs a real ICO file outside app.asar for the taskbar/relaunch icon.
const WINDOW_ICON_PATH = process.platform === "win32"
  ? app.isPackaged
    ? path.join(process.resourcesPath, "icon.ico")
    : path.join(__dirname, "../../build/icon.ico")
  : APP_ICON_PATH;
// 整个界面的统一缩放系数（等比例放大字号/间距/控件）。想再大/再小只改这一个数。
const UI_ZOOM_FACTOR = 1.0;
const MINI_DOCK_SIZE = 80;
// 一键唤起 / 聚焦 Mini 面板的全局快捷键（macOS = Cmd+Shift+P）
const MINI_SUMMON_SHORTCUT = process.env.CPM_E2E_MINI_SHORTCUT || "CommandOrControl+Shift+P";
// Gateway 事件负责实时更新；低频全量扫描只校准外部变化。
const STATE_CALIBRATION_INTERVAL_MS = 30_000;
let quickLaunchShortcuts: QuickLaunchShortcuts | null = null;
let recordingShortcuts = false;
let shortcutSaveQueue: Promise<unknown> = Promise.resolve();
// 正在处理中的快捷键启动，防同一 profile 被连按重复拉起。
const inFlightQuickLaunch = new Set<string>();
// 名字 + 端口▸域名 + 「工具名 已连接」现在同排展示，360 不够放，加宽到 440。
const MINI_PANEL_WIDTH = 440;
// 面板高度自适应内容：初始用这个值（约 3 行的常见高度，尽量贴近首屏避免首次展开跳一下），
// 渲染端量好真实内容高度后通过 resizeMiniPanel 精确调整。
const MINI_PANEL_HEIGHT = 210;
const MINI_PANEL_MIN_HEIGHT = 120;
const MINI_WINDOW_MARGIN = 16;
const activeOperations = new Map<string, ActiveOperation>();
let miniWindowPanelOpen = false;
// 面板固定：开启后点击面板外不再收成 logo（不建覆盖窗），只有点「收起」/Esc 才收。随窗口位置一起持久化。
let miniPanelPinned = false;
// 当前面板高度（自适应）；resizeMiniPanel 会更新它，并被 miniPanelBoundsFromDockBounds 使用。
let miniPanelHeight = MINI_PANEL_HEIGHT;
let miniWindowDragState: { offsetX: number; offsetY: number } | null = null;
let gatewayEventSubscription: GatewayEventSubscription | null = null;
let gatewayStateWatcher: FSWatcher | null = null;
let gatewayEventReconnectTimer: NodeJS.Timeout | null = null;
let stateCalibrationTimer: NodeJS.Timeout | null = null;
let stateBroadcastTimer: NodeJS.Timeout | null = null;
let stateBroadcastInFlight = false;

function installElectronCrashLogging(): void {
  try {
    crashReporter.start({
      productName: APP_TITLE,
      uploadToServer: false,
      compress: false,
      globalExtra: {
        platform: process.platform,
        architecture: process.arch,
        packaged: String(app.isPackaged)
      }
    });
    writeDiagnosticLog("info", "electron", "crash_reporter.started", "Electron Crashpad 已启用（仅保存在本机，不上传）", {
      crashDumpsPath: app.getPath("crashDumps")
    });
  } catch (error) {
    writeDiagnosticLog("error", "electron", "crash_reporter.start_failed", "Electron Crashpad 启动失败", { error });
  }

  app.on("render-process-gone", (_event, webContents, details) => {
    writeDiagnosticLog(
      details.reason === "clean-exit" ? "info" : "error",
      "electron",
      "electron.renderer_gone",
      `渲染进程已退出：${details.reason}（退出码 ${details.exitCode}）`,
      { webContentsId: webContents.id, type: webContents.getType(), ...details }
    );
  });
  app.on("child-process-gone", (_event, details) => {
    writeDiagnosticLog(
      details.reason === "clean-exit" ? "info" : "error",
      "electron",
      "electron.child_process_gone",
      `${details.type} 子进程已退出：${details.reason}（退出码 ${details.exitCode}）`,
      details
    );
  });
  app.on("web-contents-created", (_event, webContents) => {
    webContents.on("preload-error", (_preloadEvent, preloadPath, error) => {
      writeDiagnosticLog("error", "electron", "electron.preload_error", "Preload 脚本出现未捕获异常", {
        webContentsId: webContents.id,
        preloadFile: path.basename(preloadPath),
        error
      });
    });
    webContents.on("unresponsive", () => {
      writeDiagnosticLog("warn", "electron", "electron.web_contents_unresponsive", "渲染界面失去响应", {
        webContentsId: webContents.id,
        type: webContents.getType()
      });
    });
    webContents.on("responsive", () => {
      writeDiagnosticLog("info", "electron", "electron.web_contents_responsive", "渲染界面已恢复响应", {
        webContentsId: webContents.id,
        type: webContents.getType()
      });
    });
  });
}
let stateBroadcastPending = false;
let stateCoordinatorStopping = false;
let managementServer: ProfilePilotManagementServerHandle | null = null;

interface ActiveOperation {
  controller: AbortController;
  pause: OperationPauseController;
}

class OperationPauseController implements OperationPauseSignal {
  private pausedValue = false;
  private waiters: Array<() => void> = [];

  get paused(): boolean {
    return this.pausedValue;
  }

  pause(): void {
    this.pausedValue = true;
  }

  resume(): void {
    if (!this.pausedValue) {
      return;
    }

    this.pausedValue = false;
    const waiters = this.waiters.splice(0);
    waiters.forEach((resolve) => resolve());
  }

  waitIfPaused(): Promise<void> {
    if (!this.pausedValue) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

function broadcastAgentTakeover(takeover: AgentTakeoverEvent): void {
  for (const windowRef of [mainWindow, miniWindow]) {
    if (windowRef && !windowRef.isDestroyed()) {
      windowRef.webContents.send(IPC_CHANNELS.agentTakeover, takeover);
    }
  }
  maybeShowAgentTakeoverNotification(takeover);
}

function broadcastAppState(state: AppState): void {
  quickLaunchShortcuts?.sync(Object.fromEntries(state.profiles.flatMap((profile) =>
    profile.quickLaunchShortcut ? [[profile.id, profile.quickLaunchShortcut]] : [])));
  for (const windowRef of [mainWindow, miniWindow]) {
    if (windowRef && !windowRef.isDestroyed() && !windowRef.webContents.isDestroyed()) {
      windowRef.webContents.send(IPC_CHANNELS.stateChanged, state);
    }
  }
}

async function updatedAppState(): Promise<AppState> {
  const state = await profileManager.refreshRuntime();
  // Cached workspaces need mutation results immediately, without waiting for a
  // filesystem watch or the periodic reconciliation scan.
  broadcastAppState(state);
  return state;
}

function publishProfileResult<T extends { state: AppState }>(result: T): T {
  broadcastAppState(result.state);
  scheduleAppStateBroadcast(0);
  return result;
}

function scheduleAppStateBroadcast(delayMs = 60): void {
  if (stateCoordinatorStopping) return;
  stateBroadcastPending = true;
  if (stateBroadcastTimer) return;
  stateBroadcastTimer = setTimeout(() => {
    stateBroadcastTimer = null;
    void refreshAndBroadcastAppState();
  }, delayMs);
}

async function refreshAndBroadcastAppState(): Promise<void> {
  if (stateCoordinatorStopping) return;
  if (stateBroadcastInFlight) {
    stateBroadcastPending = true;
    return;
  }
  stateBroadcastInFlight = true;
  stateBroadcastPending = false;
  try {
    broadcastAppState(await profileManager.refreshRuntime());
  } catch (error) {
    console.warn(`[state-coordinator] 状态校准失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    stateBroadcastInFlight = false;
    if (stateBroadcastPending) scheduleAppStateBroadcast(40);
  }
}

function connectGatewayEventStream(): void {
  if (stateCoordinatorStopping || gatewayEventSubscription) return;
  const subscription = subscribeBrowserGatewayEvents({
    onEvent: (message) => {
      const eventType = typeof message.controlEvent?.type === "string" ? message.controlEvent.type : "unknown";
      writeDiagnosticLog("info", "gateway", "control.event", `Gateway 状态事件：${eventType}`, message.controlEvent);
      const taskBinding = message.controlEvent?.profile;
      if (taskBinding?.ownerSessionId) taskService?.externalControl(taskBinding.ownerSessionId, taskBinding.ownership, taskBinding.sessionStatus, message.controlEvent?.reason);
      else if (taskBinding?.sessionStatus === "stopped" && message.controlEvent?.reason === "session-stopped") {
        const task = taskService?.store.data.tasks.find(task => task.port === taskBinding.publicPort && !["completed", "partial", "failed", "cancelled"].includes(task.status));
        if (task) taskService?.externalControl(task.sessionId, "user", "stopped", "session-stopped");
      }
      const targetChange = message.controlEvent?.targetChange;
      if (targetChange) {
        writeDiagnosticLog(
          "info",
          "gateway",
          "agent.target-mapped",
          "Gateway Agent 目标映射变更",
          {
            publicPort: message.controlEvent.profile.publicPort,
            profileId: message.controlEvent.profile.profileId,
            ...targetChange
          }
        );
      }
      scheduleAppStateBroadcast(40);
    },
    onDisconnect: () => {
      if (gatewayEventSubscription === subscription) gatewayEventSubscription = null;
      scheduleGatewayEventReconnect();
    }
  });
  gatewayEventSubscription = subscription;
  void subscription.ready.catch((error) => {
    console.warn(`[state-coordinator] Gateway 事件订阅失败：${error instanceof Error ? error.message : String(error)}`);
  });
}

function scheduleGatewayEventReconnect(delayMs = 1_000): void {
  if (stateCoordinatorStopping || gatewayEventReconnectTimer) return;
  gatewayEventReconnectTimer = setTimeout(() => {
    gatewayEventReconnectTimer = null;
    void ensureBrowserGatewayDaemon()
      .then((status) => {
        if (status.protocolUpgradeDeferred === true) {
          scheduleGatewayEventReconnect(STATE_CALIBRATION_INTERVAL_MS);
          return;
        }
        connectGatewayEventStream();
      })
      .catch(() => scheduleGatewayEventReconnect());
  }, delayMs);
}

function startStateCoordinator(): void {
  stateCoordinatorStopping = false;
  startGatewayStateWatcher();
  scheduleAppStateBroadcast(0);
  scheduleGatewayEventReconnect(0);
  if (!stateCalibrationTimer) {
    stateCalibrationTimer = setInterval(
      () => scheduleAppStateBroadcast(0),
      STATE_CALIBRATION_INTERVAL_MS
    );
  }
}

function startGatewayStateWatcher(): void {
  if (stateCoordinatorStopping || gatewayStateWatcher) return;
  try {
    gatewayStateWatcher = watch(browserGatewayRoot(), { persistent: false }, (_eventType, filename) => {
      if (!filename || String(filename).includes("state.json")) {
        scheduleAppStateBroadcast(40);
      }
    });
    gatewayStateWatcher.once("error", () => {
      gatewayStateWatcher?.close();
      gatewayStateWatcher = null;
    });
  } catch {
    // Gateway 目录尚未创建时由控制流订阅/30 秒校准兜底。
  }
}

function stopStateCoordinator(): void {
  stateCoordinatorStopping = true;
  gatewayEventSubscription?.close();
  gatewayEventSubscription = null;
  gatewayStateWatcher?.close();
  gatewayStateWatcher = null;
  if (gatewayEventReconnectTimer) clearTimeout(gatewayEventReconnectTimer);
  if (stateCalibrationTimer) clearInterval(stateCalibrationTimer);
  if (stateBroadcastTimer) clearTimeout(stateBroadcastTimer);
  gatewayEventReconnectTimer = null;
  stateCalibrationTimer = null;
  stateBroadcastTimer = null;
  stateBroadcastPending = false;
}

function maybeShowAgentTakeoverNotification(takeover: AgentTakeoverEvent): void {
  // Mini 可见时它已经会展示接管状态；这里跳过系统通知，避免同一接管动作双重提醒。
  if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) {
    return;
  }
  if (!Notification.isSupported()) {
    return;
  }

  const agent = takeover.agent || "AI";
  const session = takeover.sessionTitle || takeover.session || "未命名会话";
  try {
    const notification = new Notification({
      title: `已接管 ${takeover.profileName}`,
      body: `${agent} · ${session}`,
      icon: APP_ICON_PATH,
      silent: true
    });
    notification.on("click", () => {
      void showMainWindow();
    });
    notification.show();
  } catch {
    // 通知权限未授予、系统不支持或当前环境禁用时静默跳过。
  }
}

function revealAgentOverlayProfile(reveal: AgentOverlayRevealEvent): void {
  void showMainWindow().then(() => {
    const windowRef = mainWindow;
    if (!windowRef || windowRef.isDestroyed() || windowRef.webContents.isDestroyed()) {
      return;
    }

    const send = (): void => {
      if (!windowRef.isDestroyed() && !windowRef.webContents.isDestroyed()) {
        windowRef.webContents.send(IPC_CHANNELS.agentOverlayReveal, reveal);
      }
    };

    if (windowRef.webContents.isLoading()) {
      windowRef.webContents.once("did-finish-load", () => setTimeout(send, 0));
      return;
    }
    send();
  });
}

function operationId(key: string, profileId?: string): string {
  return `${key}:${profileId || "*"}`;
}

function miniWindowStatePath(): string {
  return path.join(process.env.CPM_DATA_DIR || defaultDataDir(), "mini-window.json");
}

interface MiniWindowPosition {
  x: number;
  y: number;
  dock?: boolean;
  panelPinned?: boolean;
}

function defaultMiniWindowDockBounds(): Rectangle {
  const workArea = screen.getPrimaryDisplay().workArea;
  return {
    x: workArea.x + workArea.width - MINI_DOCK_SIZE - MINI_WINDOW_MARGIN,
    y: workArea.y + MINI_WINDOW_MARGIN,
    width: MINI_DOCK_SIZE,
    height: MINI_DOCK_SIZE
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function normalizeMiniWindowDockBounds(saved: MiniWindowPosition | null): Rectangle {
  if (!saved) {
    return defaultMiniWindowDockBounds();
  }

  const savedX = saved.dock === false ? saved.x + MINI_PANEL_WIDTH - MINI_DOCK_SIZE : saved.x;
  const candidate = { x: savedX, y: saved.y, width: MINI_DOCK_SIZE, height: MINI_DOCK_SIZE };
  const workArea = screen.getDisplayMatching(candidate).workArea;
  return {
    x: clamp(candidate.x, workArea.x, workArea.x + workArea.width - MINI_DOCK_SIZE),
    y: clamp(candidate.y, workArea.y, workArea.y + workArea.height - MINI_DOCK_SIZE),
    width: MINI_DOCK_SIZE,
    height: MINI_DOCK_SIZE
  };
}

function miniDockBoundsFromWindowBounds(bounds: Rectangle): Rectangle {
  return {
    x: bounds.width > MINI_DOCK_SIZE ? bounds.x + bounds.width - MINI_DOCK_SIZE : bounds.x,
    y: bounds.y,
    width: MINI_DOCK_SIZE,
    height: MINI_DOCK_SIZE
  };
}

function clampMiniPanelHeight(height: number, dockBounds: Rectangle): number {
  const workArea = screen.getDisplayMatching(dockBounds).workArea;
  const maxHeight = workArea.height - MINI_WINDOW_MARGIN * 2;
  return Math.round(clamp(height, MINI_PANEL_MIN_HEIGHT, maxHeight));
}

function miniPanelBoundsFromDockBounds(dockBounds: Rectangle): Rectangle {
  const height = clampMiniPanelHeight(miniPanelHeight, dockBounds);
  const candidate = {
    x: dockBounds.x - (MINI_PANEL_WIDTH - MINI_DOCK_SIZE),
    y: dockBounds.y,
    width: MINI_PANEL_WIDTH,
    height
  };
  const workArea = screen.getDisplayMatching(dockBounds).workArea;
  return {
    x: clamp(candidate.x, workArea.x, workArea.x + workArea.width - MINI_PANEL_WIDTH),
    y: clamp(candidate.y, workArea.y, workArea.y + workArea.height - height),
    width: MINI_PANEL_WIDTH,
    height
  };
}

function clampMiniWindowBoundsToPoint(bounds: Rectangle, point: { x: number; y: number }): Rectangle {
  const workArea = screen.getDisplayNearestPoint(point).workArea;
  return {
    x: clamp(bounds.x, workArea.x, workArea.x + workArea.width - bounds.width),
    y: clamp(bounds.y, workArea.y, workArea.y + workArea.height - bounds.height),
    width: bounds.width,
    height: bounds.height
  };
}

function raiseMiniWindow(windowRef = miniWindow): void {
  if (!windowRef || windowRef.isDestroyed()) {
    return;
  }

  // 层级说明：floating 盖不住原生全屏 Space（skipTransformProcessType 保住 Dock 图标后，
  // App 是普通 Foreground 类型，floating 级窗口会被全屏 Space 挡掉）；screen-saver 层级
  // 足够高，配合 FullScreenAuxiliary 集合行为可以浮在全屏 App 之上。
  // 不用 "pop-up-menu"：之前实测它会把整个 App 变成 UIElement（无 Dock 图标）。
  windowRef.setAlwaysOnTop(true, "screen-saver");
  (windowRef as BrowserWindow & { moveTop?: () => void }).moveTop?.();
}

function closeMiniOutsideClickWindows(): void {
  if (miniOutsideClickUpdateTimer) {
    clearTimeout(miniOutsideClickUpdateTimer);
    miniOutsideClickUpdateTimer = null;
  }

  const windows = miniOutsideClickWindows.splice(0);
  windows.forEach((windowRef) => {
    if (!windowRef.isDestroyed()) {
      windowRef.close();
    }
  });
}

function clearMiniWindowBoundsSave(): void {
  if (miniWindowSaveTimer) {
    clearTimeout(miniWindowSaveTimer);
    miniWindowSaveTimer = null;
  }
}

function miniOutsideClickBounds(panelBounds: Rectangle): Rectangle[] {
  const workArea = screen.getDisplayMatching(panelBounds).workArea;
  const panelRight = panelBounds.x + panelBounds.width;
  const panelBottom = panelBounds.y + panelBounds.height;
  const workRight = workArea.x + workArea.width;
  const workBottom = workArea.y + workArea.height;
  const candidates: Rectangle[] = [
    {
      x: workArea.x,
      y: workArea.y,
      width: workArea.width,
      height: panelBounds.y - workArea.y
    },
    {
      x: workArea.x,
      y: panelBounds.y,
      width: panelBounds.x - workArea.x,
      height: panelBounds.height
    },
    {
      x: panelRight,
      y: panelBounds.y,
      width: workRight - panelRight,
      height: panelBounds.height
    },
    {
      x: workArea.x,
      y: panelBottom,
      width: workArea.width,
      height: workBottom - panelBottom
    }
  ];

  return candidates.filter((bounds) => bounds.width > 0 && bounds.height > 0);
}

function requestMiniWindowPanelClose(): void {
  // 面板固定时点外面不收起（此时本不该有覆盖窗，这里兜底）。
  if (miniPanelPinned) {
    return;
  }
  if (miniWindowPanelOpen) {
    notifyMiniWindowPanelOpen(false);
  }
}

function notifyMiniPanelPinned(): void {
  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed() || windowRef.webContents.isDestroyed()) {
    return;
  }

  windowRef.webContents.send(IPC_CHANNELS.miniPanelPinnedChanged, miniPanelPinned);
}

function setMiniPanelPinned(pinned: boolean): void {
  if (miniPanelPinned === pinned) {
    notifyMiniPanelPinned();
    return;
  }

  miniPanelPinned = pinned;
  notifyMiniPanelPinned();
  // 固定 → 撤掉全屏覆盖窗（否则会吃掉点面板外的第一下点击）；取消固定 → 恢复覆盖窗。
  if (miniWindowPanelOpen) {
    if (pinned) {
      closeMiniOutsideClickWindows();
    } else {
      scheduleMiniOutsideClickWindowsUpdate();
    }
  }
  const windowRef = miniWindow;
  if (windowRef && !windowRef.isDestroyed()) {
    void saveMiniWindowBounds(miniDockBoundsFromWindowBounds(windowRef.getBounds()));
  }
}

function showMiniOutsideClickWindows(): void {
  const windowRef = miniWindow;
  closeMiniOutsideClickWindows();
  if (!windowRef || windowRef.isDestroyed() || !windowRef.isVisible() || !miniWindowPanelOpen || miniPanelPinned) {
    return;
  }


  const html = encodeURIComponent(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html,
      body {
        width: 100%;
        height: 100%;
        margin: 0;
        background: transparent;
        cursor: default;
      }
    </style>
  </head>
  <body>
    <script>
      window.addEventListener("pointerdown", () => {
        window.profileManager?.requestMiniWindowPanelClose?.();
      });
    </script>
  </body>
</html>`);
  const overlayUrl = `data:text/html;charset=utf-8,${html}`;
  const overlays = miniOutsideClickBounds(windowRef.getBounds()).map((bounds) => {
    const overlayWindow = new BrowserWindow({
      ...bounds,
      // 同悬浮窗：面板类型才能盖住原生全屏 Space（见 createMiniWindow 说明）。
      type: "panel",
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: path.join(__dirname, "../preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });

    // 覆盖窗要垫在悬浮窗（screen-saver 层）之下、又要盖住全屏 App，跟随同一层级。
    overlayWindow.setAlwaysOnTop(true, "screen-saver");
    // 与悬浮窗一致：全屏 App 下也要能盖住，否则展开面板后「点外面收起」在全屏 Space 里失效。
    // skipTransformProcessType 同悬浮窗：避免 App 被切成 UIElement 丢掉 Dock 图标。
    overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    overlayWindow.on("closed", () => {
      miniOutsideClickWindows = miniOutsideClickWindows.filter((item) => item !== overlayWindow);
    });

    return overlayWindow;
  });
  miniOutsideClickWindows = overlays;

  // 先把 4 个覆盖窗都加载+显示（showInactive 不抢焦点），全部就绪后再把悬浮窗 raise 一次。
  // 之前是每个覆盖窗各 raise/focus 一次（共 4 次）→ 第一次展开会闪好几下。
  void Promise.all(
    overlays.map((overlayWindow) =>
      overlayWindow
        .loadURL(overlayUrl)
        .then(() => {
          if (!overlayWindow.isDestroyed()) {
            overlayWindow.showInactive();
          }
        })
        .catch(() => {
          // 覆盖窗是尽力而为，加载失败不影响主流程。
        })
    )
  ).then(() => {
    if (windowRef && !windowRef.isDestroyed()) {
      raiseMiniWindow(windowRef);
    }
  });
}

function scheduleMiniOutsideClickWindowsUpdate(): void {
  if (!miniWindowPanelOpen) {
    closeMiniOutsideClickWindows();
    return;
  }

  if (miniOutsideClickUpdateTimer) {
    clearTimeout(miniOutsideClickUpdateTimer);
  }
  miniOutsideClickUpdateTimer = setTimeout(() => {
    miniOutsideClickUpdateTimer = null;
    showMiniOutsideClickWindows();
  }, 80);
}

async function readMiniWindowPosition(): Promise<MiniWindowPosition | null> {
  try {
    const raw = await fs.readFile(miniWindowStatePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<MiniWindowPosition>;
    if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      return { x: Number(parsed.x), y: Number(parsed.y), dock: parsed.dock === true, panelPinned: parsed.panelPinned === true };
    }
  } catch {
    return null;
  }

  return null;
}

async function saveMiniWindowBounds(bounds: Rectangle): Promise<void> {
  const statePath = miniWindowStatePath();
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(
    statePath,
    `${JSON.stringify({ x: Math.round(bounds.x), y: Math.round(bounds.y), dock: true, panelPinned: miniPanelPinned }, null, 2)}\n`,
    "utf8"
  );
}

function saveMiniWindowBoundsSoon(bounds: Rectangle): void {
  clearMiniWindowBoundsSave();
  miniWindowSaveTimer = setTimeout(() => {
    miniWindowSaveTimer = null;
    void saveMiniWindowBounds(bounds);
  }, 180);
}

async function createMiniWindow(): Promise<BrowserWindow> {
  if (miniWindow && !miniWindow.isDestroyed()) {
    return miniWindow;
  }

  const savedPosition = await readMiniWindowPosition();
  miniPanelPinned = savedPosition?.panelPinned === true;
  const bounds = normalizeMiniWindowDockBounds(savedPosition);
  miniWindow = new BrowserWindow({
    ...bounds,
    // NSPanel：普通 Dock 应用的常规窗口无论层级多高都盖不住别人的原生全屏 Space，
    // 只有面板类窗口（Spotlight/Raycast 同款）可以，且不需要把 App 降级成无 Dock 图标的 Accessory。
    type: "panel",
    width: MINI_DOCK_SIZE,
    height: MINI_DOCK_SIZE,
    minWidth: MINI_DOCK_SIZE,
    minHeight: MINI_DOCK_SIZE,
    maxWidth: MINI_PANEL_WIDTH,
    maxHeight: MINI_PANEL_HEIGHT,
    resizable: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    title: `${APP_TITLE} Mini`,
    icon: WINDOW_ICON_PATH,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(__dirname, "../preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  raiseMiniWindow(miniWindow);
  // visibleOnFullScreen：让悬浮窗也能浮在「原生全屏 App（绿色按钮，独占一个 Space）」之上，
  // 否则用户全屏某个软件时悬浮窗就看不见了。层级仍用 "floating"（见 raiseMiniWindow 说明）。
  // skipTransformProcessType：Electron 默认实现 visibleOnFullScreen 时会把整个 App 切成
  // Accessory（UIElement），导致 Dock 图标消失；其实窗口只需要 FullScreenAuxiliary 集合行为，
  // 跳过进程类型转换即可保住 Dock 图标。
  miniWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  miniWindow.webContents.on("did-finish-load", () => {
    notifyMiniWindowPanelOpen(miniWindowPanelOpen);
    notifyMiniPanelPinned();
  });
  // 注意：不再用 blur 自动收起面板。失焦的来源太多（点“显示”把 Chrome 拉前、切窗口、
  // 展开时重排窗口等），会导致面板被意外收起。收起只由：① 点“收起”；② 点面板外面（覆盖窗）触发。
  miniWindow.on("moved", () => {
    const windowRef = miniWindow;
    if (windowRef && !windowRef.isDestroyed()) {
      if (miniWindowDragState) {
        return;
      }

      saveMiniWindowBoundsSoon(miniDockBoundsFromWindowBounds(windowRef.getBounds()));
      scheduleMiniOutsideClickWindowsUpdate();
    }
  });
  miniWindow.on("closed", () => {
    closeMiniOutsideClickWindows();
    clearMiniWindowBoundsSave();
    miniWindow = null;
  });

  await miniWindow.loadFile(path.join(__dirname, "../../public/index.html"), { query: { mode: "mini" } });
  await waitForMiniWindowFirstPaint(miniWindow, ".mini-logo-glyph");

  return miniWindow;
}

async function waitForMiniWindowFirstPaint(windowRef: BrowserWindow, selector = ".mini-logo-glyph, .mini-shell"): Promise<void> {
  if (windowRef.isDestroyed() || windowRef.webContents.isDestroyed()) {
    return;
  }

  try {
    await Promise.race([
      windowRef.webContents.executeJavaScript(
        `new Promise((resolve) => {
          const selector = ${JSON.stringify(selector)};
          const started = performance.now();
          const wait = () => {
            const ready = Boolean(document.querySelector(selector));
            if (ready || performance.now() - started > 500) {
              requestAnimationFrame(() => resolve(true));
              return;
            }
            requestAnimationFrame(wait);
          };
          wait();
        })`,
        true
      ),
      new Promise((resolve) => setTimeout(resolve, 650))
    ]);
  } catch {
    // Showing a hidden mini window is still safe if the renderer was reloaded or closed mid-wait.
  }
}

function notifyMiniWindowPanelOpen(open: boolean): void {
  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed() || windowRef.webContents.isDestroyed()) {
    return;
  }

  windowRef.webContents.send(IPC_CHANNELS.miniWindowPanelOpenChanged, open);
}

function setMiniWindowPanelOpen(open: boolean): void {
  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed()) {
    miniWindowPanelOpen = open;
    return;
  }

  const currentBounds = windowRef.getBounds();
  const expectedWidth = open ? MINI_PANEL_WIDTH : MINI_DOCK_SIZE;
  const expectedHeight = open ? MINI_PANEL_HEIGHT : MINI_DOCK_SIZE;
  if (miniWindowPanelOpen === open && currentBounds.width === expectedWidth && currentBounds.height === expectedHeight) {
    notifyMiniWindowPanelOpen(open);
    if (open) {
      raiseMiniWindow(windowRef);
      // 覆盖窗较重（4 个全屏窗口），延后创建，避免阻塞面板展开造成卡顿。
      scheduleMiniOutsideClickWindowsUpdate();
    } else {
      // 关闭 4 个全屏覆盖窗较慢（~100ms），同步执行会拖住本次 IPC 返回，
      // 让渲染端迟迟渲染不出 dock（窗口已缩小却空着 → 卡顿）。延后关闭即可。
      setImmediate(closeMiniOutsideClickWindows);
    }
    return;
  }

  const dockBounds = miniDockBoundsFromWindowBounds(currentBounds);
  miniWindowPanelOpen = open;
  windowRef.setBounds(open ? miniPanelBoundsFromDockBounds(dockBounds) : normalizeMiniWindowDockBounds(dockBounds), false);
  notifyMiniWindowPanelOpen(open);
  if (open) {
    raiseMiniWindow(windowRef);
    // 覆盖窗较重（4 个全屏窗口），延后创建，避免阻塞面板展开造成卡顿。
    scheduleMiniOutsideClickWindowsUpdate();
  } else {
    // 同上：延后关闭覆盖窗，避免阻塞 IPC 返回导致收起后 dock 迟迟不出现。
    setImmediate(closeMiniOutsideClickWindows);
  }
  void saveMiniWindowBounds(dockBounds);
}

// 渲染端量好面板内容真实高度后调用：把窗口高度调成内容高度（封顶到屏幕可用高度，超出则内部滚动）。
function resizeMiniPanel(height: number): void {
  if (!Number.isFinite(height)) {
    return;
  }

  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed() || !miniWindowPanelOpen) {
    // 面板未开时先记下期望高度，下次展开即用。
    miniPanelHeight = height;
    return;
  }

  const currentBounds = windowRef.getBounds();
  const workArea = screen.getDisplayMatching(currentBounds).workArea;
  const clamped = clampMiniPanelHeight(height, currentBounds);
  miniPanelHeight = clamped;
  if (currentBounds.height === clamped) {
    return;
  }

  // 保持当前 x/y（顶部锚点不动），只改高度；y 需保证面板仍在工作区内。
  const y = clamp(currentBounds.y, workArea.y, workArea.y + workArea.height - clamped);
  windowRef.setBounds({ x: currentBounds.x, y, width: MINI_PANEL_WIDTH, height: clamped }, false);
}

function isMiniWindowPointerInside(): boolean {
  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed() || !windowRef.isVisible()) {
    return false;
  }

  const bounds = windowRef.getBounds();
  const point = screen.getCursorScreenPoint();
  return point.x >= bounds.x && point.y >= bounds.y && point.x < bounds.x + bounds.width && point.y < bounds.y + bounds.height;
}

function dragMiniWindow(event: IpcMainInvokeEvent, screenX: number, screenY: number, phase: "start" | "move" | "end"): void {
  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed() || windowRef.webContents !== event.sender) {
    return;
  }

  if (phase === "end") {
    miniWindowDragState = null;
    clearMiniWindowBoundsSave();
    void saveMiniWindowBounds(miniDockBoundsFromWindowBounds(windowRef.getBounds()));
    scheduleMiniOutsideClickWindowsUpdate();
    return;
  }

  const pointerX = Number(screenX);
  const pointerY = Number(screenY);
  if (!Number.isFinite(pointerX) || !Number.isFinite(pointerY)) {
    return;
  }

  const currentBounds = windowRef.getBounds();
  if (phase === "start" || !miniWindowDragState) {
    miniWindowDragState = {
      offsetX: pointerX - currentBounds.x,
      offsetY: pointerY - currentBounds.y
    };
    closeMiniOutsideClickWindows();
  }

  if (phase === "start") {
    return;
  }

  const nextBounds = clampMiniWindowBoundsToPoint(
    {
      x: Math.round(pointerX - miniWindowDragState.offsetX),
      y: Math.round(pointerY - miniWindowDragState.offsetY),
      width: currentBounds.width,
      height: currentBounds.height
    },
    { x: pointerX, y: pointerY }
  );
  windowRef.setBounds(nextBounds, false);
}

function hideMiniWindow(): void {
  closeMiniOutsideClickWindows();
  miniWindowDragState = null;
  if (miniWindow && !miniWindow.isDestroyed()) {
    miniWindow.hide();
  }
}

// 悬浮窗默认关闭，只由专用全局快捷键主动打开。
async function showMiniWindow(): Promise<void> {
  cancelMainWindowFirstPaint("mini-request");
  const windowRef = await createMiniWindow();
  setMiniWindowPanelOpen(false);
  await waitForMiniWindowFirstPaint(windowRef, ".mini-logo-glyph");
  windowRef.show();
  raiseMiniWindow(windowRef);
  windowRef.focus();
  mainWindow?.hide();
}

// 全局快捷键触发：把 Mini 面板唤到眼前。
// 已展开且在前台 → 收起；否则 → 确保可见、展开、置顶并聚焦（类似 Spotlight 行为）。
async function summonMiniWindowViaHotkey(): Promise<void> {
  cancelMainWindowFirstPaint("mini-request");
  if (!miniWindow || miniWindow.isDestroyed()) {
    await showMiniWindow();
  } else if (!miniWindow.isVisible()) {
    miniWindow.show();
    mainWindow?.hide();
  } else if (mainWindow?.isVisible()) {
    mainWindow.hide();
  }

  const windowRef = miniWindow;
  if (!windowRef || windowRef.isDestroyed()) {
    return;
  }

  if (miniWindowPanelOpen && windowRef.isFocused()) {
    setMiniWindowPanelOpen(false);
    return;
  }

  setMiniWindowPanelOpen(true);
  raiseMiniWindow(windowRef);
  windowRef.focus();
}

// 全局快捷键触发：直启（或已运行则前置显示）绑定的 Profile。
// 动作与悬浮窗卡片主按钮一致：运行中→显示；独立且固定端口→CDP 启动；否则普通启动。
async function quickLaunchProfile(profileId: string): Promise<void> {
  let profile: PublicProfile | null = null;
  try {
    const state = await profileManager.getState();
    profile = (state.profiles || []).find((item) => item.id === profileId) || null;
  } catch (error) {
    console.warn(`[quick-launch] 读取状态失败（Profile ${profileId}）：`, error);
    return;
  }

  if (!profile) {
    return;
  }

  if (inFlightQuickLaunch.has(profile.id)) {
    return;
  }
  inFlightQuickLaunch.add(profile.id);
  try {
    if (profile.running) {
      await profileManager.focusProfile(profile.id);
    } else if (profile.source === "isolated" && profile.fixedCdpPort) {
      await profileManager.launchProfileWithCdp(profile.id, profile.fixedCdpPort);
    } else {
      await profileManager.launchProfile(profile.id);
    }
  } catch (error) {
    console.warn(`[quick-launch] Profile ${profileId}（${profile.name}）启动失败：`, error);
    notifyQuickLaunch("直启失败", `${profile.name}：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    inFlightQuickLaunch.delete(profile.id);
    scheduleAppStateBroadcast(0);
  }
}

// 直启无对应 profile / 失败时的轻量原生提示（App 可能在后台，用户看不到窗口内 toast）。
function notifyQuickLaunch(title: string, body: string): void {
  if (!Notification.isSupported()) {
    console.warn(`[quick-launch] ${title} — ${body}`);
    return;
  }
  new Notification({ title, body, silent: true }).show();
}

function registerMiniShortcut(): void {
  if (!globalShortcut.register(MINI_SUMMON_SHORTCUT, () => { void summonMiniWindowViaHotkey(); })) {
    console.warn(`[mini] 全局快捷键注册失败（可能被占用）：${MINI_SUMMON_SHORTCUT}`);
  }
}

function setShortcutRecording(active: boolean): void {
  if (!quickLaunchShortcuts || recordingShortcuts === active) return;
  recordingShortcuts = active;
  quickLaunchShortcuts.pause(active);
  if (active) globalShortcut.unregister(MINI_SUMMON_SHORTCUT);
  else registerMiniShortcut();
}

async function registerGlobalShortcuts(): Promise<void> {
  registerMiniShortcut();
  if (IS_E2E_DRIVER_TEST) return;
  quickLaunchShortcuts = new QuickLaunchShortcuts(globalShortcut, (id) => { void quickLaunchProfile(id); });
  const state = await profileManager.getState();
  quickLaunchShortcuts.sync(Object.fromEntries(state.profiles.flatMap((profile) =>
    profile.quickLaunchShortcut ? [[profile.id, profile.quickLaunchShortcut]] : [])));
  // A renderer disappearing or the user leaving the window must never leave hotkeys suspended.
  app.on("browser-window-blur", () => setShortcutRecording(false));
  app.on("web-contents-created", (_event, contents) => {
    contents.on("destroyed", () => setShortcutRecording(false));
    contents.on("render-process-gone", () => setShortcutRecording(false));
    contents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) setShortcutRecording(false);
    });
  });
}

async function showMainWindow(): Promise<void> {
  if (IS_BACKGROUND_E2E || appQuitting) return;
  // second-instance can arrive while the primary process is still awaiting Gateway/CLI startup.
  // Do not create a renderer until IPC handlers are registered, otherwise its first getState call
  // permanently leaves the window on the "No handler registered" error screen.
  if (!appWindowRequestsReady) {
    pendingShowMainWindow = true;
    return;
  }

  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
  }
  cancelMainWindowFirstPaint("explicit-show");

  // 从系统任务栏、Dock 或托盘重新打开时，先恢复已最小化的主窗口。
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  // “展开”、Dock 激活和 second-instance 都是用户明确要求打开主控制台。
  // BrowserWindow.show/focus 只能处理窗口自身；若 App 曾通过 `open -j` 隐藏启动，
  // macOS 的应用级 hidden/activation 状态仍会把窗口压在后台。因此先解除隐藏并激活 App，
  // 再把窗口抬到当前桌面的最前面。
  if (process.platform === "darwin") {
    app.setActivationPolicy("regular");
    app.show();
    app.focus({ steal: true });
  }
  mainWindow?.show();
  mainWindow?.moveTop();
  mainWindow?.focus();
  closeMiniOutsideClickWindows();
  miniWindow?.hide();
}

function createAppTray(): void {
  if (appTray || IS_ELECTRON_SMOKE_TEST || IS_E2E_DRIVER_TEST) {
    return;
  }

  const sourceImage = nativeImage.createFromPath(APP_ICON_PATH);
  const trayImage = sourceImage.isEmpty()
    ? APP_ICON_PATH
    : sourceImage.resize({
        width: process.platform === "darwin" ? 18 : 20,
        height: process.platform === "darwin" ? 18 : 20,
        quality: "best"
      });

  appTray = new Tray(trayImage);
  updateAppTray();
  appTray.on("click", () => {
    if (process.platform !== "darwin" || !desktopService?.status().session) void showMainWindow();
  });
}

let desktopTrayKey: string | undefined;
function updateAppTray(status?: DesktopStatus): void {
  const owner = status?.session;
  if (!appTray || appTray.isDestroyed()) {
    if (owner) throw new Error("ProfilePilot 菜单栏不可用。");
    return;
  }
  const phase = status?.inputObservation.phase;
  const title = !owner ? "" : phase === "arming" ? "准备控制" : owner.state === "active" ? "桌面控制中" : "控制已暂停";
  const generation = status?.inputObservation.generation;
  const target = owner && (owner.window.title || owner.window.process);
  const skydiveSnap = skydiveService?.snapshot();
  const skydiveInkCount = skydiveSnap?.drawings.length || 0;
  const skydiveShortcut = skydiveSnap?.shortcut || "Alt+Space";
  const key = JSON.stringify([title, target, owner?.name, owner?.mode, owner?.revision, generation, phase, skydiveInkCount, skydiveShortcut]);
  if (key === desktopTrayKey) return;
  const controls: MenuItemConstructorOptions[] = [];
  if (owner && status) {
    controls.push({ label: `${owner.mode === "background" ? "后台控制" : "交互控制"} · ${target}`, enabled: false },
      { label: owner.name, enabled: false });
    if (owner.state === "active" || phase === "arming" || phase === "pending") {
      controls.push({ label: "接管桌面控制", click: () => { desktopService?.control("takeover"); } });
    } else if (generation) {
      const expected = { session: owner.name, revision: owner.revision, generation };
      controls.push({ label: "交还桌面控制", click: () => {
        void desktopService?.resume(expected).catch(error =>
          writeDiagnosticLog("warn", "desktop", "desktop.tray.return_failed", "未能交还桌面控制。", { error }));
      } });
    }
    controls.push({ label: "停止桌面控制", click: () => { desktopService?.control("stop"); } }, { type: "separator" });
  }
  appTray.setContextMenu(
    Menu.buildFromTemplate([
      ...controls,
      {
        label: "显示 ProfilePilot",
        click: () => {
          void showMainWindow();
        }
      },
      {
        label: `呼出 Skydive 浮窗 (${skydiveShortcut})`,
        click: () => {
          skydiveService?.toggleLauncher();
        }
      },
      ...(skydiveInkCount > 0 ? [{
        label: `清除 Skydive 屏幕标注 (${skydiveInkCount})`,
        click: () => {
          skydiveService?.clearDrawings();
        }
      }] : []),
      { label: "重新加载界面", click: () => {
        // A macOS user may have closed every window while keeping the app open.
        if (mainWindow && !mainWindow.isDestroyed()) reloadMainWorkspace();
        void showMainWindow();
      } },
      { type: "separator" },
      {
        label: "退出 ProfilePilot",
        click: () => {
          appQuitting = true;
          shutdownReason = "tray";
          app.quit();
        }
      }
    ])
  );
  if (process.platform === "darwin") appTray.setTitle(title);
  appTray.setToolTip(owner ? `${APP_TITLE} · ${title} · ${target}` : APP_TITLE);
  desktopTrayKey = key;
}

function createProgressReporter(
  event: IpcMainInvokeEvent,
  baseProgress: Pick<OperationProgress, "key" | "profileId">
): (progress: OperationProgressUpdate) => void {
  return (progress) => {
    event.sender.send(IPC_CHANNELS.operationProgress, {
      ...baseProgress,
      ...progress
    });
  };
}

function cancelMainWindowFirstPaint(reason: string): void {
  mainWindowFirstPaint?.cancel(reason);
  mainWindowFirstPaint = null;
}

function createMainWindow(): void {
  cancelMainWindowFirstPaint("window-replaced");
  const smokeTest = IS_ELECTRON_SMOKE_TEST;
  const visibility = mainWindowInitialVisibility({ platform: process.platform,
    background: START_IN_BACKGROUND, backgroundE2e: IS_BACKGROUND_E2E,
    smokeTest, driverTest: IS_E2E_DRIVER_TEST });
  mainWindowAppearance = "#f6faff/#576a83";

  // Workspace colors also style the native caption buttons; macOS keeps its traffic lights.
  nativeTheme.themeSource = "system";

  // Headless/cloud displays can be smaller than the preferred window. Fit the
  // complete window, including its controls, inside the usable display area.
  const mainWorkArea = screen.getPrimaryDisplay().workArea;
  const mainWidth = Math.min(Math.round(1120 * UI_ZOOM_FACTOR), Math.max(1, mainWorkArea.width - 24));
  const mainHeight = Math.min(Math.round(760 * UI_ZOOM_FACTOR), Math.max(1, mainWorkArea.height - 24));
  const windowRef = new BrowserWindow({
    x: mainWorkArea.x + Math.floor((mainWorkArea.width - mainWidth) / 2),
    y: mainWorkArea.y + Math.floor((mainWorkArea.height - mainHeight) / 2),
    width: mainWidth,
    height: mainHeight,
    minWidth: Math.min(860, mainWidth),
    minHeight: Math.min(620, mainHeight),
    autoHideMenuBar: process.platform !== "darwin",
    show: visibility.show,
    focusable: !IS_BACKGROUND_E2E,
    title: APP_TITLE,
    icon: WINDOW_ICON_PATH,
    backgroundColor: "#ffffff",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "darwin" ? true : {
      color: "#f6faff",
      symbolColor: "#576a83",
      height: 58
    },
    webPreferences: {
      preload: path.join(__dirname, "../preload.js"),
      zoomFactor: UI_ZOOM_FACTOR,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow = windowRef;
  if (visibility.waitForFirstPaint) {
    const windowId = windowRef.id;
    // Keep paintWhenInitiallyHidden at its default true. This is only the
    // shell's first rendered frame, not proof that dynamic iframes are ready.
    mainWindowFirstPaint = waitForMainWindowFirstPaint({
      window: windowRef,
      isCurrent: () => mainWindow === windowRef,
      isQuitting: () => appQuitting,
      onSettled: result => writeDiagnosticLog(result.trigger === "timeout" ? "warn" : "info", "workspace",
        `workspace.first_paint_${result.trigger === "cancel" ? "cancelled" : result.trigger === "timeout" ? "timeout" : "ready"}`,
        result.trigger === "timeout" ? "等待主窗口首帧超时，按当前可见意图处理" : "主窗口首次显示等待已结束",
        { ...result, windowId,
          mainFrameLoading: !windowRef.isDestroyed() && !windowRef.webContents.isDestroyed() ? windowRef.webContents.isLoadingMainFrame() : null })
    });
  }

  if (process.platform === "win32") {
    // Development runs use electron.exe; identify its taskbar button as ProfilePilot too.
    mainWindow.setAppDetails({
      appId: APP_USER_MODEL_ID,
      appIconPath: WINDOW_ICON_PATH,
      relaunchDisplayName: APP_TITLE,
      relaunchCommand: app.isPackaged
        ? `"${process.execPath}"`
        : `"${process.execPath}" "${app.getAppPath()}"`
    });
  }

  if (smokeTest && !IS_E2E_DRIVER_TEST) {
    mainWindow.webContents.once("did-finish-load", async () => {
      try {
        const runCrud = process.env.CPM_ELECTRON_SMOKE_CRUD === "1";
        const result = await mainWindow?.webContents.executeJavaScript(`
          new Promise(async (resolve, reject) => {
            window.setTimeout(() => {
              (async () => {
                const waitForSmokeCondition = async (predicate, timeoutMs = 2500) => {
                  const startedAt = Date.now();
                  while (Date.now() - startedAt < timeoutMs) {
                    if (predicate()) {
                      return true;
                    }
                    await new Promise((done) => window.setTimeout(done, 50));
                  }
                  return false;
                };

                await waitForSmokeCondition(() => document.querySelector("h1") && document.querySelector('[data-profile-row]'), 5000);

                const smokeResult = {
                  title: document.title,
                  h1: document.querySelector("h1")?.textContent || null,
                  hasBridge: Boolean(window.profileManager),
                  hasRenameProfile: typeof window.profileManager?.renameProfile === "function",
                  hasFocusProfile: typeof window.profileManager?.focusProfile === "function",
                  hasCloseProfile: typeof window.profileManager?.closeProfile === "function",
                  hasLaunchProfileWithCdp: typeof window.profileManager?.launchProfileWithCdp === "function",
                  hasConnectRunningSystemChrome:
                    typeof window.profileManager?.connectRunningSystemChrome === "function",
                  hasGetBifrostSnapshot: typeof window.profileManager?.getBifrostSnapshot === "function",
                  hasSetProfileProxy: typeof window.profileManager?.setProfileProxy === "function",
                  hasScanProfileExtensions: typeof window.profileManager?.scanProfileExtensions === "function",
                  hasMigrateExtensions: typeof window.profileManager?.migrateExtensions === "function",
                  hasDeleteProfileExtension: typeof window.profileManager?.deleteProfileExtension === "function",
                  hasInspectAccountSyncDiff: typeof window.profileManager?.inspectAccountSyncDiff === "function",
                  hasInspectExtensionMigrationDiff: typeof window.profileManager?.inspectExtensionMigrationDiff === "function",
                  hasSyncAccount: typeof window.profileManager?.syncAccount === "function",
                  hasCancelOperation: typeof window.profileManager?.cancelOperation === "function",
                  hasControlOperation: typeof window.profileManager?.controlOperation === "function",
                  hasReadGlobalInstructions: typeof window.profileManager?.readGlobalInstructions === "function",
                  hasWriteGlobalInstruction: typeof window.profileManager?.writeGlobalInstruction === "function",
                  hasUndoGlobalInstruction: typeof window.profileManager?.undoGlobalInstruction === "function",
                  hasEnsureClaudeInstructionShell: typeof window.profileManager?.ensureClaudeInstructionShell === "function",
                  hasInspectProfileReadiness: typeof window.profileManager?.inspectProfileReadiness === "function",
                  hasResumeAgentConnections: typeof window.profileManager?.resumeAgentConnections === "function",
                  hasOperationProgress: typeof window.profileManager?.onOperationProgress === "function",
                  buttonCount: document.querySelectorAll("button").length,
                  statusLabels: Array.from(document.querySelectorAll(".browser-status-strip > span:not(.browser-current)")).map((item) => item.firstChild?.textContent?.trim()),
                  statusValues: Array.from(document.querySelectorAll(".browser-status-strip strong")).map((item) => item.textContent),
                  accountSyncTitle: document.querySelector("[data-account-sync] h2")?.textContent || null,
                  accountSyncSelectCount: document.querySelectorAll("[data-account-sync] select").length,
                  accountConfirmTitle: null,
                  accountConfirmButton: null,
                  accountConfirmSummary: [],
                  migrationSelectCount: document.querySelectorAll("[data-extension-migration] select").length,
                  shellWidthRatio: (() => {
                    const shell = document.querySelector(".shell");
                    const railWidth = document.querySelector(".workspace-rail")?.getBoundingClientRect().width || 0;
                    return shell ? Math.round((shell.clientWidth / (window.innerWidth - railWidth)) * 100) / 100 : null;
                  })(),
                  profileTableHasHorizontalOverflow: (() => {
                    const tableWrap = document.querySelector(".profiles-table-wrap");
                    return tableWrap ? tableWrap.scrollWidth > tableWrap.clientWidth + 1 : false;
                  })(),
                  profileTableWidths: (() => {
                    const tableWrap = document.querySelector(".profiles-table-wrap");
                    const table = document.querySelector(".profiles-table");
                    return tableWrap
                      ? {
                          client: tableWrap.clientWidth,
                          scroll: tableWrap.scrollWidth,
                          table: table?.getBoundingClientRect().width || null
                        }
                      : null;
                  })(),
                  sourcePills: Array.from(document.querySelectorAll(".source-pill")).map((item) => item.textContent),
                  cdpTooltips: Array.from(document.querySelectorAll(".action-tooltip")).map((item) => item.getAttribute("data-tooltip")),
                  detailTitleBeforeSelection: document.querySelector(".details h2")?.textContent || null,
                  detailProcessLabelBeforeSelection:
                    Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent?.includes("进程"))?.querySelector("span")?.textContent || null,
                  detailListeningPortsBeforeSelection:
                    Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent?.includes("监听端口"))?.querySelector("strong")?.textContent || null,
                  profilePrimaryActions: Array.from(
                    document.querySelectorAll("[data-profile-row] .profile-actions > .action-button, [data-profile-row] .profile-actions > .action-tooltip > .action-button")
                  ).map((item) => item.textContent),
                  profileMenuLabels: [],
                  detailTitleAfterSecondRowClick: null,
                  detailSourceAfterSecondRowClick: null,
                  detailProcessLabelAfterSecondRowClick: null,
                  detailProcessNoteAfterSecondRowClick: null,
                  detailListeningPortsAfterSecondRowClick: null,
                  detailCdpValueAfterSecondRowClick: null,
                  nativeProfileCount: null,
                  firstNativeProfile: null,
                  runningProfileIds: [],
                  defaultProfileRunning: null,
                  defaultProfileLastLaunchedAt: null,
                  defaultProfilePids: [],
                  defaultProfileListeningPorts: [],
                  firstProfileExtensionCount: null,
                  extensionDataGuard: null,
                  globalInstructionFiles: [],
                  globalInstructionHasContent: false,
                  crud: null
                };

                const visibleState = await window.profileManager.getState();
                const globalInstructions = await window.profileManager.readGlobalInstructions();
                smokeResult.globalInstructionFiles = globalInstructions.files.map((file) => file.fileName);
                smokeResult.globalInstructionHasContent = globalInstructions.files.some((file) => file.exists && file.content.length > 0);
                const syncAccountButton = document.querySelector('[data-action="run-sync"]');
                if (syncAccountButton instanceof HTMLButtonElement && !syncAccountButton.disabled) {
                  syncAccountButton.click();
                  await waitForSmokeCondition(() => document.querySelector(".confirm-dialog"), 1000);
                  smokeResult.accountConfirmTitle = document.querySelector(".confirm-dialog h2")?.textContent || null;
                  smokeResult.accountConfirmButton = document.querySelector('[data-action="confirm-modal-action"]')?.textContent || null;
                  smokeResult.accountConfirmSummary = Array.from(document.querySelectorAll(".confirm-dialog .confirm-summary span")).map((item) => item.textContent);
                  const cancelConfirmButton = document.querySelector('.confirm-dialog [data-action="close-modal"]');
                  if (cancelConfirmButton instanceof HTMLButtonElement) {
                    cancelConfirmButton.click();
                  }
                }
                smokeResult.nativeProfileCount = visibleState.nativeChromeProfiles.length;
                smokeResult.firstNativeProfile = visibleState.nativeChromeProfiles[0]?.dirName || null;
                smokeResult.runningProfileIds = visibleState.runningProfiles.map((profile) => profile.id);
                const defaultProfile = visibleState.profiles.find((profile) => profile.id === "native:Default");
                smokeResult.defaultProfileRunning = defaultProfile?.running ?? null;
                smokeResult.defaultProfileLastLaunchedAt = defaultProfile?.lastLaunchedAt ?? null;
                smokeResult.defaultProfilePids = defaultProfile?.pids ?? [];
                smokeResult.defaultProfileListeningPorts = defaultProfile?.listeningPorts ?? [];
                const firstProfileForScan = visibleState.profiles[0];
                if (firstProfileForScan) {
                  const scan = await window.profileManager.scanProfileExtensions(firstProfileForScan.id);
                  smokeResult.firstProfileExtensionCount = scan.extensions.length;
                }
                if (defaultProfile?.running) {
                  const scanButton = document.querySelector('[data-action="scan-extensions"]');
                  scanButton?.click();
                  const tableReady = await waitForSmokeCondition(() => document.querySelector(".extensions-table"), 5000);
                  await waitForSmokeCondition(() => {
                    const button = document.querySelector('[data-action="migrate-extensions"]');
                    return button && !button.disabled;
                  }, 5000);

                  const migrateButton = document.querySelector('[data-action="migrate-extensions"]');
                  smokeResult.extensionDataGuard = {
                    scanButtonFound: Boolean(scanButton),
                    tableReady,
                    migrateButtonFound: Boolean(migrateButton),
                    migrateButtonDisabled: migrateButton?.disabled ?? null,
                    modalOpen: false,
                    includeDataChecked: null,
                    toastText: null
                  };
                  if (migrateButton && !migrateButton.disabled) {
                    migrateButton.click();
                    await waitForSmokeCondition(() => document.querySelector("[data-extension-migration-form]"));

                    const includeDataInput = document.querySelector("[data-include-extension-data]");
                    if (includeDataInput) {
                      includeDataInput.checked = true;
                      includeDataInput.dispatchEvent(new Event("change", { bubbles: true }));
                    }

                    const migrationForm = document.querySelector("[data-extension-migration-form]");
                    migrationForm?.requestSubmit();
                    await waitForSmokeCondition(() => document.querySelector(".toast.error"));

                    smokeResult.extensionDataGuard = {
                      ...smokeResult.extensionDataGuard,
                      modalOpen: Boolean(document.querySelector("[data-extension-migration-form]")),
                      includeDataChecked: document.querySelector("[data-include-extension-data]")?.checked ?? null,
                      toastText: document.querySelector(".toast.error")?.textContent || null
                    };

                    document.querySelector('[data-extension-migration-form] [data-action="close-modal"]')?.click();
                    await new Promise((done) => window.setTimeout(done, 0));
                  }
                }
                const firstMenuButton = document.querySelector("[data-profile-row] .menu-button");
                if (firstMenuButton) {
                  firstMenuButton.click();
                  await new Promise((done) => window.setTimeout(done, 0));
                  smokeResult.profileMenuLabels = Array.from(document.querySelectorAll(".action-menu button")).map((item) => item.textContent);
                }

                const secondRow = document.querySelectorAll("[data-profile-row]")[1];
                if (secondRow) {
                  secondRow.click();
                  await new Promise((done) => window.setTimeout(done, 0));
                  smokeResult.detailTitleAfterSecondRowClick = document.querySelector(".details h2")?.textContent || null;
                  smokeResult.detailSourceAfterSecondRowClick =
                    Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent === "来源")?.querySelector("strong")?.textContent || null;
                  const processRow = Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent?.includes("进程"));
                  smokeResult.detailProcessLabelAfterSecondRowClick = processRow?.querySelector("span")?.textContent || null;
                  smokeResult.detailProcessNoteAfterSecondRowClick = processRow?.querySelector(".detail-note")?.textContent || null;
                  smokeResult.detailListeningPortsAfterSecondRowClick =
                    Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent?.includes("监听端口"))?.querySelector("strong")?.textContent || null;
                  const cdpRow = Array.from(document.querySelectorAll(".detail-row")).find((row) => row.querySelector("span")?.textContent === "CDP 地址");
                  smokeResult.detailCdpValueAfterSecondRowClick = cdpRow?.querySelector("strong, code")?.textContent || null;
                }

                if (${JSON.stringify(runCrud)}) {
                  const initial = visibleState;
                  const createdState = await window.profileManager.createProfile("Smoke Test");
                  const created = createdState.profiles.find((profile) => profile.name === "Smoke Test");
                  if (!created) {
                    throw new Error("Smoke profile was not created.");
                  }

                  const launchedState = await window.profileManager.launchProfile(created.id);
                  const launched = launchedState.profiles.find((profile) => profile.id === created.id);
                  if (!launched?.lastLaunchedAt) {
                    throw new Error("Smoke profile launch timestamp was not updated.");
                  }

                  const deleted = await window.profileManager.deleteProfile(created.id);
                  const finalState = await window.profileManager.getState();
                  smokeResult.crud = {
                    initialProfiles: initial.profiles.length,
                    createdProfile: created.name,
                    afterCreateProfiles: createdState.profiles.length,
                    lastLaunchedAt: launched.lastLaunchedAt,
                    afterDeleteProfiles: finalState.profiles.length,
                    trashPath: deleted.trashPath
                  };
                }

                resolve(smokeResult);
              })().catch(reject);
            }, 250);
          });
        `);
        console.log(JSON.stringify({ smokeTest: result }, null, 2));
      } finally {
        // Smoke 进程没有启动机器级 Gateway/overlay；直接退出可避免正常退出钩子
        // 为一个未初始化的 overlay 等待清理，从而让 E2E 生命周期保持确定。
        shutdownReason = "smoke-test";
        app.quit();
      }
    });
  }

  // 整体 UI 缩放：样式表保持原始的紧凑基准字号/间距，这里用一个统一的缩放系数
  // 等比例放大整个界面（字号、间距、控件一起放大），比逐条加 px 更协调，调一个数即可。
  // Set in webPreferences before the first paint, rather than resizing after load.

  // 最小化沿用系统行为（Windows/Linux 任务栏、macOS Dock），不自动开启悬浮窗。

  // Windows/Linux 关闭主窗口时隐藏到托盘，后台服务继续运行；显式退出时允许窗口关闭。
  // macOS 保留“关窗口但不退出 App”的平台惯例，可通过 Dock 或托盘重建主窗口。
  mainWindow.on("close", (event) => {
    if (appQuitting || process.platform === "darwin") {
      return;
    }

    event.preventDefault();
    windowRef.hide();
  });

  if (smokeTest && !IS_E2E_DRIVER_TEST) {
    // The legacy smoke harness directly exercises the standalone browser page.
    mainWindow.loadFile(path.join(__dirname, "../../public/index.html"));
  } else {
    protectWorkspaceShell(mainWindow);
    installWorkspaceDiagnostics(mainWindow);
    reloadMainWorkspace();
  }
  mainWindow.on("closed", () => {
    if (mainWindow === windowRef) {
      cancelMainWindowFirstPaint("closed");
      mainWindow = null;
    }
  });
}

function reloadMainWorkspace(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isWorkspaceShell(mainWindow.webContents.getURL())) {
    mainWindow.webContents.reloadIgnoringCache();
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../../public/workspace.html"), {
      query: { workspace: process.env.CPM_START_VIEW || "browser" }
    }).catch(error => writeDiagnosticLog("error", "workspace", "workspace.open_failed", "无法打开桌面主界面", { error }));
  }
}

async function saveQuickLaunchShortcut(id: string, value: string | null): Promise<AppState> {
  const save = async (): Promise<AppState> => {
    const shortcut = normalizeQuickLaunchShortcut(value, process.platform);
    if (value !== null && !shortcut) throw new Error("快捷键无效，请重新按下组合键。");
    if (shortcut && shortcut === normalizeQuickLaunchShortcut(MINI_SUMMON_SHORTCUT, process.platform)) {
      throw new Error("这个快捷键用于打开 Mini 面板，请换一个组合键。");
    }
    const persist = () => profileManager.setQuickLaunchShortcut(id, shortcut);
    if (quickLaunchShortcuts) await quickLaunchShortcuts.save(id, shortcut, persist);
    else await persist();
    return updatedAppState();
  };
  const result = shortcutSaveQueue.then(save);
  shortcutSaveQueue = result.catch(() => {});
  return result;
}

async function bifrostSnapshotForRenderer(): Promise<BifrostSnapshot> {
  const [snapshot, systemProxy] = await Promise.all([
    profileManager.getBifrostSnapshot(),
    resolveSystemProxySnapshot((url) => session.defaultSession.resolveProxy(url))
  ]);
  return { ...snapshot, systemProxy };
}

function registerIpcHandlers(): void {
  const trustedWorkspace = (event: Electron.IpcMainEvent) => mainWindow && !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame &&
    isWorkspaceShell(event.senderFrame.url);
  ipcMain.on(IPC_CHANNELS.reloadWorkspace, event => {
    if (trustedWorkspace(event)) reloadMainWorkspace();
  });
  ipcMain.on(IPC_CHANNELS.workspaceStartupFailure, (event, reason: unknown) => {
    if (!trustedWorkspace(event) || !["startup-timeout", "script-load", "script-error"].includes(String(reason))) return;
    writeDiagnosticLog("error", "workspace", "workspace.bootstrap_failed", "桌面主界面启动失败", { reason });
  });
  ipcMain.on(IPC_CHANNELS.setWindowAppearance, (event, background: unknown, symbols: unknown, guideActive: unknown = false) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame) return;
    const isColor = (value: unknown): value is string => typeof value === "string" && /^#[\da-f]{6}$/i.test(value);
    if (!isColor(background) || !isColor(symbols) || typeof guideActive !== "boolean") return;
    const appearance = `${background}/${symbols}/${guideActive}`;
    if (appearance === mainWindowAppearance) return;
    mainWindowAppearance = appearance;
    mainWindow.setBackgroundColor(background);
    if (process.platform !== "darwin") {
      mainWindow.setTitleBarOverlay({ color: background, symbolColor: symbols });
    } else {
      // AppKit traffic lights cannot be tinted by a web overlay. Let the guide
      // shade cover their area, and restore the native controls when it closes.
      mainWindow.setWindowButtonVisibility(!guideActive);
    }
  });
  ipcMain.handle(IPC_CHANNELS.getStartupSettings, () => startupSettingsManager.get());
  ipcMain.handle(IPC_CHANNELS.setStartupEnabled, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new TypeError("开机自启动开关必须是布尔值。");
    return startupSettingsManager.setEnabled(enabled);
  });
  ipcMain.handle(IPC_CHANNELS.getState, async (): Promise<AppState> => {
    const state = await profileManager.getState();
    broadcastAppState(state);
    return state;
  });
  ipcMain.handle(IPC_CHANNELS.getInitialState, (): Promise<AppState> => {
    // The coordinator already coalesces refreshes across both windows. Never
    // make page navigation wait for process, port and browser target probes.
    return profileManager.getInitialState();
  });
  ipcMain.handle(IPC_CHANNELS.getTakeoverHistory, async (): Promise<AgentTakeoverEvent[]> => profileManager.getTakeoverHistory());

  ipcMain.handle(IPC_CHANNELS.createProfile, async (_event, input: string | CreateProfileInput): Promise<AppState> => {
    await profileManager.createProfile(input);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.renameProfile, async (_event, id: string, name: string): Promise<AppState> => {
    await profileManager.renameProfile(id, name);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.launchProfile, async (_event, id: string, options?: LaunchProfileOptions | null): Promise<AppState> => {
    await profileManager.launchProfile(id, options ?? {});
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.launchProfileWithCdp, async (_event, id: string, port?: number | null, options?: LaunchProfileOptions | null): Promise<AppState> => {
    await profileManager.launchProfileWithCdp(id, port, options ?? {});
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.connectRunningSystemChrome, async (_event, id: string): Promise<AppState> => {
    await profileManager.connectRunningSystemChrome(id);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.suggestCdpPort, async (_event, preferredPort?: number | null) => {
    return profileManager.suggestCdpPort(preferredPort);
  });

  ipcMain.handle(IPC_CHANNELS.getBifrostSnapshot, async () => {
    return bifrostSnapshotForRenderer();
  });

  ipcMain.handle(IPC_CHANNELS.disableBifrostRule, async (_event, ruleName: string) => {
    await profileManager.disableBifrostRule(ruleName);
    return bifrostSnapshotForRenderer();
  });

  ipcMain.handle(IPC_CHANNELS.setProfileProxy, async (
    _event,
    id: string,
    config: ProfileProxyConfig | null
  ): Promise<AppState> => {
    await profileManager.setProfileProxy(id, config ?? null);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.setProfileAgentSettings, async (
    _event,
    id: string,
    settings: ProfileAgentSettings
  ): Promise<AppState> => {
    await profileManager.setProfileAgentSettings(id, settings);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.setMiniProfilePinned, async (_event, id: string, pinned: boolean): Promise<AppState> => {
    await profileManager.setMiniProfilePinned(id, Boolean(pinned));
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.setMiniProfileOrder, async (_event, ids: string[]): Promise<AppState> => {
    await profileManager.setMiniProfileOrder(Array.isArray(ids) ? ids : []);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.setMainProfileOrder, async (_event, ids: string[]): Promise<AppState> => {
    await profileManager.setMainProfileOrder(Array.isArray(ids) ? ids : []);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.setQuickLaunchRecording, (_event, active: boolean): void => {
    setShortcutRecording(active === true);
  });

  ipcMain.handle(IPC_CHANNELS.setQuickLaunchShortcut, (_event, id: string, value: string | null): Promise<AppState> => {
    return saveQuickLaunchShortcut(id, value);
  });

  ipcMain.handle(IPC_CHANNELS.setMiniPanelPinned, async (_event, pinned: boolean): Promise<void> => {
    setMiniPanelPinned(Boolean(pinned));
  });

  ipcMain.handle(IPC_CHANNELS.showMiniWindow, async (): Promise<void> => {
    await showMiniWindow();
  });

  ipcMain.handle(IPC_CHANNELS.hideMiniWindow, async (): Promise<void> => {
    hideMiniWindow();
  });

  ipcMain.handle(IPC_CHANNELS.showMainWindow, async (): Promise<void> => {
    await showMainWindow();
  });

  ipcMain.handle(IPC_CHANNELS.setMiniWindowPanelOpen, async (_event, open: boolean): Promise<void> => {
    setMiniWindowPanelOpen(Boolean(open));
  });

  ipcMain.handle(IPC_CHANNELS.resizeMiniPanel, async (_event, height: number): Promise<void> => {
    resizeMiniPanel(Number(height));
  });

  ipcMain.handle(IPC_CHANNELS.requestMiniWindowPanelClose, async (): Promise<void> => {
    requestMiniWindowPanelClose();
  });

  ipcMain.handle(
    IPC_CHANNELS.dragMiniWindow,
    async (event, screenX: number, screenY: number, phase: "start" | "move" | "end"): Promise<void> => {
      if (phase !== "start" && phase !== "move" && phase !== "end") {
        return;
      }

      dragMiniWindow(event, screenX, screenY, phase);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.undoGlobalInstruction,
    async (_event, request: GlobalInstructionUndoRequest): Promise<GlobalInstructionsSnapshot> => {
      return undoGlobalInstruction(request);
    }
  );

  ipcMain.handle(IPC_CHANNELS.isMiniWindowPointerInside, async (): Promise<boolean> => {
    return isMiniWindowPointerInside();
  });

  ipcMain.handle(IPC_CHANNELS.readGlobalInstructions, async (): Promise<GlobalInstructionsSnapshot> => {
    return readGlobalInstructions();
  });

  ipcMain.handle(
    IPC_CHANNELS.writeGlobalInstruction,
    async (_event, request: GlobalInstructionUpdateRequest): Promise<GlobalInstructionsSnapshot> => {
      return writeGlobalInstruction(request);
    }
  );

  ipcMain.handle(IPC_CHANNELS.ensureClaudeInstructionShell, async (): Promise<GlobalInstructionsSnapshot> => {
    return ensureClaudeInstructionShell();
  });

  ipcMain.handle(
    IPC_CHANNELS.inspectProfileReadiness,
    async (_event, request: ProfileReadinessRequest): Promise<ProfileReadinessReceipt> => {
      const state = await profileManager.getState();
      const profile = state.profiles.find((candidate) => candidate.id === request?.profileId);
      if (!profile) {
        throw new Error("没有找到目标 Profile。");
      }
      const needsExtensionScan = Boolean(request.expectation?.requiredExtensions?.length);
      const [proxySnapshot, extensions, sessionIdentity] = await Promise.all([
        bifrostSnapshotForRenderer(),
        needsExtensionScan
          ? profileManager.scanProfileExtensions(profile.id).then((result) => result.extensions)
          : Promise.resolve(undefined),
        resolveCanonicalSessionIdentity(
          profile.gatewayControl?.ownerSessionId || profile.agentBrowserOccupancy?.session
        )
      ]);
      return buildProfileReadinessReceipt({
        profile,
        expectation: request.expectation,
        proxySnapshot,
        extensions,
        sessionIdentity
      });
    }
  );

  ipcMain.handle(IPC_CHANNELS.setShellIntegrationEnabled, async (_event, enabled: boolean): Promise<AppState> => {
    await setShellIntegrationEnabled(Boolean(enabled));
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.inspectAgentIntegration, async () => inspectAgentIntegration());
  ipcMain.handle(IPC_CHANNELS.setDefaultProfile, async (_event, id: string | null): Promise<AppState> => {
    if (id !== null && typeof id !== "string") throw new Error("Profile ID 无效。");
    await profileManager.setDefaultProfile(id);
    return updatedAppState();
  });

  ipcMain.handle(
    IPC_CHANNELS.setAgentWrapperEnabled,
    async (_event, tool: BrowserDriverKind, enabled: boolean) => setAgentWrapperEnabled(tool, Boolean(enabled))
  );

  ipcMain.handle(
    IPC_CHANNELS.setAgentSkillEnabled,
    async (_event, tool: BrowserDriverKind, enabled: boolean) => setAgentSkillEnabled(tool, Boolean(enabled))
  );

  ipcMain.handle(
    IPC_CHANNELS.setProfilePilotCliEnabled,
    async (_event, enabled: boolean) => setProfilePilotCliEnabled(Boolean(enabled))
  );

  ipcMain.handle(
    IPC_CHANNELS.setProfilePilotCliSkillEnabled,
    async (_event, enabled: boolean) => setProfilePilotCliSkillEnabled(Boolean(enabled))
  );

  ipcMain.handle(IPC_CHANNELS.requestInputGuardPermission, async () => {
    await requestInputGuardPermission();
    return inspectAgentIntegration();
  });

  ipcMain.handle(IPC_CHANNELS.openInputGuardSettings, async (): Promise<boolean> => {
    await shell.openExternal(INPUT_GUARD_ACCESSIBILITY_SETTINGS_URL);
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.prepareProfileForAgent, async (_event, profileId: string): Promise<AppState> => {
    await profileManager.prepareProfileForAgent(profileId);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.focusProfile, async (_event, id: string): Promise<void> => {
    await profileManager.focusProfile(id);
  });

  ipcMain.handle(IPC_CHANNELS.isProfileFrontmost, async (_event, id: string): Promise<boolean> => {
    return profileManager.isProfileFrontmost(id);
  });

  ipcMain.handle(IPC_CHANNELS.closeProfile, async (_event, id: string): Promise<AppState> => {
    await profileManager.closeProfile(id);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.focusExternalInstance, async (_event, userDataDir: string): Promise<AppState> => {
    await profileManager.focusExternalInstance(userDataDir);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.closeExternalInstance, async (_event, userDataDir: string): Promise<AppState> => {
    await profileManager.closeExternalInstance(userDataDir);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.disconnectCdpClient, async (_event, profileId: string, pid: number): Promise<AppState> => {
    await profileManager.disconnectCdpClient(profileId, pid);
    return updatedAppState();
  });

  ipcMain.handle(
    IPC_CHANNELS.takeoverAgentConnections,
    async (
      _event,
      profileId: string,
      sessionOrOptions?: string | TakeoverAgentConnectionsRequest
    ): Promise<TakeoverAgentConnectionsResponse> => {
      const result = await profileManager.takeoverAgentConnections(profileId, sessionOrOptions);
      return {
        ...result,
        state: await updatedAppState()
      };
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.resumeAgentConnections,
    async (
      _event,
      profileId: string,
      sessionOrOptions?: string | TakeoverAgentConnectionsRequest
    ): Promise<TakeoverAgentConnectionsResponse> => {
      const options = typeof sessionOrOptions === "string"
        ? { session: sessionOrOptions }
        : sessionOrOptions;
      const result = await profileManager.resumeAgentConnections(profileId, options);
      const state = await updatedAppState();
      return {
        profileId,
        profileName: state.profiles.find((profile) => profile.id === profileId)?.name || profileId,
        session: options?.session,
        targetCount: result.targetCount,
        successCount: result.successCount,
        failureCount: result.failures.length,
        allStopped: result.targetCount > 0 && result.successCount === result.targetCount,
        takeovers: [],
        failures: result.failures,
        state
      };
    }
  );

  ipcMain.handle(IPC_CHANNELS.setAgentOverlayEnabled, async (_event, enabled: boolean): Promise<AppState> => {
    await profileManager.setAgentOverlayEnabled(Boolean(enabled));
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.openProfileFolder, async (_event, id: string): Promise<AppState> => {
    await profileManager.openProfileFolder(id);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.openProfileExtensionsPage, async (_event, id: string): Promise<AppState> => {
    await profileManager.openProfileExtensionsPage(id);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.openPath, async (_event, targetPath: string): Promise<boolean> => {
    await profileManager.openPath(targetPath);
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.deleteProfile, async (_event, id: string, options?: DeleteProfileOptions): Promise<DeleteProfileResult> => {
    const result = await profileManager.deleteProfile(id, options);
    broadcastAppState(result.state);
    return result;
  });

  ipcMain.handle(
    IPC_CHANNELS.inspectAccountSyncDiff,
    async (_event, request: AccountSyncRequest): Promise<AccountSyncDiffResult> => {
      return profileManager.inspectAccountSyncDiff(request);
    }
  );

  ipcMain.handle(IPC_CHANNELS.scanProfileExtensions, async (_event, id: string): Promise<ExtensionScanResult> => {
    return profileManager.scanProfileExtensions(id);
  });

  ipcMain.handle(
    IPC_CHANNELS.inspectExtensionMigrationDiff,
    async (_event, request: ExtensionMigrationRequest): Promise<ExtensionMigrationDiffResult> => {
      return profileManager.inspectExtensionMigrationDiff(request);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.migrateExtensions,
    async (event, request: ExtensionMigrationRequest): Promise<ExtensionMigrationResult> => {
      return profileManager.migrateExtensions(
        request,
        createProgressReporter(event, {
          key: "migrate-extensions",
          profileId: String(request.targetProfileId || "")
        })
      );
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.deleteProfileExtension,
    async (_event, profileId: string, extensionId: string): Promise<ExtensionDeleteResult> => {
      return profileManager.deleteProfileExtension(profileId, extensionId);
    }
  );

  ipcMain.handle(IPC_CHANNELS.syncAccount, async (event, request: AccountSyncRequest): Promise<AccountSyncResult> => {
    const profileId = String(request.targetProfileId || "");
    const id = operationId("account-sync", profileId);
    const controller = new AbortController();
    const pause = new OperationPauseController();
    activeOperations.set(id, { controller, pause });

    try {
      return await profileManager.syncAccount(
        request,
        createProgressReporter(event, {
          key: "account-sync",
          profileId
        }),
        controller.signal,
        pause
      ).then(publishProfileResult);
    } finally {
      activeOperations.delete(id);
    }
  });

  ipcMain.handle(IPC_CHANNELS.cloneProfiles, async (event, request: CloneProfilesRequest): Promise<CloneProfilesResult> => {
    const id = operationId("clone-profiles");
    const controller = new AbortController();
    const pause = new OperationPauseController();
    activeOperations.set(id, { controller, pause });

    try {
      return await profileManager.cloneProfiles(
        request,
        createProgressReporter(event, { key: "clone-profiles" }),
        controller.signal,
        pause
      ).then(publishProfileResult);
    } finally {
      activeOperations.delete(id);
    }
  });

  ipcMain.handle(IPC_CHANNELS.refreshClones, async (event, sourceProfileId: string): Promise<RefreshClonesResult> => {
    const id = operationId("refresh-clones");
    const controller = new AbortController();
    const pause = new OperationPauseController();
    activeOperations.set(id, { controller, pause });

    try {
      return await profileManager.refreshClones(
        sourceProfileId,
        createProgressReporter(event, { key: "refresh-clones" }),
        controller.signal,
        pause
      ).then(publishProfileResult);
    } finally {
      activeOperations.delete(id);
    }
  });

  ipcMain.handle(IPC_CHANNELS.resetClone, async (event, profileId: string): Promise<AccountSyncResult> => {
    const id = operationId("reset-clone", profileId);
    const controller = new AbortController();
    const pause = new OperationPauseController();
    activeOperations.set(id, { controller, pause });

    try {
      return await profileManager.resetClone(
        profileId,
        createProgressReporter(event, { key: "reset-clone", profileId }),
        controller.signal,
        pause
      ).then(publishProfileResult);
    } finally {
      activeOperations.delete(id);
    }
  });

  ipcMain.handle(IPC_CHANNELS.launchClones, async (event, sourceProfileId: string): Promise<LaunchClonesResult> => {
    return profileManager.launchClones(sourceProfileId, createProgressReporter(event, { key: "launch-clones" })).then(publishProfileResult);
  });

  ipcMain.handle(IPC_CHANNELS.recycleIdleClones, async (_event, days: number): Promise<RecycleIdleClonesResult> => {
    return profileManager.recycleIdleClones(days).then(publishProfileResult);
  });

  ipcMain.handle(IPC_CHANNELS.setProfileTag, async (_event, profileId: string, tag: string): Promise<AppState> => {
    await profileManager.setProfileTag(profileId, tag);
    return updatedAppState();
  });

  ipcMain.handle(IPC_CHANNELS.cancelOperation, async (_event, request: CancelOperationRequest): Promise<boolean> => {
    const id = operationId(String(request.key || ""), request.profileId ? String(request.profileId) : undefined);
    const operation = activeOperations.get(id);
    if (!operation) {
      return false;
    }

    operation.controller.abort();
    operation.pause.resume();
    return true;
  });

  ipcMain.handle(IPC_CHANNELS.controlOperation, async (event, request: ControlOperationRequest): Promise<boolean> => {
    const key = String(request.key || "");
    const profileId = request.profileId ? String(request.profileId) : undefined;
    const id = operationId(key, profileId);
    const operation = activeOperations.get(id);
    if (!operation) {
      return false;
    }

    if (request.action === "pause") {
      operation.pause.pause();
      event.sender.send(IPC_CHANNELS.operationProgress, {
        key,
        profileId,
        paused: true,
        message: "已收到暂停请求，当前文件复制完成后会停住。"
      } satisfies OperationProgress);
      return true;
    }

    operation.pause.resume();
    event.sender.send(IPC_CHANNELS.operationProgress, {
      key,
      profileId,
      paused: false,
      message: "已继续同步，正在等待下一个进度更新…"
    } satisfies OperationProgress);
    return true;
  });

  // 实时观测：按端口抓一份当前标签页 + 主标签截图。无状态、按需调用，不进全局 getState 轮询。
  ipcMain.handle(
    IPC_CHANNELS.getCdpLiveView,
    async (_event, port: number, options?: CdpLiveViewOptions): Promise<CdpLiveView> =>
      captureCdpLiveView(Number(port), options || {})
  );

}

app.name = APP_TITLE;
app.setName(APP_TITLE);
if (process.platform === "win32") {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// 单实例锁：双实例会各自对 live CDP 端口挂观察连接、互相把对方当成“驱动工具”，
// 还会同时写 registry。第二个实例直接退出，把已有实例的主窗口拉到前台。
if (!app.requestSingleInstanceLock()) {
  writeDiagnosticLog("info", "app", "app.secondary_instance", "检测到正在运行的 ProfilePilot，当前进程退出");
  shutdownReason = "secondary-instance";
  app.quit();
} else {
  startRuntimeStateTracking();
  writeDiagnosticLog("info", "app", "app.started", "ProfilePilot 主进程已启动", {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    e2e: IS_E2E_DRIVER_TEST || IS_ELECTRON_SMOKE_TEST
  });
  app.on("second-instance", (_event, commandLine) => {
    if (commandLine.includes("--background")) return;
    void showMainWindow();
  });
  app.whenReady().then(async () => {
    writeDiagnosticLog("info", "app", "app.ready", "Electron 已就绪");
    const isolatedStartupTest = IS_ELECTRON_SMOKE_TEST || IS_E2E_DRIVER_TEST || IS_BACKGROUND_E2E;
    initializeAppUpdates();
    if (!app.isPackaged && !isolatedStartupTest && process.env.PROFILEPILOT_DEV_WATCH !== '0') {
      require(path.join(app.getAppPath(), 'scripts/development-runtime.cjs')).install({
        app, webContents: require('electron').webContents, root: app.getAppPath(),
        onError: (error: Error) => console.error('[development]', error)
      });
    }
    startupSettingsManager = new StartupSettingsManager(
      path.join(process.env.CPM_DATA_DIR || defaultDataDir(), "startup-settings.json"),
      isolatedStartupTest ? createTestLoginItemApi() : app,
      { platform: process.platform, isPackaged: app.isPackaged || isolatedStartupTest,
        executablePath: process.execPath, appPath: app.getAppPath() }
    );
    const startupSettings = startupSettingsManager.initialize();
    if (startupSettings.supported && startupSettings.error) {
      console.warn(`[startup] ${startupSettings.error}`);
    }
    // Smoke E2E 只验证当前 Electron 实例的 main/preload/renderer/IPC 链路；
    // 跳过机器级 Gateway、wrapper 和快捷键，保证临时 HOME 测试不会留下后台进程或抢占全局状态。
    if (!IS_ELECTRON_SMOKE_TEST) {
      await ensureBrowserGatewayDaemon().catch((error) => {
        console.error(`[browser-gateway] 启动失败：${error instanceof Error ? error.message : String(error)}`);
      });
      await refreshAgentBrowserWrapperIfInstalled().catch((error) => {
        console.warn(`[shell-integration] 刷新 agent-browser wrapper 失败：${error instanceof Error ? error.message : String(error)}`);
      });
      let lifecycleRequested = false;
      managementServer = await startProfilePilotManagementServer({
        profileManager,
        getTaskService: () => taskService,
        getNativeBrowserStates: () => browserConnection?.states() ?? [],
        getBifrostSnapshot: bifrostSnapshotForRenderer,
        setQuickLaunchShortcut: async (id, shortcut) => { await saveQuickLaunchShortcut(id, shortcut); },
        getBrowserConnectionService: () => browserConnection
          ? createBrowserConnectionManagementService(
              browserConnection,
              id => !taskService?.store.data.tasks.some(task => task.profileId === id && task.status === "running"),
              () => scheduleAppStateBroadcast(0)
            )
          : undefined,
        getPhoneService: () => phonesService,
        getMobileService: () => mobileService,
        getDesktopService: () => desktopService,
        getSkydiveService: () => skydiveService,
        getLocalAppsService: () => localAppsService,
        getGpuiService: () => gpuiService,
        getStartupSettingsManager: () => startupSettingsManager,
        getAppUpdateStatus,
        appVersion: app.getVersion(),
        appLifecycle: {
          status: () => ({channel: app.isPackaged ? 'stable' : 'development', sourceRoot: app.isPackaged ? null : app.getAppPath(), watching: !app.isPackaged && process.env.PROFILEPILOT_DEV_WATCH !== '0'}),
          request: method => {
            if (lifecycleRequested) throw new Error('应用正在退出或重启，请先检查进程状态。');
            lifecycleRequested = true;
            setImmediate(() => {
              if (method === 'restart') app.relaunch({args: [...process.argv.slice(1).filter(value => value !== '--background'), '--background']});
              app.quit();
            });
          }
        },
        onMutation: () => scheduleAppStateBroadcast(0)
      }).catch((error) => {
        console.error(`[management-cli] 启动失败：${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
    }

    if (process.platform === "darwin") {
      app.dock?.setIcon(APP_ICON_PATH);
    }

    registerIpcHandlers();
    browserConnection = registerBrowserConnection(profileManager, id => !taskService?.store.data.tasks.some(task => task.profileId === id && task.status === "running"));
    try {
      taskService = registerTaskService(profileManager, browserConnection);
    } catch (error) {
      console.error("[tasks] 初始化失败，浏览器与其他工作区仍可使用：", error);
      ipcMain.removeHandler(TASK_CHANNEL);
      ipcMain.handle(TASK_CHANNEL, () => { throw new Error("任务服务初始化失败，原始任务数据已保留。请检查任务存储后重启应用。"); });
    }
    const localApps = localAppsService = registerLocalApps(profileManager);
    const getDesktopCatalog = async (sample?: Promise<WindowsControlSample>) => {
      const state = await profileManager.getStateForControlAdmission(sample);
      return { profiles: state.profiles, externalInstances: state.externalInstances, discovery: state.controlDiscovery };
    };
    const desktopDiscovery = process.platform === 'win32'
      ? { discovery: createWindowsDesktopDiscovery({ catalog: getDesktopCatalog, apps: sample => localApps.listForControlAdmission(sample),
        onRetry: evidence => writeDiagnosticLog('info', 'desktop', 'desktop.discovery.retry',
          'Windows 桌面发现整轮重采记录；发现结果发布不表示已授予控制权。', evidence) }) }
      : { catalog: getDesktopCatalog, apps: () => localApps.list() };
    const desktopAdmission = createRuntimeDesktopAdmission(desktopDiscovery);
    desktopService = registerDesktop({ inputObserver: windowsInputRuntime?.observeDesktop, onPointerActivity: event => {
      skydiveService?.noteDesktopPointerActivity(event);
    }, admission: async target => {
      const decision = await desktopAdmission(target);
      if (gpuiService?.reserved(target.pid)) return { status: 'occupied', reason: '目标由 GPUI 调试会话保留，请从 GPUI 页面接管或停止。', code: 'DESKTOP_TARGET_OCCUPIED', matches: [], gaps: [] };
      return decision;
    } }, process.platform === "darwin" && !IS_ELECTRON_SMOKE_TEST && !IS_E2E_DRIVER_TEST ? status => {
      updateAppTray(status);
      skydiveService?.notifyExternalStateChanged();
    } : undefined);
    skydiveService = registerSkydive({
      dataDir: process.env.CPM_DATA_DIR || defaultDataDir(),
      headless: IS_ELECTRON_SMOKE_TEST || IS_E2E_DRIVER_TEST || IS_BACKGROUND_E2E,
      getActiveTask: () => {
        const tasks = taskService?.store.data.tasks || [];
        const active = tasks.find(t => t.status === "running" || t.status === "queued")
          || tasks.find(t => t.status === "waiting_user" || t.status === "paused");
        if (!active) return null;
        return {
          id: active.id,
          title: active.title,
          status: active.status,
          profileId: active.profileId,
          profileName: active.profileName,
          activity: active.execution?.activity,
          running: active.status === "running" || active.status === "queued"
        };
      },
      getDesktopSummary: () => {
        const st = desktopService?.status();
        const session = st?.session;
        if (!session) return { summary: null, windowBounds: null };
        return {
          summary: {
            sessionName: session.name,
            windowTitle: session.window.title || session.window.process,
            mode: session.mode || "interactive",
            state: session.state
          },
          windowBounds: session.window.bounds || null
        };
      },
      listProfiles: async () => {
        const state = await profileManager.getState();
        const defaultId = state.defaultProfile?.id;
        return state.profiles.map(p => ({ id: p.id, name: p.name, isDefault: p.id === defaultId }));
      },
      submitTaskPrompt: async ({ prompt, profileId, steer }) => {
        if (!taskService) throw new Error("Agent 任务服务尚未就绪。");
        const active = taskService.store.data.tasks.find(t => t.status === "running" || t.status === "queued");
        if (steer && active) {
          await taskService.control(active.id, "steer", prompt);
          return { taskId: active.id, steered: true };
        }
        const created = await taskService.create({ prompt, profileId });
        return { taskId: created.id, steered: false };
      },
      controlTask: async (taskId, action) => {
        if (!taskService) throw new Error("Agent 任务服务尚未就绪。");
        await taskService.control(taskId, action);
      },
      controlDesktop: action => {
        desktopService?.control(action);
      },
      openMainWindow: async () => {
        await showMainWindow();
      },
      onStateChanged: () => {
        if (appTray && !appTray.isDestroyed()) updateAppTray(desktopService?.status());
      }
    });
    gpuiService = registerGpui({ directory: path.join(process.env.CPM_DATA_DIR || defaultDataDir(), 'gpui'), guardFactory: windowsInputRuntime?.browserGuard,
      occupied: pid => desktopService?.status().session?.window.pid === pid,
      openPanel: async () => {
        await showMainWindow();
        const contents = mainWindow?.webContents;
        if (!contents || contents.isDestroyed()) throw new Error('ProfilePilot 窗口不可用。');
        const navigate = () => { if (!contents.isDestroyed()) contents.send(IPC_CHANNELS.navigateWorkspace, './gpui.html'); };
        if (contents.isLoadingMainFrame()) contents.once('did-finish-load', navigate);
        else navigate();
      } });
    phonesService = registerPhones(path.join(process.env.CPM_DATA_DIR || defaultDataDir(), "phones"), path.join(__dirname, "../android/profilepilot-phone.apk"), !IS_ELECTRON_SMOKE_TEST);
    mobileService = registerMobile(path.join(process.env.CPM_DATA_DIR || defaultDataDir(), "mobile"), () => taskService, profileManager, path.join(__dirname, "../android/profilepilot-phone.apk"));
    flowsService = registerFlows({
      flowsDir: process.env.PROFILEPILOT_FLOWS_DIR,
      request: async (command: ProfilePilotManagementCommand): Promise<ProfilePilotManagementResponse> => {
        const id = `flow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        try {
          const data = await executeProfilePilotManagementCommand(command, {
            profileManager,
            getTaskService: () => taskService,
            getNativeBrowserStates: () => browserConnection?.states() ?? [],
            getBrowserConnectionService: () => browserConnection
              ? createBrowserConnectionManagementService(
                  browserConnection,
                  id => !taskService?.store.data.tasks.some(task => task.profileId === id && task.status === "running"),
                  () => scheduleAppStateBroadcast(0)
                )
              : undefined,
            getPhoneService: () => phonesService,
            getMobileService: () => mobileService,
            getDesktopService: () => desktopService,
            getSkydiveService: () => skydiveService,
            getLocalAppsService: () => localAppsService,
            getGpuiService: () => gpuiService,
            appVersion: app.getVersion(),
            onMutation: () => scheduleAppStateBroadcast(0)
          });
          return { version: 1, id, ok: true, data };
        } catch (error) {
          const candidate = error as { code?: unknown; message?: unknown; details?: unknown };
          return {
            version: 1,
            id,
            ok: false,
            error: {
              code: typeof candidate?.code === "string" ? candidate.code : "PROFILEPILOT_MANAGEMENT_ERROR",
              message: typeof candidate?.message === "string" ? candidate.message : String(error),
              ...(candidate?.details === undefined ? {} : { details: candidate.details })
            }
          };
        }
      }
    });
    if (!IS_BACKGROUND_E2E && (!IS_ELECTRON_SMOKE_TEST || process.env.CPM_E2E_ENABLE_GLOBAL_SHORTCUTS === "1")) {
      await registerGlobalShortcuts();
    }
    createMainWindow();
    createAppTray();
    if (IS_E2E_DRIVER_TEST) {
      startE2eDriver({
        socketPath: E2E_DRIVER_SOCKET,
        mode: IS_BACKGROUND_E2E ? "background" : "desktop",
        getWindow: (target) => (target === "mini" ? miniWindow : mainWindow),
        triggerMiniHotkeyHandler: summonMiniWindowViaHotkey,
        getWindowSnapshot: () => ({
          all: BrowserWindow.getAllWindows().map(windowSnapshot),
          main: windowSnapshot(mainWindow),
          mini: windowSnapshot(miniWindow),
          miniPanelOpen: miniWindowPanelOpen,
          miniPanelPinned,
          miniShortcut: {
            accelerator: MINI_SUMMON_SHORTCUT,
            isRegistered: globalShortcut.isRegistered(MINI_SUMMON_SHORTCUT)
          }
        })
      });
    }
    if (!IS_ELECTRON_SMOKE_TEST) {
      startStateCoordinator();
    }

    appWindowRequestsReady = true;
    if (pendingShowMainWindow) {
      pendingShowMainWindow = false;
      await showMainWindow();
    }

    // 点击 Dock 图标：始终把主控制台拉回来（必要时重建），并收起悬浮窗。
    // 覆盖“主窗口已关闭、只剩悬浮窗”的情况——此时旧逻辑会因为还有窗口而什么都不做。
    app.on("activate", () => {
      // 若这次激活来自点击悬浮窗本身（App 在后台时点小球 → 光标落在悬浮窗内），
      // 交给悬浮窗自己展开面板，不要抢回主窗口，否则一点小球就变回大窗口。
      if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible() && isMiniWindowPointerInside()) {
        raiseMiniWindow(miniWindow);
        return;
      }
      void showMainWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !appTray) {
    shutdownReason = "window-all-closed";
    app.quit();
  }
});

const shutdown = new ShutdownCoordinator({
  stages: [
    { name: "skydive-overlay", run: () => skydiveService?.close() },
    { name: "gpui-sessions", run: () => gpuiService?.close() },
    { name: "flows-service", run: () => flowsService?.close() },
    { name: "phone-sessions", run: () => phonesService?.close() },
    { name: "input-control", run: () => closeInputControl({
      closeDesktop: () => desktopService?.close(),
      closeOverlay: () => profileManager.disposeAgentOverlay(),
      closeRuntime: () => windowsInputRuntime?.dispose()
    }) },
    { name: "windows-discovery", run: () => closeWindowsSampler() },
    { name: "mobile-connections", run: () => mobileService?.close() },
    { name: "state-coordinator", run: () => stopStateCoordinator() },
    { name: "tasks-save-and-handoff", run: () => taskService?.close() },
    { name: "browser-connection", run: () => browserConnection?.close() },
    { name: "management-server", run: async () => { await managementServer?.close(); managementServer = null; } }
  ],
  log: (level, event, message, details) => writeDiagnosticLog(level, "app", event, message, details),
  requestQuit: () => { if (!finishRequestedAppUpdate(shutdown.clean)) app.quit(); },
  // app.exit bypasses Electron's cancellable quit hooks. Leave runtime-state
  // unclean on this path so the next start reports unfinished cleanup honestly.
  forceExit: () => app.exit(1)
});

app.on("before-quit", (event) => {
  appQuitting = true;
  pendingShowMainWindow = false;
  cancelMainWindowFirstPaint("quit");
  shutdown.beforeQuit(event, shutdownReason);
});

app.on("will-quit", () => {
  shutdown.willQuit();
  appTray?.destroy();
  appTray = null;
  globalShortcut.unregisterAll();
});

app.on("quit", () => {
  if (shutdown.clean) stopRuntimeStateTracking("electron.quit");
  writeDiagnosticLog(shutdown.clean ? "info" : "error", "app", "app.stopped", "ProfilePilot 主进程已停止", { clean: shutdown.clean });
  shutdown.didQuit();
});

function windowSnapshot(windowRef: BrowserWindow | null): Record<string, unknown> | null {
  if (!windowRef || windowRef.isDestroyed()) return null;
  return {
    bounds: windowRef.getBounds(),
    contentBounds: windowRef.getContentBounds(),
    visible: windowRef.isVisible(),
    focused: windowRef.isFocused(),
    minimized: windowRef.isMinimized(),
    alwaysOnTop: windowRef.isAlwaysOnTop(),
    title: windowRef.getTitle(),
    backgroundColor: windowRef.getBackgroundColor(),
    captionAppearance: windowRef === mainWindow ? mainWindowAppearance : undefined
  };
}
