import processOutput from "../../shared/process-output.json";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import extractZip from "extract-zip";
import plist from "plist";
import { ZipFile } from "yazl";
import { z } from "zod";
import { iphoneBundleId } from "./iphone-usb";
import { iphoneUdid, parseGoIosJson, type IphoneTools } from "./iphone-tools";
import { parseProvisioningProfile, isWdaBundle, profileStatus, type ProvisioningProfile } from "./iphone-provisioning";
import { findXcode, withRenewedProfile } from "./iphone-renew";
import type { IphoneProfileStatus } from "../../shared/iphones";

type SetupResult = { ready: boolean; profiles?: IphoneProfileStatus[] };
const exec = promisify(execFile);
const PY_MOBILE_VERSION = "11.48.0";

export type ExecRunner = (file: string, args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string; stderr: string }>;

export interface MacCodesignIdentity {
  hash: string;
  name: string;
}

export function parseMacCodesignIdentities(output: string): MacCodesignIdentity[] {
  const identities: MacCodesignIdentity[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/i.exec(line);
    if (!match) continue;
    identities.push({ hash: match[1].toUpperCase(), name: match[2] });
  }
  identities.sort((a, b) => {
    const devA = /Apple Development|iPhone Developer/i.test(a.name) ? 0 : 1;
    const devB = /Apple Development|iPhone Developer/i.test(b.name) ? 0 : 1;
    return devA - devB;
  });
  return identities;
}

/** Private optional signing environment: Sideloadly repair on Windows, native codesign on macOS. */
export class IphoneSigning {
  private preparing?: Promise<SetupResult>;
  private signing = false;
  constructor(
    private tools: IphoneTools,
    private platform: NodeJS.Platform = process.platform,
    private runExec: ExecRunner = exec as unknown as ExecRunner,
    private profileDirs?: string[],
    private locateXcode = findXcode
  ) {}

