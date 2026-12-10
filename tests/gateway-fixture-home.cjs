const { mkdtempSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach } = require("node:test");

const inheritedHome = process.env.PROFILEPILOT_HOME;
afterEach(() => {
  if (inheritedHome === undefined) delete process.env.PROFILEPILOT_HOME;
  else process.env.PROFILEPILOT_HOME = inheritedHome;
});

// The environment override also follows detached daemon and wrapper children.
exports.gatewayFixtureHome = prefix => {
  const home = mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), prefix));
  process.env.PROFILEPILOT_HOME = home;
  return home;
};
