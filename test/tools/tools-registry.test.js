const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const mocks = { obsidian: createObsidianMock() };
const { availableTools, toolByName, getToolDefinitions, chatInputEstimate } = requireWithMocks("src/tools/tool-catalog", mocks);
const { ToolRegistry } = require("../../src/tools/registry");
const { DEFAULTS, parsePositiveNumber, sanitizeHostList } = requireWithMocks("src/settings/settings-schema", mocks);
const { CollectionMismatchError, signatureOf, describeEmbedding } = requireWithMocks("src/retrieval/collection-signature", mocks);

test("tool registry exposes only tools with a handler and validates arguments per tool", () => {
  assert.deepEqual(availableTools({}), []);
  assert.deepEqual(availableTools({ readFile() {}, askUser() {} }).map(tool => tool.function.name), ["vault_read_file", "ask_user"]);
  assert.ok(chatInputEstimate([], { readFile() {} }) > chatInputEstimate([]));
  assert.equal(getToolDefinitions().length, 7);
  assert.equal(toolByName("ask_user").interactive, true);
  assert.equal(toolByName("vault_read_file").parse({ path: "a.md" }).offset, 0);
  assert.deepEqual(toolByName("vault_list_files").parse({}), { path: "", recursive: false });
  assert.deepEqual(toolByName("vault_list_files").parse({ path: "fold1", recursive: true }), { path: "fold1", recursive: true });
  assert.throws(() => toolByName("vault_list_files").parse({ recursive: "yes" }), /invalid vault directory listing/);
  assert.throws(() => toolByName("vault_obsidian_search").parse({ query: "" }), /invalid vault search/);
  assert.equal(toolByName("unknown"), undefined);
  assert.deepEqual(Object.keys(DEFAULTS.toolPolicies), getToolDefinitions().map(tool => tool.function.name));
});

test("built-in schemas enforce argument bounds while preserving normalization and choice rules", () => {
  const search = toolByName("vault_embeddings_search").parse;
  assert.equal(search({ query: "note" }), "note");
  assert.throws(() => search({ query: " ".repeat(1) }), /invalid vault search query/);
  assert.throws(() => search({ query: "x".repeat(2001) }), /invalid vault search query/);

  const readFile = toolByName("vault_read_file").parse;
  assert.deepEqual(readFile({ path: "note.md" }), { path: "note.md", offset: 0 });
  assert.throws(() => readFile({ path: "note.md", offset: Number.MAX_SAFE_INTEGER + 1 }), /invalid vault file read/);

  const readAttachment = toolByName("read_attachment").parse;
  assert.throws(() => readAttachment({ path: "note.md" }), /invalid attachment read/);
  assert.throws(() => readAttachment({ path: "note.md", offset: -1 }), /invalid attachment read/);

  const askUser = toolByName("ask_user").parse;
  assert.deepEqual(askUser({ question: "Continue?", type: "text" }),
    { question: "Continue?", type: "text", options: [] });
  assert.throws(() => askUser({ question: "Choose", type: "multiple", options: ["same", "same"] }),
    /invalid question choices/);
});

test("providers register atomically and release their names when disposed", () => {
  const registry = new ToolRegistry();
  const tool = name => ({ definition: { type: "function", function: { name, description: "Test", parameters: {
    type: "object", properties: { query: { type: "string" } }
  } } }, parse: args => args });
  const original = tool("first");
  const dispose = registry.register("provider", [original]);
  original.definition.function.parameters.properties.query.type = "number";
  assert.equal(registry.get("first").definition.function.parameters.properties.query.type, "string");
  assert.throws(() => registry.register("other", [tool("second"), tool("first")]), /already registered/);
  assert.equal(registry.get("second"), undefined);
  assert.throws(() => registry.register("provider", [tool("third")]), /already registered/);
  dispose();
  const disposeReplacement = registry.register("provider", [tool("first")]);
  dispose();
  assert.equal(registry.get("first").providerId, "provider");
  disposeReplacement();
  assert.deepEqual(registry.list(), []);
});

test("provider registration rejects invalid identities and duplicate names", () => {
  const registry = new ToolRegistry();
  const entry = { definition: { type: "function", function: {
    name: "same", description: "Test", parameters: { type: "object" }
  } }, parse: args => args };
  assert.throws(() => registry.register("invalid id", [entry]), /provider ID/);
  assert.throws(() => registry.register("valid", [entry, entry]), /already registered/);
  assert.throws(() => registry.register("valid", [{ ...entry, parse: null }]), /Invalid tool/);
  assert.deepEqual(registry.list(), []);
});

test("disposing one provider leaves other providers available", () => {
  const registry = new ToolRegistry();
  const entry = name => ({ definition: { type: "function", function: {
    name, description: "Test", parameters: { type: "object" }
  } }, parse: args => args });
  const dispose = registry.register("first", [entry("first_tool")]);
  registry.register("second", [entry("second_tool")]);
  const snapshot = registry.list();
  dispose();
  assert.deepEqual(snapshot.map(tool => tool.definition.function.name), ["first_tool", "second_tool"]);
  assert.deepEqual(registry.list().map(tool => tool.definition.function.name), ["second_tool"]);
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

test("chat input estimate equals the UTF-8 size of the serialized request and accepts cached message sizes", () => {
  const messages = [{ role: "user", content: "héllo ✓" }, { role: "assistant", content: "", tool_calls: [] }, { role: "tool", content: "{}" }];
  const options = { readFile() {} };
  const exact = new TextEncoder().encode(JSON.stringify({ messages, tools: availableTools(options) })).length;
  assert.equal(chatInputEstimate(messages, options), exact);
  assert.equal(chatInputEstimate([], {}), new TextEncoder().encode(JSON.stringify({ messages: [] })).length);
  const sized = [];
  assert.equal(chatInputEstimate(messages, options, message => { sized.push(message); return 10; }),
    exact - messages.reduce((sum, message) => sum + new TextEncoder().encode(JSON.stringify(message)).length, 0) + 30);
  assert.deepEqual(sized, messages);
});

test("remote media host lists keep only unique, bare, lowercase hostnames", () => {
  assert.deepEqual(DEFAULTS.remoteMediaAllowedHosts, []);
  assert.deepEqual(sanitizeHostList([" Upload.Wikimedia.org ", "upload.wikimedia.org", "https://x.test", "a.test/p", "b.test:80", "", 3, "127.0.0.1"]),
    ["upload.wikimedia.org", "127.0.0.1"]);
  assert.deepEqual(sanitizeHostList("x.test"), []);
});
