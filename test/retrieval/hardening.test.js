const test = require("node:test");
const assert = require("node:assert/strict");
const { response, h, obsidian } = require("../../test-support/plugin-harness");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { ChromaStore } = requireWithMocks("src/retrieval/chromastore", { obsidian });
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", { obsidian });
const { LocalStore, releaseLocalStores } = requireWithMocks("src/retrieval/localstore", { obsidian });

const chromaSettings = overrides => ({ chromaUrl: "https://chroma.example", chromaTenant: "t", chromaDatabase: "d",
  collection: "c", chromaToken: "", ...overrides });

test("ChromaDB requests carry the optional bearer token, but never over plain HTTP to a remote host", async () => {
  h.requests = [];
  h.respond = options => options.url.endsWith("/collections") ? response({ id: "id" }) : response({ ids: [], metadatas: [] });
  await new ChromaStore(chromaSettings({ chromaToken: "chroma-token" })).list();
  assert.ok(h.requests.length >= 2);
  assert.ok(h.requests.every(request => request.headers.Authorization === "Bearer chroma-token"));

  h.requests = [];
  await new ChromaStore(chromaSettings()).list();
  assert.ok(h.requests.every(request => request.headers.Authorization === undefined));

  h.requests = [];
  await assert.rejects(new ChromaStore(chromaSettings({ chromaUrl: "http://chroma.lan:8000", chromaToken: "t" })).list(),
    /Refusing to send an API key over plain HTTP/);
  assert.equal(h.requests.length, 0);
  h.respond = options => options.url.endsWith("/collections") ? response({ id: "id" }) : response({ ids: [], metadatas: [] });
  await new ChromaStore(chromaSettings({ chromaUrl: "http://127.0.0.1:8000", chromaToken: "t" })).list();
});

test("ChromaDB lists large collections with parallel pages after one count request", async t => {
  t.mock.method(console, "info", () => {});
  h.requests = [];
  const page = offset => {
    const count = Math.min(1000, 2500 - offset);
    return { ids: Array.from({ length: count }, (_, index) => `id${offset + index}`),
      metadatas: Array.from({ length: count }, () => ({ path: "a.md" })) };
  };
  h.respond = options => {
    if (options.url.endsWith("/collections")) return response({ id: "id" });
    if (options.url.endsWith("/count")) return response(2500);
    return response(page(JSON.parse(options.body).offset));
  };
  const entries = await new ChromaStore(chromaSettings()).list();
  assert.equal(entries.length, 2500);
  assert.deepEqual(entries.slice(0, 2).map(entry => entry.id), ["id0", "id1"]);
  assert.equal(entries.at(-1).id, "id2499");
  assert.equal(h.requests.filter(request => request.url.endsWith("/count")).length, 1);
  assert.equal(h.requests.filter(request => request.url.endsWith("/get")).length, 3);
  await assert.rejects(new ChromaStore(chromaSettings()).search([1], 5000), /Invalid search limit/);
});

test("embedding batches of one file run concurrently and keep their order", async () => {
  const text = "x".repeat(1500 * 1100);
  const file = { path: "big.md", extension: "md", stat: { mtime: 1, size: text.length } };
  let active = 0, peak = 0;
  const models = { embed: async (texts, _type, options) => {
    assert.ok("signal" in options);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, texts.length === 512 ? 10 : 1));
    active--;
    return texts.map((_, index) => [index, texts.length]);
  } };
  const upserts = [];
  const store = { list: async () => [], upsert: async (chunks, vectors) => upserts.push({ chunks, vectors }), delete: async () => {} };
  await new KnowledgeBase({ getMarkdownFiles: () => [file], cachedRead: async () => text }, models, store).index();
  assert.equal(peak, 3);
  assert.equal(upserts[0].chunks.length, 1100);
  assert.deepEqual(upserts[0].vectors.map(vector => vector[1]).filter((value, index, all) => all.indexOf(value) === index), [512, 76]);
  assert.deepEqual(upserts[0].vectors[512], [0, 512]);
});

