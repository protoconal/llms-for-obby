const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { zipSync } = require("fflate");
const { verifyRelease } = require("../../scripts/verify-release");
const { addonAssetName, loadableExtension } = require("../../src/retrieval/addon-release");
const { signedAddon, signingKey } = require("../../test-support/addon-signing");

const root = path.join(__dirname, "../..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const binDir = process.env.SQLITE_TEST_BIN_DIR;
const executable = process.platform === "win32" ? "sqlite3.exe" : "sqlite3";
const sqlite = binDir ? path.join(binDir, executable) :
  spawnSync(process.platform === "win32" ? "where" : "which", ["sqlite3"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0].trim();
const options = { skip: !sqlite && "sqlite3 is not installed" };

let work;
let fixture;

// A release as the workflow would publish it, except that main.js is built with a throwaway public key (the real
// private key is a repository secret), so the add-on signed below verifies against the key inside that main.js.
function buildFixture() {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "verify-release-test-"));
  const key = signingKey();
  const build = path.join(work, "build");
  fs.mkdirSync(build);
  fs.cpSync(path.join(root, "src"), path.join(build, "src"), { recursive: true });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(build, "node_modules"), "junction");
  fs.copyFileSync(path.join(root, "esbuild.config.mjs"), path.join(build, "esbuild.config.mjs"));
  fs.writeFileSync(path.join(build, "src", "retrieval", "addon-public-key.js"), `module.exports = { key: ${JSON.stringify(key.publicKey)} };\n`);
  const built = spawnSync(process.execPath, ["esbuild.config.mjs"], { cwd: build, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);

  const payload = path.join(work, "payload");
  fs.mkdirSync(path.join(payload, "bin"), { recursive: true });
  const extensionName = loadableExtension();
  const extension = binDir ? path.join(binDir, extensionName) : require("sqlite-vec").getLoadablePath();
  fs.copyFileSync(sqlite, path.join(payload, "bin", executable));
  fs.copyFileSync(extension, path.join(payload, "bin", extensionName));
  signedAddon(payload, key);

  const assets = path.join(work, "assets");
  fs.mkdirSync(assets);
  fs.copyFileSync(path.join(build, "main.js"), path.join(assets, "main.js"));
  fs.copyFileSync(path.join(root, "manifest.json"), path.join(assets, "manifest.json"));
  fs.copyFileSync(path.join(root, "styles.css"), path.join(assets, "styles.css"));
  return { assets, payload, key };
}

function zipAddon(payload, assets, transform = (_name, bytes) => bytes) {
  const entries = {};
  for (const name of ["main.js", "manifest.json", "styles.css"]) entries[`${manifest.id}/${name}`] = fs.readFileSync(path.join(assets, name));
  for (const [dirent, base] of [["bin", "bin"], [".", ""]]) {
    for (const file of fs.readdirSync(path.join(payload, dirent), { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const relative = base ? `${base}/${file.name}` : file.name;
      entries[`${manifest.id}/${relative}`] = transform(relative, fs.readFileSync(path.join(payload, relative)));
    }
  }
  const zip = Buffer.from(zipSync(entries));
  fs.writeFileSync(path.join(assets, addonAssetName()), zip);
}

function writeSums(assets) {
  const names = fs.readdirSync(assets).filter(name => name !== "SHA256SUMS").sort();
  fs.writeFileSync(path.join(assets, "SHA256SUMS"), names.map(name => `${sha256(fs.readFileSync(path.join(assets, name)))}  ${name}`).join("\n") + "\n");
}

function copyAssets(name) {
  const target = path.join(work, name);
  fs.cpSync(fixture.assets, target, { recursive: true });
  return target;
}

test.before(() => {
  if (!sqlite) return;
  fixture = buildFixture();
  zipAddon(fixture.payload, fixture.assets);
  writeSums(fixture.assets);
});
test.after(() => { if (work) fs.rmSync(work, { recursive: true, force: true }); });

test("a good release installs, loads, and runs its SQLite add-on", options, async () => {
  const { ok, results } = await verifyRelease({ tag: manifest.version, dir: fixture.assets, requireAddon: true });
  assert.deepEqual(results.filter(result => !result.ok), []);
  assert.equal(ok, true);
  assert.deepEqual(results.map(result => result.name.split(" ")[0]), ["assets", "install", "the", "the"]);
  assert.match(results.at(-1).detail, /signature verified/);
});

test("a changed asset fails the SHA256SUMS check", options, async () => {
  const dir = copyAssets("tampered-asset");
  fs.appendFileSync(path.join(dir, "styles.css"), "/* changed after the checksums were written */");
  const { ok, results } = await verifyRelease({ tag: manifest.version, dir });
  assert.equal(ok, false);
  assert.match(results.find(result => !result.ok).detail, /styles\.css does not match SHA256SUMS/);
});

test("a tag that disagrees with the manifest fails the install step", options, async () => {
  const { ok, results } = await verifyRelease({ tag: "9.9.9", dir: fixture.assets });
  assert.equal(ok, false);
  assert.match(results.find(result => !result.ok).detail, /does not match the tag 9\.9\.9/);
});

test("an add-on binary changed after signing is refused by the released plugin", options, async () => {
  const dir = copyAssets("tampered-addon");
  zipAddon(fixture.payload, dir, (relative, bytes) => relative.startsWith("bin/sqlite3") ? Buffer.concat([bytes, Buffer.from("planted")]) : bytes);
  writeSums(dir);
  const { ok, results } = await verifyRelease({ tag: manifest.version, dir });
  assert.equal(ok, false);
  const failure = results.find(result => !result.ok);
  assert.match(failure.name, /add-on installs and runs SQLite/);
  assert.match(failure.detail, /failed its SHA-256 integrity check/);
});

test("an add-on signed with another key is refused", options, async () => {
  const dir = copyAssets("foreign-signature");
  const forged = path.join(work, "forged-payload");
  fs.cpSync(fixture.payload, forged, { recursive: true });
  signedAddon(forged, signingKey());
  zipAddon(forged, dir);
  writeSums(dir);
  const { ok, results } = await verifyRelease({ tag: manifest.version, dir });
  assert.equal(ok, false);
  assert.match(results.find(result => !result.ok).detail, /was not signed with this plugin's release key/);
});

test("--require-addon fails when the platform add-on is missing", options, async () => {
  const dir = copyAssets("no-addon");
  fs.rmSync(path.join(dir, addonAssetName()));
  writeSums(dir);
  assert.equal((await verifyRelease({ tag: manifest.version, dir })).ok, true);
  const strict = await verifyRelease({ tag: manifest.version, dir, requireAddon: true });
  assert.equal(strict.ok, false);
  assert.match(strict.results.find(result => !result.ok).name, /add-on is present/);
});
