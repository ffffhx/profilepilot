import { createHash } from "node:crypto";
import plist from "plist";
import { z } from "zod";
import type { IphoneProfileStatus } from "../../shared/iphones";

const profileSchema = z.object({
  ExpirationDate: z.date(),
  Entitlements: z.record(z.string(), z.unknown()),
  TeamIdentifier: z.array(z.string()).optional(),
  ProvisionedDevices: z.array(z.string()).default([]),
  DeveloperCertificates: z.array(z.instanceof(Buffer)).default([])
});

export function parseProvisioningProfile(xml: string, file: string) {
  const info = profileSchema.parse(plist.parse(xml));
  const entitlements = info.Entitlements;
  const appId = String(entitlements["application-identifier"] || "");
  const match = /^([A-Z0-9]+)\.([A-Za-z0-9.*-]+)$/i.exec(appId);
  if (!match || entitlements["get-task-allow"] !== true) throw new Error("需要 iOS 开发描述文件。");
  return {
    file, pattern: match[2], prefix: match[1], team: info.TeamIdentifier?.[0] || String(entitlements["com.apple.developer.team-identifier"] || match[1]),
    expiresAt: info.ExpirationDate.toISOString(), devices: info.ProvisionedDevices, entitlements,
    identities: info.DeveloperCertificates.map(cert => createHash("sha1").update(cert).digest("hex").toUpperCase())
  };
}
export type ProvisioningProfile = ReturnType<typeof parseProvisioningProfile>;
export const isWdaBundle = (id: string) => /webdriveragent|(?:^|\.)wda(?:\.|$)/i.test(id);

export function profileStatus(udid: string, bundleId: string, expiresAt: string, source: IphoneProfileStatus["source"], platform: NodeJS.Platform, now = Date.now()): IphoneProfileStatus {
  const remaining = Date.parse(expiresAt) - now;
  const state = remaining <= 0 ? "expired" : remaining < 48 * 3600000 ? "expiring" : "valid";
  const renew = platform === "darwin" ? `ppilot phone iphone renew-wda --udid ${udid} --bundle-id ${bundleId}` : "请用 Sideloadly 刷新签名，再运行 sign-sideloadly。";
  const warning = state === "valid" ? undefined : `WDA 描述文件${state === "expired" ? "已过期" : "将在 48 小时内过期"}（${expiresAt}）。${renew}`;
  return { udid, bundleId, expiresAt, source, state, warning };
}
