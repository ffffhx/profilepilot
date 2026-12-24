import { createHash } from "node:crypto";
import { z } from "zod";
import { isValidVaultAlias } from "../vault/types";
import {
  FLOW_EFFECTS,
  FLOW_HEAL_POLICIES,
  FLOW_HEAL_TIERS,
  FLOW_IR_VERSION,
  FLOW_ON_ERROR_POLICIES,
  FLOW_PARAM_TYPES,
  FLOW_ROUTES,
  FLOW_SCHEMA_VERSION_V1,
  FLOW_STATUSES,
  type BrowserLocator,
  type DesktopLocator,
  type ElectronLocator,
  type FlowCondition,
  type FlowEffect,
  type FlowHealBudget,
  type FlowHealHistoryEntry,
  type FlowHealPolicy,
  type FlowHealTier,
  type FlowIRv1,
  type FlowLocator,
  type FlowOnErrorPolicy,
  type FlowParameterDef,
  type FlowParameterType,
  type FlowPostcondition,
  type FlowRetryPolicy,
  type FlowRoute,
  type FlowSideEffectGate,
  type FlowStatus,
  type FlowStep,
  type FlowStepExtract,
  type FlowStepOp,
  type FlowValidationIssue,
  type FlowValidationResult,
  type FlowWhenPresent,
  type GpuiLocator,
  type PhoneLocator,
  type RemoteLocator
} from "../../shared/flows";

export {
  FLOW_EFFECTS,
  FLOW_HEAL_POLICIES,
  FLOW_HEAL_TIERS,
  FLOW_IR_VERSION,
  FLOW_ON_ERROR_POLICIES,
  FLOW_PARAM_TYPES,
  FLOW_ROUTES,
  FLOW_SCHEMA_VERSION_V1,
  FLOW_STATUSES,
  type BrowserLocator,
  type DesktopLocator,
  type ElectronLocator,
  type FlowCondition,
  type FlowEffect,
  type FlowHealBudget,
  type FlowHealHistoryEntry,
  type FlowHealPolicy,
  type FlowHealTier,
  type FlowIRv1,
  type FlowLocator,
  type FlowOnErrorPolicy,
  type FlowParameterDef,
  type FlowParameterType,
  type FlowPostcondition,
  type FlowRetryPolicy,
  type FlowRoute,
  type FlowSideEffectGate,
  type FlowStatus,
  type FlowStep,
  type FlowStepExtract,
  type FlowStepOp,
  type FlowValidationIssue,
  type FlowValidationResult,
  type FlowWhenPresent,
  type GpuiLocator,
  type PhoneLocator,
  type RemoteLocator
};

export const SAFE_FLOW_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const SAFE_STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
export const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
export const FLOW_MAX_BRANCH_DEPTH = 6;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Supports:
 * - {{secret:vault/<alias>}} (local zero-plaintext credential vault)
 * - {{totp:vault/<alias>}} (local credential vault dynamic RFC6238 TOTP)
 * - {{secret:slotName}} (ephemeral in-memory secret slot)
 * - {{inputs.paramName}}
 * - {{vars.varName}} or {{vars.varName.nested.0.id}}
 * - {{paramName}} (v0.1 compat)
 */
export const TEMPLATE_TOKEN_RE =
  /\{\{\s*(?:(secret):vault\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})|(totp):vault\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})|(secret):([a-zA-Z_][a-zA-Z0-9_-]{0,63})|(inputs)\.([a-zA-Z_][a-zA-Z0-9_-]{0,63})|(vars)\.([a-zA-Z_][a-zA-Z0-9_-]{0,63}(?:\.[a-zA-Z0-9_-]{1,64})*)|([a-zA-Z_][a-zA-Z0-9_-]{0,63}))\s*\}\}/g;

const PURE_VAULT_TEMPLATE_RE =
  /^\{\{\s*(secret|totp):vault\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\s*\}\}$/;

export function parsePureVaultTemplate(value: string): { alias: string; totp: boolean } | null {
  const match = PURE_VAULT_TEMPLATE_RE.exec(value.trim());
  if (!match) return null;
  const alias = match[2];
  if (!isValidVaultAlias(alias)) return null;
  return { alias, totp: match[1] === "totp" };
}

export interface FlowSecretFinding {
  path: string;
  code: string;
  reason: string;
  redactedPreview: string;
}

export interface TemplateReference {
  name: string;
  secret: boolean;
  scope: "secret" | "vault_secret" | "vault_totp" | "inputs" | "vars" | "param";
  rootName: string;
  vaultAlias?: string;
  path?: string[];
}

export function isValidFlowName(name: string): boolean {
  return typeof name === "string" && SAFE_FLOW_NAME_RE.test(name) && !WINDOWS_RESERVED_NAME_RE.test(name);
}

const forbiddenCoordKeys = new Set([
  "x",
  "y",
  "toX",
  "toY",
  "clientX",
  "clientY",
  "pageX",
  "pageY",
  "screenX",
  "screenY",
  "coordinates"
]);

function rejectCoordinateFields(obj: Record<string, unknown>, ctx: z.RefinementCtx, basePath: string): void {
  for (const key of Object.keys(obj)) {
    if (forbiddenCoordKeys.has(key) && obj[key] !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [basePath, key],
        message: `locator 禁止包含盲坐标字段 "${key}"；必须使用多锚点语义定位并绑定新鲜 observation.version/ref。`
      });
    }
  }
}

const browserLocatorFields = {
  role: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(300).optional(),
  namePattern: z.string().min(1).max(300).optional(),
  attributes: z.record(z.string().min(1).max(80), z.string().max(500)).optional(),
  semantics: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean()])).optional(),
  frameOrigin: z.string().trim().min(1).max(300).optional(),
  nearText: z.string().trim().min(1).max(300).optional(),
  anchorText: z.string().trim().min(1).max(300).optional(),
  pathHints: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  cssHint: z.string().trim().min(1).max(300).optional(),
  testid: z.string().trim().min(1).max(200).optional()
};

function hasBrowserAnchor(val: Partial<BrowserLocator>): boolean {
  return Boolean(
    val.role ||
      val.name ||
      val.namePattern ||
      (val.attributes && Object.keys(val.attributes).length > 0) ||
      (val.semantics && Object.keys(val.semantics).length > 0) ||
      val.nearText ||
      val.anchorText ||
      val.cssHint ||
      val.testid
  );
}

const browserLocatorSchema = z
  .object(browserLocatorFields)
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "browser");
    if (!hasBrowserAnchor(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "browser locator 至少需要一个语义锚点（role/name/testid/attributes/semantics/nearText/anchorText/cssHint）。"
      });
    }
    if (val.namePattern) {
      try {
        new RegExp(val.namePattern);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["namePattern"], message: "browser.namePattern 不是有效的正则表达式。" });
      }
    }
  });

const electronLocatorSchema = z
  .object({
    ...browserLocatorFields,
    appId: z.string().trim().min(1).max(200).optional(),
    cdpPort: z.number().int().min(1).max(65535).optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "electron");
    if (!hasBrowserAnchor(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "electron locator 至少需要一个语义锚点（role/name/testid/attributes/semantics/nearText/anchorText/cssHint）。"
      });
    }
    if (val.namePattern) {
      try {
        new RegExp(val.namePattern);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["namePattern"], message: "electron.namePattern 不是有效的正则表达式。" });
      }
    }
  });

