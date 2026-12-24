const { ALL_VAULT_CONTENT, DEFAULT_PII_RULES, validatePiiRules } = require("../policy/pii-rules");
const { findSensitiveContent, summarizeSensitiveContent } = require("../policy/pii-scan");
const { TOOL_DEFINITIONS } = require("../tools/tool-catalog");
const { parseBaseUrl } = require("../models/http");
const { isLoopbackHost } = require("../shared/loopback");
const { scanDlp } = require("../policy/llm-dlp");

// Same definition of "local" as API keys and MCP URLs use; LAN addresses count as remote.
function isLocalEmbeddingEndpoint(base) {
  return isLoopbackHost(parseBaseUrl(base, "Embedding endpoint").hostname);
}

async function approveEmbedding(settings, texts, source, requestApproval, { signal } = {}) {
  if (isLocalEmbeddingEndpoint(settings.embeddingUrl)) return true;
  const rules = validatePiiRules(settings.piiRules || DEFAULT_PII_RULES,
    TOOL_DEFINITIONS.map(tool => tool.function.name), { allowEmptyPatterns: true })
    .filter(rule => rule.targets.includes(ALL_VAULT_CONTENT));
  const findings = findSensitiveContent(texts, rules);
  const summary = [...summarizeSensitiveContent(findings), ...await scanDlp(settings, texts, { signal })];
  if (!summary.length) return true;
  if (typeof requestApproval !== "function") return false;
  return await requestApproval({
    source, destination: new URL(settings.embeddingUrl).origin, rules: summary
  }) === true;
}

module.exports = { approveEmbedding, isLocalEmbeddingEndpoint };
