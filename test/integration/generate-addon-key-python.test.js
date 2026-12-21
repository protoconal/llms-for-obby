const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createPrivateKey, createPublicKey, sign } = require("node:crypto");
const { signatureMatches } = require("../../src/retrieval/binary-integrity");

const script = path.join(__dirname, "../../scripts/generate-addon-key.py");
// Importing the script must not leave a __pycache__ folder in the repository.
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
const python = ["python3", "python"].find(command => spawnSync(command, ["--version"]).status === 0);
// The script uses the `cryptography` package (CI installs python3-cryptography); without it there is nothing to run.
const hasCryptography = python && spawnSync(python, ["-c", "import cryptography"], { env }).status === 0;
const options = { skip: !hasCryptography && "Python 3 with the cryptography package is not installed" };

function run(args) {
  return spawnSync(python, [script, ...args], { encoding: "utf8", env });
}

test("the Python generator writes a key pair the plugin can use, refuses to overwrite and honours --force", options, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "py-keygen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "addon-public-key.js");
  fs.writeFileSync(file, "module.exports = { key: null };\n");

  const first = run(["--file", file]);
  assert.equal(first.status, 0, first.stderr);
  const privateKey = first.stdout.trim();
  const written = require(file).key;
  assert.match(written, /^[A-Za-z0-9+/]+=*$/);
  assert.match(fs.readFileSync(file, "utf8"), /^\/\/ Ed25519 public key/);
  assert.equal(first.stdout.includes(written), false, "the private key is the only thing on stdout");

  // The encodings are the ones Node needs: the printed PKCS8 private key loads, and its public half is the key written.
  const privateObject = createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" });
  assert.equal(privateObject.asymmetricKeyType, "ed25519");
  assert.equal(createPublicKey(privateObject).export({ type: "spki", format: "der" }).toString("base64"), written);

  // Signing with the printed private key verifies with the written public key, as the release workflow does.
  const manifest = Buffer.from('{"files":{}}\n');
  const signature = sign(null, manifest, privateObject).toString("base64");
  assert.equal(signatureMatches(manifest, signature, written), true);
  assert.equal(signatureMatches(Buffer.from("other"), signature, written), false);

  const refused = run(["--file", file]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already set/);
  assert.equal(fs.readFileSync(file, "utf8").includes(written), true, "the existing key is untouched");

  const forced = run(["--file", file, "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  delete require.cache[file];
  assert.notEqual(require(file).key, written);
});

test("the committed public key is a well-formed Ed25519 SPKI key", () => {
  const { key } = require("../../src/retrieval/addon-public-key");
  assert.equal(typeof key, "string", "a release needs a public key; run scripts/generate-addon-key.py or .js");
  const der = Buffer.from(key, "base64");
  assert.equal(der.toString("base64"), key);
  assert.equal(createPublicKey({ key: der, format: "der", type: "spki" }).asymmetricKeyType, "ed25519");
});
