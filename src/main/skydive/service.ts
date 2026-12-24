import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  SKYDIVE_DEFAULT_ACCENT,
  computeSkydiveMoveDurationMs,
  mapSkydivePoint,
  normalizeSkydiveColor,
  parseSkydiveDrawCommand,
  type SkydiveActiveTaskSummary,
  type SkydiveConfigPatch,
  type SkydiveCoordSpace,
  type SkydiveCursorState,
  type SkydiveDesktopSummary,
  type SkydiveDrawing,
  type SkydiveDrawingInput,
  type SkydiveManagementCommand,
  type SkydiveMode,
  type SkydivePointerPace,
  type SkydiveProfileOption,
  type SkydiveReasoningEffort,
  type SkydiveSnapshot
} from '../../shared/skydive';
import { DEVICE_ONLY_PROFILE_ID } from '../../shared/tasks';

const MAX_DRAWINGS = 64;
const CURSOR_AUTO_HIDE_MS = 12_000;
const DEFAULT_SHORTCUT_CANDIDATES = ['Alt+Space', 'CommandOrControl+Shift+Space'];

export interface SkydiveShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered?(accelerator: string): boolean;
}

export interface SkydiveDisplayProvider {
  getPrimaryDisplayBounds(): { x: number; y: number; width: number; height: number };
}

export interface SkydiveHostAdapters {
  dataDir?: string;
  now?: () => number;
  shortcuts?: SkydiveShortcutRegistrar;
  display?: SkydiveDisplayProvider;
  getActiveTask?: () => SkydiveActiveTaskSummary | null;
  getDesktopSummary?: () => { summary: SkydiveDesktopSummary | null; windowBounds?: { x: number; y: number; width: number; height: number } | null };
  listProfiles?: () => Promise<SkydiveProfileOption[]>;
  submitTaskPrompt?: (input: { prompt: string; profileId: string; steer: boolean; reasoningEffort: SkydiveReasoningEffort }) => Promise<{ taskId: string; steered: boolean }>;
  controlTask?: (taskId: string, action: 'pause' | 'resume' | 'cancel' | 'takeover') => Promise<void>;
  controlDesktop?: (action: 'takeover' | 'stop') => void;
  openMainWindow?: () => Promise<void>;
  onLauncherVisibilityChanged?: (open: boolean, snapshot: SkydiveSnapshot) => void;
  onOverlayVisibilityChanged?: (visible: boolean, snapshot: SkydiveSnapshot) => void;
  onSnapshotChanged?: (snapshot: SkydiveSnapshot) => void;
}

interface PersistedSkydiveSettings {
  shortcut?: string;
  pace?: SkydivePointerPace;
  cursorEnabled?: boolean;
  reasoningEffort?: SkydiveReasoningEffort;
  selectedProfileId?: string;
}

