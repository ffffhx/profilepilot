import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  driverProcessSnapshot,
  isDriverProcess,
  isRecordedPidAlive,
  readRecordedSessionDaemonPid,
  temporaryBrowserChildren,
  retiredPortOwner
} from "./agent-browser-process-cleanup";
import type {
  AgentBrowserProfileOccupancy,
  ProfileBifrostProxyConfig,
  Registry,
  StoredProfile
} from "../shared/types";

const SAFE_SESSION_RE = /^[A-Za-z0-9._-]+$/;
const LEASE_VERSION = 1;
const LEASE_FILE_RE = /^cdp-(\d+)\.json$/;
const MUTEX_STALE_MS = 5_000;
const MUTEX_WAIT_MS = 2_000;
const MUTEX_POLL_MS = 10;
const MUTEX_OWNER_FILE = "owner.json";
const MUTEX_RECLAIM_FILE = ".reclaim";
const RUNTIME_SNAPSHOT_VERSION = 1;
const RUNTIME_SNAPSHOT_MAX_AGE_MS = 30_000;
const RUNTIME_SNAPSHOT_HEARTBEAT_MS = 10_000;
const GATEWAY_STATE_VERSION = 1;

// 首条 connect 命令执行期间还不一定已经生成 daemon pid，只给一个短暂的 pending 窗口；
// 命令成功后会带 daemon pid 续成常规租约。常规租约每条浏览器命令都会续期。
export const AGENT_BROWSER_PROFILE_LEASE_PENDING_TTL_MS = 90_000;
export const AGENT_BROWSER_PROFILE_LEASE_TTL_MS = 30 * 60_000;

export interface AgentBrowserSharedSessionLease {
  session: string;
  holderPid: number;
  daemonPid?: number;
  targetId?: string;
  agent?: string;
  project?: string;
  branch?: string;
  command?: string;
  acquiredAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AgentBrowserProfileLease {
  version: 1;
  cdpPort: number;
  profileId: string;
  profileName: string;
  session: string;
  targetId?: string;
  exclusive?: boolean;
  sharedSessions?: Record<string, AgentBrowserSharedSessionLease>;
  agent?: string;
  project?: string;
  branch?: string;
  command?: string;
  holderPid: number;
  daemonPid?: number;
  // 临时交给用户时仍由原 Session 保留排它绑定；只有显式交还或结束 Session 才改变。
  delegatedToUser?: boolean;
  acquiredAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AcquireAgentBrowserProfileLeaseInput {
  cdpPort: number;
  session: string;
  holderPid: number;
  daemonPid?: number;
  profileId?: string;
  profileName?: string;
  targetId?: string;
  allocateTab?: boolean;
  allowSharedProfile?: boolean;
  exclusive?: boolean;
  agent?: string;
  project?: string;
  branch?: string;
  command?: string;
}

export interface AgentBrowserRuntimeProfile {
  profileId: string;
  profileName: string;
  cdpPort: number;
  source?: string;
  clonedFromProfileId?: string;
  projectTag?: string;
  agentAccessDisabled?: boolean;
  lastLaunchedAt?: string;
  // false 表示已登记但尚未启动；推荐命令会交给 Gateway 自动启动。
  running: boolean;
}

export interface AgentBrowserProfileCandidate extends AgentBrowserRuntimeProfile {
  alreadyOwnedBySession: boolean;
}

export interface AgentBrowserProfileCatalogEntry extends AgentBrowserRuntimeProfile {
  available: boolean;
  alreadyOwnedBySession: boolean;
  unavailableReason: "agent_access_disabled" | "occupied" | null;
  occupancy: AgentBrowserProfileOccupancy | null;
}

export interface ConfiguredAgentBrowserProfile {
  profileId: string;
  profileName: string;
  cdpPort: number;
  profile: StoredProfile;
  registryPath: string;
  userDataDir: string;
}

export interface ConfiguredAgentBrowserBifrostUpdate {
  profileId: string;
  profileName: string;
  cdpPort: number;
  registryPath: string;
  previous: ProfileBifrostProxyConfig | null;
  current: ProfileBifrostProxyConfig | null;
}

interface AgentBrowserRuntimeProfileSnapshot {
  version: 1;
  updatedAt: string;
  profiles: AgentBrowserRuntimeProfile[];
}

export type AcquireAgentBrowserProfileLeaseResult =
  | {
      ok: true;
      status: "acquired" | "renewed" | "reclaimed";
      lease: AgentBrowserProfileLease;
      replacedLease?: AgentBrowserProfileLease;
    }
  | {
      ok: false;
      status: "conflict";
      lease: AgentBrowserProfileLease;
    };

export function agentBrowserProfileLeaseDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".profilepilot", "profile-leases");
}

export function agentBrowserProfileLeasePath(homeDir: string, cdpPort: number): string {
  return path.join(agentBrowserProfileLeaseDir(homeDir), `cdp-${cdpPort}.json`);
}

export function agentBrowserRuntimeProfilesPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".profilepilot", "runtime-profiles.json");
}

export function writeAgentBrowserRuntimeProfilesSync(
  profilesInput: AgentBrowserRuntimeProfile[],
  homeDir = os.homedir(),
  now = Date.now()
): AgentBrowserRuntimeProfileSnapshot {
  const profiles = normalizeRuntimeProfiles(profilesInput);
  const filePath = agentBrowserRuntimeProfilesPath(homeDir);
  const previous = readAgentBrowserRuntimeProfilesSync(homeDir);
  if (
    previous &&
    JSON.stringify(previous.profiles) === JSON.stringify(profiles) &&
    now - Date.parse(previous.updatedAt) < RUNTIME_SNAPSHOT_HEARTBEAT_MS
  ) {
    return previous;
  }
  const snapshot: AgentBrowserRuntimeProfileSnapshot = {
    version: RUNTIME_SNAPSHOT_VERSION,
    updatedAt: new Date(now).toISOString(),
    profiles
  };
  writeJsonFileAtomicSync(filePath, snapshot);
  return snapshot;
}

export function readAgentBrowserRuntimeProfilesSync(
  homeDir = os.homedir()
): AgentBrowserRuntimeProfileSnapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(agentBrowserRuntimeProfilesPath(homeDir), "utf8")) as Partial<AgentBrowserRuntimeProfileSnapshot>;
    if (parsed.version !== RUNTIME_SNAPSHOT_VERSION || typeof parsed.updatedAt !== "string" || !Array.isArray(parsed.profiles)) {
      return null;
    }
    return {
      version: RUNTIME_SNAPSHOT_VERSION,
      updatedAt: parsed.updatedAt,
      profiles: normalizeRuntimeProfiles(parsed.profiles)
    };
  } catch {
    return null;
  }
}

