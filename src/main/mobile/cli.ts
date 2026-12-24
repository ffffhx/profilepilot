import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { MobileDevice, MobilePairing, MobileSnapshot } from "../../shared/mobile";
import type { ProfilePilotManagementCommand, ProfilePilotManagementResponse } from "../profilepilot-management-protocol";
import { resolveLongFlagValue, splitLongFlag } from "../cli-flag-parser";
import {
  createSandboxSocketEpermError,
  isSandboxSocketPermissionError,
  SANDBOX_SOCKET_EPERM_CODE,
  SANDBOX_SOCKET_EPERM_EXIT_CODE,
  SANDBOX_SOCKET_EPERM_NEXT_STEP
} from "../native-control/errors";
import { controlRecovery } from "../../shared/control-recovery";
import { mobileEndpoint } from "./service";
import type {
  MobileConfigureDryRun,
  MobileDeviceRevokeDryRun,
  MobileDeviceUpdateDryRun,
  MobileDevicesListing,
  MobileManagementCommand
} from "./management";

const uuidSchema = z.string().uuid();

export const mobileHelp = `ppilot mobile · ProfilePilot 移动版连接服务（手机浏览器 PWA / 配套 App 远程管理本机任务）

用法：
  ppilot mobile status [--json]
  ppilot mobile snapshot [--json]
  ppilot mobile configure [--enabled on|off] [--advertised-url <HTTPS_ORIGIN> | --clear-advertised-url] [--dry-run] [--json]
  ppilot mobile pair [--endpoint <HTTPS_ORIGIN>] --output <新文件路径> [--json]
  ppilot mobile devices [--json]
  ppilot mobile device update <设备UUID> [--name <名称>] [--can-control on|off] [--dry-run] [--json]
  ppilot mobile device revoke <设备UUID> (--yes | --dry-run) [--json]
  ppilot mobile schema [命令 [子命令]] [--json]

安全与行为说明：
  - configure 对应桌面「移动版连接」开关与「手机可访问的电脑地址」（仅接受 HTTPS origin，不含路径、查询参数、片段或凭据）。
  - pair 会生成一次性 3 分钟配对令牌和二维码，仅以 0600 权限独占写入 --output 指定的新文件（不覆盖已有文件），绝不在终端 stdout/日志输出令牌、配对 URI 或二维码。
  - device revoke 为破坏性操作，必须显式传入 --yes 确认，或使用 --dry-run 预检；撤销后电脑上的任务继续保留。
`;

interface MobileContractEntry {
  command: string;
  summary: string;
  options: Array<{ name: string; type: "boolean" | "string"; required: boolean; enum?: string[] }>;
  exactlyOneOf?: string[];
  note: string;
}

const mobileContracts: Record<string, MobileContractEntry> = {
  status: {
    command: "ppilot mobile status",
    summary: "查看移动版连接服务状态、监听端口、可用 HTTPS 地址、证书指纹与已配对手机列表（别名 snapshot）",
    options: [{ name: "--json", type: "boolean", required: false }],
    note: "只读查询，不输出任何设备令牌哈希。"
  },
  snapshot: {
    command: "ppilot mobile snapshot",
    summary: "status 的同义别名，返回完整 MobileSnapshot",
    options: [{ name: "--json", type: "boolean", required: false }],
    note: "只读查询，与 ppilot mobile status 等价。"
  },
  configure: {
    command: "ppilot mobile configure",
    summary: "开启/关闭移动版连接服务，或设置/清空对外声明的 HTTPS origin 地址",
    options: [
      { name: "--enabled", type: "string", required: false, enum: ["on", "off"] },
      { name: "--advertised-url", type: "string", required: false },
      { name: "--clear-advertised-url", type: "boolean", required: false },
      { name: "--dry-run", type: "boolean", required: false },
      { name: "--json", type: "boolean", required: false }
    ],
    note: "至少指定 --enabled、--advertised-url 或 --clear-advertised-url 之一；省略 --enabled 时保留当前开关状态。"
  },
  pair: {
    command: "ppilot mobile pair",
    summary: "生成一次性手机配对凭据与二维码并独占写入 --output 新文件（0600）",
    options: [
      { name: "--endpoint", type: "string", required: false },
      { name: "--output", type: "string", required: true },
      { name: "--json", type: "boolean", required: false }
    ],
    note: "要求服务已开启并处于监听状态；终端仅输出文件路径、endpoint origin 与过期时间，绝不打印 token/uri/qr。"
  },
  devices: {
    command: "ppilot mobile devices",
    summary: "列出已授权配对的移动设备（不含令牌哈希）",
    options: [{ name: "--json", type: "boolean", required: false }],
    note: "只读查询，返回设备 ID、名称、创建时间、最近活跃时间与 canControl 权限。"
  },
  "device update": {
    command: "ppilot mobile device update <ID>",
    summary: "修改已配对手机的名称或任务控制权限（可发任务 / 仅查看）",
    options: [
      { name: "--id", type: "string", required: false },
      { name: "--name", type: "string", required: false },
      { name: "--can-control", type: "string", required: false, enum: ["on", "off"] },
      { name: "--dry-run", type: "boolean", required: false },
      { name: "--json", type: "boolean", required: false }
    ],
    note: "支持位置参数 <UUID> 或 --id <UUID>；至少指定 --name 或 --can-control 之一。"
  },
  "device revoke": {
    command: "ppilot mobile device revoke <ID>",
    summary: "撤销指定手机的配对授权并清除待确认配对码（保留电脑上的任务）",
    options: [
      { name: "--id", type: "string", required: false },
      { name: "--yes", type: "boolean", required: false },
      { name: "--dry-run", type: "boolean", required: false },
      { name: "--json", type: "boolean", required: false }
    ],
    exactlyOneOf: ["--yes", "--dry-run"],
    note: "破坏性操作，必须显式传入 --yes 确认，或使用 --dry-run 预检。"
  }
};

