import { patchBrowserDom } from "./dom";
import { workspaceSwitcher, workspaceIdentityBar, refreshWorkspaceSwitcher } from "../workspace-switcher";
import { pcControlTabs } from "../pc-control";
import { positionProfileMenu } from "../profile-menu-layout";
import { refreshSelectedBrowserPreview } from "./live-view";
import { isBusyAction, renderToastBody } from "./busy-view";
import { renderConfirmModal } from "./confirm";
import { renderSyncPanel } from "./account-sync";
import { renderAgentIntegrationPanel, renderOnboardingModal } from "./agent-integration";
import { renderClonePoolModal } from "./clone-pool";
import { renderLiveZoomModal } from "./live-view";
import { renderMini } from "./mini";
import { renderBrowserInspector } from "./browser-workspace";
import { renderBifrostProxyModal, renderCdpModal, renderCloneTagModal, renderExtensionMigrationModal, renderGlobalInstructionsModal, renderNewModal, renderRenameModal } from "./modals";
import { currentExtensionOnlyNativeProfiles, renderEmpty, renderExternalDetailsModal, renderNativeProfileMetadataNotice, renderProfileDefaultNote, renderProfileDetailsModal, renderProfilesPanel } from "./profiles";
import { appRoot, store } from "../state";
import { escapeHtml, renderBusyBanner, renderButtonLabel } from "../util";

// 上一次写入的主视图 HTML。事件快照或低频校准若内容没变就跳过整段 DOM 重建，
// 避免把用户正 hover 的节点换掉，导致 tooltip / :hover 状态闪烁。
let lastMainHtml = "";
function renderToast(): void {
  let toast = document.getElementById("app-toast");
  if (!store.toast) {
    toast?.remove();
    return;
  }
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "app-toast";
    toast.setAttribute("role", "status");
    document.body.appendChild(toast);
  }
  toast.className = `toast fixed right-[18px] bottom-[18px] z-20 max-w-[min(420px,calc(100vw-36px))] border-solid border border-accent-line rounded-lg bg-[#0a1411] text-[#dcfff1] px-[14px] py-3 [box-shadow:0_18px_50px_rgba(2,6,9,0.7),var(--glow-accent)] ${store.toastKind === "error" ? "error" : ""}`;
  const body = renderToastBody(store.toast, store.toastKind);
  // Preserve disclosure state and copy feedback across unrelated renders.
  if (toast.dataset.content !== body) { toast.innerHTML = body; toast.dataset.content = body; }
}

