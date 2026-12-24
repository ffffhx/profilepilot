import fs from "node:fs";
import path from "node:path";
import type { LocalAppInput, LocalAppView } from "../../shared/local-apps";
import type { LocalAppsService } from "./service";
import { parseEnvironment } from "./protocol";
import { ProfileManagerError } from "../profile-manager-error";
import {
  electronConfigurationSchema,
  electronRegistrationSchema,
  electronUpdateSchema,
  localAppManagementCommandSchema,
  normalizeElectronRegistrationInput,
  registrationToLocalAppInput,
  type ElectronRegistration,
  type ElectronUpdate,
  type LocalAppManagementCommand
} from "./management-schema";

export {
  electronConfigurationSchema,
  electronRegistrationSchema,
  electronUpdateSchema,
  normalizeElectronRegistrationInput,
  type ElectronRegistration,
  type ElectronUpdate,
  type LocalAppManagementCommand
};

export type LocalAppManagementService = Pick<LocalAppsService, "snapshot" | "list" | "connect" | "get" | "save" | "syncAgents">
  & Partial<Pick<LocalAppsService, "start" | "stop" | "restart" | "logs" | "remove" | "preview" | "showWindow">>;

// Configuration contains environment variables and arbitrary launch commands.
// Only expose connection evidence, never those credentials or raw CDP targets.
function publicApp(app: LocalAppView) {
  return {
    id: `local-app:${app.id}`,
    name: app.name,
    port: app.agentPort ?? null,
    mode: app.mode,
    managed: app.managed,
    controls: app.controls,
    runtime: app.runtime,
    debug: { renderer: app.debug.renderer, main: app.debug.main },
    agent: app.agent,
    connection: app.connection
  };
}

