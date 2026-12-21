// Writes bin-checksums.json for a plugin folder and prints the SHA-256 of that manifest. The release workflow embeds the
// printed value in main.js so the plugin can verify the manifest, and through it every binary it runs.
//   node scripts/write-bin-checksums.js <plugin-folder>
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MANIFEST_NAME = "bin-checksums.json";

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

if (require.main === module) {
  const [pluginDir] = process.argv.slice(2);
  if (!pluginDir) {
    console.error("Usage: node scripts/write-bin-checksums.js <plugin-folder>");
    process.exit(2);
  }
  console.log(writeChecksums(path.resolve(pluginDir)));
}

module.exports = { MANIFEST_NAME, binaryFiles, writeChecksums };
