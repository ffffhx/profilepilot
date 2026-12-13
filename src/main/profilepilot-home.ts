import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type ProfilePilotHomeSource = "env" | "explicit" | "home" | "passwd-fallback";

export interface ResolvedProfilePilotHome {
  homeDir: string;
  profilePilotDir: string;
  source: ProfilePilotHomeSource;
}

export interface ResolveProfilePilotHomeOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  systemHomeDir?: () => string | undefined;
  exists?: (targetPath: string) => boolean;
}

export function resolveSystemHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  try {
    const info = os.userInfo();
    if (info?.homedir && path.isAbsolute(info.homedir)) return info.homedir;
  } catch {
    // Fall through to /etc/passwd lookup on POSIX.
  }
  if (platform !== "win32" && typeof process.getuid === "function") {
    try {
      const uid = String(process.getuid());
      const content = readFileSync("/etc/passwd", "utf8");
      for (const line of content.split("\n")) {
        const parts = line.split(":");
        if (parts.length >= 6 && parts[2] === uid && parts[5] && path.isAbsolute(parts[5])) {
          return parts[5];
        }
      }
    } catch {
      // Ignore if /etc/passwd cannot be read.
    }
  }
  return (platform === "win32" ? env.USERPROFILE : env.HOME) || undefined;
}

function hasActiveProfilePilotArtifacts(
  candidateHome: string,
  platform: NodeJS.Platform,
  exists: (targetPath: string) => boolean
): boolean {
  const dotDir = path.join(candidateHome, ".profilepilot");
  const candidates = [
    path.join(dotDir, "management", "control.sock"),
    path.join(dotDir, "management", "secret"),
    path.join(dotDir, "cli", "profilepilot-cli.cjs"),
    path.join(dotDir, "cli", "browser-service-launch.json"),
    path.join(dotDir, "gateway", "state.json"),
    path.join(dotDir, "gateway", "managed-profiles.json"),
    path.join(dotDir, "gateway", "control.sock"),
    path.join(dotDir, "runtime-profiles.json"),
    path.join(dotDir, "profile-leases"),
    path.join(dotDir, "agent-control"),
    path.join(dotDir, "agent-sessions"),
    path.join(dotDir, "remote", "sessions"),
    path.join(candidateHome, ".agent-browser")
  ];
  if (platform === "darwin") {
    const appDir = path.join(candidateHome, "Library", "Application Support", "ProfilePilot");
    candidates.push(
      path.join(appDir, "browser-tasks", "native-control.json"),
      path.join(appDir, "profiles.json")
    );
  }
  return candidates.some(exists);
}

function hasProfilePilotFootprint(
  candidateHome: string,
  platform: NodeJS.Platform,
  exists: (targetPath: string) => boolean
): boolean {
  if (hasActiveProfilePilotArtifacts(candidateHome, platform, exists)) return true;
  if (exists(path.join(candidateHome, ".profilepilot"))) return true;
  if (platform === "darwin" && exists(path.join(candidateHome, "Library", "Application Support", "ProfilePilot"))) {
    return true;
  }
  return false;
}

function canonicalizeSymlinkedHome(
  candidateHome: string,
  platform: NodeJS.Platform
): { homeDir: string; profilePilotDir: string } | undefined {
  const dotDir = path.join(candidateHome, ".profilepilot");
  try {
    if (lstatSync(dotDir).isSymbolicLink()) {
      const realDot = realpathSync(dotDir);
      if (path.basename(realDot) === ".profilepilot") {
        return { homeDir: path.dirname(realDot), profilePilotDir: realDot };
      }
    }
  } catch {
    // Ignore missing or unreadable symlink.
  }
  const agentBrowserDir = path.join(candidateHome, ".agent-browser");
  try {
    if (lstatSync(agentBrowserDir).isSymbolicLink()) {
      const realAgentBrowser = realpathSync(agentBrowserDir);
      if (path.basename(realAgentBrowser) === ".agent-browser") {
        const homeDir = path.dirname(realAgentBrowser);
        return { homeDir, profilePilotDir: path.join(homeDir, ".profilepilot") };
      }
    }
  } catch {
    // Ignore missing or unreadable symlink.
  }
  if (platform === "darwin") {
    const libraryDir = path.join(candidateHome, "Library");
    const appDir = path.join(libraryDir, "Application Support", "ProfilePilot");
    try {
      const hasSymlink =
        (existsSync(libraryDir) && lstatSync(libraryDir).isSymbolicLink()) ||
        (existsSync(appDir) && lstatSync(appDir).isSymbolicLink());
      if (hasSymlink && existsSync(appDir)) {
        const realAppDir = realpathSync(appDir);
        const expectedSuffix = path.join("Library", "Application Support", "ProfilePilot");
        if (realAppDir.endsWith(expectedSuffix)) {
          const homeDir = path.dirname(path.dirname(path.dirname(realAppDir)));
          return { homeDir, profilePilotDir: path.join(homeDir, ".profilepilot") };
        }
      }
    } catch {
      // Ignore missing or unreadable symlink.
    }
  }
  return undefined;
}

