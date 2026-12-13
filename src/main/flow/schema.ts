import { createHash } from "node:crypto";
import { z } from "zod";

export const FLOW_IR_VERSION = 1 as const;

export const FLOW_STATUSES = ["stable", "draft", "degraded", "archived"] as const;
export type FlowStatus = typeof FLOW_STATUSES[number];

export const FLOW_ROUTES = ["browser", "phone", "desktop"] as const;
export type FlowRoute = typeof FLOW_ROUTES[number];

export const FLOW_EFFECTS = [
  "read",
  "idempotent_write",
  "reversible_write",
  "irreversible_critical"
] as const;
export type FlowEffect = typeof FLOW_EFFECTS[number];

export const FLOW_HEAL_POLICIES = ["never", "read-only"] as const;
export type FlowHealPolicy = typeof FLOW_HEAL_POLICIES[number];

export const FLOW_PARAM_TYPES = [
  "string",
  "integer",
  "number",
  "boolean",
  "enum",
  "url",
  "path"
] as const;
export type FlowParameterType = typeof FLOW_PARAM_TYPES[number];

export const SAFE_FLOW_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const SAFE_STEP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
export const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export const TEMPLATE_TOKEN_RE = /\{\{\s*(secret:)?([a-zA-Z_][a-zA-Z0-9_-]{0,63})\s*\}\}/g;

export interface FlowParameterDef {
  type: FlowParameterType;
  required?: boolean;
  default?: string | number | boolean;
  description?: string;
  pattern?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  values?: string[];
  secret?: boolean;
}

export interface FlowHealBudget {
  maxStepsPerRun: number;
  maxRetriesPerStep: number;
}

export interface BrowserLocator {
  role?: string;
  name?: string;
  namePattern?: string;
  attributes?: Record<string, string>;
  semantics?: Record<string, string | number | boolean>;
  frameOrigin?: string;
  nearText?: string;
  pathHints?: string[];
  cssHint?: string;
}

export interface DesktopLocator {
  processName?: string;
  windowTitleRegex?: string;
  automationId?: string;
  role?: string;
  subrole?: string;
  title?: string;
  name?: string;
  text?: string;
  pathHints?: string[];
}

export interface PhoneLocator {
  resourceId?: string;
  text?: string;
  description?: string;
  label?: string;
  className?: string;
  packageName?: string;
  nearText?: string;
  state?: Record<string, boolean>;
}

export interface FlowLocator {
  browser?: BrowserLocator;
  desktop?: DesktopLocator;
  phone?: PhoneLocator;
}

export type FlowStepOp =
  | { kind: "open"; url: string }
  | { kind: "click"; button?: "left" | "right" | "middle"; double?: boolean }
  | { kind: "fill"; value: string; clearFirst?: boolean }
  | { kind: "type"; value: string; clearFirst?: boolean }
  | { kind: "select"; value: string }
  | { kind: "check" }
  | { kind: "uncheck" }
  | { kind: "hover" }
  | { kind: "focus" }
  | { kind: "invoke" }
  | { kind: "press"; key?: string; keys?: string[] }
  | { kind: "scroll"; direction?: "up" | "down" | "left" | "right" | "forward" | "backward"; amount?: number }
  | { kind: "wait"; timeoutMs?: number; textAppears?: string; urlMatches?: string; elementExists?: boolean }
  | { kind: "extract"; as: string; mode?: "text" | "value" | "attribute" | "url"; attribute?: string }
  | { kind: "site"; operation: string; preset?: string; params?: Record<string, unknown>; as?: string }
  | {
      kind: "sms.wait_code";
      device?: string;
      senderPattern?: string;
      query?: string;
      timeoutSec?: number;
      codePattern?: string;
      bindSecretSlot: string;
    };

export interface FlowWhenPresent {
  route?: FlowRoute;
  textAppears?: string;
  urlMatches?: string;
  elementExists?: boolean;
  locator?: FlowLocator;
}

export interface FlowPostcondition {
  urlMatches?: string;
  textAppears?: string;
  textDisappears?: string;
  elementExists?: boolean | FlowLocator;
  elementDisappears?: boolean | FlowLocator;
  fieldValueEquals?: string;
  downloadRegistered?: boolean;
  timeoutMs?: number;
}

export interface FlowStep {
  id: string;
  route: FlowRoute;
  effect: FlowEffect;
  healPolicy: FlowHealPolicy;
  optional?: boolean;
  whenPresent?: FlowWhenPresent;
  intent: string;
  locator?: FlowLocator;
  op: FlowStepOp;
  postcondition?: FlowPostcondition;
}