export function findAvailableAgentBrowserProfileCandidatesSync(
  input: {
    excludedPort: number;
    requestedSession?: string;
    env?: NodeJS.ProcessEnv;
  },
  homeDir = os.homedir(),
  now = Date.now()
): AgentBrowserProfileCandidate[] {
  return listAgentBrowserProfileCatalogSync(input, homeDir, now)
    .filter((profile) => profile.available)
    .map(({ available: _available, unavailableReason: _reason, occupancy: _occupancy, ...profile }) => profile)
    // CDP 端口就是用户定义的 Profile 槽位顺序。冲突后严格从小到大推荐，
    // 例如 9223 被占用时依次尝试 9224、9225，而不让副本组/项目标签打乱顺序。
    .sort((a, b) => a.cdpPort - b.cdpPort);
}

export function listAgentBrowserProfileCatalogSync(
  input: {
    excludedPort?: number;
    requestedSession?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
  homeDir = os.homedir(),
  now = Date.now()
): AgentBrowserProfileCatalogEntry[] {
  const snapshot = readAgentBrowserRuntimeProfilesSync(homeDir);
  const updatedAt = snapshot ? Date.parse(snapshot.updatedAt) : Number.NaN;
  const fresh = snapshot && Number.isFinite(updatedAt) && now - updatedAt <= RUNTIME_SNAPSHOT_MAX_AGE_MS;
  const profiles = new Map((fresh ? snapshot.profiles : []).map((profile) => [profile.cdpPort, profile]));
  // Registry entries remain launchable when the UI is closed or its snapshot expires.
  // Always check live leases below; an expired snapshot does not imply a free lease.
  const registryEnv = input.env ?? (homeDir === os.homedir() ? process.env : {});
  for (const registryPath of profileRegistryCandidates(registryEnv, homeDir)) {
    try {
      const registry = JSON.parse(readFileSync(registryPath, "utf8")) as { profiles?: StoredProfile[] };
      if (!Array.isArray(registry.profiles)) continue;
      for (const stored of registry.profiles) {
        const port = normalizePort(Number(stored.fixedCdpPort)) || normalizePort(Number(stored.lastCdpPort));
        if (!port || !stored.id || !stored.name || !stored.dirName) continue;
        const profilesRoot = path.resolve(path.dirname(registryPath), "profiles");
        const profilePath = path.resolve(profilesRoot, stored.dirName);
        if (profilePath !== profilesRoot && !profilePath.startsWith(`${profilesRoot}${path.sep}`)) continue;
        const runtime = profiles.get(port);
        profiles.set(port, {
          profileId: `isolated:${stored.id}`, profileName: stored.name, cdpPort: port,
          source: "isolated", running: Boolean(runtime?.profileId === `isolated:${stored.id}` && runtime.running),
          agentAccessDisabled: stored.agentAccessDisabled,
          clonedFromProfileId: stored.clonedFromProfileId || undefined,
          projectTag: stored.projectTag || undefined,
          lastLaunchedAt: stored.lastLaunchedAt || undefined
        });
      }
      break;
    } catch { /* Try the next supported platform data directory. */ }
  }
  const requestedSession = safeSessionName(input.requestedSession);
  return [...profiles.values()]
    .filter((profile) => profile.cdpPort !== input.excludedPort)
    .map((profile): AgentBrowserProfileCatalogEntry => {
      const occupancy = readActiveAgentBrowserProfileOccupancySync(profile.cdpPort, homeDir, now);
      const existingLease = occupancy ? readAgentBrowserProfileLeaseSync(profile.cdpPort, homeDir) : null;
      const alreadyOwnedBySession = Boolean(
        occupancy &&
        requestedSession &&
        (occupancy.session === requestedSession || Boolean(existingLease?.sharedSessions?.[requestedSession]))
      );
      const unavailableReason = profile.agentAccessDisabled
        ? "agent_access_disabled" as const
        : occupancy && !alreadyOwnedBySession
          ? "occupied" as const
          : null;
      return {
        ...profile,
        available: unavailableReason === null,
        alreadyOwnedBySession,
        unavailableReason,
        occupancy
      };
    })
    .sort((a, b) => a.cdpPort - b.cdpPort);
}

export function readActiveAgentBrowserProfileOccupancySync(
  cdpPort: number,
  homeDir = os.homedir(),
  now = Date.now()
): AgentBrowserProfileOccupancy | null {
  const lease = readAgentBrowserProfileLeaseSync(cdpPort, homeDir);
  if (!lease || !isAgentBrowserProfileLeaseActive(lease, now, homeDir)) return null;
  return {
    cdpPort: lease.cdpPort,
    profileId: lease.profileId,
    profileName: lease.profileName,
    session: lease.session,
    ownership: lease.delegatedToUser ? "user" : "agent",
    agent: lease.agent || null,
    project: lease.project || null,
    command: lease.command || null,
    holderPid: lease.holderPid,
    daemonPid: lease.daemonPid || null,
    updatedAt: lease.updatedAt
  };
}

export function acquireAgentBrowserProfileLeaseSync(
  input: AcquireAgentBrowserProfileLeaseInput,
  homeDir = os.homedir(),
  now = Date.now()
): AcquireAgentBrowserProfileLeaseResult {
  const cdpPort = normalizePort(input.cdpPort);
  const session = safeSessionName(input.session);
  const holderPid = normalizePid(input.holderPid);
  if (!cdpPort || !session || !holderPid) {
    throw new Error("invalid agent-browser profile lease input");
  }

  return withLeaseMutexSync(homeDir, cdpPort, () => {
    const leasePath = agentBrowserProfileLeasePath(homeDir, cdpPort);
    let existing = readAgentBrowserProfileLeaseFileSync(leasePath);
    const activeShared = pruneActiveSharedSessions(existing?.sharedSessions, now);
    if (existing && !isPrimaryLeaseHolderActive(existing, now, homeDir) && Object.keys(activeShared).length > 0) {
      existing = promoteSharedSessionToPrimary(existing, activeShared);
    }
    const existingActive = Boolean(existing && isAgentBrowserProfileLeaseActive(existing, now, homeDir));
    const requestedTargetId = nonEmptyString(input.targetId);

    if (existing && existingActive && existing.session !== session) {
      const shareRequested = Boolean(
        requestedTargetId ||
        input.allocateTab === true ||
        input.allowSharedProfile === true ||
        activeShared[session]
      );
      const anyExclusive = input.exclusive === true || existing.exclusive === true || Boolean(existing.delegatedToUser);
      if (!shareRequested || anyExclusive) {
        return { ok: false, status: "conflict", lease: existing };
      }
      if (requestedTargetId) {
        const primaryConflict = existing.targetId === requestedTargetId;
        const secondaryConflict = Object.values(activeShared).some(
          (entry) => entry.session !== session && entry.targetId && entry.targetId === requestedTargetId
        );
        if (primaryConflict || secondaryConflict) {
          return { ok: false, status: "conflict", lease: existing };
        }
      }
      const previousMember = activeShared[session];
      const memberDaemonPid = normalizePid(input.daemonPid) || previousMember?.daemonPid;
      const at = new Date(now).toISOString();
      const memberEntry: AgentBrowserSharedSessionLease = {
        session,
        holderPid,
        ...(memberDaemonPid ? { daemonPid: memberDaemonPid } : {}),
        ...(requestedTargetId || previousMember?.targetId
          ? { targetId: requestedTargetId || previousMember?.targetId }
          : {}),
        ...(nonEmptyString(input.agent) || inferAgentFromSession(session) || previousMember?.agent
          ? { agent: nonEmptyString(input.agent) || inferAgentFromSession(session) || previousMember?.agent }
          : {}),
        ...(nonEmptyString(input.project) || previousMember?.project
          ? { project: nonEmptyString(input.project) || previousMember?.project }
          : {}),
        ...(nonEmptyString(input.branch) || previousMember?.branch
          ? { branch: nonEmptyString(input.branch) || previousMember?.branch }
          : {}),
        ...(nonEmptyString(input.command) || previousMember?.command
          ? { command: nonEmptyString(input.command) || previousMember?.command }
          : {}),
        acquiredAt: previousMember?.acquiredAt || at,
        updatedAt: at,
        expiresAt: new Date(
          now + (memberDaemonPid ? AGENT_BROWSER_PROFILE_LEASE_TTL_MS : AGENT_BROWSER_PROFILE_LEASE_PENDING_TTL_MS)
        ).toISOString()
      };
      const sharedLease: AgentBrowserProfileLease = {
        ...existing,
        sharedSessions: {
          ...activeShared,
          [session]: memberEntry
        },
        updatedAt: at
      };
      writeJsonFileAtomicSync(leasePath, sharedLease);
      return {
        ok: true,
        status: previousMember ? "renewed" : "acquired",
        lease: sharedLease
      };
    }

    const sameOwner = existing?.session === session;
    if (sameOwner && requestedTargetId && Object.keys(activeShared).length > 0) {
      const secondaryConflict = Object.values(activeShared).some(
        (entry) => entry.session !== session && entry.targetId && entry.targetId === requestedTargetId
      );
      if (secondaryConflict && existing) {
        return { ok: false, status: "conflict", lease: existing };
      }
    }
    if (sameOwner && input.exclusive === true && Object.keys(activeShared).length > 0 && existing) {
      return { ok: false, status: "conflict", lease: existing };
    }
    const target = resolveAgentBrowserProfileTargetSync(cdpPort, process.env, homeDir);
    const daemonPid = normalizePid(input.daemonPid) || (sameOwner ? existing?.daemonPid : undefined);
    const at = new Date(now).toISOString();
    const resolvedTargetId = requestedTargetId || (sameOwner ? existing?.targetId : undefined);
    const resolvedExclusive = input.exclusive === true
      ? true
      : input.exclusive === false
        ? undefined
        : sameOwner
          ? existing?.exclusive
          : undefined;
    const remainingShared = sameOwner ? activeShared : {};
    const lease: AgentBrowserProfileLease = {
      version: LEASE_VERSION,
      cdpPort,
      profileId: nonEmptyString(input.profileId) || (sameOwner ? existing?.profileId : undefined) || target.profileId,
      profileName: nonEmptyString(input.profileName) || (sameOwner ? existing?.profileName : undefined) || target.profileName,
      session,
      ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
      ...(resolvedExclusive ? { exclusive: true } : {}),
      ...(Object.keys(remainingShared).length > 0 ? { sharedSessions: remainingShared } : {}),
      holderPid,
      acquiredAt: sameOwner && existing ? existing.acquiredAt : at,
      updatedAt: at,
      expiresAt: new Date(now + (daemonPid ? AGENT_BROWSER_PROFILE_LEASE_TTL_MS : AGENT_BROWSER_PROFILE_LEASE_PENDING_TTL_MS)).toISOString()
    };
    if (daemonPid) {
      lease.daemonPid = daemonPid;
    }
    const agent = nonEmptyString(input.agent) || inferAgentFromSession(session) || (sameOwner ? existing?.agent : undefined);
    if (agent) {
      lease.agent = agent;
    }
    const project = nonEmptyString(input.project) || (sameOwner ? existing?.project : undefined);
    if (project) {
      lease.project = project;
    }
    const branch = nonEmptyString(input.branch) || (sameOwner ? existing?.branch : undefined);
    if (branch) {
      lease.branch = branch;
    }
    const command = nonEmptyString(input.command) || (sameOwner ? existing?.command : undefined);
    if (command) {
      lease.command = command;
    }

    writeJsonFileAtomicSync(leasePath, lease);
    if (!existing) {
      return { ok: true, status: "acquired", lease };
    }
    if (sameOwner) {
      return { ok: true, status: "renewed", lease };
    }
    return { ok: true, status: "reclaimed", lease, replacedLease: existing };
  });
}

export function readAgentBrowserProfileLeaseSync(
  cdpPort: number,
  homeDir = os.homedir()
): AgentBrowserProfileLease | null {
  const port = normalizePort(cdpPort);
  return port ? readAgentBrowserProfileLeaseFileSync(agentBrowserProfileLeasePath(homeDir, port)) : null;
}

export function findAgentBrowserProfileLeaseForSessionSync(
  sessionInput: string,
  homeDir = os.homedir()
): AgentBrowserProfileLease | null {
  const session = safeSessionName(sessionInput);
  if (!session) {
    return null;
  }
  let names: string[] = [];
  try {
    names = readdirSync(agentBrowserProfileLeaseDir(homeDir));
  } catch {
    return null;
  }
  return names
    .map((name) => {
      const match = name.match(LEASE_FILE_RE);
      return match ? readAgentBrowserProfileLeaseFileSync(path.join(agentBrowserProfileLeaseDir(homeDir), name)) : null;
    })
    .filter((lease): lease is AgentBrowserProfileLease => Boolean(
      lease && (lease.session === session || Boolean(lease.sharedSessions?.[session]))
    ))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0] || null;
}

