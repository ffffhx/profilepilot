import { z } from "zod";
import type { MobileDevice, MobilePairing, MobileSnapshot } from "../../shared/mobile";
import { mobileEndpoint, type MobileService } from "./service";

const uuidSchema = z.string().uuid();
const configureParamsSchema = z.object({
  enabled: z.boolean().optional(),
  advertisedUrl: z.string().max(2000).optional(),
  dryRun: z.boolean().optional()
}).strict();
const pairParamsSchema = z.object({
  endpoint: z.string().max(2000).optional()
}).strict();
const updateDeviceParamsSchema = z.object({
  id: uuidSchema,
  name: z.string().trim().min(1).max(80).optional(),
  canControl: z.boolean().optional(),
  dryRun: z.boolean().optional()
}).strict();
const revokeDeviceParamsSchema = z.object({
  id: uuidSchema,
  dryRun: z.boolean().optional()
}).strict();

export type MobileManagementCommand =
  | { action: "mobile"; method: "snapshot" }
  | { action: "mobile"; method: "devices" }
  | { action: "mobile"; method: "configure"; params: { enabled?: boolean; advertisedUrl?: string; dryRun?: boolean } }
  | { action: "mobile"; method: "pair"; params?: { endpoint?: string } }
  | { action: "mobile"; method: "device-update"; params: { id: string; name?: string; canControl?: boolean; dryRun?: boolean } }
  | { action: "mobile"; method: "device-revoke"; params: { id: string; dryRun?: boolean } };

export interface MobileDevicesListing {
  enabled: boolean;
  listening: boolean;
  computerId: string;
  computerName: string;
  count: number;
  devices: MobileDevice[];
}

export interface MobileConfigureDryRun {
  dryRun: true;
  action: "mobile.configure";
  current: {
    enabled: boolean;
    listening: boolean;
    port: number;
    advertisedUrl: string;
    endpoints: string[];
  };
  next: {
    enabled: boolean;
    advertisedUrl: string;
  };
  changed: boolean;
}

export interface MobileDeviceUpdateDryRun {
  dryRun: true;
  action: "mobile.device.update";
  id: string;
  current: MobileDevice;
  next: MobileDevice;
  changed: boolean;
}

export interface MobileDeviceRevokeDryRun {
  dryRun: true;
  action: "mobile.device.revoke";
  id: string;
  exists: boolean;
  device: MobileDevice | null;
}

function mobileFail(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export async function executeMobileManagementCommand(
  command: MobileManagementCommand,
  service: Pick<MobileService, "snapshot" | "configure" | "pair" | "updateDevice" | "revoke">
): Promise<unknown> {
  try {
    if (command.method === "snapshot") {
      return service.snapshot();
    }
    if (command.method === "devices") {
      const snap: MobileSnapshot = service.snapshot();
      const listing: MobileDevicesListing = {
        enabled: snap.enabled,
        listening: snap.listening,
        computerId: snap.computerId,
        computerName: snap.computerName,
        count: snap.devices.length,
        devices: snap.devices
      };
      return listing;
    }
    if (command.method === "configure") {
      const params = configureParamsSchema.parse(command.params ?? {});
      if (params.enabled === undefined && params.advertisedUrl === undefined) {
        throw mobileFail("MOBILE_INVALID_REQUEST", "configure 至少需要提供 enabled 或 advertisedUrl 之一。");
      }
      const normalizedUrl = params.advertisedUrl !== undefined
        ? (params.advertisedUrl.trim() ? mobileEndpoint(params.advertisedUrl.trim()) : "")
        : undefined;
      const current = service.snapshot();
      const nextEnabled = params.enabled ?? current.enabled;
      const nextAdvertisedUrl = normalizedUrl !== undefined ? normalizedUrl : current.advertisedUrl;
      if (params.dryRun) {
        const preview: MobileConfigureDryRun = {
          dryRun: true,
          action: "mobile.configure",
          current: {
            enabled: current.enabled,
            listening: current.listening,
            port: current.port,
            advertisedUrl: current.advertisedUrl,
            endpoints: current.endpoints
          },
          next: {
            enabled: nextEnabled,
            advertisedUrl: nextAdvertisedUrl
          },
          changed: nextEnabled !== current.enabled || nextAdvertisedUrl !== current.advertisedUrl
        };
        return preview;
      }
      const payload: { enabled: boolean; advertisedUrl?: string } = { enabled: nextEnabled };
      if (normalizedUrl !== undefined) payload.advertisedUrl = normalizedUrl;
      return await service.configure(payload);
    }
    if (command.method === "pair") {
      const params = pairParamsSchema.parse(command.params ?? {});
      const endpoint = params.endpoint !== undefined && params.endpoint.trim()
        ? mobileEndpoint(params.endpoint.trim())
        : undefined;
      const pairing: MobilePairing = await service.pair(endpoint);
      return pairing;
    }
    if (command.method === "device-update") {
      const params = updateDeviceParamsSchema.parse(command.params ?? {});
      if (params.name === undefined && params.canControl === undefined) {
        throw mobileFail("MOBILE_INVALID_REQUEST", "device update 至少需要提供 name 或 canControl 之一。");
      }
      const existing = service.snapshot().devices.find(device => device.id === params.id);
      if (!existing) {
        throw mobileFail("MOBILE_DEVICE_NOT_FOUND", "手机连接不存在。");
      }
      const nextDevice: MobileDevice = {
        ...existing,
        ...(params.name !== undefined ? { name: params.name } : {}),
        ...(params.canControl !== undefined ? { canControl: params.canControl } : {})
      };
      if (params.dryRun) {
        const preview: MobileDeviceUpdateDryRun = {
          dryRun: true,
          action: "mobile.device.update",
          id: params.id,
          current: existing,
          next: nextDevice,
          changed: nextDevice.name !== existing.name || nextDevice.canControl !== existing.canControl
        };
        return preview;
      }
      const patch: { name?: string; canControl?: boolean } = {};
      if (params.name !== undefined) patch.name = params.name;
      if (params.canControl !== undefined) patch.canControl = params.canControl;
      const snapshot = service.updateDevice(params.id, patch);
      return {
        device: snapshot.devices.find(device => device.id === params.id) ?? nextDevice,
        snapshot
      };
    }
    if (command.method === "device-revoke") {
      const params = revokeDeviceParamsSchema.parse(command.params ?? {});
      const existing = service.snapshot().devices.find(device => device.id === params.id) ?? null;
      if (params.dryRun) {
        const preview: MobileDeviceRevokeDryRun = {
          dryRun: true,
          action: "mobile.device.revoke",
          id: params.id,
          exists: Boolean(existing),
          device: existing
        };
        return preview;
      }
      const snapshot = service.revoke(params.id);
      return {
        revoked: true,
        existed: Boolean(existing),
        id: params.id,
        remainingDevices: snapshot.devices.length,
        snapshot
      };
    }
    throw mobileFail("MOBILE_COMMAND_UNKNOWN", `未知移动版管理命令：${String((command as { method?: unknown }).method)}`);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const fields = [...new Set(error.issues.map(issue => issue.path.join(".") || "params"))].join("、");
      throw mobileFail("MOBILE_INVALID_REQUEST", `移动版参数无效：${fields}。`);
    }
    throw error;
  }
}
