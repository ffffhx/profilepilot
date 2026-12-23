const assert = require("node:assert/strict");
const test = require("node:test");

const { executeProfilePilotManagementCommand } = require("../dist/main/profilepilot-management-server.js");
const { parseProfilePilotCliArgs } = require("../dist/main/profilepilot-cli.js");
const { profilePilotManagementCommandTimeoutMs } = require("../dist/main/profilepilot-management-protocol.js");

function fakeProfile(input) {
  return {
    running: false,
    cdpPort: null,
    fixedCdpPort: null,
    bifrostProxy: null,
    upstreamProxy: null,
    directConnection: false,
    projectTag: null,
    agentAccessDisabled: false,
    agentBrowserOccupancy: null,
    createdAt: "2026-12-23T00:00:00.000Z",
    lastLaunchedAt: null,
    ...input
  };
}

function fakeManager(overrides = {}) {
  const profiles = [
    fakeProfile({ id: "native:Profile 1", name: "日常", source: "native", dirName: "Profile 1", running: true }),
    fakeProfile({ id: "isolated:copy", name: "副本", source: "isolated", dirName: "copy", ...overrides })
  ];
  const calls = [];
  return {
    calls,
    async getState() { return { profiles }; },
    async syncAccount(request) {
      calls.push(request);
      return {
        sourceProfileId: request.sourceProfileId,
        targetProfileId: request.targetProfileId,
        copiedItems: [{ label: "Local Storage", relativePath: "Local Storage" }, { label: "协议级 Cookies 同步", relativePath: "Protocol / chrome.cookies" }],
        skippedItems: [{ label: "书签", relativePath: "Bookmarks", reason: "已一致，本次无需同步" }],
        launchedTarget: false,
        restoredTargetTabs: 0,
        state: { profiles }
      };
    }
  };
}

test("profile sync parses explicit --from and --to and rejects anything else", () => {
  assert.deepEqual(parseProfilePilotCliArgs(["browser", "profile", "sync", "--from", "native:Profile 1", "--to", "isolated:copy", "--json"]), {
    json: true,
    command: { action: "profile.sync", source: "native:Profile 1", target: "isolated:copy" }
  });
  assert.deepEqual(parseProfilePilotCliArgs(["profile", "sync", "--to=副本", "--from=日常"]).command, {
    action: "profile.sync", source: "日常", target: "副本"
  });
  assert.throws(() => parseProfilePilotCliArgs(["profile", "sync", "--from", "日常"]), /sync 用法/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "sync", "日常", "副本"]), /sync 用法/);
  assert.throws(() => parseProfilePilotCliArgs(["profile", "sync", "--from", "a", "--from", "b", "--to", "c"]), /sync 用法/);
});

test("profile sync copies from a system Profile into a stopped isolated Profile", async () => {
  const manager = fakeManager();
  let mutations = 0;
  const data = await executeProfilePilotManagementCommand(
    { action: "profile.sync", source: "日常", target: "副本" },
    { profileManager: manager, onMutation: () => { mutations += 1; } }
  );
  assert.deepEqual(manager.calls, [{ sourceProfileId: "native:Profile 1", targetProfileId: "isolated:copy", launchTarget: false, onlyChanged: true }]);
  assert.equal(data.changed, true);
  assert.equal(data.source.id, "native:Profile 1");
  assert.equal(data.profile.id, "isolated:copy");
  assert.deepEqual(data.copied.map(item => item.label), ["Local Storage", "协议级 Cookies 同步"]);
  assert.deepEqual(data.skipped, [{ label: "书签", path: "Bookmarks", reason: "已一致，本次无需同步" }]);
  assert.equal(mutations, 1);
});

test("profile sync never accepts a system Profile, a running Profile or the source itself as target", async () => {
  const manager = fakeManager();
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "isolated:copy", target: "native:Profile 1" }, { profileManager: manager }),
    { code: "PROFILE_SYNC_TARGET_NOT_ISOLATED" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "isolated:copy", target: "isolated:copy" }, { profileManager: manager }),
    { code: "INVALID_ACCOUNT_SYNC_PROFILES" }
  );
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "日常", target: "不存在" }, { profileManager: manager }),
    { code: "PROFILE_NOT_FOUND" }
  );
  const running = fakeManager({ running: true, cdpPort: 9223 });
  await assert.rejects(
    () => executeProfilePilotManagementCommand({ action: "profile.sync", source: "日常", target: "副本" }, { profileManager: running }),
    { code: "PROFILE_SYNC_TARGET_RUNNING" }
  );
  assert.deepEqual(manager.calls, []);
  assert.deepEqual(running.calls, []);
});

test("profile sync gets a long management timeout because it copies browser storage", () => {
  assert.ok(profilePilotManagementCommandTimeoutMs({ action: "profile.sync", source: "a", target: "b" }) >= 600_000);
});