const desktopLocatorSchema = z
  .object({
    processName: z.string().trim().min(1).max(160).optional(),
    windowTitleRegex: z.string().min(1).max(300).optional(),
    automationId: z.string().trim().min(1).max(300).optional(),
    role: z.string().trim().min(1).max(120).optional(),
    subrole: z.string().trim().min(1).max(120).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    name: z.string().trim().min(1).max(300).optional(),
    text: z.string().trim().min(1).max(500).optional(),
    nearText: z.string().trim().min(1).max(300).optional(),
    pathHints: z.array(z.string().trim().min(1).max(120)).max(12).optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "desktop");
    const hasAnchor = Boolean(val.automationId || val.role || val.subrole || val.title || val.name || val.text || val.nearText);
    if (!hasAnchor) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "desktop locator 至少需要 automationId/role/title/name/text/nearText 之一。" });
    }
    if (val.windowTitleRegex) {
      try {
        new RegExp(val.windowTitleRegex);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["windowTitleRegex"],
          message: "desktop.windowTitleRegex 不是有效的正则表达式。"
        });
      }
    }
  });

const phoneLocatorSchema = z
  .object({
    resourceId: z.string().trim().min(1).max(300).optional(),
    text: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().min(1).max(300).optional(),
    label: z.string().trim().min(1).max(300).optional(),
    className: z.string().trim().min(1).max(200).optional(),
    packageName: z.string().trim().min(1).max(200).optional(),
    nearText: z.string().trim().min(1).max(300).optional(),
    state: z.record(z.string().min(1).max(60), z.boolean()).optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "phone");
    const hasAnchor = Boolean(val.resourceId || val.text || val.description || val.label || val.className || val.nearText);
    if (!hasAnchor) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "phone locator 至少需要 resourceId/text/description/label/className/nearText 之一。" });
    }
  });

const gpuiLocatorSchema = z
  .object({
    targetId: z.string().trim().min(1).max(250).optional(),
    elementId: z.string().trim().min(1).max(300).optional(),
    role: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(300).optional(),
    text: z.string().trim().min(1).max(500).optional(),
    label: z.string().trim().min(1).max(300).optional(),
    nearText: z.string().trim().min(1).max(300).optional(),
    pathHints: z.array(z.string().trim().min(1).max(120)).max(12).optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "gpui");
    const hasAnchor = Boolean(val.elementId || val.role || val.name || val.text || val.label || val.nearText);
    if (!hasAnchor) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "gpui locator 至少需要 elementId/role/name/text/label/nearText 之一。" });
    }
  });

const remoteLocatorSchema = z
  .object({
    targetKind: z.enum(["browser", "window"]).optional(),
    browserId: z.string().trim().min(1).max(200).optional(),
    windowId: z.string().trim().min(1).max(200).optional(),
    role: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(300).optional(),
    text: z.string().trim().min(1).max(500).optional(),
    title: z.string().trim().min(1).max(300).optional(),
    automationId: z.string().trim().min(1).max(300).optional(),
    attributes: z.record(z.string().min(1).max(80), z.string().max(500)).optional(),
    nearText: z.string().trim().min(1).max(300).optional(),
    cssHint: z.string().trim().min(1).max(300).optional(),
    browser: browserLocatorSchema.optional(),
    desktop: desktopLocatorSchema.optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "remote");
    const hasAnchor = Boolean(
      val.browser ||
        val.desktop ||
        val.role ||
        val.name ||
        val.text ||
        val.title ||
        val.automationId ||
        (val.attributes && Object.keys(val.attributes).length > 0) ||
        val.nearText ||
        val.cssHint
    );
    if (!hasAnchor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "remote locator 至少需要 browser/desktop 子定位器或 role/name/text/title/automationId/attributes/nearText/cssHint 之一。"
      });
    }
  });

export const flowLocatorSchema = z
  .object({
    browser: browserLocatorSchema.optional(),
    electron: electronLocatorSchema.optional(),
    desktop: desktopLocatorSchema.optional(),
    phone: phoneLocatorSchema.optional(),
    gpui: gpuiLocatorSchema.optional(),
    remote: remoteLocatorSchema.optional()
  })
  .passthrough()
  .superRefine((val, ctx) => {
    rejectCoordinateFields(val as Record<string, unknown>, ctx, "locator");
    if (!val.browser && !val.electron && !val.desktop && !val.phone && !val.gpui && !val.remote) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "locator 必须至少包含 browser、electron、desktop、phone、gpui 或 remote 之一。"
      });
    }
  });

const flowParamDefSchema = z
  .object({
    type: z.enum(FLOW_PARAM_TYPES),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    description: z.string().max(400).optional(),
    pattern: z.string().max(300).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    maxLength: z.number().int().min(1).max(16384).optional(),
    values: z.array(z.string().min(1).max(200)).max(200).optional(),
    secret: z.boolean().optional()
  })
  .strict()
  .superRefine((def, ctx) => {
    if (def.type === "enum" && (!def.values || def.values.length === 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["values"], message: "enum 参数必须提供非空 values 列表。" });
    }
    if (def.pattern) {
      try {
        new RegExp(def.pattern);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pattern"], message: "参数 pattern 不是有效的正则表达式。" });
      }
    }
    if (def.secret && def.default !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "secret 参数禁止配置明文 default 值。" });
    }
  });

const flowExtractModeEnum = z.enum(["text", "value", "attribute", "url", "json", "regex"]);

const flowStepExtractSchema = z
  .object({
    as: z.string().regex(SAFE_IDENTIFIER_RE),
    mode: flowExtractModeEnum.optional(),
    attribute: z.string().min(1).max(100).optional(),
    regex: z.string().min(1).max(400).optional(),
    jsonPath: z.string().min(1).max(300).optional(),
    secret: z.boolean().optional()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.regex) {
      try {
        new RegExp(val.regex);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["regex"], message: "extract.regex 不是有效的正则表达式。" });
      }
    }
  });

const flowRetryPolicySchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(5),
    backoffMs: z.number().int().min(0).max(30_000).optional(),
    maxBackoffMs: z.number().int().min(0).max(60_000).optional(),
    backoffMultiplier: z.number().min(1).max(10).optional()
  })
  .strict();

const flowSideEffectGateSchema = z
  .object({
    enabled: z.boolean(),
    category: z.enum(["submit", "payment", "send", "delete", "custom"]).optional(),
    reason: z.string().max(400).optional()
  })
  .strict();

const flowConditionSchema = z
  .object({
    route: z.enum(FLOW_ROUTES).optional(),
    elementExists: z.union([z.boolean(), flowLocatorSchema]).optional(),
    locator: flowLocatorSchema.optional(),
    textAppears: z.string().min(1).max(500).optional(),
    textMatches: z.string().min(1).max(500).optional(),
    urlMatches: z.string().min(1).max(500).optional(),
    varName: z.string().min(1).max(128).optional(),
    operator: z.enum(["eq", "neq", "contains", "matches", "exists", "gt", "lt"]).optional(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    not: z.boolean().optional()
  })
  .strict()
  .superRefine((cond, ctx) => {
    const hasCheck = Boolean(
      cond.elementExists !== undefined ||
        cond.locator ||
        cond.textAppears ||
        cond.textMatches ||
        cond.urlMatches ||
        cond.varName
    );
    if (!hasCheck) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "condition 至少需要 elementExists / locator / textAppears / textMatches / urlMatches / varName 之一。"
      });
    }
    if (cond.textMatches) {
      try {
        new RegExp(cond.textMatches);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["textMatches"], message: "condition.textMatches 不是有效的正则表达式。" });
      }
    }
    if (cond.urlMatches && !/\{\{/.test(cond.urlMatches)) {
      try {
        new RegExp(cond.urlMatches);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["urlMatches"], message: "condition.urlMatches 不是有效的正则表达式。" });
      }
    }
    if (cond.operator === "matches" && typeof cond.value === "string" && !/\{\{/.test(cond.value)) {
      try {
        new RegExp(cond.value);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "condition.value (matches) 不是有效的正则表达式。" });
      }
    }
  });

