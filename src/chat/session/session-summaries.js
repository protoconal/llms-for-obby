const { DEFAULT_PII_RULES } = require("../../policy/pii-rules");
const { getToolPolicy } = require("../../policy/tool-policy");
const { TOOL_POLICY_VALUES, toolPolicyOrAsk } = require("../../policy/policy-values");
const { getToolDefinitions } = require("../../tools/tool-catalog");
const { modelChoiceValue } = require("../../settings/model-providers");

function toolActionsSummary(session) {
  const settings = session.plugin.settings;
  const defaultToolPolicy = toolPolicyOrAsk(settings.defaultToolPolicy);
  const builtinTools = getToolDefinitions().map(tool => {
    const name = tool.function.name;
    const globalPolicy = getToolPolicy(settings, name);
    const rawSession = session.sessionToolPolicies.get(name);
    const sessionPolicy = TOOL_POLICY_VALUES.includes(rawSession) ? rawSession : null;
    const effectivePolicy = sessionPolicy || globalPolicy;
    const bypassed = session.bypassAskPolicies && effectivePolicy === "ask";
    return {
      name,
      description: tool.function.description || "",
      globalPolicy,
      sessionPolicy,
      effectivePolicy,
      bypassed,
      effectiveAction: bypassed ? "allow" : effectivePolicy
    };
  });
  const externalTools = [];
  const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
  for (const server of servers) {
    if (!server || typeof server.id !== "string" || !Array.isArray(server.toolSettings)) continue;
    const status = session.plugin?.mcpConnections?.state?.(server.id)?.status || "disconnected";
    for (const tool of server.toolSettings) {
      if (!tool || tool.enabled !== true || typeof tool.name !== "string") continue;
      externalTools.push({
        id: `mcp:${server.id}:${tool.name}`,
        source: "mcp",
        provider: server.name || server.id,
        name: tool.name,
        description: "",
        policy: toolPolicyOrAsk(tool.policy),
        status
      });
    }
  }
  const subpluginEntries = typeof session.plugin?.subpluginToolEntries === "function"
    ? session.plugin.subpluginToolEntries() : [];
  for (const tool of subpluginEntries) {
    const fullName = tool?.definition?.function?.name;
    const configured = fullName ? settings.subpluginTools?.[fullName] : null;
    if (configured?.enabled !== true) continue;
    externalTools.push({
      id: `subplugin:${fullName}`,
      source: "subplugin",
      provider: tool.subplugin?.providerName || "Subplugin",
      name: tool.subplugin?.toolName || fullName,
      description: tool.definition?.function?.description || "",
      policy: toolPolicyOrAsk(configured.policy),
      status: "connected"
    });
  }
  return {
    defaultToolPolicy,
    bypassAskPolicies: session.bypassAskPolicies,
    piiScanEnabled: settings.piiScanEnabled === true,
    overrideCount: builtinTools.filter(tool => tool.sessionPolicy !== null).length,
    builtinTools,
    externalTools
  };
}

function noteDefaultsSummary(session) {
  const settings = session.plugin.settings;
  const configuredRules = Array.isArray(settings.piiRules) ? settings.piiRules : DEFAULT_PII_RULES;
  const ruleNames = new Map(configuredRules.map(rule => [rule.id, rule.name]));
  const byPath = new Map();
  const addEntry = (path, ruleId, action) => {
    let group = byPath.get(path);
    if (!group) {
      group = { path, unredactedOrigins: [...(session.unredactedDisclosures.get(path) || [])], rules: [] };
      byPath.set(path, group);
    }
    if (!group.rules.some(item => item.ruleId === ruleId)) {
      group.rules.push({ ruleId, ruleName: ruleNames.get(ruleId) || ruleId, action });
    }
  };
  for (const [path, actions] of session.notePiiActions || []) {
    for (const [ruleId, action] of actions) addEntry(path, ruleId, action);
  }
  for (const [path, rules] of session.silencedPiiRules || []) {
    for (const ruleId of rules) addEntry(path, ruleId, "allow");
  }
  const notes = [...byPath.values()];
  const counts = { allow: 0, redact: 0, block: 0 };
  let ruleCount = 0;
  for (const note of notes) {
    for (const rule of note.rules) {
      ruleCount++;
      if (rule.action in counts) counts[rule.action]++;
    }
  }
  const activeNotePath = session.plugin?.app?.workspace?.getActiveFile?.()?.path || "";
  const vaultFiles = typeof session.plugin?.app?.vault?.getMarkdownFiles === "function"
    ? session.plugin.app.vault.getMarkdownFiles().map(file => file.path).sort((a, b) => a.localeCompare(b))
    : [];
  const availableNotes = [...new Set([
    ...(activeNotePath ? [activeNotePath] : []),
    ...notes.map(note => note.path),
    ...vaultFiles
  ])];
  const availableRules = configuredRules
    .filter(rule => typeof rule?.id === "string" && rule.id)
    .map(rule => ({ id: rule.id, name: rule.name || rule.id }));
  return {
    piiScanEnabled: settings.piiScanEnabled === true,
    noteCount: notes.length,
    ruleCount,
    counts,
    notes,
    activeNotePath,
    availableNotes,
    availableRules
  };
}

function chatModelOptions(settings) {
  const providers = Array.isArray(settings?.modelProviders) ? settings.modelProviders : [];
  const withChat = providers.filter(provider => Array.isArray(provider.chatModels) && provider.chatModels.length);
  const multipleProviders = withChat.length > 1;
  const options = [];
  for (const provider of withChat) {
    for (const model of provider.chatModels) {
      options.push({
        value: modelChoiceValue(provider.id, model),
        label: multipleProviders ? `${provider.name}: ${model}` : model,
        title: `${provider.name}: ${model}`
      });
    }
  }
  if (!options.length && settings?.chatModel) {
    options.push({ value: "", label: settings.chatModel, title: settings.chatModel });
  }
  return options;
}

module.exports = { toolActionsSummary, noteDefaultsSummary, chatModelOptions };