export function releaseAgentBrowserProfileLeaseSync(
  cdpPort: number,
  sessionInput: string,
  homeDir = os.homedir()
): boolean {
  const port = normalizePort(cdpPort);
  const session = safeSessionName(sessionInput);
  if (!port || !session) {
    return false;
  }
  return withLeaseMutexSync(homeDir, port, () => {
    const leasePath = agentBrowserProfileLeasePath(homeDir, port);
    const lease = readAgentBrowserProfileLeaseFileSync(leasePath);
    if (!lease) {
      return false;
    }
    const activeShared = pruneActiveSharedSessions(lease.sharedSessions, Date.now());
    if (lease.session !== session) {
      if (!lease.sharedSessions?.[session]) {
        return false;
      }
      delete activeShared[session];
      const nextLease: AgentBrowserProfileLease = {
        ...lease,
        updatedAt: new Date().toISOString()
      };
      if (Object.keys(activeShared).length > 0) {
        nextLease.sharedSessions = activeShared;
      } else {
        delete nextLease.sharedSessions;
      }
      writeJsonFileAtomicSync(leasePath, nextLease);
      return true;
    }
    if (Object.keys(activeShared).length > 0) {
      const promoted = promoteSharedSessionToPrimary(lease, activeShared);
      writeJsonFileAtomicSync(leasePath, promoted);
      return true;
    }
    rmSync(leasePath, { force: true });
    return true;
  });
}