const flowWhenPresentSchema = z
  .object({
    route: z.enum(FLOW_ROUTES).optional(),
    textAppears: z.string().min(1).max(500).optional(),
    urlMatches: z.string().min(1).max(500).optional(),
    elementExists: z.boolean().optional(),
    locator: flowLocatorSchema.optional()
  })
  .strict();

const flowPostconditionSchema = z
  .object({
    urlMatches: z.string().min(1).max(500).optional(),
    textAppears: z.string().min(1).max(500).optional(),
    textDisappears: z.string().min(1).max(500).optional(),
    elementExists: z.union([z.boolean(), flowLocatorSchema]).optional(),
    elementDisappears: z.union([z.boolean(), flowLocatorSchema]).optional(),
    fieldValueEquals: z.string().max(4096).optional(),
    downloadRegistered: z.boolean().optional(),
    timeoutMs: z.number().int().min(50).max(120_000).optional()
  })
  .strict();

const flowStepOpSchema: z.ZodType<FlowStepOp> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("open"), url: z.string().trim().min(1).max(2048) }).strict(),
    z.object({ kind: z.literal("click"), button: z.enum(["left", "right", "middle"]).optional(), double: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal("fill"), value: z.string().max(16384), clearFirst: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal("type"), value: z.string().max(4096), clearFirst: z.boolean().optional() }).strict(),
    z.object({ kind: z.literal("select"), value: z.string().max(1024) }).strict(),
    z.object({ kind: z.literal("check") }).strict(),
    z.object({ kind: z.literal("uncheck") }).strict(),
    z.object({ kind: z.literal("hover") }).strict(),
    z.object({ kind: z.literal("focus") }).strict(),
    z.object({ kind: z.literal("invoke") }).strict(),
    z
      .object({
        kind: z.literal("press"),
        key: z.string().min(1).max(40).optional(),
        keys: z.array(z.string().min(1).max(40)).min(1).max(5).optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("scroll"),
        direction: z.enum(["up", "down", "left", "right", "forward", "backward"]).optional(),
        amount: z.number().int().min(1).max(5000).optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("wait"),
        timeoutMs: z.number().int().min(50).max(120_000).optional(),
        textAppears: z.string().max(500).optional(),
        urlMatches: z.string().max(500).optional(),
        elementExists: z.boolean().optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("wait_for"),
        timeoutMs: z.number().int().min(50).max(120_000).optional(),
        pollIntervalMs: z.number().int().min(50).max(30_000).optional(),
        textAppears: z.string().max(500).optional(),
        textMatches: z.string().max(500).optional(),
        urlMatches: z.string().max(500).optional(),
        elementExists: z.boolean().optional(),
        locator: flowLocatorSchema.optional(),
        varName: z.string().min(1).max(128).optional(),
        value: z.union([z.string(), z.number(), z.boolean()]).optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("extract"),
        as: z.string().regex(SAFE_IDENTIFIER_RE),
        mode: flowExtractModeEnum.optional(),
        attribute: z.string().min(1).max(100).optional(),
        regex: z.string().min(1).max(400).optional(),
        jsonPath: z.string().min(1).max(300).optional(),
        secret: z.boolean().optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("site"),
        operation: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}\.[a-z0-9][a-z0-9_-]{0,39}$/),
        preset: z.string().min(1).max(80).optional(),
        params: z.record(z.string(), z.unknown()).optional(),
        as: z.string().regex(SAFE_IDENTIFIER_RE).optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("sms.wait_code"),
        device: z.string().trim().min(1).max(120).optional(),
        senderPattern: z.string().min(1).max(200).optional(),
        query: z.string().min(1).max(200).optional(),
        timeoutSec: z.number().int().min(1).max(300).optional(),
        codePattern: z.string().min(1).max(200).optional(),
        bindSecretSlot: z.string().regex(SAFE_IDENTIFIER_RE).optional(),
        bindVar: z.string().regex(SAFE_IDENTIFIER_RE).optional()
      })
      .strict(),
    z
      .object({
        kind: z.literal("branch"),
        condition: flowConditionSchema,
        thenSteps: z.array(flowStepSchema).min(1).max(100),
        elseSteps: z.array(flowStepSchema).max(100).optional()
      })
      .strict()
  ])
);

const flowStepSchema: z.ZodType<FlowStep> = z.lazy(() =>
  z
    .object({
      id: z.string().regex(SAFE_STEP_ID_RE),
      route: z.enum(FLOW_ROUTES),
      effect: z.enum(FLOW_EFFECTS),
      healPolicy: z.enum(FLOW_HEAL_POLICIES),
      optional: z.boolean().optional(),
      whenPresent: flowWhenPresentSchema.optional(),
      intent: z.string().trim().min(1).max(400),
      locator: flowLocatorSchema.optional(),
      op: flowStepOpSchema,
      extract: flowStepExtractSchema.optional(),
      retry: flowRetryPolicySchema.optional(),
      onError: z.enum(FLOW_ON_ERROR_POLICIES).optional(),
      sideEffectGate: flowSideEffectGateSchema.optional(),
      postcondition: flowPostconditionSchema.optional()
    })
    .strict()
);

const flowHealHistoryEntrySchema = z
  .object({
    id: z.string().min(1).max(120),
    timestamp: z.string().max(64),
    runId: z.string().min(1).max(120),
    stepId: z.string().regex(SAFE_STEP_ID_RE),
    route: z.enum(FLOW_ROUTES),
    tier: z.enum(FLOW_HEAL_TIERS),
    confidence: z.number().min(0).max(1),
    previousLocator: flowLocatorSchema.optional(),
    healedLocator: flowLocatorSchema,
    reason: z.string().max(500),
    writtenBack: z.boolean(),
    patchId: z.string().max(120).optional()
  })
  .strict();

export const flowIRv1Schema = z
  .object({
    version: z.literal(FLOW_IR_VERSION),
    schemaVersion: z.enum(["0.1", "1.0"]).optional(),
    name: z.string().refine(isValidFlowName, "Flow 名称必须匹配 ^[a-z0-9][a-z0-9._-]{0,79}$ 且不能是系统保留名。"),
    description: z.string().max(600).optional(),
    revision: z.string().trim().min(1).max(128).default("sha256:pending"),
    flowVersion: z.number().int().min(1).max(100_000).optional(),
    status: z.enum(FLOW_STATUSES).default("stable"),
    allowedOrigins: z.array(z.string().trim().min(1).max(300)).max(64).default([]),
    parameters: z.record(z.string().regex(SAFE_IDENTIFIER_RE), flowParamDefSchema).default({}),
    healBudget: z
      .object({
        maxStepsPerRun: z.number().int().min(0).max(10).default(2),
        maxRetriesPerStep: z.number().int().min(0).max(3).default(1)
      })
      .strict()
      .default({ maxStepsPerRun: 2, maxRetriesPerStep: 1 }),
    steps: z.array(flowStepSchema).min(1).max(200),
    healHistory: z.array(flowHealHistoryEntrySchema).max(200).optional(),
    createdAt: z.string().max(64).optional(),
    updatedAt: z.string().max(64).optional(),
    metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean()])).optional()
  })
  .strict();

const LOCATOR_REQUIRED_OPS = new Set([
  "click",
  "fill",
  "type",
  "select",
  "check",
  "uncheck",
  "hover",
  "focus",
  "invoke"
]);

