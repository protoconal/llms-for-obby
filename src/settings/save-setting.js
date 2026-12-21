// Assigns one top-level setting and saves. If saving fails, the previous value is restored and the error rethrown.
async function saveSetting(plugin, key, value) {
  const previous = plugin.settings[key];
  plugin.settings[key] = value;
  try { await plugin.saveSettings(); }
  catch (error) { plugin.settings[key] = previous; throw error; }
}

module.exports = { saveSetting };
