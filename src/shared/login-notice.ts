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

// Copies leave the Google session behind: a copy that shares it can get the source signed out.
// This is inferred from Chromium source and a fake-data experiment, never checked with a real account.
const googleSkipped = {
  clone: "Google 账号的登录没有带过去：克隆不带 Google 登录，以免来源资料的 Google 被登出。需要时请在副本里单独登录 Google。",
  sync: "Google 账号的登录没有带过去：同步默认不带 Google 登录，带过去可能让来源资料的 Google 被登出。需要时请在目标里单独登录 Google；确实要带，请明确选择带上 Google 登录后重新同步。"
};
const googleIncluded = "已按你的选择带上 Google 账号的登录；来源资料的 Google 可能因此被登出，被登出时请在来源资料里重新登录。";

// One wording for the sync panel, the confirm dialog and CLI help.
export const googleSyncDefault = "同步默认不带 Google 账号的登录：带过去可能让来源资料的 Google 被登出（按 Chrome 源码和假数据实验推断，没有用真实账号验证过）。其他网站照旧同步。";
export const googleSyncOptIn = "带上 Google 登录可能让来源资料的 Google 被登出（按 Chrome 源码和假数据实验推断，没有用真实账号验证过）。";

// Hosts that hold the Google account web session: google.com, Google country domains and youtube.com.
const GOOGLE_LOGIN_COOKIE_HOST = /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|youtube\.com)$/;

// Host-only cookies carry no domain, only the url they were read from.
export function isGoogleLoginCookie(cookie: { domain?: string; url?: string }): boolean {
  let host = String(cookie.domain || "").trim();
  if (!host && cookie.url) {
    try {
      host = new URL(cookie.url).hostname;
    } catch {
      host = "";
    }
  }
  return GOOGLE_LOGIN_COOKIE_HOST.test(host.toLowerCase().replace(/^\.+/, ""));
}

export type LoginNotice = (
  | { status: "not_transferred"; reason: keyof typeof failures; message: string }
  | { status: "pending" | "unverified"; message: string }
) & { googleSkipped?: true; googleIncluded?: true };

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

// Call only when Google cookies were actually left out of an export.
export function googleLoginSkipped(notice: LoginNotice, origin: keyof typeof googleSkipped = "clone"): LoginNotice {
  if (notice.status !== "not_transferred") {
    return { ...notice, googleSkipped: true, message: `${notice.message} ${googleSkipped[origin]}` };
  }
  // Nothing but Google was exported, so "the extension returned nothing" would be untrue.
  return notice.reason === "empty" ? { ...notice, googleSkipped: true, message: googleSkipped[origin] } : notice;
}

// Call only when the user asked for Google and Google cookies were in the export.
export function googleLoginIncluded(notice: LoginNotice): LoginNotice {
  return notice.status === "not_transferred"
    ? notice
    : { ...notice, googleIncluded: true, message: `${notice.message} ${googleIncluded}` };
}

export function loginSummary(notices: (LoginNotice | undefined)[]): string {
  return [...new Set(notices.flatMap(notice => notice ? [notice.message] : []))].join(" ");
}