export function releaseAgentBrowserProfileLeasesForSessionSync(
  sessionInput: string,
  homeDir = os.homedir(),
  exceptPort?: number
): number[] {
  const session = safeSessionName(sessionInput);
  if (!session) {
    return [];
  }
  let names: string[] = [];
  try {
    names = readdirSync(agentBrowserProfileLeaseDir(homeDir));
  } catch {
    return [];
  }
  const released: number[] = [];
  for (const name of names) {
    const match = name.match(LEASE_FILE_RE);
    const port = match ? normalizePort(Number(match[1])) : undefined;
    if (!port || port === exceptPort) {
      continue;
    }
    if (releaseAgentBrowserProfileLeaseSync(port, session, homeDir)) {
      released.push(port);
    }
  }
  return released;
}

export function setAgentBrowserProfileLeasesDelegatedSync(
  sessionInput: string,
  delegatedToUser: boolean,
  homeDir = os.homedir(),
  now = Date.now()
): number[] {
  const session = safeSessionName(sessionInput);
  if (!session) {
    return [];
  }
  let names: string[] = [];
  try {
    names = readdirSync(agentBrowserProfileLeaseDir(homeDir));
  } catch {
    return [];
  }
  const updated: number[] = [];
  for (const name of names) {
    const match = name.match(LEASE_FILE_RE);
    const port = match ? normalizePort(Number(match[1])) : undefined;
    if (!port) continue;
    withLeaseMutexSync(homeDir, port, () => {
      const leasePath = agentBrowserProfileLeasePath(homeDir, port);
      const lease = readAgentBrowserProfileLeaseFileSync(leasePath);
      if (!lease || (lease.session !== session && !lease.sharedSessions?.[session])) return;
      writeJsonFileAtomicSync(leasePath, {
        ...lease,
        delegatedToUser,
        updatedAt: new Date(now).toISOString(),
        expiresAt: delegatedToUser
          ? "9999-12-31T23:59:59.999Z"
          : new Date(now + AGENT_BROWSER_PROFILE_LEASE_TTL_MS).toISOString()
      });
      updated.push(port);
    });
  }
  return updated;
}

export function updateAgentBrowserProfileLeaseTargetSync(
  cdpPort: number,
  target: { profileId: string; profileName: string },
  homeDir = os.homedir()
): boolean {
  const port = normalizePort(cdpPort);
  const profileId = nonEmptyString(target.profileId);
  const profileName = nonEmptyString(target.profileName);
  if (!port || !profileId || !profileName) {
    return false;
  }
  const snapshot = readAgentBrowserProfileLeaseSync(port, homeDir);
  if (!snapshot || (snapshot.profileId === profileId && snapshot.profileName === profileName)) {
    return false;
  }
  return withLeaseMutexSync(homeDir, port, () => {
    const leasePath = agentBrowserProfileLeasePath(homeDir, port);
    const lease = readAgentBrowserProfileLeaseFileSync(leasePath);
    if (!lease || (lease.profileId === profileId && lease.profileName === profileName)) {
      return false;
    }
    writeJsonFileAtomicSync(leasePath, { ...lease, profileId, profileName });
    return true;
  });
}

// 过期租约被新 Session 回收时，在真正启动新 agent-browser 命令前结束旧 Session 的 daemon，
// 避免“租约文件已换主，但旧 CDP socket 仍实际连着”的短路。
export function retireReplacedAgentBrowserLeaseOwnerSync(
  lease: AgentBrowserProfileLease,
  homeDir = os.homedir()
): boolean {
  return retireAgentBrowserSessionSync(lease.session, lease.daemonPid, homeDir);
}

export function retireAgentBrowserSessionSync(
  sessionInput: string,
  knownDaemonPid?: number,
  homeDir = os.homedir()
): boolean {
  const session = safeSessionName(sessionInput);
  if (!session) {
    return true;
  }
  const agentBrowserDir = path.join(homeDir, ".agent-browser");
  const pidPath = path.join(agentBrowserDir, `${session}.pid`);
  const recorded = readRecordedSessionDaemonPid(agentBrowserDir, session);
  const pidFromFile = readPidFileSync(pidPath);
  let daemonPid = normalizePid(knownDaemonPid) || recorded.pid || pidFromFile;
  try {
    // Only inspect a TCP listener port on Windows when no recorded PID file exists at all.
    if (!daemonPid) {
      const portRaw = Number(readFileSync(path.join(agentBrowserDir, `${session}.port`), "utf8"));
      const owner = retiredPortOwner(portRaw, recorded.pid);
      if (owner && !isProcessAlive(owner)) daemonPid = owner;
    }
  } catch { /* Missing sidecar or unavailable inspection: do not guess ownership. */ }

  // Fast path: check recorded PID liveness via process.kill(pid, 0) FIRST so we never
  // spawn synchronous powershell.exe Get-CimInstance when no live daemon PID exists.
  const daemonAlive = Boolean(daemonPid && isRecordedPidAlive(daemonPid));
  if (daemonPid && daemonAlive) {
    try {
      const rows = driverProcessSnapshot(daemonPid);
      const parent = rows.find(p => p.pid === daemonPid);
      if ((pidFromFile && pidFromFile !== daemonPid) || (parent && !isDriverProcess(parent))) return false;
      for (const candidate of temporaryBrowserChildren(rows, daemonPid)) {
        const current = driverProcessSnapshot(daemonPid);
        if (!temporaryBrowserChildren(current, daemonPid).some(p => p.pid === candidate.pid && p.command === candidate.command)) continue;
        process.kill(candidate.pid, "SIGTERM");
        if (!waitUntilProcessGoneSync(candidate.pid, 1500)) return false;
      }
    } catch { return false; }
  }

  if (daemonPid && isRecordedPidAlive(daemonPid)) {
    // pid 文件指向了别的 daemon，或 PID 已被非 agent-browser 进程复用时绝不误杀。
    if ((pidFromFile && pidFromFile !== daemonPid) || !isAgentBrowserProcess(daemonPid)) {
      return false;
    }
    try {
      process.kill(daemonPid, "SIGTERM");
    } catch {
      // 进程刚好退出，按已回收处理。
    }
    if (!waitUntilProcessGoneSync(daemonPid, 1_500)) {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        // 同上。
      }
      if (!waitUntilProcessGoneSync(daemonPid, 500)) {
        return false;
      }
    }
  }

  if (!pidFromFile || !daemonPid || pidFromFile === daemonPid) {
    rmSync(pidPath, { force: true });
    rmSync(path.join(agentBrowserDir, `${session}.sock`), { force: true });
    // Windows uses TCP sidecars instead of the Unix socket. Leaving these behind
    // can route the next CLI invocation to a retired daemon's port.
    for (const extension of ["port", "stream", "engine.json", "engine-lock"]) {
      rmSync(path.join(agentBrowserDir, `${session}.${extension}`), { force: true });
    }
  }
  for (const activityPath of agentBrowserSessionActivityPaths(homeDir, session)) {
    rmSync(activityPath, { force: true });
  }
  return true;
}

