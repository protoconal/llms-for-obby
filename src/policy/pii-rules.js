const { compiledRe2 } = require("../shared/re2-cache");
const { persistedDynamicTargets } = require("./privacy-targets");

const ALL_VAULT_CONTENT = "all_vault_content";
const MAX_PII_RULES = 100;
const MAX_RULE_PATTERN_LENGTH = 500;
// \b cannot match before "(", so a parenthesised area code is matched by its own alternative instead of a leading \b.
const LEGACY_PHONE_PATTERN = String.raw`\b(?:\+?1[ .-]?)?(?:\([0-9]{3}\)|[0-9]{3})[ .-]?[0-9]{3}[ .-]?[0-9]{4}\b`;
const PHONE_PATTERN = String.raw`(?:\b(?:\+?1[ .-]?)?[0-9]{3}|(?:\+?1[ .-]?)?\([0-9]{3}\))[ .-]?[0-9]{3}[ .-]?[0-9]{4}\b`;
const LEGACY_EMAIL_PATTERN = String.raw`\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`;

const DEFAULT_PII_RULES = [
  {
    id: "email-address",
    name: "Email address",
    pattern: `(?i)${LEGACY_EMAIL_PATTERN}`,
    targets: [ALL_VAULT_CONTENT]
  },
  {
    id: "phone-number",
    name: "North American phone number",
    pattern: PHONE_PATTERN,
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

function upgradeDefaultPiiRules(rules) {
  if (!Array.isArray(rules)) return rules;
  return rules.map(rule => {
    if (rule?.id === "email-address" && rule.pattern === LEGACY_EMAIL_PATTERN) return { ...rule, pattern: `(?i)${LEGACY_EMAIL_PATTERN}` };
    if (rule?.id === "phone-number" && rule.pattern === LEGACY_PHONE_PATTERN) return { ...rule, pattern: PHONE_PATTERN };
    return rule;
  });
}

function validatePiiRules(rules, toolNames, { allowEmptyPatterns = false } = {}) {
  if (!Array.isArray(rules) || rules.length > MAX_PII_RULES) {
    throw new Error(`Privacy rules must be an array of at most ${MAX_PII_RULES} entries.`);
  }
  const allowedTargets = new Set([ALL_VAULT_CONTENT, ...toolNames, ...persistedDynamicTargets(rules)]);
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
      try { compiledRe2(pattern); }
      catch (error) { throw new Error(`Privacy rule "${name}" has an invalid RE2 pattern: ${error.message}`, { cause: error }); }
    }
    ids.add(id);
    return { id, name: name.trim(), pattern, targets: [...targets] };
  });
}

function exportPiiRules(rules, toolNames) {
  const validated = validatePiiRules(rules, toolNames);
  return JSON.stringify({ version: 1, rules: validated }, null, 2) + "\n";
}

function importPiiRules(serialized, currentRules, toolNames) {
  let imported;
  try { imported = JSON.parse(serialized); }
  catch (error) { throw new Error(`Could not parse privacy rules JSON: ${error.message}`, { cause: error }); }
  if (!imported || imported.version !== 1 || !Array.isArray(imported.rules)) {
    throw new Error("Unsupported privacy rules file; expected version 1 with a rules array.");
  }
  const rules = validatePiiRules(imported.rules, toolNames);
  const merged = new Map(validatePiiRules(currentRules, toolNames, { allowEmptyPatterns: true }).map(rule => [rule.id, rule]));
  for (const rule of rules) merged.set(rule.id, rule);
  return validatePiiRules([...merged.values()], toolNames, { allowEmptyPatterns: true });
}

module.exports = {
  ALL_VAULT_CONTENT, DEFAULT_PII_RULES, upgradeDefaultPiiRules,
  validatePiiRules, exportPiiRules, importPiiRules
};
