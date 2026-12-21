import { BROWSER_CONNECTION_CHANNEL, BROWSER_CONNECTION_CHANGED, type BrowserConnectionApi, type BrowserConnectionSnapshot } from "./shared/browser-connection";
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { APP_UPDATE_CHANNEL, type AppUpdateApi } from './shared/app-update';
contextBridge.exposeInMainWorld('appUpdate', {
  status: () => ipcRenderer.invoke(APP_UPDATE_CHANNEL, 'status'),
  open: () => ipcRenderer.invoke(APP_UPDATE_CHANNEL, 'open')
} satisfies AppUpdateApi);
import { IPC_CHANNELS } from "./shared/ipc";
import { LOCAL_APPS_CHANNEL, type LocalAppsApi } from "./shared/local-apps";
import { DESKTOP_CHANNEL, DESKTOP_CHANGED, type DesktopApi, type DesktopStatus, type DesktopReturnExpectation } from "./shared/desktop";
import { SKYDIVE_CHANNEL, SKYDIVE_CHANGED, type SkydiveApi, type SkydiveSnapshot } from "./shared/skydive";
import { PHONE_CHANNEL, PHONE_CHANGED, type PhonesApi, type PhonesSnapshot } from "./shared/phones";
import { MOBILE_CHANNEL, MOBILE_CHANGED, type MobileApi, type MobileSnapshot } from "./shared/mobile";
import { TASK_CHANNEL, TASK_CHANGED, TASK_STREAM, TASK_PREVIEW, type TaskApi, type TaskListUpdate, type TaskPreviewUpdate, type TaskStreamUpdate } from "./shared/tasks";
import { FLOWS_CHANNEL, FLOWS_CHANGED, FLOWS_RUN_EVENT, FLOWS_RECORD_EVENT, type FlowsApi, type FlowListSnapshot, type FlowRunStreamEvent, type FlowRecordStatus } from "./shared/flows";
import type {
  AccountSyncDiffResult,
  AccountSyncRequest,
  AccountSyncResult,
  AgentIntegrationDiagnostic,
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
  CancelOperationRequest,
  CdpLiveView,
  CdpLiveViewOptions,
  CdpPortSuggestion,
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
  OperationProgress,
  ProfileAgentSettings,
  ProfileProxyConfig,
  ProfileManagerApi,
  ProfileReadinessReceipt,
  ProfileReadinessRequest,
  TakeoverAgentConnectionsRequest,
  TakeoverAgentConnectionsResponse
} from "./shared/types";

import type { AgentZoomCommand } from "./shared/workspace-zoom";

contextBridge.exposeInMainWorld("desktopWindow", {
  platform: process.platform,
  reloadWorkspace: () => ipcRenderer.send(IPC_CHANNELS.reloadWorkspace),
  reportStartupFailure: (reason: string) => ipcRenderer.send(IPC_CHANNELS.workspaceStartupFailure, reason),
  onNavigate: (listener: (href: string) => void) => {
    const handler = (_event: IpcRendererEvent, href: string) => listener(href);
    ipcRenderer.on(IPC_CHANNELS.navigateWorkspace, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.navigateWorkspace, handler);
  },
  onAgentZoom: (listener: (command: AgentZoomCommand) => void) => {
    const handler = (_event: IpcRendererEvent, command: AgentZoomCommand) => {
      if (command === "in" || command === "out" || command === "reset") listener(command);
    };
    ipcRenderer.on(IPC_CHANNELS.zoomAgentWorkspace, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.zoomAgentWorkspace, handler);
  },
  setAppearance: (background: string, symbols: string, guideActive = false) => {
    ipcRenderer.send(IPC_CHANNELS.setWindowAppearance, background, symbols, guideActive);
  }
});

const mobileApi: MobileApi = {
  snapshot: () => ipcRenderer.invoke(MOBILE_CHANNEL, "snapshot"),
  configure: input => ipcRenderer.invoke(MOBILE_CHANNEL, "configure", input),
  pair: endpoint => ipcRenderer.invoke(MOBILE_CHANNEL, "pair", endpoint),
  revoke: id => ipcRenderer.invoke(MOBILE_CHANNEL, "revoke", id),
  updateDevice: (id, input) => ipcRenderer.invoke(MOBILE_CHANNEL, "updateDevice", id, input),
  openApkFolder: () => ipcRenderer.invoke(MOBILE_CHANNEL, "openApkFolder"),
  onChanged: listener => { const handler = (_event: IpcRendererEvent, snapshot: MobileSnapshot) => listener(snapshot); ipcRenderer.on(MOBILE_CHANGED, handler); return () => ipcRenderer.removeListener(MOBILE_CHANGED, handler); }
};
contextBridge.exposeInMainWorld("mobile", mobileApi);

