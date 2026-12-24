import { mkdirSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { BrowserAction, BrowserObservation, BrowserTask } from "../../shared/tasks";
import { browserActionSchema, type BrowserAdapter } from "./browser";
import type { PageReadOptions } from "./fast-browser";
import type { NativeBrowserTransport, NativeConnectionState } from "./native-bridge";
import { NATIVE_EXTENSION_UPDATE_MESSAGE } from "./native-compatibility";
import { NativeControlError } from "../native-control/errors";
import { runSiteAdapter, siteEvaluationValue } from "../site-adapters/runner";
import type { SiteInput, SiteResult } from "../site-adapters/catalog";
import { NativePage } from "./native-page";
import type { VaultStore } from "../vault/store";
import type { FillSecretReceipt } from "../vault/keystroke";
import { registerNativeDownload, taskArtifactDirectory, type NativeDownloadInput, type NativeDownloadItem } from "./native-downloads";

export const isNativeTask = (task: BrowserTask): boolean => task.browserConnection === "extension" || task.profileId.startsWith("native:");

// The same task/approval pipeline is used by both transports. Native Chrome is
// never launched with debugging flags and no browser credentials are copied.
export class NativeBrowser implements BrowserAdapter {
  private sessionState(task: BrowserTask): NativeConnectionState | undefined {
    const state = this.bridge.states().find(s => s.profileId === task.profileId);
    if (!state || !Array.isArray(state.sessions)) return state;
    const entry = state.sessions.find(s => s.sessionId === task.sessionId);
    if (entry) {
      return {
        ...state,
        ownerSessionId: entry.sessionId,
        ownership: entry.ownership,
        pausedByBrowser: entry.pausedByBrowser === true,
        controlGeneration: entry.controlGeneration ?? state.controlGeneration,
        controlIssue: entry.controlIssue,
        tabId: entry.tabId,
        dialogPending: entry.dialogPending,
        tabTitle: entry.tabTitle,
        url: entry.url
      };
    }
    const userControlled = state.sessions.find(s => s.ownership === "user" || s.pausedByBrowser);
    if (userControlled) {
      return {
        ...state,
        ownerSessionId: userControlled.sessionId,
        ownership: userControlled.ownership,
        pausedByBrowser: userControlled.pausedByBrowser === true,
        controlGeneration: userControlled.controlGeneration ?? state.controlGeneration,
        controlIssue: userControlled.controlIssue
      };
    }
    return {
      ...state,
      ownerSessionId: undefined,
      ownership: "user",
      pausedByBrowser: false,
      controlIssue: undefined
    };
  }
  async siteAdapter(task: BrowserTask, input: SiteInput, check?: (url: string) => void): Promise<SiteResult> {
    await this.claim(task);
    const generation = this.sessionState(task)?.controlGeneration;
    this.resetObservation(task);
    const guard = (url: string) => {
      check?.(url);
      const state = this.sessionState(task);
      if (!state?.connected) throw new NativeControlError("NATIVE_DISCONNECTED", "浏览器已断开，适配读取停止。");
      if (state.ownerSessionId !== task.sessionId) throw new NativeControlError("NATIVE_SESSION_CONFLICT", "会话控制权已改变，适配读取停止。");
      if (state.controlGeneration !== generation || state.ownership !== "agent" || state.pausedByBrowser) throw new NativeControlError("NATIVE_USER_IN_CONTROL", "用户接管后，适配读取停止；请显式交还后重试。");
    };
    return runSiteAdapter(input, { check: guard, access: task.nativeAccess, cacheScope: `${task.profileId}:${task.sessionId}:${generation}`,
      evaluate: async expression => siteEvaluationValue(await this.raw(task, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })),
      open: async url => { const response = await this.request(task, "open", { url }); if (response?.errorText) throw new Error(response.errorText); return response; } });
  }
  private readonly groupUpdates = new WeakMap<BrowserTask, string>();
  private readonly fast: NativePage;
  private readonly stopEvents: () => void;
  constructor(readonly bridge: NativeBrowserTransport, private readonly artifactRoot: string) {
    this.fast = new NativePage((task, method, params, session) => this.raw(task, method, params, session));
    this.stopEvents = bridge.onEvent(event => this.fast.event(event));
  }
  private async claim(task: BrowserTask): Promise<void> {
    const state = this.sessionState(task);
    if (!state?.connected) throw new Error("系统 Chrome 扩展未连接，请先在扩展中连接此 Profile。");
    if (!state.taskTabs) throw new Error(NATIVE_EXTENSION_UPDATE_MESSAGE);
    if (state.ownerSessionId && state.ownerSessionId !== task.sessionId) throw new Error("这个 Profile 已由另一个任务占用。");
    if (state.ownerSessionId && state.ownership !== "agent") {
      if (state.controlIssue) throw new NativeControlError(state.controlIssue.code, state.controlIssue.message);
      throw new Error("用户正在操作浏览器，请交还后继续。");
    }
    if (!state.ownerSessionId) await this.bridge.request(task.profileId, "claim", { sessionId: task.sessionId, taskTitle: task.title, ...task.nativeTarget });
  }
  syncTaskState(task: BrowserTask): void {
    const state = this.sessionState(task);
    if (!state?.connected || state.ownerSessionId !== task.sessionId || !state.capabilities?.includes("taskGroups")) return;
    const params = { sessionId: task.sessionId, taskTitle: task.title, status: task.status, controlGeneration: state.controlGeneration };
    const stamp = JSON.stringify(params);
    if (this.groupUpdates.get(task) === stamp) return;
    this.groupUpdates.set(task, stamp);
    // Display-only and generation-bound: this must never acquire browser control.
    void this.bridge.request(task.profileId, "taskState", params).catch(() => {
      if (this.groupUpdates.get(task) === stamp) this.groupUpdates.delete(task);
    });
  }
  private async request(task: BrowserTask, method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<any> {
    await this.claim(task);
    return this.bridge.request(task.profileId, method, { ...params, sessionId: task.sessionId }, timeoutMs);
  }
  private raw(task: BrowserTask, method: string, params: Record<string, unknown> = {}, cdpSessionId?: string): Promise<any> {
    if (method === "ProfilePilot.getFrameSessions" && !this.bridge.states().find(s => s.profileId === task.profileId)?.capabilities?.includes("frameSessionSnapshot")) {
      throw new NativeControlError("NATIVE_EXTENSION_UPDATE_REQUIRED", "当前扩展不支持 frame 会话重新发现。请通过现有安装入口更新 / 重新加载扩展，再检查原会话状态；不会重放页面操作。");
    }
    const allowActivate = method === "Page.captureScreenshot" && params.safeActivate === true;
    return this.request(task, "cdp", {
      method,
      params,
      ...(cdpSessionId ? { cdpSessionId } : {}),
      ...(allowActivate ? { allowActivate: true } : {})
    });
  }
  observeFast(task: BrowserTask): Promise<BrowserObservation> { return this.fast.reobserve(task); }
  readPage(task: BrowserTask, options: PageReadOptions = {}): Promise<BrowserObservation> { return this.fast.observe(task, options); }
  resetObservation(task: BrowserTask): void { this.fast.resetSelection(task); task.observation = undefined; }
  async screenshot(task: BrowserTask, params: Record<string, unknown> = {}): Promise<any> {
    const capture = await this.fast.captureScreenshot(task, params, true);
    return { ...capture.result, capturedAt: capture.capturedAt, stable: capture.stable,
      coordinateObservation: false };
  }
  async observe(task: BrowserTask, screenshot = false, retainScreenshot = true, options: { allowActivate?: boolean; root?: string } = {}): Promise<BrowserObservation> {
    const rootOpt = options.root ? { root: options.root } : {};
    let observation = await this.fast.reobserve(task, rootOpt);
    const availability = (): NonNullable<BrowserObservation["availability"]> => ({
      dom: { status: "available", observedAt: observation.at || new Date().toISOString() },
      screenshot: { status: screenshot ? "unavailable" : "not-requested" },
      coordinates: { status: "unavailable", reason: "需要与当前观察匹配的稳定截图。" }
    });
    observation.availability = availability();
    // A fresh background about:blank page may have no compositor frame on
    // Windows. Its empty DOM is sufficient; requesting an image can hang Chrome
    // until the task is incorrectly interrupted before its first navigation.
    if (screenshot && observation.url === "about:blank") {
      observation.snapshot += "\n当前是新建的空白任务页，没有可截图的内容。请根据任务打开目标网站。";
      observation.availability.screenshot.reason = "空白任务页没有可验证的绘制内容。";
      return observation;
    }
    if (screenshot) {
      let result, visual, capturedAt, stable, captureState;
      try {
        ({ result, visual, capturedAt, stable, captureState } = await this.fast.captureScreenshot(task, options.allowActivate ? { allowActivate: true } : {}, true));
        // Capturing can wake a hidden renderer and replace its virtualized DOM.
        // Bind refs/version to that final page, never to the pre-capture list.
        observation = await this.fast.reobserve(task, rootOpt);
        stable = stable !== false && JSON.stringify(await this.fast.visualState(task)) === JSON.stringify(visual);
        if (stable && captureState) stable = JSON.stringify(await this.fast.captureState(task)) === JSON.stringify(captureState);
      } catch (error) {
        const state = this.sessionState(task);
        // Keep the successful DOM read when only the image is unavailable.
        // A real takeover, disconnect or session change still stops the task.
        if (!state?.connected || state.ownerSessionId !== task.sessionId || state.ownership !== "agent" || state.pausedByBrowser) throw error;
        observation = await this.fast.reobserve(task, rootOpt);
        observation.availability = availability();
        observation.availability.screenshot = { status: "unavailable", code: (error as { code?: string })?.code || "NATIVE_RENDER_UNAVAILABLE",
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 1000) };
        observation.snapshot += "\n截图暂不可用。请根据本次读取的页面文字和控件继续；不能据此判断页面的视觉外观。";
        return observation;
      }
      observation.screenshotDataUrl = `data:image/png;base64,${result.data}`;
      observation.availability = availability();
      observation.availability.screenshot = { status: "available", capturedAt: capturedAt || new Date().toISOString() };
      observation.availability.coordinates = stable ? { status: "available" } : { status: "unavailable", reason: "页面在截图期间变化或仍有动画；图片可查看，请通过新观察的元素引用操作，不能据此点击坐标。" };
      if (stable) Object.assign(observation.fast!, { visual, captureState });
      else observation.snapshot += "\n当前截图可查看；页面仍在变化，坐标操作不可用，请按本次元素引用操作。";
      observation.viewport = { width: visual.width, height: visual.height, x: visual.x, y: visual.y, scrollWidth: visual.scrollWidth, scrollHeight: visual.scrollHeight };
      if (retainScreenshot) {
        const dir = taskArtifactDirectory(this.artifactRoot, task.id);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        observation.screenshotPath = path.join(dir, `${observation.version}.png`);
        writeFileSync(observation.screenshotPath, Buffer.from(result.data, "base64"), { mode: 0o600 });
      }
    }
    return observation;
  }
  tabs(task: BrowserTask): Promise<unknown> { return this.request(task, "tabs"); }
  async execute(task: BrowserTask, input: BrowserAction): Promise<string> {
    const action = browserActionSchema.parse(input);
    if (["click", "hover", "fill", "select", "scroll"].includes(action.kind)) {
      if (action.kind === "click" || action.kind === "hover") await this.request(task, "preparePointer");
      return this.fast.execute(task, action);
    }
    if (action.kind === "check" || action.kind === "uncheck") {
      await this.assertFresh(task);
      const candidate = task.observation?.fast?.candidates.find(c => c.ref === action.ref?.replace(/^@/, ""));
      if (candidate?.checked === undefined) throw new Error("目标不是复选框或单选框，请重新观察。");
      if (candidate.checked === (action.kind === "check")) return "目标已处于所需状态。";
      if (action.kind === "uncheck" && candidate.role === "radio") throw new Error("已选中的单选项不能单独取消，请选择同组的其他选项。");
      await this.request(task, "preparePointer");
      return this.fast.execute(task, { ...action, kind: "click" });
    }
    if (action.kind === "open") {
      const url = new URL(action.value || "");
      if (!["http:", "https:", "chrome-extension:", "chrome:"].includes(url.protocol) || url.username || url.password) throw new Error("只支持不含凭据的 HTTP/HTTPS、chrome-extension:// 或 chrome:// 页面。");
      try {
        const result = await this.request(task, "open", { url: url.href });
        if (result.errorText) throw new Error(result.errorText);
      } finally { this.resetObservation(task); }
    } else if (action.kind === "back") {
      const history = await this.raw(task, "Page.getNavigationHistory");
      const entry = history.entries?.[history.currentIndex - 1];
      if (!entry) throw new Error("当前标签页没有可返回的历史页面。");
      await this.raw(task, "Page.navigateToHistoryEntry", { entryId: entry.id });
      this.resetObservation(task);
    } else if (action.kind === "switch_tab" || action.kind === "close_tab") {
      if (!/^\d{1,10}$/.test(action.value || "")) throw new Error("请选择标签页列表中的编号。");
      await this.request(task, action.kind === "switch_tab" ? "switch" : "closeTab", { tabId: Number(action.value) });
      this.fast.forget(task); task.observation = undefined;
    } else if (action.kind === "press") {
      const match = /^(?:(Control|Meta)\+)?(Enter|Return|Tab|Escape|ArrowDown|ArrowUp|ArrowLeft|ArrowRight|Space|Backspace|Delete|a)$/i.exec(action.value || "");
      if (!match || (match[1] && !/^(a|Enter|Return)$/i.test(match[2])) || (!match[1] && /^a$/i.test(match[2]))) throw new Error("不支持该按键。");
      const keys: Record<string, [string, number]> = { enter: ["Enter", 13], return: ["Enter", 13], tab: ["Tab", 9], escape: ["Escape", 27], arrowdown: ["ArrowDown", 40], arrowup: ["ArrowUp", 38], arrowleft: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39], space: [" ", 32], backspace: ["Backspace", 8], delete: ["Delete", 46], a: ["a", 65] };
      const [key, windowsVirtualKeyCode] = keys[match[2].toLowerCase()];
      const params = { key, code: key === " " ? "Space" : key === "a" ? "KeyA" : key, windowsVirtualKeyCode, modifiers: match[1]?.toLowerCase() === "control" ? 2 : match[1] ? 4 : 0 };
      await this.fast.press(task, action, { ...params, ...(!match[1] && key === "Enter" ? { text: "\r" } : !match[1] && key === " " ? { text: " " } : {}) });
    } else if (action.kind === "upload") {
      const file = [...task.attachments, ...(task.outputs || [])].find(f => f.id === action.attachmentId);
      if (!file) throw new Error("只能上传当前任务明确选择的附件。");
      await this.assertFresh(task);
      const ref = action.ref?.replace(/^@/, "");
      if (!task.observation?.fast?.candidates.some(c => c.ref === ref && c.role === "fileupload")) throw new Error("请选择观察结果中的文件上传控件。");
      const { result, frame } = await this.fast.node(task, ref!, "node => node", false);
      const objectId = result?.objectId;
      if (!objectId) throw new Error("上传控件已失效。");
      try { await this.raw(task, "DOM.setFileInputFiles", { objectId, files: [file.path] }, frame.session); }
      finally { await this.raw(task, "Runtime.releaseObject", { objectId }, frame.session).catch(() => {}); }
    } else if (action.kind === "download") {
      return JSON.stringify(await this.download(task, { ref: action.ref, filename: action.value }));
    }
    return "操作已执行；请根据页面观察确认结果。";
  }
  private async assertFresh(task: BrowserTask): Promise<void> {
    await this.fast.assertFresh(task);
  }
  async checkRefVisibility(task: BrowserTask, ref: string): Promise<{ connected: boolean; visible: boolean; reason?: string } | undefined> {
    if (!(task.observation?.fast as { native?: unknown } | undefined)?.native) return undefined;
    try {
      const { result } = await this.fast.node(task, ref, `node => {
        if (!node || !node.isConnected) return { connected: false, visible: false, reason: "detached" };
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || Number(style.opacity) === 0) {
          return { connected: true, visible: false, reason: "hidden-style" };
        }
        if (node.closest('[inert],[aria-hidden="true"],[data-profilepilot-overlay]')) {
          return { connected: true, visible: false, reason: "inert-or-hidden-ancestor" };
        }
        const r = node.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return { connected: true, visible: false, reason: "zero-size" };
        if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) {
          return { connected: true, visible: false, reason: "offscreen" };
        }
        return { connected: true, visible: true };
      }`);
      return result && typeof result === "object" ? result : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/^(?:页面引用已失效|元素引用已失效|页面已变化，动作未执行)/.test(message)) {
        throw new NativeControlError("NATIVE_OBSERVATION_STALE", message);
      }
      throw error;
    }
  }
  async fillSecret(
    task: BrowserTask,
    input: {
      ref: string;
      vaultStore: VaultStore;
      secretAlias?: string;
      template?: string;
      totp?: boolean;
      clear?: boolean;
      submit?: boolean;
    }
  ): Promise<FillSecretReceipt> {
    await this.claim(task);
    return this.fast.fillSecret(task, input);
  }
  async uploadFiles(task: BrowserTask, ref: string, files: string[]): Promise<string> {
    for (const file of files) {
      if (!path.isAbsolute(file) || !(await stat(file).catch(() => undefined))?.isFile()) throw new NativeControlError("NATIVE_INVALID_REQUEST", "upload.files 必须指向已有的绝对文件路径。");
    }
    await this.assertFresh(task);
    const candidate = task.observation?.fast?.candidates.find(c => c.ref === ref.replace(/^@/, ""));
    if (candidate?.role !== "fileupload" || (files.length > 1 && !candidate.multiple)) throw new NativeControlError("NATIVE_INVALID_REQUEST", "请选择观察中的文件上传控件；多个文件需要 multiple 控件。");
    const { result, frame } = await this.fast.node(task, ref.replace(/^@/, ""), "node => node", false);
    const objectId = result?.objectId;
    if (!objectId) throw new NativeControlError("NATIVE_OBSERVATION_STALE", "上传控件已失效，请重新观察。");
    try { await this.raw(task, "DOM.setFileInputFiles", { objectId, files }, frame.session); }
    finally { await this.raw(task, "Runtime.releaseObject", { objectId }, frame.session).catch(() => {}); }
    return "文件已选择；请根据页面观察核查文件名和上传结果。";
  }
  async download(task: BrowserTask, input: NativeDownloadInput): Promise<{ download: NativeDownloadItem; file?: import("../../shared/tasks").TaskAttachment }> {
    const operation = input.operation || "start", timeoutMs = input.timeoutMs ?? 60000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) throw new Error("下载等待时间必须在 1–300000 毫秒内。");
    if (input.filename && (input.filename !== path.win32.basename(input.filename) || input.filename !== path.posix.basename(input.filename) || /[<>:"|?*\x00-\x1f]|[. ]$/.test(input.filename) || input.filename === "." || input.filename === ".." || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(input.filename))) throw new Error("下载文件名无效，请使用不含路径的文件名。");
    if (operation === "search" || operation === "cancel") return { download: await this.request(task, `downloads.${operation}`, { id: input.id, token: input.token }) };
    let id = input.id, token = input.token;
    if (operation === "start") {
      let url = input.url;
      if (input.ref) {
        const { result } = await this.fast.node(task, input.ref, "node => node?.tagName === 'A' ? node.href : undefined");
        if (typeof result === "string" && /^https?:/i.test(result)) url = result;
      }
      if (url) {
        if (!/^https?:/i.test(url)) throw new Error("显式下载 URL 必须为 HTTP(S)；blob/data 链接需用页面引用触发下载。");
        const parsed = new URL(url);
        if (parsed.username || parsed.password) throw new Error("下载 URL 不能包含凭据。");
        const item: NativeDownloadItem = await this.request(task, "downloads.start", { url, filename: input.filename });
        id = item.id;
      } else {
        if (!input.ref) throw new Error("下载需要明确 URL 或页面控件引用。");
        const armed = await this.request(task, "downloads.arm", { frameId: this.fast.frameId(task) });
        token = armed.token;
        try {
          await this.request(task, "preparePointer");
          await this.fast.execute(task, { kind: "click", ref: input.ref, effect: "read", summary: "触发已登记的下载监听" });
        } catch (error) { await this.request(task, "downloads.disarm", { token }).catch(() => {}); throw error; }
      }
    }
    if (id === undefined && !token) throw new Error("等待下载需要 download id 或监听 token。");
    try {
      const item: NativeDownloadItem = await this.request(task, "downloads.wait", { id, token, timeoutMs }, timeoutMs + 5000);
      const file = await registerNativeDownload(this.artifactRoot, task, item);
      if (token) await this.request(task, "downloads.disarm", { token }).catch(() => {});
      return { download: item, file };
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : error}（download id=${id ?? "待关联"}${token ? `, token=${token}` : ""}；请查询或等待现有下载，不要重复触发。）`);
    }
  }
  async pointer(task: BrowserTask, input: { kind: "click" | "hover"; x: number; y: number; version: string }): Promise<string> {
    const visual = (task.observation?.fast as (NonNullable<BrowserObservation["fast"]> & { visual?: any }) | undefined)?.visual;
    if (!task.observation || task.observation.version !== input.version || !visual) throw new Error("指针操作需要当前观察的截图和 version。");
    const viewport = task.observation.viewport;
    if (!viewport || !Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0 || input.x >= viewport.width || input.y >= viewport.height) throw new Error("指针坐标超出截图视口。");
    await this.request(task, "preparePointer");
    await this.fast.pointer(task, input, visual, (task.observation?.fast as any)?.captureState);
    return "指针操作已执行；请根据页面观察确认结果。";
  }
  dispose(): void { this.stopEvents(); }
  controlGeneration(task: BrowserTask): string {
    const state = this.sessionState(task);
    if (!state?.connected) throw new NativeControlError("NATIVE_DISCONNECTED", "扩展断线；请检查 status，不会自动恢复或重放。");
    if (!state.taskTabs || !state.controlGeneration) throw new NativeControlError("NATIVE_EXTENSION_UPDATE_REQUIRED", "当前扩展缺少停止代次保护，请更新并重新加载 ProfilePilot 扩展后再显式恢复任务；停止和结束仍可使用。");
    return state.controlGeneration;
  }
  async control(
    task: BrowserTask,
    action: "handoff" | "resume" | "complete" | "release",
    expectedGeneration?: string,
    options?: { closeCreatedTabs?: boolean; ungroup?: boolean }
  ): Promise<void> {
    await this.controlWithResult(task, action, expectedGeneration, options);
  }
  async controlWithResult(
    task: BrowserTask,
    action: "handoff" | "resume" | "complete" | "release",
    expectedGeneration?: string,
    options?: { closeCreatedTabs?: boolean; ungroup?: boolean }
  ): Promise<Record<string, unknown> | void> {
    this.fast.forget(task);
    const state = this.sessionState(task);
    // A disconnected extension already stopped input. Completing locally must not
    // reacquire it or unexpectedly resume Chrome on the next connection.
    if (!state?.connected && action !== "resume") return;
    const generation = action === "resume" ? expectedGeneration ?? this.controlGeneration(task) : undefined;
    const groupPhase = task.status === "failed" ? "failed"
      : task.status === "paused" || task.status === "partial" || task.resumeContext?.reason === "用户主动接管" ? "paused"
      : task.status === "waiting_user" ? "waiting" : undefined;
    const cleanupParams = ["complete", "release"].includes(action)
      ? {
          ...(options?.closeCreatedTabs ? { closeCreatedTabs: true } : {}),
          ...(options?.ungroup ? { ungroup: true } : {})
        }
      : {};
    const request = () => {
      if (action === "resume" && this.controlGeneration(task) !== generation) throw new NativeControlError("NATIVE_USER_IN_CONTROL", "用户已停止或接管，排队恢复已取消；请核查控制状态。");
      return this.bridge.request(task.profileId, "control", { sessionId: task.sessionId, action, taskTitle: task.title, groupPhase, ...cleanupParams, ...(generation ? { controlGeneration: generation } : {}) });
    };
    try { return await request(); }
    catch (error) {
      // Older installed extensions require status=complete on the first wake.
      // They may time out after waking a usable but still loading renderer.
      // Retry only this explicit resume, once. Never replay a page action.
      if (action !== "resume" || !(error instanceof Error) || !error.message.includes("授权标签页正在从休眠恢复")) throw error;
      const current = this.sessionState(task);
      if (!current?.connected || current.ownerSessionId !== task.sessionId) throw error;
      return await request();
    }
  }
}

export class RoutedBrowser implements BrowserAdapter {
  siteAdapter(task: BrowserTask, input: SiteInput, check?: (url: string) => void): Promise<SiteResult> {
    const browser = this.route(task);
    if (!browser.siteAdapter) throw new Error("此连接不支持网站适配器。");
    return browser.siteAdapter(task, input, check);
  }
  constructor(private readonly gateway: BrowserAdapter, readonly native: NativeBrowser) {}
  private route(task: BrowserTask): BrowserAdapter { return isNativeTask(task) ? this.native : this.gateway; }
  syncTaskState(task: BrowserTask): void { if (isNativeTask(task)) this.native.syncTaskState(task); }
  observeFast(task: BrowserTask): Promise<BrowserObservation> { const browser = this.route(task); return browser.observeFast ? browser.observeFast(task) : browser.observe(task); }
  observe(task: BrowserTask, screenshot?: boolean, retain?: boolean): Promise<BrowserObservation> { return this.route(task).observe(task, screenshot, retain); }
  readPage(task: BrowserTask, options: PageReadOptions): Promise<BrowserObservation> {
    const browser = this.route(task);
    if (!browser.readPage) throw new Error("此浏览器连接不支持分页读取。");
    return browser.readPage(task, options);
  }
  execute(task: BrowserTask, action: BrowserAction): Promise<string> { return this.route(task).execute(task, action); }
  tabs(task: BrowserTask): Promise<unknown> { return this.route(task).tabs(task); }
  control(task: BrowserTask, action: "handoff" | "resume" | "complete" | "release"): Promise<void> { return this.route(task).control(task, action).then(() => undefined); }
}