function parseOnOff(raw: string, flag: string): boolean {
  const value = raw.trim().toLowerCase();
  if (value === "on" || value === "true") return true;
  if (value === "off" || value === "false") return false;
  throw usageError(`${flag} 仅支持 on 或 off。`);
}

function usageError(message: string): Error & { code: string; exitCode: number } {
  return Object.assign(new Error(message), { code: "MOBILE_INVALID_ARGUMENTS", exitCode: 2 });
}

function formatHelpForContract(key: string): string {
  const entry = mobileContracts[key];
  const opts = entry.options
    .map(opt => {
      const piece = opt.name + (opt.type === "boolean" ? "" : ` <${opt.enum ? opt.enum.join("|") : "值"}>`);
      return opt.required ? piece : `[${piece}]`;
    })
    .join(" ");
  return `${entry.command} ${opts}\n\n${entry.summary}\n${entry.note}\n`;
}

function formatHuman(method: string, data: unknown): string {
  if (method === "snapshot") {
    const s = data as MobileSnapshot;
    const state = s.enabled ? (s.listening ? `运行中 (端口 ${s.port})` : "已开启（未监听）") : "已关闭";
    const lines = [
      `移动版连接：${state} · ${s.computerName} (${s.computerId})`,
      `已授权手机：${s.devices.length} 台`
    ];
    if (s.advertisedUrl) lines.push(`声明地址：${s.advertisedUrl}`);
    if (s.endpoints.length) lines.push(`可用地址：${s.endpoints.join(", ")}`);
    if (s.fingerprint) lines.push(`证书指纹：${s.fingerprint}`);
    if (s.error) lines.push(`错误：${s.error}`);
    return `${lines.join("\n")}\n`;
  }
  if (method === "devices") {
    const list = data as MobileDevicesListing;
    if (!list.devices.length) return "尚未配对任何手机。\n";
    return `${list.devices.map(d => `${d.id}  ${d.canControl ? "可控制" : "仅查看"}  ${d.name}  ${d.lastSeen ? `最近连接 ${d.lastSeen}` : "尚未连接"}`).join("\n")}\n`;
  }
  if (method === "configure") {
    if (data && typeof data === "object" && "dryRun" in data) {
      const preview = data as MobileConfigureDryRun;
      return `[Dry Run] 移动版连接配置预览：enabled=${preview.next.enabled ? "on" : "off"} advertisedUrl=${preview.next.advertisedUrl || "(空)"} changed=${preview.changed}\n`;
    }
    return formatHuman("snapshot", data);
  }
  if (method === "pair") {
    const info = data as { file: string; endpoint: string; expiresAt: string };
    return `已生成一次性配对凭据并安全写入（0600）：${info.file}\n连接地址：${info.endpoint}\n过期时间：${info.expiresAt}\n`;
  }
  if (method === "device-update") {
    if (data && typeof data === "object" && "dryRun" in data) {
      const preview = data as MobileDeviceUpdateDryRun;
      return `[Dry Run] 将更新设备 ${preview.id}：name=${preview.next.name} canControl=${preview.next.canControl} changed=${preview.changed}\n`;
    }
    const updated = data as { device: MobileDevice };
    return `已更新手机设备：${updated.device.name} (${updated.device.id}) · ${updated.device.canControl ? "可控制" : "仅查看"}\n`;
  }
  if (method === "device-revoke") {
    if (data && typeof data === "object" && "dryRun" in data) {
      const preview = data as MobileDeviceRevokeDryRun;
      return `[Dry Run] ${preview.exists ? `将撤销设备 ${preview.device?.name} (${preview.id})` : `未找到设备 ${preview.id}`}\n`;
    }
    const revoked = data as { id: string; remainingDevices: number };
    return `已撤销手机授权：${revoked.id}（剩余 ${revoked.remainingDevices} 台已配对设备）\n`;
  }
  return `${JSON.stringify(data, null, 2)}\n`;
}

