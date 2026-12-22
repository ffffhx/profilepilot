import type { NativeBrowserState } from "./browser-connection";
import type { NativeProfileListRead, PublicProfile } from "./types";

/**
 * A paired system Chrome profile reported by the extension but absent from the
 * profile list read from disk. It is identified only by its profile id; no
 * path, account or name is invented, and it gets no management actions.
 */
export interface ExtensionOnlyNativeProfile {
  profileId: string;
  dirName: string;
  state: NativeBrowserState;
}

const NATIVE_PROFILE_ID = /^native:[^/\\]{1,100}$/;

function metadataUnavailable(metadata?: NativeProfileListRead | null): boolean {
  return metadata?.status === "permission_denied" || metadata?.status === "read_error" || metadata?.status === "invalid";
}

/**
 * Connected extensions always surface. A disconnected pairing record is only
 * shown while the profile list cannot be read — otherwise it is most likely a
 * stale pairing for a removed profile and is left to the extension settings.
 */
export function extensionOnlyNativeProfiles(
  profiles: Pick<PublicProfile, "id" | "source">[],
  states: NativeBrowserState[] | null | undefined,
  metadata?: NativeProfileListRead | null
): ExtensionOnlyNativeProfile[] {
  const known = new Set(profiles.filter(profile => profile.source === "native").map(profile => profile.id));
  const byId = new Map<string, NativeBrowserState>();
  for (const state of states || []) {
    const id = typeof state?.profileId === "string" ? state.profileId : "";
    const dirName = id.slice("native:".length);
    if (!NATIVE_PROFILE_ID.test(id) || dirName === "." || dirName === ".." || known.has(id)) continue;
    const previous = byId.get(id);
    // Duplicate reports for one profile collapse into one row; a live
    // connection wins over a stale disconnected record.
    if (!previous || (!previous.connected && state.connected)) byId.set(id, state);
  }
  const showDisconnected = metadataUnavailable(metadata);
  return [...byId.entries()]
    .filter(([, state]) => state.connected || showDisconnected)
    .map(([profileId, state]) => ({ profileId, dirName: profileId.slice("native:".length), state }))
    .sort((a, b) => Number(b.state.connected) - Number(a.state.connected) || a.dirName.localeCompare(b.dirName));
}

/** How to let macOS allow reading Chrome's profile list. Optional; never requested automatically. */
export const MAC_FULL_DISK_ACCESS_STEPS = "打开“系统设置 → 隐私与安全性 → 完全磁盘访问权限”，打开 ProfilePilot 的开关（列表中没有时点 + 从“应用程序”添加），然后退出并重新打开 ProfilePilot。这一步是可选的；不授权也能继续使用已连接的扩展。更新 ProfilePilot 后如再次出现此提示，请在该列表中移除 ProfilePilot 再重新添加。";

/**
 * Explains why system profiles may be missing. Returns null when the list was
 * read normally (including an empty list or no Chrome data at all).
 */
export function nativeProfileListReadNotice(
  metadata: NativeProfileListRead | null | undefined,
  platform: string | undefined
): { title: string; message: string } | null {
  if (!metadata || metadata.status === "ok" || metadata.status === "missing") return null;
  const tail = "已连接的浏览器扩展不受影响，下方按实时状态显示，可继续用于 Agent 和 ppilot browser；这些项目暂只读，不提供启动、同步或删除。";
  if (metadata.status === "permission_denied") {
    if (platform === "darwin") {
      return {
        title: "macOS 未允许读取 Chrome 的 Profile 清单",
        message: `系统拒绝了 ProfilePilot 读取 Chrome 配置，因此无法显示系统 Profile 的名称、头像和管理操作。${tail}如需完整列表：${MAC_FULL_DISK_ACCESS_STEPS}`
      };
    }
    return {
      title: "无权读取 Chrome 的 Profile 清单",
      message: `当前用户没有读取 Chrome 配置的权限，因此无法显示系统 Profile 的名称和管理操作。${tail}如需完整列表，请确认 ProfilePilot 与 Chrome 以同一用户运行，再点击刷新。`
    };
  }
  if (metadata.status === "invalid") {
    return {
      title: "Chrome 的 Profile 清单暂时无法识别",
      message: `配置文件内容不完整，可能 Chrome 正在写入。${tail}稍后点击刷新即可重试。`
    };
  }
  return {
    title: "读取 Chrome 的 Profile 清单失败",
    message: `读取时出错${metadata.errorCode ? `（${metadata.errorCode}）` : ""}。${tail}稍后点击刷新重试；仍失败时请重启 Chrome 后再刷新。`
  };
}
