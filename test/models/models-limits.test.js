const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

let respond;
const requests = [];
const obsidian = createObsidianMock({ requestUrl: async options => {
  requests.push(options);
  return respond(options);
} });
const { ModelClient } = requireWithMocks("src/models/client", { obsidian });
const { CatalogCache } = requireWithMocks("src/models/limits", { obsidian });

const ok = json => ({ status: 200, json });
const settings = {
  embeddingProvider: "openai", embeddingUrl: "https://openrouter.ai/api/v1",
  embeddingModel: "perplexity/pplx-embed-v2-context-9b", embeddingKey: "secret",
  chatProvider: "openai", chatUrl: "https://openrouter.ai/api/v1",
  chatModel: "example/chat", chatKey: "secret"
};
const quiet = t => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  requests.length = 0;
};

test("OpenRouter metadata informs batching without dropping text and keeps ZDR", async t => {
  quiet(t);
  respond = options => {
    if (options.method === "GET") return ok({ data: [{
      id: settings.embeddingModel, context_length: 100,
      per_request_limits: { prompt_tokens: 6 }
    }] });
    const body = JSON.parse(options.body);
    return ok({ data: body.input.map((text, index) => ({ index, embedding: [text.length] })).reverse() });
  };
  const client = new ModelClient({ ...settings });
  assert.deepEqual(await client.embed(["abcd", "éé", "x"], "query"), [[4], [2], [1]]);
  assert.deepEqual(requests.map(r => new URL(r.url).pathname), [
    "/api/v1/embeddings/models", "/api/v1/embeddings", "/api/v1/embeddings"
  ]);
  assert.equal(requests[0].headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(requests[1].body), {
    model: settings.embeddingModel, input: ["abcd"], input_type: "query", provider: { zdr: true }
  });
  await client.embed(["z"]);
  assert.equal(requests.filter(r => r.method === "GET").length, 1);
});

test("adaptive retries split only recognized request limits and retain order", async t => {
  quiet(t);
  respond = options => {
    const { input } = JSON.parse(options.body);
    if (input.length > 2) return { status: 413, text: "Request too large" };
    return ok({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
  };
  const client = new ModelClient({ ...settings, embeddingUrl: "https://example.com/v1" });
  assert.deepEqual(await client.embed(["1", "2", "3", "4", "5"]), [[1], [2], [3], [4], [5]]);
  assert.deepEqual(requests.map(r => JSON.parse(r.body).input.length), [5, 2, 2, 1]);
  respond = () => ({ status: 429, text: "Rate limit" });
  await assert.rejects(client.embed(["1", "2"]), error => error.status === 429);
  assert.equal(requests.length, 5);
});

test("retries OpenRouter aggregate token-size errors with smaller batches", async t => {
  quiet(t);
  respond = options => {
    const { input } = JSON.parse(options.body);
    if (input.length > 2) return { status: 400, text: JSON.stringify({ error: {
      message: "Input total size exceeds maximum number of allowed tokens: got 156498, maximum is 120000."
    } }) };
    return ok({ data: input.map((text, index) => ({ index, embedding: [Number(text)] })) });
  };
  const client = new ModelClient({ ...settings, embeddingUrl: "https://example.com/v1" });
  assert.deepEqual(await client.embed(["1", "2", "3", "4"]), [[1], [2], [3], [4]]);
  assert.deepEqual(requests.map(r => JSON.parse(r.body).input.length), [4, 2, 2]);
});

test("discovery failures are surfaced, cached, and don't cause paid probes", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? { status: 503, text: "Unavailable" }
    : ok({ data: [{ index: 0, embedding: [1] }] });
  const client = new ModelClient({ ...settings });
  await client.embed(["private text"]);
  await client.embed(["another"]);
  assert.equal(requests.filter(r => r.method === "GET").length, 1);
  assert.equal(requests.filter(r => r.method === "POST").length, 2);
  assert.match(client.limitWarnings.join(" "), /discovery failed.*unknown limits/);
  assert.match(client.limitWarnings.join(" "), /may truncate/);
  assert.ok(!client.limitWarnings.join(" ").includes("private text"));
});

test("missing context is reported but published aggregate limits still batch", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? ok({ data: [{ id: settings.embeddingModel, per_request_limits: { prompt_tokens: 4 } }] })
    : ok({ data: JSON.parse(options.body).input.map((text, index) => ({ index, embedding: [text.length] })) });
  const client = new ModelClient({ ...settings });
  assert.deepEqual(await client.embed(["abc", "def"]), [[3], [3]]);
  assert.equal(requests.filter(r => r.method === "POST").length, 2);
  assert.match(client.limitWarnings.join(" "), /context limit is not published/);
});

test("does not retry unrelated errors or an oversized single input", async t => {
  quiet(t);
  const client = new ModelClient({ ...settings, embeddingUrl: "https://example.com/v1" });
  respond = () => ({ status: 400, text: "Invalid model" });
  await assert.rejects(client.embed(["abc", "def"]), error => error.status === 400);
  assert.equal(requests.length, 1);
  respond = () => ({ status: 413, text: "Request too large" });
  await assert.rejects(client.embed(["abc"]), error => error.status === 413);
  assert.equal(requests.length, 2);
});

test("known chat prompt limits stop an unsplittable request before provider submission", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? ok({ data: [{ id: settings.chatModel, context_length: 8192,
      per_request_limits: { prompt_tokens: 8 } }] })
    : ok({ choices: [{ message: { content: "unexpected" } }] });
  const warnings = [];
  const client = new ModelClient({ ...settings });
  await assert.rejects(
    client.chat([{ role: "user", content: "a request that is clearly too large" }],
      { onLimitWarning: message => warnings.push(message) }),
    /may exceed.*per-request prompt limit.*UTF-8 byte-based estimate.*not an exact token count/
  );
  assert.equal(requests.filter(request => request.method === "POST").length, 0);
  assert.ok(warnings.every(message => !message.includes("a request that is clearly too large")));
});

