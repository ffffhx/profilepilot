import { controlRecovery } from "../shared/control-recovery";
import type {
  ExtensionMigrationDiffResult,
  ProfileExtensionInfo
} from "../shared/types";
import type { BrowserExtensionManagementCommand } from "./browser-extensions-management";
import { resolveLongFlagValue, splitLongFlag } from "./cli-flag-parser";
import { isLikelyExtensionId } from "./extension-scan";
import {
  createSandboxSocketEpermError,
  isSandboxSocketPermissionError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE,
  SANDBOX_SOCKET_EPERM_NEXT_STEP
} from "./native-control/errors";
import type {
  ProfilePilotManagementCommand,
  ProfilePilotManagementResponse
} from "./profilepilot-management-protocol";

export type BrowserManagementRequester = (
  command: ProfilePilotManagementCommand
) => Promise<ProfilePilotManagementResponse>;

export interface ParsedBrowserExtensionsCli {
  command: Extract<
    BrowserExtensionManagementCommand,
    { action: `browser.extension.${string}` }
  >;
  json: boolean;
}

export const browserExtensionsCliHelp = `ppilot browser extension · Chrome Profile 扩展管理

用法：
  ppilot browser extension scan <PROFILE> [--json]
  ppilot browser extension list <PROFILE> [--json]
  ppilot browser extension diff <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--json]
  ppilot browser extension migrate <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--all] [--dry-run] [--json]
  ppilot browser extension delete <PROFILE> <EXT_ID> (--yes | --dry-run) [--json]

说明：
  - <PROFILE> / <SRC> / <DST> 支持 Profile 名称或 ID（如 native:Default、isolated:<id>）。
  - --id 可重复指定或逗号分隔多个 32 位 Chrome 扩展 ID；省略 --id 时对源 Profile 全部用户扩展操作。
  - migrate 默认仅同步有差异的扩展（--all 强制同步全部所选扩展）；传入 --dry-run 可只读预览迁移计划。
  - delete 为破坏性操作，必须显式指定 --yes 执行删除，或指定 --dry-run 预览删除范围（Profile 需先关闭）。
`;

const USAGE_EXIT_CODE = 64;
const SERVER_UNAVAILABLE_EXIT_CODE = 69;
const COMMAND_FAILED_EXIT_CODE = 1;

function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "BROWSER_CLI_INVALID_ARGUMENTS" });
}

function appendExtensionIds(target: string[], raw: string): void {
  const parts = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (!parts.length) {
    invalid("--id 需要至少一个 32 位 Chrome 扩展 ID。");
  }
  for (const part of parts) {
    if (!isLikelyExtensionId(part)) {
      invalid(`无效的 Chrome 扩展 ID：${part}（应为 32 位 a-p 小写字母）。`);
    }
    if (!target.includes(part)) target.push(part);
  }
}

