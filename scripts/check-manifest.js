// Checks manifest.json and versions.json against the Obsidian Community directory submission requirements.
//   node scripts/check-manifest.js
const fs = require("node:fs");
const path = require("node:path");

// Returns a list of problems; an empty list means the manifest is acceptable.
// 1.11.4 is the first Obsidian release with the SecretStorage API (API keys) and an installer whose Electron 39 bundles
// Node 22.21, which the bundled undici 8 needs (>=22.19). Lowering minAppVersion below it would break both.
const MINIMUM_APP_VERSION = "1.11.4";

function atLeast(version, minimum) {
  const parts = value => String(value).split(".").map(Number);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return true;
}

function checkManifest(root = path.join(__dirname, "..")) {
  const problems = [];
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")); }
  catch (error) { return [`manifest.json is unreadable: ${error.message}`]; }

  for (const field of ["id", "name", "version", "minAppVersion", "description", "author"]) {
    if (typeof manifest[field] !== "string" || !manifest[field]) problems.push(`manifest.json needs a non-empty "${field}".`);
  }
  if (typeof manifest.minAppVersion === "string" && !atLeast(manifest.minAppVersion, MINIMUM_APP_VERSION)) {
    problems.push(`manifest.json "minAppVersion" must be at least ${MINIMUM_APP_VERSION} (SecretStorage and a Node 22.19+ installer).`);
  }
  if (/obsidian/i.test(manifest.id ?? "")) problems.push('manifest.json "id" must not contain "obsidian".');
  if (/obsidian/i.test(manifest.name ?? "")) problems.push('manifest.json "name" should not contain "Obsidian" (trademark policy).');
  if (typeof manifest.version === "string" && !/^\d+\.\d+\.\d+$/.test(manifest.version)) problems.push('manifest.json "version" must be x.y.z.');
  const description = manifest.description ?? "";
  if (description.length > 250) problems.push('manifest.json "description" is longer than 250 characters.');
  if (description && !description.endsWith(".")) problems.push('manifest.json "description" must end with a period.');
  if (/\p{Extended_Pictographic}/u.test(description)) problems.push('manifest.json "description" must not contain emoji.');
  if (manifest.isDesktopOnly !== true) problems.push('manifest.json "isDesktopOnly" must be true because the plugin uses Node.js APIs.');
  if ("fundingUrl" in manifest && !manifest.fundingUrl) problems.push('manifest.json "fundingUrl" must be removed when empty.');

  try {
    const versions = JSON.parse(fs.readFileSync(path.join(root, "versions.json"), "utf8"));
    if (versions[manifest.version] !== manifest.minAppVersion) {
      problems.push(`versions.json must map ${manifest.version} to ${manifest.minAppVersion}.`);
    }
  } catch (error) { problems.push(`versions.json is unreadable: ${error.message}`); }
  return problems;
}

if (require.main === module) {
  const problems = checkManifest();
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log("manifest.json meets the Community directory requirements.");
}

module.exports = { checkManifest };
