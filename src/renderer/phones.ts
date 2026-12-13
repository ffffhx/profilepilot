import { phoneAppConnected, type PhoneDevice, type PhoneSetting, type PhonesSnapshot } from "../shared/phones";
import { phoneMatchesDefault } from "../shared/default-targets";
import { groupPhoneDevices } from "../shared/phone-devices";
import { phoneConnectionPresentation, phoneEnhancementPresentation, phonePresentation, type PhoneRoutePresentation, type PhoneSettingRow } from "../shared/phone-presentation";
import { workspaceIdentityBar, workspaceSwitcher, refreshWorkspaceSwitcher } from "./workspace-switcher";
import { pcControlTabs } from "./pc-control";
import { phoneListShell, renderPhoneList } from "./phone-list";
import { phoneListItem, type PhoneListFilter } from "../shared/phone-list";
import { taskIcon } from "./task-icons";
import { createMobileConnections } from "./mobile-connections";
import { openPhoneWireless } from "./phone-wireless";
import { PhoneWirelessDiscoveryMonitor, wirelessDiscoveryPresentation } from "./phone-wireless-discovery";
import { openPhoneCloud } from "./phone-cloud";
import { openPhoneAdd } from "./phone-add";
import { openPhoneEmulator } from "./phone-emulator";
import { openBasicPhone, phoneModeChoices, phoneAppDownload, phoneDownloadFigure } from "./phone-basic";
import { createPhoneInspector } from "./phone-inspector";
import { openScreenCamera } from "./screen-camera";
import { openGameFollower } from "./game-follow";
import { openIphoneAdd, openIphoneScreen, renderIphonePane } from "./iphone";
import { experimentalGameFollowEnabled, experimentalScreenCameraEnabled, onExperimentalFeaturesChanged } from "./experimental-features";

import { attachSmsInbox } from "./phone-sms";

const root = document.getElementById("phones")!;
const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const shapes = {
  wifi: '<path d="M3 8a15 15 0 0 1 18 0M6 12a10 10 0 0 1 12 0M9 16a5 5 0 0 1 6 0M12 20h.01"/>',
  accessibility: '<circle cx="12" cy="4" r="2"/><path d="m4 8 8 2 8-2M12 10v5m0 0-5 7m5-7 5 7M8 9v5M16 9v5"/>',
  overlay: '<rect x="8" y="3" width="13" height="13" rx="2"/><path d="M16 19v2H3V8h2"/>',
  notifications: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  developerOptions: '<path d="m7 6-5 6 5 6m10-12 5 6-5 6M14 3l-4 18"/>',
  usbDebugging: '<path d="M12 21V3m-3 3 3-3 3 3M12 16l6-4V8M12 13 6 9V6"/><circle cx="6" cy="4" r="2"/><path d="M16 5h4v3h-4z"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5M19.5 11a7.5 7.5 0 0 0-13-5M4.5 13a7.5 7.5 0 0 0 13 5"/>',
  pause: '<path d="M8 5v14M16 5v14"/>'
};
const icon = (name: keyof typeof shapes | "wirelessDebugging") => `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[name === "wirelessDebugging" ? "wifi" : name]}</svg>`;
let snapshot: PhonesSnapshot = { devices: [], adbAvailable: false, error: "", computer: "" };
let selected = sessionStorage.getItem("phone-selected") || "", busy = false, key = "", loaded = false;
let image: { id: string; instanceId: string; src: string; at: number } | null = null;
let previewSource = "", previewVersion = 0, previewAttempted = false, previewLoading = false, previewError = "";
let noticeTimer: number;
let filter: PhoneListFilter = "all", detailIdentity = "";
let drawerReturnId = "";
const wirelessDiscovery = new PhoneWirelessDiscoveryMonitor(id => window.phones.discoverWireless(id), render);

root.innerHTML = `${workspaceSwitcher("phones")}${workspaceIdentityBar()}<main class="phone-shell phone-console"><header class="pc-control-header"><div class="pc-control-brand"><h1>控制台</h1><p>管理浏览器、桌面应用与 Android 设备</p></div></header>${pcControlTabs("phones")}<div class="phone-console-layout"><div class="phone-registry-column">${phoneListShell()}</div><aside class="phone-inspector" aria-label="手机画面与会话"></aside></div><button class="phone-text-button phone-mobile-entry-link" data-action="mobile" hidden>用手机管理电脑任务（支持 iPhone / Android 浏览器扫码即用） →</button></main>
  <dialog class="phone-details" aria-labelledby="phone-details-title"><header class="phone-details-top"><span>设备详情</span><button data-action="close-details" aria-label="关闭设备详情">${taskIcon("close")}</button></header><div class="phone-details-scroll"><div class="phone-details-identity"></div><div class="phone-content" aria-busy="true"></div></div></dialog>`;