const profileManagerApi: ProfileManagerApi = {
  getStartupSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getStartupSettings),
  setStartupEnabled: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.setStartupEnabled, enabled),
  getState: (): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.getState),
  getInitialState: (): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.getInitialState),
  onStateChanged: (listener: (state: AppState) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, state: AppState): void => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.stateChanged, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.stateChanged, handler);
  },
  getTakeoverHistory: (): Promise<AgentTakeoverEvent[]> => ipcRenderer.invoke(IPC_CHANNELS.getTakeoverHistory),
  createProfile: (input: string | CreateProfileInput): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.createProfile, input),
  renameProfile: (id: string, name: string): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.renameProfile, id, name),
  launchProfile: (id: string, options?: LaunchProfileOptions): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.launchProfile, id, options ?? null),
  launchProfileWithCdp: (id: string, port?: number | null, options?: LaunchProfileOptions): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.launchProfileWithCdp, id, port, options ?? null),
  connectRunningSystemChrome: (id: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.connectRunningSystemChrome, id),
  suggestCdpPort: (preferredPort?: number | null): Promise<CdpPortSuggestion> =>
    ipcRenderer.invoke(IPC_CHANNELS.suggestCdpPort, preferredPort),
  getBifrostSnapshot: (): Promise<BifrostSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.getBifrostSnapshot),
  disableBifrostRule: (ruleName: string): Promise<BifrostSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.disableBifrostRule, ruleName),
  setProfileProxy: (id: string, config: ProfileProxyConfig | null): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setProfileProxy, id, config),
  setProfileAgentSettings: (id: string, settings: ProfileAgentSettings): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setProfileAgentSettings, id, settings),
  setMiniProfilePinned: (id: string, pinned: boolean): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setMiniProfilePinned, id, pinned),
  setMiniProfileOrder: (ids: string[]): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setMiniProfileOrder, ids),
  setMainProfileOrder: (ids: string[]): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setMainProfileOrder, ids),
  setQuickLaunchShortcut: (id: string, shortcut: string | null): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setQuickLaunchShortcut, id, shortcut),
  setQuickLaunchRecording: (active: boolean): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.setQuickLaunchRecording, active),
  setMiniPanelPinned: (pinned: boolean): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.setMiniPanelPinned, pinned),
  onMiniPanelPinnedChanged: (listener: (pinned: boolean) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, pinned: boolean): void => {
      listener(Boolean(pinned));
    };

    ipcRenderer.on(IPC_CHANNELS.miniPanelPinnedChanged, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.miniPanelPinnedChanged, handler);
  },
  showMiniWindow: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.showMiniWindow),
  hideMiniWindow: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.hideMiniWindow),
  showMainWindow: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.showMainWindow),
  setMiniWindowPanelOpen: (open: boolean): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.setMiniWindowPanelOpen, open),
  resizeMiniPanel: (height: number): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.resizeMiniPanel, height),
  requestMiniWindowPanelClose: (): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.requestMiniWindowPanelClose),
  dragMiniWindow: (screenX: number, screenY: number, phase: "start" | "move" | "end"): Promise<void> =>
    ipcRenderer.invoke(IPC_CHANNELS.dragMiniWindow, screenX, screenY, phase),
  isMiniWindowPointerInside: (): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.isMiniWindowPointerInside),
  onMiniWindowPanelOpenChanged: (listener: (open: boolean) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, open: boolean): void => {
      listener(Boolean(open));
    };

    ipcRenderer.on(IPC_CHANNELS.miniWindowPanelOpenChanged, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.miniWindowPanelOpenChanged, handler);
  },
  readGlobalInstructions: (): Promise<GlobalInstructionsSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.readGlobalInstructions),
  writeGlobalInstruction: (request: GlobalInstructionUpdateRequest): Promise<GlobalInstructionsSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.writeGlobalInstruction, request),
  undoGlobalInstruction: (request: GlobalInstructionUndoRequest): Promise<GlobalInstructionsSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.undoGlobalInstruction, request),
  ensureClaudeInstructionShell: (): Promise<GlobalInstructionsSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.ensureClaudeInstructionShell),
  inspectProfileReadiness: (request: ProfileReadinessRequest): Promise<ProfileReadinessReceipt> =>
    ipcRenderer.invoke(IPC_CHANNELS.inspectProfileReadiness, request),
  focusProfile: (id: string): Promise<void> => ipcRenderer.invoke(IPC_CHANNELS.focusProfile, id),
  isProfileFrontmost: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.isProfileFrontmost, id),
  closeProfile: (id: string): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.closeProfile, id),
  focusExternalInstance: (userDataDir: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.focusExternalInstance, userDataDir),
  closeExternalInstance: (userDataDir: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.closeExternalInstance, userDataDir),
  disconnectCdpClient: (profileId: string, pid: number): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.disconnectCdpClient, profileId, pid),
  takeoverAgentConnections: (
    profileId: string,
    sessionOrOptions?: string | TakeoverAgentConnectionsRequest
  ): Promise<TakeoverAgentConnectionsResponse> =>
    ipcRenderer.invoke(IPC_CHANNELS.takeoverAgentConnections, profileId, sessionOrOptions),
  resumeAgentConnections: (
    profileId: string,
    sessionOrOptions?: string | TakeoverAgentConnectionsRequest
  ): Promise<TakeoverAgentConnectionsResponse> =>
    ipcRenderer.invoke(IPC_CHANNELS.resumeAgentConnections, profileId, sessionOrOptions),
  setAgentOverlayEnabled: (enabled: boolean): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setAgentOverlayEnabled, enabled),
  setShellIntegrationEnabled: (enabled: boolean): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setShellIntegrationEnabled, enabled),
  inspectAgentIntegration: (): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.inspectAgentIntegration),
  setDefaultProfile: id => ipcRenderer.invoke(IPC_CHANNELS.setDefaultProfile, id),
  setAgentWrapperEnabled: (tool, enabled): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.setAgentWrapperEnabled, tool, enabled),
  setAgentSkillEnabled: (tool, enabled): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.setAgentSkillEnabled, tool, enabled),
  setProfilePilotCliEnabled: (enabled): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.setProfilePilotCliEnabled, enabled),
  setProfilePilotCliSkillEnabled: (enabled): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.setProfilePilotCliSkillEnabled, enabled),
  requestInputGuardPermission: (): Promise<AgentIntegrationDiagnostic> =>
    ipcRenderer.invoke(IPC_CHANNELS.requestInputGuardPermission),
  openInputGuardSettings: (): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.openInputGuardSettings),
  prepareProfileForAgent: (profileId: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.prepareProfileForAgent, profileId),
  openProfileFolder: (id: string): Promise<AppState> => ipcRenderer.invoke(IPC_CHANNELS.openProfileFolder, id),
  openProfileExtensionsPage: (id: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.openProfileExtensionsPage, id),
  openPath: (targetPath: string): Promise<boolean> => ipcRenderer.invoke(IPC_CHANNELS.openPath, targetPath),
  deleteProfile: (id: string, options?: DeleteProfileOptions): Promise<DeleteProfileResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.deleteProfile, id, options),
  inspectAccountSyncDiff: (request: AccountSyncRequest): Promise<AccountSyncDiffResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.inspectAccountSyncDiff, request),
  scanProfileExtensions: (profileId: string): Promise<ExtensionScanResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.scanProfileExtensions, profileId),
  inspectExtensionMigrationDiff: (request: ExtensionMigrationRequest): Promise<ExtensionMigrationDiffResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.inspectExtensionMigrationDiff, request),
  migrateExtensions: (request: ExtensionMigrationRequest): Promise<ExtensionMigrationResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.migrateExtensions, request),
  deleteProfileExtension: (profileId: string, extensionId: string): Promise<ExtensionDeleteResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.deleteProfileExtension, profileId, extensionId),
  syncAccount: (request: AccountSyncRequest): Promise<AccountSyncResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.syncAccount, request),
  cloneProfiles: (request: CloneProfilesRequest): Promise<CloneProfilesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.cloneProfiles, request),
  refreshClones: (sourceProfileId: string): Promise<RefreshClonesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.refreshClones, sourceProfileId),
  resetClone: (profileId: string): Promise<AccountSyncResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.resetClone, profileId),
  recycleIdleClones: (days: number): Promise<RecycleIdleClonesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.recycleIdleClones, days),
  setProfileTag: (profileId: string, tag: string): Promise<AppState> =>
    ipcRenderer.invoke(IPC_CHANNELS.setProfileTag, profileId, tag),
  launchClones: (sourceProfileId: string): Promise<LaunchClonesResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.launchClones, sourceProfileId),
  cancelOperation: (request: CancelOperationRequest): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.cancelOperation, request),
  controlOperation: (request: ControlOperationRequest): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.controlOperation, request),
  getCdpLiveView: (port: number, options?: CdpLiveViewOptions): Promise<CdpLiveView> =>
    ipcRenderer.invoke(IPC_CHANNELS.getCdpLiveView, port, options),
  onOperationProgress: (listener: (progress: OperationProgress) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, progress: OperationProgress): void => {
      listener(progress);
    };

    ipcRenderer.on(IPC_CHANNELS.operationProgress, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.operationProgress, handler);
  },
  onAgentTakeover: (listener: (event: AgentTakeoverEvent) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, takeover: AgentTakeoverEvent): void => {
      listener(takeover);
    };

    ipcRenderer.on(IPC_CHANNELS.agentTakeover, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.agentTakeover, handler);
  },
  onAgentOverlayReveal: (listener: (event: AgentOverlayRevealEvent) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, reveal: AgentOverlayRevealEvent): void => {
      listener(reveal);
    };

    ipcRenderer.on(IPC_CHANNELS.agentOverlayReveal, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.agentOverlayReveal, handler);
  }
};

