// Splits the unpacked sqlite-binaries.zip (<platform>/bin/...) into the per-platform add-on folders the bundle workflow
// signs and packages (<addons-dir>/addon-<platform>/bin/...). The zip must hold exactly the platforms in PLATFORMS, each
// with only a bin/ folder of regular files that includes its sqlite3 CLI and sqlite-vec extension.
//   node scripts/split-sqlite-binaries.js <unpacked-dir> <addons-dir>
// Uses only Node built-ins, so it runs without installing dependencies.
const fs = require("node:fs");
const path = require("node:path");
const { PLATFORMS } = require("./package-release");
const { loadableExtension } = require("../src/retrieval/addon-release");

function requiredFiles(name) {
  const platform = PLATFORMS[name].split("-")[0];
  return [platform === "win32" ? "sqlite3.exe" : "sqlite3", loadableExtension(platform)];
}

function listing(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).map(entry => entry.name + (entry.isDirectory() ? "/" : "")).sort();
}

function splitBinaries(unpackedDir, addonsDir) {
  const names = Object.keys(PLATFORMS).sort();
  const found = listing(unpackedDir);
  if (JSON.stringify(found) !== JSON.stringify(names.map(name => `${name}/`))) {
    throw new Error(`sqlite-binaries.zip must hold exactly ${names.join(", ")}; found ${found.join(", ") || "nothing"}.`);
  }
  for (const name of names) {
    const platformDir = path.join(unpackedDir, name);
    if (JSON.stringify(listing(platformDir)) !== JSON.stringify(["bin/"])) throw new Error(`${name} must contain only bin/.`);
    const bin = path.join(platformDir, "bin");
    for (const entry of fs.readdirSync(bin, { withFileTypes: true })) {
      if (!entry.isFile()) throw new Error(`${name}/bin/${entry.name} is not a regular file.`);
    }
    const missing = requiredFiles(name).filter(file => !fs.existsSync(path.join(bin, file)));
    if (missing.length) throw new Error(`${name}/bin is missing ${missing.join(", ")}.`);
  }
  for (const name of names) {
    const target = path.join(addonsDir, `addon-${name}`);
    fs.mkdirSync(target, { recursive: true });
    fs.renameSync(path.join(unpackedDir, name, "bin"), path.join(target, "bin"));
  }
}

if (require.main === module) {
  const [unpackedDir, addonsDir] = process.argv.slice(2);
  if (!unpackedDir || !addonsDir) {
    console.error("Usage: node scripts/split-sqlite-binaries.js <unpacked-dir> <addons-dir>");
    process.exit(2);
  }
  try {
    splitBinaries(unpackedDir, addonsDir);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { splitBinaries };
