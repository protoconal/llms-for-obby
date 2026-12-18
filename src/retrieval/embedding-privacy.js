const { isIP } = require("node:net");
const { ALL_VAULT_CONTENT, DEFAULT_PII_RULES, findSensitiveContent, summarizeSensitiveContent, validatePiiRules } = require("../policy/tool-policy");
const { TOOL_DEFINITIONS } = require("../tools/tools");

function privateIpv4(address) {
  const [a, b] = address.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isLocalEmbeddingEndpoint(base) {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Embedding endpoint must be an HTTP(S) URL without credentials, query, or fragment.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const family = isIP(host);
  if (family === 4) return privateIpv4(host);
  if (family === 6) {
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
      return privateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  return false;
}

async function approveEmbedding(settings, texts, source, requestApproval) {
  if (isLocalEmbeddingEndpoint(settings.embeddingUrl)) return true;
  const rules = validatePiiRules(settings.piiRules || DEFAULT_PII_RULES,
    TOOL_DEFINITIONS.map(tool => tool.function.name), { allowEmptyPatterns: true })
    .filter(rule => rule.targets.includes(ALL_VAULT_CONTENT));
  const findings = findSensitiveContent(texts, rules);
  if (!findings.length) return true;
  if (typeof requestApproval !== "function") return false;
  return await requestApproval({
    source, destination: new URL(settings.embeddingUrl).origin, rules: summarizeSensitiveContent(findings)
  }) === true;
}

module.exports = { approveEmbedding, isLocalEmbeddingEndpoint };
