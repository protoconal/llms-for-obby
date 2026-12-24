const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { unzipSync } = require("fflate");
const { checkManifest } = require("../../scripts/check-manifest");
const { checkReleaseVersion } = require("../../scripts/check-release-version");
const { PLATFORMS, packageRelease } = require("../../scripts/package-release");
const { signatureMatches } = require("../../src/retrieval/binary-integrity");
const { signedAddon, signingKey } = require("../../test-support/addon-signing");
const { addonAssetName, loadableExtension, sqliteAddonStatus } = require("../../src/retrieval/addon-release");
const { splitBinaries } = require("../../scripts/split-sqlite-binaries");

const root = path.join(__dirname, "../..");

test("the repository manifest meets the Community directory requirements", () => {
  assert.deepEqual(checkManifest(root), []);
});

test("manifest checks reject an obsidian id, a long or unterminated description and a missing versions entry", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "community-manifest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = { id: "my-obsidian-plugin", name: "Example", version: "1.0.0", minAppVersion: "1.5.0", description: "x".repeat(251), author: "Me", isDesktopOnly: false };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "versions.json"), "{}");
  const problems = checkManifest(dir).join("\n");
  for (const expected of [/"id" must not contain "obsidian"/, /longer than 250/, /must end with a period/, /isDesktopOnly/,
    /versions\.json must map 1\.0\.0 to 1\.5\.0/, /"minAppVersion" must be at least 1\.11\.4/]) {
    assert.match(problems, expected);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, minAppVersion: "1.12.0" }));
  assert.doesNotMatch(checkManifest(dir).join("\n"), /minAppVersion" must be at least/);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ ...manifest, minAppVersion: "1.11.3" }));
  assert.match(checkManifest(dir).join("\n"), /minAppVersion" must be at least/);
});

test("the SQLite add-on helper points at this version's release asset only when the extension is missing", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addon-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const options = { platform: "darwin", arch: "arm64", version: "1.2.3", hasPackagedExtension: () => false };

  assert.deepEqual(sqliteAddonStatus(dir, options), {
    needed: true,
    asset: "llms-for-vaults-darwin-arm64.zip",
    url: "https://github.com/protoconal/llms-for-vaults/releases/download/1.2.3/llms-for-vaults-darwin-arm64.zip"
  });
  assert.equal(sqliteAddonStatus(dir, { ...options, version: undefined }).url,
    "https://github.com/protoconal/llms-for-vaults/releases/latest");
  assert.equal(addonAssetName("win32", "x64"), "llms-for-vaults-windows-x64.zip");

  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "vec0.dylib"), "extension");
  assert.deepEqual(sqliteAddonStatus(dir, options), { needed: false });
  assert.deepEqual(sqliteAddonStatus(fs.mkdtempSync(path.join(dir, "x-")), { ...options, hasPackagedExtension: () => true }), { needed: false });
});

test("the built bundle embeds the RE2 WebAssembly binary instead of reading re2.wasm", () => {
  const bundle = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.ok(bundle.includes('Buffer.from("AGFzbQ'), "the base64 wasm module is embedded");
});

test("the bundle never names its own files: the directory review flags 'overwrites its own files by extracting an archive'", () => {
  // That check combines references to main.js/manifest.json, file writes and zip extraction (the full-context import
  // legitimately unzips a chat archive in memory), so the file names must not appear in the shipped code at all.
  const bundle = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.deepEqual(bundle.match(/main\.js|manifest\.json/g) ?? [], []);
});

test("styles avoid :has() and the ESLint config uses ESM imports, as the directory review requires", () => {
  assert.ok(!/:has\(/.test(fs.readFileSync(path.join(root, "styles.css"), "utf8")), "styles.css must not use :has()");
  assert.ok(!fs.existsSync(path.join(root, "eslint.config.js")), "eslint.config.js (require-style) was replaced by eslint.config.mjs");
  assert.match(fs.readFileSync(path.join(root, "eslint.config.mjs"), "utf8"), /^import /m);
});

test("the release version check accepts the bare Community tag only with --bare", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bare-tag-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["manifest.json", "package.json", "package-lock.json"]) fs.writeFileSync(path.join(dir, file), JSON.stringify({ version: "1.2.3" }));
  assert.equal(checkReleaseVersion("1.2.3", dir, { bare: true }), "1.2.3");
  assert.throws(() => checkReleaseVersion("v1.2.3", dir, { bare: true }), /must look like 1\.2\.3, with no "v" prefix/);
  assert.throws(() => checkReleaseVersion("1.2.4", dir, { bare: true }), /manifest\.json is 1\.2\.3, but the tag is 1\.2\.4/);
});

