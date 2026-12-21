// Ephemeral Ed25519 keys for tests of add-on manifest signing. Nothing here is a real release key.
const { generateKeyPairSync } = require("node:crypto");
const { signChecksums, writeChecksums } = require("../scripts/write-bin-checksums");

function signingKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64")
  };
}

// Writes and signs bin-checksums.json for everything in a plugin folder's bin/ (and sqlite-vec packages).
function signedAddon(dir, key) {
  const hash = writeChecksums(dir);
  signChecksums(dir, key.privateKey);
  return hash;
}

module.exports = { signedAddon, signingKey };