const OPEN_ALLOWED_ROUTES = new Set<FlowRoute>(["browser", "electron", "remote"]);

function normalizeGateValue(raw: unknown): unknown {
  if (typeof raw === "boolean") {
    return { enabled: raw };
  }
  return raw;
}

function normalizeStepInput(rawStep: unknown): unknown {
  if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) return rawStep;
  const src = rawStep as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };

  // Normalize snake_case aliases cleanly before Zod strict validation
  if ("on_error" in out) {
    if (out.onError === undefined) out.onError = out.on_error;
    delete out.on_error;
  }
  if ("side_effect_gate" in out) {
    if (out.sideEffectGate === undefined) out.sideEffectGate = normalizeGateValue(out.side_effect_gate);
    delete out.side_effect_gate;
  } else if ("sideEffectGate" in out) {
    out.sideEffectGate = normalizeGateValue(out.sideEffectGate);
  }

  if (out.op && typeof out.op === "object" && !Array.isArray(out.op)) {
    const op = { ...(out.op as Record<string, unknown>) };
    if (op.kind === "sms.wait_code") {
      if (!op.bindSecretSlot && typeof op.bindVar === "string" && op.bindVar.trim()) {
        op.bindSecretSlot = op.bindVar;
      }
    } else if (op.kind === "branch") {
      if (Array.isArray(op.thenSteps)) {
        op.thenSteps = op.thenSteps.map(normalizeStepInput);
      }
      if (Array.isArray(op.elseSteps)) {
        op.elseSteps = op.elseSteps.map(normalizeStepInput);
      }
    }
    out.op = op;
  }
  return out;
}

export function normalizeFlowInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = { ...src };
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.map(normalizeStepInput);
  }
  return out;
}

/** Canonical JSON with sorted keys for deterministic SHA-256 revisions. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter(key => record[key] !== undefined)
    .sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function computeFlowRevision(flow: Omit<FlowIRv1, "revision"> & { revision?: string }): string {
  const { revision: _ignored, updatedAt: _u, ...stableBody } = flow;
  const digest = createHash("sha256").update(canonicalJson(stableBody)).digest("hex");
  return `sha256:${digest}`;
}

export function isValidOriginEntry(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    return parsed.origin === origin.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

export function isOriginAllowed(rawUrl: string, allowedOrigins: string[]): boolean {
  if (!allowedOrigins.length) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return false;
  const candidateOrigin = parsed.origin.toLowerCase();
  return allowedOrigins.some(entry => {
    try {
      return new URL(entry).origin.toLowerCase() === candidateOrigin;
    } catch {
      return false;
    }
  });
}

/** Traverse nested objects/arrays using dot-separated path (e.g. "data.items.0.id"). */
export function resolveJsonPath(root: unknown, pathSpec: string | string[]): unknown {
  const segments = Array.isArray(pathSpec)
    ? pathSpec
    : pathSpec
        .replace(/^\$\.?/, "")
        .replace(/\[(\d+)\]/g, ".$1")
        .split(".")
        .map(s => s.trim())
        .filter(Boolean);
  let cur: unknown = root;
  for (const seg of segments) {
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur === "string") {
      try {
        cur = JSON.parse(cur);
      } catch {
        return undefined;
      }
    }
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(seg)) return undefined;
      cur = cur[Number(seg)];
    } else if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(rec, seg)) return undefined;
      cur = rec[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Collect all unique routes used across a flow (including nested branches). */
export function collectFlowRoutes(flow: Pick<FlowIRv1, "steps">): FlowRoute[] {
  const routes: FlowRoute[] = [];
  const seen = new Set<FlowRoute>();
  const add = (r?: FlowRoute) => {
    if (r && !seen.has(r)) {
      seen.add(r);
      routes.push(r);
    }
  };
  const walk = (steps: FlowStep[]) => {
    for (const step of steps || []) {
      add(step.route);
      if (step.whenPresent?.route) add(step.whenPresent.route);
      if (step.op?.kind === "branch") {
        if (step.op.condition?.route) add(step.op.condition.route);
        walk(step.op.thenSteps || []);
        if (step.op.elseSteps) walk(step.op.elseSteps);
      }
    }
  };
  walk(flow.steps || []);
  return routes;
}

// Secret / credential detection patterns
const SECRET_VALUE_PATTERNS: Array<{ code: string; regex: RegExp; reason: string }> = [
  {
    code: "FLOW_SECRET_JWT",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    reason: "检测到疑似明文 JWT Token，禁止固化在 Flow 定义中。"
  },
  {
    code: "FLOW_SECRET_BEARER",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i,
    reason: "检测到疑似明文 Bearer 凭据，禁止固化在 Flow 定义中。"
  },
  {
    code: "FLOW_SECRET_API_KEY",
    regex:
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,})\b/,
    reason: "检测到疑似明文 API Key / Access Key，禁止固化在 Flow 定义中。"
  },
  {
    code: "FLOW_SECRET_PRIVATE_KEY",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    reason: "检测到疑似私钥内容，禁止固化在 Flow 定义中。"
  }
];

const SENSITIVE_FIELD_CONTEXT_RE = /(?:password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?key|pin|密码|口令|密钥|令牌)/i;
const OTP_FIELD_CONTEXT_RE = /(?:otp|sms|verify|verification|2fa|mfa|captcha|code|验证码|动态码|校验码)/i;
const URL_SECRET_QUERY_RE = /[?&](?:token|access_token|id_token|api_key|apikey|password|passwd|secret|auth|session_token|otp)=([^&#]+)/i;

function isPlaceholderOnly(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return /^(?:\{\{\s*(?:secret:vault\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}|totp:vault\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}|secret:[a-zA-Z_][a-zA-Z0-9_-]{0,63}|inputs\.[a-zA-Z_][a-zA-Z0-9_-]{0,63}|vars\.[a-zA-Z_][a-zA-Z0-9_-]{0,63}(?:\.[a-zA-Z0-9_-]{1,64})*|[a-zA-Z_][a-zA-Z0-9_-]{0,63})\s*\}\})+$/.test(
    trimmed
  );
}

function redactPreview(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) return "****";
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

export function detectSensitiveValue(
  value: string,
  contextHint = "",
  isPasswordInput = false
): { code: string; reason: string; suggestedSlot: string; redactedPreview: string } | null {
  if (typeof value !== "string" || !value.trim()) return null;
  if (isPlaceholderOnly(value)) return null;

  // Strip template tokens before scanning literal parts
  const literalPart = value.replace(new RegExp(TEMPLATE_TOKEN_RE.source, "g"), "").trim();
  if (!literalPart) return null;

  for (const rule of SECRET_VALUE_PATTERNS) {
    if (rule.regex.test(literalPart)) {
      return {
        code: rule.code,
        reason: rule.reason,
        suggestedSlot: rule.code === "FLOW_SECRET_JWT" || rule.code === "FLOW_SECRET_BEARER" ? "auth_token" : "api_secret",
        redactedPreview: redactPreview(literalPart)
      };
    }
  }

  const urlSecretMatch = URL_SECRET_QUERY_RE.exec(value);
  if (urlSecretMatch && urlSecretMatch[1] && !isPlaceholderOnly(urlSecretMatch[1])) {
    return {
      code: "FLOW_SECRET_URL_PARAM",
      reason: "检测到 URL 查询参数包含疑似明文敏感凭据，请改用运行时参数或 secretSlot。",
      suggestedSlot: "url_secret",
      redactedPreview: redactPreview(urlSecretMatch[1])
    };
  }

  if (isPasswordInput || SENSITIVE_FIELD_CONTEXT_RE.test(contextHint)) {
    return {
      code: "FLOW_SECRET_PASSWORD_LITERAL",
      reason: "检测到密码/敏感凭据字段使用明文输入，禁止固化，请使用 {{secret:...}}。",
      suggestedSlot: /token|key/i.test(contextHint) ? "api_token" : "password",
      redactedPreview: redactPreview(literalPart)
    };
  }

  if (/^\d{6}$/.test(literalPart) && (OTP_FIELD_CONTEXT_RE.test(contextHint) || !contextHint)) {
    return {
      code: "FLOW_SECRET_OTP_LITERAL",
      reason: "检测到疑似明文 6 位验证码，禁止固化，请使用 sms.wait_code 绑定 {{secret:otp_code}}。",
      suggestedSlot: "otp_code",
      redactedPreview: redactPreview(literalPart)
    };
  }

  return null;
}