const drawer = root.querySelector<HTMLDialogElement>(".phone-details")!;
root.querySelector(".pc-control-brand p")!.textContent = "管理浏览器、桌面应用与 Android / iPhone 设备";
root.querySelector(".pc-control-header")!.insertAdjacentHTML("beforeend", '<button class="phone-text-button" data-action="game-follow" hidden>队友跟随</button>');
attachSmsInbox(root.querySelector<HTMLElement>(".pc-control-header")!);
const gameFollowButton = root.querySelector<HTMLButtonElement>('[data-action="game-follow"]')!;
const syncExperimentalControls = () => { gameFollowButton.hidden = !experimentalGameFollowEnabled(); };
syncExperimentalControls();
onExperimentalFeaturesChanged(() => { syncExperimentalControls(); key = ""; render(); });
const inspector = createPhoneInspector(root.querySelector<HTMLElement>(".phone-inspector")!);
const iphonePane = document.createElement("aside"); iphonePane.className = "phone-inspector iphone-inspector"; iphonePane.hidden = true;
root.querySelector(".phone-console-layout")!.append(iphonePane);
const deviceMenu = document.createElement("div");
deviceMenu.id = "phone-device-menu"; deviceMenu.className = "phone-device-menu"; deviceMenu.popover = "manual";
deviceMenu.setAttribute("role", "menu"); deviceMenu.setAttribute("aria-label", "设备操作");
deviceMenu.innerHTML = '<button type="button" role="menuitem" data-action="set-default-device">设为默认设备</button><button type="button" role="menuitem" data-action="rename">修改名称</button><button type="button" role="menuitem" data-action="unlock-secret">解锁凭据</button>';
root.append(deviceMenu);
let menuAnchor: HTMLButtonElement | undefined;
function closeDeviceMenu(restoreFocus = false): void {
  deviceMenu.hidePopover(); menuAnchor?.setAttribute("aria-expanded", "false");
  if (restoreFocus) menuAnchor?.focus({ preventScroll: true });
}
function openDeviceMenu(button: HTMLButtonElement): void {
  if (deviceMenu.matches(":popover-open") && menuAnchor === button) { closeDeviceMenu(true); return; }
  closeDeviceMenu(); menuAnchor = button;
  const device = snapshot.devices.find(item => item.id === button.dataset.deviceId);
  for (const item of deviceMenu.querySelectorAll<HTMLButtonElement>("button")) item.dataset.deviceId = button.dataset.deviceId;
  deviceMenu.querySelector<HTMLButtonElement>('[data-action="unlock-secret"]')!.hidden = device?.platform === "ios";
  deviceMenu.querySelector<HTMLButtonElement>('[data-action="unlock-secret"]')!.textContent = device?.unlockSecret?.saved ? "解锁凭据 · 已保存" : "解锁凭据";
  deviceMenu.querySelector<HTMLButtonElement>('[data-action="set-default-device"]')!.textContent = device && phoneMatchesDefault(device, snapshot.defaultDevice?.saved) ? "取消默认设备" : "设为默认设备";
  const item = deviceMenu.querySelector<HTMLButtonElement>("button")!;
  deviceMenu.showPopover(); button.setAttribute("aria-expanded", "true");
  const bounds = button.getBoundingClientRect();
  deviceMenu.style.left = `${Math.max(8, Math.min(bounds.right - deviceMenu.offsetWidth, innerWidth - deviceMenu.offsetWidth - 8))}px`;
  deviceMenu.style.top = `${Math.max(8, Math.min(bounds.bottom + 6, innerHeight - deviceMenu.offsetHeight - 8))}px`;
  item.focus({ preventScroll: true });
}
deviceMenu.addEventListener("toggle", () => {
  menuAnchor?.setAttribute("aria-expanded", String(deviceMenu.matches(":popover-open")));
});
deviceMenu.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); closeDeviceMenu(true); }
  if (event.key === "Tab") closeDeviceMenu(true);
});
for (const eventName of ["pointerdown", "focusin"]) document.addEventListener(eventName, event => {
  if (!deviceMenu.contains(event.target as Node) && !(event.target as Element).closest('[data-action="device-menu"]')) closeDeviceMenu();
});
window.addEventListener("resize", () => closeDeviceMenu());
document.addEventListener("scroll", () => closeDeviceMenu(), { capture: true, passive: true });
drawer.addEventListener("close", () => {
  key = ""; render();
  const button = [...root.querySelectorAll<HTMLButtonElement>('.phone-device-link')].find(button => button.dataset.deviceId === drawerReturnId);
  (button || root.querySelector<HTMLButtonElement>('[data-action="add-device"]'))?.focus({ preventScroll: true });
});
drawer.addEventListener("click", event => { if (event.target === drawer) { const box = drawer.getBoundingClientRect(); if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) drawer.close(); } });
refreshWorkspaceSwitcher();