test("known embedding prompt limits report a single unsplittable input", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? ok({ data: [{ id: settings.embeddingModel, context_length: 8192,
      per_request_limits: { prompt_tokens: 4 } }] })
    : ok({ data: [{ index: 0, embedding: [1] }] });
  const client = new ModelClient({ ...settings });
  await assert.rejects(client.embed(["too many bytes"]), /may exceed.*per-request prompt limit.*not an exact token count/);
  assert.equal(requests.filter(request => request.method === "POST").length, 0);
});

test("chat waits for warning persistence and stops if it fails", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? ok({ data: [{ id: settings.chatModel }] })
    : ok({ choices: [{ message: { content: "unexpected" } }] });
  const client = new ModelClient({ ...settings });
  await assert.rejects(client.chat([{ role: "user", content: "hello" }], {
    onLimitWarning: async () => { throw Error("disk full"); }
  }), /disk full/);
  assert.equal(requests.filter(request => request.method === "POST").length, 0);
});

test("chat prompt-only limit does not count the reply allowance", async t => {
  quiet(t);
  respond = options => options.method === "GET"
    ? ok({ data: [{ id: settings.chatModel, context_length: 8192, per_request_limits: { prompt_tokens: 100 } }] })
    : ok({ choices: [{ message: { content: "ok" } }] });
  const client = new ModelClient({ ...settings, chatMaxTokens: 200 });
  assert.equal(await client.chat([{ role: "user", content: "hi" }]), "ok");
  assert.equal(requests.filter(request => request.method === "POST").length, 1);
});

test("metadata estimates warn rather than rejecting potentially valid requests", async t => {
  quiet(t);
  respond = options => {
    if (options.method === "GET") return ok({ data: [{ id: settings.chatModel, context_length: 4 }] });
    return ok({ choices: [{ message: { content: "ok" } }] });
  };
  const client = new ModelClient({ ...settings });
  assert.equal(await client.chat([{ role: "user", content: "hello" }]), "ok");
  assert.match(client.limitWarnings.join(" "), /estimate.*not exact.*different limit/);
  assert.deepEqual(JSON.parse(requests[1].body).provider, { zdr: true });
});

test("chat compaction budget uses known limits or an explicit context setting", async t => {
  quiet(t);
  respond = () => ok({ data: [{ id: settings.chatModel, context_length: 1000,
    per_request_limits: { prompt_tokens: 600 } }] });
  const known = new ModelClient({ ...settings, chatMaxTokens: 100 });
  assert.equal(await known.chatBudget(), 600);
  const smaller = new ModelClient({ ...settings, chatMaxTokens: 100, chatContextTokens: 500 });
  assert.equal(await smaller.chatBudget(), 325);
  const unknown = new ModelClient({ ...settings, chatUrl: "https://example.com/v1" });
  assert.equal(await unknown.chatBudget(), null);
  assert.match(unknown.limitWarnings.join(" "), /automatic compaction is disabled/);
});

test("Ollama requests disable truncation, and malformed indices fail", async t => {
  quiet(t);
  respond = options => options.url.endsWith("/api/embed")
    ? ok({ embeddings: [[1]] }) : ok({ message: { content: "ok" } });
  const client = new ModelClient({ ...settings, embeddingProvider: "ollama", chatProvider: "ollama",
    embeddingUrl: "http://localhost:11434", chatUrl: "http://localhost:11434" });
  await client.embed(["text"]);
  await client.chat([{ role: "user", content: "text" }]);
  assert.equal(JSON.parse(requests[0].body).truncate, false);
  assert.equal(JSON.parse(requests[1].body).truncate, false);
  assert.equal(JSON.parse(requests[1].body).shift, false);
  respond = () => ok({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] });
  const remote = new ModelClient({ ...settings, embeddingUrl: "https://example.com/v1" });
  await assert.rejects(remote.embed(["a", "b"]), /invalid vectors/);
});

test("clients sharing a catalog cache fetch the model catalog once per TTL and replay warnings", async t => {
  quiet(t);
  let clock = 0;
  const catalog = new CatalogCache(() => clock);
  respond = () => ok({ data: [{ id: settings.chatModel, context_length: 1000 }] });
  const catalogRequests = () => requests.filter(r => r.method === "GET").length;
  assert.equal((await new ModelClient({ ...settings }, catalog).chatBudget()) > 0, true);
  assert.equal((await new ModelClient({ ...settings }, catalog).chatBudget()) > 0, true);
  assert.equal(catalogRequests(), 1);
  clock += 61 * 60 * 1000;
  await new ModelClient({ ...settings }, catalog).chatBudget();
  assert.equal(catalogRequests(), 2);

  requests.length = 0;
  respond = () => ({ status: 500, text: "down" });
  const warnings = [];
  const failed = settings.chatModel + "-missing";
  for (let i = 0; i < 2; i++) {
    const client = new ModelClient({ ...settings, chatModel: failed }, catalog);
    await client.limits("chat", message => warnings.push(message));
  }
  assert.equal(catalogRequests(), 1);
  assert.equal(warnings.length, 2);
  clock += 61 * 1000;
  await new ModelClient({ ...settings, chatModel: failed }, catalog).limits("chat");
  assert.equal(catalogRequests(), 2);
});
