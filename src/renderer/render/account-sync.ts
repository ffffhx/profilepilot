import { isBusyAction } from "./busy-view";
import { store } from "../state";
import type { PublicProfile } from "../../shared/types";
import { googleSyncDefault, needsLoginNotice } from "../../shared/login-notice";
import { escapeHtml, formatDate, isWindowsCrossDataDirAccountSyncUnsupported, profileStatusLabel, renderButtonLabel, renderOperationProgress, sourceLabel } from "../util";

export function isAccountSyncBlockedInUi(
  platform: string | undefined,
  source: PublicProfile | null,
  target: PublicProfile | null
): boolean {
  if (!source || !target) {
    return false;
  }
  if (source.source === "isolated" && target.source === "isolated") {
    return false;
  }
  if (
    source.source === "native" &&
    target.source === "isolated" &&
    store.nativeExtensionBrowsers?.some((item) => item.profileId === source.id && item.connected)
  ) {
    return false;
  }
  return isWindowsCrossDataDirAccountSyncUnsupported(platform, source, target);
}

// 与主进程跳过 Google 登录的范围一致：macOS 系统 Chrome 到独立 Profile。
export function accountSyncSkipsGoogleByDefault(
  platform: string | undefined,
  source: PublicProfile | null,
  target: PublicProfile | null
): boolean {
  return Boolean(source && target && needsLoginNotice(platform as NodeJS.Platform, source, target));
}

// 合并同步面板：可迁移的 Profile 数据 + 插件共用一对源/目标 Profile，
// 默认两项都同步，也可以只勾其中一项。
export function renderSyncPanel(profiles: PublicProfile[]): string {
  if (profiles.length < 2) {
    return `<section class="account-sync-panel sync-unavailable" data-account-sync><div><h2>Profile 同步</h2><p>有两个 Profile 后，可以在它们之间同步数据与插件。</p></div><button type="button" data-action="open-agent-browser-setup" ${store.busy ? "disabled" : ""}>创建 Agent 浏览器</button></section>`;
  }
  const sourceId = store.accountSyncSourceId || profiles[0]?.id || "";
  const sourceProfile = profiles.find((profile) => profile.id === sourceId) || null;
  const targetId =
    store.accountSyncTargetId && store.accountSyncTargetId !== sourceId
      ? store.accountSyncTargetId
      : profiles.find((profile) => profile.id !== sourceId)?.id || "";
  const targetProfile = profiles.find((profile) => profile.id === targetId) || null;
  const runningBlocker = targetProfile?.running ? targetProfile : null;
  const partAccount = store.syncAccountPart;
  const partExtensions = store.syncExtensionsPart;
  const accountSyncUnsupported = isAccountSyncBlockedInUi(store.state?.platform, sourceProfile, targetProfile);
  const effectiveAccountPart = partAccount && !accountSyncUnsupported;
  const canSync = Boolean(sourceProfile && targetProfile && sourceProfile.id !== targetProfile.id) && (effectiveAccountPart || partExtensions);
  const googleChoice = effectiveAccountPart && accountSyncSkipsGoogleByDefault(store.state?.platform, sourceProfile, targetProfile);
  const syncingAccount = isBusyAction("account-sync");
  const syncButtonLabel = "同步";
  const syncingLabel = runningBlocker ? "关闭并同步中…" : "同步中…";
  const launchLabel = runningBlocker ? "同步后重新启动并恢复标签页" : "同步后启动目标";

  return `
    <section class="account-sync-panel" data-account-sync aria-busy="${syncingAccount ? "true" : "false"}">
      <div class="section-head">
        <div>
          <h2>Profile 同步</h2>
          <span class="section-subtitle block mt-1 text-muted text-[12px] leading-[1.45]">同步可迁移的 Profile 数据与插件，并按需启动目标 Profile</span>
        </div>
        <button type="button" class="primary agent-browser-cta" data-action="open-agent-browser-setup" ${store.busy ? "disabled" : ""}>
          创建 Agent 浏览器
        </button>
      </div>

      <div class="account-sync-layout grid grid-cols-[minmax(420px,1fr)_minmax(360px,auto)] gap-4 items-end mt-[14px] ${syncingAccount ? "syncing" : ""}">
        <div class="account-sync-fields grid grid-cols-[repeat(2,minmax(210px,1fr))] gap-3 min-w-0">
          <div class="field grid gap-2 my-[18px] compact">
            <span class="picker-label" id="account-sync-source-label">源 Profile</span>
            ${renderAccountSyncPicker("source", profiles, sourceId)}
          </div>
          <div class="field grid gap-2 my-[18px] compact">
            <span class="picker-label" id="account-sync-target-label">目标 Profile</span>
            ${renderAccountSyncPicker("target", profiles, targetId, sourceId)}
          </div>
        </div>

        <div class="account-sync-controls grid gap-2.5 justify-items-end min-w-0">
          <div class="account-sync-options flex items-center justify-end gap-2.5 min-w-0 flex-wrap [row-gap:6px]">
            <label class="check-control self-end">
              <input type="checkbox" data-sync-part-account ${effectiveAccountPart ? "checked" : ""} ${store.busy || accountSyncUnsupported ? "disabled" : ""} />
              <span>Profile 数据</span>
            </label>
            <label class="check-control self-end">
              <input type="checkbox" data-sync-part-extensions ${partExtensions ? "checked" : ""} ${store.busy ? "disabled" : ""} />
              <span>插件</span>
            </label>
            ${
              googleChoice
                ? `<label class="check-control self-end">
              <input type="checkbox" data-sync-include-google ${store.syncIncludeGoogle ? "checked" : ""} ${store.busy ? "disabled" : ""} />
              <span>带上 Google 登录</span>
            </label>`
                : ""
            }
            <label class="check-control account-sync-launch self-end">
              <input type="checkbox" data-launch-synced-profile ${store.launchSyncedProfile ? "checked" : ""} ${store.busy ? "disabled" : ""} />
              <span>${launchLabel}</span>
            </label>
          </div>

          <div class="account-sync-actions flex items-center justify-end gap-2.5 min-w-0 flex-nowrap">
            <button type="button" class="primary ${syncingAccount ? "loading" : ""}" data-action="run-sync" ${store.busy || !canSync ? "disabled" : ""}>
              ${renderButtonLabel(syncingAccount, syncButtonLabel, syncingLabel)}
            </button>

          </div>
        </div>
      </div>

      ${
        accountSyncUnsupported
          ? '<p class="field-note warning">Windows 无法在不同 user-data-dir 之间可靠复制登录态。这里可只同步插件；独立 Agent 浏览器请首次启动后手动登录，并持续复用同一个 Profile。</p>'
          : ""
      }

      ${
        googleChoice
          ? `<p class="field-note${store.syncIncludeGoogle ? " warning" : ""}" data-sync-google-note>${escapeHtml(googleSyncDefault)}${store.syncIncludeGoogle ? "你已勾选“带上 Google 登录”，同步前会再确认一次。" : "需要 Google 时请在目标里单独登录，或勾选“带上 Google 登录”。"}</p>`
          : ""
      }

      ${syncingAccount ? renderAccountSyncLoading(sourceProfile, targetProfile) : ""}
    </section>
  `;
}

