const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MANIFEST_NAME, SIGNATURE_NAME, sha256, verifyBinary } = require("../../src/retrieval/binary-integrity");
const { SQLiteServer } = require("../../src/retrieval/sqliteserver");
const { binaryFiles, signChecksums, writeChecksums } = require("../../scripts/write-bin-checksums");
const { generateAddonKey } = require("../../scripts/generate-addon-key");
const { checkReleaseVersion } = require("../../scripts/check-release-version");
const { signedAddon, signingKey } = require("../../test-support/addon-signing");

function pluginFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-integrity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "sqlite3"), "binary");
  return dir;
}

test("binaries are verified against the signed checksum manifest", t => {
  const dir = pluginFolder(t);
  const file = path.join(dir, "bin", "sqlite3");
  const key = signingKey();
  // No manifest (a build from source or a manual install): nothing to trust, and nothing to reject.
  assert.equal(verifyBinary(dir, file, { publicKey: key.publicKey }), "unverified");
  assert.equal(verifyBinary(dir, path.join(os.tmpdir(), "elsewhere"), { publicKey: key.publicKey }), "outside");

  signedAddon(dir, key);
  assert.equal(verifyBinary(dir, file, { publicKey: key.publicKey }), "verified");

  fs.writeFileSync(file, "tampered");
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /failed its SHA-256 integrity check/);
});

test("a cached verification does not survive a same-size swap with the old mtime restored", t => {
  const dir = pluginFolder(t);
  const file = path.join(dir, "bin", "sqlite3");
  const key = signingKey();
  signedAddon(dir, key);
  // A whole-second mtime can be restored exactly, as an attacker would.
  fs.utimesSync(file, 1_000_000, 1_000_000);
  assert.equal(verifyBinary(dir, file, { publicKey: key.publicKey }), "verified");
  const before = fs.statSync(file);
  const started = Date.now();
  while (Date.now() - started < 20) { /* let the clock move so ctime differs */ }
  fs.writeFileSync(file, "BINARY");
  fs.utimesSync(file, 1_000_000, 1_000_000);
  const after = fs.statSync(file);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /failed its SHA-256 integrity check/);
});

test("a manifest that is unsigned, signed by another key, or edited is rejected", t => {
  const dir = pluginFolder(t);
  const file = path.join(dir, "bin", "sqlite3");
  const key = signingKey();
  writeChecksums(dir);
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /is not signed/);

  // An attacker who plants a binary and a matching manifest cannot sign it: the key is not theirs to use.
  fs.writeFileSync(file, "planted");
  signedAddon(dir, signingKey());
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /was not signed with this plugin's release key/);

  signedAddon(dir, key);
  assert.equal(verifyBinary(dir, file, { publicKey: key.publicKey }), "verified");
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), fs.readFileSync(path.join(dir, MANIFEST_NAME), "utf8").replace(/[0-9a-f]{64}/, "0".repeat(64)));
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /was not signed with this plugin's release key/);
  fs.writeFileSync(path.join(dir, SIGNATURE_NAME), "not base64 signature");
  assert.throws(() => verifyBinary(dir, file, { publicKey: key.publicKey }), /was not signed with this plugin's release key/);
});

test("with no release key configured a manifest cannot be trusted, so its binaries stay unverified", t => {
  const dir = pluginFolder(t);
  signedAddon(dir, signingKey());
  assert.equal(verifyBinary(dir, path.join(dir, "bin", "sqlite3"), { publicKey: null }), "unverified");
});

test("an unlisted binary is rejected", t => {
  const dir = pluginFolder(t);
  const key = signingKey();
  signedAddon(dir, key);
  const other = path.join(dir, "bin", "other");
  fs.writeFileSync(other, "x");
  assert.throws(() => verifyBinary(dir, other, { publicKey: key.publicKey }), /is not listed/);
});

test("an npm-installed extension is accepted without a manifest entry, but a listed one must still match", t => {
  const dir = pluginFolder(t);
  const key = signingKey();
  const vec = path.join(dir, "node_modules", "sqlite-vec-linux-x64", "vec0.so");
  fs.mkdirSync(path.dirname(vec), { recursive: true });
  fs.writeFileSync(vec, "extension");
  const options = { publicKey: key.publicKey, optional: true };
  // A manual `npm ci` install has no manifest at all, and the user's own extension still loads.
  assert.equal(verifyBinary(dir, vec, options), "unverified");

  signedAddon(dir, key);
  assert.equal(verifyBinary(dir, vec, options), "verified");
  fs.writeFileSync(vec, "tampered");
  assert.throws(() => verifyBinary(dir, vec, options), /failed its SHA-256 integrity check/);

  // A manifest from the add-on zip lists only bin/, so the npm file is simply not covered.
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), JSON.stringify({ files: { "bin/sqlite3": sha256("binary") } }));
  assert.throws(() => verifyBinary(dir, vec, options), /was not signed/);
  signChecksums(dir, key.privateKey);
  assert.equal(verifyBinary(dir, vec, options), "unverified");
});

test("the checksum script covers bin/ and the platform sqlite-vec extension", t => {
  const dir = pluginFolder(t);
  const vec = path.join(dir, "node_modules", "sqlite-vec-linux-x64");
  fs.mkdirSync(vec, { recursive: true });
  fs.writeFileSync(path.join(vec, "vec0.so"), "extension");
  fs.writeFileSync(path.join(vec, "package.json"), "{}");
  assert.deepEqual(binaryFiles(dir), ["bin/sqlite3", "node_modules/sqlite-vec-linux-x64/vec0.so"]);
  const manifest = writeChecksums(dir);
  assert.equal(manifest, sha256(fs.readFileSync(path.join(dir, MANIFEST_NAME))));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), "utf8")).files["bin/sqlite3"], sha256("binary"));
});

test("the key generator writes the public key into source and refuses to replace it without --force", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-keygen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "addon-public-key.js");
  fs.writeFileSync(file, "module.exports = { key: null };\n");
  const first = generateAddonKey({ file });
  assert.equal(require(file).key, first.publicKey);
  assert.throws(() => generateAddonKey({ file }), /already set/);
  const second = generateAddonKey({ file, force: true });
  assert.notEqual(second.publicKey, first.publicKey);

  // The private key it prints signs manifests that the committed public key then verifies.
  const folder = pluginFolder(t);
  signedAddon(folder, second);
  assert.equal(verifyBinary(folder, path.join(folder, "bin", "sqlite3"), { publicKey: second.publicKey }), "verified");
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
