const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createPrivateKey, createPublicKey, sign } = require("node:crypto");
const { signatureMatches } = require("../../src/retrieval/binary-integrity");

const script = path.join(__dirname, "../../scripts/generate-addon-key.py");
const python = ["python3", "python"].find(command => spawnSync(command, ["--version"]).status === 0);
const options = { skip: !python && "Python 3 is not installed" };
// Importing the script must not leave a __pycache__ folder in the repository.
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };

function run(args) {
  return spawnSync(python, [script, ...args], { encoding: "utf8", env });
}

test("the Python generator derives Ed25519 public keys exactly as Node does (RFC 8032 test vectors)", options, () => {
  const vectors = [
    ["9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"],
    ["4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb", "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"],
    ["c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7"]
  ];
  const result = spawnSync(python, ["-c", `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("keygen", ${JSON.stringify(script)})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
for seed in sys.argv[1:]:
    print(module.public_key(bytes.fromhex(seed)).hex())
`, ...vectors.map(([seed]) => seed)], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  const derived = result.stdout.trim().split("\n");
  // The first two are the published RFC 8032 vectors; every seed, including the third, is also checked against Node.
  assert.equal(derived[0], vectors[0][1]);
  assert.equal(derived[1], vectors[1][1]);
  vectors.forEach(([seed], index) => {
    const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "hex")]);
    const spki = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({ type: "spki", format: "der" });
    assert.equal(spki.subarray(-32).toString("hex"), derived[index], `seed ${index}`);
  });
});

test("the Python generator writes a usable key pair, refuses to overwrite and honours --force", options, t => {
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

  // Node can sign with the printed private key and verify with the written public key, as the release workflow does.
  const manifest = Buffer.from('{"files":{}}\n');
  const signature = sign(null, manifest, createPrivateKey({ key: Buffer.from(privateKey, "base64"), format: "der", type: "pkcs8" }));
  assert.equal(signatureMatches(manifest, signature.toString("base64"), written), true);
  assert.equal(signatureMatches(Buffer.from("other"), signature.toString("base64"), written), false);

  const refused = run(["--file", file]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already set/);
  assert.equal(fs.readFileSync(file, "utf8").includes(written), true, "the existing key is untouched");

  const forced = run(["--file", file, "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  delete require.cache[file];
  assert.notEqual(require(file).key, written);
});
