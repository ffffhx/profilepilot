import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DEVICE_ONLY_PROFILE_ID, TERMINAL_TASKS, isDeviceOnlyProfile, jevProviderFor, type BrowserTask } from "../../shared/tasks";
import { costTotals } from "../../shared/task-cost";
import { modelTokenTotals, tokenTotals, updateTokenRecords } from "../../shared/task-token-usage";
import { ProfileManagerError } from "../profile-manager-error";
import type { ManagementTask } from "../profilepilot-management-protocol";
import { previewTaskFile, taskMarkdown } from "./presentation";
import type { TaskService } from "./service";
import { createTaskSchema, now, scrubDiagnostics } from "./store";

const uuid = z.string().uuid();
const templateTaskBodySchema = createTaskSchema.omit({ profileId: true }).extend({
  profileId: z.string().trim().min(1).max(200).optional(),
  materialIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  attachmentIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  limits: createTaskSchema.shape.limits.removeDefault().strict().optional(),
  grant: createTaskSchema.shape.grant.unwrap().strict().optional()
}).strict();

export const extendedTaskManagementSchemas = [
  z.object({ action: z.literal("task.retry_items"), id: uuid, itemIds: z.array(uuid).min(1).max(500).optional(), allUnfinished: z.boolean().optional(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.focus"), id: uuid }).strict(),
  z.object({ action: z.literal("task.usage"), source: z.enum(["all", "model", "jev", "helper", "review"]).default("all"), taskId: uuid.optional() }).strict(),
  z.object({ action: z.literal("task.export"), kind: z.enum(["task", "task-markdown", "diagnostics"]), id: uuid.optional() }).strict(),
  z.object({ action: z.literal("task.skills") }).strict(),
  z.object({ action: z.literal("task.jev.get") }).strict(),
  z.object({ action: z.literal("task.jev.update"), input: z.object({ enabled: z.boolean(), provider: z.enum(["typesafe", "vercel"]).optional(), mode: z.enum(["driver", "advisory"]).optional(), apiKey: z.string().trim().max(1000).optional() }).strict() }).strict(),
  z.object({ action: z.literal("task.jev.test") }).strict(),
  z.object({ action: z.literal("task.memory.get"), profile: z.string().trim().min(1).max(200) }).strict(),
  z.object({ action: z.literal("task.memory.toggle"), profile: z.string().trim().min(1).max(200), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal("task.memory.write"), profile: z.string().trim().min(1).max(200), name: z.string().min(1).max(110), content: z.string().max(262144), revision: z.string().length(64).nullable().optional() }).strict(),
  z.object({ action: z.literal("task.memory.delete"), profile: z.string().trim().min(1).max(200), name: z.string().min(1).max(110), revision: z.string().length(64).optional(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.attachments.list"), id: uuid.optional() }).strict(),
  z.object({ action: z.literal("task.attachments.delete"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.artifact.preview"), id: uuid, taskId: uuid.optional() }).strict(),
  z.object({ action: z.literal("material.save"), id: uuid.optional(), name: z.string().trim().min(1).max(100), scope: z.string().max(300).default(""), content: z.string().trim().min(1).max(60000) }).strict(),
  z.object({ action: z.literal("task.material.save"), id: uuid.optional(), name: z.string().trim().min(1).max(100), scope: z.string().max(300).default(""), content: z.string().trim().min(1).max(60000) }).strict(),
  z.object({ action: z.literal("material.delete"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.material.delete"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("template.save"), id: uuid.optional(), name: z.string().trim().min(1).max(100).optional(), fromTaskId: uuid.optional(), profile: z.string().trim().min(1).max(200).optional(), task: templateTaskBodySchema.optional() }).strict(),
  z.object({ action: z.literal("task.template.save"), id: uuid.optional(), name: z.string().trim().min(1).max(100).optional(), fromTaskId: uuid.optional(), profile: z.string().trim().min(1).max(200).optional(), task: templateTaskBodySchema.optional() }).strict(),
  z.object({ action: z.literal("template.delete"), id: uuid, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("task.template.delete"), id: uuid, dryRun: z.boolean().optional() }).strict()
] as const;

export const HANDLED_EXTENDED_ACTIONS = new Set<string>([
  "task.retry_items", "task.focus", "task.usage", "task.export", "task.skills",
  "task.jev.get", "task.jev.update", "task.jev.test",
  "task.memory.get", "task.memory.toggle", "task.memory.write", "task.memory.delete",
  "task.attachments.list", "task.attachments.delete", "task.artifact.preview",
  "material.save", "task.material.save", "material.delete", "task.material.delete",
  "template.save", "task.template.save", "template.delete", "task.template.delete"
]);

export function previewTaskDelete(task: BrowserTask, service: TaskService): Record<string, unknown> {
  const reasons: string[] = [];
  if (!TERMINAL_TASKS.has(task.status) || service.runs.has(task.id)) reasons.push("任务尚未结束，请先取消任务并等待浏览器释放。");
  if (service.terminal.hasRunning(task.id)) reasons.push("任务仍有后台服务运行，请先归档任务以停止服务，再删除。");
  return {
    dryRun: true,
    id: task.id,
    title: task.title,
    status: task.status,
    running: service.runs.has(task.id),
    deletable: reasons.length === 0,
    reasons,
    eventCount: task.events.length,
    outputCount: task.outputs?.length || 0
  };
}

export function previewTaskRewind(task: BrowserTask, eventId: string): Record<string, unknown> {
  const index = task.events.findIndex(event => event.id === eventId && event.kind === "user");
  if (index < 0) throw new ProfileManagerError("找不到要回退的用户消息。", "TASK_EVENT_NOT_FOUND");
  return {
    dryRun: true,
    id: task.id,
    eventId,
    draft: task.events[index].text,
    retainedEvents: index,
    truncatedEvents: task.events.length - index
  };
}

export function previewPermissionsRevoke(task: BrowserTask, revokeId?: string): Record<string, unknown> {
  const rules = structuredClone(task.permissionRules || []);
  const toRevoke = !revokeId ? [] : revokeId === "all" ? rules : rules.filter(rule => rule.id === revokeId);
  const remaining = !revokeId ? rules : revokeId === "all" ? [] : rules.filter(rule => rule.id !== revokeId);
  return { dryRun: true, id: task.id, revokeId: revokeId ?? null, toRevoke, remaining };
}

async function resolveProfile(selector: string, resolveProfileId: (selector: string) => Promise<string>): Promise<string> {
  return isDeviceOnlyProfile(selector) ? DEVICE_ONLY_PROFILE_ID : await resolveProfileId(selector);
}

export async function executeExtendedTaskManagementCommand(
  command: Record<string, unknown>,
  service: TaskService,
  resolveProfileId: (selector: string) => Promise<string>,
  toManagementTask: (task: BrowserTask, running: boolean) => ManagementTask
): Promise<unknown> {
  const action = String(command.action);
  if (action === "task.skills") {
    service.store.refreshCatalog();
    const meta = service.store.listMetadata();
    return { skills: structuredClone(meta.skills || []), issues: structuredClone(meta.skillIssues || []) };
  }
  if (action === "task.jev.get") {
    const s = service.store.data.settings;
    return {
      jev: {
        enabled: s.jevEnabled === true,
        provider: jevProviderFor(s),
        mode: s.jevMode || "driver",
        hasApiKey: Boolean(s.hasJevApiKey)
      }
    };
  }
  if (action === "task.jev.update") {
    if (!service.dependencies.saveJevSettings) throw new Error("当前服务不支持保存 Jev 设置。");
    await service.dependencies.saveJevSettings(command.input as { enabled: boolean; provider?: "typesafe" | "vercel"; mode?: "driver" | "advisory"; apiKey?: string });
    const s = service.store.data.settings;
    return {
      jev: {
        enabled: s.jevEnabled === true,
        provider: jevProviderFor(s),
        mode: s.jevMode || "driver",
        hasApiKey: Boolean(s.hasJevApiKey)
      }
    };
  }
  if (action === "task.jev.test") {
    if (!service.dependencies.testJevConnection) throw new Error("当前服务不支持 Jev 连接测试。");
    return { message: await service.dependencies.testJevConnection() };
  }
  if (action === "task.memory.get" || action === "task.memory.toggle" || action === "task.memory.write" || action === "task.memory.delete") {
    const profileId = await resolveProfile(String(command.profile), resolveProfileId);
    if (action === "task.memory.get") return { memory: service.getMemory(profileId) };
    if (action === "task.memory.toggle") return { memory: service.setMemoryEnabled(profileId, Boolean(command.enabled)) };
    const name = String(command.name);
    if (action === "task.memory.write") {
      const current = service.getMemory(profileId).files.find(file => file.name === name);
      const expected = command.revision !== undefined ? (command.revision as string | null) : (current?.revision ?? null);
      return { memory: service.writeMemory(profileId, name, String(command.content), expected) };
    }
    const snapshot = service.getMemory(profileId);
    const existing = snapshot.files.find(file => file.name === name);
    if (command.dryRun) {
      return {
        dryRun: true,
        profileId,
        name,
        exists: Boolean(existing),
        busy: snapshot.busy,
        revision: existing?.revision ?? null,
        bytes: existing ? Buffer.byteLength(existing.content, "utf8") : 0,
        deletable: Boolean(existing) && !snapshot.busy
      };
    }
    if (!existing) throw new ProfileManagerError("记忆文件不存在。", "MEMORY_NOT_FOUND");
    const expected = typeof command.revision === "string" ? command.revision : existing.revision;
    return { memory: service.deleteMemory(profileId, name, expected), deleted: true, name };
  }
  if (action === "task.attachments.list") {
    if (command.id) {
      const task = service.store.data.tasks.find(entry => entry.id === command.id);
      if (!task) throw new ProfileManagerError("任务不存在。", "TASK_NOT_FOUND");
      return {
        taskId: task.id,
        attachments: structuredClone(task.attachments),
        outputs: structuredClone(task.outputs || [])
      };
    }
    return { attachments: structuredClone(service.store.data.attachments) };
  }
  if (action === "task.attachments.delete") {
    const id = String(command.id);
    const file = service.store.data.attachments.find(entry => entry.id === id);
    const usedByTasks = service.store.data.tasks.filter(task => task.attachments.some(entry => entry.id === id) || task.messageQueue?.some(msg => msg.attachmentIds.includes(id))).map(task => task.id);
    const usedByTemplates = service.store.data.templates.filter(item => item.task.attachmentIds?.includes(id)).map(item => item.id);
    const usedBySchedules = service.store.data.schedules.filter(item => item.task.attachmentIds?.includes(id)).map(item => item.id);
    if (command.dryRun) {
      return {
        dryRun: true,
        id,
        exists: Boolean(file),
        name: file?.name ?? null,
        deletable: Boolean(file) && !usedByTasks.length && !usedByTemplates.length && !usedBySchedules.length,
        references: { tasks: usedByTasks, templates: usedByTemplates, schedules: usedBySchedules }
      };
    }
    if (!file) throw new ProfileManagerError("附件不存在。", "ATTACHMENT_NOT_FOUND");
    if (usedByTasks.length) throw new Error("附件仍被会话历史或排队消息使用，请先移除相应引用或删除会话。");
    if (usedByTemplates.length || usedBySchedules.length) throw new Error("附件被模板或计划引用，请先编辑相应任务。");
    if (path.resolve(file.path).startsWith(path.resolve(service.store.root, "attachments") + path.sep)) rmSync(file.path, { force: true });
    service.store.data.attachments = service.store.data.attachments.filter(entry => entry.id !== id);
    service.publish([]);
    return { deleted: true, id };
  }
  if (action === "task.artifact.preview") {
    const id = String(command.id);
    const task = command.taskId ? service.store.data.tasks.find(entry => entry.id === command.taskId) : undefined;
    if (command.taskId && !task) throw new ProfileManagerError("任务不存在。", "TASK_NOT_FOUND");
    const file = task ? [...task.attachments, ...(task.outputs || [])].find(entry => entry.id === id) : service.store.data.attachments.find(entry => entry.id === id);
    if (!file) throw new ProfileManagerError("附件不存在。", "ARTIFACT_NOT_FOUND");
    return { preview: await previewTaskFile(file) };
  }
  if (action === "material.save" || action === "task.material.save") {
    const id = typeof command.id === "string" ? command.id : undefined;
    const previous = id ? service.store.data.materials.find(item => item.id === id) : undefined;
    if (id && !previous) throw new ProfileManagerError("资料不存在。", "MATERIAL_NOT_FOUND");
    const material = {
      id: id || randomUUID(),
      name: String(command.name),
      scope: String(command.scope ?? ""),
      content: String(command.content),
      version: (previous?.version || 0) + 1,
      updatedAt: now()
    };
    service.store.data.materials = [material, ...service.store.data.materials.filter(item => item.id !== material.id)];
    service.publish([]);
    return { material: { id: material.id, name: material.name, scope: material.scope, version: material.version, updatedAt: material.updatedAt } };
  }
  if (action === "material.delete" || action === "task.material.delete") {
    const id = String(command.id);
    const existing = service.store.data.materials.find(item => item.id === id);
    const usedByTemplates = service.store.data.templates.filter(item => item.task.materialIds?.includes(id)).map(item => item.id);
    const usedBySchedules = service.store.data.schedules.filter(item => item.task.materialIds?.includes(id)).map(item => item.id);
    if (command.dryRun) {
      return {
        dryRun: true,
        id,
        exists: Boolean(existing),
        name: existing?.name ?? null,
        deletable: Boolean(existing) && !usedByTemplates.length && !usedBySchedules.length,
        references: { templates: usedByTemplates, schedules: usedBySchedules }
      };
    }
    if (!existing) throw new ProfileManagerError("资料不存在。", "MATERIAL_NOT_FOUND");
    if (usedByTemplates.length || usedBySchedules.length) throw new Error("资料被模板或计划引用，请先编辑相应任务。");
    service.store.data.materials = service.store.data.materials.filter(item => item.id !== id);
    service.publish([]);
    return { deleted: true, id };
  }
  if (action === "template.save" || action === "task.template.save") {
    const id = typeof command.id === "string" ? command.id : undefined;
    if (id && !service.store.data.templates.some(item => item.id === id)) throw new ProfileManagerError("模板不存在。", "TEMPLATE_NOT_FOUND");
    let templateName = typeof command.name === "string" ? command.name : undefined;
    let parsedTask: ReturnType<typeof createTaskSchema.parse>;
    if (typeof command.fromTaskId === "string") {
      const source = service.store.data.tasks.find(entry => entry.id === command.fromTaskId);
      if (!source) throw new ProfileManagerError("任务不存在。", "TASK_NOT_FOUND");
      templateName ||= source.title.slice(0, 100);
      parsedTask = createTaskSchema.parse({
        skill: source.skill ? { id: source.skill.id, parameters: source.skill.parameters } : undefined,
        prompt: source.prompt,
        profileId: source.profileId,
        nativeTarget: source.nativeTarget,
        nativeAccess: source.nativeAccess,
        mode: source.mode,
        model: source.model,
        authorization: source.authorization,
        materialIds: source.materials.map(item => item.id),
        attachmentIds: source.attachments.map(item => item.id),
        items: source.items.map(item => item.label),
        limits: source.limits,
        grant: source.grant ? { origin: source.grant.origin, effects: source.grant.effects, maxActions: source.grant.maxActions } : undefined
      });
    } else {
      const rawTask = command.task as Record<string, unknown> | undefined;
      if (!rawTask || !templateName) throw new ProfileManagerError("保存模板需要提供 name 和 task，或提供 --from-task。", "TASK_COMMAND_INVALID");
      const selector = typeof command.profile === "string" ? command.profile : typeof rawTask.profileId === "string" ? rawTask.profileId : DEVICE_ONLY_PROFILE_ID;
      const profileId = await resolveProfile(selector, resolveProfileId);
      parsedTask = createTaskSchema.parse({ ...rawTask, profileId });
    }
    const template = { id: id || randomUUID(), name: templateName, task: parsedTask, updatedAt: now() };
    service.store.data.templates = [template, ...service.store.data.templates.filter(item => item.id !== template.id)];
    service.publish([]);
    return { template: structuredClone(template) };
  }
  if (action === "template.delete" || action === "task.template.delete") {
    const id = String(command.id);
    const existing = service.store.data.templates.find(item => item.id === id);
    if (command.dryRun) {
      return { dryRun: true, id, exists: Boolean(existing), name: existing?.name ?? null, deletable: Boolean(existing) };
    }
    if (!existing) throw new ProfileManagerError("模板不存在。", "TEMPLATE_NOT_FOUND");
    service.store.data.templates = service.store.data.templates.filter(item => item.id !== id);
    service.publish([]);
    return { deleted: true, id };
  }
  if (action === "task.usage") {
    const source = (command.source || "all") as import("../../shared/task-token-usage").TokenSource;
    const allRecords = updateTokenRecords(service.store.data.tokenRecords || [], service.store.data.tasks);
    const records = command.taskId ? allRecords.filter(record => record.taskId === command.taskId) : allRecords;
    const bySource = {
      model: tokenTotals(records, "model"),
      jev: tokenTotals(records, "jev"),
      helper: tokenTotals(records, "helper"),
      review: tokenTotals(records, "review")
    };
    const tasks = records.map(record => {
      const match = service.store.data.tasks.find(entry => entry.id === record.taskId);
      return {
        taskId: record.taskId,
        title: match?.title ?? record.label ?? null,
        updatedAt: record.updatedAt,
        models: record.modelNames || [],
        tokens: tokenTotals([record], source),
        sdkCostUsd: record.sdkCostUsd || 0
      };
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      source,
      totals: tokenTotals(records, source),
      costs: costTotals(records, source),
      bySource,
      models: modelTokenTotals(records),
      tasks
    };
  }
  if (action === "task.export") {
    const kind = command.kind as "task" | "task-markdown" | "diagnostics";
    if (kind === "diagnostics") {
      const content = JSON.stringify(scrubDiagnostics(service.store.data), null, 2);
      return { kind, format: "json", content, suggestedFilename: `profilepilot-diagnostics.json` };
    }
    const id = typeof command.id === "string" ? command.id : undefined;
    if (!id) throw new ProfileManagerError(`${kind} 导出需要任务 ID。`, "TASK_COMMAND_INVALID");
    const task = service.store.data.tasks.find(entry => entry.id === id);
    if (!task) throw new ProfileManagerError("任务不存在。", "TASK_NOT_FOUND");
    if (kind === "task-markdown") {
      return { kind, format: "markdown", taskId: task.id, content: taskMarkdown(task), suggestedFilename: `profilepilot-task-${task.id}.md` };
    }
    // Strip embedded screenshotDataUrl, provider secrets, and raw material/attachment internals
    const exported = toManagementTask(task, service.runs.has(task.id));
    const content = JSON.stringify({ task: exported, events: task.events.map(({ id: eid, at, kind: ekind, text }) => ({ id: eid, at, kind: ekind, text })) }, null, 2);
    return { kind, format: "json", taskId: task.id, content, suggestedFilename: `profilepilot-task-${task.id}.json` };
  }
  const task = service.store.data.tasks.find(entry => entry.id === command.id);
  if (!task) throw new ProfileManagerError("任务不存在。", "TASK_NOT_FOUND");
  if (action === "task.focus") {
    if (!service.dependencies.focusTaskBrowser) throw new Error("当前服务不支持聚焦任务浏览器。");
    await service.dependencies.focusTaskBrowser(task.id);
    return { focused: true, id: task.id, profileId: task.profileId };
  }
  if (action === "task.retry_items") {
    const unfinished = task.items.filter(item => item.status !== "completed");
    const requestedIds = Array.isArray(command.itemIds) && command.itemIds.length
      ? command.itemIds as string[]
      : command.allUnfinished ? unfinished.map(item => item.id) : [];
    if (!requestedIds.length) throw new ProfileManagerError("请选择要重试的未完成项，或使用 --all-unfinished。", "TASK_ITEMS_REQUIRED");
    if (command.dryRun) {
      const selected = requestedIds.map(id => task.items.find(item => item.id === id)).filter(Boolean);
      const valid = TERMINAL_TASKS.has(task.status) && !service.runs.has(task.id) && selected.length === requestedIds.length && selected.every(item => item!.status !== "completed");
      return {
        dryRun: true,
        sourceTaskId: task.id,
        status: task.status,
        retryable: valid,
        items: selected.map(item => ({ id: item!.id, label: item!.label, status: item!.status }))
      };
    }
    const created = await service.retryItems(task.id, requestedIds);
    return { task: toManagementTask(created, service.runs.has(created.id)) };
  }
  throw new ProfileManagerError("未知的任务管理命令。", "TASK_COMMAND_INVALID");
}
