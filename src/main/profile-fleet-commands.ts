import { loginSummary } from "../shared/login-notice";
import type {
  AccountSyncDiffResult,
  AppState,
  CdpClientInfo,
  ExternalChromeInstance
} from "../shared/types";
import { ProfileManagerError } from "./profile-manager-error";
import type { ProfileAdvancedManagementCommand } from "./profile-advanced-protocol";
import {
  assertCliManageable,
  resolveProfile,
  toManagementProfile,
  type ProfileManagementContext
} from "./profile-management-commands";

export type ProfileFleetManagementCommand = Extract<
  ProfileAdvancedManagementCommand,
  | { action: "profile.external.list" }
  | { action: "profile.external.focus" }
  | { action: "profile.external.close" }
  | { action: "profile.cdp.clients" }
  | { action: "profile.cdp.disconnect" }
  | { action: "profile.takeover" }
  | { action: "profile.resume" }
  | { action: "profile.takeover_history" }
  | { action: "profile.sync_diff" }
  | { action: "profile.clones.list" }
  | { action: "profile.clones.refresh" }
  | { action: "profile.clones.reset" }
  | { action: "profile.clones.recycle" }
  | { action: "profile.clones.launch" }
>;

export async function executeProfileFleetCommand(
  command: ProfileFleetManagementCommand,
  options: ProfileManagementContext
): Promise<unknown> {
  const manager = options.profileManager;

  switch (command.action) {
    case "profile.external.list": {
      const state = await manager.getState();
      const instances = (state.externalInstances ?? []).map(formatExternalInstance);
      return { count: instances.length, external_instances: instances };
    }

    case "profile.external.focus": {
      const userDataDir = requiredNonEmpty(command.userDataDir, "请提供外部实例的 userDataDir。", "EXTERNAL_INSTANCE_DIR_REQUIRED");
      if (!manager.focusExternalInstance) {
        throw unavailable("EXTERNAL_INSTANCE_UNAVAILABLE", "当前 Profile 管理服务不支持外部实例操作。");
      }
      await manager.focusExternalInstance(userDataDir);
      return { focused: true, user_data_dir: userDataDir };
    }

    case "profile.external.close": {
      const userDataDir = requiredNonEmpty(command.userDataDir, "请提供外部实例的 userDataDir。", "EXTERNAL_INSTANCE_DIR_REQUIRED");
      const state = await manager.getState();
      const matched = (state.externalInstances ?? []).find((item) => item.userDataDir === userDataDir);
      if (command.dryRun === true) {
        if (!matched) {
          throw new ProfileManagerError("这个外部实例已不在运行。", "EXTERNAL_INSTANCE_NOT_RUNNING");
        }
        return { dry_run: true, changed: false, instance: formatExternalInstance(matched) };
      }
      if (command.confirmed !== true) {
        throw new ProfileManagerError(
          `关闭外部 Chrome 实例（${userDataDir}）需要显式确认。请重新执行并添加 --yes，或先使用 --dry-run 预览。`,
          "EXTERNAL_INSTANCE_CLOSE_CONFIRMATION_REQUIRED"
        );
      }
      if (!manager.closeExternalInstance) {
        throw unavailable("EXTERNAL_INSTANCE_UNAVAILABLE", "当前 Profile 管理服务不支持外部实例关闭。");
      }
      await manager.closeExternalInstance(userDataDir);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: true,
        closed: true,
        user_data_dir: userDataDir,
        ...(matched ? { instance: formatExternalInstance(matched) } : {})
      };
    }

    case "profile.cdp.clients": {
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      const clients = (profile.cdpClients ?? []).map(formatCdpClient);
      return { profile: toManagementProfile(profile), count: clients.length, clients };
    }

    case "profile.cdp.disconnect": {
      const pid = parsePositivePid(command.pid);
      const state = await manager.getState();
      const profile = resolveProfile(state, command.selector);
      const client = (profile.cdpClients ?? []).find((item) => item.pid === pid);
      if (command.dryRun === true) {
        if (!client) {
          throw new ProfileManagerError("这个驱动连接已经不在了。", "CDP_CLIENT_NOT_CONNECTED");
        }
        return { dry_run: true, changed: false, profile: toManagementProfile(profile), client: formatCdpClient(client) };
      }
      if (command.confirmed !== true) {
        throw new ProfileManagerError(
          `断开 Profile“${profile.name}”上的 CDP 客户端（PID ${pid}）需要显式确认。请重新执行并添加 --yes，或先使用 --dry-run 预览。`,
          "CDP_CLIENT_DISCONNECT_CONFIRMATION_REQUIRED"
        );
      }
      if (!manager.disconnectCdpClient) {
        throw unavailable("DISCONNECT_CDP_UNAVAILABLE", "当前 Profile 管理服务不支持断开 CDP 客户端。");
      }
      await manager.disconnectCdpClient(profile.id, pid);
      const after = await manager.getState();
      options.onMutation?.();
      return {
        dry_run: false,
        changed: true,
        disconnected_pid: pid,
        ...(client ? { client: formatCdpClient(client) } : {}),
        profile: toManagementProfile(resolveProfile(after, profile.id))
      };
    }

    case "profile.takeover": {
      const state = await manager.getState();
      const targetId = resolveTakeoverSelectorId(state, command.selector);
      const matchedProfile = state.profiles.find((p) => p.id === targetId);
      if (command.dryRun === true) {
        const clients = (matchedProfile?.cdpClients ?? [])
          .filter((client) => !command.session || client.session === command.session)
          .filter((client) => !command.pids?.length || command.pids.includes(client.pid));
        return {
          dry_run: true,
          changed: false,
          profile_id: targetId,
          profile_name: matchedProfile?.name ?? targetId,
          session: command.session ?? null,
          reason: command.reason ?? "user_takeover",
          target_count: clients.length,
          clients: clients.map(formatCdpClient)
        };
      }
      if (!manager.takeoverAgentConnections) {
        throw unavailable("TAKEOVER_UNAVAILABLE", "当前 Profile 管理服务不支持接管 Agent 连接。");
      }
      const req = {
        ...(command.session ? { session: command.session } : {}),
        ...(command.pids?.length ? { pids: command.pids } : {}),
        ...(command.reason ? { reason: command.reason } : {})
      };
      const result = await manager.takeoverAgentConnections(targetId, Object.keys(req).length ? req : undefined);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: result.successCount > 0,
        profile_id: result.profileId,
        profile_name: result.profileName,
        session: result.session ?? null,
        target_count: result.targetCount,
        success_count: result.successCount,
        failure_count: result.failureCount,
        all_stopped: result.allStopped,
        takeovers: result.takeovers,
        failures: result.failures
      };
    }

    case "profile.resume": {
      const state = await manager.getState();
      const targetId = resolveTakeoverSelectorId(state, command.selector);
      if (!manager.resumeAgentConnections) {
        throw unavailable("RESUME_UNAVAILABLE", "当前 Profile 管理服务不支持交还 Agent 连接。");
      }
      const filter = {
        ...(command.session ? { session: command.session } : {}),
        ...(command.pids?.length ? { pids: command.pids } : {})
      };
      const result = await manager.resumeAgentConnections(targetId, Object.keys(filter).length ? filter : undefined);
      const after = await manager.getState();
      const afterProfile = after.profiles.find((p) => p.id === targetId);
      options.onMutation?.();
      return {
        changed: result.successCount > 0,
        profile_id: targetId,
        profile_name: afterProfile?.name ?? targetId,
        session: command.session ?? null,
        target_count: result.targetCount,
        success_count: result.successCount,
        failure_count: result.failures.length,
        all_resumed: result.targetCount > 0 && result.successCount === result.targetCount && result.failures.length === 0,
        failures: result.failures
      };
    }

    case "profile.takeover_history": {
      if (!manager.getTakeoverHistory) {
        throw unavailable("TAKEOVER_HISTORY_UNAVAILABLE", "当前 Profile 管理服务不支持接管历史查询。");
      }
      let history = await manager.getTakeoverHistory();
      let filterProfileId: string | null = null;
      if (command.selector) {
        const state = await manager.getState();
        filterProfileId = resolveTakeoverSelectorId(state, command.selector);
        history = history.filter((event) => event.profileId === filterProfileId);
      }
      const total = history.length;
      if (command.limit !== undefined) {
        const limit = Math.floor(Number(command.limit));
        if (!Number.isInteger(limit) || limit < 1) {
          throw new ProfileManagerError("--limit 必须是大于等于 1 的整数。", "INVALID_LIMIT");
        }
        history = history.slice(0, limit);
      }
      return {
        total,
        count: history.length,
        ...(filterProfileId ? { filter_profile_id: filterProfileId } : {}),
        history
      };
    }

    case "profile.sync_diff": {
      const state = await manager.getState();
      const source = resolveProfile(state, command.source);
      const target = resolveProfile(state, command.target);
      if (source.id === target.id) {
        throw new ProfileManagerError("请选择两个不同的 Profile 进行账号同步对比。", "INVALID_ACCOUNT_SYNC_PROFILES");
      }
      assertCliManageable(target);
      if (!manager.inspectAccountSyncDiff) {
        throw unavailable("SYNC_DIFF_UNAVAILABLE", "当前 Profile 管理服务不支持账号同步差异预览。");
      }
      const onlyChanged = command.onlyChanged !== false;
      const diff = await manager.inspectAccountSyncDiff({
        sourceProfileId: source.id,
        targetProfileId: target.id,
        launchTarget: false,
        onlyChanged
      });
      return {
        source_profile: toManagementProfile(source),
        target_profile: toManagementProfile(target),
        only_changed: onlyChanged,
        diff: formatSyncDiff(diff)
      };
    }

    case "profile.clones.list": {
      const state = await manager.getState();
      const sourceId = command.source ? resolveProfile(state, command.source).id : null;
      const clones = state.profiles.filter(
        (profile) => profile.source === "isolated" && Boolean(profile.clonedFromProfileId) && (!sourceId || profile.clonedFromProfileId === sourceId)
      );
      return {
        ...(sourceId ? { source_profile_id: sourceId } : {}),
        count: clones.length,
        clones: clones.map((profile) => toManagementProfile(profile))
      };
    }

    case "profile.clones.refresh": {
      const state = await manager.getState();
      const source = resolveProfile(state, command.source);
      const clones = state.profiles.filter((p) => p.source === "isolated" && p.clonedFromProfileId === source.id);
      if (command.dryRun === true) {
        if (!clones.length) {
          throw new ProfileManagerError("这个源 Profile 还没有任何副本。", "NO_CLONES");
        }
        return { dry_run: true, changed: false, source_profile: toManagementProfile(source), planned_count: clones.length, clones: clones.map((p) => toManagementProfile(p)) };
      }
      if (!manager.refreshClones) {
        throw unavailable("CLONES_REFRESH_UNAVAILABLE", "当前 Profile 管理服务不支持批量刷新副本。");
      }
      const result = await manager.refreshClones(source.id);
      const loginMessage = loginSummary(result.refreshed.map(item => item.loginNotice));
      options.onMutation?.();
      return {
        dry_run: false,
        changed: result.refreshedCount > 0,
        source_profile_id: result.sourceProfileId,
        refreshed_count: result.refreshedCount,
        skipped_count: result.skippedCount,
        ...(loginMessage && { login_message: loginMessage }),
        refreshed: result.refreshed.map((item) => ({ profile_id: item.profileId, name: item.name, copied_count: item.copiedCount,
          ...(item.loginNotice && { login_notice: item.loginNotice }) }))
      };
    }

    case "profile.clones.reset": {
      const state = await manager.getState();
      const clone = resolveProfile(state, command.selector);
      assertCliManageable(clone);
      if (!clone.clonedFromProfileId) {
        throw new ProfileManagerError("这个 Profile 不是副本，没有可重置回去的源。", "NOT_A_CLONE");
      }
      const source = state.profiles.find((p) => p.id === clone.clonedFromProfileId);
      if (!source) {
        throw new ProfileManagerError("没有找到副本的源 Profile。", "PROFILE_NOT_FOUND");
      }
      if (command.dryRun === true) {
        const diff = manager.inspectAccountSyncDiff
          ? await manager.inspectAccountSyncDiff({ sourceProfileId: source.id, targetProfileId: clone.id, launchTarget: false, onlyChanged: false }).catch(() => null)
          : null;
        return {
          dry_run: true,
          changed: false,
          source_profile: toManagementProfile(source),
          target_profile: toManagementProfile(clone),
          ...(diff ? { diff: formatSyncDiff(diff) } : {})
        };
      }
      if (command.confirmed !== true) {
        throw new ProfileManagerError(
          `重置副本“${clone.name}”会使用源 Profile“${source.name}”的数据全量覆盖。请重新执行并添加 --yes，或先使用 --dry-run 预览。`,
          "CLONE_RESET_CONFIRMATION_REQUIRED"
        );
      }
      if (!manager.resetClone) {
        throw unavailable("CLONE_RESET_UNAVAILABLE", "当前 Profile 管理服务不支持重置副本。");
      }
      const result = await manager.resetClone(clone.id);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: result.copiedItems.length > 0,
        ...(result.loginNotice && { login_notice: result.loginNotice, login_message: result.loginNotice.message }),
        source_profile_id: result.sourceProfileId,
        target_profile_id: result.targetProfileId,
        copied_count: result.copiedItems.length,
        skipped_count: result.skippedItems.length,
        copied_items: result.copiedItems.map((item) => ({ label: item.label, relative_path: item.relativePath })),
        skipped_items: result.skippedItems.map((item) => ({ label: item.label, relative_path: item.relativePath, reason: item.reason }))
      };
    }

    case "profile.clones.recycle": {
      const days = Math.floor(Number(command.days));
      if (!Number.isInteger(days) || days < 0) {
        throw new ProfileManagerError("天数必须是大于等于 0 的整数。", "INVALID_RECYCLE_DAYS");
      }
      if (command.dryRun === true) {
        const state = await manager.getState();
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        const candidates = state.profiles.filter((profile) => {
          if (profile.source !== "isolated" || !profile.clonedFromProfileId || profile.running) return false;
          const reference = Date.parse(profile.lastLaunchedAt || profile.createdAt || "");
          return Number.isFinite(reference) && reference <= cutoff;
        });
        return { dry_run: true, changed: false, days, candidate_count: candidates.length, candidates: candidates.map((p) => toManagementProfile(p)) };
      }
      if (command.confirmed !== true) {
        throw new ProfileManagerError(
          `回收 ${days} 天未使用的闲置副本会删除匹配的副本 Profile。请重新执行并添加 --yes，或先使用 --dry-run 预览。`,
          "CLONE_RECYCLE_CONFIRMATION_REQUIRED"
        );
      }
      if (!manager.recycleIdleClones) {
        throw unavailable("CLONE_RECYCLE_UNAVAILABLE", "当前 Profile 管理服务不支持回收闲置副本。");
      }
      const result = await manager.recycleIdleClones(days);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: result.deleted.length > 0,
        days: result.days,
        deleted_count: result.deleted.length,
        deleted: result.deleted.map((item) => ({ profile_id: item.profileId, name: item.name }))
      };
    }

    case "profile.clones.launch": {
      const state = await manager.getState();
      const source = resolveProfile(state, command.source);
      const idleClones = state.profiles.filter(
        (profile) => profile.source === "isolated" && profile.clonedFromProfileId === source.id && !profile.running
      );
      if (command.dryRun === true) {
        if (!idleClones.length) {
          throw new ProfileManagerError("没有可启动的空闲副本。", "NO_IDLE_CLONES");
        }
        return { dry_run: true, changed: false, source_profile: toManagementProfile(source), planned_count: idleClones.length, clones: idleClones.map((p) => toManagementProfile(p)) };
      }
      if (!manager.launchClones) {
        throw unavailable("CLONES_LAUNCH_UNAVAILABLE", "当前 Profile 管理服务不支持批量启动副本。");
      }
      const result = await manager.launchClones(source.id);
      options.onMutation?.();
      return {
        dry_run: false,
        changed: result.launched.length > 0,
        source_profile_id: result.sourceProfileId,
        launched_count: result.launched.length,
        failed_count: result.failed.length,
        launched: result.launched.map((item) => ({ profile_id: item.profileId, name: item.name, port: item.port })),
        failed: result.failed.map((item) => ({ profile_id: item.profileId, name: item.name, reason: item.reason }))
      };
    }
  }
}