export function parseBrowserExtensionsCliArgs(args: string[]): ParsedBrowserExtensionsCli {
  let json = false;
  const cleaned: string[] = [];
  for (const token of args) {
    const parsed = splitLongFlag(token);
    if (parsed?.flag === "--json") {
      if (parsed.hasInlineValue) invalid("--json 是布尔开关，不接受值。");
      json = true;
      continue;
    }
    cleaned.push(token);
  }

  const verb = cleaned[0];
  const rest = cleaned.slice(1);
  if (!verb) {
    invalid("用法：ppilot browser extension <scan|list|diff|migrate|delete> ...");
  }

  if (verb === "scan" || verb === "list") {
    if (rest.length !== 1 || rest[0].startsWith("-")) {
      invalid(`用法：ppilot browser extension ${verb} <PROFILE> [--json]`);
    }
    const selector = rest[0].trim();
    if (!selector) invalid(`${verb} 需要 Profile 名称或 ID。`);
    return { json, command: { action: "browser.extension.scan", selector } };
  }

  if (verb === "diff" || verb === "migrate") {
    const positionals: string[] = [];
    const extensionIds: string[] = [];
    let includeData = false;
    let openInstallPages = false;
    let onlyChanged = true;
    let dryRun = false;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`extension ${verb} 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--id") {
        const resolved = resolveLongFlagValue(rest, i, parsed, {
          onError: invalid,
          missingMessage: "--id 需要 Chrome 扩展 ID。"
        });
        appendExtensionIds(extensionIds, resolved.value);
        i = resolved.nextIndex;
        continue;
      }
      if (parsed.flag === "--include-data") {
        if (parsed.hasInlineValue) invalid("--include-data 是布尔开关，不接受值。");
        includeData = true;
        continue;
      }
      if (parsed.flag === "--open-install-pages") {
        if (parsed.hasInlineValue) invalid("--open-install-pages 是布尔开关，不接受值。");
        openInstallPages = true;
        continue;
      }
      if (verb === "migrate" && (parsed.flag === "--all" || parsed.flag === "--full")) {
        if (parsed.hasInlineValue) invalid(`${parsed.flag} 是布尔开关，不接受值。`);
        onlyChanged = false;
        continue;
      }
      if (verb === "migrate" && parsed.flag === "--dry-run") {
        if (parsed.hasInlineValue) invalid("--dry-run 是布尔开关，不接受值。");
        dryRun = true;
        continue;
      }
      invalid(`extension ${verb} 不支持参数 ${token}。`);
    }

    if (positionals.length !== 2 || !positionals[0].trim() || !positionals[1].trim()) {
      invalid(
        verb === "diff"
          ? "用法：ppilot browser extension diff <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--json]"
          : "用法：ppilot browser extension migrate <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--all] [--dry-run] [--json]"
      );
    }

    if (verb === "diff") {
      return {
        json,
        command: {
          action: "browser.extension.diff",
          source: positionals[0].trim(),
          target: positionals[1].trim(),
          ...(extensionIds.length ? { extensionIds } : {}),
          ...(includeData ? { includeData: true } : {}),
          ...(openInstallPages ? { openInstallPages: true } : {})
        }
      };
    }

    return {
      json,
      command: {
        action: "browser.extension.migrate",
        source: positionals[0].trim(),
        target: positionals[1].trim(),
        ...(extensionIds.length ? { extensionIds } : {}),
        ...(includeData ? { includeData: true } : {}),
        ...(openInstallPages ? { openInstallPages: true } : {}),
        ...(onlyChanged ? {} : { onlyChanged: false }),
        ...(dryRun ? { dryRun: true } : {})
      }
    };
  }

  if (verb === "delete") {
    const positionals: string[] = [];
    let yes = false;
    let dryRun = false;
    for (const token of rest) {
      const parsed = splitLongFlag(token);
      if (!parsed) {
        if (token.startsWith("-")) invalid(`extension delete 不支持参数 ${token}。`);
        positionals.push(token);
        continue;
      }
      if (parsed.flag === "--yes") {
        if (parsed.hasInlineValue) invalid("--yes 是布尔开关，不接受值。");
        yes = true;
        continue;
      }
      if (parsed.flag === "--dry-run") {
        if (parsed.hasInlineValue) invalid("--dry-run 是布尔开关，不接受值。");
        dryRun = true;
        continue;
      }
      invalid(`extension delete 不支持参数 ${token}。`);
    }
    if (positionals.length !== 2 || !positionals[0].trim() || !positionals[1].trim()) {
      invalid("用法：ppilot browser extension delete <PROFILE> <EXT_ID> (--yes | --dry-run) [--json]");
    }
    const extensionId = positionals[1].trim();
    if (!isLikelyExtensionId(extensionId)) {
      invalid(`无效的 Chrome 扩展 ID：${extensionId}（应为 32 位 a-p 小写字母）。`);
    }
    if (yes && dryRun) {
      invalid("delete 不能同时指定 --yes 和 --dry-run。");
    }
    if (!yes && !dryRun) {
      throw Object.assign(
        new Error("删除插件属于破坏性操作，必须显式传入 --yes，或先传入 --dry-run 预览。"),
        { code: "EXTENSION_DELETE_CONFIRMATION_REQUIRED" }
      );
    }
    return {
      json,
      command: {
        action: "browser.extension.delete",
        selector: positionals[0].trim(),
        extensionId,
        ...(dryRun ? { dryRun: true } : { confirmed: true })
      }
    };
  }

  invalid(`不支持的 browser extension 子命令：${verb}。可用：scan、list、diff、migrate、delete。`);
}

function formatExtensionScanHuman(data: Record<string, unknown>): string {
  const extensions = Array.isArray(data.extensions) ? (data.extensions as ProfileExtensionInfo[]) : [];
  const header = `${String(data.profileName || data.profileId)} (${String(data.profileId)}) · 共 ${extensions.length} 个扩展`;
  if (!extensions.length) return `${header}\n`;
  const lines = extensions.map(
    (ext) =>
      `  ${ext.enabled ? "启用" : "禁用"}  ${ext.id}  ${ext.name} v${ext.version} [${ext.installType}]${ext.hasLocalData ? " (含本地数据)" : ""}`
  );
  return `${header}\n${lines.join("\n")}\n`;
}

function formatExtensionDiffHuman(diff: ExtensionMigrationDiffResult, prefix = "扩展差异"): string {
  const s = diff.summary;
  const header = `${prefix}：缺失 ${s.missingCount} · 变更 ${s.changedCount} · 一致 ${s.sameCount} · 需安装页 ${s.needsInstallPageCount} · 手动加载 ${s.manualLoadCount} · 仅目标有 ${s.targetOnlyCount}`;
  if (!diff.items.length) return `${header}\n`;
  const lines = diff.items.map(
    (item) => `  [${item.status}] ${item.id}  ${item.name} (${item.sourceVersion} -> ${item.targetVersion || "无"}) · ${item.reason}`
  );
  return `${header}\n${lines.join("\n")}\n`;
}

function formatExtensionSuccessHuman(
  action: ParsedBrowserExtensionsCli["command"]["action"],
  data: Record<string, unknown>
): string {
  if (action === "browser.extension.scan") {
    return formatExtensionScanHuman(data);
  }
  if (action === "browser.extension.diff") {
    return formatExtensionDiffHuman(data as unknown as ExtensionMigrationDiffResult);
  }
  if (action === "browser.extension.migrate") {
    if (data.dryRun) {
      return formatExtensionDiffHuman(
        data.diff as ExtensionMigrationDiffResult,
        "[Dry Run] 扩展迁移预览"
      );
    }
    const copied = Array.isArray(data.copiedExtensions) ? data.copiedExtensions.length : 0;
    const loaded = Array.isArray(data.loadedLocalExtensions) ? data.loadedLocalExtensions.length : 0;
    const dataCopies = Array.isArray(data.dataCopies) ? data.dataCopies.length : 0;
    const skipped = Array.isArray(data.skippedExtensions) ? data.skippedExtensions.length : 0;
    return `扩展迁移完成：已写入持久安装 ${copied} · 运行时加载 ${loaded} · 数据项 ${dataCopies} · 跳过 ${skipped}\n`;
  }
  if (action === "browser.extension.delete") {
    if (data.dryRun) {
      const blocked = typeof data.blockedReason === "string" && data.blockedReason ? `（阻止原因：${data.blockedReason}）` : "";
      return `[Dry Run] 将从 ${String(data.profileName)} (${String(data.profileId)}) 删除扩展 ${String(data.extensionName)} (${String(data.extensionId)})${blocked}\n`;
    }
    const deletedCount = Array.isArray(data.deletedPaths) ? data.deletedPaths.length : 0;
    return `已删除扩展 ${String(data.extensionName)} (${String(data.extensionId)})，清理 ${deletedCount} 个路径。\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

function writeError(
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  json: boolean,
  code: string,
  message: string,
  details?: unknown
): void {
  if (json) {
    io.stderr.write(
      `${JSON.stringify({
        ok: false,
        code,
        error: message,
        recovery: controlRecovery(code),
        ...(details === undefined ? {} : { details })
      })}\n`
    );
    return;
  }
  io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
}

export async function runBrowserExtensionsCli(
  args: string[],
  io: Pick<NodeJS.Process, "stdout" | "stderr">,
  request?: BrowserManagementRequester
): Promise<number> {
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    io.stdout.write(browserExtensionsCliHelp);
    return 0;
  }

  const jsonRequested = args.includes("--json");
  let parsed: ParsedBrowserExtensionsCli;
  try {
    parsed = parseBrowserExtensionsCliArgs(args);
  } catch (error) {
    const code = (error as { code?: string })?.code || "BROWSER_CLI_INVALID_ARGUMENTS";
    const message = error instanceof Error ? error.message : String(error);
    writeError(io, jsonRequested, code, message);
    return USAGE_EXIT_CODE;
  }

  if (!request) {
    writeError(
      io,
      parsed.json,
      "PROFILEPILOT_MANAGEMENT_UNAVAILABLE",
      "扩展管理入口需要 ProfilePilot 管理服务连接；请通过 ppilot browser extension 运行。"
    );
    return SERVER_UNAVAILABLE_EXIT_CODE;
  }

  let response: ProfilePilotManagementResponse;
  try {
    response = await request(parsed.command);
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) {
      const wrapped = createSandboxSocketEpermError(error);
      if (parsed.json) {
        io.stderr.write(
          `${JSON.stringify({
            ok: false,
            code: SANDBOX_SOCKET_EPERM_CODE,
            retryable: false,
            actionOutcome: "not-executed",
            nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
            recovery: controlRecovery(SANDBOX_SOCKET_EPERM_CODE),
            error: wrapped.message
          })}\n`
        );
      } else {
        io.stderr.write(`[ProfilePilot] ${wrapped.message} (${SANDBOX_SOCKET_EPERM_CODE})\n`);
      }
      return SANDBOX_SOCKET_EPERM_EXIT_CODE;
    }
    const candidate = error as NodeJS.ErrnoException;
    const unavailable = candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
    const code = unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : "PROFILEPILOT_CLI_CONNECTION_ERROR";
    const message = unavailable ? "无法连接 ProfilePilot。请先启动桌面应用后重试。" : candidate?.message || String(error);
    writeError(io, parsed.json, code, message);
    return unavailable ? SERVER_UNAVAILABLE_EXIT_CODE : COMMAND_FAILED_EXIT_CODE;
  }

  if (!response.ok) {
    writeError(io, parsed.json, response.error.code, response.error.message, response.error.details);
    return COMMAND_FAILED_EXIT_CODE;
  }

  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ ok: true, result: response.data }, null, 2)}\n`);
  } else {
    io.stdout.write(formatExtensionSuccessHuman(parsed.command.action, response.data as Record<string, unknown>));
  }
  return 0;
}
