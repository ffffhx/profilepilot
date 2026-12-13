import { execFile, spawn, type ChildProcess } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import plist from "plist";

async function developerTools(root: string): Promise<string | undefined> {
  const dir = root.endsWith(".app") ? path.join(root, "Contents/Developer") : root;
  try {
    await fs.access(path.join(dir, "usr/bin/xcodebuild"), fs.constants.X_OK);
    return dir;
  } catch { return undefined; }
}

export interface FindXcodeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  applicationsDir?: string;
  execXcodeSelect?: () => Promise<string | undefined>;
}

/** Honor Xcode selection without changing the machine-wide developer directory. */
export async function findXcode(options: FindXcodeOptions = {}): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return undefined;
  const env = options.env ?? process.env;
  if (env.DEVELOPER_DIR) return developerTools(env.DEVELOPER_DIR);
  const selected = options.execXcodeSelect
    ? await options.execXcodeSelect().catch(() => undefined)
    : await promisify(execFile)("/usr/bin/xcode-select", ["-p"], { timeout: 3000 }).then(r => r.stdout.trim()).catch(() => undefined);
  if (selected) {
    const dir = await developerTools(selected);
    if (dir) return dir;
  }
  const applicationsDir = options.applicationsDir ?? "/Applications";
  let apps: string[];
  try {
    apps = await fs.readdir(applicationsDir);
  } catch {
    return undefined;
  }
  const matched = apps.filter(name => /^Xcode(?:[-_ .].*)?\.app$/i.test(name));
  const candidates = await Promise.all(
    matched.map(async name => ({ name, dir: await developerTools(path.join(applicationsDir, name)) }))
  );
  const available = candidates.filter((entry): entry is { name: string; dir: string } => !!entry.dir);
  if (available.length === 0) return undefined;
  if (available.length === 1) return available[0].dir;
  // Prefer the standard stable Xcode.app when both Xcode.app and Xcode-beta.app (or versioned installs) exist.
  const primary = available.find(entry => entry.name.toLowerCase() === "xcode.app");
  if (primary) return primary.dir;
  const nonPrerelease = available.filter(entry => !/(?:^|[-_ .])(beta|rc)\b/i.test(entry.name));
  return nonPrerelease.length === 1 ? nonPrerelease[0].dir : undefined;
}

export async function prepareXcodeRunner(udid: string, bundleId: string, developerDir: string, tmpDir = os.tmpdir()) {
  const directory = await fs.mkdtemp(path.join(tmpDir, "ppilot-wda-"));
  const configuration = path.join(directory, "Runner.xctestrun");
  let cleaned = false;
  const onProcessExit = () => {
    if (cleaned) return;
    cleaned = true;
    try { fsSync.rmSync(directory, { recursive: true, force: true }); } catch { /* Best-effort exit cleanup. */ }
  };
  process.once("exit", onProcessExit);
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    process.off("exit", onProcessExit);
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  };
  try {
    await fs.writeFile(configuration, plist.build({ WebDriverAgentRunner: {
      UseDestinationArtifacts: true,
      TestHostBundleIdentifier: bundleId,
      TestBundleDestinationRelativePath: "__TESTHOST__/PlugIns/WebDriverAgentRunner.xctest",
      IsUITestBundle: true, IsXCTRunnerHostedTestBundle: true, UITargetAppProvidedByTests: true,
      UITargetAppBundleIdentifier: "com.apple.springboard",
      ProductModuleName: "WebDriverAgentRunner", TestingEnvironmentVariables: {}
    } }), { mode: 0o600 });
  } catch (error) { await cleanup(); throw error; }
  const start = (): ChildProcess => {
    let child: ChildProcess;
    try {
      child = spawn(path.join(developerDir, "usr/bin/xcodebuild"), [
        "test-without-building", "-xctestrun", configuration, "-destination", `platform=iOS,id=${udid}`,
        "-parallel-testing-enabled", "NO", "-resultBundlePath", path.join(directory, "result.xcresult")
      ], { cwd: directory, env: { ...process.env, DEVELOPER_DIR: developerDir }, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      void cleanup();
      throw error;
    }
    child.once("error", () => { void cleanup(); });
    child.once("exit", () => { void cleanup(); });
    child.once("close", () => { void cleanup(); });
    return child;
  };
  return { directory, start, cleanup };
}

export function xcodeLaunchIssue(output: string): string | undefined {
  if (/certificate is not trusted|not been explicitly trusted/i.test(output))
    return "请在 iPhone 设置 → 通用 → VPN 与设备管理中信任签名此 App 的开发者，然后重新连接。";
  if (/timed out while enabling automation mode/i.test(output))
    return "请在 iPhone 设置 → 开发者中启用 UI 自动化，解锁并确认手机上的自动化提示后重新连接。";
  if (/device is locked|device must be unlocked/i.test(output)) return "请解锁 iPhone 并保持 USB 连接，然后重新启动。";
  if (/license agreements?|runFirstLaunch/i.test(output)) return "请打开所选 Xcode，完成许可确认和首次组件安装后重新连接。";
  return undefined;
}