  private python(): string {
    // Wheels contain long paths (notably pywin32). Keep the environment out of deep project/data paths.
    return path.join(os.homedir(), ".profilepilot", "iphone-signing", `pmd-${PY_MOBILE_VERSION}`, this.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  }

  setup(): Promise<SetupResult> {
    if (!this.preparing) this.preparing = this.prepare().finally(() => { this.preparing = undefined; });
    return this.preparing;
  }

  private async findMacIdentity(allowed?: string[]): Promise<MacCodesignIdentity> {
    const { stdout } = await this.runExec("security", ["find-identity", "-v", "-p", "codesigning"], { timeout: 10000 });
    const identities = parseMacCodesignIdentities(stdout).filter(identity => !allowed?.length || allowed.includes(identity.hash));
    const dev = identities.find(item => /Apple Development|iPhone Developer/i.test(item.name)) || identities[0];
    if (!dev) {
      throw new Error("未在 macOS 钥匙串中找到可用的 Apple Development 签名证书。请先在 Xcode → Settings → Accounts 中登录 Apple ID 并生成开发证书。");
    }
    return dev;
  }

  private async uniqueDevelopmentTeam(): Promise<string | undefined> {
    const identities = await this.runExec("security", ["find-identity", "-v", "-p", "codesigning"], { timeout: 10000, maxBuffer: processOutput.maxBuffer });
    const valid = new Set(parseMacCodesignIdentities(identities.stdout).map(identity => identity.hash));
    const { stdout } = await this.runExec("security", ["find-certificate", "-a", "-p", "-c", "Apple Development"], { timeout: 10000, maxBuffer: processOutput.maxBuffer });
    const teams = new Set<string>();
    for (const pem of stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || []) {
      const cert = new X509Certificate(pem);
      const team = /^OU=([A-Z0-9]{10})$/m.exec(cert.subject)?.[1];
      if (team && valid.has(cert.fingerprint.replaceAll(":", ""))) teams.add(team);
    }
    return teams.size === 1 ? [...teams][0] : undefined;
  }

  private async decodeProfile(file: string) {
    const { stdout } = await this.runExec("security", ["cms", "-D", "-i", file], { timeout: 10000, maxBuffer: processOutput.maxBuffer });
    return parseProvisioningProfile(stdout, file);
  }

  private async localProfiles(): Promise<ProvisioningProfile[]> {
    const dirs = this.profileDirs || [
      path.join(os.homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles"),
      path.join(os.homedir(), "Library/MobileDevice/Provisioning Profiles"),
      path.join(this.tools.directory, "profiles")
    ];
    const profiles: ProvisioningProfile[] = [];
    for (const dir of dirs) {
      for (const entry of await fs.readdir(dir).catch(() => [] as string[])) {
        if (!/\.(mobileprovision|provisionprofile)$/.test(entry)) continue;
        try { profiles.push(await this.decodeProfile(path.join(dir, entry))); }
        catch { /* Skip unreadable CMS and non-development profiles. */ }
      }
    }
    return profiles.sort((a, b) => b.expiresAt.localeCompare(a.expiresAt));
  }

  async profileStatuses(udid?: string, bundleId?: string, local?: ProvisioningProfile[]): Promise<IphoneProfileStatus[]> {
    const statuses = new Map<string, IphoneProfileStatus>();
    const add = (device: string, bundle: string, expiry: string, source: IphoneProfileStatus["source"]) => {
      if ((udid && device !== udid) || (bundleId && bundleId !== bundle) || !iphoneUdid.safeParse(device).success || !iphoneBundleId.safeParse(bundle).success) return;
      const key = device + "/" + bundle;
      if (!statuses.has(key)) statuses.set(key, profileStatus(device, bundle, expiry, source, this.platform));
    };
    if (this.platform === "win32" && existsSync(this.python())) {
      const devices = udid ? [udid] : (await this.tools.devices().catch(() => [])).filter(device => !device.error).map(device => device.udid);
      const results = await Promise.all(devices.map(async device => {
        try {
          const script = await fs.readFile(path.resolve(__dirname, "../../../public/iphone/sideloadly_identity.py"), "utf8");
          const { stdout } = await this.runExec(this.python(), ["-c", script, "--profile-status", device, bundleId || ""], { timeout: 8000, windowsHide: true, maxBuffer: processOutput.maxBuffer });
          return z.array(z.object({ udid: z.literal(device), bundleId: iphoneBundleId, expiresAt: z.string().datetime({ offset: true }) })).parse(JSON.parse(stdout));
        } catch { return []; } // An unavailable phone can still have a local installation receipt.
      }));
      for (const record of results.flat()) add(record.udid, record.bundleId, record.expiresAt, "device-profile");
    }
    const dir = path.join(this.tools.directory, "wda-installs");
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!name.endsWith(".json")) continue;
      try {
        const receipt = z.object({ udid: iphoneUdid, bundleId: iphoneBundleId, expiresAt: z.string().datetime({ offset: true }) })
          .parse(JSON.parse(await fs.readFile(path.join(dir, name), "utf8")));
        add(receipt.udid, receipt.bundleId, receipt.expiresAt, "last-install");
      } catch { /* Ignore incomplete or obsolete receipts. */ }
    }
    if (this.platform === "darwin") {
      for (const profile of local || await this.localProfiles()) {
        if (bundleId ? profile.pattern !== bundleId : !isWdaBundle(profile.pattern)) continue;
        for (const device of profile.devices) add(device, profile.pattern, profile.expiresAt, "local-profile");
      }
    }
    return [...statuses.values()];
  }

  private async saveInstallReceipt(udid: string, bundleId: string, expiresAt: string): Promise<string> {
    // Installation has completed; a local cache failure must not suggest replaying it.
    try { await this.recordInstall(udid, bundleId, expiresAt); return ""; }
    catch { return " 本机未能保存此次安装的到期记录。"; }
  }