contextBridge.exposeInMainWorld("profileManager", profileManagerApi);
const browserConnectionApi: BrowserConnectionApi = {
  pairNativeBrowser: id => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "pairNativeBrowser", id),
  getNativeLiveView: id => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "getNativeLiveView", id),
  authorizeNativeBrowser: id => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "authorizeNativeBrowser", id),
  disconnectNativeBrowser: id => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "disconnectNativeBrowser", id),
  openNativeExtensionFolder: () => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "openNativeExtensionFolder"),
  snapshot: () => ipcRenderer.invoke(BROWSER_CONNECTION_CHANNEL, "snapshot"),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, snapshot: BrowserConnectionSnapshot) => listener(snapshot);
    ipcRenderer.on(BROWSER_CONNECTION_CHANGED, handler);
    return () => ipcRenderer.removeListener(BROWSER_CONNECTION_CHANGED, handler);
  }
};
contextBridge.exposeInMainWorld("browserConnection", browserConnectionApi);
const taskApi: TaskApi = {
  reviewSnapshot: () => ipcRenderer.invoke(TASK_CHANNEL, "reviewSnapshot"),
  reviewConfigure: input => ipcRenderer.invoke(TASK_CHANNEL, "reviewConfigure", input),
  reviewRun: kind => ipcRenderer.invoke(TASK_CHANNEL, "reviewRun", kind),
  reviewReport: id => ipcRenderer.invoke(TASK_CHANNEL, "reviewReport", id),
  reviewFeedback: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "reviewFeedback", ...args),
  reviewExportWorkflow: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "reviewExportWorkflow", ...args),
  reviewSaveAsTemplate: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "reviewSaveAsTemplate", ...args),
  reviewSaveWorkflowTemplate: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "reviewSaveWorkflowTemplate", ...args),
  openLink: url => ipcRenderer.invoke(TASK_CHANNEL, "openLink", url),
  focusTaskBrowser: id => ipcRenderer.invoke(TASK_CHANNEL, "focusTaskBrowser", id),
  watchPreview: id => ipcRenderer.invoke(TASK_CHANNEL, "watchPreview", id),
  ackPreview: (id, frameId) => ipcRenderer.invoke(TASK_CHANNEL, "ackPreview", id, frameId),
  onPreview: listener => {
    const handler = (_event: IpcRendererEvent, update: TaskPreviewUpdate): void => listener(update);
    ipcRenderer.on(TASK_PREVIEW, handler); return () => ipcRenderer.removeListener(TASK_PREVIEW, handler);
  },
  snapshot: () => ipcRenderer.invoke(TASK_CHANNEL, "snapshot"),
  list: () => ipcRenderer.invoke(TASK_CHANNEL, "list"),
  detail: (id, version) => ipcRenderer.invoke(TASK_CHANNEL, "detail", id, version),
  search: query => ipcRenderer.invoke(TASK_CHANNEL, "search", query),
  getMemory: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "getMemory", ...args),
  setMemoryEnabled: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "setMemoryEnabled", ...args),
  writeMemory: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "writeMemory", ...args),
  deleteMemory: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "deleteMemory", ...args),
  create: (input) => ipcRenderer.invoke(TASK_CHANNEL, "create", input),
  retryItems: (id, items) => ipcRenderer.invoke(TASK_CHANNEL, "retryItems", id, items),
  control: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "control", ...args),
  reply: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "reply", ...args),
  queue: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "queue", ...args),
  permissions: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "permissions", ...args),
  setLimits: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "setLimits", ...args),
  setModel: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "setModel", ...args),
  setMode: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "setMode", ...args),
  compact: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "compact", ...args),
  fork: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "fork", ...args),
  rewind: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "rewind", ...args),
  previewArtifact: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "previewArtifact", ...args),
  saveMaterial: (input) => ipcRenderer.invoke(TASK_CHANNEL, "saveMaterial", input),
  deleteMaterial: (id) => ipcRenderer.invoke(TASK_CHANNEL, "deleteMaterial", id),
  importAttachments: () => ipcRenderer.invoke(TASK_CHANNEL, "importAttachments"),
  deleteAttachment: (id) => ipcRenderer.invoke(TASK_CHANNEL, "deleteAttachment", id),
  saveSettings: (input) => ipcRenderer.invoke(TASK_CHANNEL, "saveSettings", input),
  testConnection: () => ipcRenderer.invoke(TASK_CHANNEL, "testConnection"),
  listModels: () => ipcRenderer.invoke(TASK_CHANNEL, "listModels"),
  saveJevSettings: (input) => ipcRenderer.invoke(TASK_CHANNEL, "saveJevSettings", input),
  testJevConnection: () => ipcRenderer.invoke(TASK_CHANNEL, "testJevConnection"),
  openJevConsole: (page) => ipcRenderer.invoke(TASK_CHANNEL, "openJevConsole", page),
  saveSchedule: (input) => ipcRenderer.invoke(TASK_CHANNEL, "saveSchedule", input),
  deleteSchedule: (id) => ipcRenderer.invoke(TASK_CHANNEL, "deleteSchedule", id),
  saveTemplate: (input) => ipcRenderer.invoke(TASK_CHANNEL, "saveTemplate", input),
  deleteTemplate: (id) => ipcRenderer.invoke(TASK_CHANNEL, "deleteTemplate", id),
  deleteTask: (id) => ipcRenderer.invoke(TASK_CHANNEL, "deleteTask", id),
  updateTaskMetadata: (id, input) => ipcRenderer.invoke(TASK_CHANNEL, "updateTaskMetadata", id, input),
  exportData: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "exportData", ...args),
  openArtifact: (...args) => ipcRenderer.invoke(TASK_CHANNEL, "openArtifact", ...args),
  onChanged: (listener) => {
    const handler = (_event: IpcRendererEvent, snapshot: TaskListUpdate): void => listener(snapshot);
    ipcRenderer.on(TASK_CHANGED, handler); return () => ipcRenderer.removeListener(TASK_CHANGED, handler);
  },
  onStream: listener => {
    const handler = (_event: IpcRendererEvent, update: TaskStreamUpdate) => listener(update);
    ipcRenderer.on(TASK_STREAM, handler); return () => ipcRenderer.removeListener(TASK_STREAM, handler);
  }
};
contextBridge.exposeInMainWorld("tasks", taskApi);
const localAppsApi: LocalAppsApi = {
  list: options => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "list", options),
  save: input => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "save", input),
  remove: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "remove", id),
  start: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "start", id),
  stop: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "stop", id),
  restart: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "restart", id),
  connect: (id, options) => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "connect", id, options),
  preview: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "preview", id),
  showWindow: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "showWindow", id),
  logs: (id, options) => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "logs", id, options),
  pickDirectory: () => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "pickDirectory"),
  openDirectory: id => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "openDirectory", id),
  openDebugger: (id, kind, targetId) => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "openDebugger", id, kind, targetId),
  agentControl: (id, command) => ipcRenderer.invoke(LOCAL_APPS_CHANNEL, "agentControl", id, command)
};
contextBridge.exposeInMainWorld("localApps", localAppsApi);
const phonesApi: PhonesApi = {
  smsInbox: () => ipcRenderer.invoke(PHONE_CHANNEL, "sms-inbox"),
  iphoneSmsStatus: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-sms-status"),
  iphoneSmsSync: enabled => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-sms-sync", { enabled }),
  iphoneSmsOpenPermissions: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-sms-permissions"),
  onSmsReceived(listener) {
    const update = () => listener();
    ipcRenderer.on("phone-sms-received", update);
    return () => { ipcRenderer.removeListener("phone-sms-received", update); };
  },
  iphoneSetup: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-setup", {}),
  iphoneDoctor: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-doctor", {}),
  iphonePrepareWda: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-prepare-wda", {}),
  iphoneUsbStart: input => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-usb-start", input),
  iphoneUsbStatus: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-usb-status", {}),
  iphoneUsbStop: udid => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-usb-stop", { udid }),
  iphoneInstallSigned: (udid, ipa) => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-install-signed", { udid, ipa }),
  iphoneSelectFile: kind => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-select-file", { kind }),
  iphoneOpenGuide: kind => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-open-guide", { kind }),
  iphoneShowArtifact: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-show-artifact", {}),
  iphoneSigningSetup: () => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-signing-setup", {}),
  iphoneSignSideloadly: (udid, bundleId) => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-sign-sideloadly", { udid, bundleId }),
  iphoneRevealDeveloperMode: udid => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-devmode-reveal", { udid }),
  iphoneAdd: input => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-add", input),
  iphoneForget: id => ipcRenderer.invoke(PHONE_CHANNEL, "iphone-forget", { id }),
  followCommand: command => ipcRenderer.invoke(PHONE_CHANNEL, "follow-command", command),
  basicStart: (id, mode, controller, task) => ipcRenderer.invoke(PHONE_CHANNEL, "basic-start", { id, mode, controller, task }),
  cameraProbe: id => ipcRenderer.invoke(PHONE_CHANNEL, "camera-probe", { id }),
  cameraSources: () => ipcRenderer.invoke(PHONE_CHANNEL, "camera-sources"),
  cameraStart: input => ipcRenderer.invoke(PHONE_CHANNEL, "camera-start", input),
  cameraCommand: input => ipcRenderer.invoke(PHONE_CHANNEL, "camera-command", input),
  basicControl: (id, command) => ipcRenderer.invoke(PHONE_CHANNEL, `basic-${command}`, { id }),
  basicSetMode: input => ipcRenderer.invoke(PHONE_CHANNEL, "basic-mode", input),
  basicPerform: input => ipcRenderer.invoke(PHONE_CHANNEL, "basic-action", input),
  snapshot: () => ipcRenderer.invoke(PHONE_CHANNEL, "snapshot"),
  cloudPair: url => ipcRenderer.invoke(PHONE_CHANNEL, "cloud-pair", { url }),
  cloudForget: id => ipcRenderer.invoke(PHONE_CHANNEL, "cloud-forget", { id }),
  discoverDevices: () => ipcRenderer.invoke(PHONE_CHANNEL, "device-discover", {}),
  addNearby: id => ipcRenderer.invoke(PHONE_CHANNEL, "device-add-nearby", { id }),
  addDeviceCode: (code, url) => ipcRenderer.invoke(PHONE_CHANNEL, "device-add-code", { code, url }),
  forgetRegistered: id => ipcRenderer.invoke(PHONE_CHANNEL, "device-forget", { id }),
  listEmulators: () => ipcRenderer.invoke(PHONE_CHANNEL, "emulator-list"),
  androidSetupSnapshot: () => ipcRenderer.invoke(PHONE_CHANNEL, "android-setup-snapshot"),
  androidSetupCatalog: () => ipcRenderer.invoke(PHONE_CHANNEL, "android-setup-catalog"),
  androidSetupStart: action => ipcRenderer.invoke(PHONE_CHANNEL, "android-setup-start", action),
  androidSetupCancel: id => ipcRenderer.invoke(PHONE_CHANNEL, "android-setup-cancel", { id }),
  connectEmulator: name => ipcRenderer.invoke(PHONE_CHANNEL, "emulator-connect", { name }),
  discoverWireless: id => ipcRenderer.invoke(PHONE_CHANNEL, "wireless-discover", id ? { id } : {}),
  pairWireless: (address, code) => ipcRenderer.invoke(PHONE_CHANNEL, "wireless-pair", { address, code }),
  connectWireless: address => ipcRenderer.invoke(PHONE_CHANNEL, "wireless-connect", { address }),
  autoConnectWireless: id => ipcRenderer.invoke(PHONE_CHANNEL, "wireless-connect", { id }),
  connect: id => ipcRenderer.invoke(PHONE_CHANNEL, "connect", { id, update: false }),
  disconnect: id => ipcRenderer.invoke(PHONE_CHANNEL, "disconnect", { id }),
  prepare: id => ipcRenderer.invoke(PHONE_CHANNEL, "connect", { id }),
  inspect: id => ipcRenderer.invoke(PHONE_CHANNEL, "inspect", { id }),
  preview: id => ipcRenderer.invoke(PHONE_CHANNEL, "preview", { id }),
  screen: id => ipcRenderer.invoke(PHONE_CHANNEL, "screen", { id }),
  videoStart: (id, basic) => ipcRenderer.invoke(PHONE_CHANNEL, "video-start", { id, basic }),
  videoRead: streamId => ipcRenderer.invoke(PHONE_CHANNEL, "video-read", { streamId }),
  videoStop: streamId => ipcRenderer.invoke(PHONE_CHANNEL, "video-stop", { streamId }),
  openSettings: (id, setting) => ipcRenderer.invoke(PHONE_CHANNEL, "settings", { id, setting }),
  rename: (id, name) => ipcRenderer.invoke(PHONE_CHANNEL, "rename", { id, name }),
  setDefault: id => ipcRenderer.invoke(PHONE_CHANNEL, "default", { id }),
  start: (id, mode, controller, task, keepScreenOn) => ipcRenderer.invoke(PHONE_CHANNEL, "start", { id, mode, controller, task, ...(keepScreenOn === undefined ? {} : { keepScreenOn }) }),
  control: (id, command, expected) => ipcRenderer.invoke(PHONE_CHANNEL, command, expected ? { id, expected } : { id }),
  wake: id => ipcRenderer.invoke(PHONE_CHANNEL, "wake", { id }),
  saveUnlockSecret: input => ipcRenderer.invoke(PHONE_CHANNEL, "unlock-secret-save", input),
  deleteUnlockSecret: id => ipcRenderer.invoke(PHONE_CHANNEL, "unlock-secret-delete", { id }),
  perform: input => ipcRenderer.invoke(PHONE_CHANNEL, "action", input),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, snapshot: PhonesSnapshot) => listener(snapshot);
    ipcRenderer.on(PHONE_CHANGED, handler); return () => ipcRenderer.removeListener(PHONE_CHANGED, handler);
  }
};
contextBridge.exposeInMainWorld("phones", phonesApi);
const desktopApi: DesktopApi = {
  status: () => ipcRenderer.invoke(DESKTOP_CHANNEL, 'status'),
  windows: () => ipcRenderer.invoke(DESKTOP_CHANNEL, 'windows'),
  preview: id => ipcRenderer.invoke(DESKTOP_CHANNEL, 'preview', id),
  control: (action: 'return' | 'takeover' | 'stop', expected?: DesktopReturnExpectation) => ipcRenderer.invoke(DESKTOP_CHANNEL, 'control', action === 'return'
    ? { action, session: expected?.session, generation: expected?.generation, revision: expected?.revision } : action),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, status: DesktopStatus) => listener(status);
    ipcRenderer.on(DESKTOP_CHANGED, handler); return () => ipcRenderer.removeListener(DESKTOP_CHANGED, handler);
  }
};
contextBridge.exposeInMainWorld('desktopControl', desktopApi);

