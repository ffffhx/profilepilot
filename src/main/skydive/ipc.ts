import { app, BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  SKYDIVE_CHANGED,
  SKYDIVE_CHANNEL,
  type SkydiveActiveTaskSummary,
  type SkydiveConfigPatch,
  type SkydiveDesktopSummary,
  type SkydiveProfileOption,
  type SkydiveReasoningEffort,
  type SkydiveSnapshot
} from '../../shared/skydive';
import { isWorkspaceShell } from '../workspace-shell';
import { writeDiagnosticLog } from '../diagnostic-log';
import { SkydiveService } from './service';

export interface RegisterSkydiveOptions {
  dataDir: string;
  headless?: boolean;
  getActiveTask: () => SkydiveActiveTaskSummary | null;
  getDesktopSummary: () => { summary: SkydiveDesktopSummary | null; windowBounds?: { x: number; y: number; width: number; height: number } | null };
  listProfiles: () => Promise<SkydiveProfileOption[]>;
  submitTaskPrompt: (input: { prompt: string; profileId: string; steer: boolean; reasoningEffort: SkydiveReasoningEffort }) => Promise<{ taskId: string; steered: boolean }>;
  controlTask: (taskId: string, action: 'pause' | 'resume' | 'cancel' | 'takeover') => Promise<void>;
  controlDesktop: (action: 'takeover' | 'stop') => void;
  openMainWindow: () => Promise<void>;
  onStateChanged?: (snapshot: SkydiveSnapshot) => void;
}

const LAUNCHER_WIDTH = 560;
const LAUNCHER_HEIGHT = 216;

