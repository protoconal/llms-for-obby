const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  ALL_VAULT_CONTENT, DEFAULT_PII_RULES, exportPiiRules,
  importPiiRules, upgradeDefaultPiiRules, validatePiiRules
} = require("../../src/policy/pii-rules");
const { getToolPolicy, checkToolCallPolicy } = require("../../src/policy/tool-policy");
const { annotateFileSources, findSensitiveContent, groupMatchesByText,
  redactSensitiveContent, summarizeSensitiveContent } = require("../../src/policy/pii-scan");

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

test("PII detection handles newline- and tab-prefixed matches in plain text and JSON tool payloads", () => {
  const cardRule = DEFAULT_PII_RULES.find(rule => rule.id === "payment-card");
  const noteText = "[1] pii test.md\n416-929-3021\n\n5010 2900 0290 3092";
  const start = noteText.indexOf("416-929-3021");
  const activeNote = annotateFileSources({ role: "system", content: noteText }, [
    { path: "pii test.md", start, end: noteText.length }
  ]);
  const noteFindings = findSensitiveContent([activeNote], [cardRule]);
  assert.equal(noteFindings.length, 1);
  assert.deepEqual(noteFindings[0].matches, ["5010 2900 0290 3092"]);
  assert.deepEqual(noteFindings[0].paths, ["pii test.md"]);
  assert.equal(findSensitiveContent([activeNote], [cardRule], new WeakMap(),
    new Map([["pii test.md", new Set(["payment-card"])]])).length, 0);

  const filePayload = JSON.stringify({
    path: "pii test.md", offset: 0, text: "416-929-3021\n\t5010 2900 0290 3092", nextOffset: null
  });
  const textField = `"text":${JSON.stringify("416-929-3021\n\t5010 2900 0290 3092")}`;
  const textStart = filePayload.indexOf(textField) + '"text":"'.length;
  const textEnd = textStart + JSON.stringify("416-929-3021\n\t5010 2900 0290 3092").length - 2;
  const readResult = annotateFileSources({ role: "tool", content: filePayload }, [
    { path: "pii test.md", start: textStart, end: textEnd }
  ]);
  Object.defineProperty(readResult, "piiToolName", { value: "vault_read_file" });
  const readFindings = findSensitiveContent([readResult], [cardRule]);
  assert.equal(readFindings.length, 1);
  assert.deepEqual(readFindings[0].matches, ["5010 2900 0290 3092"]);
  assert.deepEqual(readFindings[0].paths, ["pii test.md"]);
  assert.equal(findSensitiveContent([readResult], [cardRule], new WeakMap(),
    new Map([["pii test.md", new Set(["payment-card"])]])).length, 0);
  const targeted = { ...cardRule, targets: ["vault_read_file"] };
  assert.equal(findSensitiveContent([readResult], [targeted]).length, 1);

  const toolCall = { role: "assistant", tool_calls: [{ function: {
    name: "vault_obsidian_search", arguments: JSON.stringify({ query: "line1\n5010 2900 0290 3092" })
  } }] };
  assert.equal(findSensitiveContent([toolCall], [cardRule]).length, 1);

  const [redactedNote] = redactSensitiveContent([activeNote], [cardRule]);
  assert.equal(redactedNote.content, "[1] pii test.md\n416-929-3021\n\n[REDACTED: Payment card number]");
  assert.equal(activeNote.content, noteText);
  assert.equal(findSensitiveContent([redactedNote], [cardRule]).length, 0);

  const [redactedRead] = redactSensitiveContent([readResult], [cardRule]);
  assert.deepEqual(JSON.parse(redactedRead.content), {
    path: "pii test.md", offset: 0, text: "416-929-3021\n\t[REDACTED: Payment card number]", nextOffset: null
  });
  assert.equal(findSensitiveContent([redactedRead], [cardRule]).length, 0);

  const [silencedNote] = redactSensitiveContent([activeNote], [cardRule], new WeakMap(),
    new Map([["pii test.md", new Set(["payment-card"])]]));
  assert.equal(silencedNote.content, noteText);
});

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

test("PII rules support global and per-tool arguments/results and count findings per rule", () => {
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
  assert.deepEqual(summarizeSensitiveContent(findings).map(({ ruleId, name, count }) => ({ ruleId, name, count })), [
    { ruleId: "global", name: "Sensitive phrase", count: 2 },
    { ruleId: "read-only", name: "File read token", count: 2 }
  ]);
});