export class SkydiveService {
  private launcherOpen = false;
  private shortcut = DEFAULT_SHORTCUT_CANDIDATES[0];
  private shortcutRegistered = false;
  private registeredAccelerator: string | null = null;
  private pace: SkydivePointerPace = 'balanced';
  private cursorEnabled = true;
  private reasoningEffort: SkydiveReasoningEffort = 'medium';
  private selectedProfileId = DEVICE_ONLY_PROFILE_ID;
  private voiceActive = false;
  private voiceLevel = 0;
  private drawings: SkydiveDrawing[] = [];
  private cursor: SkydiveCursorState;
  private profiles: SkydiveProfileOption[] = [{ id: DEVICE_ONLY_PROFILE_ID, name: '仅本机设备（不绑浏览器）', isDefault: true }];
  private lastError: string | null = null;
  private closed = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly host: SkydiveHostAdapters = {}) {
    this.now = host.now || Date.now;
    const bounds = this.displayBounds();
    this.cursor = {
      visible: false,
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
      durationMs: 0,
      pace: this.pace,
      clicking: false,
      clickSeq: 0,
      updatedAt: this.now()
    };
    this.sweepTimer = setInterval(() => this.sweepExpired(), 1000);
    this.sweepTimer.unref();
  }

  private settingsPath(): string | null {
    return this.host.dataDir ? path.join(this.host.dataDir, 'skydive-settings.json') : null;
  }

  async init(): Promise<void> {
    await this.loadSettings();
    await this.refreshProfiles().catch(() => undefined);
    this.registerShortcutWithFallback();
    this.emitChanged();
  }

  private async loadSettings(): Promise<void> {
    const file = this.settingsPath();
    if (!file) return;
    try {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as PersistedSkydiveSettings;
      if (typeof parsed.shortcut === 'string' && parsed.shortcut.trim()) this.shortcut = parsed.shortcut.trim();
      if (parsed.pace === 'balanced' || parsed.pace === 'deliberate' || parsed.pace === 'fast') this.pace = parsed.pace;
      if (typeof parsed.cursorEnabled === 'boolean') this.cursorEnabled = parsed.cursorEnabled;
      if (parsed.reasoningEffort && ['instant', 'low', 'medium', 'high', 'extra-high'].includes(parsed.reasoningEffort)) {
        this.reasoningEffort = parsed.reasoningEffort;
      }
      if (typeof parsed.selectedProfileId === 'string' && parsed.selectedProfileId.trim()) {
        this.selectedProfileId = parsed.selectedProfileId.trim();
      }
    } catch {
      // First run or unreadable settings: keep defaults.
    }
  }

  private async saveSettings(): Promise<void> {
    const file = this.settingsPath();
    if (!file) return;
    const payload: PersistedSkydiveSettings = {
      shortcut: this.shortcut,
      pace: this.pace,
      cursorEnabled: this.cursorEnabled,
      reasoningEffort: this.reasoningEffort,
      selectedProfileId: this.selectedProfileId
    };
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  }

  private displayBounds(): { x: number; y: number; width: number; height: number } {
    return this.host.display?.getPrimaryDisplayBounds() || { x: 0, y: 0, width: 1440, height: 900 };
  }

  private registerShortcutWithFallback(explicit?: string): void {
    const api = this.host.shortcuts;
    if (!api || this.closed) return;
    if (this.registeredAccelerator) {
      try { api.unregister(this.registeredAccelerator); } catch { /* ignore */ }
      this.registeredAccelerator = null;
      this.shortcutRegistered = false;
    }
    const candidates = explicit ? [explicit] : Array.from(new Set([this.shortcut, ...DEFAULT_SHORTCUT_CANDIDATES]));
    for (const candidate of candidates) {
      try {
        if (api.register(candidate, () => { this.toggleLauncher(); })) {
          this.shortcut = candidate;
          this.registeredAccelerator = candidate;
          this.shortcutRegistered = true;
          return;
        }
      } catch {
        // Try next candidate
      }
    }
    this.shortcutRegistered = false;
  }

  async refreshProfiles(): Promise<void> {
    if (!this.host.listProfiles) return;
    const listed = await this.host.listProfiles();
    const deviceOption: SkydiveProfileOption = { id: DEVICE_ONLY_PROFILE_ID, name: '仅本机设备（不绑浏览器）' };
    this.profiles = [deviceOption, ...listed.filter(item => item.id !== DEVICE_ONLY_PROFILE_ID)];
  }

  private computeMode(activeTask: SkydiveActiveTaskSummary | null, desktop: SkydiveDesktopSummary | null): SkydiveMode {
    if (this.voiceActive) return 'listening';
    if (desktop?.state === 'paused' || activeTask?.status === 'paused' || activeTask?.status === 'waiting_user') return 'paused';
    if (activeTask?.running || desktop?.state === 'active') return 'working';
    if (this.drawings.length > 0) return 'drawing';
    return 'idle';
  }

  private isOverlayNeeded(): boolean {
    return this.drawings.length > 0 || (this.cursorEnabled && this.cursor.visible);
  }

  snapshot(): SkydiveSnapshot {
    const activeTask = this.host.getActiveTask?.() || null;
    const desktop = this.host.getDesktopSummary?.()?.summary || null;
    return {
      launcherOpen: this.launcherOpen,
      overlayVisible: this.isOverlayNeeded(),
      shortcut: this.shortcut,
      shortcutRegistered: this.shortcutRegistered,
      mode: this.computeMode(activeTask, desktop),
      reasoningEffort: this.reasoningEffort,
      pace: this.pace,
      cursorEnabled: this.cursorEnabled,
      voiceActive: this.voiceActive,
      voiceLevel: this.voiceLevel,
      displayBounds: this.displayBounds(),
      drawings: this.drawings.map(item => ({ ...item })),
      cursor: { ...this.cursor },
      activeTask,
      desktopSession: desktop,
      profiles: this.profiles.map(item => ({ ...item })),
      selectedProfileId: this.selectedProfileId,
      lastError: this.lastError
    };
  }

  private emitChanged(prevOverlay?: boolean, prevLauncher?: boolean): SkydiveSnapshot {
    const snap = this.snapshot();
    if (prevOverlay !== undefined && prevOverlay !== snap.overlayVisible) {
      this.host.onOverlayVisibilityChanged?.(snap.overlayVisible, snap);
    }
    if (prevLauncher !== undefined && prevLauncher !== snap.launcherOpen) {
      this.host.onLauncherVisibilityChanged?.(snap.launcherOpen, snap);
    }
    this.host.onSnapshotChanged?.(snap);
    return snap;
  }

  showLauncher(): SkydiveSnapshot {
    const prev = this.launcherOpen;
    this.launcherOpen = true;
    this.lastError = null;
    void this.refreshProfiles().then(() => this.emitChanged()).catch(() => undefined);
    const snap = this.emitChanged(undefined, prev);
    if (prev) this.host.onLauncherVisibilityChanged?.(true, snap);
    return snap;
  }

  hideLauncher(): SkydiveSnapshot {
    const prev = this.launcherOpen;
    this.launcherOpen = false;
    this.voiceActive = false;
    this.voiceLevel = 0;
    return this.emitChanged(undefined, prev);
  }

  toggleLauncher(): SkydiveSnapshot {
    return this.launcherOpen ? this.hideLauncher() : this.showLauncher();
  }

  private normalizeDrawing(input: SkydiveDrawingInput, space: SkydiveCoordSpace, ttlMs?: number): SkydiveDrawing {
    const bounds = this.displayBounds();
    const winBounds = this.host.getDesktopSummary?.()?.windowBounds;
    const mapPt = (x: number, y: number) => mapSkydivePoint({ x, y }, space, bounds, winBounds);
    const now = this.now();
    const id = (input.id || `ink-${randomUUID().slice(0, 8)}`).trim();
    const effectiveTtl = ttlMs ?? input.ttlMs;
    const expiresAt = typeof effectiveTtl === 'number' && Number.isFinite(effectiveTtl) && effectiveTtl > 0
      ? now + Math.min(300_000, Math.max(500, Math.round(effectiveTtl)))
      : undefined;
    const base = { id, createdAt: now, ...(expiresAt ? { expiresAt } : {}), space };

    if (input.kind === 'circle') {
      const center = mapPt(input.cx, input.cy);
      const scale = space === 'normalized' ? Math.min(bounds.width, bounds.height) / 1000 : 1;
      const r = Math.max(4, Math.round(input.r * scale));
      return {
        ...base,
        kind: 'circle',
        cx: center.x,
        cy: center.y,
        r,
        stroke: normalizeSkydiveColor(input.stroke || input.color, SKYDIVE_DEFAULT_ACCENT),
        ...(input.fill ? { fill: normalizeSkydiveColor(input.fill) } : {}),
        width: Math.max(1, Math.min(64, Number(input.width ?? 4)))
      };
    }

    if (input.kind === 'rect') {
      const p1 = mapPt(input.x1, input.y1);
      const p2 = mapPt(input.x2, input.y2);
      return {
        ...base,
        kind: 'rect',
        x1: Math.min(p1.x, p2.x),
        y1: Math.min(p1.y, p2.y),
        x2: Math.max(p1.x, p2.x),
        y2: Math.max(p1.y, p2.y),
        stroke: normalizeSkydiveColor(input.stroke || input.color, SKYDIVE_DEFAULT_ACCENT),
        ...(input.fill ? { fill: normalizeSkydiveColor(input.fill) } : {}),
        width: Math.max(1, Math.min(64, Number(input.width ?? 4))),
        radius: Math.max(0, Math.min(120, Number(input.radius ?? 10)))
      };
    }

    if (input.kind === 'line' || input.kind === 'arrow') {
      const p1 = mapPt(input.x1, input.y1);
      const p2 = mapPt(input.x2, input.y2);
      return {
        ...base,
        kind: input.kind,
        x1: p1.x,
        y1: p1.y,
        x2: p2.x,
        y2: p2.y,
        stroke: normalizeSkydiveColor(input.stroke || input.color, SKYDIVE_DEFAULT_ACCENT),
        width: Math.max(1, Math.min(64, Number(input.width ?? 4)))
      };
    }

    if (input.kind === 'platter') {
      const p1 = mapPt(input.x1, input.y1);
      const p2 = mapPt(input.x2, input.y2);
      return {
        ...base,
        kind: 'platter',
        x1: Math.min(p1.x, p2.x),
        y1: Math.min(p1.y, p2.y),
        x2: Math.max(p1.x, p2.x),
        y2: Math.max(p1.y, p2.y),
        tint: normalizeSkydiveColor(input.tint, SKYDIVE_DEFAULT_ACCENT),
        radius: Math.max(0, Math.min(120, Number(input.radius ?? 18)))
      };
    }

    if (input.kind === 'polyline') {
      if (!Array.isArray(input.points) || input.points.length < 2) {
        throw new Error('polyline 至少需要 2 个点。');
      }
      return {
        ...base,
        kind: 'polyline',
        points: input.points.slice(0, 256).map(pt => mapPt(pt.x, pt.y)),
        stroke: normalizeSkydiveColor(input.stroke || input.color, SKYDIVE_DEFAULT_ACCENT),
        width: Math.max(1, Math.min(64, Number(input.width ?? 4)))
      };
    }

    const pt = mapPt(input.x, input.y);
    const text = String(input.text || '').trim().slice(0, 240);
    if (!text) throw new Error('label 文本不能为空。');
    return {
      ...base,
      kind: 'label',
      x: pt.x,
      y: pt.y,
      text,
      color: normalizeSkydiveColor(input.color, SKYDIVE_DEFAULT_ACCENT),
      size: Math.max(10, Math.min(72, Number(input.size ?? 15))),
      emphasized: Boolean(input.emphasized)
    };
  }

  draw(input: { dsl?: string; drawing?: SkydiveDrawingInput; space?: SkydiveCoordSpace; ttlMs?: number }): SkydiveSnapshot {
    const prevOverlay = this.isOverlayNeeded();
    const space: SkydiveCoordSpace = input.space || 'screen';
    if (input.dsl !== undefined) {
      const parsed = parseSkydiveDrawCommand(input.dsl);
      if (parsed.op === 'clear') return this.clearDrawings();
      if (parsed.op === 'erase') return this.eraseDrawing(parsed.id);
      return this.upsertDrawing(this.normalizeDrawing(parsed.drawing, space, input.ttlMs), prevOverlay);
    }
    if (!input.drawing) throw new Error('draw 需要提供 dsl 或 drawing 对象。');
    return this.upsertDrawing(this.normalizeDrawing(input.drawing, space, input.ttlMs), prevOverlay);
  }

  private upsertDrawing(drawing: SkydiveDrawing, prevOverlay: boolean): SkydiveSnapshot {
    const existingIdx = this.drawings.findIndex(item => item.id === drawing.id);
    if (existingIdx >= 0) {
      this.drawings.splice(existingIdx, 1, drawing);
    } else {
      this.drawings.push(drawing);
      if (this.drawings.length > MAX_DRAWINGS) {
        this.drawings = this.drawings.slice(-MAX_DRAWINGS);
      }
    }
    return this.emitChanged(prevOverlay);
  }

  eraseDrawing(id: string): SkydiveSnapshot {
    const prevOverlay = this.isOverlayNeeded();
    const trimmed = String(id || '').trim();
    if (!trimmed) throw new Error('erase 需要标注 id。');
    const next = this.drawings.filter(item => item.id !== trimmed);
    this.drawings = next;
    return this.emitChanged(prevOverlay);
  }

  clearDrawings(): SkydiveSnapshot {
    const prevOverlay = this.isOverlayNeeded();
    this.drawings = [];
    return this.emitChanged(prevOverlay);
  }

  updateCursor(input: {
    x?: number;
    y?: number;
    click?: boolean;
    label?: string;
    pace?: SkydivePointerPace;
    hide?: boolean;
    space?: SkydiveCoordSpace;
  }): SkydiveSnapshot {
    const prevOverlay = this.isOverlayNeeded();
    if (input.hide) {
      this.cursor = { ...this.cursor, visible: false, clicking: false, updatedAt: this.now() };
      return this.emitChanged(prevOverlay);
    }
    if (typeof input.x !== 'number' || typeof input.y !== 'number' || !Number.isFinite(input.x) || !Number.isFinite(input.y)) {
      throw new Error('cursor 需要有限数字坐标 x 和 y（或指定 hide: true）。');
    }
    const pace = input.pace || this.pace;
    const space = input.space || 'screen';
    const target = mapSkydivePoint({ x: input.x, y: input.y }, space, this.displayBounds(), this.host.getDesktopSummary?.()?.windowBounds);
    const from = { x: this.cursor.x, y: this.cursor.y };
    const durationMs = this.cursor.visible ? computeSkydiveMoveDurationMs(from, target, pace) : 0;
    this.cursor = {
      visible: true,
      x: target.x,
      y: target.y,
      fromX: from.x,
      fromY: from.y,
      durationMs,
      pace,
      label: input.label !== undefined ? input.label.slice(0, 60) : this.cursor.label,
      clicking: Boolean(input.click),
      clickSeq: input.click ? this.cursor.clickSeq + 1 : this.cursor.clickSeq,
      updatedAt: this.now()
    };
    return this.emitChanged(prevOverlay);
  }

  noteDesktopPointerActivity(event: {
    kind: string;
    x?: number;
    y?: number;
    toX?: number;
    toY?: number;
    windowBounds?: { x: number; y: number; width: number; height: number };
  }): void {
    if (!this.cursorEnabled || this.closed) return;
    const rawX = event.kind === 'drag' && typeof event.toX === 'number' ? event.toX : event.x;
    const rawY = event.kind === 'drag' && typeof event.toY === 'number' ? event.toY : event.y;
    if (typeof rawX !== 'number' || typeof rawY !== 'number') return;
    const x = event.windowBounds ? Math.round(event.windowBounds.x + rawX) : Math.round(rawX);
    const y = event.windowBounds ? Math.round(event.windowBounds.y + rawY) : Math.round(rawY);
    const click = event.kind === 'click' || event.kind === 'double_click' || event.kind === 'drag';
    const labels: Record<string, string> = {
      click: '点击',
      double_click: '双击',
      move: '移动',
      drag: '拖拽',
      wheel: '滚动'
    };
    try {
      this.updateCursor({ x, y, click, label: labels[event.kind] || event.kind, space: 'screen' });
    } catch {
      // Visual cursor updates must never interfere with desktop actions.
    }
  }

  async configure(patch: SkydiveConfigPatch): Promise<SkydiveSnapshot> {
    const prevOverlay = this.isOverlayNeeded();
    if (patch.pace && ['balanced', 'deliberate', 'fast'].includes(patch.pace)) {
      this.pace = patch.pace;
      this.cursor = { ...this.cursor, pace: this.pace };
    }
    if (typeof patch.cursorEnabled === 'boolean') {
      this.cursorEnabled = patch.cursorEnabled;
      if (!this.cursorEnabled) this.cursor = { ...this.cursor, visible: false, clicking: false };
    }
    if (patch.reasoningEffort && ['instant', 'low', 'medium', 'high', 'extra-high'].includes(patch.reasoningEffort)) {
      this.reasoningEffort = patch.reasoningEffort;
    }
    if (typeof patch.selectedProfileId === 'string' && patch.selectedProfileId.trim()) {
      this.selectedProfileId = patch.selectedProfileId.trim();
    }
    if (typeof patch.shortcut === 'string' && patch.shortcut.trim()) {
      this.shortcut = patch.shortcut.trim();
      this.registerShortcutWithFallback(this.shortcut);
    }
    await this.saveSettings().catch(() => undefined);
    return this.emitChanged(prevOverlay);
  }

  setVoiceState(active: boolean, level = 0): void {
    const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
    if (this.voiceActive === active && Math.abs(this.voiceLevel - clamped) < 0.02) return;
    this.voiceActive = active;
    this.voiceLevel = active ? clamped : 0;
    this.emitChanged();
  }

  async submitPrompt(input: {
    prompt: string;
    profileId?: string;
    steer?: boolean;
    reasoningEffort?: SkydiveReasoningEffort;
  }): Promise<{ ok: boolean; taskId?: string; steered?: boolean; snapshot: SkydiveSnapshot }> {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('请输入任务内容或转向指令。');
    if (input.reasoningEffort && ['instant', 'low', 'medium', 'high', 'extra-high'].includes(input.reasoningEffort)) {
      this.reasoningEffort = input.reasoningEffort;
    }
    const profileId = (input.profileId || this.selectedProfileId || DEVICE_ONLY_PROFILE_ID).trim();
    this.selectedProfileId = profileId;
    if (!this.host.submitTaskPrompt) {
      throw new Error('当前实例未连接 Agent 任务服务。');
    }
    try {
      const result = await this.host.submitTaskPrompt({
        prompt,
        profileId,
        steer: Boolean(input.steer),
        reasoningEffort: this.reasoningEffort
      });
      this.lastError = null;
      await this.saveSettings().catch(() => undefined);
      return { ok: true, taskId: result.taskId, steered: result.steered, snapshot: this.emitChanged() };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.emitChanged();
      throw error;
    }
  }

  async controlActiveTask(action: 'pause' | 'resume' | 'cancel' | 'takeover'): Promise<SkydiveSnapshot> {
    const active = this.host.getActiveTask?.();
    if (!active) throw new Error('当前没有活动中的 Agent 任务。');
    if (!this.host.controlTask) throw new Error('任务控制服务不可用。');
    await this.host.controlTask(active.id, action);
    return this.emitChanged();
  }

  controlDesktop(action: 'takeover' | 'stop'): SkydiveSnapshot {
    this.host.controlDesktop?.(action);
    return this.emitChanged();
  }

  async openMainWindow(): Promise<void> {
    await this.host.openMainWindow?.();
  }

  notifyExternalStateChanged(): void {
    if (this.closed) return;
    this.emitChanged();
  }

  async execute(command: SkydiveManagementCommand): Promise<unknown> {
    switch (command.method) {
      case 'status':
        return this.snapshot();
      case 'show':
        return this.showLauncher();
      case 'hide':
        return this.hideLauncher();
      case 'toggle':
        return this.toggleLauncher();
      case 'draw':
        return this.draw({ dsl: command.dsl, drawing: command.drawing, space: command.space, ttlMs: command.ttlMs });
      case 'erase':
        return this.eraseDrawing(command.id);
      case 'clear':
        return this.clearDrawings();
      case 'cursor':
        return this.updateCursor({
          x: command.x,
          y: command.y,
          click: command.click,
          label: command.label,
          pace: command.pace,
          hide: command.hide,
          space: command.space
        });
      case 'config':
        return this.configure(command.patch);
      case 'submit':
        return this.submitPrompt({
          prompt: command.prompt,
          profileId: command.profileId,
          steer: command.steer,
          reasoningEffort: command.reasoningEffort
        });
      case 'task-control':
        if (!['pause', 'resume', 'cancel', 'takeover'].includes(command.control)) {
          throw new Error('task-control 仅支持 pause、resume、cancel 或 takeover。');
        }
        return this.controlActiveTask(command.control);
      case 'desktop-control':
        if (!['takeover', 'stop'].includes(command.control)) {
          throw new Error('desktop-control 仅支持 takeover 或 stop。');
        }
        return this.controlDesktop(command.control);
      case 'voice-state':
        this.setVoiceState(Boolean(command.active), typeof command.level === 'number' ? command.level : 0);
        return this.snapshot();
      case 'open-main':
        await this.openMainWindow();
        return { opened: true };
      default:
        throw new Error(`未知 Skydive 命令：${String((command as { method?: unknown }).method)}`);
    }
  }

  private sweepExpired(): void {
    if (this.closed) return;
    const now = this.now();
    const prevOverlay = this.isOverlayNeeded();
    let changed = false;
    const remaining = this.drawings.filter(item => !item.expiresAt || item.expiresAt > now);
    if (remaining.length !== this.drawings.length) {
      this.drawings = remaining;
      changed = true;
    }
    if (this.cursor.visible && now - this.cursor.updatedAt > CURSOR_AUTO_HIDE_MS) {
      this.cursor = { ...this.cursor, visible: false, clicking: false };
      changed = true;
    }
    if (changed) this.emitChanged(prevOverlay);
  }

  close(): void {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.registeredAccelerator && this.host.shortcuts) {
      try { this.host.shortcuts.unregister(this.registeredAccelerator); } catch { /* ignore */ }
      this.registeredAccelerator = null;
      this.shortcutRegistered = false;
    }
  }
}
