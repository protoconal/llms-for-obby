const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const { PLUGIN_ID } = require("../shared/plugin-paths");

const RELEASE_REPOSITORY = "protoconal/llms-for-vaults";

// Release asset holding the complete plugin plus its SQLite add-on for a Node platform and architecture.
// Keep in step with scripts/package-release.js and the matrix names in .github/workflows/sqlite-binaries.yml.
function addonAssetName(platform = process.platform, arch = process.arch) {
  return `${PLUGIN_ID}-${platform === "win32" ? "windows" : platform}-${arch}.zip`;
}

// File name of the sqlite-vec loadable extension for a platform.
function loadableExtension(platform = process.platform) {
  return `vec0.${platform === "win32" ? "dll" : platform === "darwin" ? "dylib" : "so"}`;
}

function resolvesFromPluginFolder(pluginDir) {
  try { createRequire(path.join(pluginDir, "package.json"))("sqlite-vec"); return true; }
  catch { return false; }
}

// Reports whether the SQLite backend still lacks the sqlite-vec extension and, if so, which asset of this plugin
// version's GitHub release provides it. The plugin never downloads or installs it: Community plugins may not install
// their own dependencies, so the caller shows the link and the user unzips the asset into the plugin folder.
// `version` is the running plugin's version; without it the link points at the latest release.
function sqliteAddonStatus(pluginDir, { platform = process.platform, arch = process.arch, version,
  hasPackagedExtension = resolvesFromPluginFolder } = {}) {
  const bundled = path.join(pluginDir, "bin", loadableExtension(platform));
  if (fs.existsSync(bundled) || hasPackagedExtension(pluginDir)) return { needed: false };
  const asset = addonAssetName(platform, arch);
  const releases = `https://github.com/${RELEASE_REPOSITORY}/releases`;
  return {
    needed: true,
    asset,
    url: typeof version === "string" && version ? `${releases}/download/${version}/${asset}` : `${releases}/latest`
  };
}

module.exports = { RELEASE_REPOSITORY, addonAssetName, loadableExtension, sqliteAddonStatus };