test("PII findings carry matched text for the approval prompt, grouped by text with the rules it breaks", () => {
  const rules = validatePiiRules([
    { id: "global", name: "Sensitive phrase", pattern: "secret-[0-9]+", targets: [ALL_VAULT_CONTENT] },
    { id: "digits", name: "Any digits", pattern: "[0-9]+", targets: [ALL_VAULT_CONTENT] },
    { id: "read-only", name: "File read token", pattern: "token-[A-Z]+", targets: ["vault_read_file"] }
  ], toolNames);
  const args = { role: "assistant", tool_calls: [{ function: {
    name: "vault_read_file", arguments: JSON.stringify({ path: "token-ABC" })
  } }] };
  const result = { role: "tool", content: "secret-123 token-XYZ" };
  Object.defineProperty(result, "piiToolName", { value: "vault_read_file" });
  const summary = summarizeSensitiveContent(findSensitiveContent([
    { role: "user", content: "secret-456 and secret-456 again" }, args, result
  ], rules));
  const byId = Object.fromEntries(summary.map(rule => [rule.ruleId, rule]));
  assert.deepEqual(byId.global.matches, ["secret-456", "secret-123"]);
  assert.deepEqual(byId["read-only"].matches, ["token-ABC", "token-XYZ"]);
  const groups = groupMatchesByText(summary);
  assert.deepEqual(groups.find(group => group.text === "456").rules, ["Any digits"]);
  assert.ok(groups.every(group => group.rules.length >= 1));
  assert.deepEqual(groups.find(group => group.text === "secret-456").rules, ["Sensitive phrase"]);
});

test("PII approval summaries include nearby text context", () => {
  const rules = validatePiiRules([
    { id: "word", name: "Sensitive word", pattern: "token-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const summary = summarizeSensitiveContent(findSensitiveContent([
    { role: "user", content: "Before the match token-123 after the match" }
  ], rules));
  assert.equal(summary[0].matches[0], "token-123");
  assert.match(summary[0].contexts[0], /Before the match token-123 after the match/);
  assert.deepEqual(groupMatchesByText(summary)[0].contexts, [summary[0].contexts[0]]);
});

test("file silencing applies only to the selected rule and attributed text", () => {
  const rules = validatePiiRules([
    { id: "token", name: "Token", pattern: "secret", targets: [ALL_VAULT_CONTENT] },
    { id: "other", name: "Other", pattern: "secret", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const content = "😀 first secret second secret outside secret";
  const first = content.indexOf("secret");
  const second = content.indexOf("secret", first + 1);
  const message = annotateFileSources({ role: "system", content }, [
    { path: "one.md", start: first, end: first + 6 },
    { path: "two.md", start: second, end: second + 6 }
  ]);
  const silenced = new Map([["one.md", new Set(["token"])]]);
  const findings = findSensitiveContent([message], rules, new WeakMap(), silenced);
  assert.deepEqual(findings.find(f => f.ruleId === "token").paths, ["two.md"]);
  assert.deepEqual(findings.find(f => f.ruleId === "other").paths, ["one.md", "two.md"]);
  assert.equal(JSON.stringify(message).includes("piiFileSources"), false);
  assert.equal(findSensitiveContent([{ role: "user", content: "secret" }], [rules[0]], new WeakMap(), silenced).length, 1);
  const mixed = annotateFileSources({ role: "system", content: "secret secret" }, [
    { path: "one.md", start: 0, end: 6 }
  ]);
  assert.deepEqual(findSensitiveContent([mixed], [rules[0]], new WeakMap(), silenced)[0].paths, []);
});

test("built-in PII rules scan synthetic and imported test-vault notes", () => {
  const vault = join(__dirname, "../fixtures/vault");
  const scan = file => findSensitiveContent([{ role: "user", content: readFileSync(join(vault, file), "utf8") }], DEFAULT_PII_RULES);
  const synthetic = scan("Synthetic PII.md").map(finding => finding.ruleId).sort();
  assert.deepEqual(synthetic, DEFAULT_PII_RULES.map(rule => rule.id).sort());
  assert.deepEqual(scan("Ordinary note.md"), []);
  for (const book of ["the-souls-of-black-folk-gutenberg-text.md", "democracy-in-america-volume-1-gutenberg-text.md"]) {
    assert.ok(scan(`imports/${book}`).some(finding => finding.ruleId === "phone-number"));
  }
});

test("tool-targeted rules silence only attributed tool result text", () => {
  const rules = validatePiiRules([
    { id: "token", name: "Token", pattern: "secret", targets: ["vault_read_file"] }
  ], toolNames);
  const message = annotateFileSources({ role: "tool", content: "secret secret" }, [
    { path: "one.md", start: 0, end: 6 },
    { path: "two.md", start: 7, end: 13 }
  ]);
  Object.defineProperty(message, "piiToolName", { value: "vault_read_file" });
  const findings = findSensitiveContent([message], rules, new WeakMap(), new Map([["one.md", new Set(["token"])]]));
  assert.deepEqual(findings[0].paths, ["two.md"]);
});

test("PII matches are capped and truncated for display", () => {
  const rules = validatePiiRules([{ id: "word", name: "Word", pattern: "w[0-9]+", targets: [ALL_VAULT_CONTENT] },
    { id: "long", name: "Long", pattern: "L{200}", targets: [ALL_VAULT_CONTENT] }], toolNames);
  const text = Array.from({ length: 8 }, (_, i) => `w${i}`).join(" ") + " " + "L".repeat(200);
  const summary = summarizeSensitiveContent(findSensitiveContent([{ role: "user", content: text }], rules));
  const word = summary.find(rule => rule.ruleId === "word");
  assert.equal(word.matches.length, 5);
  assert.equal(word.moreMatches, true);
  const long = summary.find(rule => rule.ruleId === "long");
  assert.equal(long.matches[0].length, 121);
  assert.ok(long.matches[0].endsWith("…"));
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