const openMobileConnections = createMobileConnections();
root.querySelector<HTMLButtonElement>('.phone-mobile-entry-link')!.hidden = !openMobileConnections;
function showDetails(id: string): void {
  if (snapshot.devices.find(device => device.id === id)?.platform === "ios") { selected = id; if (drawer.open) drawer.close(); render(); return; }
  const group = groupPhoneDevices(snapshot.devices, id).find(group => group.routes.some(route => route.id === id));
  if (!group) { notice("这台设备已不在列表中，请刷新后重试。", true); return; }
  selected = group.device.id; drawerReturnId = selected;
  if (!drawer.open) drawer.showModal();
  key = ""; render();
}
function addDevice(): void {
  const dialog = document.createElement("dialog"); dialog.className = "phone-connect-dialog"; dialog.setAttribute("aria-label", "添加 Android 设备");
  dialog.innerHTML = `<header><h2>添加 Android 设备</h2><button data-close aria-label="关闭添加设备窗口">×</button></header><p>添加手机、平板，或创建一台新的虚拟设备。</p><div class="phone-connect-choices"><button data-connect="real">${taskIcon("phone")}<span><strong>添加真实设备</strong><small>同一网络扫描，或通过设备码跨网络添加</small></span>${taskIcon("chevron")}</button><button data-connect="emulator">${taskIcon("desktop")}<span><strong>创建虚拟设备</strong><small>安装 Android 环境、下载镜像并创建新设备</small></span>${taskIcon("chevron")}</button></div>`;
  dialog.setAttribute("aria-label", "添加设备"); dialog.querySelector("h2")!.textContent = "添加设备";
  dialog.querySelector('[data-connect="real"] strong')!.textContent = "Android 真机";
  dialog.querySelector(".phone-connect-choices")!.insertAdjacentHTML("afterbegin", `<button data-connect="iphone">${taskIcon("phone")}<span><strong>iPhone 真机</strong><small>准备 USB 工具、签名组件并连接 iPhone</small></span>${taskIcon("chevron")}</button>`);
  dialog.addEventListener("click", event => { const button = (event.target as Element).closest<HTMLButtonElement>("button"); if (!button) return; dialog.close(); dialog.remove(); if (button.dataset.connect === "iphone") openIphoneAdd(device => { void run(async () => { snapshot = await window.phones.snapshot(); selected = device.id; }); }); else if (button.dataset.connect === "real") openPhoneAdd((device, configure) => { void run(async () => { snapshot = await window.phones.snapshot(); selected = device.id; if (configure) showDetails(device.id); }); }, snapshot.companionApp?.variant); else if (button.dataset.connect === "emulator") emulator("create"); });
  dialog.addEventListener("close", () => dialog.remove()); document.body.append(dialog); dialog.showModal();
}
function downloads(): void {
  const dialog = document.createElement("dialog"); dialog.className = "phone-connect-dialog"; dialog.setAttribute("aria-label", "下载手机 App");
  dialog.innerHTML = `<header><h2>下载手机 App</h2><button data-close aria-label="关闭下载窗口">×</button></header><p>App 为可选安装。通过 USB 或 Wi-Fi 连接后，无需安装即可查看和操作手机。</p>${phoneDownloadFigure(snapshot.companionApp?.variant)}<button data-action="phone-apk">获取 APK 文件</button>`;
  dialog.querySelector('[data-close]')!.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove()); root.append(dialog); dialog.showModal();
}
function openUnlockSecret(device: PhoneDevice): void {
  const status = device.unlockSecret;
  const dialog = document.createElement("dialog");
  dialog.className = "phone-connect-dialog phone-unlock-dialog";
  dialog.setAttribute("aria-label", "手机解锁凭据");
  const saved = status?.saved ? `已保存：${status.kind === "pattern" ? "锁屏图案" : "PIN 或密码"} · ${new Date(status.savedAt || 0).toLocaleString()}` : "尚未保存";
  dialog.innerHTML = `<header><h2>手机解锁凭据</h2><button data-close aria-label="关闭解锁凭据窗口">×</button></header>
    <p>保存后，命令行可用 <code>ppilot phone unlock --device ${esc(device.id)} --stored</code> 在锁屏时自动解锁。凭据由系统安全存储（Windows DPAPI / macOS Keychain）加密，保存后不会显示回来。</p>
    <p class="phone-unlock-status">${esc(saved)}</p>
    <label class="phone-unlock-field">类型<select data-unlock-kind><option value="pattern">锁屏图案</option><option value="credential">PIN 或密码</option></select></label>
    <div class="phone-pattern-picker" data-pattern-picker>
      <p class="phone-pattern-help">按你解锁时连线的顺序依次点选下面的点，至少 4 个；连线穿过的中间点由手机自动算入。</p>
      <div class="phone-pattern-grid" role="group" aria-label="锁屏图案九点">
        ${Array.from({ length: 9 }, (_, index) => `<button type="button" data-pattern-dot="${index + 1}" aria-pressed="false" aria-label="第 ${index + 1} 个点">${index + 1}</button>`).join("")}
      </div>
      <p class="phone-pattern-sequence" data-pattern-sequence>尚未选择</p>
      <button type="button" class="phone-text-button" data-pattern-clear>清除重选</button>
    </div>
    <label class="phone-unlock-field" data-credential-field hidden>凭据<input type="password" data-unlock-value autocomplete="off" spellcheck="false" placeholder="手机锁屏 PIN 或密码"></label>
    <label class="phone-unlock-allow"><input type="checkbox" data-unlock-allow checked> 允许命令行与 Agent 使用</label>
    <p class="phone-unlock-note">任何能以你的系统账户运行的代码都能让 App 使用它；它保护的是手机丢失，不是电脑账户被入侵。</p>
    ${status?.available === false ? '<p class="phone-unlock-note" role="alert">此系统不支持安全存储，无法保存解锁凭据。</p>' : ""}
    <footer><button class="primary" data-save ${status?.available === false ? "disabled" : ""}>保存</button>${status?.saved ? "<button data-delete>删除已保存凭据</button>" : ""}</footer>`;
  const close = () => { dialog.close(); dialog.remove(); };
  const kind = dialog.querySelector<HTMLSelectElement>("[data-unlock-kind]")!;
  const picker = dialog.querySelector<HTMLElement>("[data-pattern-picker]")!;
  const credentialField = dialog.querySelector<HTMLElement>("[data-credential-field]")!;
  const sequence = dialog.querySelector<HTMLElement>("[data-pattern-sequence]")!;
  const save = dialog.querySelector<HTMLButtonElement>("[data-save]")!;
  const dotButtons = [...dialog.querySelectorAll<HTMLButtonElement>("[data-pattern-dot]")];
  const dots: number[] = [];
  const paintDots = () => {
    for (const button of dotButtons) {
      const dot = Number(button.dataset.patternDot), order = dots.indexOf(dot);
      button.dataset.selected = String(order !== -1);
      button.textContent = order === -1 ? String(dot) : String(order + 1);
      button.setAttribute("aria-pressed", String(order !== -1));
      button.setAttribute("aria-label", order === -1 ? `第 ${dot} 个点` : `第 ${dot} 个点，第 ${order + 1} 步`);
    }
    sequence.textContent = dots.length ? dots.join(" → ") : "尚未选择";
  };
  const syncKind = () => {
    const pattern = kind.value === "pattern";
    picker.hidden = !pattern;
    credentialField.hidden = pattern;
    save.disabled = status?.available === false || (pattern && dots.length < 4);
  };
  kind.addEventListener("change", syncKind);
  for (const button of dotButtons) button.addEventListener("click", () => {
    const dot = Number(button.dataset.patternDot), index = dots.indexOf(dot);
    if (index === -1) { if (dots.length < 9) dots.push(dot); }
    else if (index === dots.length - 1) dots.pop();
    else return;
    paintDots(); syncKind();
  });
  dialog.querySelector("[data-pattern-clear]")!.addEventListener("click", () => { dots.length = 0; paintDots(); syncKind(); });
  dialog.querySelector("[data-close]")!.addEventListener("click", close);
  dialog.addEventListener("click", event => { if (event.target === dialog) close(); });
  save.addEventListener("click", () => {
    const kindValue = kind.value as "pattern" | "credential";
    const value = kindValue === "pattern" ? dots.join("") : dialog.querySelector<HTMLInputElement>("[data-unlock-value]")!.value;
    const allowAgent = dialog.querySelector<HTMLInputElement>("[data-unlock-allow]")!.checked;
    if (kindValue === "pattern" && dots.length < 4) { notice("请按顺序至少点选 4 个点。", true); return; }
    if (!value) { notice("请输入锁屏 PIN 或密码。", true); return; }
    void run(async () => {
      const next = await window.phones.saveUnlockSecret({ id: device.id, kind: kindValue, value, allowAgent });
      dialog.querySelector<HTMLInputElement>("[data-unlock-value]")!.value = "";
      notice(next.saved ? "已加密保存解锁凭据。" : "未能保存解锁凭据。", !next.saved);
      close();
    });
  });
  paintDots(); syncKind();
  dialog.querySelector<HTMLButtonElement>("[data-delete]")?.addEventListener("click", () => {
    void run(async () => {
      const next = await window.phones.deleteUnlockSecret(device.id);
      notice(next.removed ? "已删除保存的解锁凭据。" : "没有可删除的解锁凭据。");
      close();
    });
  });
  document.body.append(dialog); dialog.showModal();
}
function usb(): void {
  const dialog = document.createElement("dialog");
  dialog.className = "phone-connect-dialog phone-usb-dialog";
  dialog.setAttribute("aria-label", "通过 USB 连接");
  dialog.innerHTML = `<header><h2>通过 USB 连接</h2><button data-close aria-label="关闭 USB 连接窗口">×</button></header><p>用支持数据传输的 USB 线连接手机与电脑。</p><div data-usb-help><ol><li>在手机上开启开发者选项和 USB 调试。</li><li>连接数据线，解锁手机并允许 USB 调试。</li><li>识别后，手机会自动出现在设备列表中；选择手机，可直接使用免安装控制，也可安装手机 App 获取增强功能。</li></ol><p>Windows 无法识别时，请检查手机厂商的 USB 驱动；macOS 通常无需额外驱动。</p></div><footer><button class="primary" data-close>查看设备</button></footer>`;
  dialog.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => dialog.close()));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog); dialog.showModal();
}
function cloud(): void {
  openPhoneCloud(id => { void run(async () => { snapshot = await window.phones.snapshot(); selected = id; }); });
}
function emulator(mode: "connect" | "create" = "connect"): void {
  openPhoneEmulator(device => {
    void run(async () => { snapshot = await window.phones.snapshot(); selected = device.id; });
  }, mode);
}
function wireless(otherDevice = false): void {
  openPhoneWireless((device, prepare) => {
    void run(async () => { if (prepare) await window.phones.prepare(device.id); snapshot = await window.phones.snapshot(); selected = device.id; });
  }, otherDevice || current()?.transport === "emulator" || current()?.transport === "registered" ? undefined : current()?.id);
}
function current(): PhoneDevice | undefined { return snapshot.devices.find(device => device.id === selected); }
function notice(text: string, error = false): void {
  const element = document.getElementById("phone-message")!;
  const topDialog = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
  (topDialog || document.body).append(element);
  if (topDialog) topDialog.addEventListener('close', () => document.body.append(element), { once: true });
  element.textContent = text; element.hidden = false; element.dataset.error = String(error);
  element.setAttribute("role", error ? "alert" : "status"); clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => element.hidden = true, error ? 12000 : 4500);
}
function settingsRows(rows: PhoneSettingRow[], canSetup: boolean, subject = "手机"): string {
  return rows.map(row => `<div class="phone-setting" data-setting="${row.key}"><div class="phone-setting-info"><span class="phone-setting-icon">${icon(row.key)}</span><div><span class="phone-setting-name">${row.label}</span>${row.description ? `<p>${row.description}</p>` : ""}</div></div><div class="phone-setting-result"><span class="phone-setting-status" data-status="${row.status}" ${row.status === "unknown" ? `title="${esc(row.description || `${subject}尚未返回此开关的当前状态`)}"` : ""}>${row.status === "enabled" ? taskIcon("check") : ""}${row.value}</span>${row.status === "disabled" ? `<button class="phone-text-button" data-setting-open="${row.key}" ${canSetup && !busy ? "" : `disabled title="请先建立控制连接并结束当前任务，再打开${subject}设置"`}>去开启</button>` : ""}</div></div>`).join("");
}
function routeCard(transport: "usb" | "wifi", route?: PhoneRoutePresentation, occupied = false): string {
  const connected = !!route?.connected, detected = !!route?.detected, unauthorized = route?.unauthorized;
  const name = transport === "usb" ? "USB" : "Wi-Fi";
  const discovery = transport === "wifi" ? wirelessDiscoveryPresentation(wirelessDiscovery.state, route?.setting.status === "enabled") : undefined;
  const label = connected ? "已连接" : detected ? "可连接" : unauthorized ? "等待授权" : discovery?.label || "未连接";
  const note = connected ? `${phonePresentation(route!.device!).displayName} · ${transport === "usb" ? "数据线已连接" : "无线调试已连接"}`
    : detected ? "点击连接，接通手机 App 后显示画面。" : unauthorized ? "请在手机上允许这台电脑进行调试。" : discovery?.note || "用数据线连接手机，开启 USB 调试。";
  return `<section class="phone-route" data-route="${transport}" data-debug-connected="${connected}"><span class="phone-route-icon">${icon(transport === "usb" ? "usbDebugging" : "wifi")}</span><div class="phone-route-copy"><header><h3>${name}</h3><span class="phone-route-badge" data-tone="${connected ? "ready" : unauthorized ? "warning" : "neutral"}">${label}</span></header><p class="phone-route-note">${esc(note)}</p></div><button data-action="${transport}" ${transport === "wifi" && (busy || occupied) ? "disabled" : ""}>${transport === "usb" ? "连接说明" : connected ? "连接设置" : "连接 Wi-Fi"}</button></section>`;
}
function connectionSection(status?: ReturnType<typeof phoneConnectionPresentation>): string {
  const emulator = status?.view.emulator;
  return `<section class="phone-card phone-connection-section" aria-label="连接手机"><header class="phone-section-heading"><div><h2>${emulator ? "连接模拟器" : "连接手机"}</h2><p>${emulator ? "启动本机模拟器，即可使用下方控制功能。" : "USB 或 Wi-Fi，任选一种即可"}</p></div></header>
    ${emulator ? `<div class="phone-emulator-connection"><span class="phone-route-badge" data-tone="${status?.connected ? "ready" : "neutral"}">${status?.connected ? "模拟器已连接" : current()?.connection === "device" ? "可连接" : "模拟器未连接"}</span><button data-action="emulator">启动 / 连接模拟器</button></div>` : `<div class="phone-route-grid">${(["usb", "wifi"] as const).map(transport => routeCard(transport, status?.routes.find(route => route.transport === transport), status?.occupied)).join("")}</div>`}
    ${!status ? `<p class="phone-mode-hint phone-empty">${loaded ? "连接后会自动识别手机，无需安装 App。" : "正在查找手机…"}</p>` : ""}
    ${snapshot.adbError || snapshot.error ? `<p class="phone-error" role="alert">${esc(snapshot.adbError || snapshot.error)}</p>` : ""}</section>`;
}
function enhancement(device?: PhoneDevice, disabledReason = "请先在上方连接手机，再直接安装 App。"): string {
  const app = phoneEnhancementPresentation(device);
  const appName = snapshot.companionApp?.name || "ProfilePilot 安卓 App";
  return `<header class="phone-mode-heading"><h3>控制增强</h3><span>可选</span></header><p class="phone-mode-description">安装 App，开启控件识别、中文填写与手机端暂停。</p>
    ${snapshot.companionApp?.variant === "debug" ? '<p class="phone-mode-hint">当前使用开发版，可在手机内检查更新，也可继续通过电脑调试。</p>' : ""}
    <div class="phone-app-status-panel"><header><strong>${esc(appName)}</strong><span class="phone-route-badge" data-app-installation="${app.installation}" data-tone="${app.tone}">${app.label}</span></header><p class="phone-mode-hint">${app.installation === "missing" ? "不影响免安装控制" : app.note}</p>
    <div class="phone-install-actions"><button data-action="install-phone-app" ${disabledReason ? `disabled title="${esc(disabledReason)}"` : ""}>${app.connected ? "更新手机 App" : app.installation === "installed" ? "连接手机 App" : "安装到手机"}</button><button class="phone-text-button" data-action="inspect-app" ${!device || device.transport === "cloud" || device.transport === "registered" || busy ? "disabled" : ""}>重新检测</button></div></div>
    <div class="phone-permissions" aria-label="增强功能权限">${settingsRows(app.permissions, app.canSetup && (!device?.basic || device.basic.phase === "stopped"))}</div>
    <details class="phone-downloads" data-phone-downloads><summary>其他下载方式</summary>${phoneDownloadFigure(snapshot.companionApp?.variant)}<button data-action="phone-apk">获取 APK 文件</button></details>`;
}
function options(device?: PhoneDevice): string {
  return `<details class="phone-options" data-phone-options><summary>${taskIcon("settings")}更多设置</summary><div>
    ${device ? `<button class="phone-text-button" data-action="unlock-secret" data-device-id="${esc(device.id)}">解锁凭据${device.unlockSecret?.saved ? " · 已保存" : ""}</button>` : ""}
    <button class="phone-text-button" data-action="cloud-link">未连接电脑时也同步手机状态</button>
    ${device?.cloud?.channelId ? '<button class="phone-text-button" data-action="cloud-forget">移除此状态同步</button>' : ""}
    ${device?.transport === "registered" ? '<button class="phone-text-button" data-action="registration-forget">移除此设备</button>' : ""}
    <button class="phone-text-button" data-action="add-device">添加其他设备</button>
    <button class="phone-text-button" data-action="emulator">使用本机模拟器</button>
    ${openMobileConnections ? '<button class="phone-text-button" data-action="mobile">用手机管理电脑任务（免装 App 扫码即用）</button>' : ""}
  </div></details>`;
}
function render(): void {
  syncExperimentalControls();
  const groups = groupPhoneDevices(snapshot.devices, selected);
  const previous = selected;
  const group = groups.find(item => item.routes.some(route => route.id === selected)) || (!drawer.open ? snapshot.defaultDevice?.saved ? groups.find(item => item.routes.some(route => phoneMatchesDefault(route, snapshot.defaultDevice?.saved))) : groups.find(item => item.device.connection === "device") || groups[0] : undefined);
  selected = group?.device.id || "";
  if (drawer.open && previous && !group) { drawer.close(); notice("这台设备已从列表移除。"); }
  if (selected) sessionStorage.setItem("phone-selected", selected);
  drawer.dataset.deviceId = selected;
  renderPhoneList(root, snapshot, { filter, selected, loaded, busy });
  if (busy || !menuAnchor?.isConnected || document.hidden || window.workspacePane?.active === false) closeDeviceMenu();
  const device = current(), status = group && phoneConnectionPresentation(group), view = status?.view;
  root.querySelector<HTMLElement>(".phone-console-layout")!.classList.toggle("is-empty", !device);
  root.querySelector<HTMLElement>(".phone-inspector:not(.iphone-inspector)")!.hidden = !device || device.platform === "ios";
  inspector.update(device?.platform === "ios" ? undefined : device, busy);
  renderIphonePane(iphonePane, device);
  if (device?.platform === "ios") { wirelessDiscovery.update("", false); return; }
  const needsDiscovery = !!device && !view?.emulator && !status?.routes.some(route => route.transport === "wifi" && route.detected);
  wirelessDiscovery.update(needsDiscovery ? device.id : "", drawer.open && loaded && snapshot.adbAvailable && !busy && !document.hidden
    && window.workspacePane?.active !== false && !document.querySelector(".phone-wireless-dialog"));
  const basicOccupied = !!device?.basic && device.basic.phase !== "stopped";
  const source = drawer.open && !basicOccupied && device && status?.connected && view?.directKnown ? JSON.stringify([device.id, device.state?.instanceId]) : "";
  if (source !== previewSource) {
    previewSource = source; previewVersion++; previewAttempted = false; previewError = ""; image = null;
  }
  // Capture once per connection/selection, then retain the JPEG without polling
  // the phone. Defer until this pane is visible and the phone can accept a read.
  if (source && root.querySelector<HTMLDetailsElement>('[data-phone-app-setup]')?.open && view?.canPreview && !image && !previewAttempted && !previewLoading && !busy && !document.hidden && window.workspacePane?.active !== false) {
    const version = previewVersion;
    queueMicrotask(() => { if (version === previewVersion) void capture(true); });
  }
  if (!drawer.open) return;
  const nextKey = JSON.stringify([snapshot.devices.map(({ confirmedAt, ...rest }) => rest), snapshot.error, snapshot.adbError, snapshot.adbAvailable, selected, busy, image?.at, previewLoading, previewError, view?.directKnown, view?.known, status?.condition, status?.routes.map(route => route.connected), loaded, wirelessDiscovery.state]);
  if (nextKey === key) return; key = nextKey;
  const activeElement = document.activeElement;
  const focusedAction = activeElement instanceof HTMLButtonElement && drawer.contains(activeElement) ? activeElement.dataset.action : undefined;
  const optionsOpen = root.querySelector<HTMLDetailsElement>("[data-phone-options]")?.open;
  const errorDetailsOpen = root.querySelector<HTMLDetailsElement>(".phone-error-details")?.open;
  const appSetupOpen = root.querySelector<HTMLDetailsElement>("[data-phone-app-setup]")?.open;
  const downloadsOpen = root.querySelector<HTMLDetailsElement>("[data-phone-downloads]")?.open;
  const sameDevice = detailIdentity === selected;
  detailIdentity = selected;
  const row = group && phoneListItem(group);
  const identity = root.querySelector<HTMLElement>(".phone-details-identity")!;
  const heading = device && view && row ? `<span class="phone-list-icon">${taskIcon(view.emulator ? "desktop" : "phone")}</span><div><div class="phone-details-name"><h2 id="phone-details-title">${esc(view.displayName)}</h2></div><p>${row.kind}<span class="phone-list-status" data-tone="${row.tone}"><i></i>${esc(row.status)}</span></p></div>` : '<h2 id="phone-details-title">设备不可用</h2>';
  if (identity.dataset.markup !== heading) { identity.innerHTML = heading; identity.dataset.markup = heading; }
  const content = root.querySelector<HTMLElement>(".phone-content")!;
  content.setAttribute("aria-busy", String(busy || !loaded));
  if (!device || !view || !status) {
    content.innerHTML = `${connectionSection()}${phoneModeChoices(undefined, "请先在上方通过 USB 或 Wi-Fi 连接手机。")}<section class="phone-card phone-control-section phone-enhanced-section" aria-label="控制增强">${enhancement()}</section>${options()}`;
  } else if (basicOccupied) {
    const phase = device.basic!.phase;
    content.innerHTML = `${connectionSection(status)}<section class="phone-card phone-control-section phone-basic-section phone-basic-session"><span class="phone-basic-icon">${taskIcon("phone")}</span><div class="phone-basic-copy"><header class="phone-mode-heading"><h3>免安装控制</h3><span>无需手机 App</span></header><p class="phone-mode-description">${phase === "paused" ? "控制已暂停" : phase === "disconnected" ? "连接已断开，请结束此会话后重新开始。" : "正在通过调试连接查看和操作手机。"}</p></div><div class="phone-mode-actions"><button class="primary" data-action="basic-open">查看手机</button><button data-action="basic-stop">结束会话</button></div></section><section class="phone-card phone-control-section phone-enhanced-section" aria-label="控制增强">${enhancement(device, "请先结束免安装控制，再直接安装手机 App。")}</section>${options(device)}`;
  } else {
    const state = device.state;
    const disabled = busy || !!device.pending ? "disabled" : "";
    const modeDisabledReason = busy ? "正在处理操作，请稍候。" : device.pending || (status.occupied ? "请先结束当前手机 App 会话，再选择控制方式。"
      : device.connection === "unauthorized" ? "请先在手机上允许这台电脑进行调试。"
      : device.connection !== "device" ? "请先在上方通过 USB 或 Wi-Fi 连接手机，连接后即可使用。" : "");
    const hasTask = view.active || view.paused;
    const taskLabel = view.paused ? "任务已暂停" : `${state?.controller || "Agent"}${state?.mode === "view" ? " 正在查看屏幕" : " 正在操作"}`;
    const fallbackError = !status.issue && device.error && !["手机连接已断开。", "ADB 连接离线。"].includes(device.error) ? device.error : "";
    const previewNote = status.issue ? "手机 App 恢复响应后自动显示画面" : !status.connected ? "连接后自动显示手机画面" : view.paused ? "任务已暂停，继续后可查看画面" : device.taskCaptureActive || device.visualFollowActive ? "手机任务期间暂停预览，结束后自动恢复" : view.locked ? "请先解锁手机，再查看画面" : !view.permissionsReady ? "控制权限就绪后自动显示画面" : previewLoading ? "正在获取手机画面…" : previewError ? "画面获取失败，可点击重试" : "连接后自动显示 · 可手动刷新";
    content.innerHTML = `${connectionSection(status)}${phoneModeChoices(device, modeDisabledReason)}
      <section class="phone-card phone-control-section phone-enhanced-section" data-connected="${status.connected}" aria-label="控制增强">
      ${enhancement(device, modeDisabledReason)}
      <details class="phone-app-setup" data-phone-app-setup ${hasTask || status.issue ? "open" : ""}><summary>App 会话与连接诊断</summary>
      <p class="phone-updated"></p>
      <div class="phone-summary">
        <section class="phone-summary-item"><h3>手机 App 是否已连接</h3><div class="phone-connection" data-ready="${status.connected}" role="status"><span class="phone-summary-symbol">${status.connected ? taskIcon("check") : '<span class="phone-dot"></span>'}</span><strong>${status.connectionLabel}</strong></div><p class="phone-connection-note">${esc(status.connectionNote)}</p></section>
        <section class="phone-summary-item"><h3>权限与调试准备</h3><div class="phone-readiness" data-condition="${status.condition}" role="status"><span class="phone-summary-symbol">${status.condition === "ready" ? taskIcon("check") : '<span class="phone-dot"></span>'}</span><strong>${status.label}</strong></div><p>${esc(status.note)}</p></section>
      </div>
      ${hasTask ? `<div class="phone-task-strip" data-paused="${view.paused}"><div class="phone-task-heading"><span class="phone-dot"></span><strong>${esc(taskLabel)}</strong><span data-elapsed></span></div><p>${esc(state?.task || "手机会话")}</p><div class="phone-task-actions">${view.awaitingUnlock ? `<button data-action="wake" ${disabled}>点亮屏幕</button>` : view.paused ? `<button data-action="resume" ${disabled}>继续任务</button>` : `<button data-action="pause" ${disabled}>${icon("pause")}暂停</button>`}<button data-action="stop" ${disabled}>结束任务</button></div></div>` : ""}
      ${status.issue ? `<section class="phone-connection-help" role="status" aria-label="手机连接恢复提示"><strong>${esc(status.issue.title)}</strong><p>${esc(status.issue.description)}</p>${status.issue.lastState ? `<p>${esc(status.issue.lastState)}</p>` : ""}<ol>${status.issue.steps.map(step => `<li>${esc(step)}</li>`).join("")}</ol>${status.issue.detail ? `<details class="phone-error-details"><summary>技术详情</summary><p>${esc(status.issue.detail)}</p></details>` : ""}</section>` : ""}
      ${(device.transport !== "cloud" && (snapshot.adbError || snapshot.error)) || fallbackError ? `<p class="phone-error" role="alert">${esc((device.transport !== "cloud" && (snapshot.adbError || snapshot.error)) || fallbackError)}</p>` : ""}
      <div class="phone-debug-settings">${settingsRows(view.settings, view.canSetup)}</div>
      <footer class="phone-screen-bar"><span title="${esc(previewError)}">${taskIcon("phone")}${previewNote}</span><button class="phone-text-button" data-action="screenshot" ${disabled} ${view.canPreview && !previewLoading ? "" : "disabled"}>${icon("refresh")}${previewLoading ? "获取中…" : previewError ? "重试" : image ? "刷新画面" : "查看手机画面"}</button></footer>
      ${image ? `<section class="phone-preview"><button class="phone-screen-image" data-action="enlarge" aria-label="放大${view.subject}画面"><img src="${image.src}" alt="${esc(device.name)}最近一次的画面" draggable="false"></button><p>采集于 ${new Date(image.at).toLocaleTimeString()} · 非实时画面</p></section>` : ""}
      ${!view.known ? `<p class="phone-status-note">${status.issue ? "“暂时无法读取”不代表权限已关闭，收到手机回复后会自动更新。" : device.cloud ? "手机状态已过期，等待重新上报后确认权限。" : "尚未收到手机状态。连接手机 App，或在设备设置中开启状态同步。"}</p>` : ""}
      </details>
      </section>${options(device)}`;
  }
  const basic = content.querySelector('.phone-basic-section'); if (basic) content.prepend(basic);
  const connectionHeading = content.querySelector('.phone-section-heading h2'); if (connectionHeading && !view?.emulator) connectionHeading.textContent = "连接方式";
  if (sameDevice && appSetupOpen !== undefined) { const details = root.querySelector<HTMLDetailsElement>("[data-phone-app-setup]"); if (details) details.open = appSetupOpen || Boolean(view?.active || view?.paused || status?.issue); }
  if (sameDevice && optionsOpen) { const details = root.querySelector<HTMLDetailsElement>("[data-phone-options]"); if (details) details.open = true; }
  if (sameDevice && downloadsOpen) { const details = root.querySelector<HTMLDetailsElement>("[data-phone-downloads]"); if (details) details.open = true; }
  if (sameDevice && errorDetailsOpen) { const details = root.querySelector<HTMLDetailsElement>(".phone-error-details"); if (details) details.open = true; }
  if (busy) content.querySelectorAll<HTMLButtonElement>('button:not([data-action="phone-download-copy"]):not([data-action="phone-apk"])').forEach(button => button.disabled = true);
  if (focusedAction) drawer.querySelector<HTMLButtonElement>(`[data-action="${focusedAction}"]`)?.focus({ preventScroll: true });
  updateElapsed();
}
function updateElapsed(): void {
  const device = current(), view = device && phonePresentation(device), updated = root.querySelector(".phone-updated");
  if (updated && device && view) {
    const at = view.directKnown ? device.confirmedAt : view.cloudSource ? device.cloud?.reportedAt : Math.max(device.confirmedAt || 0, device.cloud?.reportedAt || 0);
    const seconds = at ? Math.max(0, Math.floor((Date.now() - at) / 1000)) : 0;
    updated.textContent = !view.known ? at ? `最后上报 ${new Date(at).toLocaleTimeString()}` : "等待手机更新" : `手机状态 · ${seconds < 15 ? "刚刚更新" : `${seconds} 秒前更新`}`;
  }
  const element = root.querySelector("[data-elapsed]"), start = current()?.state?.startedAt;
  if (element && start) { const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000)); element.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`; }
}
async function run(work: () => Promise<unknown>): Promise<void> {
  if (busy) return; busy = true; render();
  try { await work(); }
  catch (error) { notice((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ""), true); }
  finally { try { snapshot = await window.phones.snapshot(); } catch { /* retain the latest event snapshot */ } busy = false; render(); }
}
async function capture(automatic = false): Promise<void> {
  const device = current();
  if (!device || !previewSource || busy || previewLoading || !phonePresentation(device).canPreview) return;
  if (automatic && (image || previewAttempted || document.hidden || window.workspacePane?.active === false)) return;
  const version = previewVersion;
  previewAttempted = true; previewLoading = true; previewError = ""; render();
  try {
    const response = await window.phones.preview(device.id);
    const result = response.result as { mime?: string; base64?: string; width?: number; height?: number };
    if (result?.mime !== "image/jpeg" || typeof result.base64 !== "string" || !/^[A-Za-z0-9+/=\r\n]+$/.test(result.base64) || !result.width || !result.height || result.width < 0 || result.height < 0) throw new Error("手机画面无效，请重新查看连接状态。");
    if (version === previewVersion && response.state.instanceId === current()?.state?.instanceId) image = { id: device.id, instanceId: response.state.instanceId, src: `data:image/jpeg;base64,${result.base64}`, at: Date.now() };
  } catch (error) {
    if (version === previewVersion) {
      previewError = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
      if (!automatic) notice(previewError, true);
    }
  } finally { previewLoading = false; render(); }
}
root.addEventListener("toggle", event => { if ((event.target as HTMLElement).matches('[data-phone-app-setup]')) render(); }, true);
root.addEventListener("click", event => {
  const button = (event.target as Element).closest<HTMLButtonElement>("button");
  if (!button) { const row = (event.target as Element).closest<HTMLElement>("[data-phone-row]"); if (row && !busy) { selected = row.dataset.phoneRow!; render(); } return; }
  if (button.disabled) return;
  const action = button.dataset.action;
  if (action === "close-details") { drawer.close(); return; }
  if (action === "downloads") { downloads(); return; }
  if (button.dataset.phoneFilter) { filter = button.dataset.phoneFilter as PhoneListFilter; render(); return; }
  if (action === "clear-filter") { filter = "all"; render(); return; }
  if (action === "phone-apk") {
    void window.mobile.openApkFolder().then(() => notice("已打开 APK 文件所在位置，可将文件传到手机安装。")).catch(error => notice(error.message, true)); return;
  }
  if (action === "phone-download-copy") {
    void navigator.clipboard.writeText(phoneAppDownload(snapshot.companionApp?.variant).url).then(() => notice("下载链接已复制，可在手机浏览器中打开。")).catch(() => notice("复制失败，请使用右侧二维码下载。", true)); return;
  }
  if (busy) return;
  if (action === "clear-default-device") { void run(async () => { snapshot = await window.phones.setDefault(null); }); return; }
  if (action === "device-menu") { openDeviceMenu(button); return; }
  if (action === "game-follow") { if (!experimentalGameFollowEnabled()) return; void openGameFollower(current()); return; }
  if (action === "add-device") { addDevice(); return; }
  if (action === "refresh") { void run(async () => { snapshot = await window.phones.snapshot(); loaded = true; }); return; }
  if (action === "refresh-phone-screen") { void inspector.refresh(true); return; }
  if (button.dataset.deviceId) {
    const group = groupPhoneDevices(snapshot.devices, button.dataset.deviceId).find(group => group.routes.some(route => route.id === button.dataset.deviceId));
    if (!group) { notice("这台设备已不在列表中，请刷新后重试。", true); return; }
    selected = group.device.id;
    if (action === "select-device") { render(); return; }
    if (action === "details") { showDetails(selected); return; }
  }
  if (action === "cloud-link") { cloud(); return; }
  if (action === "usb") { usb(); return; }
  if (action === "wifi") { wireless(); return; }
  if (action === "emulator") { emulator(); return; }
  if (action === "mobile") { void openMobileConnections?.(); return; }
  const device = current(); if (!device) return;
  if (action === "set-default-device") {
    closeDeviceMenu();
    const id = phoneMatchesDefault(device, snapshot.defaultDevice?.saved) ? null : device.id;
    void run(async () => { snapshot = await window.phones.setDefault(id); notice(id ? "已设为默认设备" : "已清除默认设备"); }); return;
  }
  if (device.platform === "ios") {
    if (action === "rename") { rename(device); return; }
    void run(async () => {
      if (action === "connect-phone") await window.phones.connect(device.id);
      else if (action === "disconnect-phone") await window.phones.disconnect(device.id);
      else if (action === "iphone-view" || action === "iphone-control") openIphoneScreen(await window.phones.start(device.id, action === "iphone-view" ? "view" : "control", "本机用户", "iPhone 真机控制"));
      else if (action === "iphone-pause" || action === "iphone-stop") await window.phones.control(device.id, action === "iphone-pause" ? "pause" : "stop");
      else if (action === "iphone-remove") await window.phones.iphoneForget(device.id);
    }); return;
  }
  if (action === "connect-phone") {
    if (device.appInstallation?.status === "missing") { showDetails(device.id); notice("请先在设备设置中安装手机 App，再点击连接。", true); return; }
    void run(async () => {
      const connected = await window.phones.connect(device.id); selected = connected.id;
      if (!phoneAppConnected(connected)) throw new Error(connected.error || "手机 App 尚未连接，请打开手机上的 ProfilePilot 后重试。");
      notice("手机已连接。");
    }); return;
  }
  if (action === "disconnect-phone") {
    void run(async () => { await window.phones.disconnect(device.id); notice("已断开；手机端将在数秒内更新连接状态。"); }); return;
  }
  if (action === "screen-camera") { if (!experimentalScreenCameraEnabled() && !device.screenCamera?.active) return; void openScreenCamera(device); return; }
  if (button.dataset.phoneBasicCommand) { void run(() => window.phones.basicControl(device.id, button.dataset.phoneBasicCommand as "pause" | "resume" | "stop")); return; }
  if (action === "inspect-app") { void run(() => window.phones.inspect(device.id)); return; }
  if (action === "enlarge-phone-screen") {
    if (device.basic && !["idle", "stopped"].includes(device.basic.phase)) { openBasicPhone(device, installPhoneApp); return; }
    // Existing App sessions and capture owners keep their current authority.
    if (device.state && !["idle", "stopped"].includes(device.state.phase) || device.visualFollowActive || device.taskCaptureActive) { inspector.enlarge(); return; }
  }
  if (action === "basic-control" || action === "enlarge-phone-screen") {
    const group = groupPhoneDevices(snapshot.devices, selected).find(group => group.routes.some(route => route.id === selected));
    if (!group || device.connection !== "device" || device.pending || phoneConnectionPresentation(group).occupied) { showDetails(device.id); return; }
    void run(async () => { const started = await window.phones.basicStart(device.id, "control", "本机用户", "免安装手机控制"); openBasicPhone(started, installPhoneApp); }); return;
  }
  if (action === "basic-open") { openBasicPhone(device, installPhoneApp); return; }
  if (action === "basic-stop") { void run(() => window.phones.basicControl(device.id, "stop")); return; }
  if (action === "install-phone-app") { void installPhoneApp(device.id); return; }
  if (button.dataset.connectRoute) {
    const group = groupPhoneDevices(snapshot.devices, selected).find(item => item.routes.some(route => route.id === selected));
    const route = group?.routes.find(route => route.id === button.dataset.connectRoute);
    if (!group || !route || route.connection !== "device" || phoneConnectionPresentation(group).occupied) return;
    void run(async () => { await window.phones.connect(route.id); selected = route.id; notice(`App 已打开，正在连接；如需控制，请在${route.transport === "emulator" ? "模拟器里的" : "手机"} App 中完成权限准备。`); });
  }
  if (button.dataset.settingOpen) {
    const setting = button.dataset.settingOpen as PhoneSetting;
    void run(async () => { await window.phones.openSettings(device.id, setting); notice(["developerOptions", "usbDebugging", "wirelessDebugging"].includes(setting) && device.state?.readiness?.developerOptions === "disabled" ? "已打开手机设置。请连续点击版本号，再按系统提示开启开发者选项。" : `已在${device.transport === "emulator" ? "模拟器" : "手机"}打开设置，请在${device.transport === "emulator" ? "模拟器窗口内" : "手机上"}开启并确认系统提示。`); });
  }
  if (action === "cloud-forget") void run(() => window.phones.cloudForget(`cloud-${device.cloud?.channelId}`));
  if (action === "registration-forget") void run(async () => { await window.phones.forgetRegistered(device.id); drawer.close(); });
  if (action === "pause" || action === "resume" || action === "stop") void run(() => window.phones.control(device.id, action));
  if (action === "wake") {
    void run(async () => { const next = await window.phones.wake(device.id); snapshot = { ...snapshot, devices: snapshot.devices.map(item => item.id === next.id ? next : item) }; notice(next.state?.readiness?.unlocked === false ? "屏幕已点亮，仍在锁屏；需要解锁后才能继续控制。" : "已请求点亮屏幕。"); });
  }
  if (action === "unlock-secret") { closeDeviceMenu(); openUnlockSecret(device); return; }
  if (action === "screenshot") void capture();
  if (action === "rename") { closeDeviceMenu(true); rename(device); }
  if (action === "enlarge" && image) {
    const dialog = document.createElement("dialog"); dialog.className = "phone-image-dialog"; dialog.setAttribute("aria-label", "手机画面");
    dialog.innerHTML = `<button aria-label="关闭大图">×</button><img src="${image.src}" alt="${esc(device.name)}最近一次的画面"><p>采集于 ${new Date(image.at).toLocaleTimeString()} · 非实时画面</p>`;
    dialog.querySelector("button")!.onclick = () => dialog.close(); dialog.addEventListener("close", () => dialog.remove()); document.body.append(dialog); dialog.showModal();
  }
});
async function installPhoneApp(id: string): Promise<void> {
  await run(async () => { await window.phones.prepare(id); notice("App 已安装并打开，请在手机上确认配对和所需权限。"); });
}
function rename(device: PhoneDevice): void {
  const dialog = document.createElement("dialog"); dialog.className = "phone-name-dialog"; dialog.setAttribute("aria-label", "修改名称");
  dialog.innerHTML = `<form><h3>修改名称</h3><label>名称<input name="name" maxlength="80" required value="${esc(device.name)}"></label><footer><button type="button" data-cancel>取消</button><button type="submit" class="primary">保存</button></footer></form>`;
  document.body.append(dialog); dialog.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.close()); dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("submit", event => { event.preventDefault(); const name = dialog.querySelector("input")!.value; dialog.close(); void run(() => window.phones.rename(device.id, name)); }); dialog.showModal();
}
window.phones.onChanged(value => { snapshot = value; loaded = true; render(); });
document.addEventListener("visibilitychange", render);
document.addEventListener("workspace-visibilitychange", render);
void window.phones.snapshot().then(value => { snapshot = value; loaded = true; render(); }).catch(error => { snapshot.error = error.message; loaded = true; render(); });
window.setInterval(() => { if (!document.hidden && window.workspacePane?.active !== false) { render(); updateElapsed(); } }, 1000);
