const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { ALL_VAULT_CONTENT, DEFAULT_PII_RULES, validatePiiRules } = require("../../src/policy/pii-rules");
const { annotateFileSources, findSensitiveContent, groupMatchesByText,
  redactSensitiveContent, summarizeSensitiveContent } = require("../../src/policy/pii-scan");
const { formatMcpResult } = require("../../src/mcp/chat-tools");

const toolNames = ["vault_read_file", "vault_embeddings_search"];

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

test("deep nested JSON PII fails closed and redacts uncertain content", () => {
  let nested = "\\u0073ecret-123";
  for (let index = 0; index < 6; index++) nested = JSON.stringify({ value: nested });
  const rules = validatePiiRules([
    { id: "secret", name: "Secret", pattern: "secret-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  assert.ok(findSensitiveContent([{ role: "user", content: nested }], rules)
    .some(finding => finding.ruleId === "__pii_scan_depth_limit"));
  const [redacted] = redactSensitiveContent([{ role: "user", content: nested }], rules);
  assert.match(redacted.content, /\[PII_SCAN_DEPTH_LIMIT\]/);
  assert.doesNotMatch(redacted.content, /secret-123/);
});

test("depth warnings survive later scans and do not hide matches in sibling fields", () => {
  let nested = "ordinary text";
  for (let index = 0; index < 6; index++) nested = JSON.stringify({ value: nested });
  const message = { role: "user", content: nested };
  const other = { role: "user", content: JSON.stringify({ nested, sibling: "token-42" }) };
  const rules = validatePiiRules([
    { id: "token", name: "Token", pattern: "token-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const clean = new WeakSet();
  for (let round = 0; round < 2; round++) {
    const findings = findSensitiveContent([message, other], rules, new WeakMap(), new Map(), clean);
    assert.deepEqual(findings.map(finding => finding.ruleId),
      ["__pii_scan_depth_limit", "__pii_scan_depth_limit", "token"]);
    assert.deepEqual(findings.at(-1).matches, ["token-42"]);
  }
});

test("nested JSON PII scanning terminates and redacts numbers and object keys", () => {
  const rules = validatePiiRules([
    { id: "secret", name: "Secret", pattern: "secret", targets: [ALL_VAULT_CONTENT] },
    { id: "digits", name: "Digits", pattern: "[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const nested = JSON.stringify({ secret: "secret", count: 12345, child: JSON.stringify({ value: "secret" }) });
  assert.deepEqual(findSensitiveContent([{ role: "user", content: nested }], rules).map(finding => finding.ruleId).sort(),
    ["digits", "secret"]);
  const [redacted] = redactSensitiveContent([{ role: "user", content: nested }], rules);
  assert.equal(findSensitiveContent([redacted], rules).length, 0);
  assert.doesNotMatch(redacted.content, /secret|12345/);
});

test("redaction preserves the MCP result header and redacts nested JSON in the body", () => {
  const rules = validatePiiRules([
    { id: "token", name: "Token", pattern: "token-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const content = formatMcpResult({ content: [{ type: "text", text: JSON.stringify({ value: "token-42" }) }] });
  const message = { role: "tool", content };
  assert.deepEqual(findSensitiveContent([message], rules)[0].matches, ["token-42"]);
  const [redacted] = redactSensitiveContent([message], rules);
  const [header, body] = redacted.content.split("\n");
  assert.equal(header, content.split("\n")[0]);
  assert.equal(JSON.parse(JSON.parse(body).content[0].text).value, "[REDACTED: Token]");
});

test("JSON scanning preserves UTF-16 offsets and resumes after nested tokens", () => {
  const rules = validatePiiRules([
    { id: "secret", name: "Secret", pattern: "secret-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const nested = JSON.stringify({ value: "secret-123" });
  const content = `{"emoji":"😀","nested":${JSON.stringify(nested)},"unpaired":"\ud800","last":"secret-456"}`;
  const start = content.indexOf("secret-456");
  const message = annotateFileSources({ role: "user", content }, [
    { path: "note.md", start, end: start + "secret-456".length }
  ]);
  const [finding] = findSensitiveContent([message], rules);
  assert.deepEqual(finding.matches, ["secret-123", "secret-456"]);
  assert.deepEqual(finding.paths, ["note.md"]);
  const [redacted] = redactSensitiveContent([message], rules);
  const parsed = JSON.parse(redacted.content);
  assert.equal(JSON.parse(parsed.nested).value, "[REDACTED: Secret]");
  assert.equal(parsed.unpaired, "\ud800");
  assert.equal(parsed.last, "[REDACTED: Secret]");
});

test("JSON scanning handles tokens longer than its window with escaped quotes and supplementary characters", () => {
  const rules = validatePiiRules([
    { id: "secret", name: "Secret", pattern: "secret-[0-9]+", targets: [ALL_VAULT_CONTENT] }
  ], toolNames);
  const value = "x".repeat(1022) + "😀\"secret-456\"" + "x".repeat(1100);
  const content = JSON.stringify({ value, next: "secret-789" });
  const [redacted] = redactSensitiveContent([{ role: "user", content }], rules);
  assert.deepEqual(JSON.parse(redacted.content), {
    value: value.replace("secret-456", "[REDACTED: Secret]"),
    next: "[REDACTED: Secret]"
  });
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

test("the clean-message cache skips messages that matched nothing, but not matched or approved ones", () => {
  const rules = validatePiiRules(DEFAULT_PII_RULES, toolNames);
  const plain = { role: "user", content: "nothing sensitive" };
  const sensitive = { role: "user", content: "mail me@example.com" };
  const approvedMessage = { role: "user", content: "call 555-123-4567" };
  const approved = new WeakMap([[approvedMessage, new Set(["phone-number"])]]);
  const clean = new WeakSet();
  const findings = findSensitiveContent([plain, sensitive, approvedMessage], rules, approved, new Map(), clean);
  assert.deepEqual(findings.map(finding => finding.ruleId), ["email-address"]);
  assert.equal(clean.has(plain), true);
  assert.equal(clean.has(sensitive), false);
  assert.equal(clean.has(approvedMessage), false);
  // A message in the cache is not scanned again, so only its absence from the cache keeps it checked.
  const cachedButSensitive = { role: "user", content: "mail me@example.com" };
  clean.add(cachedButSensitive);
  assert.deepEqual(findSensitiveContent([cachedButSensitive], rules, new WeakMap(), new Map(), clean), []);
});
