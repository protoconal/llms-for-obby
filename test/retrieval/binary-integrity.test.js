const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sha256, verifyBinary } = require("../../src/retrieval/binary-integrity");
const { SQLiteServer } = require("../../src/retrieval/sqliteserver");
const { writeChecksums, binaryFiles } = require("../../scripts/write-bin-checksums");
const { checkReleaseVersion } = require("../../scripts/check-release-version");

function pluginFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-integrity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "sqlite3"), "binary");
  return dir;
}

test("binaries are verified against the checksum manifest", t => {
  const dir = pluginFolder(t);
  const file = path.join(dir, "bin", "sqlite3");
  assert.equal(verifyBinary(dir, file, { expectedManifestHash: null }), "unverified");
  assert.equal(verifyBinary(dir, path.join(os.tmpdir(), "elsewhere"), { expectedManifestHash: null }), "outside");

  const manifestHash = writeChecksums(dir);
  assert.equal(verifyBinary(dir, file, { expectedManifestHash: manifestHash }), "verified");

  fs.writeFileSync(file, "tampered");
  assert.throws(() => verifyBinary(dir, file, { expectedManifestHash: manifestHash }), /failed its SHA-256 integrity check/);
});

test("a release build rejects a missing, replaced or incomplete manifest", t => {
  const dir = pluginFolder(t);
  const file = path.join(dir, "bin", "sqlite3");
  assert.throws(() => verifyBinary(dir, file, { expectedManifestHash: "0".repeat(64) }), /missing from the plugin folder/);

  const manifestHash = writeChecksums(dir);
  // An attacker who plants a binary and a matching manifest still cannot match the hash embedded in main.js.
  fs.writeFileSync(file, "planted");
  fs.writeFileSync(path.join(dir, "bin-checksums.json"), JSON.stringify({ files: { "bin/sqlite3": sha256("planted") } }));
  assert.throws(() => verifyBinary(dir, file, { expectedManifestHash: manifestHash }), /does not match this plugin build/);

  const other = path.join(dir, "bin", "other");
  fs.writeFileSync(other, "x");
  assert.throws(() => verifyBinary(dir, other, { expectedManifestHash: null }), /is not listed/);
});

test("an npm-installed extension is accepted without a manifest entry, but a listed one must still match", t => {
  const dir = pluginFolder(t);
  const vec = path.join(dir, "node_modules", "sqlite-vec-linux-x64", "vec0.so");
  fs.mkdirSync(path.dirname(vec), { recursive: true });
  fs.writeFileSync(vec, "extension");
  const release = { expectedManifestHash: "0".repeat(64), optional: true };
  // A release build with no manifest at all (manual `npm ci` install) still loads the user's own extension.
  assert.equal(verifyBinary(dir, vec, release), "unverified");
  assert.throws(() => verifyBinary(dir, vec, { expectedManifestHash: "0".repeat(64) }), /missing from the plugin folder/);

  // A manifest that is not this build's is still rejected, and a listed file must match its hash.
  const manifestHash = writeChecksums(dir);
  assert.throws(() => verifyBinary(dir, vec, release), /does not match this plugin build/);
  assert.equal(verifyBinary(dir, vec, { expectedManifestHash: manifestHash, optional: true }), "verified");
  fs.writeFileSync(vec, "tampered");
  assert.throws(() => verifyBinary(dir, vec, { expectedManifestHash: manifestHash, optional: true }), /failed its SHA-256 integrity check/);

  // A manifest from the add-on zip lists only bin/, so the npm file is simply not covered.
  fs.writeFileSync(path.join(dir, "bin-checksums.json"), JSON.stringify({ files: { "bin/sqlite3": sha256("binary") } }));
  const zipOnly = sha256(fs.readFileSync(path.join(dir, "bin-checksums.json")));
  assert.equal(verifyBinary(dir, vec, { expectedManifestHash: zipOnly, optional: true }), "unverified");
  assert.throws(() => verifyBinary(dir, vec, { expectedManifestHash: zipOnly }), /is not listed/);
});

test("the checksum script covers bin/ and the platform sqlite-vec extension", t => {
  const dir = pluginFolder(t);
  const vec = path.join(dir, "node_modules", "sqlite-vec-linux-x64");
  fs.mkdirSync(vec, { recursive: true });
  fs.writeFileSync(path.join(vec, "vec0.so"), "extension");
  fs.writeFileSync(path.join(vec, "package.json"), "{}");
  assert.deepEqual(binaryFiles(dir), ["bin/sqlite3", "node_modules/sqlite-vec-linux-x64/vec0.so"]);
  const manifest = writeChecksums(dir);
  assert.equal(manifest, sha256(fs.readFileSync(path.join(dir, "bin-checksums.json"))));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "bin-checksums.json"), "utf8")).files["bin/sqlite3"], sha256("binary"));
});

test("the release version check requires the tag, manifest, package and lock file to agree", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-version-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, version) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ version }));
  write("manifest.json", "1.2.3");
  write("package.json", "1.2.3");
  write("package-lock.json", "1.2.3");
  assert.equal(checkReleaseVersion("v1.2.3", dir), "1.2.3");
  assert.throws(() => checkReleaseVersion("v1.2.4", dir), /manifest\.json is 1\.2\.3, but the tag is v1\.2\.4/);
  assert.throws(() => checkReleaseVersion("1.2.3", dir), /must look like v1\.2\.3/);
  write("package-lock.json", "1.2.0");
  assert.throws(() => checkReleaseVersion("v1.2.3", dir), /package-lock\.json is 1\.2\.0/);
});

test("sqlite3 receives extension paths containing quotes and backslashes unchanged", async t => {
  const extension = path.join(os.tmpdir(), 'quote"and\\slash ext');
  const server = new SQLiteServer({ cli: "sqlite3", extension, databasePath: ":memory:" });
  t.after(() => server.stop());
  await assert.rejects(server.run("SELECT 1;"), error => error.message.includes(`${extension}.`) || error.message.includes(extension));
  const bad = new SQLiteServer({ cli: "sqlite3", extension: "/tmp/line\nbreak", databasePath: ":memory:" });
  await assert.rejects(bad.run("SELECT 1;"), /Invalid SQLite extension path/);
});
