import { z } from "zod";
import type { LocalAppInput } from "../../shared/local-apps";

const selector = z.string().trim().min(1).max(200);
const port = z.number().int().min(1024).max(65535);
const nullablePort = port.nullable();

const OPTIONAL_NULL_PORT_KEYS = ["cdpPort", "agentPort", "servicePort"] as const;

/** Accept explicit `null` on optional port fields in JSON payloads while keeping
 * `electronRegistrationSchema` clean for JSON Schema generation (`minimum: 1024`). */
export function normalizeElectronRegistrationInput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const copy: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const key of OPTIONAL_NULL_PORT_KEYS) {
    if (copy[key] === null) delete copy[key];
  }
  return copy;
}

export const electronRegistrationSchema = z.object({
  name: z.string().trim().min(1).max(100),
  mode: z.enum(["launch", "attach", "service"]),
  cwd: z.string().trim().max(4096).default(""),
  command: z.string().trim().max(8192).default(""),
  cdpPort: port.optional(),
  inspectPort: nullablePort.default(null),
  agentPort: port.optional(),
  servicePort: port.optional(),
  serviceProcess: z.string().trim().max(4096).optional(),
  logPath: z.string().trim().max(4096).optional(),
  environment: z.string().max(32768).default("")
}).strict().superRefine((input, ctx) => {
  if (input.mode === "service") {
    if (!input.cwd) ctx.addIssue({ code: "custom", path: ["cwd"], message: "service 模式需要项目工作目录 cwd。" });
    if (!input.command) ctx.addIssue({ code: "custom", path: ["command"], message: "service 模式需要启动命令 command。" });
    if (!input.servicePort) ctx.addIssue({ code: "custom", path: ["servicePort"], message: "service 模式需要服务端口 servicePort。" });
    if (!input.serviceProcess) ctx.addIssue({ code: "custom", path: ["serviceProcess"], message: "service 模式需要进程识别路径 serviceProcess。" });
    if (input.cdpPort !== undefined) ctx.addIssue({ code: "custom", path: ["cdpPort"], message: "service 模式不支持 cdpPort。" });
    if (input.inspectPort !== null) ctx.addIssue({ code: "custom", path: ["inspectPort"], message: "service 模式不支持 inspectPort。" });
    if (input.agentPort !== undefined) ctx.addIssue({ code: "custom", path: ["agentPort"], message: "service 模式不支持 agentPort。" });
    return;
  }
  if (input.servicePort !== undefined) ctx.addIssue({ code: "custom", path: ["servicePort"], message: "仅 service 模式支持 servicePort。" });
  if (input.serviceProcess !== undefined && input.serviceProcess !== "") ctx.addIssue({ code: "custom", path: ["serviceProcess"], message: "仅 service 模式支持 serviceProcess。" });
  if (input.logPath !== undefined && input.logPath !== "") ctx.addIssue({ code: "custom", path: ["logPath"], message: "仅 service 模式支持 logPath。" });
  if (input.mode === "launch") {
    if (!input.cwd) ctx.addIssue({ code: "custom", path: ["cwd"], message: "launch 模式需要项目文件夹 cwd。" });
    if (!input.command) ctx.addIssue({ code: "custom", path: ["command"], message: "launch 模式需要启动命令 command。" });
  } else if (!input.cdpPort && !input.inspectPort) {
    ctx.addIssue({ code: "custom", path: ["cdpPort"], message: "attach 模式至少需要 cdpPort 或 inspectPort 之一。" });
  }
  if (input.cdpPort && input.inspectPort && input.cdpPort === input.inspectPort) {
    ctx.addIssue({ code: "custom", path: ["inspectPort"], message: "界面和主进程需要使用不同的调试端口。" });
  }
  if (input.agentPort !== undefined && (!input.cdpPort || input.agentPort === input.cdpPort || input.agentPort === input.inspectPort)) {
    ctx.addIssue({ code: "custom", path: ["agentPort"], message: "agentPort 需要 cdpPort，且不能与 cdpPort 或 inspectPort 相同。" });
  }
});

export type ElectronRegistration = z.infer<typeof electronRegistrationSchema>;

export const electronConfigurationSchema = z.object({
  command: z.string().trim().min(1).max(8192).optional(),
  cwd: z.string().trim().min(1).max(4096).optional()
}).strict().refine(input => Object.keys(input).length > 0);

export const electronUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  mode: z.enum(["launch", "attach", "service"]).optional(),
  cwd: z.string().trim().max(4096).optional(),
  command: z.string().trim().max(8192).optional(),
  environment: z.string().max(32768).optional(),
  cdpPort: nullablePort.optional(),
  inspectPort: nullablePort.optional(),
  agentPort: nullablePort.optional(),
  servicePort: nullablePort.optional(),
  serviceProcess: z.string().trim().max(4096).optional(),
  logPath: z.string().trim().max(4096).optional()
}).strict().refine(input => Object.keys(input).length > 0, {
  message: "至少需要提供一个要更新的配置字段。"
});

export type ElectronUpdate = z.infer<typeof electronUpdateSchema>;

export type LocalAppManagementCommand =
  | { action: "local-app"; method: "list" }
  | { action: "local-app"; method: "register"; input: ElectronRegistration; dryRun?: boolean }
  | { action: "local-app"; method: "inspect"; selector: string }
  | { action: "local-app"; method: "connect"; selector: string; confirmationToken?: string }
  | { action: "local-app"; method: "configure"; selector: string; input: { command?: string; cwd?: string } }
  | { action: "local-app"; method: "update"; selector: string; input: ElectronUpdate; dryRun?: boolean }
  | { action: "local-app"; method: "remove"; selector: string; confirmed?: boolean; dryRun?: boolean }
  | { action: "local-app"; method: "start" | "stop" | "restart"; selector: string }
  | { action: "local-app"; method: "logs"; selector: string; tailLines?: number; grep?: string }
  | { action: "local-app"; method: "preview"; selector: string }
  | { action: "local-app"; method: "show"; selector: string };

export const localAppManagementCommandSchema = z.discriminatedUnion("method", [
  z.object({ action: z.literal("local-app"), method: z.literal("list") }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("register"), input: electronRegistrationSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("inspect"), selector }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("connect"), selector, confirmationToken: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("configure"), selector, input: electronConfigurationSchema }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("update"), selector, input: electronUpdateSchema, dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("remove"), selector, confirmed: z.boolean().optional(), dryRun: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("start"), selector }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("stop"), selector }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("restart"), selector }).strict(),
  z.object({
    action: z.literal("local-app"),
    method: z.literal("logs"),
    selector,
    tailLines: z.number().int().min(1).max(5000).optional(),
    grep: z.string().max(512).optional()
  }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("preview"), selector }).strict(),
  z.object({ action: z.literal("local-app"), method: z.literal("show"), selector }).strict()
]);

export function registrationToLocalAppInput(input: ElectronRegistration): LocalAppInput {
  if (input.mode === "service") {
    return {
      name: input.name,
      mode: "service",
      cwd: input.cwd,
      command: input.command,
      environment: input.environment,
      cdpPort: null,
      inspectPort: null,
      agentPort: null,
      servicePort: input.servicePort ?? null,
      serviceProcess: input.serviceProcess,
      ...(input.logPath ? { logPath: input.logPath } : {})
    };
  }
  return {
    name: input.name,
    mode: input.mode,
    cwd: input.cwd,
    command: input.command,
    environment: input.environment,
    cdpPort: input.cdpPort ?? null,
    inspectPort: input.inspectPort ?? null,
    agentPort: input.agentPort ?? null
  };
}
