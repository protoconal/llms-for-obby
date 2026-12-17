const { DEFAULT_MAX_TOOL_CALLS } = require("./constants");
const { DEFAULT_PII_RULES } = require("./tool-policy");
const { getToolDefinitions } = require("./tools");

const TOOL_NAMES = getToolDefinitions().map(tool => tool.function.name);
const DEFAULTS = {
  chatProvider: "ollama",
  chatUrl: "http://127.0.0.1:11434",
  chatModel: "llama3.2",
  chatKey: "",
  chatMaxTokens: 0,
  chatContextTokens: 0,
  maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
  bypassToolCallLimit: false,
  toolPolicies: Object.fromEntries(TOOL_NAMES.map(name => [name, "ask"])),
  piiScanEnabled: true,
  piiRules: DEFAULT_PII_RULES.map(rule => ({ ...rule, targets: [...rule.targets] })),
  embeddingProvider: "ollama",
  embeddingUrl: "http://127.0.0.1:11434",
  embeddingModel: "nomic-embed-text",
  embeddingKey: "",
  chromaUrl: "http://127.0.0.1:8000",
  chromaTenant: "default_tenant",
  chromaDatabase: "default_database",
  collection: "obsidian-notes",
  vectorStore: "local",
  useRetrieval: true,
  autoIndexHours: 1,
  fullReindexDays: 7
};

// Numeric settings are positive numbers; anything else means "unset" (0).
function parsePositiveNumber(value, integer = false) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? (integer ? Math.floor(n) : n) : 0;
}

module.exports = { DEFAULTS, TOOL_NAMES, parsePositiveNumber };
