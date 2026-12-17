const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ALL_VAULT_CONTENT, checkToolCallPolicy, exportPiiRules, findSensitiveContent,
  getToolPolicy, importPiiRules, summarizeSensitiveContent, validatePiiRules
} = require("../src/tool-policy");

const toolNames = ["vault_read_file", "vault_embeddings_search"];

test("unknown tool policies default to Ask and Deny cannot be approved", async () => {
  assert.equal(getToolPolicy({}, "vault_read_file"), "ask");
  assert.equal(getToolPolicy({ toolPolicies: { vault_read_file: "invalid" } }, "vault_read_file"), "ask");
  let prompted = 0;
  assert.deepEqual(await checkToolCallPolicy({ toolPolicies: { vault_read_file: "deny" } },
    "vault_read_file", {}, async () => { prompted++; return true; }),
  { allowed: false, policy: "deny", reason: "denied by policy" });
  assert.equal(prompted, 0);
  assert.equal((await checkToolCallPolicy({ toolPolicies: { vault_read_file: "ask" } },
    "vault_read_file", {}, async () => true)).allowed, true);
  assert.equal((await checkToolCallPolicy({ toolPolicies: { vault_read_file: "allow" } },
    "vault_read_file", {}, null)).allowed, true);
});

test("PII rules support global and per-tool arguments/results without exposing matches in summaries", () => {
  const rules = validatePiiRules([
    { id: "global", name: "Sensitive phrase", pattern: "secret-[0-9]+", targets: [ALL_VAULT_CONTENT] },
    { id: "read-only", name: "File read token", pattern: "token-[A-Z]+", targets: ["vault_read_file"] }
  ], toolNames);
  const args = { role: "assistant", tool_calls: [{ function: {
    name: "vault_read_file", arguments: JSON.stringify({ path: "token-ABC" })
  } }] };
  const result = { role: "tool", content: "secret-123 token-XYZ" };
  Object.defineProperty(result, "piiToolName", { value: "vault_read_file" });
  const findings = findSensitiveContent([
    { role: "user", content: "secret-456" }, args, result
  ], rules);
  assert.deepEqual(summarizeSensitiveContent(findings), [
    { ruleId: "global", name: "Sensitive phrase", count: 2 },
    { ruleId: "read-only", name: "File read token", count: 2 }
  ]);
  assert.equal(JSON.stringify(summarizeSensitiveContent(findings)).includes("secret-"), false);
  assert.equal(JSON.stringify(summarizeSensitiveContent(findings)).includes("token-"), false);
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
