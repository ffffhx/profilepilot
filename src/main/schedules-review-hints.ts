import type { ReviewKind, ReviewReportInfo, ReviewSettings } from "../shared/review";
import { nextScheduleOccurrence, nextUpcomingOccurrence } from "../shared/task-time";
import type { ScheduleCatchUpPolicy, TaskSchedule } from "../shared/tasks";
import { addDays, reviewWindow, wallTime } from "./review/schedule";

export const SCHEDULE_GRACE_WINDOW_MS = 5 * 60_000;
export const SCHEDULE_CATCH_UP_WINDOW_MS = 6 * 60 * 60_000;

export interface ScheduleHints {
  localAt: string;
  timezone: string;
  repeat: TaskSchedule["repeat"];
  catchUpPolicy: ScheduleCatchUpPolicy;
  graceWindowMs: number;
  catchUpWindowMs: number;
  effectiveWindowMs: number;
  missed: boolean;
  missedAt: string | null;
  overdueMs: number;
  wouldCatchUpNow: boolean;
  nextOccurrenceAt: string | null;
  lastRunAt: string | null;
  lastTaskId: string | null;
  hint: string;
}

export interface ReviewWindowHint {
  kind: ReviewKind;
  latestCompletedKey: string | null;
  currentWindow: { key: string; from: string; until: string };
  nextWindow: { key: string; from: string; until: string; localUntil: string };
}

export interface ReviewScheduleHints {
  timezone: string;
  enabled: boolean;
  daily: ReviewWindowHint;
  weekly: ReviewWindowHint;
  catchUpPolicy: "catch_up_on_next_start";
  maxDailyCatchUpDays: 7;
  hint: string;
}

