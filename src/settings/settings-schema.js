const { DEFAULT_MAX_TOOL_CALLS } = require("../shared/constants");
const { DEFAULT_PII_RULES } = require("../policy/pii-rules");
const { DLP_DEFAULTS } = require("../shared/constants");
const { getToolDefinitions } = require("../tools/tool-catalog");

const TOOL_NAMES = getToolDefinitions().map(tool => tool.function.name);
const PANEL_TEXT_SIZES = [85, 100, 115, 130, 150, 175, 200];
const DEFAULTS = {
  panelTextSize: 100,
  chatProvider: "ollama",
  chatUrl: "http://127.0.0.1:11434",
  chatModel: "llama3.2",
  chatKey: "",
  chatMaxTokens: 0,
  testChatMaxTokens: 256,
  chatContextTokens: 0,
  requestTimeoutSeconds: 600,
  maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
  bypassToolCallLimit: false,
  suppressRequestLimitWarnings: false,
  includeToolCallsInExport: true,
  streamChatResponses: false,
  defaultToolPolicy: "ask",
  toolPolicies: Object.fromEntries(TOOL_NAMES.map(name => [name, name === "ask_user" ? "allow" : "ask"])),
  subpluginTools: {},
  piiScanEnabled: true,
  ...DLP_DEFAULTS,
  piiRules: DEFAULT_PII_RULES.map(rule => ({ ...rule, targets: [...rule.targets] })),
  piiRuleColors: {},
  remoteMediaAllowedHosts: [],
  mcpServers: [],
  localMcpTools: [],
  embeddingProvider: "ollama",
  embeddingUrl: "http://127.0.0.1:11434",
  embeddingModel: "nomic-embed-text",
  embeddingKey: "",
  testEmbeddingDocument: "This is a connection test.",
  testEmbeddingQuery: "connection test",
  chromaUrl: "http://127.0.0.1:8000",
  chromaToken: "",
  chromaTenant: "default_tenant",
  chromaDatabase: "default_database",
  collection: "obsidian-notes",
  vectorStore: "local",
  sqliteBinarySearch: true,
  textSearchMaxFileMB: 2,
  textSearchLargeFileFallbacks: ["embeddings", "javascript"],
  includeBinaryFiles: false,
  tesseractPath: "",
  pdftotextPath: "",
  pdftoppmPath: "",
  useRetrieval: true,
  autoIndexHours: 1,
  fullReindexDays: 7
};

// Hostnames whose low-risk media in chat replies loads without review: lowercase, unique, no scheme, port or path.
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
function sanitizeHostList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(host => typeof host === "string").map(host => host.trim().toLowerCase())
    .filter(host => HOSTNAME.test(host)))];
}

// Numeric settings are positive numbers; anything else means "unset" (0).
function parsePositiveNumber(value, integer = false) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? (integer ? Math.floor(n) : n) : 0;
}

module.exports = { DEFAULTS, PANEL_TEXT_SIZES, TOOL_NAMES, parsePositiveNumber, sanitizeHostList };
