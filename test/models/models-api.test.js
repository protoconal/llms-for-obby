const test = require("node:test");
const assert = require("node:assert/strict");
const { until, response, Notice, Setting, h, obsidian } = require("../../test-support/plugin-harness");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { endpoint } = requireWithMocks("src/models/http", { obsidian });
const { ModelClient } = requireWithMocks("src/models/client", { obsidian });
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", { obsidian });
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
const { LLMSettings } = requireWithMocks("src/settings/settings", {
  obsidian,
  svelte: {},
  "StoragePanel.svelte": { default: {} }
});

test("validates endpoint URLs and builds model requests", async () => {
  assert.throws(() => endpoint("file:///etc/passwd", "/api"), /HTTP/);
  assert.throws(() => endpoint("https://" + "user" + "@" + "example.com", "/api"), /credentials/);
  h.requests = [];
  h.respond = () => response({ embeddings: [[0.1, 0.2]] });
  const models = new ModelClient({ ...DEFAULTS });
  assert.deepEqual(await models.embed(["hello"]), [[0.1, 0.2]]);
  assert.equal(h.requests[0].url, "http://127.0.0.1:11434/api/embed");
  assert.deepEqual(JSON.parse(h.requests[0].body).input, ["hello"]);
  h.respond = () => response({ message: { content: "answer" } });
  assert.equal(await models.chat([{ role: "user", content: "hi" }]), "answer");
  assert.equal(JSON.parse(h.requests[1].body).stream, false);
});

test("OpenAI-compatible endpoints use bearer auth and ordered embeddings", async () => {
  h.requests = [];
  const models = new ModelClient({ ...DEFAULTS, chatProvider: "openai", chatUrl: "https://openrouter.ai/api/v1/",
    chatKey: "test-key", embeddingProvider: "openai", embeddingUrl: "https://example.com/v1" });
  h.respond = () => response({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] });
  assert.deepEqual(await models.embed(["one", "two"]), [[1], [2]]);
  h.respond = () => response({ choices: [{ message: { content: "ok" } }] });
  assert.equal(await models.chat([]), "ok");
  assert.equal(h.requests[1].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(h.requests[1].headers.Authorization, "Bearer " + "test-key");
  h.respond = () => response({ data: [{ embedding: [null] }] });
  await assert.rejects(models.embed(["bad"]), /invalid vectors/);
  h.respond = () => ({ status: 401, json: {} });
  await assert.rejects(models.chat([]), /401/);
});

test("API keys over HTTP are allowed only for shared loopback hosts", async () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    h.requests = [];
    h.respond = () => response({ choices: [{ message: { content: "ok" } }] });
    const models = new ModelClient({ ...DEFAULTS, chatProvider: "openai",
      chatUrl: `http://${host}:8080/v1`, chatKey: "test-key" });
    assert.equal(await models.chat([]), "ok");
    assert.equal(h.requests[0].headers.Authorization, "Bearer test-key");
  }

  h.requests = [];
  const models = new ModelClient({ ...DEFAULTS, chatProvider: "openai",
    chatUrl: "http://127.9.8.7:8080/v1", chatKey: "test-key" });
  await assert.rejects(models.chat([]), /Refusing to send an API key over plain HTTP/);
  assert.equal(h.requests.length, 0);
});

test("Perplexity v2 embeddings distinguish indexing documents from search queries", async () => {
  h.requests = [];
  const models = new ModelClient({ ...DEFAULTS, embeddingProvider: "openai",
    embeddingUrl: "https://openrouter.ai/api/v1", embeddingModel: "perplexity/pplx-embed-v2-context-9b" });
  h.respond = () => response({ data: [{ index: 0, embedding: [1, 2] }] });
  const kb = new KnowledgeBase({ getMarkdownFiles: () => [{ path: "note.md" }], cachedRead: async () => "note text" },
    models, { list: async () => [], upsert: async () => {}, delete: async () => {}, search: async () => [] });
  await kb.index();
  await kb.search("question");
  assert.equal(h.requests[0].url, "https://openrouter.ai/api/v1/embeddings");
  assert.deepEqual(JSON.parse(h.requests[0].body), {
    model: "perplexity/pplx-embed-v2-context-9b", input: ["note text"], input_type: "document",
    provider: { zdr: true }
  });
  assert.equal(JSON.parse(h.requests[1].body).input_type, "query");
  await new ModelClient({ ...models.settings, embeddingModel: "openai/text-embedding-3-small" }).embed(["text"]);
  assert.equal(Object.hasOwn(JSON.parse(h.requests[2].body), "input_type"), false);
});

