import { readFile } from "node:fs/promises";
import path from "node:path";
import { MAC_FULL_DISK_ACCESS_STEPS } from "../../shared/native-extension-only";
import { nativeChromeUserDataDir } from "../chrome-launch";
import { parseNativeDebugEndpoint } from "../tasks/native-installer";

export type DevToolsActivePortStatus =
  | "ready"
  | "missing"
  | "permission_denied"
  | "invalid"
  | "error";

export type DevToolsActivePortCode =
  | "DEVTOOLS_ACTIVE_PORT_READY"
  | "DEVTOOLS_ACTIVE_PORT_MISSING"
  | "MACOS_TCC_PERMISSION_DENIED"
  | "DEVTOOLS_ACTIVE_PORT_PERMISSION_DENIED"
  | "DEVTOOLS_ACTIVE_PORT_INVALID"
  | "DEVTOOLS_ACTIVE_PORT_READ_ERROR";

export interface DevToolsActivePortInspection {
  status: DevToolsActivePortStatus;
  code: DevToolsActivePortCode;
  path: string;
  endpoint?: string;
  errno?: string;
  tccDenied: boolean;
  message: string;
  remediation?: string;
}

export interface InspectDevToolsActivePortOptions {
  userDataDir?: string;
  platform?: NodeJS.Platform;
  readFile?: (filePath: string, encoding: BufferEncoding) => Promise<string>;
}

/**
 * Inspects Chrome's `DevToolsActivePort` and cleanly differentiates:
 * - missing (`ENOENT` / remote debugging not enabled in `chrome://inspect/#remote-debugging`)
 * - macOS TCC / OS permission denial (`EPERM` / `EACCES`)
 * - malformed / stale contents
 */
export async function inspectNativeDevToolsActivePort(
  options: InspectDevToolsActivePortOptions = {}
): Promise<DevToolsActivePortInspection> {
  const platform = options.platform ?? process.platform;
  const userDataDir = options.userDataDir ?? nativeChromeUserDataDir();
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const reader = options.readFile ?? ((filePath: string, encoding: BufferEncoding) => readFile(filePath, encoding));

  let raw: string;
  try {
    raw = await reader(portFile, "utf8");
  } catch (error) {
    const errno = typeof (error as NodeJS.ErrnoException)?.code === "string"
      ? (error as NodeJS.ErrnoException).code
      : undefined;
    if (errno === "EPERM" || errno === "EACCES") {
      if (platform === "darwin") {
        return {
          status: "permission_denied",
          code: "MACOS_TCC_PERMISSION_DENIED",
          path: portFile,
          errno,
          tccDenied: true,
          message: `macOS TCC 权限拒绝读取 Chrome DevToolsActivePort（${errno}：${portFile}）。`,
          remediation: `请授予当前终端或 ProfilePilot 完全磁盘访问权限：${MAC_FULL_DISK_ACCESS_STEPS}（普通已配对的 ppilot browser 扩展命令不依赖读取 DevToolsActivePort，仍可继续使用。）`
        };
      }
      return {
        status: "permission_denied",
        code: "DEVTOOLS_ACTIVE_PORT_PERMISSION_DENIED",
        path: portFile,
        errno,
        tccDenied: false,
        message: `无权读取 Chrome DevToolsActivePort（${errno}：${portFile}）。`,
        remediation: "请确认当前进程与 Chrome 以同一用户身份运行，并具有 Chrome 用户数据目录的读取权限。"
      };
    }
    if (errno === "ENOENT" || errno === "ENOTDIR") {
      return {
        status: "missing",
        code: "DEVTOOLS_ACTIVE_PORT_MISSING",
        path: portFile,
        errno,
        tccDenied: false,
        message: `未检测到 DevToolsActivePort（Chrome 远程调试未开启：${portFile}）。`,
        remediation: "请在当前 Chrome 打开 chrome://inspect/#remote-debugging 并开启“允许对此浏览器进行远程调试”后重试（普通网页操作通过已配对扩展桥完成，无需此开关）。"
      };
    }
    return {
      status: "error",
      code: "DEVTOOLS_ACTIVE_PORT_READ_ERROR",
      path: portFile,
      ...(errno ? { errno } : {}),
      tccDenied: false,
      message: `读取 Chrome DevToolsActivePort 失败${errno ? `（${errno}）` : ""}：${error instanceof Error ? error.message : String(error)}`,
      remediation: "请确认 Chrome 正在运行且用户数据目录可访问后重试。"
    };
  }

  try {
    const endpoint = parseNativeDebugEndpoint(raw);
    return {
      status: "ready",
      code: "DEVTOOLS_ACTIVE_PORT_READY",
      path: portFile,
      endpoint,
      tccDenied: false,
      message: "已检测到有效的 Chrome DevToolsActivePort（远程调试已开启）。"
    };
  } catch (error) {
    return {
      status: "invalid",
      code: "DEVTOOLS_ACTIVE_PORT_INVALID",
      path: portFile,
      tccDenied: false,
      message: error instanceof Error ? error.message : "Chrome DevToolsActivePort 内容无效或已过期。",
      remediation: "请在 chrome://inspect/#remote-debugging 关闭并重新开启远程调试开关，或重启 Chrome 后重试。"
    };
  }
}
