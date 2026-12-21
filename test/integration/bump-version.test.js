const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { bumpVersion, nextVersion } = require("../../scripts/bump-version");
const { checkManifest } = require("../../scripts/check-manifest");
const { checkReleaseVersion } = require("../../scripts/check-release-version");

function project(t, version = "1.2.3") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bump-version-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, value) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value, null, 2) + "\n");
  write("manifest.json", { id: "example", name: "Example", version, minAppVersion: "1.11.4",
    description: "Example plugin.", author: "Me", isDesktopOnly: true });
  write("package.json", { name: "example", version, private: true });
  write("package-lock.json", { name: "example", version, lockfileVersion: 3, packages: { "": { name: "example", version } } });
  write("versions.json", { [version]: "1.11.4" });
  return dir;
}

test("bumps compute the next version from the manifest", () => {
  assert.equal(nextVersion("1.2.3", "patch"), "1.2.4");
  assert.equal(nextVersion("1.2.3", "minor"), "1.3.0");
  assert.equal(nextVersion("1.2.3", "major"), "2.0.0");
  assert.equal(nextVersion("1.2.3", "none"), "1.2.3");
  assert.equal(nextVersion("1.2.3", "4.5.6"), "4.5.6");
  assert.throws(() => nextVersion("1.2.3", "v1.2.4"), /Unknown bump/);
  assert.throws(() => nextVersion("1.2", "patch"), /must be x\.y\.z/);
});

test("a bump updates every file that must agree and keeps the release checks passing", t => {
  const dir = project(t);
  assert.equal(bumpVersion("minor", dir), "1.3.0");
  const read = file => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  assert.equal(read("manifest.json").version, "1.3.0");
  assert.equal(read("package.json").version, "1.3.0");
  assert.equal(read("package-lock.json").version, "1.3.0");
  assert.equal(read("package-lock.json").packages[""].version, "1.3.0");
  assert.deepEqual(read("versions.json"), { "1.2.3": "1.11.4", "1.3.0": "1.11.4" });
  assert.equal(checkReleaseVersion("1.3.0", dir, { bare: true }), "1.3.0");
  assert.deepEqual(checkManifest(dir), []);
  assert.ok(fs.readFileSync(path.join(dir, "manifest.json"), "utf8").endsWith("}\n"));
});

test("'none' keeps the version and repairs a missing versions.json entry", t => {
  const dir = project(t);
  fs.writeFileSync(path.join(dir, "versions.json"), "{}\n");
  assert.equal(bumpVersion("none", dir), "1.2.3");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "versions.json"), "utf8")), { "1.2.3": "1.11.4" });
});