test("API errors expose bounded provider details without keys or echoed input", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  const key = "private-api-key";
  const text = "Private note\nwith details";
  const models = new ModelClient({ ...DEFAULTS, embeddingProvider: "openai",
    embeddingUrl: "https://openrouter.ai/api/v1", embeddingModel: "perplexity/pplx-embed-v2-context-9b", embeddingKey: key });
  h.respond = () => ({ status: 400, json: { error: { message: "input_type is required",
    metadata: { raw: `Bearer ${key}; ${text}` } } } });
  await assert.rejects(models.embed([text]), error => {
    assert.match(error.message, /HTTP 400.*POST https:\/\/openrouter.ai\/api\/v1\/embeddings/);
    assert.match(error.message, /perplexity\/pplx-embed-v2-context-9b.*input_type is required/);
    assert.ok(!error.message.includes(key));
    assert.ok(!error.message.includes("Private note"));
    assert.match(error.message, /\[redacted\]/);
    return true;
  });
  h.respond = () => ({ status: 502, text: "Upstream unavailable. " + "x".repeat(5000),
    get json() { throw new Error("not JSON"); } });
  await assert.rejects(models.embed(["text"]), error => {
    assert.match(error.message, /HTTP 502.*Upstream unavailable/);
    assert.ok(error.message.length <= 2000);
    return true;
  });
  h.respond = () => { throw new Error(`Connection refused: ${key}`); };
  await assert.rejects(models.embed(["text"]), /Request could not complete.*embeddings.*Connection refused: \[redacted\]/);
  h.respond = () => ({ status: 400, text: `Invalid request: Bearer ${key}; ${text}` });
  await assert.rejects(new ModelClient({ ...DEFAULTS, chatKey: key }).chat([{ role: "user", content: text }]),
    /HTTP 400.*Invalid request: Bearer \[redacted\]; \[redacted\]/);
  assert.equal(logs.length, 4);
  assert.ok(logs.every(log => !log.includes(key) && !log.includes("Private note")));
});

test("error redaction always hides the key but leaves very short input fragments readable", async t => {
  t.mock.method(console, "error", () => {});
  const models = new ModelClient({ ...DEFAULTS, chatKey: "k1" });
  h.respond = () => ({ status: 400, text: "bad request for a: k1" });
  await assert.rejects(models.chat([{ role: "user", content: "a" }]), error => {
    assert.match(error.message, /bad request for a: \[redacted\]/);
    return true;
  });
});

test("malformed successful API responses report endpoint context", async t => {
  t.mock.method(console, "error", () => {});
  h.respond = () => ({ status: 200, get json() { throw new SyntaxError("Unexpected token"); } });
  await assert.rejects(new ModelClient({ ...DEFAULTS }).chat([]), /Invalid JSON response.*\/api\/chat.*HTTP 200/);
});

test("connection tests use sample input, report dimensions and restore buttons on failure", async t => {
  t.mock.method(console, "error", () => {});
  h.requests = [];
  const plugin = { settings: { ...DEFAULTS, useRetrieval: true, chatMaxTokens: 1000,
    embeddingProvider: "openai", embeddingUrl: "https://openrouter.ai/api/v1",
    embeddingModel: "perplexity/pplx-embed-v2-context-9b" } };
  const tab = new LLMSettings({}, plugin);
  tab.testConnection({}, "embeddings");
  const embedding = Setting.instances.at(-1);
  let finish;
  h.respond = () => new Promise(resolve => { finish = resolve; });
  const pending = embedding.button.click();
  assert.equal(embedding.button.disabled, true);
  assert.equal(embedding.button.text, "Testing...");
  await until(() => typeof finish === "function");
  h.respond = () => response({ data: [{ embedding: [3, 4] }] });
  finish(response({ data: [{ embedding: [1, 2] }] }));
  await pending;
  assert.match(embedding.description, /succeeded: 2 dimensions/);
  assert.deepEqual(h.requests.map(r => JSON.parse(r.body).input_type), ["document", "query"]);
  assert.equal(embedding.button.disabled, false);

  h.respond = () => response({ data: [{ embedding: h.requests.length % 2 ? [1] : [1, 2] }] });
  await embedding.button.click();
  assert.match(embedding.description, /failed: Document and query embedding dimensions differ/);
  assert.equal(embedding.button.disabled, false);

  tab.testConnection({}, "chat");
  const chat = Setting.instances.at(-1);
  h.respond = () => response({ message: { content: "OK" } });
  await chat.button.click();
  assert.match(chat.description, /Chat API test succeeded/);
  const body = JSON.parse(h.requests.at(-1).body);
  assert.equal(body.options.num_predict, 256);
  assert.deepEqual(body.messages, [{ role: "user", content: "Reply with the word OK." }]);
  assert.equal(plugin.settings.chatMaxTokens, 1000);
  h.respond = () => ({ status: 400, json: { error: { message: "Unknown model" } } });
  await chat.button.click();
  assert.match(chat.description, /Chat API test failed:.*HTTP 400.*Unknown model/);
  assert.equal(chat.button.disabled, false);
  assert.equal(chat.button.text, "Test connection");
  assert.equal(Notice.messages.at(-1), chat.description);
});

test("embedding connection test blocks configurable samples if enabled DLP cannot run", async () => {
  h.requests = [];
  const plugin = { settings: { ...DEFAULTS, dlpEnabled: true,
    embeddingProvider: "openai", embeddingUrl: "https://example.com/v1",
    testEmbeddingDocument: "synthetic private sample", testEmbeddingQuery: "query" } };
  const tab = new LLMSettings({}, plugin);
  tab.testConnection({}, "embeddings");
  const setting = Setting.instances.at(-1);
  await setting.button.click();
  assert.match(setting.description, /Embedding API test failed: DLP scanning requires/);
  assert.equal(h.requests.length, 0);
  assert.equal(setting.button.disabled, false);
});
