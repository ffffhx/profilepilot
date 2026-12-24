import { createHash } from "node:crypto";
import type {
  GlobalInstructionFileId,
  GlobalInstructionUndoRequest,
  GlobalInstructionUpdateRequest,
  GlobalInstructionsSnapshot
} from "../shared/types";
import { ProfileManagerError } from "./profile-manager-error";

export const MAX_GLOBAL_INSTRUCTION_BYTES = 1024 * 1024;
export const SUPPORTED_INSTRUCTION_TARGETS: readonly GlobalInstructionFileId[] = ["codex-agents", "claude-memory"];

export type SettingsInstructionsCommand =
  | { action: "settings.instructions.read"; target?: GlobalInstructionFileId }
  | {
      action: "settings.instructions.write";
      target: GlobalInstructionFileId;
      content: string;
      expectedRevision?: string;
      dryRun?: boolean;
    }
  | {
      action: "settings.instructions.undo";
      target: GlobalInstructionFileId;
      expectedRevision?: string;
      dryRun?: boolean;
    }
  | { action: "settings.instructions.ensure_claude_shell"; dryRun?: boolean };

export interface SettingsInstructionsDeps {
  readGlobalInstructions: () => Promise<GlobalInstructionsSnapshot>;
  writeGlobalInstruction: (request: GlobalInstructionUpdateRequest) => Promise<GlobalInstructionsSnapshot>;
  undoGlobalInstruction: (request: GlobalInstructionUndoRequest) => Promise<GlobalInstructionsSnapshot>;
  ensureClaudeInstructionShell: () => Promise<GlobalInstructionsSnapshot>;
}

export function assertInstructionTarget(value: unknown): GlobalInstructionFileId {
  if (typeof value === "string" && (SUPPORTED_INSTRUCTION_TARGETS as readonly string[]).includes(value)) {
    return value as GlobalInstructionFileId;
  }
  throw new ProfileManagerError("没有找到这个全局指令文件。", "GLOBAL_INSTRUCTION_NOT_FOUND");
}

export function summarizeInstructions(snapshot: GlobalInstructionsSnapshot): Record<string, unknown> {
  return {
    readAt: snapshot.readAt,
    canUndo: snapshot.canUndo,
    undoAvailableIds: snapshot.undoAvailableIds,
    lastBackupAt: snapshot.lastBackupAt,
    files: snapshot.files.map((file) => ({
      id: file.id,
      title: file.title,
      fileName: file.fileName,
      path: file.path,
      role: file.role,
      editable: file.editable,
      exists: file.exists,
      sizeBytes: file.sizeBytes,
      updatedAt: file.updatedAt,
      revision: file.revision,
      isReferenceShell: file.isReferenceShell,
      diagnostics: file.diagnostics,
      error: file.error
    }))
  };
}

