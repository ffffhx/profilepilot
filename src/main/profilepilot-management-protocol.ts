import { createHash } from "node:crypto";
import path from "node:path";
import { resolveProfilePilotDataDir } from "./profilepilot-home";
import type { BrowserTask, CreateTaskInput, TaskEvent, TaskStream, TaskSettings, TaskPermissionMode, TaskMessageOptions } from "../shared/tasks";
import type { PhoneManagementCommand } from "./phones/management";
import type { DesktopCommand } from "./desktop/service";
import type { GpuiCommand } from "./gpui/service";
import type { LocalAppManagementCommand } from "./local-apps/management";
import type { SkydiveManagementCommand } from "../shared/skydive";
import { profileAdvancedCommandTimeoutMs, type ProfileAdvancedManagementCommand } from "./profile-advanced-protocol";
import type { BrowserExtensionManagementCommand } from "./browser-extensions-management";
import type { ProfilePilotSettingsCommand } from "./settings-management";
import type { MobileManagementCommand } from "./mobile/management";
import type { CdpCookieParam, LoginStateOriginEntry } from "./account-sync";

export const PROFILEPILOT_MANAGEMENT_PROTOCOL_VERSION = 1;
export const PROFILEPILOT_MANAGEMENT_MAX_MESSAGE_BYTES = 1024 * 1024;
export const PROFILEPILOT_LIVE_VIEW_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const PROFILEPILOT_INSTRUCTIONS_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
// Two calibration templates and one frame, each capped at 4 million base64 bytes.
export const PROFILEPILOT_FOLLOW_MAX_REQUEST_BYTES = 13 * 1024 * 1024;
export const PROFILEPILOT_PHONE_MAX_RESPONSE_BYTES = 9 * 1024 * 1024;
// Basic mode returns native PNGs (at most 24 MiB), encoded as base64.
export const PROFILEPILOT_PHONE_BASIC_MAX_RESPONSE_BYTES = 33 * 1024 * 1024;
export const PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS = 35_000;
export const PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS = 125_000;
const MANAGEMENT_SERVER_TIMEOUT_HEADROOM_MS = 5_000;

export function profilePilotManagementCommandTimeoutMs(
  command: Partial<ProfilePilotManagementCommand> | undefined,
  defaultTimeoutMs = PROFILEPILOT_MANAGEMENT_DEFAULT_CLIENT_TIMEOUT_MS
): number {
  if (command?.action === "phone") {
    const method = (command as { method?: unknown }).method;
    if (method === "iphone-renew-wda") return 720_000;
    if (method === "iphone-signing-setup" || method === "iphone-sign-sideloadly") return 360_000;
    if (method === "iphone-setup" || method === "iphone-prepare-wda" || method === "iphone-install-signed") return 180_000;
    if (method === "follow-command" && (command as { params?: { op?: unknown } }).params?.op === "setup") return 360_000;
  }
  if (command?.action === "desktop") return Math.max(defaultTimeoutMs, 60_000);
  if (command?.action === "gpui" || command?.action === "local-app") return Math.max(defaultTimeoutMs, 90_000);
  if (command?.action === "task.compact" || command?.action === "task.connection.test" || command?.action === "task.jev.test") return Math.max(defaultTimeoutMs, 120_000);
  if (command?.action === "settings.cli.set" || command?.action === "settings.cli_skill.set" || command?.action === "settings.input_guard.request_permission") {
    return Math.max(defaultTimeoutMs, 45_000);
  }
  if (
    command?.action === "profile.clone" ||
    command?.action === "profile.import" ||
    command?.action === "profile.sync" ||
    command?.action === "profile.state.stage" ||
    command?.action === "browser.extension.migrate"
  ) {
    return Math.max(defaultTimeoutMs, 180_000);
  }
  const advancedTimeout = profileAdvancedCommandTimeoutMs(command?.action, defaultTimeoutMs);
  if (advancedTimeout !== null) return advancedTimeout;
  return defaultTimeoutMs;
}

export function profilePilotManagementServerTimeoutMs(
  command: Partial<ProfilePilotManagementCommand> | undefined,
  defaultTimeoutMs = PROFILEPILOT_MANAGEMENT_DEFAULT_SERVER_TIMEOUT_MS
): number {
  const commandTimeoutMs = profilePilotManagementCommandTimeoutMs(command, defaultTimeoutMs);
  return commandTimeoutMs > defaultTimeoutMs
    ? commandTimeoutMs + MANAGEMENT_SERVER_TIMEOUT_HEADROOM_MS
    : defaultTimeoutMs;
}

