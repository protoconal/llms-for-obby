// Bumps the release version everywhere it must agree: manifest.json (the source of truth), package.json,
// package-lock.json and versions.json. Prints the new version.
//   node scripts/bump-version.js patch|minor|major|none     bump from manifest.json's version ("none" keeps it)
//   node scripts/bump-version.js 1.2.3                       set an exact version
// versions.json maps each plugin version to the minAppVersion in manifest.json, as Obsidian expects.
const fs = require("node:fs");
const path = require("node:path");

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

function nextVersion(current, request) {
  const match = VERSION.exec(current);
  if (!match) throw new Error(`manifest.json version "${current}" must be x.y.z.`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (request === "none") return current;
  if (request === "patch") return `${major}.${minor}.${patch + 1}`;
  if (request === "minor") return `${major}.${minor + 1}.0`;
  if (request === "major") return `${major + 1}.0.0`;
  if (VERSION.test(request)) return request;
  throw new Error(`Unknown bump "${request}"; use patch, minor, major, none or an exact x.y.z version.`);
}

function readJson(root, file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
}

function writeJson(root, file, value) {
  fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + "\n");
}

function bumpVersion(request, root = path.join(__dirname, "..")) {
  const manifest = readJson(root, "manifest.json");
  const version = nextVersion(manifest.version, request);
  manifest.version = version;
  writeJson(root, "manifest.json", manifest);

  const pkg = readJson(root, "package.json");
  pkg.version = version;
  writeJson(root, "package.json", pkg);

  const lock = readJson(root, "package-lock.json");
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  writeJson(root, "package-lock.json", lock);

  const versions = readJson(root, "versions.json");
  versions[version] = manifest.minAppVersion;
  writeJson(root, "versions.json", versions);
  return version;
}

if (require.main === module) {
  try { console.log(bumpVersion(process.argv[2] || "")); }
  catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { bumpVersion, nextVersion };
