const test = require("node:test");
const assert = require("node:assert/strict");
const { compiledRe2 } = require("../../src/policy/re2-cache");
const { DEFAULT_PII_RULES } = require("../../src/policy/pii-rules");
const { findSensitiveContent } = require("../../src/policy/pii-scan");

test("compiled RE2 patterns are shared and the least recently used are released", () => {
  const first = compiledRe2("cache-first-[a-z]+");
  assert.equal(compiledRe2("cache-first-[a-z]+"), first);
  for (let i = 0; i < 300; i++) compiledRe2(`cache-fill-${i}-[a-z]+`);
  const recompiled = compiledRe2("cache-first-[a-z]+");
  assert.notEqual(recompiled, first);
  assert.equal(recompiled.test("cache-first-abc"), true);
});

test("repeated privacy scans do not exhaust the fixed RE2 wasm heap", () => {
  const messages = [{ role: "user", content: "write to someone@example.com" }];
  let findings;
  for (let i = 0; i < 3000; i++) findings = findSensitiveContent(messages, DEFAULT_PII_RULES);
  assert.ok(findings.length > 0);
});
