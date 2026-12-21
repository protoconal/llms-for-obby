const { createHash, createPublicKey, verify } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const trust = require("./addon-public-key");

// Written by the release workflow (scripts/write-bin-checksums.js) into the add-on payload. The manifest maps
// plugin-relative paths of every executable or loadable binary the plugin may run to their SHA-256, and the signature
// file holds a base64 Ed25519 signature of the manifest's exact bytes made with the release key.
const MANIFEST_NAME = "bin-checksums.json";
const SIGNATURE_NAME = "bin-checksums.sig";

const cache = new Map();

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// The signature authenticates the manifest, so a planted binary cannot be paired with a planted manifest: only the
// holder of the release key can produce a signature that matches the public key committed in the source. Because the
// key is source, not release data, main.js builds identically from a clean checkout.
function signatureMatches(manifestBytes, signatureText, publicKey) {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return verify(null, manifestBytes, key, Buffer.from(signatureText.trim(), "base64"));
  } catch {
    return false;
  }
}

function relativeToPlugin(pluginDir, file) {
  const relative = path.relative(pluginDir, file).split(path.sep).join("/");
  return !relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative) ? null : relative;
}

// Checks a binary inside the plugin folder against the signed manifest.
//   "outside"    the file is not in the plugin folder, so nothing is expected of it
//   "unverified" there is no manifest (build from source or manual install), no release key is configured, or, with
//                `optional`, the file is not listed. Callers must not run an unverified bin/ binary.
//   "verified"   the signed manifest lists the file and its hash matches
// Anything else throws: an unsigned or wrongly signed manifest, a hash mismatch, or an unlisted file.
// `optional` is for files the release checksums never cover, such as an extension from the user's own `npm ci`: they
// are accepted when the manifest does not list them, but a listed file must still match.
function verifyBinary(pluginDir, file, { publicKey = trust.key, optional = false } = {}) {
  const relative = relativeToPlugin(pluginDir, file);
  if (!relative) return "outside";
  const manifestPath = path.join(pluginDir, MANIFEST_NAME);
  const signaturePath = path.join(pluginDir, SIGNATURE_NAME);
  let manifestStat;
  try { manifestStat = fs.statSync(manifestPath); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "unverified";
  }
  if (!publicKey) return "unverified";

  let signatureStat;
  try { signatureStat = fs.statSync(signaturePath); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error(`${MANIFEST_NAME} is not signed (${SIGNATURE_NAME} is missing); reinstall the plugin from its release.`, { cause: error });
  }
  const fileStat = fs.statSync(file);
  // ctime changes on every write or replacement and, unlike mtime, cannot be set back with utimes, so a swapped file
  // with its old size and mtime restored is hashed again instead of matching the cached result.
  const identity = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  const key = [file, identity(fileStat), identity(manifestStat), identity(signatureStat), publicKey].join("|");
  if (cache.get(key) === "verified") return "verified";

  const manifestBytes = fs.readFileSync(manifestPath);
  if (!signatureMatches(manifestBytes, fs.readFileSync(signaturePath, "utf8"), publicKey)) {
    throw new Error(`${MANIFEST_NAME} was not signed with this plugin's release key; reinstall the plugin from its release.`);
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

module.exports = { MANIFEST_NAME, SIGNATURE_NAME, sha256, signatureMatches, verifyBinary };
