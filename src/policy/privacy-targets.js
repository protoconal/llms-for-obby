const { mcpToolName } = require("../mcp/chat-tools");

function persistedDynamicTargets(rules) {
  return [...new Set((Array.isArray(rules) ? rules : [])
    .flatMap(rule => Array.isArray(rule?.targets) ? rule.targets : [])
    .filter(name => typeof name === "string" && /^(?:obsidian|mcp)_[a-f0-9]{48}$/.test(name)))];
}

function privacyToolTargets(plugin, builtinNames) {
  const targets = new Map(builtinNames.map(name => [name, name]));
  for (const entry of plugin.subpluginToolEntries?.() || []) {
    const identity = entry.subplugin;
    targets.set(entry.definition.function.name,
      `Obsidian: ${identity.providerName} / ${identity.toolName}`);
  }
  for (const name of Object.keys(plugin.settings.subpluginTools || {})) {
    if (/^obsidian_[a-f0-9]{48}$/.test(name) && !targets.has(name)) {
      targets.set(name, `Obsidian tool (unavailable): ${name}`);
    }
  }
  for (const server of Array.isArray(plugin.settings.mcpServers) ? plugin.settings.mcpServers : []) {
    if (typeof server?.id !== "string") continue;
    const configured = Array.isArray(server.toolSettings) ? server.toolSettings : [];
    const discovered = plugin.mcpConnections?.state(server.id)?.tools || [];
    for (const tool of [...configured, ...discovered]) {
      if (typeof tool?.name === "string" && tool.name) {
        targets.set(mcpToolName(server.id, tool.name), `MCP: ${server.name || server.id} / ${tool.name}`);
      }
    }
  }
  for (const name of persistedDynamicTargets(plugin.settings.piiRules)) {
    if (!targets.has(name)) {
      const source = name.startsWith("obsidian_") ? "Obsidian" : "MCP";
      targets.set(name, `${source} tool (unavailable): ${name}`);
    }
  }
  return [...targets];
}

module.exports = { persistedDynamicTargets, privacyToolTargets };
