const PLUGIN_ID = "llms-for-obsidian";

// Vault-relative path of a file in this plugin's data folder, for use with vault.adapter.
function pluginDataPath(vault, pluginId, name) {
  return `${vault.configDir || ".obsidian"}/plugins/${pluginId || PLUGIN_ID}/${name}`;
}

module.exports = { PLUGIN_ID, pluginDataPath };