function formatExternalInstance(instance: ExternalChromeInstance): Record<string, unknown> {
  return {
    user_data_dir: instance.userDataDir,
    label: instance.label,
    browser: instance.browser,
    pid: instance.pid,
    started_at: instance.startedAt,
    cdp_port: instance.cdpPort,
    cdp_url: instance.cdpUrl,
    headless: instance.headless,
    cdp_client_count: instance.cdpClients?.length ?? 0
  };
}

function formatCdpClient(client: CdpClientInfo): Record<string, unknown> {
  return {
    pid: client.pid,
    label: client.label,
    driver_kind: client.driverKind ?? null,
    duplicate_pids: client.duplicatePids ?? [],
    agent: client.agent ?? null,
    project: client.project ?? null,
    branch: client.branch ?? null,
    title: client.title ?? null,
    session: client.session ?? null,
    canonical_session_id: client.canonicalSessionId ?? null,
    last_active: client.lastActive ?? null,
    note: client.note ?? null
  };
}

function formatSyncDiff(diff: AccountSyncDiffResult): Record<string, unknown> {
  return {
    summary: {
      changed_count: diff.summary.changedCount,
      same_count: diff.summary.sameCount,
      source_missing_count: diff.summary.sourceMissingCount,
      target_missing_count: diff.summary.targetMissingCount,
      syncable_count: diff.summary.syncableCount
    },
    items: diff.items.map((item) => ({
      label: item.label,
      relative_path: item.relativePath,
      status: item.status,
      reason: item.reason
    }))
  };
}

function resolveTakeoverSelectorId(state: AppState, selector: string): string {
  const trimmed = String(selector || "").trim();
  if (trimmed.startsWith("external:") || trimmed.startsWith("local-app:")) return trimmed;
  return resolveProfile(state, trimmed).id;
}

function parsePositivePid(value: unknown): number {
  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new ProfileManagerError("PID 必须是正整数。", "INVALID_PID");
  }
  return pid;
}

function requiredNonEmpty(value: unknown, message: string, code: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) throw new ProfileManagerError(message, code);
  return trimmed;
}

function unavailable(code: string, message: string): ProfileManagerError {
  return new ProfileManagerError(`${message}请更新并重启 ProfilePilot。`, code);
}