function stepContextHint(step: FlowStep): { hint: string; isPasswordInput: boolean } {
  const parts: string[] = [step.id, step.intent];
  let isPasswordInput = false;
  const browserLike = step.locator?.browser || step.locator?.electron || step.locator?.remote?.browser;
  if (browserLike) {
    if (browserLike.name) parts.push(browserLike.name);
    if (browserLike.nearText) parts.push(browserLike.nearText);
    if (browserLike.anchorText) parts.push(browserLike.anchorText);
    if (browserLike.testid) parts.push(browserLike.testid);
    if (browserLike.attributes) {
      for (const [k, v] of Object.entries(browserLike.attributes)) {
        parts.push(`${k}=${v}`);
        if (k.toLowerCase() === "type" && v.toLowerCase() === "password") isPasswordInput = true;
      }
    }
  }
  const desktopLike = step.locator?.desktop || step.locator?.remote?.desktop;
  if (desktopLike) {
    if (desktopLike.name) parts.push(desktopLike.name);
    if (desktopLike.title) parts.push(desktopLike.title);
    if (desktopLike.automationId) parts.push(desktopLike.automationId);
    if (desktopLike.role && /password|secure/i.test(desktopLike.role)) isPasswordInput = true;
  }
  if (step.locator?.phone) {
    const p = step.locator.phone;
    if (p.resourceId) parts.push(p.resourceId);
    if (p.text) parts.push(p.text);
    if (p.description) parts.push(p.description);
    if (p.label) parts.push(p.label);
  }
  if (step.locator?.gpui) {
    const g = step.locator.gpui;
    if (g.elementId) parts.push(g.elementId);
    if (g.name) parts.push(g.name);
    if (g.text) parts.push(g.text);
    if (g.label) parts.push(g.label);
  }
  if (step.locator?.remote) {
    const r = step.locator.remote;
    if (r.name) parts.push(r.name);
    if (r.title) parts.push(r.title);
    if (r.text) parts.push(r.text);
    if (r.automationId) parts.push(r.automationId);
  }
  return { hint: parts.join(" "), isPasswordInput };
}

function scanStepsSecrets(steps: FlowStep[], basePrefix: string, findings: FlowSecretFinding[]): void {
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepPath = `${basePrefix}[${i}]`;
    const { hint, isPasswordInput } = stepContextHint(step);
    if (step.op.kind === "open") {
      const hit = detectSensitiveValue(step.op.url, `${hint} url`, false);
      if (hit) {
        findings.push({ path: `${stepPath}.op.url`, code: hit.code, reason: hit.reason, redactedPreview: hit.redactedPreview });
      }
    } else if (step.op.kind === "fill" || step.op.kind === "type" || step.op.kind === "select") {
      const hit = detectSensitiveValue(step.op.value, hint, isPasswordInput);
      if (hit) {
        findings.push({ path: `${stepPath}.op.value`, code: hit.code, reason: hit.reason, redactedPreview: hit.redactedPreview });
      }
    } else if (step.op.kind === "branch") {
      scanStepsSecrets(step.op.thenSteps, `${stepPath}.op.thenSteps`, findings);
      if (step.op.elseSteps) {
        scanStepsSecrets(step.op.elseSteps, `${stepPath}.op.elseSteps`, findings);
      }
    }
    if (step.postcondition?.fieldValueEquals) {
      const hit = detectSensitiveValue(step.postcondition.fieldValueEquals, hint, isPasswordInput);
      if (hit) {
        findings.push({
          path: `${stepPath}.postcondition.fieldValueEquals`,
          code: hit.code,
          reason: hit.reason,
          redactedPreview: hit.redactedPreview
        });
      }
    }
  }
}

export function scanFlowSecrets(flow: FlowIRv1): FlowSecretFinding[] {
  const findings: FlowSecretFinding[] = [];
  for (const [paramName, def] of Object.entries(flow.parameters || {})) {
    if (def.default !== undefined && typeof def.default === "string") {
      const hit = detectSensitiveValue(def.default, paramName, Boolean(def.secret));
      if (hit) {
        findings.push({
          path: `parameters.${paramName}.default`,
          code: hit.code,
          reason: hit.reason,
          redactedPreview: hit.redactedPreview
        });
      }
    }
  }
  scanStepsSecrets(flow.steps || [], "steps", findings);
  return findings;
}

export function extractTemplateReferences(text: string): TemplateReference[] {
  const refs: TemplateReference[] = [];
  const regex = new RegExp(TEMPLATE_TOKEN_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1] && match[2]) {
      refs.push({ secret: true, scope: "vault_secret", name: `vault/${match[2]}`, rootName: `vault/${match[2]}`, vaultAlias: match[2] });
    } else if (match[3] && match[4]) {
      refs.push({ secret: true, scope: "vault_totp", name: `vault/${match[4]}`, rootName: `vault/${match[4]}`, vaultAlias: match[4] });
    } else if (match[5] && match[6]) {
      refs.push({ secret: true, scope: "secret", name: match[6], rootName: match[6] });
    } else if (match[7] && match[8]) {
      refs.push({ secret: false, scope: "inputs", name: match[8], rootName: match[8] });
    } else if (match[9] && match[10]) {
      const full = match[10];
      const segments = full.split(".");
      refs.push({
        secret: false,
        scope: "vars",
        name: full,
        rootName: segments[0],
        ...(segments.length > 1 ? { path: segments.slice(1) } : {})
      });
    } else if (match[11]) {
      refs.push({ secret: false, scope: "param", name: match[11], rootName: match[11] });
    }
  }
  return refs;
}