  private async recordInstall(udid: string, bundleId: string, expiresAt: string) {
    const directory = path.join(this.tools.directory, "wda-installs");
    await fs.mkdir(directory, { recursive: true });
    const target = path.join(directory, createHash("sha256").update(udid + "/" + bundleId).digest("hex") + ".json");
    const temporary = target + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify({ udid, bundleId, expiresAt }), { mode: 0o600 });
      await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
  }

  private async signingProfile(udid: string, bundleId?: string) {
    const profiles = (await this.localProfiles()).filter(p => p.devices.includes(udid));
    const exact = profiles.find(p => bundleId ? p.pattern === bundleId : isWdaBundle(p.pattern) && !p.pattern.includes("*"));
    const wildcard = profiles.find(p => p.pattern.endsWith("*") && (!bundleId || bundleId.startsWith(p.pattern.slice(0, -1))) && Date.parse(p.expiresAt) > Date.now());
    const profile = exact && Date.parse(exact.expiresAt) > Date.now() ? exact : wildcard || exact;
    if (!profile) throw new Error("找不到此 iPhone 的 WDA 开发描述文件。请检查 Xcode 的 Personal Team 和设备注册，或运行 renew-wda。");
    const bundle = bundleId || (profile.pattern === "*" ? `io.github.profilepilot.wda.${profile.team.toLowerCase()}` : profile.pattern.replace(/\*$/, "WebDriverAgentRunner"));
    const status = profileStatus(udid, bundle, profile.expiresAt, "local-profile", this.platform);
    if (status.state === "expired") throw new Error(status.warning);
    return { profile, bundle: iphoneBundleId.parse(bundle) };
  }

  async renew(udid: string, requested?: string) {
    iphoneUdid.parse(udid);
    if (requested) iphoneBundleId.parse(requested);
    if (this.platform !== "darwin") throw new Error("renew-wda 需要 macOS 和完整 Xcode；Windows 请用 Sideloadly 刷新后运行 sign-sideloadly。");
    if (this.signing) throw new Error("已有 iPhone 签名任务正在运行。");
    this.signing = true;
    try {
      const developer = await this.locateXcode();
      if (!developer) throw new Error("请安装完整 Xcode、选择 DEVELOPER_DIR 并在 Settings → Accounts 登录 Personal Team。");
      const apps = z.array(z.object({ CFBundleIdentifier: z.string(), CFBundleExecutable: z.string().optional(), CFBundleName: z.string().optional() }))
        .parse(parseGoIosJson(await this.tools.run(["apps", "--all", `--udid=${udid}`])));
      const installed = apps.filter(app => /WebDriverAgentRunner/i.test([app.CFBundleExecutable, app.CFBundleName, app.CFBundleIdentifier].join(" ")) || isWdaBundle(app.CFBundleIdentifier));
      if (requested && apps.some(app => app.CFBundleIdentifier === requested) && !installed.some(app => app.CFBundleIdentifier === requested))
        throw new Error("所选 bundle ID 属于其他已安装应用。请指定 WDA 的 bundle ID。");
      if (requested && installed.length && !installed.some(app => app.CFBundleIdentifier === requested))
        throw new Error("指定的 bundle ID 与已安装的 WDA 不匹配。请使用原 WDA 的 bundle ID。");
      const profiles = (await this.localProfiles()).filter(p => p.devices.includes(udid));
      const bundles = new Set(installed.length ? installed.map(app => app.CFBundleIdentifier) : profiles.map(p => p.pattern).filter(id => isWdaBundle(id) && !id.includes("*")));
      if (!requested && bundles.size > 1) throw new Error("发现多个 WDA，请用 --bundle-id 指定原应用。");
      const selected = requested || [...bundles][0];
      if (selected) iphoneBundleId.parse(selected);
      const embeddedTeam = selected && /^com\.profilepilot\.wda\.t([a-z0-9]{10})$/i.exec(selected)?.[1].toUpperCase();
      const teams = new Set(profiles.filter(p => selected ? p.pattern === selected : true).map(p => p.team));
      const team = embeddedTeam || (teams.size === 1 ? [...teams][0] : teams.size === 0 ? await this.uniqueDevelopmentTeam() : undefined);
      if (!team || (teams.size && !teams.has(team))) throw new Error("无法唯一确定原 WDA 的 Personal Team；请在 Xcode 登录并用 --bundle-id 指定原 com.profilepilot.wda.t<team>。");
      const bundle = iphoneBundleId.parse(selected || `com.profilepilot.wda.t${team.toLowerCase()}`);
      const previous = (await this.profileStatuses(udid, bundle, profiles))[0];
      return await withRenewedProfile(developer, team, bundle, udid, this.runExec, async file => {
        const fresh = await this.decodeProfile(file);
        if (fresh.team !== team || fresh.pattern !== bundle || !fresh.devices.includes(udid)) throw new Error("Xcode 返回的描述文件与原设备、团队或 bundle ID 不匹配。");
        const status = profileStatus(udid, bundle, fresh.expiresAt, "local-profile", this.platform);
        if (status.state !== "valid") throw new Error(`Xcode 返回的描述文件到期时间为 ${fresh.expiresAt}，未获得至少 48 小时的有效期。请检查 Xcode 账户后重试。`);
        if (previous && Date.parse(fresh.expiresAt) <= Date.parse(previous.expiresAt))
          throw new Error(`Xcode 复用了到期时间为 ${fresh.expiresAt} 的描述文件，有效期尚未延长。请核对 Personal Team 的自动签名状态。`);
        return this.repairMac(udid, bundle, fresh);
      });
    } finally { this.signing = false; }
  }

  private async prepare(): Promise<SetupResult> {
    if (this.platform === "darwin") {
      await fs.mkdir(this.tools.directory, { recursive: true });
      await this.findMacIdentity();
      await this.runExec("codesign", ["--help"], { timeout: 5000 }).catch(async () => {
        await this.runExec("xcrun", ["--find", "codesign"], { timeout: 5000 });
      });
      const profiles = await this.profileStatuses();
      return profiles.length ? { ready: true, profiles } : { ready: true };
    }
    if (this.platform !== "win32") throw new Error("本地自动签名当前支持 Windows（Sideloadly）和 macOS（本机开发者证书）。");
    await fs.mkdir(this.tools.directory, { recursive: true });
    if (!existsSync(this.python())) {
      await fs.mkdir(path.dirname(path.dirname(this.python())), { recursive: true });
      const candidates: Array<[string, string[]]> = [];
      const local = process.env.LOCALAPPDATA;
      if (local) {
        const installed = path.join(local, "Programs", "Python");
        const names = await fs.readdir(installed).catch(() => [] as string[]);
        for (const name of names.filter(name => /^Python3\d+(?:-arm64|-32)?$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })))
          candidates.push([path.join(installed, name, "python.exe"), []]);
        candidates.push([path.join(installed, "Launcher", "py.exe"), ["-3"]]);
      }
      candidates.push(["py", ["-3"]], ["python", []]);
      let created = false;
      for (const [command, prefix] of candidates) {
        try {
          await this.runExec(command, [...prefix, "-c", "import sys; assert sys.version_info >= (3,11)"], { windowsHide: true, timeout: 10000 });
          await this.runExec(command, [...prefix, "-m", "venv", path.dirname(path.dirname(this.python()))], { windowsHide: true, timeout: 90000, maxBuffer: processOutput.maxBuffer }); created = true; break;
        } catch { /* The GUI app may not inherit the shell's Python PATH. */ }
      }
      if (!created) throw new Error("签名准备需要 Python 3.11 或更新版本，请先安装 Python 后重试。USB 连接本身不依赖 Python。");
    }
    const check = () => this.runExec(this.python(), ["-c", `import importlib.metadata as m; assert m.version('pymobiledevice3') == '${PY_MOBILE_VERSION}'; from pymobiledevice3.lockdown import create_using_usbmux; from pymobiledevice3.services.misagent import MisagentService; from cryptography.hazmat.primitives.serialization import pkcs12`], { windowsHide: true, timeout: 15000 });
    try {
      await check();
    } catch {
      try { await this.runExec(this.python(), ["-m", "pip", "install", "--disable-pip-version-check", `pymobiledevice3==${PY_MOBILE_VERSION}`], { windowsHide: true, timeout: 240000, maxBuffer: processOutput.maxBuffer }); await check(); }
      catch { throw new Error("签名工具下载失败，请检查 Python 版本及网络后重试。"); }
    }
    const profiles = await this.profileStatuses();
    return profiles.length ? { ready: true, profiles } : { ready: true };
  }

  private async repairMac(udid: string, bundleId?: string, renewed?: ProvisioningProfile): Promise<{ bundleId: string; expiresAt: string; nextStep: string }> {
    const device = (await this.tools.devices()).find(item => item.udid === udid);
    if (!device || device.error) throw new Error(device?.error || "请连接所选 iPhone 后再签名。");
    const selection = renewed && bundleId ? { profile: renewed, bundle: bundleId } : await this.signingProfile(udid, bundleId);
    const profile = { ...selection.profile, bundleId: selection.bundle, entitlements: {
      ...selection.profile.entitlements, "application-identifier": selection.profile.prefix + "." + selection.bundle
    } };
    const identity = await this.findMacIdentity(profile.identities);
    const artifact = await this.tools.prepareWda();
    const temporary = await fs.mkdtemp(path.join(this.tools.directory, "mac-signing-"));
    await fs.chmod(temporary, 0o700);
    try {
      const modes = new Map<string, number>();
      await extractZip(artifact.ipa, { dir: temporary, onEntry: entry => { modes.set(entry.fileName, entry.externalFileAttributes >>> 16); } });
      const appDir = path.join(temporary, "Payload", "WebDriverAgentRunner-Runner.app");
      await fs.copyFile(profile.file, path.join(appDir, "embedded.mobileprovision"));
      await this.rewriteBundleIdPlist(path.join(appDir, "Info.plist"), profile.bundleId);

      const pluginsDir = path.join(appDir, "PlugIns");
      for (const item of await fs.readdir(pluginsDir, { withFileTypes: true }).catch(() => [])) {
        if (!item.isDirectory() || !item.name.endsWith(".xctest")) continue;
        const xctestDir = path.join(pluginsDir, item.name);
        await this.rewriteBundleIdPlist(path.join(xctestDir, "Info.plist"), `${profile.bundleId}.xctrunner`).catch(() => {});
        for (const fw of await fs.readdir(path.join(xctestDir, "Frameworks"), { withFileTypes: true }).catch(() => [])) {
          if (fw.isDirectory() || fw.isFile()) {
            await this.runExec("codesign", ["--force", "--sign", identity.hash, "--timestamp=none", path.join(xctestDir, "Frameworks", fw.name)], { timeout: 30000 });
          }
        }
        await this.runExec("codesign", ["--force", "--sign", identity.hash, "--timestamp=none", xctestDir], { timeout: 30000 });
      }
      for (const fw of await fs.readdir(path.join(appDir, "Frameworks"), { withFileTypes: true }).catch(() => [])) {
        if (fw.isDirectory() || fw.isFile()) {
          await this.runExec("codesign", ["--force", "--sign", identity.hash, "--timestamp=none", path.join(appDir, "Frameworks", fw.name)], { timeout: 30000 });
        }
      }

      const entitlementsFile = path.join(temporary, "entitlements.plist");
      await fs.writeFile(entitlementsFile, plist.build(profile.entitlements as plist.PlistValue), "utf8");
      await this.runExec("codesign", ["--force", "--sign", identity.hash, "--entitlements", entitlementsFile, "--timestamp=none", appDir], { timeout: 45000 });

      const signedIpa = path.join(temporary, "signed.ipa");
      await this.zipPayloadApp(appDir, signedIpa, modes);
      await this.tools.installSigned(udid, signedIpa);
      const saved = await this.saveInstallReceipt(udid, profile.bundleId, profile.expiresAt);
      return {
        bundleId: profile.bundleId,
        expiresAt: profile.expiresAt,
        nextStep: "已使用 macOS 本机开发者证书签名并安装 WebDriverAgent。请保持手机解锁，启动 USB 连接。" + saved
      };
    } finally {
      await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async rewriteBundleIdPlist(plistPath: string, bundleId: string): Promise<void> {
    const raw = await fs.readFile(plistPath);
    // Support XML plists directly via `plist`, or convert binary plists on macOS via `plutil`.
    let text = raw.toString("utf8");
    let wasBinary = false;
    if (raw.subarray(0, 6).toString("ascii") === "bplist") {
      wasBinary = true;
      await this.runExec("plutil", ["-convert", "xml1", plistPath], { timeout: 5000 });
      text = await fs.readFile(plistPath, "utf8");
    }
    const parsed = plist.parse(text) as Record<string, unknown>;
    parsed.CFBundleIdentifier = bundleId;
    await fs.writeFile(plistPath, plist.build(parsed as plist.PlistValue), "utf8");
    if (wasBinary) {
      await this.runExec("plutil", ["-convert", "binary1", plistPath], { timeout: 5000 }).catch(() => {});
    }
  }

  private async zipPayloadApp(appDir: string, destinationIpa: string, modes: Map<string, number>): Promise<void> {
    const zip = new ZipFile();
    async function add(folder: string, relative: string): Promise<void> {
      for (const item of await fs.readdir(folder, { withFileTypes: true })) {
        const full = path.join(folder, item.name);
        const rel = `${relative}/${item.name}`;
        if (item.isSymbolicLink()) continue;
        const stat = await fs.stat(full);
        const mode = modes.get(rel) || (item.isDirectory() ? 0o40755 : (stat.mode & 0o111) ? 0o100755 : 0o100644);
        if (item.isDirectory()) {
          zip.addEmptyDirectory(rel, { mode });
          await add(full, rel);
        } else if (item.isFile()) {
          zip.addFile(full, rel, { mode });
        }
      }
    }
    await add(appDir, "Payload/WebDriverAgentRunner-Runner.app");
    const output = pipeline(zip.outputStream, createWriteStream(destinationIpa));
    zip.end();
    await output;
  }

  async repair(udid: string, bundleId?: string): Promise<{ bundleId: string; expiresAt: string; nextStep: string }> {
    iphoneUdid.parse(udid); if (bundleId) iphoneBundleId.parse(bundleId);
    if (this.signing) throw new Error("已有 iPhone 签名任务正在运行。");
    if (this.platform === "darwin") {
      this.signing = true;
      try { return await this.repairMac(udid, bundleId); }
      finally { this.signing = false; }
    }
    if (this.platform !== "win32") throw new Error("自动签名当前支持 Windows 和 macOS。");
    this.signing = true; let temporary: string | undefined;
    try {
      if (!existsSync(this.python())) throw new Error("请先准备 Windows 签名工具。");
      const device = (await this.tools.devices()).find(item => item.udid === udid);
      if (!device || device.error) throw new Error(device?.error || "请连接所选 iPhone 后再签名。");
      const artifact = await this.tools.prepareWda();
      temporary = await fs.mkdtemp(path.join(this.tools.directory, "signing-")); await fs.chmod(temporary, 0o700);
      // This module is built to dist/main/phones; public is shipped beside dist, including in asar.
      const helper = path.join(this.tools.directory, "sideloadly_identity.py");
      await fs.writeFile(helper, await fs.readFile(path.resolve(__dirname, "../../../public/iphone/sideloadly_identity.py")));
      let output: string;
      try { output = (await this.runExec(this.python(), [helper, udid, temporary, bundleId || ""], { windowsHide: true, timeout: 45000, maxBuffer: 64 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } })).stdout; }
      catch (error) {
        const stdout = String((error as { stdout?: string }).stdout || "");
        const code = /"error":\s*"([a-z_]+)"/.exec(stdout)?.[1];
        throw new Error(code === "bundle_ambiguous" ? "手机有多个 WDA 签名，请填写 bundle ID 后重试。" : "请先在 Sideloadly 中使用你的 Apple ID 为准备好的 WDA 安装包签名并安装一次；解锁手机、信任电脑，再重试此步骤。也请确认免费签名尚未过期。");
      }
      const result = z.object({ bundleId: iphoneBundleId, expiresAt: z.string().datetime({ offset: true }) }).parse(JSON.parse(output));
      const signed = path.join(temporary, "signed.ipa");
      await this.tools.run(["sign", "app", `--udid=${udid}`, `--path=${artifact.ipa}`, `--p12file=${path.join(temporary, "identity.p12")}`, `--profile=${path.join(temporary, "profile.mobileprovision")}`, `--bundleid=${result.bundleId}`, `--output=${signed}`], 120000);
      await this.tools.installSigned(udid, signed);
      const saved = await this.saveInstallReceipt(udid, result.bundleId, result.expiresAt);
      return { ...result, nextStep: "控制组件及内部测试包已重新签名并安装。请保持手机解锁，启动 USB 连接。" + saved };
    } finally {
      if (temporary) {
        for (const name of ["identity.p12", "profile.mobileprovision", "signed.ipa"]) await fs.unlink(path.join(temporary, name)).catch(() => {});
        await fs.rmdir(temporary).catch(() => {});
      }
      this.signing = false;
    }
  }
}
