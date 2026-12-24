import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveProfilePilotHomeDir } from "./profilepilot-home";
import {
  assertConfiguredAgentAccessAllowedSync
} from "./agent-browser-lease";
import {
  browserGatewayRoot,
  requestBrowserGateway,
  type GatewayControlResponse
} from "./browser-gateway-client";
import { directConnectionChromeArgs, ensureProfileBifrostProxy, ensureUpstreamProxy } from "./bifrost-proxy";
import { waitForCdp } from "./cdp-client";
import { loadUnpackedExtensionsOverCdp } from "./cdp-page";
import { buildLinuxChromeLaunchArgs, normalizeBrowserKind, resolveBrowserExecutable, sanitizeGatewayChromeLaunchArgs } from "./chrome-launch";
import { getMigratedExtensionLaunchPlan } from "./migrated-extension-launch";

export async function ensureConfiguredGatewayProfileRunning(
  publicPort: number,
  status: GatewayControlResponse,
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): Promise<GatewayControlResponse> {
  const resolvedHome = homeDir?.trim()
    ? path.resolve(homeDir.trim())
    : env.PROFILEPILOT_GATEWAY_HOME?.trim()
      ? path.resolve(env.PROFILEPILOT_GATEWAY_HOME.trim())
      : resolveProfilePilotHomeDir(undefined, env);
  const configured = assertConfiguredAgentAccessAllowedSync(publicPort, env, resolvedHome);
  assertProtectedElectronPort(publicPort, resolvedHome);
  const activePorts = Array.isArray(status.ports) ? status.ports.map(Number) : [];
  if (activePorts.includes(publicPort)) return status;
  const electron = managedElectronPorts(resolvedHome).find(profile => profile.publicPort === publicPort);
  if (electron) {
    await requestBrowserGateway({ action: "reconnect-electron", publicPort }, { homeDir: resolvedHome, timeoutMs: 5000 });
    return requestBrowserGateway({ action: "status" }, { homeDir: resolvedHome, timeoutMs: 1500 });
  }

  if (!configured) {
    const managedPorts = Array.isArray(status.managedPorts) ? status.managedPorts.map(Number) : [];
    if (managedPorts.includes(publicPort)) {
      throw gatewayDriverError(
        "GATEWAY_PROFILE_NOT_RUNNING",
        `Gateway 管理的 Profile ${publicPort} 当前未启动`
      );
    }
    throw gatewayDriverError(
      "GATEWAY_PROFILE_NOT_CONFIGURED",
      `ProfilePilot 没有找到绑定到端口 ${publicPort} 的 Profile`
    );
  }

  const browserKind = normalizeBrowserKind(configured.profile.browserKind);
  const executable = resolveBrowserExecutable(browserKind, env);
  if (!executable) {
    throw gatewayDriverError("CHROME_NOT_FOUND", "找不到可供 Gateway 启动的 Chrome / Chromium 二进制");
  }
  mkdirSync(configured.userDataDir, { recursive: true });
  const launchPlan = await getMigratedExtensionLaunchPlan(configured.profile);
  const proxyArgs = configured.profile.bifrostProxy
    ? await ensureProfileBifrostProxy(configured.profile.id, configured.profile.bifrostProxy, env)
    : configured.profile.upstreamProxy
      ? await ensureUpstreamProxy(configured.profile.upstreamProxy)
      : directConnectionChromeArgs(configured.profile.directConnection);
  const baseArgs = sanitizeGatewayChromeLaunchArgs([
    `--user-data-dir=${configured.userDataDir}`,
    "--no-first-run",
    ...(configured.profile.hideAutomation === true ? ["--disable-blink-features=AutomationControlled"] : []),
    ...proxyArgs,
    ...launchPlan.launchArgs
  ], { env });
  const { args } = buildLinuxChromeLaunchArgs(baseArgs, { env });
  await requestBrowserGateway({
    action: "launch-profile",
    profileId: configured.profileId,
    profileName: configured.profileName,
    publicPort,
    agentAccessDisabled: configured.profile.agentAccessDisabled === true,
    executable,
    args
  }, { homeDir: resolvedHome, timeoutMs: 8_000 });
  await waitForCdp(publicPort, 6_000, resolvedHome);
  if (launchPlan.runtimeLoadPaths.length) {
    await loadUnpackedExtensionsOverCdp(publicPort, launchPlan.runtimeLoadPaths, resolvedHome);
  }
  return requestBrowserGateway({ action: "status" }, { homeDir: resolvedHome, timeoutMs: 1_500 });
}

export function gatewayDriverError(
  code: string,
  message: string
): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

export function managedElectronPorts(homeDir?: string): Array<{ publicPort: number; electronCdpPort: number }> {
  try {
    const catalog = JSON.parse(readFileSync(path.join(browserGatewayRoot(homeDir), "managed-profiles.json"), "utf8"));
    return (Array.isArray(catalog.profiles) ? catalog.profiles : []).filter((item: { publicPort: number; electronCdpPort: number }) =>
      validPort(item.publicPort) && validPort(item.electronCdpPort));
  } catch { return []; }
}
export function assertProtectedElectronPort(publicPort: number, homeDir?: string): void {
  const electron = managedElectronPorts(homeDir).find(profile => profile.electronCdpPort === publicPort);
  if (electron) throw gatewayDriverError("ELECTRON_USE_GATEWAY_PORT", `这是 Electron 原始调试端口；请使用受保护的 Agent 端口：--cdp ${electron.publicPort}`);
}

function validPort(value: unknown): number | undefined {
  const port = Number(value);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}
