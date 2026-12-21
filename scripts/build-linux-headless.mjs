import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const makeTarball = args.has("--tarball");

const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const version = String(pkg.version || "0.1.0");
const outRoot = path.join(root, "dist", "linux-headless");
const binDir = path.join(outRoot, "bin");
const libDir = path.join(outRoot, "lib");
const runtimeDir = path.join(outRoot, "browser-runtime");

await rm(outRoot, { recursive: true, force: true });
await mkdir(binDir, { recursive: true });
await mkdir(libDir, { recursive: true });
await mkdir(runtimeDir, { recursive: true });

await Promise.all([
  build({
    absWorkingDir: root,
    entryPoints: ["src/main/profilepilot-cli.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(libDir, "profilepilot-cli.cjs"),
    logLevel: "warning"
  }),
  build({
    absWorkingDir: root,
    entryPoints: ["src/main/browser-gateway-daemon.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: path.join(libDir, "browser-gateway-daemon.cjs"),
    logLevel: "warning"
  }),
  build({
    absWorkingDir: root,
    entryPoints: ["src/main/browser-engine/cli.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["playwright-core"],
    outfile: path.join(runtimeDir, "profilepilot-browser-engine.cjs"),
    logLevel: "warning"
  })
]);

const playwrightPkgPath = require.resolve("playwright-core/package.json");
const playwrightDir = path.dirname(playwrightPkgPath);
const playwrightVersion = require(playwrightPkgPath).version;
await cp(playwrightDir, path.join(runtimeDir, "node_modules", "playwright-core"), { recursive: true });
await writeFile(
  path.join(runtimeDir, "package.json"),
  `${JSON.stringify({ private: true, type: "commonjs", dependencies: { "playwright-core": playwrightVersion } }, null, 2)}\n`,
  "utf8"
);

const launcherScript = `#!/usr/bin/env bash
set -euo pipefail
SOURCE="\${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"
done
ROOT_DIR="$(cd -P "$(dirname "$SOURCE")/.." && pwd)"
export PROFILEPILOT_GATEWAY_DAEMON_PATH="$ROOT_DIR/lib/browser-gateway-daemon.cjs"
export PROFILEPILOT_BROWSER_ENGINE_PATH="$ROOT_DIR/browser-runtime/profilepilot-browser-engine.cjs"
exec node "$ROOT_DIR/lib/profilepilot-cli.cjs" "$@"
`;
const ppilotBinPath = path.join(binDir, "ppilot");
await writeFile(ppilotBinPath, launcherScript, "utf8");
await chmod(ppilotBinPath, 0o755);

let commit = "";
try {
  commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
} catch {
  // Ignore when git metadata is absent.
}

const manifest = {
  name: "profilepilot-headless-linux",
  version,
  commit: commit || null,
  builtAt: new Date().toISOString(),
  platform: "linux",
  arch: ["x64", "arm64"],
  engines: pkg.engines || { node: ">=22.13.0" },
  electronRequired: false,
  entrypoints: {
    cli: "bin/ppilot",
    cliBundle: "lib/profilepilot-cli.cjs",
    gatewayDaemon: "lib/browser-gateway-daemon.cjs",
    browserEngine: "browser-runtime/profilepilot-browser-engine.cjs"
  }
};
await writeFile(path.join(outRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`Built headless Linux bundle: ${outRoot}`);

if (makeTarball) {
  const releaseDir = path.join(root, "release");
  await mkdir(releaseDir, { recursive: true });
  const archiveName = `profilepilot-headless-linux-${version}.tar.gz`;
  const archivePath = path.join(releaseDir, archiveName);
  await rm(archivePath, { force: true });
  const tarArgs = process.platform === "darwin"
    ? ["--no-xattrs", "-czf", archivePath, "-C", path.join(root, "dist"), "linux-headless"]
    : ["-czf", archivePath, "-C", path.join(root, "dist"), "linux-headless"];
  execFileSync(
    "tar",
    tarArgs,
    { cwd: root, stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } }
  );
  console.log(`Packaged headless Linux tarball: ${archivePath}`);
}
