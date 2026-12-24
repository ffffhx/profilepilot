import path from "node:path";
import { stat } from "node:fs/promises";
import type { BrowserObservation, BrowserTask } from "../../shared/tasks";
import { NativeControlError } from "./errors";
import { parseBrowserActInput, type BrowserActMetadata } from "../../shared/browser-act-contract";
import {
  normalizeActRef,
  runGatedBrowserAct,
  type BrowserActCandidate,
  type BrowserActObservationSnapshot
} from "../../shared/browser-act-gate";

export interface NativeVisibilityProbeResult {
  connected: boolean;
  visible: boolean;
  reason?: string;
}

export interface NativeActDependencies {
  params: Record<string, unknown>;
  task: BrowserTask;
  getGeneration: () => number;
  observeFresh: () => Promise<BrowserObservation>;
  checkLiveVisibility?: (ref: string) => Promise<NativeVisibilityProbeResult | undefined>;
  executeAction: (action: Record<string, unknown>) => Promise<unknown>;
  uploadFiles: (ref: string, files: string[]) => Promise<unknown>;
  consumeObservation: () => void;
}

function toActCandidates(observation: BrowserObservation): BrowserActCandidate[] {
  const candidates = observation.fast?.candidates || [];
  return candidates.map((candidate) => {
    const extra = candidate as unknown as { visible?: boolean };
    return {
      ref: candidate.ref,
      role: candidate.role,
      name: candidate.label,
      label: candidate.label,
      href: candidate.href,
      inputType: candidate.inputType,
      kind: candidate.kind,
      offscreen: candidate.offscreen,
      ...(candidate.hint ? { hint: candidate.hint } : {}),
      ...(typeof extra.visible === "boolean" ? { visible: extra.visible } : {})
    };
  });
}

function snapshotFromTask(
  task: BrowserTask,
  generation: number
): BrowserActObservationSnapshot | undefined {
  if (!task.observation || !task.observation.version || generation <= 0) return undefined;
  return {
    version: task.observation.version,
    snapshotGeneration: generation,
    candidates: toActCandidates(task.observation)
  };
}

export async function executeNativeBrowserAct(
  deps: NativeActDependencies
): Promise<{ result: unknown; metadata: BrowserActMetadata }> {
  const input = parseBrowserActInput(deps.params, "NATIVE_INVALID_REQUEST");

  if (input.kind === "upload") {
    for (const file of input.files!) {
      if (!path.isAbsolute(file) || !(await stat(file).catch(() => undefined))?.isFile()) {
        throw new NativeControlError("NATIVE_INVALID_REQUEST", "upload.files 必须指向已有的绝对文件路径。");
      }
    }
  }

  return runGatedBrowserAct({
    input,
    getObservation: () => snapshotFromTask(deps.task, deps.getGeneration()),
    validateBeforeDispatch: async (observation, resolvedRef) => {
      if (!resolvedRef) return;
      const candidate = observation.candidates.find(
        (item) => normalizeActRef(item.ref) === resolvedRef
      );
      if (!candidate) {
        throw new NativeControlError(
          "NATIVE_ELEMENT_NOT_FOUND",
          `动作未执行：目标引用 ${resolvedRef} 不属于当前观察。`
        );
      }
      if (!input.requireVisible) return;
      if (candidate.visible === false || candidate.offscreen === true) {
        throw new NativeControlError(
          "NATIVE_ELEMENT_NOT_VISIBLE",
          `动作未执行：目标元素 ${resolvedRef} 当前不可见或位于视口外（visibility gate）。`
        );
      }
      if (deps.checkLiveVisibility) {
        const probe = await deps.checkLiveVisibility(resolvedRef);
        if (probe) {
          if (!probe.connected) {
            throw new NativeControlError(
              "NATIVE_ELEMENT_NOT_FOUND",
              `动作未执行：目标元素 ${resolvedRef} 已从 DOM 移除。`
            );
          }
          if (!probe.visible) {
            throw new NativeControlError(
              "NATIVE_ELEMENT_NOT_VISIBLE",
              `动作未执行：目标元素 ${resolvedRef} 当前不可见（${probe.reason || "visibility gate"}）。`
            );
          }
        }
      }
    },
    reobserve: async () => {
      const fresh = await deps.observeFresh();
      return {
        version: fresh.version,
        snapshotGeneration: deps.getGeneration(),
        candidates: toActCandidates(fresh)
      };
    },
    dispatch: async (observation, resolvedRef) => {
      if (input.kind === "upload") {
        return deps.uploadFiles(resolvedRef!, input.files!);
      }
      return deps.executeAction({
        effect: "edit",
        summary: "外部 Agent 观察门控操作",
        kind: input.kind,
        version: observation.version,
        ...(resolvedRef ? { ref: resolvedRef } : {}),
        ...(input.value !== undefined ? { value: input.value } : {})
      });
    },
    consumeObservation: deps.consumeObservation,
    createStaleError: (message) => new NativeControlError("NATIVE_OBSERVATION_STALE", message),
    createRelocationError: (reason, message) =>
      new NativeControlError(
        "NATIVE_ELEMENT_NOT_FOUND",
        message,
        undefined,
        reason === "ambiguous" ? { validationCode: "ambiguous" } : undefined
      )
  });
}