export function isValidIanaTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 100) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function formatLocalDateTime(isoOrMs: string | number, timezone: string): string {
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return String(isoOrMs);
  const safeTz = isValidIanaTimezone(timezone) ? timezone : "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(ms);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")} (${safeTz})`;
}

export function defaultReviewSettings(timezone?: string): ReviewSettings {
  const resolved = timezone && isValidIanaTimezone(timezone)
    ? timezone
    : (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  return {
    enabled: false,
    time: "21:00",
    timezone: resolved,
    weeklyDay: 0,
    sources: { trace: true, profilepilot: true, codex: false, claude: false }
  };
}

export function computeScheduleHints(schedule: TaskSchedule, nowMs = Date.now()): ScheduleHints {
  const catchUpPolicy: ScheduleCatchUpPolicy = schedule.catchUpPolicy === "run_within_window" ? "run_within_window" : "skip";
  const effectiveWindowMs = catchUpPolicy === "run_within_window" ? SCHEDULE_CATCH_UP_WINDOW_MS : SCHEDULE_GRACE_WINDOW_MS;
  const atMs = Date.parse(schedule.at);
  const overdueMs = Number.isFinite(atMs) && atMs < nowMs ? nowMs - atMs : 0;
  const wouldCatchUpNow = schedule.enabled && overdueMs > 0 && overdueMs <= effectiveWindowMs;
  const missed = Boolean(schedule.missedAt) || (schedule.enabled && overdueMs > effectiveWindowMs);

  let nextOccurrenceAt: string | null = null;
  if (Number.isFinite(atMs) && isValidIanaTimezone(schedule.timezone)) {
    try {
      if (schedule.enabled && atMs > nowMs) {
        nextOccurrenceAt = schedule.at;
      } else if (schedule.repeat !== "once") {
        nextOccurrenceAt = schedule.enabled
          ? nextScheduleOccurrence(schedule.at, schedule.timezone, schedule.repeat, nowMs)
          : nextUpcomingOccurrence(schedule.at, schedule.timezone, schedule.repeat, nowMs);
      } else if (!schedule.enabled && atMs <= nowMs) {
        nextOccurrenceAt = nextUpcomingOccurrence(schedule.at, schedule.timezone, "once", nowMs);
      }
    } catch {
      nextOccurrenceAt = null;
    }
  }

  const policyText = catchUpPolicy === "run_within_window"
    ? "错过后 6 小时内唤醒补跑"
    : "错过计划时间（超出 5 分钟宽限）则跳过";
  let hint: string;
  if (!schedule.enabled) {
    hint = `计划已暂停（${policyText}）；重新启用时若原定时间已过，将自动推进至下一个有效时间点。`;
  } else if (wouldCatchUpNow) {
    hint = `计划已到期且仍在${catchUpPolicy === "run_within_window" ? " 6 小时补跑" : " 5 分钟宽限"}窗口内，应用运行时将自动补跑。`;
  } else if (missed) {
    hint = `已错过计划时间（${policyText}）；可重新保存时间或使用 schedule run 立即执行。`;
  } else {
    hint = `仅在本机应用运行时按 ${schedule.timezone} 时区触发（${policyText}）。`;
  }

  return {
    localAt: formatLocalDateTime(schedule.at, schedule.timezone),
    timezone: schedule.timezone,
    repeat: schedule.repeat,
    catchUpPolicy,
    graceWindowMs: SCHEDULE_GRACE_WINDOW_MS,
    catchUpWindowMs: SCHEDULE_CATCH_UP_WINDOW_MS,
    effectiveWindowMs,
    missed,
    missedAt: schedule.missedAt || null,
    overdueMs,
    wouldCatchUpNow,
    nextOccurrenceAt,
    lastRunAt: schedule.lastRunAt || null,
    lastTaskId: schedule.lastTaskId || null,
    hint
  };
}

function nextReviewWindowFor(settings: ReviewSettings, kind: ReviewKind, nowMs: number) {
  const current = reviewWindow(settings, kind, nowMs);
  const currentDay = current.key.slice(current.key.indexOf(":") + 1);
  const step = kind === "weekly" ? 7 : 1;
  let nextDay = addDays(currentDay, step);
  let nextUntil = wallTime(nextDay, settings.time, settings.timezone);
  while (nextUntil <= nowMs) {
    nextDay = addDays(nextDay, step);
    nextUntil = wallTime(nextDay, settings.time, settings.timezone);
  }
  const nextFrom = wallTime(addDays(nextDay, -step), settings.time, settings.timezone);
  return {
    current: {
      key: current.key,
      from: new Date(current.from).toISOString(),
      until: new Date(current.until).toISOString()
    },
    next: {
      key: `${kind}:${nextDay}`,
      from: new Date(nextFrom).toISOString(),
      until: new Date(nextUntil).toISOString(),
      localUntil: formatLocalDateTime(nextUntil, settings.timezone)
    }
  };
}

export function computeReviewHints(
  settings: ReviewSettings,
  reports: readonly ReviewReportInfo[] = [],
  nowMs = Date.now()
): ReviewScheduleHints {
  const safeTz = isValidIanaTimezone(settings.timezone) ? settings.timezone : "UTC";
  const safeSettings: ReviewSettings = { ...settings, timezone: safeTz };
  const dailyWin = nextReviewWindowFor(safeSettings, "daily", nowMs);
  const weeklyWin = nextReviewWindowFor(safeSettings, "weekly", nowMs);
  const latest = (kind: ReviewKind) => reports.find((item) => item.kind === kind && item.status === "complete")?.key || null;
  const weekdayNames = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const hint = settings.enabled
    ? `自动复盘已开启：每日 ${settings.time}（${safeTz}）执行日报，每周${weekdayNames[settings.weeklyDay] || settings.weeklyDay}执行周报；错过后下次启动自动补跑（日报最多合并最近 7 天）。`
    : `自动复盘已关闭；手动运行 review run 仍可使用，已有报告和反馈均保留。`;

  return {
    timezone: safeTz,
    enabled: settings.enabled,
    daily: {
      kind: "daily",
      latestCompletedKey: latest("daily"),
      currentWindow: dailyWin.current,
      nextWindow: dailyWin.next
    },
    weekly: {
      kind: "weekly",
      latestCompletedKey: latest("weekly"),
      currentWindow: weeklyWin.current,
      nextWindow: weeklyWin.next
    },
    catchUpPolicy: "catch_up_on_next_start",
    maxDailyCatchUpDays: 7,
    hint
  };
}