function writeSuccess(io: Pick<NodeJS.Process, "stdout">, json: boolean, method: string, data: unknown): void {
  if (json) io.stdout.write(`${JSON.stringify({ ok: true, data }, null, 2)}\n`);
  else io.stdout.write(formatHuman(method, data));
}

function writeError(io: Pick<NodeJS.Process, "stderr">, json: boolean, code: string, message: string, extra?: Record<string, unknown>): void {
  if (json) io.stderr.write(`${JSON.stringify({ ok: false, ...(extra || {}), error: { code, message, ...(extra || {}) } }, null, 2)}\n`);
  else io.stderr.write(`[ProfilePilot] ${message} (${code})\n`);
}

function parseFlags(
  tokens: string[],
  allowedValueFlags: Set<string>,
  allowedBoolFlags: Set<string>,
  allowPositionals = false
): { flags: Map<string, string>; bools: Set<string>; positionals: string[] } {
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  const fail = (message: string): never => { throw usageError(message); };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith("-")) {
      if (!allowPositionals) throw usageError(`不支持的位置参数：${token}`);
      positionals.push(token);
      continue;
    }
    const parsed = splitLongFlag(token);
    if (!parsed) throw usageError(`无效参数：${token}`);
    const key = parsed.flag;
    if (key === "--json") {
      if (parsed.hasInlineValue) throw usageError("--json 是布尔开关，不接受值。");
      bools.add("--json");
      continue;
    }
    if (allowedBoolFlags.has(key)) {
      if (parsed.hasInlineValue) throw usageError(`${key} 是布尔开关，不接受值。`);
      if (bools.has(key)) throw usageError(`参数重复：${key}`);
      bools.add(key);
      continue;
    }
    if (allowedValueFlags.has(key)) {
      if (flags.has(key)) throw usageError(`参数重复：${key}`);
      const resolved = resolveLongFlagValue(tokens, i, parsed, {
        allowEmpty: false,
        onError: fail,
        missingMessage: `${key} 缺少参数值。`
      });
      flags.set(key, resolved.value);
      i = resolved.nextIndex;
      continue;
    }
    throw usageError(`未知参数：${key}`);
  }
  return { flags, bools, positionals };
}

type RequestFn = (command: ProfilePilotManagementCommand) => Promise<ProfilePilotManagementResponse>;

