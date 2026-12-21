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

test("colours are not part of the rule schema: a colour on a rule is dropped by validation and never exported", () => {
  const rule = { id: "a", name: "A", pattern: "x", targets: [ALL_VAULT_CONTENT], color: "#123456" };
  const [validated] = validatePiiRules([rule], toolNames);
  assert.deepEqual(validated, { id: "a", name: "A", pattern: "x", targets: [ALL_VAULT_CONTENT] });
  assert.equal(exportPiiRules([rule], toolNames).includes("#123456"), false);
  assert.equal(importPiiRules(JSON.stringify({ version: 1, rules: [rule] }), [], toolNames)[0].color, undefined);
});

test("export has a fixed shape: version 1, two-space indent, rules in the given order, trailing newline", () => {
  const rules = [
    { id: "zeta", name: "Zeta", pattern: "z", targets: [ALL_VAULT_CONTENT] },
    { id: "alpha", name: "Alpha", pattern: "a", targets: ["vault_read_file"] }
  ];
  const json = exportPiiRules(rules, toolNames);
  assert.equal(json, JSON.stringify({ version: 1, rules }, null, 2) + "\n");
  assert.deepEqual(Object.keys(JSON.parse(json)), ["version", "rules"]);
  assert.deepEqual(JSON.parse(json).rules.map(rule => rule.id), ["zeta", "alpha"]);
});

test("import keeps rules in a stable, unsorted order: existing positions first, updates in place, new rules in file order", () => {
  const current = [
    { id: "mid", name: "Mid", pattern: "m", targets: [ALL_VAULT_CONTENT] },
    { id: "zed", name: "Zed", pattern: "z", targets: [ALL_VAULT_CONTENT] }
  ];
  const incoming = JSON.stringify({ version: 1, rules: [
    { id: "new-b", name: "New B", pattern: "b", targets: [ALL_VAULT_CONTENT] },
    { id: "zed", name: "Zed updated", pattern: "zz", targets: [ALL_VAULT_CONTENT] },
    { id: "new-a", name: "New A", pattern: "a", targets: [ALL_VAULT_CONTENT] }
  ] });
  const merged = importPiiRules(incoming, current, toolNames);
  assert.deepEqual(merged.map(rule => rule.id), ["mid", "zed", "new-b", "new-a"]);
  assert.equal(merged[1].name, "Zed updated");
  // Importing the same file again changes nothing, whatever the order.
  assert.deepEqual(importPiiRules(incoming, merged, toolNames), merged);
});

test("malformed import files are rejected with specific messages", () => {
  const rule = { id: "a", name: "A", pattern: "x", targets: [ALL_VAULT_CONTENT] };
  const reject = (text, pattern) => assert.throws(() => importPiiRules(text, [], toolNames), pattern);
  reject("{not json", /Could not parse privacy rules JSON/);
  reject("", /Could not parse privacy rules JSON/);
  reject("null", /Unsupported privacy rules file/);
  reject("[]", /Unsupported privacy rules file/);
  reject(JSON.stringify({ rules: [rule] }), /Unsupported privacy rules file/);
  reject(JSON.stringify({ version: 1 }), /Unsupported privacy rules file/);
  reject(JSON.stringify({ version: 1, rules: "nope" }), /Unsupported privacy rules file/);
  reject(JSON.stringify({ version: "1", rules: [rule] }), /Unsupported privacy rules file/);
  reject(JSON.stringify({ version: 1, rules: [rule, { ...rule, name: "Again" }] }), /invalid or duplicate ID/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, id: "bad id!" }] }), /invalid or duplicate ID/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, name: "  " }] }), /needs a name/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, pattern: "x".repeat(501) }] }), /pattern of at most 500/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, targets: [] }] }), /invalid tool targets/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, targets: ["no_such_tool"] }] }), /invalid tool targets/);
  reject(JSON.stringify({ version: 1, rules: [{ ...rule, targets: [ALL_VAULT_CONTENT, "vault_read_file"] }] }), /invalid tool targets/);
  reject(JSON.stringify({ version: 1, rules: [rule, 5] }), /must be an object/);
  reject(JSON.stringify({ version: 1, rules: Array.from({ length: 101 }, (_, index) => ({ ...rule, id: `r${index}` })) }), /at most 100/);
  // A file with no rules at all is valid and changes nothing.
  assert.deepEqual(importPiiRules(JSON.stringify({ version: 1, rules: [] }), [rule], toolNames), [rule]);
});

test("every default rule detects its typical formats and ignores look-alikes", () => {
  const detects = (id, text) => findSensitiveContent([text], DEFAULT_PII_RULES.filter(rule => rule.id === id)).length > 0;
  const cases = {
    "email-address": { yes: ["mail jane@example.com", "JANE@EXAMPLE.COM"], no: ["jane at example dot com"] },
    "phone-number": {
      yes: ["(555) 010-9999", "call (555) 010-9999 now", "(555)010-9999", "555-010-9999", "555.010.9999", "+1 555 010 9999",
        "+1 (555) 010-9999", "1-555-010-9999"],
      no: ["x5550109999y", "order 12345", "555-010-99999"]
    },
    "street-address": { yes: ["at 221 Baker Street", "12 Main St."], no: ["street 221"] },
    "canadian-postal-code": { yes: ["K1A 0B1", "k1a0b1"], no: ["D1A 0B1"] },
    "us-ssn": { yes: ["123-45-6789"], no: ["123-456-789"] },
    "canadian-sin": { yes: ["046 454 286", "046-454-286"], no: ["12 345 678"] },
    "payment-card": { yes: ["4111 1111 1111 1111", "4111-1111-1111-1111"], no: ["4111 1111"] }
  };
  assert.deepEqual(Object.keys(cases).sort(), DEFAULT_PII_RULES.map(rule => rule.id).sort(), "every default rule has cases");
  for (const [id, { yes, no }] of Object.entries(cases)) {
    for (const text of yes) assert.equal(detects(id, text), true, `${id} should match ${JSON.stringify(text)}`);
    for (const text of no) assert.equal(detects(id, text), false, `${id} should not match ${JSON.stringify(text)}`);
  }
});

test("the old phone pattern, which missed parenthesised area codes, is upgraded; customised phone rules are left alone", () => {
  const legacy = String.raw`\b(?:\+?1[ .-]?)?(?:\([0-9]{3}\)|[0-9]{3})[ .-]?[0-9]{3}[ .-]?[0-9]{4}\b`;
  const stored = { id: "phone-number", name: "North American phone number", pattern: legacy, targets: [ALL_VAULT_CONTENT] };
  const customised = { ...stored, pattern: "my-own-pattern" };
  const [upgraded, kept] = upgradeDefaultPiiRules([stored, customised]);
  assert.equal(upgraded.pattern, DEFAULT_PII_RULES.find(rule => rule.id === "phone-number").pattern);
  assert.equal(findSensitiveContent(["(555) 010-9999"], [upgraded]).length, 1);
  assert.equal(findSensitiveContent(["(555) 010-9999"], [stored]).length, 0, "the legacy pattern really did miss it");
  assert.equal(kept.pattern, "my-own-pattern");
  assert.deepEqual(upgradeDefaultPiiRules([upgraded]), [upgraded], "already-upgraded rules are unchanged");
});