function isPrimaryLeaseHolderActive(
  lease: AgentBrowserProfileLease,
  now: number,
  homeDir: string
): boolean {
  if (lease.delegatedToUser) {
    const gatewayOwnership = readGatewayActiveOwnershipSync(lease.cdpPort, homeDir);
    if (gatewayOwnership !== undefined) {
      return Boolean(gatewayOwnership && (
        gatewayOwnership.ownerSessionId === lease.session ||
        gatewayOwnership.sessionIds.includes(lease.session)
      ));
    }
    return true;
  }
  if (isProcessAlive(lease.holderPid)) {
    return true;
  }
  const expiresAt = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return false;
  }
  return lease.daemonPid ? isProcessAlive(lease.daemonPid) : true;
}

export function isAgentBrowserProfileLeaseActive(
  lease: AgentBrowserProfileLease,
  now = Date.now(),
  homeDir = os.homedir()
): boolean {
  if (isPrimaryLeaseHolderActive(lease, now, homeDir)) {
    return true;
  }
  return Object.keys(pruneActiveSharedSessions(lease.sharedSessions, now)).length > 0;
}

function pruneActiveSharedSessions(
  sharedSessions: Record<string, AgentBrowserSharedSessionLease> | undefined,
  now: number
): Record<string, AgentBrowserSharedSessionLease> {
  const active: Record<string, AgentBrowserSharedSessionLease> = {};
  if (!sharedSessions) return active;
  for (const [key, entry] of Object.entries(sharedSessions)) {
    const session = safeSessionName(entry?.session || key);
    const holderPid = normalizePid(Number(entry?.holderPid));
    if (!session || !holderPid) continue;
    if (isProcessAlive(holderPid)) {
      active[session] = entry;
      continue;
    }
    const expiresAt = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
    const daemonPid = normalizePid(Number(entry.daemonPid));
    if (!daemonPid || isProcessAlive(daemonPid)) {
      active[session] = entry;
    }
  }
  return active;
}

function promoteSharedSessionToPrimary(
  lease: AgentBrowserProfileLease,
  activeShared: Record<string, AgentBrowserSharedSessionLease>
): AgentBrowserProfileLease {
  const [firstKey, ...restKeys] = Object.keys(activeShared);
  const promoted = activeShared[firstKey];
  const remaining: Record<string, AgentBrowserSharedSessionLease> = {};
  for (const key of restKeys) remaining[key] = activeShared[key];
  const next: AgentBrowserProfileLease = {
    version: LEASE_VERSION,
    cdpPort: lease.cdpPort,
    profileId: lease.profileId,
    profileName: lease.profileName,
    session: promoted.session,
    ...(promoted.targetId ? { targetId: promoted.targetId } : {}),
    ...(remaining && Object.keys(remaining).length > 0 ? { sharedSessions: remaining } : {}),
    ...(promoted.agent ? { agent: promoted.agent } : {}),
    ...(promoted.project ? { project: promoted.project } : {}),
    ...(promoted.branch ? { branch: promoted.branch } : {}),
    ...(promoted.command ? { command: promoted.command } : {}),
    holderPid: promoted.holderPid,
    ...(promoted.daemonPid ? { daemonPid: promoted.daemonPid } : {}),
    ...(lease.delegatedToUser ? { delegatedToUser: true } : {}),
    acquiredAt: promoted.acquiredAt,
    updatedAt: new Date().toISOString(),
    expiresAt: promoted.expiresAt
  };
  return next;
}

interface GatewayActiveOwnership {
  ownerSessionId: string;
  sessionIds: string[];
  publicPort: number;
}

// undefined = Gateway 权威不可用，null = Gateway 明确表示此端口没有 active owner。
function readGatewayActiveOwnershipSync(
  cdpPort: number,
  homeDir: string
): GatewayActiveOwnership | null | undefined {
  const gatewayDir = path.join(homeDir, ".profilepilot", "gateway");
  const daemonPid = readPidFileSync(path.join(gatewayDir, "daemon.pid"));
  if (!daemonPid || !isProcessAlive(daemonPid)) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(readFileSync(path.join(gatewayDir, "state.json"), "utf8")) as {
      version?: unknown;
      profiles?: Array<{
        publicPort?: unknown;
        ownerSessionId?: unknown;
        sessions?: Record<string, unknown>;
        sessionStatus?: unknown;
        chromePid?: unknown;
      }>;
    };
    if (parsed.version !== GATEWAY_STATE_VERSION || !Array.isArray(parsed.profiles)) {
      return undefined;
    }
    const active = parsed.profiles.find(
      (profile) =>
        Number(profile.publicPort) === cdpPort &&
        profile.sessionStatus === "active" &&
        safeSessionName(typeof profile.ownerSessionId === "string" ? profile.ownerSessionId : undefined) !== undefined &&
        gatewayChromeRouteMayStillBeLive(profile.chromePid)
    );
    const ownerSessionId = active
      ? safeSessionName(typeof active.ownerSessionId === "string" ? active.ownerSessionId : undefined)
      : undefined;
    if (!active || !ownerSessionId) return null;
    const sessionIds = [
      ownerSessionId,
      ...(active.sessions && typeof active.sessions === "object"
        ? Object.keys(active.sessions).map((id) => safeSessionName(id)).filter((id): id is string => Boolean(id))
        : [])
    ];
    return { ownerSessionId, sessionIds: [...new Set(sessionIds)], publicPort: cdpPort };
  } catch {
    return undefined;
  }
}

function gatewayChromeRouteMayStillBeLive(chromePidInput: unknown): boolean {
  const chromePid = normalizePid(Number(chromePidInput));
  // 兼容尚未写入 chromePid 的旧状态：缺字段时保持保守，不凭空抢占用户控制权。
  // 一旦 Gateway 明确记录过 Chrome PID，该进程已经退出就说明实时 pipe 路由不可能仍存在。
  return chromePid ? isProcessAlive(chromePid) : true;
}

