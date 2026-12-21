const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ALL_VAULT_CONTENT, DEFAULT_PII_RULES, exportPiiRules,
  importPiiRules, upgradeDefaultPiiRules, validatePiiRules
} = require("../../src/policy/pii-rules");
const { findSensitiveContent } = require("../../src/policy/pii-scan");

const toolNames = ["vault_read_file", "vault_embeddings_search"];

test("default and legacy email rules detect lowercase addresses without changing custom rules", () => {
  const legacyPattern = String.raw`\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b`;
  const legacy = { id: "email-address", name: "Email address", pattern: legacyPattern, targets: [ALL_VAULT_CONTENT] };
  const custom = { ...legacy, id: "custom" };
  const [migrated, preserved] = upgradeDefaultPiiRules([legacy, custom]);
  assert.equal(preserved.pattern, legacyPattern);
  assert.equal(findSensitiveContent(["test@example.com"], [migrated]).length, 1);
  assert.equal(findSensitiveContent(["test@example.com"], DEFAULT_PII_RULES).some(rule => rule.ruleId === "email-address"), true);
});

test("privacy-rule imports validate RE2 patterns and merge by ID", () => {
  const current = [{ id: "existing", name: "Old name", pattern: "old", targets: [ALL_VAULT_CONTENT] }];
  const serialized = exportPiiRules([
    { id: "existing", name: "Updated", pattern: "new", targets: ["vault_read_file"] },
    { id: "added", name: "Added", pattern: "extra", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  assert.deepEqual(importPiiRules(serialized, current, toolNames), [
    { id: "existing", name: "Updated", pattern: "new", targets: ["vault_read_file"] },
    { id: "added", name: "Added", pattern: "extra", targets: [ALL_VAULT_CONTENT] }
  ]);
  assert.throws(() => importPiiRules('{"version":2,"rules":[]}', current, toolNames), /Unsupported/);
  assert.throws(() => validatePiiRules([
    { id: "bad", name: "Bad", pattern: "(", targets: [ALL_VAULT_CONTENT] }
  ], toolNames), /invalid RE2 pattern/);
});