test("a long indexing run flushes the store periodically, not only at the end", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const files = ["a.md", "b.md", "c.md"].map(path => ({ path, extension: "md", stat: { mtime: 1, size: 1 } }));
  const events = [];
  const models = { embed: async texts => { t.mock.timers.tick(61_000); return texts.map(() => [1]); } };
  const store = {
    list: async () => [],
    upsert: async chunks => { events.push(`upsert ${chunks[0].path}`); },
    delete: async () => {},
    flush: async () => { events.push("flush"); }
  };
  await new KnowledgeBase({ getMarkdownFiles: () => files, cachedRead: async () => "text" }, models, store).index();
  assert.deepEqual(events, ["upsert a.md", "flush", "upsert b.md", "flush", "upsert c.md", "flush", "flush"]);
});

test("cancelling an indexing run stops before the next file", async () => {
  const controller = new AbortController();
  const files = ["a.md", "b.md"].map(path => ({ path, extension: "md", stat: { mtime: 1, size: 1 } }));
  const embedded = [];
  const models = { embed: async texts => { embedded.push(texts[0]); controller.abort(); return texts.map(() => [1]); } };
  const store = { list: async () => [], upsert: async () => {}, delete: async () => {}, flush: async () => {} };
  await assert.rejects(new KnowledgeBase({ getMarkdownFiles: () => files, cachedRead: async () => "text" }, models, store)
    .index({ signal: controller.signal }), error => error.name === "AbortError");
  assert.equal(embedded.length, 1);
});

function localStore(file, raw, collection = "c") {
  const written = new Map();
  const adapter = { read: async () => { if (raw === null) throw new Error("missing"); return raw; },
    write: async (path, content) => { written.set(path, content); } };
  return { written, store: new LocalStore({ collection, embeddingProvider: "ollama", embeddingUrl: "http://127.0.0.1",
    embeddingModel: "m" }, adapter, file) };
}

test("a damaged built-in index is reported instead of silently replaced, and Reset recovers it", async t => {
  t.after(releaseLocalStores);
  const { store, written } = localStore("damaged-1.json", '{"collections":{"c":{"signature":"s","dimensions":2,"chunks":{"a":{"path":"a.md","text":"t","v":"AAAA"}}}}}');
  await assert.rejects(store.list(), /built-in index file is damaged \(chunk "a" has an invalid vector\)/);
  await assert.rejects(store.search([1, 0]), /damaged/);
  await store.reset();
  assert.equal(written.get("damaged-1.json"), '{"collections":{}}');
  assert.deepEqual(await store.list(), []);

  const garbage = localStore("damaged-2.json", "not json");
  await assert.rejects(garbage.store.list(), /not valid JSON/);
  const shape = localStore("damaged-3.json", '{"collections":[]}');
  await assert.rejects(shape.store.list(), /unexpected contents/);
  const missing = localStore("damaged-4.json", null);
  assert.deepEqual(await missing.store.list(), []);
});

test("built-in index IDs and collection names that look like object internals are ordinary keys", async t => {
  t.after(releaseLocalStores);
  const { store, written } = localStore("proto-1.json", null, "__proto__");
  await store.upsert([{ id: "constructor", path: "a.md", text: "one" }, { id: "__proto__", path: "b.md", text: "two" }], [[1, 0], [0, 1]]);
  assert.deepEqual((await store.list()).map(entry => entry.id).sort(), ["__proto__", "constructor"]);
  await store.delete(["toString"]);
  assert.equal((await store.list()).length, 2);
  assert.equal(({}).polluted, undefined);
  await store.flush();
  releaseLocalStores();
  const reloaded = localStore("proto-1.json", written.get("proto-1.json"), "__proto__");
  assert.deepEqual(await reloaded.store.search([0, 1], 1), [{ path: "b.md", text: "two" }]);
});

test("a ChromaDB store re-fetches its collection ID once when the server no longer knows it", async t => {
  t.mock.method(console, "error", () => {});
  let id = "old";
  h.requests = [];
  h.respond = options => {
    if (options.url.endsWith("/collections")) return response({ id });
    if (options.url.includes("/collections/old/")) return { status: 404, text: "collection not found" };
    return response({ ids: [["new-id"]], documents: [["text"]], metadatas: [[{ path: "a.md" }]] });
  };
  const store = new ChromaStore(chromaSettings());
  await store.collection();
  id = "new";
  assert.deepEqual(await store.search([1]), [{ text: "text", path: "a.md" }]);
  assert.deepEqual(h.requests.map(r => new URL(r.url).pathname.split("/").slice(-2).join("/")),
    ["d/collections", "old/query", "d/collections", "new/query"]);
});
