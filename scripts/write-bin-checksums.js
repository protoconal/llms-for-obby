// Writes bin-checksums.json for a plugin folder and, when ADDON_SIGNING_KEY is set, signs it (bin-checksums.sig). The
// plugin trusts a manifest only if the signature verifies against the public key committed in
// src/retrieval/addon-public-key.js. Prints the SHA-256 of the manifest.
//   node scripts/write-bin-checksums.js <plugin-folder> [--require-signature]
// With --require-signature (releases) a missing key, or one that does not match the committed public key, is an error.
const { createHash, createPrivateKey, sign } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const trust = require("../src/retrieval/addon-public-key");
const { signatureMatches } = require("../src/retrieval/binary-integrity");

const MANIFEST_NAME = "bin-checksums.json";
const SIGNATURE_NAME = "bin-checksums.sig";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function* walk(directory, root) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(full, root);
    else if (entry.isFile()) yield path.relative(root, full).split(path.sep).join("/");
  }
}

// Everything under bin/, plus the loadable sqlite-vec extension installed by npm for this platform.
function binaryFiles(pluginDir) {
  const files = [];
  const bin = path.join(pluginDir, "bin");
  if (fs.existsSync(bin)) files.push(...walk(bin, pluginDir));
  const modules = path.join(pluginDir, "node_modules");
  if (fs.existsSync(modules)) {
    for (const entry of fs.readdirSync(modules)) {
      if (!entry.startsWith("sqlite-vec-")) continue;
      for (const file of walk(path.join(modules, entry), pluginDir)) if (/\/vec0\.(?:so|dylib|dll)$/.test(file)) files.push(file);
    }
  }
  return files.sort();
}

function writeChecksums(pluginDir) {
  const files = {};
  for (const relative of binaryFiles(pluginDir)) files[relative] = sha256(fs.readFileSync(path.join(pluginDir, relative)));
  if (!Object.keys(files).length) throw new Error(`No binaries found in ${pluginDir}.`);
  const bytes = Buffer.from(JSON.stringify({ algorithm: "sha256", files }, null, 2) + "\n");
  fs.writeFileSync(path.join(pluginDir, MANIFEST_NAME), bytes);
  return sha256(bytes);
}

// Signs the manifest in a plugin folder with an Ed25519 private key (PKCS8 DER, base64) and writes the signature.
function signChecksums(pluginDir, privateKey) {
  const bytes = fs.readFileSync(path.join(pluginDir, MANIFEST_NAME));
  const key = createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
  const signature = sign(null, bytes, key).toString("base64");
  fs.writeFileSync(path.join(pluginDir, SIGNATURE_NAME), signature + "\n");
  return signature;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const requireSignature = args.includes("--require-signature");
  const [pluginDir] = args.filter(arg => !arg.startsWith("--"));
  if (!pluginDir) {
    console.error("Usage: node scripts/write-bin-checksums.js <plugin-folder> [--require-signature]");
    process.exit(2);
  }
  try {
    const dir = path.resolve(pluginDir);
    const hash = writeChecksums(dir);
    const privateKey = process.env.ADDON_SIGNING_KEY;
    if (privateKey) {
      signChecksums(dir, privateKey);
      if (!trust.key || !signatureMatches(fs.readFileSync(path.join(dir, MANIFEST_NAME)),
        fs.readFileSync(path.join(dir, SIGNATURE_NAME), "utf8"), trust.key)) {
        throw new Error("ADDON_SIGNING_KEY does not match the public key in src/retrieval/addon-public-key.js. Run `node scripts/generate-addon-key.js`, commit the new public key and update the secret.");
      }
    } else if (requireSignature) {
      throw new Error("ADDON_SIGNING_KEY is not set. Run `node scripts/generate-addon-key.js`, commit the public key it writes, and store the private key it prints as the ADDON_SIGNING_KEY secret of the `release` environment.");
    } else {
      console.error("ADDON_SIGNING_KEY is not set: the add-on manifest is unsigned, so the plugin will not trust its binaries.");
    }
    console.log(hash);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { MANIFEST_NAME, SIGNATURE_NAME, binaryFiles, signChecksums, writeChecksums };