function validateDryRunConfig(config: LocalAppInput, peers: readonly LocalAppView[], ignoreId?: string): void {
  parseEnvironment(config.environment);
  if (config.mode !== "attach") {
    if (!config.command) throw new ProfileManagerError("请填写启动命令。", "LOCAL_APP_INVALID_ARGUMENTS");
    if (!path.isAbsolute(config.cwd) || !fs.statSync(config.cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ProfileManagerError("请选择存在的项目文件夹。", "LOCAL_APP_INVALID_ARGUMENTS");
    }
    if (config.command.includes("{cdpPort}") && !config.cdpPort) {
      throw new ProfileManagerError("命令使用了 {cdpPort}，请填写界面调试端口。", "LOCAL_APP_INVALID_ARGUMENTS");
    }
    if (config.command.includes("{inspectPort}") && !config.inspectPort) {
      throw new ProfileManagerError("命令使用了 {inspectPort}，请填写主进程调试端口。", "LOCAL_APP_INVALID_ARGUMENTS");
    }
  } else if (!config.cdpPort && !config.inspectPort) {
    throw new ProfileManagerError("连接已有应用时，请至少填写一个调试端口。", "LOCAL_APP_INVALID_ARGUMENTS");
  }
  if (config.mode === "service") {
    if (!config.servicePort || !config.serviceProcess || !path.isAbsolute(config.serviceProcess)) {
      throw new ProfileManagerError("请填写服务端口及用于识别进程的完整程序或脚本路径。", "LOCAL_APP_INVALID_ARGUMENTS");
    }
    if (config.logPath && !path.isAbsolute(config.logPath)) {
      throw new ProfileManagerError("日志文件请填写完整路径。", "LOCAL_APP_INVALID_ARGUMENTS");
    }
  }
  if (config.cdpPort && config.cdpPort === config.inspectPort) {
    throw new ProfileManagerError("界面和主进程需要使用不同的调试端口。", "LOCAL_APP_INVALID_ARGUMENTS");
  }
  if (config.agentPort && (!config.cdpPort || [config.cdpPort, config.inspectPort].includes(config.agentPort))) {
    throw new ProfileManagerError("Agent 端口需要界面调试端口，且不能与其他调试端口相同。", "LOCAL_APP_INVALID_ARGUMENTS");
  }
  const requested = [config.cdpPort, config.inspectPort, config.servicePort, config.agentPort].filter((p): p is number => typeof p === "number");
  for (const other of peers) {
    if (other.id === ignoreId) continue;
    const used = [other.cdpPort, other.inspectPort, other.servicePort, other.agentPort];
    if (requested.some(p => used.includes(p))) {
      throw new ProfileManagerError(`端口已分配给「${other.name}」。`, "LOCAL_APP_INVALID_ARGUMENTS");
    }
  }
}

export async function executeLocalAppManagementCommand(
  input: unknown,
  service: LocalAppManagementService
) {
  const normalized = input && typeof input === "object" && (input as { method?: unknown }).method === "register"
    ? { ...(input as Record<string, unknown>), input: normalizeElectronRegistrationInput((input as { input?: unknown }).input) }
    : input;
  const parsed = localAppManagementCommandSchema.safeParse(normalized);
  if (!parsed.success) throw new ProfileManagerError("本地应用命令参数无效。", "LOCAL_APP_INVALID_ARGUMENTS");
  const command = parsed.data;

  if (command.method === "list") return { apps: (await service.list()).map(publicApp) };

  if (command.method === "register") {
    // Registration uses the same validated save path as the App. It does not
    // launch/connect an app, attach a debugger or acquire a control session.
    const existing = service.snapshot();
    if (existing.some(app => app.name === command.input.name)) {
      throw new ProfileManagerError("此名称已登记；先 inspect 现有 ID，必要时 configure 或 update。", "LOCAL_APP_ALREADY_REGISTERED");
    }
    const saveInput = registrationToLocalAppInput(command.input);
    if (command.dryRun) {
      validateDryRunConfig(saveInput, existing);
      return {
        dryRun: true,
        status: "dry-run",
        valid: true,
        app: { name: command.input.name, mode: command.input.mode, port: saveInput.agentPort ?? null },
        connected: false
      };
    }
    const id = await service.save(saveInput);
    return {
      status: "registered",
      app: { id: `local-app:${id}`, name: command.input.name, mode: command.input.mode, port: saveInput.agentPort ?? null },
      connected: false
    };
  }

  const rows = service.snapshot();
  const exact = rows.filter(app => app.id === command.selector || `local-app:${app.id}` === command.selector);
  const matches = exact.length ? exact : rows.filter(app => app.name === command.selector);
  if (matches.length !== 1) {
    throw new ProfileManagerError(
      matches.length
        ? "应用名称不唯一，请使用 ppilot electron list --all 返回的 ID。"
        : "未找到已登记应用，请用 ppilot electron list --all 核对名称或 ID。",
      matches.length ? "LOCAL_APP_AMBIGUOUS" : "LOCAL_APP_NOT_FOUND"
    );
  }
  const id = matches[0].id;

  if (command.method === "logs") {
    if (!service.logs) throw new ProfileManagerError("当前服务不支持读取日志。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    return {
      id: `local-app:${id}`,
      logs: service.logs(id, { tailLines: command.tailLines, grep: command.grep })
    };
  }

  if (command.method === "preview") {
    if (!service.preview) throw new ProfileManagerError("当前服务不支持读取应用画面预览。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    return {
      id: `local-app:${id}`,
      preview: await service.preview(id)
    };
  }

  if (command.method === "show") {
    if (!service.showWindow) throw new ProfileManagerError("当前服务不支持显示应用窗口。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    await service.showWindow(id);
    const app = (await service.list()).find(item => item.id === id);
    return { status: "shown", id: `local-app:${id}`, app: app ? publicApp(app) : null };
  }

  if (command.method === "start" || command.method === "stop" || command.method === "restart") {
    const lifecycle = service[command.method];
    if (!lifecycle) throw new ProfileManagerError("当前服务不支持生命周期操作。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    if ((command.method === "stop" || command.method === "restart") && matches[0].mode !== "service") {
      await service.syncAgents?.();
      const current = (await service.list()).find(item => item.id === id);
      if (current?.agent?.sessionId || current?.agent?.connectionActive) {
        throw new ProfileManagerError("应用仍有 Agent 会话，不能停止或重启；请先结束该会话。", "LOCAL_APP_BUSY");
      }
    }
    await lifecycle.call(service, id);
    const app = (await service.list()).find(item => item.id === id);
    return { status: command.method, app: app ? publicApp(app) : null };
  }

  if (command.method === "remove") {
    if (!service.remove && !command.dryRun) {
      throw new ProfileManagerError("当前服务不支持移除应用登记。", "LOCAL_APP_SERVICE_UNAVAILABLE");
    }
    await service.syncAgents?.();
    const current = (await service.list()).find(item => item.id === id);
    const blockers: string[] = [];
    if (!current || current.agent?.sessionId || current.agent?.connectionActive) {
      blockers.push("应用仍有 Agent 会话或状态无法确认，需先结束该会话。");
    }
    if (current?.managed) {
      blockers.push("应用正在运行，需先停止应用后再移除。");
    }
    if (command.dryRun) {
      return {
        dryRun: true,
        status: "dry-run",
        removable: blockers.length === 0,
        blockers,
        preservedFiles: true,
        app: current ? publicApp(current) : null
      };
    }
    if (command.confirmed !== true) {
      throw new ProfileManagerError(
        `移除应用「${matches[0].name}」需要显式确认。请重新执行并添加 --yes，或先使用 --dry-run 预览。`,
        "LOCAL_APP_REMOVE_CONFIRMATION_REQUIRED"
      );
    }
    if (!current || current.agent?.sessionId || current.agent?.connectionActive) {
      throw new ProfileManagerError("应用仍有 Agent 会话或状态无法确认，不能移除；请先结束该会话。", "LOCAL_APP_BUSY");
    }
    if (current.managed) {
      throw new ProfileManagerError("请先停止应用，再移除应用登记。", "LOCAL_APP_BUSY");
    }
    await service.remove!(id);
    return {
      status: "removed",
      removed: true,
      preservedFiles: true,
      app: publicApp(current)
    };
  }

  if (command.method === "update") {
    await service.syncAgents();
    const current = (await service.list()).find(app => app.id === id);
    if (!current || current.agent?.sessionId || current.agent?.connectionActive) {
      throw new ProfileManagerError("应用仍有 Agent 会话或状态无法确认，不能修改连接配置。", "LOCAL_APP_BUSY");
    }
    if (current.managed) {
      throw new ProfileManagerError("请先停止应用，再修改连接配置。", "LOCAL_APP_BUSY");
    }
    if (command.input.name !== undefined && rows.some(app => app.id !== id && app.name === command.input.name)) {
      throw new ProfileManagerError("此名称已被其他已登记应用使用，请更换名称。", "LOCAL_APP_ALREADY_REGISTERED");
    }
    const existing = service.get(id);
    const merged: LocalAppInput = { ...existing, ...command.input };
    if (merged.mode === "service") {
      merged.cdpPort = null;
      merged.inspectPort = null;
      merged.agentPort = null;
    } else {
      delete merged.servicePort;
      delete merged.serviceProcess;
      delete merged.logPath;
    }
    const updatedFields = Object.keys(command.input);
    if (command.dryRun) {
      validateDryRunConfig(merged, rows, id);
      return {
        dryRun: true,
        status: "dry-run",
        valid: true,
        updatedFields,
        app: publicApp(current)
      };
    }
    await service.save(merged);
    await service.syncAgents();
    const updated = (await service.list()).find(app => app.id === id);
    return {
      status: "updated",
      updatedFields,
      app: updated ? publicApp(updated) : null
    };
  }

  if (command.method === "configure") {
    await service.syncAgents();
    const current = (await service.list()).find(app => app.id === id);
    if (!current || current.agent?.sessionId || current.agent?.connectionActive) {
      throw new ProfileManagerError("应用仍有 Agent 会话或状态无法确认，不能修改连接配置。", "LOCAL_APP_BUSY");
    }
    // Keep registration, credentials and ports; use the UI save path and its
    // managed-process / Gateway guards instead of modifying apps.json directly.
    await service.save({ ...service.get(id), ...command.input });
    await service.syncAgents();
  }
  // The same connector as the UI owns restart consent and session checks.
  const result = command.method === "connect" ? await service.connect(id, command.confirmationToken) : {};
  const app = (await service.list()).find(item => item.id === id);
  return { ...result, app: app ? publicApp(app) : null };
}