export function registerSkydive(options: RegisterSkydiveOptions): SkydiveService {
  const root = path.resolve(__dirname, '../../../public');
  const preload = path.resolve(__dirname, '../../skydive-preload.js');
  const headless = Boolean(options.headless);
  let launcherWindow: BrowserWindow | null = null;
  let overlayWindow: BrowserWindow | null = null;
  let closing = false;

  const diagnostic = (event: string, message: string, error: unknown) => {
    try { writeDiagnosticLog('warn', 'skydive', event, message, { error }); }
    catch { /* ignore */ }
  };

  const trustedUrl = (url: string): boolean => {
    try {
      const resolved = path.resolve(fileURLToPath(url));
      return resolved === path.join(root, 'skydive-launcher.html')
        || resolved === path.join(root, 'skydive-overlay.html')
        || resolved === path.join(root, 'desktop.html')
        || isWorkspaceShell(url, root);
    } catch {
      return false;
    }
  };

  const broadcast = (snapshot: SkydiveSnapshot) => {
    if (closing) return;
    for (const win of BrowserWindow.getAllWindows()) {
      try {
        if (!win.isDestroyed() && trustedUrl(win.webContents.getURL())) {
          win.webContents.send(SKYDIVE_CHANGED, snapshot);
        }
      } catch {
        // Window may be tearing down.
      }
    }
    try { options.onStateChanged?.(snapshot); }
    catch (error) { diagnostic('skydive.state.callback_failed', 'Skydive 状态监听失败。', error); }
  };

  const ensureOverlayWindow = (): BrowserWindow | null => {
    if (headless || closing) return null;
    const display = screen.getPrimaryDisplay();
    const bounds = display.bounds;
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setBounds(bounds, false);
      return overlayWindow;
    }
    overlayWindow = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      title: 'ProfilePilot · Skydive Overlay',
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    overlayWindow.setAlwaysOnTop(true, process.platform === 'darwin' ? 'screen-saver' : 'pop-up-menu');
    if (process.platform === 'darwin') {
      overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
    overlayWindow.on('closed', () => { overlayWindow = null; });
    void overlayWindow.loadFile(path.join(root, 'skydive-overlay.html')).then(() => {
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        overlayWindow.webContents.send(SKYDIVE_CHANGED, service.snapshot());
      }
    }).catch(error => diagnostic('skydive.overlay.load_failed', 'Skydive 屏幕标注层加载失败。', error));
    return overlayWindow;
  };

  const ensureLauncherWindow = (): BrowserWindow | null => {
    if (headless || closing) return null;
    if (launcherWindow && !launcherWindow.isDestroyed()) return launcherWindow;
    const area = screen.getPrimaryDisplay().workArea;
    const x = Math.round(area.x + (area.width - LAUNCHER_WIDTH) / 2);
    const y = Math.round(area.y + Math.max(44, Math.min(110, area.height * 0.12)));
    launcherWindow = new BrowserWindow({
      x,
      y,
      width: LAUNCHER_WIDTH,
      height: LAUNCHER_HEIGHT,
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      title: 'ProfilePilot · Skydive',
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
    launcherWindow.setAlwaysOnTop(true, 'floating');
    if (process.platform === 'darwin') {
      launcherWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    launcherWindow.on('closed', () => {
      launcherWindow = null;
      if (!closing && service.snapshot().launcherOpen) service.hideLauncher();
    });
    void launcherWindow.loadFile(path.join(root, 'skydive-launcher.html')).then(() => {
      if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.webContents.send(SKYDIVE_CHANGED, service.snapshot());
      }
    }).catch(error => diagnostic('skydive.launcher.load_failed', 'Skydive 浮窗加载失败。', error));
    return launcherWindow;
  };

  const service = new SkydiveService({
    dataDir: options.dataDir,
    shortcuts: headless ? undefined : globalShortcut,
    display: {
      getPrimaryDisplayBounds: () => {
        try {
          const b = screen.getPrimaryDisplay().bounds;
          return { x: b.x, y: b.y, width: b.width, height: b.height };
        } catch {
          return { x: 0, y: 0, width: 1440, height: 900 };
        }
      }
    },
    getActiveTask: options.getActiveTask,
    getDesktopSummary: options.getDesktopSummary,
    listProfiles: options.listProfiles,
    submitTaskPrompt: options.submitTaskPrompt,
    controlTask: options.controlTask,
    controlDesktop: options.controlDesktop,
    openMainWindow: options.openMainWindow,
    onLauncherVisibilityChanged: (open, snap) => {
      if (headless || closing) return;
      if (open) {
        const win = ensureLauncherWindow();
        if (!win) return;
        const present = () => {
          if (win.isDestroyed()) return;
          win.show();
          win.focus();
          win.webContents.send(SKYDIVE_CHANGED, snap);
        };
        if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', present);
        else present();
      } else if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.hide();
      }
    },
    onOverlayVisibilityChanged: (visible, snap) => {
      if (headless || closing) return;
      if (visible) {
        const win = ensureOverlayWindow();
        if (!win) return;
        const present = () => {
          if (win.isDestroyed()) return;
          win.setIgnoreMouseEvents(true, { forward: true });
          win.showInactive();
          win.webContents.send(SKYDIVE_CHANGED, snap);
        };
        if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', present);
        else present();
      } else if (overlayWindow && !overlayWindow.isDestroyed()) {
        overlayWindow.hide();
      }
    },
    onSnapshotChanged: broadcast
  });

  ipcMain.handle(SKYDIVE_CHANNEL, async (event, method: string, arg?: unknown) => {
    const url = event.senderFrame?.url || '';
    if (event.senderFrame !== event.sender.mainFrame || !trustedUrl(url)) {
      throw new Error('Skydive 接口只能由 ProfilePilot 本地窗口调用。');
    }
    switch (method) {
      case 'status': return service.snapshot();
      case 'show': return service.showLauncher();
      case 'hide': return service.hideLauncher();
      case 'toggle': return service.toggleLauncher();
      case 'draw': return service.draw((arg || {}) as Parameters<SkydiveService['draw']>[0]);
      case 'erase': {
        const parsed = z.object({ id: z.string().min(1).max(120) }).parse(arg);
        return service.eraseDrawing(parsed.id);
      }
      case 'clear': return service.clearDrawings();
      case 'cursor': return service.updateCursor((arg || {}) as Parameters<SkydiveService['updateCursor']>[0]);
      case 'config': return service.configure((arg || {}) as SkydiveConfigPatch);
      case 'submit': {
        const parsed = z.object({
          prompt: z.string().trim().min(1).max(8192),
          profileId: z.string().min(1).max(200).optional(),
          steer: z.boolean().optional(),
          reasoningEffort: z.enum(['instant', 'low', 'medium', 'high', 'extra-high']).optional()
        }).parse(arg);
        return service.submitPrompt(parsed);
      }
      case 'task-control': {
        const parsed = z.object({ action: z.enum(['pause', 'resume', 'cancel', 'takeover']) }).parse(arg);
        return service.controlActiveTask(parsed.action);
      }
      case 'desktop-control': {
        const parsed = z.object({ action: z.enum(['takeover', 'stop']) }).parse(arg);
        return service.controlDesktop(parsed.action);
      }
      case 'voice-state': {
        const parsed = z.object({ active: z.boolean(), level: z.number().min(0).max(1).optional() }).parse(arg);
        service.setVoiceState(parsed.active, parsed.level ?? 0);
        return undefined;
      }
      case 'open-main':
        await service.openMainWindow();
        return undefined;
      default:
        throw new Error(`未知 Skydive 操作：${method}`);
    }
  });

  ipcMain.on('skydive:overlay-interactive', (event, interactive: boolean) => {
    if (!overlayWindow || overlayWindow.isDestroyed() || event.sender !== overlayWindow.webContents) return;
    if (interactive) overlayWindow.setIgnoreMouseEvents(false);
    else overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  });

  void service.init().catch(error => diagnostic('skydive.init_failed', 'Skydive 初始化失败。', error));

  app.once('will-quit', () => {
    closing = true;
    service.close();
    try { if (launcherWindow && !launcherWindow.isDestroyed()) launcherWindow.destroy(); } catch { /* ignore */ }
    try { if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.destroy(); } catch { /* ignore */ }
    launcherWindow = null;
    overlayWindow = null;
  });

  return service;
}