export function resolveAgentBrowserProfileTargetSync(
  cdpPort: number,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): { profileId: string; profileName: string } {
  const fallback = { profileId: `cdp:${cdpPort}`, profileName: `CDP :${cdpPort}` };
  const configured = findConfiguredAgentBrowserProfileByPortSync(cdpPort, env, homeDir);
  return configured
    ? { profileId: configured.profileId, profileName: configured.profileName }
    : fallback;
}

export function findConfiguredAgentBrowserProfileByPortSync(
  cdpPortInput: number,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): ConfiguredAgentBrowserProfile | null {
  const cdpPort = normalizePort(cdpPortInput);
  if (!cdpPort) return null;
  for (const registryPath of profileRegistryCandidates(env, homeDir)) {
    try {
      const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as { profiles?: StoredProfile[] };
      const profile = parsed.profiles?.find((item) => {
        const port = normalizePort(Number(item.fixedCdpPort)) || normalizePort(Number(item.lastCdpPort));
        return port === cdpPort;
      });
      const id = nonEmptyString(profile?.id);
      const name = nonEmptyString(profile?.name);
      const dirName = nonEmptyString(profile?.dirName);
      if (!id || !name || !dirName || !profile) continue;
      const profilesRoot = path.resolve(path.dirname(registryPath), "profiles");
      const userDataDir = path.resolve(profilesRoot, dirName);
      if (userDataDir !== profilesRoot && !userDataDir.startsWith(`${profilesRoot}${path.sep}`)) continue;
      return {
        profileId: `isolated:${id}`,
        profileName: name,
        cdpPort,
        profile,
        registryPath,
        userDataDir
      };
    } catch {
      // 尝试下一个兼容数据目录。
    }
  }
  return null;
}

export function assertConfiguredAgentAccessAllowedSync(
  cdpPortInput: number,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): ConfiguredAgentBrowserProfile | null {
  const configured = findConfiguredAgentBrowserProfileByPortSync(cdpPortInput, env, homeDir);
  if (configured?.profile.agentAccessDisabled === true) {
    throw codedError(
      "PROFILE_AGENT_ACCESS_DISABLED",
      `Profile“${configured.profileName}”已禁止 Agent 连接`
    );
  }
  return configured;
}

export function setConfiguredAgentBrowserProfileBifrostProxySync(
  cdpPortInput: number,
  configInput: ProfileBifrostProxyConfig | null,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): ConfiguredAgentBrowserBifrostUpdate {
  const configured = findConfiguredAgentBrowserProfileByPortSync(cdpPortInput, env, homeDir);
  if (!configured) {
    throw codedError(
      "GATEWAY_PROFILE_NOT_CONFIGURED",
      `ProfilePilot 没有找到绑定到端口 ${cdpPortInput} 的 Profile`
    );
  }

  const parsed = JSON.parse(readFileSync(configured.registryPath, "utf8")) as Registry;
  const profile = parsed.profiles?.find((candidate) => candidate.id === configured.profile.id);
  if (!profile) {
    throw codedError("GATEWAY_PROFILE_NOT_CONFIGURED", `Profile ${configured.profileName} 已不在注册表中`);
  }
  const config: ProfileBifrostProxyConfig | null = configInput
    ? {
        listenerPort: configInput.listenerPort,
        rules: [...configInput.rules],
        groupRules: [...configInput.groupRules],
        ...(configInput.disabledRules?.length ? { disabledRules: [...configInput.disabledRules] } : {}),
        ...(configInput.disabledGroupRules?.length
          ? { disabledGroupRules: [...configInput.disabledGroupRules] }
          : {})
      }
    : null;
  if (config) {
    const listenerOwner = parsed.profiles.find(
      (candidate) => candidate.id !== profile.id && candidate.bifrostProxy?.listenerPort === config.listenerPort
    );
    if (listenerOwner) {
      throw codedError(
        "BIFROST_PORT_IN_USE",
        `Bifrost 入口端口 ${config.listenerPort} 已绑定给 Profile“${listenerOwner.name}”`
      );
    }
    const cdpOwner = parsed.profiles.find((candidate) => candidate.fixedCdpPort === config.listenerPort);
    if (cdpOwner) {
      throw codedError(
        "BIFROST_PORT_IN_USE",
        `端口 ${config.listenerPort} 已作为 Profile“${cdpOwner.name}”的固定 CDP 端口`
      );
    }
  }

  const previous = profile.bifrostProxy
    ? {
        listenerPort: profile.bifrostProxy.listenerPort,
        rules: [...profile.bifrostProxy.rules],
        groupRules: [...profile.bifrostProxy.groupRules],
        ...(profile.bifrostProxy.disabledRules?.length
          ? { disabledRules: [...profile.bifrostProxy.disabledRules] }
          : {}),
        ...(profile.bifrostProxy.disabledGroupRules?.length
          ? { disabledGroupRules: [...profile.bifrostProxy.disabledGroupRules] }
          : {})
      }
    : null;
  profile.bifrostProxy = config;
  // 维持 bifrostProxy / upstreamProxy 互斥：CLI 配置 Bifrost 分流时清掉可能存在的直连上游。
  if (config) {
    profile.upstreamProxy = null;
  }
  writeJsonFileAtomicSync(configured.registryPath, parsed);
  return {
    profileId: configured.profile.id,
    profileName: configured.profileName,
    cdpPort: configured.cdpPort,
    registryPath: configured.registryPath,
    previous,
    current: config
  };
}

function readAgentBrowserProfileLeaseFileSync(filePath: string): AgentBrowserProfileLease | null {
  try {
    return normalizeLease(JSON.parse(readFileSync(filePath, "utf8")) as Partial<AgentBrowserProfileLease>);
  } catch {
    return null;
  }
}