const skydiveApi: SkydiveApi = {
  status: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'status'),
  show: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'show'),
  hide: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'hide'),
  toggle: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'toggle'),
  draw: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'draw', input),
  erase: id => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'erase', { id }),
  clear: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'clear'),
  cursor: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'cursor', input),
  configure: patch => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'config', patch),
  submitPrompt: input => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'submit', input),
  taskControl: action => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'task-control', { action }),
  desktopControl: action => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'desktop-control', { action }),
  setVoiceState: (active, level) => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'voice-state', { active, level }),
  setOverlayInteractive: interactive => ipcRenderer.send('skydive:overlay-interactive', Boolean(interactive)),
  openMainWindow: () => ipcRenderer.invoke(SKYDIVE_CHANNEL, 'open-main'),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, snapshot: SkydiveSnapshot) => listener(snapshot);
    ipcRenderer.on(SKYDIVE_CHANGED, handler);
    return () => ipcRenderer.removeListener(SKYDIVE_CHANGED, handler);
  }
};
contextBridge.exposeInMainWorld('skydive', skydiveApi);

const gpuiApi: import('./shared/gpui').GpuiApi = {
  ready: () => ipcRenderer.invoke('profilepilot:gpui', 'ready'),
  status: () => ipcRenderer.invoke('profilepilot:gpui', 'status'),
  apps: () => ipcRenderer.invoke('profilepilot:gpui', 'apps'),
  configure: () => ipcRenderer.invoke('profilepilot:gpui', 'configure'),
  control: (action, session, revision) => ipcRenderer.invoke('profilepilot:gpui', 'control', { action, session, revision }),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, value: import('./shared/gpui').GpuiStatus) => listener(value);
    ipcRenderer.on('profilepilot:gpui-changed', handler); return () => ipcRenderer.removeListener('profilepilot:gpui-changed', handler);
  }
};
contextBridge.exposeInMainWorld('gpuiControl', gpuiApi);

