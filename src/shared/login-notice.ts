import type { PublicProfile } from "./types";

// Only describe observed outcomes. Neither a file copy nor a completed command verifies a website session.
const failures = {
  unavailable: "来源资料的扩展未连接或导出不可用",
  disconnected: "来源资料的扩展未连接",
  export_failed: "来源资料的扩展导出失败",
  empty: "扩展没有返回可用的登录数据",
  staging_failed: "暂存登录数据失败",
  apply_failed: "目标浏览器未能应用登录数据"
};

export type LoginNotice =
  | { status: "not_transferred"; reason: keyof typeof failures; message: string }
  | { status: "pending" | "unverified"; message: string };

export function needsLoginNotice(
  platform: NodeJS.Platform,
  source: Pick<PublicProfile, "source" | "browserKind">,
  target: Pick<PublicProfile, "source">
): boolean {
  return platform === "darwin" && source.source === "native" &&
    (source.browserKind ?? "chrome") === "chrome" && target.source === "isolated";
}

export function loginFailure(reason: keyof typeof failures): LoginNotice {
  return {
    status: "not_transferred", reason,
    message: `登录没有带过去：${failures[reason]}。请在目标浏览器重新登录，或打开对应的 Chrome 资料，确认扩展连接后重新同步。`
  };
}

export function loginProgress(applied: boolean): LoginNotice {
  return applied
    ? { status: "unverified", message: "登录数据已处理，尚未验证网站登录状态。请在目标网站确认。" }
    : { status: "pending", message: "仅确认登录数据已暂存，尚未确认目标浏览器已应用。请在目标网站确认。" };
}

export function loginSummary(notices: (LoginNotice | undefined)[]): string {
  return [...new Set(notices.flatMap(notice => notice ? [notice.message] : []))].join(" ");
}