export async function executeInstructionsSettingsCommand(
  command: SettingsInstructionsCommand,
  deps: SettingsInstructionsDeps,
  onMutation?: () => void
): Promise<unknown> {
  if (command.action === "settings.instructions.read") {
    const target = command.target !== undefined ? assertInstructionTarget(command.target) : undefined;
    const snapshot = await deps.readGlobalInstructions();
    if (!target) return snapshot;
    const file = snapshot.files.find((item) => item.id === target);
    if (!file) throw new ProfileManagerError("没有找到这个全局指令文件。", "GLOBAL_INSTRUCTION_NOT_FOUND");
    return { ...snapshot, target, file };
  }

  if (command.action === "settings.instructions.write") {
    const target = assertInstructionTarget(command.target);
    if (typeof command.content !== "string") {
      throw new ProfileManagerError("全局指令内容必须是字符串。", "INVALID_SETTINGS_ARGUMENT");
    }
    const nextSizeBytes = Buffer.byteLength(command.content, "utf8");
    if (nextSizeBytes > MAX_GLOBAL_INSTRUCTION_BYTES) {
      throw new ProfileManagerError("全局指令内容超过 1MB，请拆分后再保存。", "GLOBAL_INSTRUCTION_TOO_LARGE");
    }
    if (command.dryRun) {
      const snapshot = await deps.readGlobalInstructions();
      const file = snapshot.files.find((item) => item.id === target);
      if (!file) throw new ProfileManagerError("没有找到这个全局指令文件。", "GLOBAL_INSTRUCTION_NOT_FOUND");
      if (!file.editable) {
        throw new ProfileManagerError("CLAUDE.md 是引用壳，请编辑 AGENTS.md。", "GLOBAL_INSTRUCTION_READONLY_REFERENCE");
      }
      if (command.expectedRevision && command.expectedRevision !== file.revision) {
        throw new ProfileManagerError(
          "文件在你编辑期间已被其它程序修改。ProfilePilot 没有覆盖它；请刷新并重新检查差异。",
          "GLOBAL_INSTRUCTION_CONFLICT"
        );
      }
      const nextRevision = createHash("sha256").update(command.content, "utf8").digest("hex");
      const changed = !(file.exists && file.content === command.content);
      const claude = snapshot.files.find((item) => item.id === "claude-memory");
      return {
        dryRun: true,
        target,
        path: file.path,
        changed,
        previousExists: file.exists,
        previousRevision: file.revision,
        nextRevision,
        previousSizeBytes: file.sizeBytes,
        nextSizeBytes,
        willCreateBackup: changed,
        willCreateClaudeShell: changed && Boolean(claude && !claude.exists)
      };
    }
    const snapshot = await deps.writeGlobalInstruction({
      id: target,
      content: command.content,
      ...(command.expectedRevision ? { expectedRevision: command.expectedRevision } : {})
    });
    onMutation?.();
    const file = snapshot.files.find((item) => item.id === target) || null;
    return { dryRun: false, target, file, snapshot };
  }

  if (command.action === "settings.instructions.undo") {
    const target = assertInstructionTarget(command.target);
    if (command.dryRun) {
      const snapshot = await deps.readGlobalInstructions();
      const file = snapshot.files.find((item) => item.id === target);
      if (!file) throw new ProfileManagerError("没有找到这个全局指令文件。", "GLOBAL_INSTRUCTION_NOT_FOUND");
      if (command.expectedRevision && command.expectedRevision !== file.revision) {
        throw new ProfileManagerError(
          "文件在你编辑期间已被其它程序修改。ProfilePilot 没有覆盖它；请刷新并重新检查差异。",
          "GLOBAL_INSTRUCTION_CONFLICT"
        );
      }
      if (!snapshot.undoAvailableIds.includes(target)) {
        throw new ProfileManagerError("没有可撤销的全局指令版本。", "GLOBAL_INSTRUCTION_UNDO_EMPTY");
      }
      return {
        dryRun: true,
        target,
        path: file.path,
        currentRevision: file.revision,
        canUndo: true,
        lastBackupAt: snapshot.lastBackupAt
      };
    }
    const snapshot = await deps.undoGlobalInstruction({
      id: target,
      ...(command.expectedRevision ? { expectedRevision: command.expectedRevision } : {})
    });
    onMutation?.();
    const file = snapshot.files.find((item) => item.id === target) || null;
    return { dryRun: false, target, file, snapshot };
  }

  const before = await deps.readGlobalInstructions();
  const claude = before.files.find((item) => item.id === "claude-memory");
  const alreadyReferenceShell = Boolean(claude?.exists && claude?.isReferenceShell);
  if (command.dryRun) {
    return {
      dryRun: true,
      target: "claude-memory",
      path: claude?.path ?? null,
      referenceTargetPath: claude?.referenceTargetPath ?? null,
      changed: !alreadyReferenceShell,
      alreadyReferenceShell,
      diverged: Boolean(claude?.exists && claude?.isReferenceShell === false),
      willCreateBackup: !alreadyReferenceShell
    };
  }
  const snapshot = await deps.ensureClaudeInstructionShell();
  onMutation?.();
  const file = snapshot.files.find((item) => item.id === "claude-memory") || null;
  return {
    dryRun: false,
    target: "claude-memory",
    changed: !alreadyReferenceShell,
    file,
    snapshot
  };
}
