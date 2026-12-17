const { RE2 } = require("re2-wasm");

const ALL_VAULT_CONTENT = "all_vault_content";
const TOOL_POLICY_VALUES = ["ask", "allow", "deny"];
const MAX_PII_RULES = 100;
const MAX_RULE_PATTERN_LENGTH = 500;

const DEFAULT_PII_RULES = [
  {
    id: "email-address",
    name: "Email address",
    pattern: String.raw`\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "phone-number",
    name: "North American phone number",
    pattern: String.raw`\b(?:\+?1[ .-]?)?(?:\([0-9]{3}\)|[0-9]{3})[ .-]?[0-9]{3}[ .-]?[0-9]{4}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "street-address",
    name: "Street address",
    pattern: String.raw`(?i)\b[0-9]{1,6}\s+[a-z0-9.'-]+(?:\s+[a-z0-9.'-]+){0,4}\s+(?:street|st|avenue|ave|road|rd|drive|dr|lane|ln|boulevard|blvd|court|ct|crescent|cres|way)\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "canadian-postal-code",
    name: "Canadian postal code",
    pattern: String.raw`(?i)\b[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z][ -]?[0-9][ABCEGHJ-NPRSTV-Z][0-9]\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "us-ssn",
    name: "US Social Security number",
    pattern: String.raw`\b[0-9]{3}-[0-9]{2}-[0-9]{4}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "canadian-sin",
    name: "Canadian Social Insurance Number",
    pattern: String.raw`\b[0-9]{3}[ -]?[0-9]{3}[ -]?[0-9]{3}\b`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "payment-card",
    name: "Payment card number",
    pattern: String.raw`\b(?:[0-9][ -]?){13,19}\b`,
    targets: [ALL_VAULT_CONTENT]
  }
].map(rule => Object.freeze({ ...rule, targets: Object.freeze(rule.targets) }));

function getToolPolicy(settings, toolName) {
  const configured = settings && settings.toolPolicies && settings.toolPolicies[toolName];
  return TOOL_POLICY_VALUES.includes(configured) ? configured : "ask";
}

async function checkToolCallPolicy(settings, toolName, args, requestPermission) {
  const policy = getToolPolicy(settings, toolName);
  if (policy === "allow") return { allowed: true, policy, reason: "allowed by policy" };
  if (policy === "deny") return { allowed: false, policy, reason: "denied by policy" };
  const allowed = typeof requestPermission === "function" &&
    await requestPermission({ toolName, args }) === true;
  return { allowed, policy, reason: allowed ? "approved by user" : "not approved" };
}

function validatePiiRules(rules, toolNames, { allowEmptyPatterns = false } = {}) {
  if (!Array.isArray(rules) || rules.length > MAX_PII_RULES) {
    throw new Error(`Privacy rules must be an array of at most ${MAX_PII_RULES} entries.`);
  }
  const allowedTargets = new Set([ALL_VAULT_CONTENT, ...toolNames]);
  const ids = new Set();
  return rules.map((rule, index) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error(`Privacy rule ${index + 1} must be an object.`);
    }
    const { id, name, pattern, targets } = rule;
    if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,100}$/.test(id) || ids.has(id)) {
      throw new Error(`Privacy rule ${index + 1} has an invalid or duplicate ID.`);
    }
    if (typeof name !== "string" || !name.trim() || name.length > 100) {
      throw new Error(`Privacy rule ${index + 1} needs a name of at most 100 characters.`);
    }
    if (typeof pattern !== "string" || pattern.length > MAX_RULE_PATTERN_LENGTH ||
        (!allowEmptyPatterns && !pattern.trim())) {
      throw new Error(`Privacy rule "${name}" needs a pattern of at most ${MAX_RULE_PATTERN_LENGTH} characters.`);
    }
    if (!Array.isArray(targets) || !targets.length ||
        targets.some(target => typeof target !== "string" || !allowedTargets.has(target)) ||
        new Set(targets).size !== targets.length ||
        (targets.includes(ALL_VAULT_CONTENT) && targets.length !== 1)) {
      throw new Error(`Privacy rule "${name}" has invalid tool targets.`);
    }
    if (pattern.trim()) {
      try { new RE2(pattern, "u"); }
      catch (error) { throw new Error(`Privacy rule "${name}" has an invalid RE2 pattern: ${error.message}`); }
    }
    ids.add(id);
    return { id, name: name.trim(), pattern, targets: [...targets] };
  });
}

function findSensitiveContent(messages, rules, approved = new WeakMap()) {
  const findings = [];
  const compiledRules = rules.filter(rule => rule.pattern.trim()).map(rule => ({
    rule, regex: new RE2(rule.pattern, "u")
  }));
  for (const message of messages) {
    const approvedRules = approved.get(message) || new Set();
    const serialized = typeof message === "string" ? message : JSON.stringify(message);
    const segments = [];
    if (message && typeof message.piiToolName === "string" && typeof message.content === "string") {
      segments.push({ toolName: message.piiToolName, text: message.content });
    }
    if (Array.isArray(message && message.tool_calls)) {
      for (const call of message.tool_calls) {
        const toolName = call && call.function && call.function.name;
        if (typeof toolName !== "string") continue;
        const args = call.function.arguments;
        segments.push({ toolName, text: typeof args === "string" ? args : JSON.stringify(args ?? {}) });
      }
    }
    for (const { rule, regex } of compiledRules) {
      if (approvedRules.has(rule.id)) continue;
      const global = rule.targets.includes(ALL_VAULT_CONTENT);
      const matched = global
        ? regex.test(serialized)
        : segments.some(segment => rule.targets.includes(segment.toolName) && regex.test(segment.text));
      if (matched) findings.push({ message, ruleId: rule.id, name: rule.name, targets: rule.targets });
    }
  }
  return findings;
}

function summarizeSensitiveContent(findings) {
  const summary = new Map();
  for (const finding of findings) {
    if (!summary.has(finding.ruleId)) summary.set(finding.ruleId, { ruleId: finding.ruleId, name: finding.name, count: 0 });
    summary.get(finding.ruleId).count++;
  }
  return [...summary.values()];
}

function exportPiiRules(rules, toolNames) {
  const validated = validatePiiRules(rules, toolNames);
  return JSON.stringify({ version: 1, rules: validated }, null, 2) + "\n";
}

function importPiiRules(serialized, currentRules, toolNames) {
  let imported;
  try { imported = JSON.parse(serialized); }
  catch (error) { throw new Error(`Could not parse privacy rules JSON: ${error.message}`); }
  if (!imported || imported.version !== 1 || !Array.isArray(imported.rules)) {
    throw new Error("Unsupported privacy rules file; expected version 1 with a rules array.");
  }
  const rules = validatePiiRules(imported.rules, toolNames);
  const merged = new Map(validatePiiRules(currentRules, toolNames, { allowEmptyPatterns: true }).map(rule => [rule.id, rule]));
  for (const rule of rules) merged.set(rule.id, rule);
  return validatePiiRules([...merged.values()], toolNames, { allowEmptyPatterns: true });
}

module.exports = {
  ALL_VAULT_CONTENT,
  DEFAULT_PII_RULES,
  TOOL_POLICY_VALUES,
  checkToolCallPolicy,
  exportPiiRules,
  findSensitiveContent,
  getToolPolicy,
  importPiiRules,
  summarizeSensitiveContent,
  validatePiiRules
};
