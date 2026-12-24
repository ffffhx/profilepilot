import { readFileSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { parseBrowserCliRoute, runBrowserCli } from "./browser-cli";
import { browserGatewayRoot } from "./browser-gateway-client";
import { engineHelp } from "./browser-engine/arguments";
import type { LocalAppManagementCommand } from "./local-apps/management";
import type { ProfilePilotManagementResponse } from "./profilepilot-management-protocol";
import { commandGuidance, handleControlCliDiscovery } from "./control-cli-contract";
import { controlRecovery } from "../shared/control-recovery";
import {
  electronCommands,
  executeElectronManagementCli,
  isElectronManagementCommand,
  normalizeElectronManagementInput
} from "./electron-management-cli";

export { electronCommands };

interface ElectronTarget { id: string; name: string; port: number }

export function listElectronTargets(homeDir?: string, env: NodeJS.ProcessEnv = process.env): ElectronTarget[] {
  let catalog;
  try { catalog = JSON.parse(readFileSync(path.join(browserGatewayRoot(homeDir, env), "managed-profiles.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  if (!Array.isArray(catalog.profiles)) throw new Error("应用连接登记无法读取，请在 ProfilePilot 的本地应用中检查连接。");
  return catalog.profiles.filter((entry: Record<string, unknown>) =>
    typeof entry?.profileId === "string" && entry.profileId.startsWith("local-app:") &&
    typeof entry.profileName === "string" && validPort(entry.publicPort) && validPort(entry.electronCdpPort)
  ).map((entry: { profileId: string; profileName: string; publicPort: number }) => ({
    id: entry.profileId, name: entry.profileName, port: entry.publicPort
  }));
}

function validPort(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

export const electronCliHelp = `ppilot electron · Electron 应用控制与生命周期管理

  ppilot electron list [--json]                         查询已接入 Gateway 的应用与 Agent 端口
  ppilot electron list --all [--json]                   查询全部登记（含 service 模式）及实时状态
  ppilot electron inspect NAME_OR_ID [--json]           检查应用进程、调试连接和控制权
  ppilot electron doctor NAME_OR_ID [--session TASK]    按当前任务判断可用性
  ppilot electron logs NAME_OR_ID [--tail 100] [--grep 关键词] 查看托管进程输出日志
  ppilot electron register --params-file FILE [--dry-run] 登记新应用（launch/attach/service），不启动
  ppilot electron update NAME_OR_ID --params-file FILE [--dry-run] 编辑已停止应用的完整登记配置
  ppilot electron configure NAME_OR_ID --params-file FILE  修正启动路径；JSON 字段 command/cwd
  ppilot electron start NAME_OR_ID [--json]             启动已停止的 launch / service 托管应用
  ppilot electron stop NAME_OR_ID [--json]              停止运行中的 launch / service 托管应用
  ppilot electron restart NAME_OR_ID [--json]           重启运行中的 launch / service 托管应用
  ppilot electron remove NAME_OR_ID --yes|--dry-run     移除已停止应用的登记（保留项目文件）
  ppilot electron connect NAME_OR_ID [--json]           连接已有应用；已停止时按登记启动
      [--confirmation-token TOKEN]                     使用本次返回的重启确认，不强制退出
  ppilot electron preview NAME_OR_ID [--out FILE]       通过 Gateway 捕获非激活应用窗口预览
  ppilot electron show NAME_OR_ID [--json]              通过 Gateway 显示已连接应用窗口
  ppilot electron schema [COMMAND]                     查询命令参数与最小示例
  ppilot electron --session TASK --cdp PORT snapshot -i  读取应用窗口
  ppilot electron --session TASK --cdp PORT click @e1     点击控件
  ppilot electron --session TASK --cdp PORT screenshot   截图
  ppilot electron --session TASK --cdp PORT tab list     查询应用页面
  ppilot electron --session TASK --cdp PORT status       检查控制权
  ppilot electron --session TASK --cdp PORT handoff      交给用户操作
  ppilot electron --session TASK --cdp PORT complete     完成会话

先用 list --all 核对登记；未登记可用 register，之后 start / connect；PORT 是 Agent 逻辑端口。
connect 复用应用的连接流程；restart-required 返回确认令牌，未经授权不自动重启。
连接超时先 inspect 核查结果，不重复提交；管理命令不接管或恢复其他 Agent 会话。
只连接 Electron 应用，不接受浏览器 Profile、浏览器扩展连接或原始调试端口。
页面读取、点击、输入与截图复用浏览器引擎；菜单栏、托盘和系统对话框不属于页面控制范围。
Gateway 限制新建和关闭应用窗口。接管、暂停、冲突及会话结束规则与浏览器一致。
连接参数放在命令前；后续命令保持同一 --session 和 --cdp。

`;

export async function runElectronCli(
  rawInput: string[], io: Pick<NodeJS.Process, "stdout" | "stderr"> = process,
  env: NodeJS.ProcessEnv = process.env,
  runtime: { targets?: () => ElectronTarget[]; browser?: typeof runBrowserCli; stdin?: Readable; homeDir?: string;
    request?: (command: LocalAppManagementCommand) => Promise<ProfilePilotManagementResponse> } = {}
): Promise<number> {
  const input = normalizeElectronManagementInput(rawInput);
  try {
    const schemaTarget = ["schema", "capabilities", "help"].includes(input[0]) ? input[1] : input[0];
    if (schemaTarget && Object.hasOwn(electronCommands, schemaTarget) && handleControlCliDiscovery("electron", input, electronCommands, io)) return 0;
    if (["schema", "capabilities"].includes(input[0]) && (!input[1] || input[1] === "--json")) {
      if (handleControlCliDiscovery("electron", input, electronCommands, io)) return 0;
    }
    if (isElectronManagementCommand(input)) {
      return await executeElectronManagementCli(input, io, runtime.stdin || process.stdin, runtime.request);
    }
    const route = parseBrowserCliRoute(input);
    const command = route.args[route.commandIndex];
    // Common page commands use the browser contract, including its narrow
    // schema/help. This local branch never probes or attaches the target.
    const tail = route.args.slice(route.commandIndex);
    if (["schema", "capabilities"].includes(command) || command && !Object.hasOwn(electronCommands, command) && (tail.includes("--help") || command === "help" && tail.length > 1)) {
      const stdout = Object.create(io.stdout) as NodeJS.Process["stdout"];
      stdout.write = ((value: any) => io.stdout.write(String(value).replaceAll("ppilot browser", "ppilot electron"))) as typeof stdout.write;
      const proxy = { stdout, stderr: io.stderr };
      return (runtime.browser || runBrowserCli)(["--connection", "gateway", ...route.args], proxy, env);
    }
    if (!input.length || route.help || ["help", "--help", "-h"].includes(command)) {
      io.stdout.write(electronCliHelp + engineHelp.replaceAll("ppilot browser", "ppilot electron") + "\n");
      return 0;
    }
    const prefix = route.args.slice(0, route.commandIndex);
    if (route.connection === "extension" && route.explicit || prefix.some(arg => arg === "--profile" || arg.startsWith("--profile="))) {
      throw new Error("Electron 使用 Gateway；请用 --cdp 指定应用的 Agent 逻辑端口。");
    }
    if (["profiles", "use", "connect", "disconnect", "close", "extension", "device", "bifrost", "profile"].includes(command)) {
      throw new Error("此命令属于浏览器管理；Electron 应用请用 list 查询目标，再用 --cdp 指定应用，结束任务用 complete 或 release。");
    }
    const targets = () => (runtime.targets || (() => listElectronTargets(runtime.homeDir, env)))();
    if (command === "list") {
      if (route.port !== undefined || route.args.some((arg, index) => index !== route.commandIndex && arg !== "--json")) {
        throw new Error("用法：ppilot electron list [--json]");
      }
      io.stdout.write(JSON.stringify({ ok: true, apps: targets(), nextCommand: commandGuidance("electron", "list", electronCommands),
        note: "此列表只含已接入目标；空列表请用 list --all 核对登记。未登记可使用 register。" }, null, 2) + "\n");
      return 0;
    }
    const local = ["capabilities", "schema", "version"].includes(command) || !command && prefix.some(arg => ["--version", "-V"].includes(arg));
    if (!local && (route.port === undefined || !targets().some(target => target.port === route.port))) {
      throw new Error("请用 ppilot electron list 查询已接入应用，并在命令前用 --cdp 指定其中的 Agent 逻辑端口。");
    }
    return await (runtime.browser || runBrowserCli)(["--connection", "gateway", ...route.args], io, env);
  } catch (error) {
    io.stderr.write(JSON.stringify({ ok: false, code: "ELECTRON_CLI_INVALID_ARGUMENTS", error: error instanceof Error ? error.message : String(error), recovery: controlRecovery("ELECTRON_CLI_INVALID_ARGUMENTS"), guidance: commandGuidance("electron", input[0], electronCommands) }) + "\n");
    return 64;
  }
}
