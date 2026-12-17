const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../test-support/obsidian-mock");

const mocks = { obsidian: createObsidianMock() };
const { availableTools, toolByName, getToolDefinitions, chatInputEstimate } = requireWithMocks("src/tools", mocks);
const { DEFAULTS, parsePositiveNumber } = requireWithMocks("src/settings-schema", mocks);
const { CollectionMismatchError, signatureOf, describeEmbedding } = requireWithMocks("src/collection-signature", mocks);

test("tool registry exposes only tools with a handler and validates arguments per tool", () => {
  assert.deepEqual(availableTools({}), []);
  assert.deepEqual(availableTools({ readFile() {}, askUser() {} }).map(tool => tool.function.name), ["vault_read_file", "ask_user"]);
  assert.ok(chatInputEstimate([], { readFile() {} }) > chatInputEstimate([]));
  assert.equal(getToolDefinitions().length, 6);
  assert.equal(toolByName("ask_user").interactive, true);
  assert.equal(toolByName("vault_read_file").parse({ path: "a.md" }).offset, 0);
  assert.throws(() => toolByName("vault_obsidian_search").parse({ query: "" }), /invalid vault search/);
  assert.equal(toolByName("unknown"), undefined);
  assert.deepEqual(Object.keys(DEFAULTS.toolPolicies), getToolDefinitions().map(tool => tool.function.name));
});

test("numeric settings accept only positive numbers", () => {
  assert.equal(parsePositiveNumber("12.7"), 12.7);
  assert.equal(parsePositiveNumber("12.7", true), 12);
  for (const bad of ["", "abc", "-1", "0", "Infinity"]) assert.equal(parsePositiveNumber(bad), 0);
});

test("collection signatures describe embeddings and mismatches share one error type", () => {
  const current = signatureOf({ embeddingProvider: "ollama", embeddingUrl: "http://x", embeddingModel: "m" });
  const other = signatureOf({ embeddingProvider: "ollama", embeddingUrl: "http://x", embeddingModel: "n" });
  assert.deepEqual(describeEmbedding(current, current, 3), { provider: "ollama", url: "http://x", model: "m", dimensions: 3, matches: true });
  assert.equal(describeEmbedding(other, current, 3).matches, false);
  const error = new CollectionMismatchError();
  assert.ok(error instanceof Error);
  assert.match(error.message, /Collection uses a different embedding provider/);
});