export async function runMobileCli(
  rawArgs: string[],
  request: RequestFn,
  io: Pick<NodeJS.Process, "stdout" | "stderr"> = process
): Promise<number> {
  const json = rawArgs.includes("--json");
  if (!rawArgs.length || rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
    io.stdout.write(mobileHelp);
    return 0;
  }

  try {
    if (rawArgs[0] === "schema") {
      const schemaTokens = rawArgs.slice(1).filter(token => token !== "--json");
      if (schemaTokens.length > 2) throw usageError("用法：ppilot mobile schema [命令 [子命令]] [--json]");
      if (!schemaTokens.length) {
        const payload = { version: 1, command: "ppilot mobile", commands: Object.keys(mobileContracts) };
        io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      }
      const key = schemaTokens.join(" ");
      if (!Object.hasOwn(mobileContracts, key)) throw usageError(`未知移动版命令：${key}`);
      io.stdout.write(`${JSON.stringify({ version: 1, ...mobileContracts[key] }, null, 2)}\n`);
      return 0;
    }

    const head = rawArgs[0];
    if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
      const subKey = head === "device" && rawArgs[1] && !rawArgs[1].startsWith("-") ? `device ${rawArgs[1]}` : head;
      io.stdout.write(Object.hasOwn(mobileContracts, subKey) ? formatHelpForContract(subKey) : mobileHelp);
      return 0;
    }

    let command: MobileManagementCommand;
    let pairOutputFile: string | undefined;

    if (head === "status" || head === "snapshot") {
      parseFlags(rawArgs.slice(1), new Set(), new Set());
      command = { action: "mobile", method: "snapshot" };
    } else if (head === "devices") {
      parseFlags(rawArgs.slice(1), new Set(), new Set());
      command = { action: "mobile", method: "devices" };
    } else if (head === "configure") {
      const { flags, bools } = parseFlags(
        rawArgs.slice(1),
        new Set(["--enabled", "--advertised-url"]),
        new Set(["--clear-advertised-url", "--dry-run"])
      );
      if (flags.has("--advertised-url") && bools.has("--clear-advertised-url")) {
        throw usageError("--advertised-url 与 --clear-advertised-url 不能同时使用。");
      }
      const params: { enabled?: boolean; advertisedUrl?: string; dryRun?: boolean } = {};
      if (flags.has("--enabled")) params.enabled = parseOnOff(flags.get("--enabled")!, "--enabled");
      if (bools.has("--clear-advertised-url")) {
        params.advertisedUrl = "";
      } else if (flags.has("--advertised-url")) {
        try {
          params.advertisedUrl = mobileEndpoint(flags.get("--advertised-url")!.trim());
        } catch (error) {
          throw usageError(error instanceof Error ? error.message : "无效的 --advertised-url。");
        }
      }
      if (params.enabled === undefined && params.advertisedUrl === undefined) {
        throw usageError("configure 至少需要指定 --enabled on|off、--advertised-url <HTTPS_ORIGIN> 或 --clear-advertised-url。");
      }
      if (bools.has("--dry-run")) params.dryRun = true;
      command = { action: "mobile", method: "configure", params };
    } else if (head === "pair") {
      const { flags } = parseFlags(rawArgs.slice(1), new Set(["--endpoint", "--output"]), new Set());
      const output = flags.get("--output");
      if (!output) {
        throw usageError("pair 必须指定 --output <新文件路径>；配对令牌与二维码绝不打印到终端。");
      }
      let endpoint: string | undefined;
      if (flags.has("--endpoint")) {
        try {
          endpoint = mobileEndpoint(flags.get("--endpoint")!.trim());
        } catch (error) {
          throw usageError(error instanceof Error ? error.message : "无效的 --endpoint。");
        }
      }
      pairOutputFile = path.resolve(output);
      command = { action: "mobile", method: "pair", params: endpoint ? { endpoint } : {} };
    } else if (head === "device") {
      const sub = rawArgs[1];
      if (!sub || !["update", "revoke"].includes(sub)) {
        throw usageError("用法：ppilot mobile device <update|revoke> <设备UUID> [参数...]");
      }
      if (sub === "update") {
        const { flags, bools, positionals } = parseFlags(
          rawArgs.slice(2),
          new Set(["--id", "--name", "--can-control"]),
          new Set(["--dry-run"]),
          true
        );
        if (positionals.length > 1) throw usageError("device update 仅接受一个位置参数 <设备UUID>。");
        if (positionals.length === 1 && flags.has("--id")) throw usageError("设备 UUID 不能同时通过位置参数和 --id 指定。");
        const id = (flags.get("--id") ?? positionals[0] ?? "").trim();
        if (!id || !uuidSchema.safeParse(id).success) {
          throw usageError("device update 需要有效的设备 UUID（从 ppilot mobile devices 获取）。");
        }
        const params: { id: string; name?: string; canControl?: boolean; dryRun?: boolean } = { id };
        if (flags.has("--name")) {
          const name = flags.get("--name")!.trim();
          if (!name || name.length > 80) throw usageError("--name 必须为 1–80 个非空字符。");
          params.name = name;
        }
        if (flags.has("--can-control")) {
          params.canControl = parseOnOff(flags.get("--can-control")!, "--can-control");
        }
        if (params.name === undefined && params.canControl === undefined) {
          throw usageError("device update 至少需要指定 --name 或 --can-control on|off。");
        }
        if (bools.has("--dry-run")) params.dryRun = true;
        command = { action: "mobile", method: "device-update", params };
      } else {
        const { flags, bools, positionals } = parseFlags(
          rawArgs.slice(2),
          new Set(["--id"]),
          new Set(["--yes", "--dry-run"]),
          true
        );
        if (positionals.length > 1) throw usageError("device revoke 仅接受一个位置参数 <设备UUID>。");
        if (positionals.length === 1 && flags.has("--id")) throw usageError("设备 UUID 不能同时通过位置参数和 --id 指定。");
        const id = (flags.get("--id") ?? positionals[0] ?? "").trim();
        if (!id || !uuidSchema.safeParse(id).success) {
          throw usageError("device revoke 需要有效的设备 UUID（从 ppilot mobile devices 获取）。");
        }
        const yes = bools.has("--yes");
        const dryRun = bools.has("--dry-run");
        if (yes && dryRun) throw usageError("--yes 与 --dry-run 不能同时使用。");
        if (!yes && !dryRun) throw usageError("撤销手机授权需要显式传入 --yes 确认，或使用 --dry-run 预检。");
        command = { action: "mobile", method: "device-revoke", params: dryRun ? { id, dryRun: true } : { id } };
      }
    } else {
      throw usageError(`未知移动版命令：${head}。运行 ppilot mobile --help 查看用法。`);
    }

    if (command.method === "pair" && pairOutputFile) {
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(pairOutputFile, "wx", 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        throw usageError(code === "EEXIST" ? `输出文件已存在，不会覆盖：${pairOutputFile}` : `无法创建配对输出文件：${pairOutputFile}`);
      }
      let written = false;
      try {
        const response = await request(command);
        if (!response.ok) {
          writeError(io, json, response.error.code, response.error.message);
          return response.error.code === "MOBILE_SERVICE_UNAVAILABLE" ? 69 : 1;
        }
        const pair = response.data as MobilePairing;
        await handle.writeFile(`${JSON.stringify(pair, null, 2)}\n`, "utf8");
        written = true;
        let endpoint = "";
        try {
          endpoint = new URL(pair.webPairUrl).origin;
        } catch {
          endpoint = "";
        }
        writeSuccess(io, json, "pair", {
          file: pairOutputFile,
          endpoint,
          expiresAt: pair.expiresAt
        });
        return 0;
      } finally {
        await handle.close();
        if (!written) await fs.rm(pairOutputFile, { force: true }).catch(() => {});
      }
    }

    const response = await request(command);
    if (!response.ok) {
      writeError(io, json, response.error.code, response.error.message);
      return response.error.code === "MOBILE_SERVICE_UNAVAILABLE" ? 69 : 1;
    }
    writeSuccess(io, json, command.method, response.data);
    return 0;
  } catch (error) {
    if (isSandboxSocketPermissionError(error)) {
      const wrapped = createSandboxSocketEpermError(error);
      const recovery = controlRecovery(SANDBOX_SOCKET_EPERM_CODE);
      writeError(io, json, SANDBOX_SOCKET_EPERM_CODE, wrapped.message, {
        retryable: false,
        actionOutcome: "not-executed",
        nextStep: SANDBOX_SOCKET_EPERM_NEXT_STEP,
        recovery
      });
      return SANDBOX_SOCKET_EPERM_EXIT_CODE;
    }
    const candidate = error as NodeJS.ErrnoException & { exitCode?: number };
    if (candidate?.exitCode === 2) {
      writeError(io, json, candidate.code || "MOBILE_INVALID_ARGUMENTS", candidate.message);
      return 2;
    }
    const unavailable = candidate?.code === "ENOENT" || candidate?.code === "ECONNREFUSED" || candidate?.code === "EPIPE";
    writeError(
      io,
      json,
      unavailable ? "PROFILEPILOT_APP_NOT_RUNNING" : (typeof candidate?.code === "string" ? candidate.code : "MOBILE_CLI_ERROR"),
      unavailable ? "无法连接 ProfilePilot。请先启动桌面应用后重试。" : (candidate?.message || String(error))
    );
    return unavailable ? 69 : 1;
  }
}
