const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { checkManifest } = require("../../scripts/check-manifest");
const { addonAssetName, sqliteAddonStatus } = require("../../src/retrieval/addon-release");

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
  for (const expected of [/"id" must not contain "obsidian"/, /longer than 250/, /must end with a period/, /isDesktopOnly/, /versions\.json must map 1\.0\.0 to 1\.5\.0/]) {
    assert.match(problems, expected);
  }
});

test("the SQLite add-on helper points at this version's release asset only when the extension is missing", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "addon-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ version: "1.2.3" }));
  const options = { platform: "darwin", arch: "arm64", hasPackagedExtension: () => false };

  assert.deepEqual(sqliteAddonStatus(dir, options), {
    needed: true,
    asset: "sqlite-addon-darwin-arm64.zip",
    url: "https://github.com/protoconal/llms-for-obsidian/releases/download/1.2.3/sqlite-addon-darwin-arm64.zip"
  });
  assert.equal(addonAssetName("win32", "x64"), "sqlite-addon-windows-x64.zip");

  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "vec0.dylib"), "extension");
  assert.deepEqual(sqliteAddonStatus(dir, options), { needed: false });
  assert.deepEqual(sqliteAddonStatus(fs.mkdtempSync(path.join(dir, "x-")), { ...options, hasPackagedExtension: () => true }), { needed: false });
});

test("the built bundle embeds the RE2 WebAssembly binary instead of reading re2.wasm", () => {
  const bundle = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.ok(bundle.includes('Buffer.from("AGFzbQ'), "the base64 wasm module is embedded");
});
