// Release packaging. The bundle workflow builds one SQLite add-on payload per platform (bin/ and bin-checksums.json) in a
// matrix, then calls this script twice from a single job:
//   node scripts/package-release.js hashes <addons-dir>               prints the JSON map main.js embeds
//   node scripts/package-release.js package <addons-dir> <release-dir> writes the release assets
// <addons-dir> holds one `addon-<platform name>` folder per platform. The assets are what the Obsidian Community
// installer fetches (main.js, manifest.json, styles.css) plus one complete zip per platform for manual installs.
const fs = require("node:fs");
const path = require("node:path");
const { zipSync } = require("fflate");
const { sha256 } = require("../src/retrieval/binary-integrity");

const MANIFEST_NAME = "bin-checksums.json";

// Workflow matrix name -> `${process.platform}-${process.arch}`, the key main.js looks its manifest hash up by.
const PLATFORMS = Object.freeze({
  "linux-x64": "linux-x64",
  "linux-arm64": "linux-arm64",
  "darwin-x64": "darwin-x64",
  "darwin-arm64": "darwin-arm64",
  "windows-x64": "win32-x64",
  "windows-arm64": "win32-arm64"
});
const LOOSE_ASSETS = ["main.js", "manifest.json", "styles.css"];
const FIXED_TIME = new Date(Date.UTC(2020, 0, 1));

function* walk(directory, root = directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(full, root);
    else if (entry.isFile()) yield path.relative(root, full).split(path.sep).join("/");
  }
}

function addonFolders(addonsDir) {
  return Object.keys(PLATFORMS).map(name => {
    const folder = path.join(addonsDir, `addon-${name}`);
    if (!fs.existsSync(path.join(folder, MANIFEST_NAME))) throw new Error(`Missing ${MANIFEST_NAME} for ${name} in ${folder}.`);
    return { name, folder };
  });
}

function manifestHashes(addonsDir) {
  return Object.fromEntries(addonFolders(addonsDir).map(({ name, folder }) =>
    [PLATFORMS[name], sha256(fs.readFileSync(path.join(folder, MANIFEST_NAME)))]));
}

// A zip with deterministic timestamps whose entries sit under <id>/, ready to unzip into <vault>/.obsidian/plugins/.
function platformZip({ id, folder, root }) {
  const entries = {};
  const add = (relative, bytes, mode) => { entries[`${id}/${relative}`] = [bytes, { mtime: FIXED_TIME, os: 3, attrs: (0o100000 | mode) << 16 }]; };
  for (const asset of [...LOOSE_ASSETS, "README.md"]) add(asset, fs.readFileSync(path.join(root, asset)), 0o644);
  for (const relative of [...walk(folder)].sort()) {
    add(relative, fs.readFileSync(path.join(folder, relative)), /^bin\/sqlite3(?:\.exe)?$/.test(relative) ? 0o755 : 0o644);
  }
  return Buffer.from(zipSync(entries));
}

function packageRelease(addonsDir, releaseDir, root = path.join(__dirname, "..")) {
  const { id } = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  fs.mkdirSync(releaseDir, { recursive: true });
  for (const asset of LOOSE_ASSETS) fs.copyFileSync(path.join(root, asset), path.join(releaseDir, asset));
  for (const { name, folder } of addonFolders(addonsDir)) {
    fs.writeFileSync(path.join(releaseDir, `${id}-${name}.zip`), platformZip({ id, folder, root }));
  }
}

if (require.main === module) {
  const [command, addonsDir, releaseDir] = process.argv.slice(2);
  try {
    if (command === "hashes" && addonsDir) console.log(JSON.stringify(manifestHashes(addonsDir)));
    else if (command === "package" && addonsDir && releaseDir) packageRelease(addonsDir, releaseDir);
    else {
      console.error("Usage: node scripts/package-release.js hashes <addons-dir> | package <addons-dir> <release-dir>");
      process.exit(2);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { PLATFORMS, LOOSE_ASSETS, manifestHashes, packageRelease };