export interface FlowIRv1 {
  version: 1;
  name: string;
  description?: string;
  revision: string;
  flowVersion?: number;
  status: FlowStatus;
  allowedOrigins: string[];
  parameters: Record<string, FlowParameterDef>;
  healBudget: FlowHealBudget;
  steps: FlowStep[];
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface FlowSecretFinding {
  path: string;
  code: string;
  reason: string;
  redactedPreview: string;
}

export interface FlowValidationIssue {
  path: string;
  code: string;
  message: string;
}

export interface FlowValidationResult {
  ok: boolean;
  errors: FlowValidationIssue[];
  warnings: FlowValidationIssue[];
  flow?: FlowIRv1;
}

export function isValidFlowName(name: string): boolean {
  return typeof name === "string" && SAFE_FLOW_NAME_RE.test(name) && !WINDOWS_RESERVED_NAME_RE.test(name);
}

const forbiddenCoordKeys = new Set(["x", "y", "toX", "toY", "clientX", "clientY", "pageX", "pageY", "screenX", "screenY", "coordinates"]);

function rejectCoordinateFields(obj: Record<string, unknown>, ctx: z.RefinementCtx, basePath: string): void {
  for (const key of Object.keys(obj)) {
    if (forbiddenCoordKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [basePath, key],
        message: `locator 禁止包含盲坐标字段 "${key}"；必须使用多锚点语义定位并绑定新鲜 observation.version/ref。`
      });
    }
  }
}

const browserLocatorSchema = z.object({
  role: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(300).optional(),
  namePattern: z.string().min(1).max(300).optional(),
  attributes: z.record(z.string().min(1).max(80), z.string().max(500)).optional(),
  semantics: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean()])).optional(),
  frameOrigin: z.string().trim().min(1).max(300).optional(),
  nearText: z.string().trim().min(1).max(300).optional(),
  pathHints: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  cssHint: z.string().trim().min(1).max(300).optional()
}).passthrough().superRefine((val, ctx) => {
  rejectCoordinateFields(val as Record<string, unknown>, ctx, "browser");
  const hasAnchor = Boolean(
    val.role || val.name || val.namePattern ||
    (val.attributes && Object.keys(val.attributes).length > 0) ||
    (val.semantics && Object.keys(val.semantics).length > 0) ||
    val.nearText || val.cssHint
  );
  if (!hasAnchor) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "browser locator 至少需要一个语义锚点（role/name/attributes/semantics/nearText）。" });
  }
  if (val.namePattern) {
    try { new RegExp(val.namePattern); } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["namePattern"], message: "browser.namePattern 不是有效的正则表达式。" });
    }
  }
});

const desktopLocatorSchema = z.object({
  processName: z.string().trim().min(1).max(160).optional(),
  windowTitleRegex: z.string().min(1).max(300).optional(),
  automationId: z.string().trim().min(1).max(300).optional(),
  role: z.string().trim().min(1).max(120).optional(),
  subrole: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  name: z.string().trim().min(1).max(300).optional(),
  text: z.string().trim().min(1).max(500).optional(),
  pathHints: z.array(z.string().trim().min(1).max(120)).max(12).optional()
}).passthrough().superRefine((val, ctx) => {
  rejectCoordinateFields(val as Record<string, unknown>, ctx, "desktop");
  const hasAnchor = Boolean(val.automationId || val.role || val.subrole || val.title || val.name || val.text);
  if (!hasAnchor) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "desktop locator 至少需要 automationId/role/title/name/text 之一。" });
  }
  if (val.windowTitleRegex) {
    try { new RegExp(val.windowTitleRegex); } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["windowTitleRegex"], message: "desktop.windowTitleRegex 不是有效的正则表达式。" });
    }
  }
});

const phoneLocatorSchema = z.object({
  resourceId: z.string().trim().min(1).max(300).optional(),
  text: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().min(1).max(300).optional(),
  label: z.string().trim().min(1).max(300).optional(),
  className: z.string().trim().min(1).max(200).optional(),
  packageName: z.string().trim().min(1).max(200).optional(),
  nearText: z.string().trim().min(1).max(300).optional(),
  state: z.record(z.string().min(1).max(60), z.boolean()).optional()
}).passthrough().superRefine((val, ctx) => {
  rejectCoordinateFields(val as Record<string, unknown>, ctx, "phone");
  const hasAnchor = Boolean(val.resourceId || val.text || val.description || val.label || val.className);
  if (!hasAnchor) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "phone locator 至少需要 resourceId/text/description/label/className 之一。" });
  }
});