export type ProfilePilotTaskCommand =
  | { action: "task.review.status" }
  | { action: "task.review.configure"; input: Partial<Omit<import("../shared/review").ReviewSettings, "enabledAt" | "sources">> & { sources?: Partial<import("../shared/review").ReviewSettings["sources"]> }; dryRun?: boolean }
  | { action: "task.review.reset"; dryRun?: boolean }
  | { action: "task.review.run"; kind: import("../shared/review").ReviewKind; dryRun?: boolean }
  | { action: "task.review.reports"; kind?: import("../shared/review").ReviewKind; status?: "complete" | "failed" | "running"; limit?: number }
  | { action: "task.review.report"; id: string }
  | { action: "task.review.feedback"; id: string; findingId: string; value: import("../shared/review").ReviewFeedback; note?: string }
  | { action: "task.review.save_template"; id: string; findingId: string; dryRun?: boolean }
  | { action: "task.review.export_workflow"; id: string; findingId: string; redacted?: boolean; dryRun?: boolean }
  | { action: "task.review.export"; id?: string; latest?: boolean; scope?: "report" | "snapshot"; format?: "json" | "markdown"; includeEvidence?: boolean; dryRun?: boolean }
  | { action: "task.create"; profile: string; input: Omit<CreateTaskInput, "profileId"> }
  | { action: "task.list"; limit?: number; offset?: number; status?: BrowserTask["status"]; profile?: string; pinned?: boolean; archived?: boolean }
  | { action: "task.get"; id: string; after?: number; limit?: number; revision?: number }
  | { action: "task.detail"; id: string; after?: number; limit?: number; revision?: number }
  | { action: "task.search"; query: string; limit?: number }
  | ({ action: "task.control"; id: string; control: "pause" | "resume" | "takeover" | "cancel" | "steer" | "queue"; message?: string } & TaskMessageOptions)
  | ({ action: "task.reply"; id: string; decisionId: string; answer: string; approved?: boolean; scope?: "once" | "session" } & TaskMessageOptions)
  | { action: "task.queue"; id: string; removeId?: string }
  | { action: "task.limits"; id: string; limits: Partial<BrowserTask["limits"]> }
  | { action: "task.settings.get" }
  | { action: "task.settings.update"; input: Partial<TaskSettings> & { apiKey?: string } }
  | { action: "task.models" }
  | { action: "task.connection.test" }
  | { action: "task.jev.get" }
  | { action: "task.jev.update"; input: { enabled: boolean; provider?: import("../shared/tasks").JevProvider; mode?: "driver" | "advisory"; apiKey?: string } }
  | { action: "task.jev.test" }
  | { action: "task.attachments.list"; id?: string }
  | { action: "task.attachments.import"; paths: string[]; id?: string }
  | { action: "task.attachments.delete"; id: string; dryRun?: boolean }
  | { action: "task.artifact.preview"; id: string; taskId?: string }
  | { action: "task.metadata"; id: string; title?: string; pinned?: boolean; archived?: boolean }
  | { action: "task.archive"; id: string; archived?: boolean }
  | { action: "task.pin"; id: string; pinned?: boolean }
  | { action: "task.delete"; id: string; dryRun?: boolean }
  | { action: "task.fork"; id: string; title?: string; eventId?: string }
  | { action: "task.rewind"; id: string; eventId: string; dryRun?: boolean }
  | { action: "task.compact"; id: string; instructions?: string }
  | { action: "task.retry_items"; id: string; itemIds?: string[]; allUnfinished?: boolean; dryRun?: boolean }
  | { action: "task.mode"; id: string; mode: TaskPermissionMode; model?: string }
  | { action: "task.model"; id: string; model: string }
  | { action: "task.permissions"; id: string; revokeId?: string; dryRun?: boolean }
  | { action: "task.status"; id: string }
  | { action: "task.focus"; id: string }
  | { action: "task.usage"; source?: import("../shared/task-token-usage").TokenSource; taskId?: string }
  | { action: "task.export"; kind: "task" | "task-markdown" | "diagnostics"; id?: string }
  | { action: "task.skills" }
  | { action: "task.memory.get"; profile: string }
  | { action: "task.memory.toggle"; profile: string; enabled: boolean }
  | { action: "task.memory.write"; profile: string; name: string; content: string; revision?: string | null }
  | { action: "task.memory.delete"; profile: string; name: string; revision?: string; dryRun?: boolean }
  | { action: "schedule.list"; enabled?: boolean; missed?: boolean }
  | { action: "schedule.get"; id: string }
  | { action: "schedule.save"; input?: Record<string, unknown>; id?: string; name?: string; profile?: string; task?: Partial<CreateTaskInput>; at?: string; timezone?: string; repeat?: import("../shared/tasks").ScheduleRepeat; catchUpPolicy?: import("../shared/tasks").ScheduleCatchUpPolicy; enabled?: boolean; dryRun?: boolean }
  | { action: "schedule.set_enabled"; id: string; enabled: boolean; dryRun?: boolean }
  | { action: "schedule.run"; id: string; dryRun?: boolean }
  | { action: "schedule.delete"; id: string; dryRun?: boolean }
  | { action: "template.list" }
  | { action: "task.template.list" }
  | { action: "template.save" | "task.template.save"; id?: string; name?: string; fromTaskId?: string; profile?: string; task?: Omit<CreateTaskInput, "profileId"> & { profileId?: string } }
  | { action: "template.delete" | "task.template.delete"; id: string; dryRun?: boolean }
  | { action: "material.list" }
  | { action: "task.material.list" }
  | { action: "material.save" | "task.material.save"; id?: string; name: string; scope?: string; content: string }
  | { action: "material.delete" | "task.material.delete"; id: string; dryRun?: boolean };