function collectStringsForTemplateCheck(step: FlowStep): Array<{ path: string; value: string }> {
  const items: Array<{ path: string; value: string }> = [];
  if (step.op.kind === "open") items.push({ path: "op.url", value: step.op.url });
  if (step.op.kind === "fill" || step.op.kind === "type" || step.op.kind === "select") {
    items.push({ path: "op.value", value: step.op.value });
  }
  if (step.op.kind === "wait") {
    if (step.op.textAppears) items.push({ path: "op.textAppears", value: step.op.textAppears });
    if (step.op.urlMatches) items.push({ path: "op.urlMatches", value: step.op.urlMatches });
  }
  if (step.op.kind === "wait_for") {
    if (step.op.textAppears) items.push({ path: "op.textAppears", value: step.op.textAppears });
    if (step.op.textMatches) items.push({ path: "op.textMatches", value: step.op.textMatches });
    if (step.op.urlMatches) items.push({ path: "op.urlMatches", value: step.op.urlMatches });
    if (typeof step.op.value === "string") items.push({ path: "op.value", value: step.op.value });
  }
  if (step.op.kind === "branch") {
    const cond = step.op.condition;
    if (cond.textAppears) items.push({ path: "op.condition.textAppears", value: cond.textAppears });
    if (cond.textMatches) items.push({ path: "op.condition.textMatches", value: cond.textMatches });
    if (cond.urlMatches) items.push({ path: "op.condition.urlMatches", value: cond.urlMatches });
    if (typeof cond.value === "string") items.push({ path: "op.condition.value", value: cond.value });
  }
  if (step.postcondition?.urlMatches) items.push({ path: "postcondition.urlMatches", value: step.postcondition.urlMatches });
  if (step.postcondition?.textAppears) items.push({ path: "postcondition.textAppears", value: step.postcondition.textAppears });
  if (step.postcondition?.textDisappears) items.push({ path: "postcondition.textDisappears", value: step.postcondition.textDisappears });
  if (step.postcondition?.fieldValueEquals) items.push({ path: "postcondition.fieldValueEquals", value: step.postcondition.fieldValueEquals });
  if (step.whenPresent?.textAppears) items.push({ path: "whenPresent.textAppears", value: step.whenPresent.textAppears });
  if (step.whenPresent?.urlMatches) items.push({ path: "whenPresent.urlMatches", value: step.whenPresent.urlMatches });
  return items;
}

