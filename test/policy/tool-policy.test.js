const test = require("node:test");
const assert = require("node:assert/strict");
const { getToolPolicy, checkToolCallPolicy } = require("../../src/policy/tool-policy");

test("unknown tool policies default to Ask, ask_user defaults to Allow, and Deny cannot be approved", async () => {
  assert.equal(getToolPolicy({}, "vault_read_file"), "ask");
  assert.equal(getToolPolicy({}, "ask_user"), "allow");
  assert.equal(getToolPolicy({ toolPolicies: { ask_user: "ask" } }, "ask_user"), "ask");
  assert.equal(getToolPolicy({ defaultToolPolicy: "allow" }, "vault_read_file"), "allow");
  assert.equal(getToolPolicy({ defaultToolPolicy: "bogus" }, "vault_read_file"), "ask");
  assert.equal(getToolPolicy({ defaultToolPolicy: "allow", toolPolicies: { vault_read_file: "deny" } }, "vault_read_file"), "deny");
  assert.equal(getToolPolicy({ defaultToolPolicy: "allow", toolPolicies: { vault_read_file: "invalid" } }, "vault_read_file"), "ask");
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
