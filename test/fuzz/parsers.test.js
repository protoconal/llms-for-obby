const test = require("node:test");
const assert = require("node:assert/strict");
const { fc, fuzzOptions } = require("../../test-support/fuzz");
const { compileMcpInputSchema } = require("../../src/mcp/schema");
const { DEFAULT_PII_RULES, importPiiRules, validatePiiRules } = require("../../src/policy/pii-rules");
const { findSensitiveContent, redactSensitiveContent } = require("../../src/policy/pii-scan");
const { searchNotes } = require("../../src/vault/search");

const jsonValue = fc.json({ maxDepth: 5 }).map(text => JSON.parse(text));
// Schema-shaped objects reach AJV compilation far more often than arbitrary JSON does.
const schemaLike = fc.letrec(tie => ({
  node: fc.record({
    type: fc.option(fc.constantFrom("object", "array", "string", "number", "integer", "boolean", "null", "bogus"), { nil: undefined }),
    properties: fc.option(fc.dictionary(fc.string({ maxLength: 6 }), tie("node"), { maxKeys: 3 }), { nil: undefined }),
    items: fc.option(tie("node"), { nil: undefined }),
    required: fc.option(fc.array(fc.string({ maxLength: 6 }), { maxLength: 3 }), { nil: undefined }),
    enum: fc.option(fc.array(jsonValue, { maxLength: 4 }), { nil: undefined }),
    minLength: fc.option(fc.integer({ min: -2, max: 10 }), { nil: undefined }),
    maximum: fc.option(fc.double(), { nil: undefined }),
    additionalProperties: fc.option(fc.boolean(), { nil: undefined })
  }).map(node => JSON.parse(JSON.stringify(node)))
})).node;

test("fuzz: MCP input schemas and arguments only ever fail with the documented errors", () => {
  fc.assert(fc.property(fc.oneof(jsonValue, schemaLike), jsonValue, (schema, args) => {
    let validate;
    try { validate = compileMcpInputSchema(schema); }
    catch (error) { return error instanceof Error && error.message.startsWith("Invalid MCP input schema"); }
    try { return validate(args) === args; }
    catch (error) { return error instanceof Error && error.message.startsWith("Invalid MCP arguments"); }
  }), fuzzOptions());
});

test("fuzz: MCP schema compilation rejects prototype-polluting and non-JSON input", () => {
  const polluted = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"}}}');
  assert.throws(() => compileMcpInputSchema(polluted), /Invalid MCP input schema/);
  const validate = compileMcpInputSchema({ type: "object", additionalProperties: false });
  assert.throws(() => validate(JSON.parse('{"__proto__":{"polluted":true}}')), /Invalid MCP arguments/);
  assert.equal({}.polluted, undefined);
  fc.assert(fc.property(fc.anything({ withBigInt: true, withDate: true, withMap: true, withSet: true, withTypedArray: true,
    withNullPrototype: true, withObjectString: true, withSparseArray: true }), value => {
    try { compileMcpInputSchema(value); return true; }
    catch (error) { return error instanceof Error && error.message.startsWith("Invalid MCP input schema"); }
  }), fuzzOptions(300));
});

const toolNames = ["vault_read_file", "vault_embeddings_search"];

test("fuzz: user-supplied privacy patterns are accepted or rejected without hanging the scanner", () => {
  fc.assert(fc.property(fc.string({ maxLength: 120 }), fc.string({ maxLength: 2000 }), (pattern, text) => {
    const rule = { id: "fuzz", name: "Fuzz", pattern, targets: ["all_vault_content"] };
    let rules;
    try { rules = validatePiiRules([rule], toolNames); }
    catch (error) { return error instanceof Error; }
    const started = performance.now();
    findSensitiveContent([{ role: "user", content: text }], rules);
    return performance.now() - started < 2000;
  }), fuzzOptions(300));
});

test("fuzz: backtracking-prone patterns stay linear on adversarial input", () => {
  const rules = validatePiiRules([{ id: "redos", name: "ReDoS", pattern: "(a+)+$", targets: ["all_vault_content"] }], toolNames);
  const started = performance.now();
  findSensitiveContent([{ role: "user", content: "a".repeat(50000) + "!" }], rules);
  assert.ok(performance.now() - started < 2000);
});

test("fuzz: default privacy rules never throw and redaction removes every reported match", () => {
  const rules = validatePiiRules(DEFAULT_PII_RULES, toolNames);
  const noisy = fc.array(fc.oneof(
    fc.string({ maxLength: 30 }),
    fc.constantFrom("a@b.co", "416-929-3021", "5010 2900 0290 3092", "123-45-6789", " ", "\n", "\t", "{", "}", "\"")
  ), { maxLength: 12 }).map(parts => parts.join(" "));
  fc.assert(fc.property(noisy, content => {
    const messages = [{ role: "user", content }];
    findSensitiveContent(messages, rules);
    const redacted = redactSensitiveContent(messages, rules);
    return redacted.length === 1 && typeof redacted[0].content === "string" &&
      findSensitiveContent(redacted, rules).length === 0;
  }), fuzzOptions());
});

test("fuzz: imported privacy rule files are validated or rejected with an Error", () => {
  fc.assert(fc.property(fc.oneof(fc.string({ maxLength: 200 }), jsonValue.map(value => JSON.stringify(value)),
    fc.array(fc.record({ id: fc.string({ maxLength: 8 }), name: fc.string({ maxLength: 8 }), pattern: fc.string({ maxLength: 20 }),
      targets: fc.array(fc.string({ maxLength: 8 }), { maxLength: 2 }) }), { maxLength: 4 })
      .map(rules => JSON.stringify({ version: 1, rules }))), serialized => {
    try { importPiiRules(serialized, [], toolNames); return true; }
    catch (error) { return error instanceof Error; }
  }), fuzzOptions());
});

test("fuzz: note search treats any query as literal text", async () => {
  const vault = {
    getMarkdownFiles: () => [{ path: "a.md" }],
    cachedRead: async () => "alpha (beta) [gamma] .* $^ \\ \ud800 text"
  };
  await fc.assert(fc.asyncProperty(fc.string({ unit: "binary", maxLength: 60 }), async query => {
    const results = await searchNotes(vault, query);
    return results.length === 0 || (query.trim() !== "" && results[0].excerpt.length > 0);
  }), fuzzOptions(300));
});
