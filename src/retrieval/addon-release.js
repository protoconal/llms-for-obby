const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const { PLUGIN_ID } = require("../shared/plugin-paths");

const RELEASE_REPOSITORY = "protoconal/llms-for-obsidian";

// Release asset holding the complete plugin plus its SQLite add-on for a Node platform and architecture.
// Keep in step with scripts/package-release.js and the matrix names in .github/workflows/bundle.yml.
function addonAssetName(platform = process.platform, arch = process.arch) {
  return `${PLUGIN_ID}-${platform === "win32" ? "windows" : platform}-${arch}.zip`;
}

function loadableExtension(platform) {
  return `vec0.${platform === "win32" ? "dll" : platform === "darwin" ? "dylib" : "so"}`;
}

function resolvesFromPluginFolder(pluginDir) {
  try { createRequire(path.join(pluginDir, "main.js"))("sqlite-vec"); return true; }
  catch { return false; }
}

// Reports whether the SQLite backend still lacks the sqlite-vec extension and, if so, which asset of this plugin
// version's GitHub release provides it. The plugin never downloads or installs it: Community plugins may not install
// their own dependencies, so the caller shows the link and the user unzips the asset into the plugin folder.
function sqliteAddonStatus(pluginDir, { platform = process.platform, arch = process.arch, hasPackagedExtension = resolvesFromPluginFolder } = {}) {
  const bundled = path.join(pluginDir, "bin", loadableExtension(platform));
  if (fs.existsSync(bundled) || hasPackagedExtension(pluginDir)) return { needed: false };
  let version;
  try { version = JSON.parse(fs.readFileSync(path.join(pluginDir, "manifest.json"), "utf8")).version; }
  catch { /* A missing or unreadable manifest only costs the direct link. */ }
  const asset = addonAssetName(platform, arch);
  const releases = `https://github.com/${RELEASE_REPOSITORY}/releases`;
  return {
    needed: true,
    asset,
    url: typeof version === "string" && version ? `${releases}/download/${version}/${asset}` : `${releases}/latest`
  };
}

module.exports = { RELEASE_REPOSITORY, addonAssetName, sqliteAddonStatus };