const flowsApi: FlowsApi = {
  list: () => ipcRenderer.invoke(FLOWS_CHANNEL, "list"),
  get: (name, version) => ipcRenderer.invoke(FLOWS_CHANNEL, "get", { name, version }),
  save: (flow, options) => ipcRenderer.invoke(FLOWS_CHANNEL, "save", { flow, options }),
  validate: flowOrName => ipcRenderer.invoke(FLOWS_CHANNEL, "validate", flowOrName),
  delete: name => ipcRenderer.invoke(FLOWS_CHANNEL, "delete", { name }),
  exportJson: (name, options) => ipcRenderer.invoke(FLOWS_CHANNEL, "exportJson", { name, ...options }),
  importJson: input => ipcRenderer.invoke(FLOWS_CHANNEL, "importJson", input),
  startRecord: input => ipcRenderer.invoke(FLOWS_CHANNEL, "startRecord", input),
  appendRecordEvent: input => ipcRenderer.invoke(FLOWS_CHANNEL, "appendRecordEvent", input),
  stopRecord: input => ipcRenderer.invoke(FLOWS_CHANNEL, "stopRecord", input || {}),
  recordStatus: () => ipcRenderer.invoke(FLOWS_CHANNEL, "recordStatus"),
  dryRun: input => ipcRenderer.invoke(FLOWS_CHANNEL, "dryRun", input),
  run: input => ipcRenderer.invoke(FLOWS_CHANNEL, "run", input),
  listPatches: name => ipcRenderer.invoke(FLOWS_CHANNEL, "listPatches", { name }),
  approvePatch: (name, patchId) => ipcRenderer.invoke(FLOWS_CHANNEL, "approvePatch", { name, patchId }),
  rollback: (name, toVersion) => ipcRenderer.invoke(FLOWS_CHANNEL, "rollback", { name, toVersion }),
  onChanged: listener => {
    const handler = (_event: IpcRendererEvent, snapshot: FlowListSnapshot) => listener(snapshot);
    ipcRenderer.on(FLOWS_CHANGED, handler);
    return () => ipcRenderer.removeListener(FLOWS_CHANGED, handler);
  },
  onRunEvent: listener => {
    const handler = (_event: IpcRendererEvent, event: FlowRunStreamEvent) => listener(event);
    ipcRenderer.on(FLOWS_RUN_EVENT, handler);
    return () => ipcRenderer.removeListener(FLOWS_RUN_EVENT, handler);
  },
  onRecordEvent: listener => {
    const handler = (_event: IpcRendererEvent, status: FlowRecordStatus) => listener(status);
    ipcRenderer.on(FLOWS_RECORD_EVENT, handler);
    return () => ipcRenderer.removeListener(FLOWS_RECORD_EVENT, handler);
  }
};
contextBridge.exposeInMainWorld("flows", flowsApi);