export function validateFlow(input: unknown): FlowValidationResult {
  const errors: FlowValidationIssue[] = [];
  const warnings: FlowValidationIssue[] = [];

  const normalized = normalizeFlowInput(input);
  const parsed = flowIRv1Schema.safeParse(normalized);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push({
        path: issue.path.join(".") || "flow",
        code: "FLOW_SCHEMA_INVALID",
        message: issue.message
      });
    }
    return { ok: false, errors, warnings };
  }

  const flow = parsed.data as FlowIRv1;

  // Validate allowedOrigins
  for (let i = 0; i < flow.allowedOrigins.length; i++) {
    if (!isValidOriginEntry(flow.allowedOrigins[i])) {
      errors.push({
        path: `allowedOrigins[${i}]`,
        code: "FLOW_INVALID_ORIGIN",
        message: `allowedOrigins 仅接受标准 http(s) origin，例如 https://example.com，当前为：${flow.allowedOrigins[i]}`
      });
    }
  }

  const seenStepIds = new Set<string>();
  const initialSecretSlots = new Set<string>();
  for (const [paramName, def] of Object.entries(flow.parameters)) {
    if (def.secret) initialSecretSlots.add(paramName);
  }
  const initialVars = new Set<string>();
  let hasBrowserRoute = false;

  const validateStepList = (
    steps: FlowStep[],
    basePrefix: string,
    boundSecretSlots: Set<string>,
    declaredVars: Set<string>,
    depth: number
  ): void => {
    if (depth > FLOW_MAX_BRANCH_DEPTH) {
      errors.push({
        path: basePrefix,
        code: "FLOW_BRANCH_DEPTH_EXCEEDED",
        message: `branch 嵌套深度超过最大限制 (${FLOW_MAX_BRANCH_DEPTH})。`
      });
      return;
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const base = `${basePrefix}[${i}]`;
      if (seenStepIds.has(step.id)) {
        errors.push({ path: `${base}.id`, code: "FLOW_DUPLICATE_STEP_ID", message: `重复的步骤 ID：${step.id}` });
      }
      seenStepIds.add(step.id);

      if (step.route === "browser") hasBrowserRoute = true;

      // Irreversible steps must NEVER allow self-healing
      if (step.effect === "irreversible_critical" && step.healPolicy !== "never") {
        errors.push({
          path: `${base}.healPolicy`,
          code: "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN",
          message: `步骤 "${step.id}" 为 irreversible_critical，healPolicy 必须固定为 "never"。`
        });
      }
      if (step.effect === "irreversible_critical" && step.onError === "heal") {
        errors.push({
          path: `${base}.onError`,
          code: "FLOW_IRREVERSIBLE_HEAL_FORBIDDEN",
          message: `步骤 "${step.id}" 为 irreversible_critical，禁止配置 onError: "heal"。`
        });
      }

      // sms.wait_code must be on phone route and bind at least one slot/var
      if (step.op.kind === "sms.wait_code") {
        if (step.route !== "phone") {
          errors.push({
            path: `${base}.route`,
            code: "FLOW_SMS_ROUTE_MISMATCH",
            message: `sms.wait_code 步骤 "${step.id}" 的 route 必须为 "phone"。`
          });
        }
        if (step.op.senderPattern) {
          try {
            new RegExp(step.op.senderPattern);
          } catch {
            errors.push({ path: `${base}.op.senderPattern`, code: "FLOW_INVALID_REGEX", message: "senderPattern 不是有效的正则表达式。" });
          }
        }
        if (step.op.codePattern) {
          try {
            new RegExp(step.op.codePattern);
          } catch {
            errors.push({ path: `${base}.op.codePattern`, code: "FLOW_INVALID_REGEX", message: "codePattern 不是有效的正则表达式。" });
          }
        }
        if (!step.op.bindSecretSlot && !step.op.bindVar) {
          errors.push({
            path: `${base}.op`,
            code: "FLOW_SMS_BIND_REQUIRED",
            message: `sms.wait_code 步骤 "${step.id}" 必须指定 bindSecretSlot 或 bindVar。`
          });
        }
        if (step.op.bindSecretSlot) {
          boundSecretSlots.add(step.op.bindSecretSlot);
          declaredVars.add(step.op.bindSecretSlot);
        }
        if (step.op.bindVar) {
          boundSecretSlots.add(step.op.bindVar);
          declaredVars.add(step.op.bindVar);
        }
      }

      // open allowed on browser, electron, remote
      if (step.op.kind === "open" && !OPEN_ALLOWED_ROUTES.has(step.route)) {
        errors.push({
          path: `${base}.route`,
          code: "FLOW_OPEN_ROUTE_MISMATCH",
          message: `open 步骤 "${step.id}" 的 route 必须为 "browser"、"electron" 或 "remote"。`
        });
      }

      // press must specify key or keys
      if (step.op.kind === "press" && !step.op.key && (!step.op.keys || step.op.keys.length === 0)) {
        errors.push({
          path: `${base}.op`,
          code: "FLOW_PRESS_KEY_REQUIRED",
          message: `press 步骤 "${step.id}" 必须提供 key 或 keys。`
        });
      }

      // wait_for regex checks
      if (step.op.kind === "wait_for") {
        if (step.op.textMatches && !/\{\{/.test(step.op.textMatches)) {
          try {
            new RegExp(step.op.textMatches);
          } catch {
            errors.push({ path: `${base}.op.textMatches`, code: "FLOW_INVALID_REGEX", message: "wait_for.textMatches 不是有效的正则表达式。" });
          }
        }
        if (step.op.urlMatches && !/\{\{/.test(step.op.urlMatches)) {
          try {
            new RegExp(step.op.urlMatches);
          } catch {
            errors.push({ path: `${base}.op.urlMatches`, code: "FLOW_INVALID_REGEX", message: "wait_for.urlMatches 不是有效的正则表达式。" });
          }
        }
      }

      // extract op regex check
      if (step.op.kind === "extract" && step.op.regex) {
        try {
          new RegExp(step.op.regex);
        } catch {
          errors.push({ path: `${base}.op.regex`, code: "FLOW_INVALID_REGEX", message: "extract.regex 不是有效的正则表达式。" });
        }
      }

      // Targeting ops require a route-matching locator
      if (LOCATOR_REQUIRED_OPS.has(step.op.kind)) {
        const routeLocator = step.locator?.[step.route];
        if (!routeLocator) {
          errors.push({
            path: `${base}.locator`,
            code: "FLOW_LOCATOR_REQUIRED",
            message: `步骤 "${step.id}" (${step.op.kind}) 必须提供匹配 route "${step.route}" 的多锚点 locator。`
          });
        }
      }

      // Check template references against declared inputs, vars, and secretSlots
      for (const item of collectStringsForTemplateCheck(step)) {
        for (const ref of extractTemplateReferences(item.value)) {
          if (ref.scope === "vault_secret" || ref.scope === "vault_totp") {
            if (!ref.vaultAlias || !isValidVaultAlias(ref.vaultAlias)) {
              errors.push({
                path: `${base}.${item.path}`,
                code: "FLOW_INVALID_VAULT_ALIAS",
                message: `无效的本地凭据保险箱别名：${ref.name}。`
              });
            }
          } else if (ref.scope === "secret") {
            if (!boundSecretSlots.has(ref.rootName)) {
              errors.push({
                path: `${base}.${item.path}`,
                code: "FLOW_UNKNOWN_SECRET_SLOT",
                message: `引用了未绑定的密钥槽 {{secret:${ref.rootName}}}（请先通过 sms.wait_code 绑定或声明 secret: true 参数）。`
              });
            }
          } else if (ref.scope === "inputs") {
            if (!Object.prototype.hasOwnProperty.call(flow.parameters, ref.rootName)) {
              errors.push({
                path: `${base}.${item.path}`,
                code: "FLOW_UNKNOWN_PARAMETER",
                message: `引用了未声明的输入参数 {{inputs.${ref.rootName}}}。`
              });
            }
          } else if (ref.scope === "vars") {
            if (!declaredVars.has(ref.rootName) && !boundSecretSlots.has(ref.rootName)) {
              errors.push({
                path: `${base}.${item.path}`,
                code: "FLOW_UNKNOWN_VAR",
                message: `引用了未提取的运行时变量 {{vars.${ref.name}}}（请先在前面步骤通过 extract / site.as / sms.wait_code 产生）。`
              });
            }
          } else if (
            !Object.prototype.hasOwnProperty.call(flow.parameters, ref.rootName) &&
            !declaredVars.has(ref.rootName)
          ) {
            errors.push({
              path: `${base}.${item.path}`,
              code: "FLOW_UNKNOWN_PARAMETER",
              message: `引用了未声明的参数 {{${ref.name}}}。`
            });
          }
        }
      }

      // Static open URL origin check when URL has no placeholder in origin
      if (
        step.op.kind === "open" &&
        flow.allowedOrigins.length > 0 &&
        !/\{\{/.test(step.op.url.split("/").slice(0, 3).join("/"))
      ) {
        if (!isOriginAllowed(step.op.url, flow.allowedOrigins)) {
          errors.push({
            path: `${base}.op.url`,
            code: "FLOW_ORIGIN_NOT_ALLOWED",
            message: `步骤 "${step.id}" 的目标 URL 不在 allowedOrigins 白名单内。`
          });
        }
      }

      // Record vars / secret slots produced by this step for subsequent steps
      if (step.op.kind === "extract") {
        declaredVars.add(step.op.as);
        if (step.op.secret) boundSecretSlots.add(step.op.as);
      }
      if (step.op.kind === "site" && step.op.as) {
        declaredVars.add(step.op.as);
      }
      if (step.extract) {
        declaredVars.add(step.extract.as);
        if (step.extract.secret) boundSecretSlots.add(step.extract.as);
      }

      // Recurse into branch steps
      if (step.op.kind === "branch") {
        const thenSecrets = new Set(boundSecretSlots);
        const thenVars = new Set(declaredVars);
        validateStepList(step.op.thenSteps, `${base}.op.thenSteps`, thenSecrets, thenVars, depth + 1);

        const elseSecrets = new Set(boundSecretSlots);
        const elseVars = new Set(declaredVars);
        if (step.op.elseSteps && step.op.elseSteps.length > 0) {
          validateStepList(step.op.elseSteps, `${base}.op.elseSteps`, elseSecrets, elseVars, depth + 1);
        }

        for (const v of thenVars) declaredVars.add(v);
        for (const v of elseVars) declaredVars.add(v);
        for (const s of thenSecrets) boundSecretSlots.add(s);
        for (const s of elseSecrets) boundSecretSlots.add(s);
      }
    }
  };

  validateStepList(flow.steps, "steps", initialSecretSlots, initialVars, 0);

  if (hasBrowserRoute && flow.allowedOrigins.length === 0) {
    warnings.push({
      path: "allowedOrigins",
      code: "FLOW_EMPTY_ALLOWED_ORIGINS",
      message: "包含 browser 步骤但 allowedOrigins 为空；建议配置明确的白名单源以防跨域跑偏。"
    });
  }

  // Secret scan (including nested branches)
  for (const finding of scanFlowSecrets(flow)) {
    errors.push({
      path: finding.path,
      code: finding.code,
      message: `${finding.reason} (${finding.redactedPreview})`
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  return { ok: true, errors: [], warnings, flow };
}

export interface ValidatedRuntimeParams {
  publicParams: Record<string, string | number | boolean>;
  secretParams: Map<string, string>;
}

export function validateFlowRuntimeParams(
  flow: FlowIRv1,
  rawParams: Record<string, unknown> = {}
): { ok: true; value: ValidatedRuntimeParams } | { ok: false; errors: FlowValidationIssue[] } {
  const errors: FlowValidationIssue[] = [];
  const publicParams: Record<string, string | number | boolean> = {};
  const secretParams = new Map<string, string>();
  const declared = flow.parameters || {};

  for (const key of Object.keys(rawParams)) {
    if (!Object.prototype.hasOwnProperty.call(declared, key)) {
      errors.push({ path: `params.${key}`, code: "FLOW_PARAM_UNDECLARED", message: `未在 Flow 中声明的参数：${key}` });
    }
  }

  for (const [name, def] of Object.entries(declared)) {
    const raw = Object.prototype.hasOwnProperty.call(rawParams, name) ? rawParams[name] : def.default;
    if (raw === undefined || raw === null || raw === "") {
      if (def.required) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_MISSING", message: `缺少必需参数：${name}` });
      }
      continue;
    }

    let coerced: string | number | boolean;
    if (def.type === "integer" || def.type === "number") {
      const num = typeof raw === "number" ? raw : Number(String(raw).trim());
      if (!Number.isFinite(num) || (def.type === "integer" && !Number.isInteger(num))) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_TYPE", message: `参数 ${name} 必须是有效 ${def.type}。` });
        continue;
      }
      if (def.min !== undefined && num < def.min) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_RANGE", message: `参数 ${name} 不能小于 ${def.min}。` });
        continue;
      }
      if (def.max !== undefined && num > def.max) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_RANGE", message: `参数 ${name} 不能大于 ${def.max}。` });
        continue;
      }
      coerced = num;
    } else if (def.type === "boolean") {
      if (typeof raw === "boolean") coerced = raw;
      else if (String(raw).toLowerCase() === "true") coerced = true;
      else if (String(raw).toLowerCase() === "false") coerced = false;
      else {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_TYPE", message: `参数 ${name} 必须是 true 或 false。` });
        continue;
      }
    } else {
      const str = String(raw);
      if (def.maxLength !== undefined && str.length > def.maxLength) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_LENGTH", message: `参数 ${name} 长度超过上限 ${def.maxLength}。` });
        continue;
      }
      if (def.type === "enum" && def.values && !def.values.includes(str)) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_ENUM", message: `参数 ${name} 必须是 ${def.values.join(" / ")} 之一。` });
        continue;
      }
      if (def.type === "url") {
        try {
          const parsed = new URL(str);
          if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("protocol");
        } catch {
          errors.push({ path: `params.${name}`, code: "FLOW_PARAM_URL", message: `参数 ${name} 必须是有效 http(s) URL。` });
          continue;
        }
      }
      if (def.type === "path" && str.includes("\0")) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_PATH", message: `参数 ${name} 包含非法空字节。` });
        continue;
      }
      if (def.pattern && !new RegExp(def.pattern).test(str)) {
        errors.push({ path: `params.${name}`, code: "FLOW_PARAM_PATTERN", message: `参数 ${name} 不匹配格式要求 ${def.pattern}。` });
        continue;
      }
      coerced = str;
    }

    if (def.secret) {
      secretParams.set(name, String(coerced));
    } else {
      publicParams[name] = coerced;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { publicParams, secretParams } };
}

export interface RenderedTemplate {
  rendered: string;
  masked: string;
  containsSecret: boolean;
}

function stringifyTemplateValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function renderFlowTemplate(
  template: string,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  options: {
    allowUnresolvedSecrets?: boolean;
    allowUnresolvedVars?: boolean;
    vars?: Record<string, unknown>;
  } = {}
): RenderedTemplate {
  let containsSecret = false;
  const regex = new RegExp(TEMPLATE_TOKEN_RE.source, "g");
  let rendered = "";
  let masked = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const vars = options.vars || {};

  while ((match = regex.exec(template)) !== null) {
    const prefix = template.slice(lastIndex, match.index);
    rendered += prefix;
    masked += prefix;

    if (match[1] && match[2]) {
      // {{secret:vault/<alias>}}
      const alias = match[2];
      const slotKey = `vault/${alias}`;
      containsSecret = true;
      const value = secretSlots.get(slotKey);
      if (value === undefined) {
        if (options.allowUnresolvedSecrets) {
          rendered += `<VAULT_SECRET:${alias}>`;
          masked += `<REDACTED_VAULT_SECRET:${alias}>`;
        } else {
          throw Object.assign(new Error(`本地凭据保险箱别名 {{secret:vault/${alias}}} 尚未解析。`), {
            code: "VAULT_SECRET_NOT_FOUND"
          });
        }
      } else {
        rendered += value;
        masked += `<REDACTED_VAULT_SECRET:${alias}>`;
      }
    } else if (match[3] && match[4]) {
      // {{totp:vault/<alias>}}
      const alias = match[4];
      const slotKey = `totp:vault/${alias}`;
      containsSecret = true;
      const value = secretSlots.get(slotKey);
      if (value === undefined) {
        if (options.allowUnresolvedSecrets) {
          rendered += `<VAULT_TOTP:${alias}>`;
          masked += `<REDACTED_VAULT_TOTP:${alias}>`;
        } else {
          throw Object.assign(new Error(`本地凭据保险箱 TOTP 别名 {{totp:vault/${alias}}} 尚未解析。`), {
            code: "VAULT_SECRET_NOT_FOUND"
          });
        }
      } else {
        rendered += value;
        masked += `<REDACTED_VAULT_TOTP:${alias}>`;
      }
    } else if (match[5] && match[6]) {
      // {{secret:slotName}}
      const key = match[6];
      containsSecret = true;
      const value = secretSlots.get(key);
      if (value === undefined) {
        if (options.allowUnresolvedSecrets) {
          rendered += `<SECRET_SLOT:${key}>`;
          masked += `<REDACTED_SECRET:${key}>`;
        } else {
          throw Object.assign(new Error(`运行时密钥槽 {{secret:${key}}} 尚未绑定值。`), {
            code: "FLOW_SECRET_SLOT_MISSING"
          });
        }
      } else {
        rendered += value;
        masked += `<REDACTED_SECRET:${key}>`;
      }
    } else if (match[7] && match[8]) {
      // {{inputs.paramName}}
      const key = match[8];
      if (Object.prototype.hasOwnProperty.call(publicParams, key)) {
        const value = String(publicParams[key]);
        rendered += value;
        masked += value;
      } else if (secretSlots.has(key)) {
        containsSecret = true;
        rendered += secretSlots.get(key)!;
        masked += `<REDACTED_SECRET:${key}>`;
      } else {
        throw Object.assign(new Error(`缺少输入参数 {{inputs.${key}}}。`), {
          code: "FLOW_PARAM_MISSING"
        });
      }
    } else if (match[9] && match[10]) {
      // {{vars.varName}} or {{vars.varName.nested.path}}
      const fullPath = match[10];
      const segments = fullPath.split(".");
      const rootName = segments[0];
      const subPath = segments.slice(1);

      if (secretSlots.has(rootName)) {
        containsSecret = true;
        const secretRaw = secretSlots.get(rootName)!;
        const resolved = subPath.length > 0 ? resolveJsonPath(secretRaw, subPath) : secretRaw;
        if (resolved === undefined) {
          if (options.allowUnresolvedVars || options.allowUnresolvedSecrets) {
            rendered += `<SECRET_VAR:${fullPath}>`;
            masked += `<REDACTED_SECRET:${fullPath}>`;
          } else {
            throw Object.assign(new Error(`运行时密钥变量 {{vars.${fullPath}}} 无法解析。`), {
              code: "FLOW_VAR_MISSING"
            });
          }
        } else {
          rendered += stringifyTemplateValue(resolved);
          masked += `<REDACTED_SECRET:${fullPath}>`;
        }
      } else if (Object.prototype.hasOwnProperty.call(vars, rootName)) {
        const resolved = subPath.length > 0 ? resolveJsonPath(vars[rootName], subPath) : vars[rootName];
        if (resolved === undefined) {
          if (options.allowUnresolvedVars) {
            rendered += `<VAR:${fullPath}>`;
            masked += `<VAR:${fullPath}>`;
          } else {
            throw Object.assign(new Error(`运行时变量路径 {{vars.${fullPath}}} 未定义。`), {
              code: "FLOW_VAR_MISSING"
            });
          }
        } else {
          const strVal = stringifyTemplateValue(resolved);
          rendered += strVal;
          masked += strVal;
        }
      } else if (options.allowUnresolvedVars || options.allowUnresolvedSecrets) {
        rendered += `<VAR:${fullPath}>`;
        masked += `<VAR:${fullPath}>`;
      } else {
        throw Object.assign(new Error(`运行时变量 {{vars.${fullPath}}} 尚未提取。`), {
          code: "FLOW_VAR_MISSING"
        });
      }
    } else if (match[11]) {
      // {{paramName}} (v0.1 compat: checks publicParams -> vars -> secretSlots)
      const key = match[11];
      if (Object.prototype.hasOwnProperty.call(publicParams, key)) {
        const value = String(publicParams[key]);
        rendered += value;
        masked += value;
      } else if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined) {
        const value = stringifyTemplateValue(vars[key]);
        rendered += value;
        masked += value;
      } else if (secretSlots.has(key)) {
        containsSecret = true;
        rendered += secretSlots.get(key)!;
        masked += `<REDACTED_SECRET:${key}>`;
      } else if (options.allowUnresolvedVars) {
        rendered += `<VAR:${key}>`;
        masked += `<VAR:${key}>`;
      } else {
        throw Object.assign(new Error(`缺少模板参数 {{${key}}}。`), {
          code: "FLOW_PARAM_MISSING"
        });
      }
    }

    lastIndex = match.index + match[0].length;
  }

  const suffix = template.slice(lastIndex);
  rendered += suffix;
  masked += suffix;
  return { rendered, masked, containsSecret };
}
