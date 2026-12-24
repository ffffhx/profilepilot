import path from "node:path";
import { stat } from "node:fs/promises";
import type { Frame, Locator, Page } from "playwright-core";
import { EngineError, option, required } from "./arguments";
import type { EngineReferences } from "./snapshot";
import { parseBrowserActInput, type BrowserActMetadata } from "../../shared/browser-act-contract";
import {
  runGatedBrowserAct,
  type BrowserActObservationSnapshot
} from "../../shared/browser-act-gate";

export interface EngineActDependencies {
  args: string[];
  references: EngineReferences;
  current: () => { page: Page; frame: Frame };
  interact: (locator: Locator, verb: string, args: string[]) => Promise<unknown>;
}

function snapshotFromReferences(references: EngineReferences): BrowserActObservationSnapshot | undefined {
  if (!references.version || !references.activeGeneration) return undefined;
  return {
    version: references.version,
    snapshotGeneration: references.activeGeneration,
    candidates: references.candidates()
  };
}

async function assertLocatorVisible(locator: Locator, ref: string): Promise<void> {
  if (typeof locator.isVisible === "function") {
    const visible = await locator.isVisible();
    if (!visible) {
      throw new EngineError(
        `动作未执行：目标元素 ${ref} 当前不可见（visibility gate）。`,
        "BROWSER_ELEMENT_NOT_VISIBLE"
      );
    }
  }
  if (typeof locator.boundingBox === "function") {
    const box = await locator.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) {
      throw new EngineError(
        `动作未执行：目标元素 ${ref} 缺少可见布局区域（visibility gate）。`,
        "BROWSER_ELEMENT_NOT_VISIBLE"
      );
    }
  }
}

export async function executeEngineBrowserAct(
  deps: EngineActDependencies
): Promise<BrowserActMetadata & { action: string; actionOutcome: "completed"; nextStep: "reobserve" }> {
  const input = parseBrowserActInput(
    JSON.parse(required(option(deps.args, "--params"), "--params")),
    "BROWSER_INVALID_ARGUMENTS"
  );

  // Validate upload files before touching observation state or dispatch.
  if (input.kind === "upload") {
    for (const file of input.files!) {
      if (!path.isAbsolute(file) || !(await stat(file).catch(() => undefined))?.isFile()) {
        throw new EngineError("upload.files 必须指向已有的绝对文件路径。", "BROWSER_INVALID_ARGUMENTS");
      }
    }
  }

  let validatedLocator: Locator | undefined;

  const { metadata } = await runGatedBrowserAct({
    input,
    getObservation: () => snapshotFromReferences(deps.references),
    validateBeforeDispatch: async (_observation, resolvedRef) => {
      validatedLocator = undefined;
      if (!resolvedRef) return;
      const { page, frame } = deps.current();
      const locator = deps.references.locator(page, frame, resolvedRef);
      if (input.requireVisible) {
        await assertLocatorVisible(locator, resolvedRef);
      }
      validatedLocator = locator;
    },
    reobserve: async () => {
      const { page, frame } = deps.current();
      const fresh = await deps.references.snapshot(page, frame, []);
      return {
        version: fresh.version,
        snapshotGeneration: fresh.snapshotGeneration,
        candidates: Object.entries(fresh.refs).map(([ref, info]) => ({
          ref,
          role: info.role,
          name: info.name,
          label: info.name
        }))
      };
    },
    dispatch: async (_observation, resolvedRef) => {
      const { page, frame } = deps.current();
      const locator = resolvedRef
        ? validatedLocator ?? deps.references.locator(page, frame, resolvedRef)
        : undefined;
      if (input.kind === "press") {
        if (locator) await locator.press(input.value!);
        else await page.keyboard.press(input.value!);
        return;
      }
      if (input.kind === "scroll") {
        const direction = input.value || "down";
        const delta = { up: [0, -600], down: [0, 600], left: [-600, 0], right: [600, 0] }[direction]!;
        if (locator) {
          await locator.evaluate((el, [left, top]) => el.scrollBy({ left, top, behavior: "instant" }), delta);
        } else {
          await frame.evaluate(([left, top]) => window.scrollBy({ left, top, behavior: "instant" }), delta);
        }
        return;
      }
      await deps.interact(
        locator!,
        input.kind,
        input.kind === "upload" ? input.files! : input.value !== undefined ? [input.value] : []
      );
    },
    consumeObservation: () => deps.references.clear(),
    createStaleError: (message) => new EngineError(message, "BROWSER_STALE_REF"),
    createRelocationError: (reason, message) =>
      new EngineError(
        message,
        "BROWSER_ELEMENT_NOT_FOUND",
        reason === "ambiguous" ? { validationCode: "ambiguous" } : undefined
      )
  });

  return {
    action: input.kind,
    actionOutcome: "completed",
    nextStep: "reobserve",
    ...metadata
  };
}