export const flowLocatorSchema = z.object({
  browser: browserLocatorSchema.optional(),
  desktop: desktopLocatorSchema.optional(),
  phone: phoneLocatorSchema.optional()
}).passthrough().superRefine((val, ctx) => {
  rejectCoordinateFields(val as Record<string, unknown>, ctx, "locator");
  if (!val.browser && !val.desktop && !val.phone) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "locator 必须至少包含 browser、desktop 或 phone 之一。" });
  }
});

const flowParamDefSchema = z.object({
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
}).strict().superRefine((def, ctx) => {
  if (def.type === "enum" && (!def.values || def.values.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["values"], message: "enum 参数必须提供非空 values 列表。" });
  }
  if (def.pattern) {
    try { new RegExp(def.pattern); } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pattern"], message: "参数 pattern 不是有效的正则表达式。" });
    }
  }
  if (def.secret && def.default !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["default"], message: "secret 参数禁止配置明文 default 值。" });
  }
});

const flowStepOpSchema = z.discriminatedUnion("kind", [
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
  z.object({
    kind: z.literal("press"),
    key: z.string().min(1).max(40).optional(),
    keys: z.array(z.string().min(1).max(40)).min(1).max(5).optional()
  }).strict(),
  z.object({
    kind: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right", "forward", "backward"]).optional(),
    amount: z.number().int().min(1).max(5000).optional()
  }).strict(),
  z.object({
    kind: z.literal("wait"),
    timeoutMs: z.number().int().min(50).max(120_000).optional(),
    textAppears: z.string().max(500).optional(),
    urlMatches: z.string().max(500).optional(),
    elementExists: z.boolean().optional()
  }).strict(),
  z.object({
    kind: z.literal("extract"),
    as: z.string().regex(SAFE_IDENTIFIER_RE),
    mode: z.enum(["text", "value", "attribute", "url"]).optional(),
    attribute: z.string().min(1).max(100).optional()
  }).strict(),
  z.object({
    kind: z.literal("site"),
    operation: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}\.[a-z0-9][a-z0-9_-]{0,39}$/),
    preset: z.string().min(1).max(80).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    as: z.string().regex(SAFE_IDENTIFIER_RE).optional()
  }).strict(),
  z.object({
    kind: z.literal("sms.wait_code"),
    device: z.string().trim().min(1).max(120).optional(),
    senderPattern: z.string().min(1).max(200).optional(),
    query: z.string().min(1).max(200).optional(),
    timeoutSec: z.number().int().min(1).max(300).optional(),
    codePattern: z.string().min(1).max(200).optional(),
    bindSecretSlot: z.string().regex(SAFE_IDENTIFIER_RE)
  }).strict()
]);

const flowWhenPresentSchema = z.object({
  route: z.enum(FLOW_ROUTES).optional(),
  textAppears: z.string().min(1).max(500).optional(),
  urlMatches: z.string().min(1).max(500).optional(),
  elementExists: z.boolean().optional(),
  locator: flowLocatorSchema.optional()
}).strict();

const flowPostconditionSchema = z.object({
  urlMatches: z.string().min(1).max(500).optional(),
  textAppears: z.string().min(1).max(500).optional(),
  textDisappears: z.string().min(1).max(500).optional(),
  elementExists: z.union([z.boolean(), flowLocatorSchema]).optional(),
  elementDisappears: z.union([z.boolean(), flowLocatorSchema]).optional(),
  fieldValueEquals: z.string().max(4096).optional(),
  downloadRegistered: z.boolean().optional(),
  timeoutMs: z.number().int().min(50).max(120_000).optional()
}).strict();

const flowStepSchema = z.object({
  id: z.string().regex(SAFE_STEP_ID_RE),
  route: z.enum(FLOW_ROUTES),
  effect: z.enum(FLOW_EFFECTS),
  healPolicy: z.enum(FLOW_HEAL_POLICIES),
  optional: z.boolean().optional(),
  whenPresent: flowWhenPresentSchema.optional(),
  intent: z.string().trim().min(1).max(400),
  locator: flowLocatorSchema.optional(),
  op: flowStepOpSchema,
  postcondition: flowPostconditionSchema.optional()
}).strict();