/**
 * Resolve ProfilePilot's home & `.profilepilot` directory without blindly trusting
 * an agent profile's overridden `$HOME`.
 *
 * Precedence:
 * 1. `PROFILEPILOT_HOME` env var (accepts either a home dir or a `.profilepilot` dir)
 * 2. Explicit `homeDir` parameter (preserves isolated test directories)
 * 3. Current `$HOME` / `os.homedir()` if active ProfilePilot artifacts exist there
 *    (canonicalizing symlinked `.profilepilot` / `Library` back to the real host home so
 *     Unix domain socket paths stay within macOS 104-byte limits and service roots match)
 * 4. Real UID home directory (`os.userInfo().homedir` / `/etc/passwd`) if active artifacts exist there
 * 5. Current `$HOME` / `os.homedir()` if `.profilepilot` dir exists there, else real UID home if `.profilepilot` exists there
 * 6. Current `$HOME` / `os.homedir()` as final fallback
 */
export function resolveProfilePilotHome(options: ResolveProfilePilotHomeOptions = {}): ResolvedProfilePilotHome {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const resolveHomeResult = (candidateHome: string, source: ProfilePilotHomeSource): ResolvedProfilePilotHome => {
    if (!options.exists) {
      const canonical = canonicalizeSymlinkedHome(candidateHome, platform);
      if (canonical) return { ...canonical, source };
    }
    return { homeDir: candidateHome, profilePilotDir: path.join(candidateHome, ".profilepilot"), source };
  };

  const envOverride = String(env.PROFILEPILOT_HOME || "").trim();
  if (envOverride) {
    const resolved = path.resolve(envOverride);
    if (path.basename(resolved) === ".profilepilot") {
      return { homeDir: path.dirname(resolved), profilePilotDir: resolved, source: "env" };
    }
    return { homeDir: resolved, profilePilotDir: path.join(resolved, ".profilepilot"), source: "env" };
  }

  if (options.homeDir) {
    const resolved = path.resolve(options.homeDir);
    if (path.basename(resolved) === ".profilepilot") {
      return { homeDir: path.dirname(resolved), profilePilotDir: resolved, source: "explicit" };
    }
    return { homeDir: resolved, profilePilotDir: path.join(resolved, ".profilepilot"), source: "explicit" };
  }

  const rawEnvHome = platform === "win32" ? env.USERPROFILE : env.HOME;
  const envHome = rawEnvHome && rawEnvHome.trim() ? path.resolve(rawEnvHome.trim()) : os.homedir();

  if (hasActiveProfilePilotArtifacts(envHome, platform, exists)) {
    return resolveHomeResult(envHome, "home");
  }

  const realHomeRaw = (options.systemHomeDir ?? (() => resolveSystemHomeDir(env, platform)))();
  const realHome = realHomeRaw && realHomeRaw.trim() ? path.resolve(realHomeRaw.trim()) : undefined;

  if (realHome && realHome !== envHome && hasActiveProfilePilotArtifacts(realHome, platform, exists)) {
    return resolveHomeResult(realHome, "passwd-fallback");
  }

  if (hasProfilePilotFootprint(envHome, platform, exists)) {
    return resolveHomeResult(envHome, "home");
  }

  if (realHome && realHome !== envHome && hasProfilePilotFootprint(realHome, platform, exists)) {
    return resolveHomeResult(realHome, "passwd-fallback");
  }

  return { homeDir: envHome, profilePilotDir: path.join(envHome, ".profilepilot"), source: "home" };
}

export function resolveProfilePilotHomeDir(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveProfilePilotHome({ homeDir, env }).homeDir;
}

export function resolveProfilePilotDataDir(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveProfilePilotHome({ homeDir, env }).profilePilotDir;
}
