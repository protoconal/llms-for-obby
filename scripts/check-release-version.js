// Release gate: the git tag, manifest.json, package.json and package-lock.json must name the same version.
//   node scripts/check-release-version.js v1.2.3
// The Obsidian Community installer downloads the release whose tag equals manifest.json's version, so releases are
// tagged with a bare x.y.z. Pass --bare to require that form instead of the default v-prefixed tag.
//   node scripts/check-release-version.js --bare 1.2.3
const fs = require("node:fs");
const path = require("node:path");

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const BARE_SEMVER = /^\d+\.\d+\.\d+$/;

function readVersion(root, file, pick = json => json.version) {
  return pick(JSON.parse(fs.readFileSync(path.join(root, file), "utf8")));
}

// Returns the version on success and throws a message listing every disagreement otherwise.
function checkReleaseVersion(tag, root = path.join(__dirname, ".."), { bare = false } = {}) {
  const versions = {
    "manifest.json": readVersion(root, "manifest.json"),
    "package.json": readVersion(root, "package.json"),
    "package-lock.json": readVersion(root, "package-lock.json")
  };
  const problems = [];
  const version = bare ? tag : tag.slice(1);
  if (bare ? !BARE_SEMVER.test(tag) : !/^v/.test(tag) || !SEMVER.test(version)) {
    problems.push(`Tag "${tag}" must look like ${bare ? "1.2.3, with no \"v\" prefix" : "v1.2.3"}.`);
  }
  for (const [file, fileVersion] of Object.entries(versions)) {
    if (fileVersion !== (bare ? tag : tag.replace(/^v/, ""))) problems.push(`${file} is ${fileVersion}, but the tag is ${tag}.`);
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return version;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const bare = args.includes("--bare");
  try { console.log(`Release version ${checkReleaseVersion(args.find(arg => arg !== "--bare") || "", undefined, { bare })} is consistent.`); }
  catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { checkReleaseVersion };