export const flowIRv1Schema = z.object({
  version: z.literal(FLOW_IR_VERSION),
  name: z.string().refine(isValidFlowName, "Flow 名称必须匹配 ^[a-z0-9][a-z0-9._-]{0,79}$ 且不能是系统保留名。"),
  description: z.string().max(600).optional(),
  revision: z.string().trim().min(1).max(128).default("sha256:pending"),
  flowVersion: z.number().int().min(1).max(100_000).optional(),
  status: z.enum(FLOW_STATUSES).default("stable"),
  allowedOrigins: z.array(z.string().trim().min(1).max(300)).max(64).default([]),
  parameters: z.record(z.string().regex(SAFE_IDENTIFIER_RE), flowParamDefSchema).default({}),
  healBudget: z.object({
    maxStepsPerRun: z.number().int().min(0).max(10).default(2),
    maxRetriesPerStep: z.number().int().min(0).max(3).default(1)
  }).strict().default({ maxStepsPerRun: 2, maxRetriesPerStep: 1 }),
  steps: z.array(flowStepSchema).min(1).max(200),
  createdAt: z.string().max(64).optional(),
  updatedAt: z.string().max(64).optional(),
  metadata: z.record(z.string().min(1).max(80), z.union([z.string(), z.number(), z.boolean()])).optional()
}).strict();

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

