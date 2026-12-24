import type { BrowserTask } from "../../shared/tasks";
import type { ManagementTask, ManagementTaskSummary } from "../profilepilot-management-protocol";
import type { TaskService } from "./service";
import {
  executeReviewManagementCommand,
  isReviewManagementAction,
  parseReviewManagementCommand,
  type ReviewManagementCommand
} from "./review-management";
import {
  executeScheduleManagementCommand,
  isScheduleManagementAction,
  parseScheduleManagementCommand,
  type ScheduleManagementCommand
} from "./schedule-management";

export type ScheduleReviewManagementCommand = ScheduleManagementCommand | ReviewManagementCommand;

export function isScheduleOrReviewAction(action: unknown): boolean {
  return isScheduleManagementAction(action) || isReviewManagementAction(action);
}

export function parseScheduleReviewManagementCommand(input: unknown): ScheduleReviewManagementCommand {
  const action = input && typeof input === "object" ? (input as { action?: unknown }).action : undefined;
  if (isScheduleManagementAction(action)) return parseScheduleManagementCommand(input);
  return parseReviewManagementCommand(input);
}

export async function executeScheduleReviewManagementCommand(
  command: ScheduleReviewManagementCommand,
  service: TaskService,
  resolveProfileId: (selector: string) => Promise<string>,
  formatTask: {
    toSummary(task: BrowserTask, running: boolean): ManagementTaskSummary;
    toTask(task: BrowserTask, running: boolean): ManagementTask;
  }
): Promise<unknown> {
  if (isScheduleManagementAction(command.action)) {
    return executeScheduleManagementCommand(command as ScheduleManagementCommand, service, resolveProfileId, formatTask);
  }
  return executeReviewManagementCommand(command as ReviewManagementCommand, service);
}