export type ManagementTask = Pick<BrowserTask,
  "id" | "title" | "prompt" | "profileId" | "profileName" | "status" | "createdAt" | "updatedAt" | "pinnedAt" | "archivedAt" |
  "pending" | "result" | "plan" | "items" | "usage" | "limits" | "outputs" | "needsReconciliation" | "mode" | "model" | "messageQueue" | "historyRevision"
> & { running: boolean; truncated?: string[]; checkpoints?: Array<{ eventId: string; at: string; prompt: string }> };

export type ManagementTaskSummary = Pick<ManagementTask,
  "id" | "title" | "profileId" | "profileName" | "status" | "createdAt" | "updatedAt" | "pinnedAt" | "archivedAt" | "mode" | "model" |
  "usage" | "limits" | "needsReconciliation" | "running"
>;

export interface ManagementTaskPage { task: ManagementTask; events: TaskEvent[]; cursor: number; hasMore: boolean; stream?: TaskStream; revision?: number; reset?: boolean; }

export type ProfilePilotManagementCommand = ProfilePilotTaskCommand | PhoneManagementCommand | MobileManagementCommand | DesktopCommand | LocalAppManagementCommand | GpuiCommand | SkydiveManagementCommand | ProfileAdvancedManagementCommand | BrowserExtensionManagementCommand | ProfilePilotSettingsCommand
  | { action: "app"; method: "status" | "quit" | "restart" | "update-status" }
  | { action: "ping" }
  | { action: "profile.list" }
  | { action: "profile.default"; selector?: string | null }
  | { action: "profile.get"; selector: string }
  | { action: "profile.create"; name: string; browserKind?: import("../shared/types").BrowserKind }
  | { action: "profile.rename"; selector: string; name: string }
  | { action: "profile.configure"; selector: string; hideAutomation: boolean }
  | { action: "profile.start"; selector: string; cdp?: boolean; cdpPort?: number; background?: boolean; headless?: boolean; headed?: boolean; xvfb?: boolean; noSandbox?: boolean }
  | { action: "profile.stop"; selector: string }
  | { action: "profile.delete"; selector: string; confirmed: boolean }
  | {
      action: "profile.clone";
      source: string;
      namePrefix?: string;
      count?: number;
      basePort?: number;
      includeExtensions?: boolean;
      launchAfter?: boolean;
      dryRun?: boolean;
    }
  | {
      action: "profile.import";
      source?: string;
      allNative?: boolean;
      namePrefix?: string;
      basePort?: number;
      includeExtensions?: boolean;
      launchAfter?: boolean;
      dryRun?: boolean;
    }
  | {
      action: "profile.sync";
      source: string;
      target: string;
      onlyChanged?: boolean;
      includeExtensions?: boolean;
      onlyExtensions?: boolean;
      includeGoogleLogin?: boolean;
      launchTarget?: boolean;
      dryRun?: boolean;
    }
  | {
      action: "profile.state.stage";
      selector: string;
      cookies: CdpCookieParam[];
      origins?: LoginStateOriginEntry[];
      replace?: boolean;
    };

export interface ProfilePilotManagementRequest {
  version: 1;
  id: string;
  token: string;
  command: ProfilePilotManagementCommand;
}

export type ProfilePilotManagementResponse =
  | {
      version: 1;
      id: string;
      ok: true;
      data: unknown;
    }
  | {
      version: 1;
      id: string;
      ok: false;
      error: {
        code: string;
        message: string;
        details?: unknown;
      };
    };

export function profilePilotManagementRoot(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = String(env.PROFILEPILOT_MANAGEMENT_ROOT || "").trim();
  return override ? path.resolve(override) : path.join(resolveProfilePilotDataDir(homeDir, env), "management");
}

export function profilePilotManagementSocketPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const root = profilePilotManagementRoot(homeDir, env);
  if (process.platform === "win32") {
    const suffix = createHash("sha256").update(root).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\profilepilot-management-${suffix}`;
  }
  return path.join(root, "control.sock");
}

export function profilePilotManagementSecretPath(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  return path.join(profilePilotManagementRoot(homeDir, env), "secret");
}