function normalizeLease(input: Partial<AgentBrowserProfileLease>): AgentBrowserProfileLease | null {
  const cdpPort = normalizePort(Number(input.cdpPort));
  const session = safeSessionName(input.session);
  const holderPid = normalizePid(Number(input.holderPid));
  const profileId = nonEmptyString(input.profileId);
  const profileName = nonEmptyString(input.profileName);
  const acquiredAt = nonEmptyString(input.acquiredAt);
  const updatedAt = nonEmptyString(input.updatedAt);
  const expiresAt = nonEmptyString(input.expiresAt);
  if (input.version !== LEASE_VERSION || !cdpPort || !session || !holderPid || !profileId || !profileName || !acquiredAt || !updatedAt || !expiresAt) {
    return null;
  }
  const lease: AgentBrowserProfileLease = {
    version: LEASE_VERSION,
    cdpPort,
    profileId,
    profileName,
    session,
    holderPid,
    acquiredAt,
    updatedAt,
    expiresAt
  };
  const daemonPid = normalizePid(Number(input.daemonPid));
  if (daemonPid) lease.daemonPid = daemonPid;
  const targetId = nonEmptyString(input.targetId);
  if (targetId) lease.targetId = targetId;
  if (input.exclusive === true) lease.exclusive = true;
  if (input.sharedSessions && typeof input.sharedSessions === "object" && !Array.isArray(input.sharedSessions)) {
    const shared: Record<string, AgentBrowserSharedSessionLease> = {};
    for (const [key, rawEntry] of Object.entries(input.sharedSessions)) {
      const entry = rawEntry as Partial<AgentBrowserSharedSessionLease> | undefined;
      const memberSession = safeSessionName(entry?.session || key);
      const memberHolderPid = normalizePid(Number(entry?.holderPid));
      const memberAcquiredAt = nonEmptyString(entry?.acquiredAt);
      const memberUpdatedAt = nonEmptyString(entry?.updatedAt);
      const memberExpiresAt = nonEmptyString(entry?.expiresAt);
      if (!memberSession || !memberHolderPid || !memberAcquiredAt || !memberUpdatedAt || !memberExpiresAt) continue;
      const normalizedEntry: AgentBrowserSharedSessionLease = {
        session: memberSession,
        holderPid: memberHolderPid,
        acquiredAt: memberAcquiredAt,
        updatedAt: memberUpdatedAt,
        expiresAt: memberExpiresAt
      };
      const memberDaemonPid = normalizePid(Number(entry?.daemonPid));
      if (memberDaemonPid) normalizedEntry.daemonPid = memberDaemonPid;
      const memberTargetId = nonEmptyString(entry?.targetId);
      if (memberTargetId) normalizedEntry.targetId = memberTargetId;
      const memberAgent = nonEmptyString(entry?.agent);
      if (memberAgent) normalizedEntry.agent = memberAgent;
      const memberProject = nonEmptyString(entry?.project);
      if (memberProject) normalizedEntry.project = memberProject;
      const memberBranch = nonEmptyString(entry?.branch);
      if (memberBranch) normalizedEntry.branch = memberBranch;
      const memberCommand = nonEmptyString(entry?.command);
      if (memberCommand) normalizedEntry.command = memberCommand;
      shared[memberSession] = normalizedEntry;
    }
    if (Object.keys(shared).length > 0) {
      lease.sharedSessions = shared;
    }
  }
  if (input.delegatedToUser === true) lease.delegatedToUser = true;
  const agent = nonEmptyString(input.agent);
  if (agent) lease.agent = agent;
  const project = nonEmptyString(input.project);
  if (project) lease.project = project;
  const branch = nonEmptyString(input.branch);
  if (branch) lease.branch = branch;
  const command = nonEmptyString(input.command);
  if (command) lease.command = command;
  return lease;
}

export interface LeaseMutexOwner {
  pid: number;
  nonce: string;
  createdAt: number;
}

export interface LeaseMutexOptions {
  staleMs?: number;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  createNonce?: () => string;
}

export function withLeaseMutexSync<T>(
  homeDir: string,
  cdpPort: number,
  action: () => T,
  options: LeaseMutexOptions = {}
): T {
  const dir = agentBrowserProfileLeaseDir(homeDir);
  const lockPath = path.join(dir, `cdp-${cdpPort}.lock`);
  const staleMs = options.staleMs ?? MUTEX_STALE_MS;
  const waitMs = options.waitMs ?? MUTEX_WAIT_MS;
  const pollMs = options.pollMs ?? MUTEX_POLL_MS;
  const now = options.now ?? Date.now;
  const isPidAlive = options.isPidAlive ?? isProcessAlive;
  const nonce = options.createNonce ? options.createNonce() : randomUUID();
  mkdirSync(dir, { recursive: true });
  const deadline = now() + waitMs;
  let ownerWritten = false;
  while (true) {
    try {
      mkdirSync(lockPath);
      try {
        writeLeaseMutexOwnerSync(lockPath, { pid: process.pid, nonce, createdAt: now() });
        ownerWritten = true;
      } catch (writeError) {
        // Only remove the lock dir if it is still empty; never recursively delete another owner's dir.
        try { rmdirSync(lockPath); } catch { /* ignore */ }
        throw writeError;
      }
      break;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
      if (tryReclaimStaleMutexSync(lockPath, staleMs, now, isPidAlive)) {
        continue;
      }
      if (now() >= deadline) {
        throw new Error(`Profile lease mutex timeout for CDP ${cdpPort}`);
      }
      sleepSync(pollMs);
    }
  }
  try {
    return action();
  } finally {
    if (ownerWritten) {
      releaseLeaseMutexSync(lockPath, process.pid, nonce);
    }
  }
}

function writeLeaseMutexOwnerSync(lockPath: string, owner: LeaseMutexOwner): void {
  const ownerPath = path.join(lockPath, MUTEX_OWNER_FILE);
  const tempPath = path.join(lockPath, `owner.${owner.nonce}.tmp`);
  try {
    writeFileSync(tempPath, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
    renameSync(tempPath, ownerPath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

export function readLeaseMutexOwnerSync(lockPath: string): LeaseMutexOwner | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(lockPath, MUTEX_OWNER_FILE), "utf8")) as Partial<LeaseMutexOwner>;
    const pid = normalizePid(parsed.pid);
    const nonce = nonEmptyString(parsed.nonce);
    const createdAt = typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt) ? parsed.createdAt : undefined;
    if (!pid || !nonce || createdAt === undefined) {
      return null;
    }
    return { pid, nonce, createdAt };
  } catch {
    return null;
  }
}

function inspectMutexStaleness(
  lockPath: string,
  staleMs: number,
  now: () => number,
  isPidAlive: (pid: number) => boolean
): { stale: false } | { stale: true; expectedNonce: string | null } {
  const owner = readLeaseMutexOwnerSync(lockPath);
  if (owner) {
    // Never reclaim a lock whose holder process is still alive (even after staleMs).
    if (isPidAlive(owner.pid)) {
      return { stale: false };
    }
    return { stale: true, expectedNonce: owner.nonce };
  }
  // Missing or corrupt owner metadata (legacy lock or crash between mkdir and owner write):
  // wait for staleMs so we never race with a fresh holder currently writing owner.json.
  try {
    if (now() - statSync(lockPath).mtimeMs >= staleMs) {
      return { stale: true, expectedNonce: null };
    }
  } catch {
    return { stale: false };
  }
  return { stale: false };
}