/** Canonical JSON with sorted keys for deterministic SHA-256 revisions. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort();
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
    regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,})\b/,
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
  return /^(?:\{\{\s*(?:secret:)?[a-zA-Z_][a-zA-Z0-9_-]{0,63}\s*\}\})+$/.test(trimmed);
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
  const literalPart = value.replace(TEMPLATE_TOKEN_RE, "").trim();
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
  if (step.locator?.browser) {
    const b = step.locator.browser;
    if (b.name) parts.push(b.name);
    if (b.nearText) parts.push(b.nearText);
    if (b.attributes) {
      for (const [k, v] of Object.entries(b.attributes)) {
        parts.push(`${k}=${v}`);
        if (k.toLowerCase() === "type" && v.toLowerCase() === "password") isPasswordInput = true;
      }
    }
  }
  if (step.locator?.desktop) {
    const d = step.locator.desktop;
    if (d.name) parts.push(d.name);
    if (d.title) parts.push(d.title);
    if (d.automationId) parts.push(d.automationId);
    if (d.role && /password|secure/i.test(d.role)) isPasswordInput = true;
  }
  if (step.locator?.phone) {
    const p = step.locator.phone;
    if (p.resourceId) parts.push(p.resourceId);
    if (p.text) parts.push(p.text);
    if (p.description) parts.push(p.description);
    if (p.label) parts.push(p.label);
  }
  return { hint: parts.join(" "), isPasswordInput };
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
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    const { hint, isPasswordInput } = stepContextHint(step);
    if (step.op.kind === "open") {
      const hit = detectSensitiveValue(step.op.url, `${hint} url`, false);
      if (hit) {
        findings.push({ path: `steps[${i}].op.url`, code: hit.code, reason: hit.reason, redactedPreview: hit.redactedPreview });
      }
    } else if (step.op.kind === "fill" || step.op.kind === "type" || step.op.kind === "select") {
      const hit = detectSensitiveValue(step.op.value, hint, isPasswordInput);
      if (hit) {
        findings.push({ path: `steps[${i}].op.value`, code: hit.code, reason: hit.reason, redactedPreview: hit.redactedPreview });
      }
    }
    if (step.postcondition?.fieldValueEquals) {
      const hit = detectSensitiveValue(step.postcondition.fieldValueEquals, hint, isPasswordInput);
      if (hit) {
        findings.push({
          path: `steps[${i}].postcondition.fieldValueEquals`,
          code: hit.code,
          reason: hit.reason,
          redactedPreview: hit.redactedPreview
        });
      }
    }
  }
  return findings;
}

export function extractTemplateReferences(text: string): Array<{ name: string; secret: boolean }> {
  const refs: Array<{ name: string; secret: boolean }> = [];
  const regex = new RegExp(TEMPLATE_TOKEN_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    refs.push({ secret: Boolean(match[1]), name: match[2] });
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

  const parsed = flowIRv1Schema.safeParse(input);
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

  // Validate steps invariants
  const seenStepIds = new Set<string>();
  const boundSecretSlots = new Set<string>();
  for (const [paramName, def] of Object.entries(flow.parameters)) {
    if (def.secret) boundSecretSlots.add(paramName);
  }

  let hasBrowserRoute = false;
  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    const base = `steps[${i}]`;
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

    // sms.wait_code must be on phone route
    if (step.op.kind === "sms.wait_code") {
      if (step.route !== "phone") {
        errors.push({
          path: `${base}.route`,
          code: "FLOW_SMS_ROUTE_MISMATCH",
          message: `sms.wait_code 步骤 "${step.id}" 的 route 必须为 "phone"。`
        });
      }
      if (step.op.senderPattern) {
        try { new RegExp(step.op.senderPattern); } catch {
          errors.push({ path: `${base}.op.senderPattern`, code: "FLOW_INVALID_REGEX", message: "senderPattern 不是有效的正则表达式。" });
        }
      }
      if (step.op.codePattern) {
        try { new RegExp(step.op.codePattern); } catch {
          errors.push({ path: `${base}.op.codePattern`, code: "FLOW_INVALID_REGEX", message: "codePattern 不是有效的正则表达式。" });
        }
      }
      boundSecretSlots.add(step.op.bindSecretSlot);
    }

    // open must be browser route
    if (step.op.kind === "open" && step.route !== "browser") {
      errors.push({
        path: `${base}.route`,
        code: "FLOW_OPEN_ROUTE_MISMATCH",
        message: `open 步骤 "${step.id}" 的 route 必须为 "browser"。`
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

    // Check template references
    for (const item of collectStringsForTemplateCheck(step)) {
      for (const ref of extractTemplateReferences(item.value)) {
        if (ref.secret) {
          if (!boundSecretSlots.has(ref.name)) {
            errors.push({
              path: `${base}.${item.path}`,
              code: "FLOW_UNKNOWN_SECRET_SLOT",
              message: `引用了未绑定的密钥槽 {{secret:${ref.name}}}（请先通过 sms.wait_code 绑定或声明 secret: true 参数）。`
            });
          }
        } else if (!Object.prototype.hasOwnProperty.call(flow.parameters, ref.name)) {
          errors.push({
            path: `${base}.${item.path}`,
            code: "FLOW_UNKNOWN_PARAMETER",
            message: `引用了未声明的参数 {{${ref.name}}}。`
          });
        }
      }
    }

    // Static open URL origin check when URL has no placeholder in origin
    if (step.op.kind === "open" && flow.allowedOrigins.length > 0 && !/\{\{/.test(step.op.url.split("/").slice(0, 3).join("/"))) {
      if (!isOriginAllowed(step.op.url, flow.allowedOrigins)) {
        errors.push({
          path: `${base}.op.url`,
          code: "FLOW_ORIGIN_NOT_ALLOWED",
          message: `步骤 "${step.id}" 的目标 URL 不在 allowedOrigins 白名单内。`
        });
      }
    }
  }

  if (hasBrowserRoute && flow.allowedOrigins.length === 0) {
    warnings.push({
      path: "allowedOrigins",
      code: "FLOW_EMPTY_ALLOWED_ORIGINS",
      message: "包含 browser 步骤但 allowedOrigins 为空；建议配置明确的白名单源以防跨域跑偏。"
    });
  }

  // Secret scan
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
    let raw = Object.prototype.hasOwnProperty.call(rawParams, name) ? rawParams[name] : def.default;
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

export function renderFlowTemplate(
  template: string,
  publicParams: Record<string, string | number | boolean>,
  secretSlots: Map<string, string>,
  options: { allowUnresolvedSecrets?: boolean } = {}
): RenderedTemplate {
  let containsSecret = false;
  const regex = new RegExp(TEMPLATE_TOKEN_RE.source, "g");
  let rendered = "";
  let masked = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(template)) !== null) {
    const prefix = template.slice(lastIndex, match.index);
    rendered += prefix;
    masked += prefix;
    const isSecret = Boolean(match[1]);
    const key = match[2];

    if (isSecret) {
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
    } else if (Object.prototype.hasOwnProperty.call(publicParams, key)) {
      const value = String(publicParams[key]);
      rendered += value;
      masked += value;
    } else if (secretSlots.has(key)) {
      containsSecret = true;
      rendered += secretSlots.get(key)!;
      masked += `<REDACTED_SECRET:${key}>`;
    } else {
      throw Object.assign(new Error(`缺少模板参数 {{${key}}}。`), {
        code: "FLOW_PARAM_MISSING"
      });
    }

    lastIndex = match.index + match[0].length;
  }

  const suffix = template.slice(lastIndex);
  rendered += suffix;
  masked += suffix;
  return { rendered, masked, containsSecret };
}
