import { execFile, spawn, type ChildProcess } from "node:child_process";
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

/** Honor Xcode selection without changing the machine-wide developer directory. */
export async function findXcode(): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  if (process.env.DEVELOPER_DIR) return developerTools(process.env.DEVELOPER_DIR);
  const selected = await promisify(execFile)("/usr/bin/xcode-select", ["-p"], { timeout: 3000 }).catch(() => undefined);
  if (selected) {
    const dir = await developerTools(selected.stdout.trim());
    if (dir) return dir;
  }
  const apps = await fs.readdir("/Applications");
  const candidates = await Promise.all(apps.filter(name => /^Xcode(?:[-_ .].*)?\.app$/i.test(name))
    .map(name => developerTools(path.join("/Applications", name))));
  const available = candidates.filter((dir): dir is string => !!dir);
  return available.length === 1 ? available[0] : undefined;
}

export async function prepareXcodeRunner(udid: string, bundleId: string, developerDir: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ppilot-wda-"));
  const configuration = path.join(directory, "Runner.xctestrun");
  const cleanup = () => fs.rm(directory, { recursive: true, force: true });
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
  const start = (): ChildProcess => spawn(path.join(developerDir, "usr/bin/xcodebuild"), [
    "test-without-building", "-xctestrun", configuration, "-destination", `platform=iOS,id=${udid}`,
    "-parallel-testing-enabled", "NO", "-resultBundlePath", path.join(directory, "result.xcresult")
  ], { cwd: directory, env: { ...process.env, DEVELOPER_DIR: developerDir }, stdio: ["ignore", "pipe", "pipe"] });
  return { start, cleanup };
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