function acquireReclaimClaimSync(claimPath: string, staleMs: number, now: () => number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(claimPath, `${process.pid}:${now()}\n`, { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if (errorCode(error) !== "EEXIST" || attempt > 0) {
        return false;
      }
      try {
        if (now() - statSync(claimPath).mtimeMs < staleMs) {
          return false;
        }
        rmSync(claimPath, { force: true });
      } catch {
        return false;
      }
    }
  }
  return false;
}

function tryReclaimStaleMutexSync(
  lockPath: string,
  staleMs: number,
  now: () => number,
  isPidAlive: (pid: number) => boolean
): boolean {
  const verdict = inspectMutexStaleness(lockPath, staleMs, now, isPidAlive);
  if (!verdict.stale) {
    return false;
  }
  const claimPath = path.join(lockPath, MUTEX_RECLAIM_FILE);
  if (!acquireReclaimClaimSync(claimPath, staleMs, now)) {
    return false;
  }
  // Re-verify after claiming so a newly created live lock is never renamed away.
  const currentOwner = readLeaseMutexOwnerSync(lockPath);
  const stillMatches = verdict.expectedNonce !== null
    ? currentOwner?.nonce === verdict.expectedNonce && !isPidAlive(currentOwner.pid)
    : currentOwner === null;
  if (!stillMatches) {
    rmSync(claimPath, { force: true });
    return false;
  }
  const stalePath = `${lockPath}.stale-${process.pid}-${now()}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lockPath, stalePath);
    rmSync(stalePath, { recursive: true, force: true });
    return true;
  } catch {
    rmSync(claimPath, { force: true });
    return false;
  }
}

export function releaseLeaseMutexSync(lockPath: string, expectedPid: number, expectedNonce: string): boolean {
  const owner = readLeaseMutexOwnerSync(lockPath);
  if (!owner || owner.pid !== expectedPid || owner.nonce !== expectedNonce) {
    return false;
  }
  const releasingPath = `${lockPath}.release-${expectedPid}-${expectedNonce}`;
  try {
    renameSync(lockPath, releasingPath);
    rmSync(releasingPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    // Windows fallback when a concurrent reader briefly holds a handle inside lockPath:
    // re-verify ownership immediately before deleting.
    const confirmed = readLeaseMutexOwnerSync(lockPath);
    if (!confirmed || confirmed.pid !== expectedPid || confirmed.nonce !== expectedNonce) {
      return false;
    }
    try {
      rmSync(lockPath, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
}

function writeJsonFileAtomicSync(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tempPath, filePath);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function codedError(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function profileRegistryCandidates(env: NodeJS.ProcessEnv, homeDir: string): string[] {
  const roots: string[] = [];
  if (nonEmptyString(env.CPM_DATA_DIR)) {
    roots.push(env.CPM_DATA_DIR as string);
  }
  if (process.platform === "darwin") {
    roots.push(
      path.join(homeDir, "Library", "Application Support", "Codex Chrome Profile Manager"),
      path.join(homeDir, "Library", "Application Support", "ProfilePilot")
    );
  } else if (process.platform === "win32") {
    const appData = env.APPDATA || homeDir;
    roots.push(path.join(appData, "Codex Chrome Profile Manager"), path.join(appData, "ProfilePilot"));
  } else {
    const config = env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
    roots.push(path.join(config, "codex-chrome-profile-manager"), path.join(config, "profilepilot"));
  }
  return [...new Set(roots)].map((root) => path.join(root, "profiles.json"));
}

function normalizeRuntimeProfiles(input: unknown[]): AgentBrowserRuntimeProfile[] {
  const profiles: AgentBrowserRuntimeProfile[] = [];
  const seenPorts = new Set<number>();
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const candidate = item as Partial<AgentBrowserRuntimeProfile>;
    const profileId = nonEmptyString(candidate.profileId);
    const profileName = nonEmptyString(candidate.profileName);
    const cdpPort = normalizePort(Number(candidate.cdpPort));
    if (!profileId || !profileName || !cdpPort || seenPorts.has(cdpPort)) {
      continue;
    }
    seenPorts.add(cdpPort);
    const profile: AgentBrowserRuntimeProfile = {
      profileId,
      profileName,
      cdpPort,
      // 兼容升级前没有 running 字段的短时快照：旧快照只包含运行中 Profile。
      running: candidate.running !== false
    };
    const source = nonEmptyString(candidate.source);
    if (source) profile.source = source;
    const clonedFromProfileId = nonEmptyString(candidate.clonedFromProfileId);
    if (clonedFromProfileId) profile.clonedFromProfileId = clonedFromProfileId;
    const projectTag = nonEmptyString(candidate.projectTag);
    if (projectTag) profile.projectTag = projectTag;
    if (candidate.agentAccessDisabled === true) profile.agentAccessDisabled = true;
    const lastLaunchedAt = nonEmptyString(candidate.lastLaunchedAt);
    if (lastLaunchedAt) profile.lastLaunchedAt = lastLaunchedAt;
    profiles.push(profile);
  }
  return profiles.sort((a, b) => a.cdpPort - b.cdpPort);
}

function agentBrowserSessionActivityPaths(homeDir: string, session: string): string[] {
  return [
    path.join(homeDir, ".profilepilot", "agent-sessions", `${session}.json`),
    path.join(homeDir, ".agent-browser", `${session}.profilepilot-session.json`)
  ];
}

function readPidFileSync(filePath: string): number | undefined {
  try {
    return normalizePid(Number(readFileSync(filePath, "utf8").trim()));
  } catch {
    return undefined;
  }
}

function isAgentBrowserProcess(pid: number): boolean {
  if (!isRecordedPidAlive(pid)) return false;
  try {
    const entry = driverProcessSnapshot(pid).find(p => p.pid === pid);
    return !!entry && isDriverProcess(entry);
  } catch {
    return false;
  }
}

function waitUntilProcessGoneSync(pid: number, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    sleepSync(25);
  }
  return !isProcessAlive(pid);
}

export function isProcessAlive(pid: number): boolean {
  if (!normalizePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    return code === "EPERM" || code === "EACCES";
  }
}

export function isStaleMutex(
  lockPath: string,
  options: { staleMs?: number; now?: () => number; isPidAlive?: (pid: number) => boolean } = {}
): boolean {
  return inspectMutexStaleness(
    lockPath,
    options.staleMs ?? MUTEX_STALE_MS,
    options.now ?? Date.now,
    options.isPidAlive ?? isProcessAlive
  ).stale;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function normalizePort(value: number): number | undefined {
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
}

function normalizePid(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function safeSessionName(value: string | undefined): string | undefined {
  const trimmed = nonEmptyString(value);
  return trimmed && SAFE_SESSION_RE.test(trimmed) ? trimmed : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function inferAgentFromSession(session: string): string | undefined {
  if (session.startsWith("cc-")) return "Claude Code";
  if (session.startsWith("cx-")) return "Codex";
  return undefined;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}