export function render(): void {
  if (store.viewMode === "mini") {
    lastMainHtml = "";
    renderMini();
    return;
  }

  document.body.classList.remove("mini-mode", "mini-panel-open");
  // Toast has its own DOM lifetime. Showing/dismissing it must not rebuild a
  // form whose unsubmitted values and focus live in the current document.
  renderToast();

  const profiles = store.state?.profiles || [];
  const externalInstances = store.state?.externalInstances || [];
  const extensionOnlyProfiles = currentExtensionOnlyNativeProfiles(profiles);
  const hasProfiles = profiles.length > 0 || externalInstances.length > 0 || extensionOnlyProfiles.length > 0;
  const profileDetailsId = store.modal?.kind === "profile-details" ? store.modal.profileId : null;
  const externalDetailsDir = store.modal?.kind === "external-details" ? store.modal.userDataDir : null;
  const profileDetailsProfile = profileDetailsId
    ? profiles.find((profile) => profile.id === profileDetailsId) || null
    : null;
  const externalDetailsInstance = externalDetailsDir
    ? (store.state?.externalInstances || []).find((instance) => instance.userDataDir === externalDetailsDir) || null
    : null;
  const runningProfiles = store.state?.runningProfiles || [];
  const runningNames = runningProfiles.map((profile) => profile.name).join("、");
  const currentLabel = runningProfiles.length ? runningNames : "无";
  const currentNote = runningProfiles.length
    ? `${runningProfiles.length} 个 Profile 正在运行`
    : "当前没有正在运行的 Profile";
  const refreshing = isBusyAction("refresh");
  const busyHasEmbeddedProgress = ["account-sync", "migrate-extensions", "clone-profiles", "refresh-clones", "launch-clones"].includes(store.busyState?.key || "");

  if (store.selectedExternalDir && !store.state?.externalInstances.some(instance => instance.userDataDir === store.selectedExternalDir)) store.selectedExternalDir = null;
  if (!store.selectedExternalDir && profiles.length && !profiles.some(profile => profile.id === store.selectedId))
    store.selectedId = store.state?.defaultProfile ? profiles.find(profile => profile.id === store.state?.defaultProfile?.id)?.id || null : profiles[0].id;
  const modalKey = store.modal ? [store.modal.kind, "profileId" in store.modal ? store.modal.profileId : ""].join(":") : "";
  const html = `
    ${workspaceSwitcher(store.workspace === "tools" ? "tools" : "browser")}
    ${workspaceIdentityBar()}
    ${store.workspace === "tools" ? `
    <div class="shell tools-workspace">
      <a class="skip-link" href="#main-content">跳到配套工具</a>
      <header class="app-header pc-control-header">
        <div class="pc-control-brand"><h1>配套工具</h1><p>连接浏览器，准备 Agent 工作环境</p></div>
        <div class="header-actions">
          <button type="button" data-action="open-onboarding">连接指南</button>
          <button type="button" data-action="refresh-agent-integration" ${store.agentIntegrationLoading ? "disabled" : ""}>检查安装状态</button>
          <button class="primary" type="button" data-action="check-app-update">检查更新</button>
        </div>
      </header>
      ${renderBusyBanner()}
      <main id="main-content">${renderAgentIntegrationPanel()}</main>
    </div>` : `
    <div class="shell browser-workspace">
      <a class="skip-link" href="#main-content">跳到 Profile 列表</a>
      <header class="app-header pc-control-header">
        <div class="pc-control-brand"><h1>控制台</h1><p>管理浏览器、桌面应用与 Android 设备</p></div>
        <div class="header-actions">
          <button type="button" data-action="refresh" ${store.busy ? "disabled" : ""}>${renderButtonLabel(refreshing, "刷新", "刷新中…")}</button>
          <button type="button" data-action="open-onboarding" aria-label="浏览器使用指南">···</button>
        </div>
      </header>
      ${pcControlTabs("browser")}
      ${busyHasEmbeddedProgress ? "" : renderBusyBanner()}
      <section class="browser-status-strip sr-only" aria-label="Profile 状态概览">
        <span>已管理 <strong>${profiles.length}</strong></span><span>运行中 <strong>${runningProfiles.length}</strong></span>
        <span class="browser-current">${escapeHtml(currentNote)}</span>
      </section>
      <main id="main-content" class="browser-registry-layout">
        <section class="profiles-section">
          <div class="profiles-section-head"><h2>浏览器 Profiles${store.state ? `<span class="profiles-count">${profiles.length + externalInstances.length + extensionOnlyProfiles.length}</span>` : ""}</h2>${hasProfiles ? `<button type="button" data-action="new-profile" ${store.busy ? "disabled" : ""}>新建 Profile</button>` : ""}</div>
          ${!store.state ? renderProfileLoadState() : hasProfiles ? renderProfilesPanel(profiles, externalInstances) : `${store.state.defaultProfile ? renderProfileDefaultNote(profiles) : ""}${renderNativeProfileMetadataNotice()}${renderEmpty()}`}
        </section>
        ${renderBrowserInspector(profiles.find(profile=>profile.id === store.selectedId), externalInstances.find(instance=>instance.userDataDir === store.selectedExternalDir))}
      </main>
      ${store.state && profiles.length ? renderSyncPanel(profiles) : ""}
    </div>`}
    ${store.modal ? `<div data-dom-key="modal:${escapeHtml(modalKey)}">` : ""}
    ${store.modal?.kind === "new" ? renderNewModal() : ""}
    ${store.modal?.kind === "rename" ? renderRenameModal(store.modal.profileId) : ""}
    ${store.modal?.kind === "cdp" ? renderCdpModal(store.modal.profileId, store.modal.portSuggestion) : ""}
    ${store.modal?.kind === "bifrost-proxy" ? renderBifrostProxyModal(store.modal.profileId, store.modal.snapshot) : ""}
    ${store.modal?.kind === "clone-pool" ? renderClonePoolModal(profiles) : ""}
    ${store.modal?.kind === "clone-tag" ? renderCloneTagModal(store.modal.profileId) : ""}
    ${store.modal?.kind === "global-instructions" ? renderGlobalInstructionsModal() : ""}
    ${store.modal?.kind === "onboarding" ? renderOnboardingModal() : ""}
    ${
      store.modal?.kind === "profile-details"
        ? renderProfileDetailsModal(profileDetailsProfile)
        : ""
    }
    ${
      store.modal?.kind === "external-details"
        ? renderExternalDetailsModal(externalDetailsInstance)
        : ""
    }
    ${store.modal?.kind === "live-zoom" ? renderLiveZoomModal(store.modal.profileId) : ""}
    ${store.modal?.kind === "extension-migration" ? renderExtensionMigrationModal(profiles) : ""}
    ${store.modal?.kind === "confirm" ? renderConfirmModal(store.modal) : ""}
    ${store.modal ? "</div>" : ""}
  `;

  // 内容没变就别重刷 DOM：避免状态快照把正 hover 的节点换掉，造成 tooltip / :hover 闪烁。
  if (lastMainHtml === html) {
    return;
  }
  lastMainHtml = html;
  appRoot.className = "";
  patchBrowserDom(appRoot, html);
  refreshWorkspaceSwitcher();
  refreshSelectedBrowserPreview();
  positionProfileMenu();
}

function renderProfileLoadState(): string {
  if (store.profileLoadError && !isBusyAction("refresh")) {
    return `<div class="registry-state registry-error" role="alert"><h3>无法读取浏览器列表</h3><p>${escapeHtml(store.profileLoadError)}</p><button type="button" class="primary" data-action="refresh">重新加载</button></div>`;
  }
  return '<div class="registry-state" role="status" aria-live="polite"><span class="inline-spinner" aria-hidden="true"></span><h3>正在读取浏览器列表</h3><p>正在检查本机 Profile 和浏览器连接…</p></div>';
}
