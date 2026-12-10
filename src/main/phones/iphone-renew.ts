import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import plist from "plist";
import processOutput from "../../shared/process-output.json";
import type { ExecRunner } from "./iphone-signing";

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
  const selected = await promisify(execFile)("/usr/bin/xcode-select", ["-p"], { timeout: 3000, maxBuffer: processOutput.maxBuffer }).catch(() => undefined);
  if (selected) {
    const dir = await developerTools(selected.stdout.trim());
    if (dir) return dir;
  }
  const apps = await fs.readdir("/Applications").catch(() => [] as string[]);
  const candidates = await Promise.all(apps.filter(name => /^Xcode(?:[-_ .].*)?\.app$/i.test(name))
    .map(name => developerTools(path.join("/Applications", name))));
  const available = candidates.filter((dir): dir is string => !!dir);
  return available.length === 1 ? available[0] : undefined;
}

// A single automatic-signing application target. Xcode builds it locally to
// obtain its embedded profile. Only the separately signed WDA is installed.
export async function withRenewedProfile<T>(developerDir: string, team: string, bundleId: string, udid: string,
  run: ExecRunner, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ppilot-wda-renew-"));
  try {
    const project = path.join(dir, "WDAProfile.xcodeproj");
    await fs.mkdir(project);
    const id = (n: number) => String(n).padStart(24, "0");
    const configList = (n: number) => ({ isa: "XCConfigurationList", buildConfigurations: [id(n)], defaultConfigurationName: "Debug", defaultConfigurationIsVisible: "0" });
    const objects: Record<string, plist.PlistValue> = {
      [id(1)]: { isa: "PBXProject", compatibilityVersion: "Xcode 14.0", developmentRegion: "en", knownRegions: ["en"], mainGroup: id(2), targets: [id(3)], buildConfigurationList: id(4) },
      [id(2)]: { isa: "PBXGroup", children: [id(8), id(9)], sourceTree: "<group>" },
      [id(3)]: { isa: "PBXNativeTarget", name: "WDAProfile", productName: "WDAProfile", productType: "com.apple.product-type.application", productReference: id(9), buildPhases: [id(10)], dependencies: [], buildRules: [], buildConfigurationList: id(5) },
      [id(4)]: configList(6), [id(5)]: configList(7),
      [id(6)]: { isa: "XCBuildConfiguration", name: "Debug", buildSettings: { SDKROOT: "iphoneos", IPHONEOS_DEPLOYMENT_TARGET: "15.0" } },
      [id(7)]: { isa: "XCBuildConfiguration", name: "Debug", buildSettings: { PRODUCT_NAME: "WDAProfile", PRODUCT_BUNDLE_IDENTIFIER: bundleId, DEVELOPMENT_TEAM: team, CODE_SIGN_STYLE: "Automatic", GENERATE_INFOPLIST_FILE: "YES", TARGETED_DEVICE_FAMILY: "1,2", CURRENT_PROJECT_VERSION: "1", MARKETING_VERSION: "1.0" } },
      [id(8)]: { isa: "PBXFileReference", path: "main.c", lastKnownFileType: "sourcecode.c.c", sourceTree: "<group>" },
      [id(9)]: { isa: "PBXFileReference", path: "WDAProfile.app", explicitFileType: "wrapper.application", sourceTree: "BUILT_PRODUCTS_DIR" },
      [id(10)]: { isa: "PBXSourcesBuildPhase", buildActionMask: "2147483647", files: [id(11)], runOnlyForDeploymentPostprocessing: "0" },
      [id(11)]: { isa: "PBXBuildFile", fileRef: id(8) }
    };
    await fs.writeFile(path.join(project, "project.pbxproj"), plist.build({ archiveVersion: "1", objectVersion: "56", classes: {}, objects, rootObject: id(1) }));
    const schemes = path.join(project, "xcshareddata", "xcschemes");
    await fs.mkdir(schemes, { recursive: true });
    await fs.writeFile(path.join(schemes, "WDAProfile.xcscheme"), `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.3"><BuildAction><BuildActionEntries>
<BuildActionEntry buildForRunning="YES" buildForTesting="YES" buildForArchiving="YES" buildForAnalyzing="YES" buildForProfiling="YES">
<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${id(3)}" BuildableName="WDAProfile.app"
 BlueprintName="WDAProfile" ReferencedContainer="container:WDAProfile.xcodeproj"/>
</BuildActionEntry></BuildActionEntries></BuildAction></Scheme>`);
    await fs.writeFile(path.join(dir, "main.c"), "int main(void) { return 0; }\n");
    const products = path.join(dir, "Products");
    try {
      await run(path.join(developerDir, "usr/bin/xcodebuild"), ["-project", project, "-scheme", "WDAProfile", "-configuration", "Debug",
        "-destination", `platform=iOS,id=${udid}`, "-derivedDataPath", path.join(dir, "DerivedData"), "-allowProvisioningUpdates",
        "-allowProvisioningDeviceRegistration", `CONFIGURATION_BUILD_DIR=${products}`, "build"],
      { cwd: dir, env: { ...process.env, DEVELOPER_DIR: developerDir }, timeout: 240000, maxBuffer: processOutput.maxBuffer });
    } catch (error) {
      const diagnostic = String((error as { stderr?: string }).stderr || "").split(/\r?\n/).find(line => /error:/i.test(line));
      throw new Error(`Xcode 无法更新描述文件。检查 Xcode → Settings → Accounts 中的 Personal Team、设备注册和网络。${diagnostic?.slice(0, 400) || ""}`);
    }
    return await use(path.join(products, "WDAProfile.app", "embedded.mobileprovision"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