test("release packaging yields the three Community assets and one complete zip per platform", t => {
  const addons = fs.mkdtempSync(path.join(os.tmpdir(), "addons-"));
  const release = path.join(addons, "release");
  t.after(() => fs.rmSync(addons, { recursive: true, force: true }));
  const key = signingKey();
  for (const name of Object.keys(PLATFORMS)) {
    const bin = path.join(addons, `addon-${name}`, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, name.startsWith("windows-") ? "sqlite3.exe" : "sqlite3"), name);
    signedAddon(path.join(addons, `addon-${name}`), key);
  }

  packageRelease(addons, release);
  const { id } = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  assert.deepEqual(fs.readdirSync(release).filter(name => !name.endsWith(".zip")).sort(), ["main.js", "manifest.json", "styles.css"]);
  const zip = unzipSync(fs.readFileSync(path.join(release, `${id}-linux-x64.zip`)));
  assert.deepEqual(Object.keys(zip).sort(), [
    `${id}/README.md`, `${id}/bin-checksums.json`, `${id}/bin-checksums.sig`, `${id}/bin/sqlite3`, `${id}/main.js`,
    `${id}/manifest.json`, `${id}/styles.css`
  ]);
  // The packaged manifest and signature verify against the public key, with no hash compiled into main.js.
  assert.ok(signatureMatches(Buffer.from(zip[`${id}/bin-checksums.json`]), Buffer.from(zip[`${id}/bin-checksums.sig`]).toString("utf8"), key.publicKey));
  for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "x64"], ["darwin", "arm64"], ["win32", "x64"], ["win32", "arm64"]]) {
    assert.ok(fs.existsSync(path.join(release, addonAssetName(platform, arch))), `${platform}-${arch} asset name matches the package`);
  }
  fs.unlinkSync(path.join(addons, "addon-linux-arm64", "bin", "sqlite3"));
  assert.throws(() => packageRelease(addons, release), /Missing bin\/sqlite3 for linux-arm64/);
});

test("the bundle workflow is triggered by bare version tags and the binaries workflow builds the packaged platforms", () => {
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/bundle.yml"), "utf8");
  assert.match(workflow, /tags: \["\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+"\]/);
  const binaries = fs.readFileSync(path.join(root, ".github/workflows/sqlite-binaries.yml"), "utf8");
  const names = [...binaries.matchAll(/- \{ name: ([a-z0-9-]+),/g)].map(match => match[1]);
  assert.deepEqual(names.sort(), Object.keys(PLATFORMS).sort());
});

test("the sqlite-binaries zip splits into one add-on folder per platform and rejects anything unexpected", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "split-binaries-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unpack = (extra = () => {}) => {
    const unpacked = path.join(dir, `unpacked-${fs.readdirSync(dir).length}`);
    for (const [name, key] of Object.entries(PLATFORMS)) {
      const bin = path.join(unpacked, name, "bin");
      fs.mkdirSync(bin, { recursive: true });
      const platform = key.split("-")[0];
      fs.writeFileSync(path.join(bin, platform === "win32" ? "sqlite3.exe" : "sqlite3"), name);
      fs.writeFileSync(path.join(bin, loadableExtension(platform)), name);
    }
    extra(unpacked);
    return unpacked;
  };
  const addons = path.join(dir, "addons");
  splitBinaries(unpack(), addons);
  assert.deepEqual(fs.readdirSync(addons).sort(), Object.keys(PLATFORMS).map(name => `addon-${name}`).sort());
  assert.deepEqual(fs.readdirSync(path.join(addons, "addon-windows-arm64", "bin")).sort(), ["sqlite3.exe", "vec0.dll"]);
  assert.throws(() => splitBinaries(unpack(u => fs.rmSync(path.join(u, "darwin-x64"), { recursive: true })), path.join(dir, "a1")),
    /must hold exactly/);
  assert.throws(() => splitBinaries(unpack(u => fs.rmSync(path.join(u, "linux-x64", "bin", "vec0.so"))), path.join(dir, "a2")),
    /linux-x64\/bin is missing vec0\.so/);
  assert.throws(() => splitBinaries(unpack(u => fs.symlinkSync("/etc/passwd", path.join(u, "linux-x64", "bin", "link"))),
    path.join(dir, "a4")), /linux-x64\/bin\/link is not a regular file/);
  assert.throws(() => splitBinaries(unpack(u => fs.writeFileSync(path.join(u, "linux-x64", "README"), "")), path.join(dir, "a3")),
    /linux-x64 must contain only bin\//);
});