export function renderAccountSyncLoading(sourceProfile: PublicProfile | null, targetProfile: PublicProfile | null): string {
  const sourceName = sourceProfile?.name || "源 Profile";
  const targetName = targetProfile?.name || "目标 Profile";
  const cancelRequested = Boolean(store.busyState?.cancelRequested);
  const pausedAccountSync = Boolean(store.busyState?.paused);
  const controls = `<button type="button" class="action-button account-sync-pause ${pausedAccountSync ? "accent" : "cdp"}" data-action="toggle-account-sync-pause" ${cancelRequested ? "disabled" : ""}>${pausedAccountSync ? "继续同步" : "暂停同步"}</button><button type="button" class="action-button warn account-sync-cancel" data-action="cancel-account-sync" ${cancelRequested ? "disabled" : ""}>${renderButtonLabel(cancelRequested, "终止同步", "正在终止…")}</button>`;
  return renderOperationProgress("account-sync", `账号同步：${sourceName} 到 ${targetName}`, controls);
}

export function renderAccountSyncPicker(
  kind: "source" | "target",
  profiles: PublicProfile[],
  selectedProfileId: string,
  excludedProfileId?: string
): string {
  const options = profiles.filter((profile) => profile.id !== excludedProfileId);
  const selectedProfile = profiles.find((profile) => profile.id === selectedProfileId) || null;
  const disabled = store.busy || (kind === "source" ? !profiles.length : profiles.length < 2);
  const expanded = store.accountSyncMenuOpen === kind && options.length > 0 && !disabled;
  const labelId = `account-sync-${kind}-label`;

  return `
    <div class="profile-select ${expanded ? "open" : ""}" data-account-sync-select="${kind}">
      <button
        type="button"
        class="profile-select-trigger"
        data-action="toggle-account-sync-menu"
        data-kind="${kind}"
        aria-haspopup="listbox"
        aria-expanded="${expanded ? "true" : "false"}"
        aria-labelledby="${labelId}"
        ${disabled ? "disabled" : ""}
      >
        <span class="profile-select-trigger-copy">
          <strong>${escapeHtml(selectedProfile?.name || "无可用 Profile")}</strong>
          <span>${selectedProfile ? `${sourceLabel(selectedProfile)} · ${profileStatusLabel(selectedProfile)}` : "先创建 Profile"}</span>
        </span>
        <span class="profile-select-caret" aria-hidden="true"></span>
      </button>
      ${expanded ? renderAccountSyncMenu(kind, options, selectedProfileId, labelId) : ""}
    </div>
  `;
}

export function renderAccountSyncMenu(
  kind: "source" | "target",
  options: PublicProfile[],
  selectedProfileId: string,
  labelId: string
): string {
  return `
    <div class="profile-select-menu" role="listbox" aria-labelledby="${labelId}">
      ${options.map((profile) => renderAccountSyncOption(kind, profile, selectedProfileId)).join("")}
    </div>
  `;
}

export function renderAccountSyncOption(kind: "source" | "target", profile: PublicProfile, selectedProfileId: string): string {
  const selected = profile.id === selectedProfileId;

  return `
    <button
      type="button"
      class="profile-select-option ${selected ? "selected" : ""}"
      data-action="select-account-sync-profile"
      data-kind="${kind}"
      data-id="${escapeHtml(profile.id)}"
      role="option"
      aria-selected="${selected ? "true" : "false"}"
      ${store.busy ? "disabled" : ""}
    >
      <span class="profile-select-option-main">
        <span class="status-dot ${profile.running ? "running" : profile.source === "native" ? "native" : ""}"></span>
        <strong>${escapeHtml(profile.name)}</strong>
        ${profile.isDefault ? '<span class="native-badge">Default</span>' : ""}
      </span>
      <span class="profile-select-option-meta">
        ${sourceLabel(profile)} · ${profileStatusLabel(profile)} · ${formatDate(profile.lastLaunchedAt)}
      </span>
    </button>
  `;
}
