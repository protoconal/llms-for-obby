const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// Written next to main.js by the release workflow (scripts/write-bin-checksums.js). Maps plugin-relative paths of every
// executable or loadable binary the plugin may run to their SHA-256.
const MANIFEST_NAME = "bin-checksums.json";

const cache = new Map();

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Release builds embed the SHA-256 of the manifest (esbuild `define`, see esbuild.config.mjs), so the manifest itself
// cannot be swapped together with a planted binary. Builds from source have no embedded value.
// A single main.js can serve every platform: the release build may instead embed a map of `${platform}-${arch}` to that
// platform's manifest hash. A platform missing from the map has no add-on, so any binary in the plugin folder is refused.
const NO_ADDON_FOR_PLATFORM = "none";

function embeddedManifestHash(platform = process.platform, arch = process.arch) {
  /* global __BIN_MANIFEST_SHA256__, __BIN_MANIFEST_HASHES__ */
  if (typeof __BIN_MANIFEST_SHA256__ === "string") return __BIN_MANIFEST_SHA256__;
  if (typeof __BIN_MANIFEST_HASHES__ === "object" && __BIN_MANIFEST_HASHES__ !== null) {
    return __BIN_MANIFEST_HASHES__[`${platform}-${arch}`] || NO_ADDON_FOR_PLATFORM;
  }
  return null;
}

function relativeToPlugin(pluginDir, file) {
  const relative = path.relative(pluginDir, file).split(path.sep).join("/");
  return !relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) ? null : relative;
}

// Checks a binary inside the plugin folder against the manifest.
//   "outside"    the file is not in the plugin folder, so nothing is expected of it
//   "unverified" there is no manifest (build from source or manual install), or, with `optional`, the file is not listed
//   "verified"   the manifest lists the file and its hash matches
// Anything else throws: a hash mismatch, an unlisted file, or a missing/mismatched manifest in a release build.
// `optional` is for files the release checksums never cover, such as an extension from the user's own `npm ci`: they
// are accepted when the manifest is absent or does not list them, but a listed file must still match, and a manifest
// that does not belong to this build is still an error.
function verifyBinary(pluginDir, file, { expectedManifestHash = embeddedManifestHash(), optional = false } = {}) {
  const relative = relativeToPlugin(pluginDir, file);
  if (!relative) return "outside";
  const manifestPath = path.join(pluginDir, MANIFEST_NAME);
  let manifestStat;
  try { manifestStat = fs.statSync(manifestPath); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (expectedManifestHash && !optional) throw new Error(`${MANIFEST_NAME} is missing from the plugin folder; reinstall the plugin from its release.`, { cause: error });
    return "unverified";
  }
  const fileStat = fs.statSync(file);
  const key = [file, fileStat.size, fileStat.mtimeMs, manifestStat.size, manifestStat.mtimeMs, expectedManifestHash].join("|");
  if (cache.get(key) === "verified") return "verified";

  const manifestBytes = fs.readFileSync(manifestPath);
  if (expectedManifestHash && sha256(manifestBytes) !== expectedManifestHash) {
    throw new Error(`${MANIFEST_NAME} does not match this plugin build; reinstall the plugin from its release.`);
  }
  let files;
  try { files = JSON.parse(manifestBytes.toString("utf8")).files; }
  catch { throw new Error(`${MANIFEST_NAME} is not valid JSON.`); }
  const expected = files && typeof files === "object" ? files[relative] : undefined;
  if (typeof expected !== "string") {
    if (optional) return "unverified";
    throw new Error(`${relative} is not listed in ${MANIFEST_NAME}.`);
  }
  if (sha256(fs.readFileSync(file)) !== expected.toLowerCase()) {
    throw new Error(`${relative} failed its SHA-256 integrity check. Reinstall the plugin from its release, or delete the file to use the one on PATH.`);
  }
  cache.set(key, "verified");
  return "verified";
}

module.exports = { MANIFEST_NAME, sha256, verifyBinary };
