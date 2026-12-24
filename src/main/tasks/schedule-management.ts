import { z } from "zod";
import { DEVICE_ONLY_PROFILE_ID, isDeviceOnlyProfile, type BrowserTask, type CreateTaskInput, type TaskSchedule } from "../../shared/tasks";
import { nextUpcomingOccurrence, zonedLocalToIso } from "../../shared/task-time";
import { ProfileManagerError } from "../profile-manager-error";
import {
  SCHEDULE_CATCH_UP_WINDOW_MS,
  SCHEDULE_GRACE_WINDOW_MS,
  computeScheduleHints,
  isValidIanaTimezone
} from "../schedules-review-hints";
import type { ManagementTask, ManagementTaskSummary } from "../profilepilot-management-protocol";
import type { TaskService } from "./service";
import { createTaskSchema } from "./store";

const uuid = z.string().uuid();
const repeatSchema = z.enum(["once", "daily", "weekdays", "weekly"]);
const catchUpSchema = z.enum(["skip", "run_within_window"]);
const scheduleAtSchema = z.string().trim().min(1).max(64).refine(
  (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value) || z.string().datetime({ offset: true }).safeParse(value).success,
  "执行时间必须为 ISO 8601 时间或 YYYY-MM-DDTHH:MM 本地时间。"
);

const taskInputBodySchema = createTaskSchema.omit({ profileId: true }).extend({
  materialIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  attachmentIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  limits: createTaskSchema.shape.limits.removeDefault().strict().optional(),
  grant: createTaskSchema.shape.grant.unwrap().strict().optional()
}).strict();

const scheduleTaskPatchSchema = taskInputBodySchema.extend({
  profileId: z.string().trim().min(1).max(200).optional()
}).partial().strict();

const scheduleSavePayloadSchema = z.object({
  id: uuid.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  profile: z.string().trim().min(1).max(200).optional(),
  task: scheduleTaskPatchSchema.optional(),
  at: scheduleAtSchema.optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  repeat: repeatSchema.optional(),
  catchUpPolicy: catchUpSchema.optional(),
  enabled: z.boolean().optional(),
  dryRun: z.boolean().optional()
}).strict();

const scheduleSaveFields = {
  input: scheduleSavePayloadSchema.optional(),
  id: uuid.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  profile: z.string().trim().min(1).max(200).optional(),
  task: scheduleTaskPatchSchema.optional(),
  at: scheduleAtSchema.optional(),
  timezone: z.string().trim().min(1).max(100).optional(),
  repeat: repeatSchema.optional(),
  catchUpPolicy: catchUpSchema.optional(),
  enabled: z.boolean().optional(),
  dryRun: z.boolean().optional()
};

const scheduleCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("schedule.list"), enabled: z.boolean().optional(), missed: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.schedule.list"), enabled: z.boolean().optional(), missed: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("schedule.get"), id: uuid }).strict(),
  z.object({ action: z.literal("task.schedule.get"), id: uuid }).strict(),
  z.object({ action: z.literal("schedule.save"), ...scheduleSaveFields }).strict(),
  z.object({ action: z.literal("task.schedule.save"), ...scheduleSaveFields }).strict(),
  z.object({ action: z.literal("schedule.set_enabled"), id: uuid, enabled: z.boolean(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.schedule.set_enabled"), id: uuid, enabled: z.boolean(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("schedule.run"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.schedule.run"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("schedule.delete"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.schedule.delete"), id: uuid, dryRun: z.boolean().optional() }).strict()
]);

export type ScheduleManagementCommand = z.infer<typeof scheduleCommandSchema>;

export function isScheduleManagementAction(action: unknown): boolean {
  return typeof action === "string" && (action.startsWith("schedule.") || action.startsWith("task.schedule."));
}

export function parseScheduleManagementCommand(input: unknown): ScheduleManagementCommand {
  try {
    const parsed = scheduleCommandSchema.parse(input);
    if (parsed.action === "schedule.save" || parsed.action === "task.schedule.save") {
      const { action, input: nested, dryRun, ...flat } = parsed;
      const flatKeys = Object.entries(flat).filter(([, value]) => value !== undefined);
      if (nested && flatKeys.length > 0) throw new Error("ambiguous schedule payload");
      const merged = scheduleSavePayloadSchema.parse({
        ...(nested ?? flat),
        ...(dryRun !== undefined ? { dryRun } : {})
      });
      if (!merged.id && (!merged.name || !merged.task?.prompt || !merged.at || !merged.timezone)) {
        throw new Error("missing required create fields");
      }
      return { action, input: merged, ...(merged.dryRun ? { dryRun: true } : {}) };
    }
    return parsed;
  } catch {
    throw new ProfileManagerError("定时任务命令参数无效，请检查 ID、时区、时间格式及参数名称。", "TASK_COMMAND_INVALID");
  }
}

function resolveScheduleAtIso(rawAt: string, timezone: string): string {
  if (!isValidIanaTimezone(timezone)) {
    throw new ProfileManagerError(`无效的 IANA 时区：${timezone}`, "SCHEDULE_INVALID_TIMEZONE");
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(rawAt)) {
    return zonedLocalToIso(rawAt, timezone);
  }
  const parsed = Date.parse(rawAt);
  if (!Number.isFinite(parsed)) {
    throw new ProfileManagerError(`无效的执行时间：${rawAt}`, "SCHEDULE_INVALID_TIME");
  }
  return new Date(parsed).toISOString();
}

function findScheduleOrThrow(service: TaskService, id: string): TaskSchedule {
  const found = service.store.data.schedules.find((entry) => entry.id === id);
  if (!found) throw new ProfileManagerError("定时任务不存在。", "SCHEDULE_NOT_FOUND");
  return found;
}

export async function executeScheduleManagementCommand(
  command: ScheduleManagementCommand,
  service: TaskService,
  resolveProfileId: (selector: string) => Promise<string>,
  formatTask: {
    toSummary(task: BrowserTask, running: boolean): ManagementTaskSummary;
    toTask(task: BrowserTask, running: boolean): ManagementTask;
  }
): Promise<unknown> {
  const nowMs = service.dependencies.clock?.() ?? Date.now();
  const action = command.action.startsWith("task.") ? command.action.slice(5) : command.action;

  if (action === "schedule.list") {
    const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.list" | "task.schedule.list" }>;
    const allItems = service.store.data.schedules.map((entry) => {
      const schedule = structuredClone(entry);
      return { schedule, hints: computeScheduleHints(schedule, nowMs) };
    });
    const filtered = allItems.filter(({ schedule, hints }) => {
      if (cmd.enabled !== undefined && schedule.enabled !== cmd.enabled) return false;
      if (cmd.missed !== undefined && hints.missed !== cmd.missed) return false;
      return true;
    });
    return {
      schedules: filtered.map((item) => item.schedule),
      items: filtered,
      summary: {
        total: allItems.length,
        enabled: allItems.filter((item) => item.schedule.enabled).length,
        disabled: allItems.filter((item) => !item.schedule.enabled).length,
        missed: allItems.filter((item) => item.hints.missed).length
      },
      policy: { graceWindowMs: SCHEDULE_GRACE_WINDOW_MS, catchUpWindowMs: SCHEDULE_CATCH_UP_WINDOW_MS }
    };
  }

  if (action === "schedule.get") {
    const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.get" | "task.schedule.get" }>;
    const schedule = structuredClone(findScheduleOrThrow(service, cmd.id));
    const lastTaskRecord = schedule.lastTaskId
      ? service.store.data.tasks.find((item) => item.id === schedule.lastTaskId)
      : undefined;
    return {
      schedule,
      hints: computeScheduleHints(schedule, nowMs),
      ...(lastTaskRecord ? { lastTask: formatTask.toSummary(lastTaskRecord, service.runs.has(lastTaskRecord.id)) } : {})
    };
  }

  if (action === "schedule.save") {
    const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.save" | "task.schedule.save" }>;
    const payload = cmd.input!;
    const dryRun = Boolean(cmd.dryRun ?? payload.dryRun);
    const previous = payload.id ? findScheduleOrThrow(service, payload.id) : undefined;
    const timezone = payload.timezone ?? previous?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    if (!isValidIanaTimezone(timezone)) {
      throw new ProfileManagerError(`无效的 IANA 时区：${timezone}`, "SCHEDULE_INVALID_TIMEZONE");
    }
    const resolvedAt = payload.at !== undefined ? resolveScheduleAtIso(payload.at, timezone) : previous?.at;
    if (!resolvedAt) throw new ProfileManagerError("新建定时任务必须指定执行时间。", "SCHEDULE_INVALID_TIME");

    const selector = payload.profile ?? payload.task?.profileId ?? previous?.task.profileId ?? DEVICE_ONLY_PROFILE_ID;
    const profileId = isDeviceOnlyProfile(selector) ? DEVICE_ONLY_PROFILE_ID : await resolveProfileId(selector);
    const mergedTaskInput: CreateTaskInput = createTaskSchema.parse({
      ...(previous?.task ? structuredClone(previous.task) : {}),
      ...(payload.task || {}),
      profileId
    });
    const nextRepeat = payload.repeat ?? previous?.repeat ?? "once";
    const nextEnabled = payload.enabled ?? previous?.enabled ?? true;
    const nextName = payload.name ?? previous?.name;
    if (!nextName) throw new ProfileManagerError("新建定时任务必须指定名称。", "TASK_COMMAND_INVALID");
    const nextCatchUp = payload.catchUpPolicy ?? previous?.catchUpPolicy;

    const saveInput = {
      ...(previous ? { id: previous.id } : {}),
      name: nextName,
      task: mergedTaskInput,
      at: resolvedAt,
      timezone,
      repeat: nextRepeat,
      ...(nextCatchUp !== undefined ? { catchUpPolicy: nextCatchUp } : {}),
      enabled: nextEnabled
    };

    if (dryRun) {
      let effectiveAt = resolvedAt;
      let advancedAt = false;
      if (nextEnabled && Date.parse(effectiveAt) <= nowMs) {
        if (previous) {
          effectiveAt = nextUpcomingOccurrence(effectiveAt, timezone, nextRepeat, nowMs);
          advancedAt = true;
        } else {
          throw new ProfileManagerError("请选择未来的执行时间。", "SCHEDULE_PAST_TIME");
        }
      }
      const preview: TaskSchedule = {
        ...previous,
        ...saveInput,
        id: previous?.id || "00000000-0000-0000-0000-000000000000",
        at: effectiveAt,
        missedAt: previous?.at === effectiveAt && !nextEnabled ? previous.missedAt : undefined
      };
      return { dryRun: true, created: !previous, advancedAt, schedule: preview, hints: computeScheduleHints(preview, nowMs) };
    }

    const saved = service.saveSchedule(saveInput, nowMs);
    return { created: !previous, schedule: structuredClone(saved), hints: computeScheduleHints(saved, nowMs) };
  }

  if (action === "schedule.set_enabled") {
    const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.set_enabled" | "task.schedule.set_enabled" }>;
    const previous = findScheduleOrThrow(service, cmd.id);
    const changed = previous.enabled !== cmd.enabled;
    if (cmd.dryRun) {
      let effectiveAt = previous.at;
      let advancedAt = false;
      if (cmd.enabled && Date.parse(effectiveAt) <= nowMs) {
        effectiveAt = nextUpcomingOccurrence(effectiveAt, previous.timezone, previous.repeat, nowMs);
        advancedAt = true;
      }
      const preview: TaskSchedule = {
        ...structuredClone(previous),
        enabled: cmd.enabled,
        at: effectiveAt,
        missedAt: previous.at === effectiveAt && !cmd.enabled ? previous.missedAt : undefined
      };
      return { dryRun: true, changed, advancedAt, schedule: preview, hints: computeScheduleHints(preview, nowMs) };
    }
    const saved = service.saveSchedule({ ...structuredClone(previous), enabled: cmd.enabled }, nowMs);
    return { changed, advancedAt: saved.at !== previous.at, schedule: structuredClone(saved), hints: computeScheduleHints(saved, nowMs) };
  }

  if (action === "schedule.run") {
    const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.run" | "task.schedule.run" }>;
    const existing = findScheduleOrThrow(service, cmd.id);
    if (cmd.dryRun) {
      const schedule = structuredClone(existing);
      return {
        dryRun: true,
        schedule,
        hints: computeScheduleHints(schedule, nowMs),
        wouldCreateTask: {
          profileId: schedule.task.profileId || DEVICE_ONLY_PROFILE_ID,
          prompt: schedule.task.prompt,
          ...(schedule.task.limits ? { limits: schedule.task.limits } : {}),
          ...(schedule.task.mode ? { mode: schedule.task.mode } : {}),
          ...(schedule.task.model ? { model: schedule.task.model } : {})
        }
      };
    }
    const { schedule, task } = await service.runScheduleNow(cmd.id);
    return { schedule, task: formatTask.toTask(task, service.runs.has(task.id)), hints: computeScheduleHints(schedule, nowMs) };
  }

  const cmd = command as Extract<ScheduleManagementCommand, { action: "schedule.delete" | "task.schedule.delete" }>;
  const existing = service.store.data.schedules.find((entry) => entry.id === cmd.id);
  if (cmd.dryRun) {
    if (!existing) throw new ProfileManagerError("定时任务不存在。", "SCHEDULE_NOT_FOUND");
    const schedule = structuredClone(existing);
    return { dryRun: true, deleted: false, id: cmd.id, schedule, hints: computeScheduleHints(schedule, nowMs) };
  }
  service.deleteSchedule(cmd.id);
  return { deleted: true, existed: Boolean(existing), id: cmd.id, ...(existing ? { schedule: structuredClone(existing) } : {}) };
}
