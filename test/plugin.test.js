const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

let requests = [];
let respond;
class Plugin {}
class PluginSettingTab {}
class ItemView {}
class FuzzySuggestModal {
  constructor() { FuzzySuggestModal.current = this; }
  setPlaceholder() {}
  open() {}
}
class Notice { constructor(message) { Notice.messages.push(message); } }
Notice.messages = [];
class Setting {
  constructor() { Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  addButton(callback) {
    const button = {
      setButtonText(text) { this.text = text; return this; },
      setDisabled(disabled) { this.disabled = disabled; return this; },
      onClick(click) { this.click = click; return this; }
    };
    this.button = button;
    callback(button);
    return this;
  }
}
Setting.instances = [];
const obsidian = {
  Plugin, PluginSettingTab, ItemView, FuzzySuggestModal, Notice, Setting,
  requestUrl: async options => {
    if (options.method === "GET" && /^https:\/\/openrouter\.ai\/api\/v1\/(?:embeddings\/)?models\/?$/.test(options.url)) {
      return { status: 200, json: { data: [
        { id: "llama3.2", context_length: 131072 },
        { id: "perplexity/pplx-embed-v2-context-9b", context_length: 8192 },
        { id: "openai/text-embedding-3-small", context_length: 8192 }
      ] } };
    }
    requests.push(options);
    return respond(options);
  }
};
const load = Module._load;
Module._load = function (name, ...args) {
  return name === "obsidian" ? obsidian : load.call(this, name, ...args);
};
const LLMPlugin = require("../main.js");
Module._load = load;
const { DEFAULTS, LLMSettings, loadSkills, endpoint, ModelClient, ChromaStore, KnowledgeBase, IndexJobs, chunkNote, recommendModel, compactConversation, searchNotes, searchFilenames, parseArchive } = LLMPlugin.test;
const response = json => ({ status: 200, json });
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for operation");
}
async function waitForQueue(session) {
  await until(() => !session.processing && !session.busy &&
    (!session.queue.length || session.queue[0].status === "failed" || !!session.storageError));
}
function mockVault() {
  const files = new Map();
  const data = new Map();
  return {
    configDir: ".obsidian",
    adapter: {
      exists: async path => data.has(path),
      read: async path => {
        if (!data.has(path)) throw Error("File not found");
        return data.get(path);
      },
      write: async (path, content) => { data.set(path, content); }
    },
    getFiles: () => [...files.values()].filter(f => f.extension),
    getAbstractFileByPath: path => files.get(path),
    createFolder: async path => { files.set(path, { path }); },
    create: async (path, content) => {
      if (files.has(path)) throw Error("File already exists");
      const file = { path, extension: path.split(".").pop(), content };
      files.set(path, file);
      return file;
    },
    read: async file => file.content,
    process: async (file, callback) => { file.content = callback(file.content); }
  };
}

test("validates endpoint URLs and builds model requests", async () => {
  assert.throws(() => endpoint("file:///etc/passwd", "/api"), /HTTP/);
  assert.throws(() => endpoint("https://" + "user" + "@" + "example.com", "/api"), /credentials/);
  requests = [];
  respond = () => response({ embeddings: [[0.1, 0.2]] });
  const models = new ModelClient({ ...DEFAULTS });
  assert.deepEqual(await models.embed(["hello"]), [[0.1, 0.2]]);
  assert.equal(requests[0].url, "http://127.0.0.1:11434/api/embed");
  assert.deepEqual(JSON.parse(requests[0].body).input, ["hello"]);
  respond = () => response({ message: { content: "answer" } });
  assert.equal(await models.chat([{ role: "user", content: "hi" }]), "answer");
  assert.equal(JSON.parse(requests[1].body).stream, false);
});

test("OpenAI-compatible endpoints use bearer auth and ordered embeddings", async () => {
  requests = [];
  const models = new ModelClient({ ...DEFAULTS, chatProvider: "openai", chatUrl: "https://openrouter.ai/api/v1/",
    chatKey: "test-key", embeddingProvider: "openai", embeddingUrl: "https://example.com/v1" });
  respond = () => response({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] });
  assert.deepEqual(await models.embed(["one", "two"]), [[1], [2]]);
  respond = () => response({ choices: [{ message: { content: "ok" } }] });
  assert.equal(await models.chat([]), "ok");
  assert.equal(requests[1].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(requests[1].headers.Authorization, "Bearer " + "test-key");
  respond = () => response({ data: [{ embedding: [null] }] });
  await assert.rejects(models.embed(["bad"]), /invalid vectors/);
  respond = () => ({ status: 401, json: {} });
  await assert.rejects(models.chat([]), /401/);
});

test("Perplexity v2 embeddings distinguish indexing documents from search queries", async () => {
  requests = [];
  const models = new ModelClient({ ...DEFAULTS, embeddingProvider: "openai",
    embeddingUrl: "https://openrouter.ai/api/v1", embeddingModel: "perplexity/pplx-embed-v2-context-9b" });
  respond = () => response({ data: [{ index: 0, embedding: [1, 2] }] });
  const kb = new KnowledgeBase({ getMarkdownFiles: () => [{ path: "note.md" }], cachedRead: async () => "note text" },
    models, { list: async () => [], upsert: async () => {}, delete: async () => {}, search: async () => [] });
  await kb.index();
  await kb.search("question");
  assert.equal(requests[0].url, "https://openrouter.ai/api/v1/embeddings");
  assert.deepEqual(JSON.parse(requests[0].body), {
    model: "perplexity/pplx-embed-v2-context-9b", input: ["note text"], input_type: "document",
    provider: { zdr: true }
  });
  assert.equal(JSON.parse(requests[1].body).input_type, "query");
  await new ModelClient({ ...models.settings, embeddingModel: "openai/text-embedding-3-small" }).embed(["text"]);
  assert.equal(Object.hasOwn(JSON.parse(requests[2].body), "input_type"), false);
});

test("API errors expose bounded provider details without keys or echoed input", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  const key = "private-api-key";
  const text = "Private note\nwith details";
  const models = new ModelClient({ ...DEFAULTS, embeddingProvider: "openai",
    embeddingUrl: "https://openrouter.ai/api/v1", embeddingModel: "perplexity/pplx-embed-v2-context-9b", embeddingKey: key });
  respond = () => ({ status: 400, json: { error: { message: "input_type is required",
    metadata: { raw: `Bearer ${key}; ${text}` } } } });
  await assert.rejects(models.embed([text]), error => {
    assert.match(error.message, /HTTP 400.*POST https:\/\/openrouter.ai\/api\/v1\/embeddings/);
    assert.match(error.message, /perplexity\/pplx-embed-v2-context-9b.*input_type is required/);
    assert.ok(!error.message.includes(key));
    assert.ok(!error.message.includes("Private note"));
    assert.match(error.message, /\[redacted\]/);
    return true;
  });
  respond = () => ({ status: 502, text: "Upstream unavailable. " + "x".repeat(5000),
    get json() { throw new Error("not JSON"); } });
  await assert.rejects(models.embed(["text"]), error => {
    assert.match(error.message, /HTTP 502.*Upstream unavailable/);
    assert.ok(error.message.length <= 2000);
    return true;
  });
  respond = () => { throw new Error(`Connection refused: ${key}`); };
  await assert.rejects(models.embed(["text"]), /Request could not complete.*embeddings.*Connection refused: \[redacted\]/);
  respond = () => ({ status: 400, text: `Invalid request: Bearer ${key}; ${text}` });
  await assert.rejects(new ModelClient({ ...DEFAULTS, chatKey: key }).chat([{ role: "user", content: text }]),
    /HTTP 400.*Invalid request: Bearer \[redacted\]; \[redacted\]/);
  assert.equal(logs.length, 4);
  assert.ok(logs.every(log => !log.includes(key) && !log.includes("Private note")));
});

test("malformed successful API responses report endpoint context", async t => {
  t.mock.method(console, "error", () => {});
  respond = () => ({ status: 200, get json() { throw new SyntaxError("Unexpected token"); } });
  await assert.rejects(new ModelClient({ ...DEFAULTS }).chat([]), /Invalid JSON response.*\/api\/chat.*HTTP 200/);
});

test("connection tests use sample input, report dimensions and restore buttons on failure", async t => {
  t.mock.method(console, "error", () => {});
  requests = [];
  const plugin = { settings: { ...DEFAULTS, useRetrieval: true, chatMaxTokens: 1000,
    embeddingProvider: "openai", embeddingUrl: "https://openrouter.ai/api/v1",
    embeddingModel: "perplexity/pplx-embed-v2-context-9b" } };
  const tab = new LLMSettings({}, plugin);
  tab.testConnection({}, "embeddings");
  const embedding = Setting.instances.at(-1);
  let finish;
  respond = () => new Promise(resolve => { finish = resolve; });
  const pending = embedding.button.click();
  assert.equal(embedding.button.disabled, true);
  assert.equal(embedding.button.text, "Testing...");
  await until(() => typeof finish === "function");
  respond = () => response({ data: [{ embedding: [3, 4] }] });
  finish(response({ data: [{ embedding: [1, 2] }] }));
  await pending;
  assert.match(embedding.description, /succeeded: 2 dimensions/);
  assert.deepEqual(requests.map(r => JSON.parse(r.body).input_type), ["document", "query"]);
  assert.equal(embedding.button.disabled, false);

  respond = () => response({ data: [{ embedding: requests.length % 2 ? [1] : [1, 2] }] });
  await embedding.button.click();
  assert.match(embedding.description, /failed: Document and query embedding dimensions differ/);
  assert.equal(embedding.button.disabled, false);

  tab.testConnection({}, "chat");
  const chat = Setting.instances.at(-1);
  respond = () => response({ message: { content: "OK" } });
  await chat.button.click();
  assert.match(chat.description, /Chat API test succeeded/);
  const body = JSON.parse(requests.at(-1).body);
  assert.equal(body.options.num_predict, 16);
  assert.deepEqual(body.messages, [{ role: "user", content: "Reply with the word OK." }]);
  assert.equal(plugin.settings.chatMaxTokens, 1000);
  respond = () => ({ status: 400, json: { error: { message: "Unknown model" } } });
  await chat.button.click();
  assert.match(chat.description, /Chat API test failed:.*HTTP 400.*Unknown model/);
  assert.equal(chat.button.disabled, false);
  assert.equal(chat.button.text, "Test connection");
  assert.equal(Notice.messages.at(-1), chat.description);
});

test("Chroma v2 adapter creates, lists, upserts, searches and deletes", async () => {
  requests = [];
  respond = options => {
    if (options.url.endsWith("/collections")) return response({ id: "collection-id" });
    if (options.url.endsWith("/get")) return response({ ids: ["a"], metadatas: [{ path: "a.md" }] });
    if (options.url.endsWith("/query")) return response({ documents: [["text"]], metadatas: [[{ path: "a.md" }]] });
    return response({});
  };
  const store = new ChromaStore({ ...DEFAULTS });
  assert.deepEqual(await store.list(), [{ id: "a", path: "a.md" }]);
  await store.upsert([{ id: "a", path: "a.md", text: "text" }], [[1]]);
  assert.deepEqual(await store.search([1]), [{ path: "a.md", text: "text" }]);
  await store.delete(["a"]);
  assert.equal(requests.filter(r => r.url.endsWith("/collections")).length, 1);
  assert.match(requests[0].url, /\/api\/v2\/tenants\/default_tenant\/databases\/default_database\/collections$/);
  assert.deepEqual(JSON.parse(requests[2].body).embeddings, [[1]]);
  assert.deepEqual(JSON.parse(requests[4].body).ids, ["a"]);
});

test("index updates chunks, removes stale and deleted notes, and searches", async () => {
  const entries = [{ id: "a.md:0", path: "a.md" }, { id: "a.md:1500", path: "a.md" },
    { id: "deleted.md:0", path: "deleted.md" }, { id: "foreign" }];
  const calls = [];
  const vault = { getMarkdownFiles: () => [{ path: "a.md" }, { path: "empty.md" }],
    cachedRead: async f => f.path === "a.md" ? "updated" : "" };
  const models = { embed: async texts => texts.map(() => [1, 2]) };
  const store = {
    list: async () => entries,
    upsert: async (chunks, vectors) => calls.push({ chunks, vectors }),
    delete: async ids => calls.push({ ids }),
    search: async vector => [{ text: String(vector), path: "a.md" }]
  };
  const kb = new KnowledgeBase(vault, models, store);
  assert.equal(await kb.index(), 2);
  assert.deepEqual(calls[0], { chunks: [{ id: "a.md:0", path: "a.md", text: "updated" }], vectors: [[1, 2]] });
  assert.deepEqual(calls.flatMap(c => c.ids || []), ["a.md:1500", "deleted.md:0"]);
  assert.deepEqual(await kb.search("question"), [{ text: "1,2", path: "a.md" }]);
  assert.equal(chunkNote("long.md", "x".repeat(1501)).length, 2);
});

test("chunkNote splits on sentences, then commas, then words, then characters", () => {
  const sentence = "S".repeat(998) + ". ";
  const sentences = chunkNote("s.md", sentence.repeat(3));
  assert.deepEqual(sentences.map(c => c.text), [sentence, sentence, sentence]);

  const clause = "c".repeat(998) + ", ";
  assert.deepEqual(chunkNote("c.md", clause.repeat(3)).map(c => c.text), [clause, clause, clause]);

  const words = chunkNote("w.md", "word ".repeat(700));
  assert.ok(words.length > 1);
  assert.ok(words.every(c => c.text.length <= 1500 && c.text.endsWith(" ")));

  const hard = chunkNote("h.md", "x".repeat(3100));
  assert.deepEqual(hard.map(c => c.id), ["h.md:0", "h.md:1500", "h.md:3000"]);

  const emoji = chunkNote("e.md", "x".repeat(1499) + "😀".repeat(10));
  assert.equal(emoji.map(c => c.text).join(""), "x".repeat(1499) + "😀".repeat(10));
  assert.ok(emoji.every(c => !/[\uD800-\uDBFF]$/.test(c.text) && !/^[\uDC00-\uDFFF]/.test(c.text)));
});

test("failed embedding does not delete existing chunks", async () => {
  const deleted = [];
  const kb = new KnowledgeBase({ getMarkdownFiles: () => [{ path: "a.md" }], cachedRead: async () => "text" },
    { embed: async () => { throw new Error("offline"); } },
    { list: async () => [{ id: "a.md:0", path: "a.md" }], delete: async ids => deleted.push(ids) });
  await assert.rejects(kb.index(), /offline/);
  assert.deepEqual(deleted, []);
});

test("index batches long notes and preserves chunk order", async () => {
  for (const count of [512, 755]) {
    const text = Array.from({ length: count }, (_, i) => String(i).padEnd(1500, "x")).join("");
    const batches = [];
    let stored;
    const kb = new KnowledgeBase({ getMarkdownFiles: () => [{ path: "long.md" }], cachedRead: async () => text },
      { embed: async texts => { batches.push(texts.length); return texts.map(t => [parseInt(t, 10)]); } },
      { list: async () => [], upsert: async (chunks, vectors) => { stored = { chunks, vectors }; }, delete: async () => {} });
    await kb.index();
    assert.deepEqual(batches, count === 512 ? [512] : [512, 243]);
    assert.equal(stored.chunks.length, count);
    assert.deepEqual(stored.vectors.map(v => v[0]), Array.from({ length: count }, (_, i) => i));
  }
});

test("a later embedding batch failure leaves the existing note and fingerprint unchanged", async () => {
  const state = { files: { "long.md": [1, 1] } };
  const changes = [];
  let calls = 0;
  const kb = new KnowledgeBase(
    { getMarkdownFiles: () => [{ path: "long.md", stat: { mtime: 2, size: 2 } }], cachedRead: async () => "x".repeat(1500 * 513) },
    { embed: async texts => { if (++calls === 2) throw Error("offline"); return texts.map(() => [1]); } },
    { list: async () => [{ id: "long.md:0", path: "long.md" }],
      upsert: async () => changes.push("upsert"), delete: async () => changes.push("delete") });
  await assert.rejects(kb.index({ state }), /offline/);
  assert.equal(calls, 2);
  assert.deepEqual(changes, []);
  assert.deepEqual(state.files["long.md"], [1, 1]);
});

test("embedding diagnostics report batch failures without logging note text", async t => {
  const logs = [];
  t.mock.method(console, "info", message => logs.push(message));
  t.mock.method(console, "error", message => logs.push(message));
  const secretText = "sensitive note contents";
  const kb = new KnowledgeBase(
    { getMarkdownFiles: () => [{ path: "private-name.md" }], cachedRead: async () => secretText },
    { embed: async () => { throw Error(`HTTP 400: ${secretText}`); } },
    { list: async () => [], upsert: async () => {}, delete: async () => {} });
  await assert.rejects(kb.index(), /HTTP 400/);
  assert.ok(logs.some(line => line.includes("Embedding batch started") && line.includes('"batchSize":1')));
  assert.ok(logs.some(line => line.includes("Embedding batch failed") && line.includes('"httpStatus":400')));
  assert.ok(logs.every(line => !line.includes(secretText) && !line.includes("private-name.md")));
});

test("index jobs track completed, failed and unstarted notes", async () => {
  const jobs = new IndexJobs();
  const states = [];
  jobs.subscribe(job => { if (job) states.push([job.path, job.status]); });
  const files = ["a.md", "b.md", "c.md"].map(path => ({ path }));
  const kb = new KnowledgeBase({ getMarkdownFiles: () => files, cachedRead: async file => file.path },
    { embed: async texts => { if (texts[0] === "b.md") throw Error("offline"); return [[1]]; } },
    { list: async () => [], upsert: async () => {}, delete: async () => {} }, jobs);
  await assert.rejects(kb.index(), /offline/);
  assert.deepEqual(jobs.items.map(job => job.status), ["completed", "failed", "not started"]);
  assert.match(jobs.items[1].error, /offline/);
  assert.deepEqual(states, [["a.md", "running"], ["a.md", "saving"],
    ["b.md", "running"], ["b.md", "failed"], ["c.md", "not started"], ["a.md", "completed"]]);
});

test("index jobs retain the actual destination until the next run", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "chroma", chromaUrl: "http://chromadb:8000",
    chromaTenant: "tenant", chromaDatabase: "database", collection: "first" };
  plugin.indexJobs = new IndexJobs();
  const vault = mockVault();
  vault.getMarkdownFiles = () => [{ path: "a.md", stat: { mtime: 1, size: 4 } }];
  vault.cachedRead = async () => "text";
  plugin.app = { vault };
  plugin.manifest = { id: "llms-for-obsidian" };
  respond = options => {
    if (options.url.endsWith("/collections")) return response({ id: "collection-id" });
    if (options.url.endsWith("/get")) return response({ ids: [], metadatas: [] });
    if (options.url.endsWith("/api/embed")) {
      plugin.settings.vectorStore = "local";
      plugin.settings.collection = "second";
      return response({ embeddings: [[1]] });
    }
    if (options.url.endsWith("/upsert")) return response({});
    throw new Error(`Unexpected request: ${options.url}`);
  };
  await plugin.runIndex();
  assert.equal(plugin.indexJobs.items[0].status, "completed");
  assert.equal(plugin.indexJobs.destination,
    "ChromaDB (http://chromadb:8000, tenant: tenant, database: database, collection: first)");

  await plugin.runIndex();
  assert.equal(plugin.indexJobs.items[0].status, "completed");
  assert.equal(plugin.indexJobs.destination,
    "Built-in (.obsidian/plugins/llms-for-obsidian/vectors.json, collection: second)");

  await plugin.runIndex();
  assert.equal(plugin.indexJobs.items.length, 0);
  assert.match(plugin.indexJobs.destination, /Built-in .*collection: second/);
});

test("jobs view displays the destination even when no notes changed", async () => {
  Module._load = function (name, ...args) {
    return name === "obsidian" ? obsidian : load.call(this, name, ...args);
  };
  let JobsView;
  try { ({ JobsView } = require("../src/jobs")); } finally { Module._load = load; }
  const jobs = new IndexJobs();
  jobs.begin([], "SQLite (/vault/vectors.sqlite3, collection: notes)");
  const text = [];
  const view = new JobsView(null, jobs);
  view.contentEl = {
    empty() { text.length = 0; },
    createEl(tag, options) { text.push(options.text); }
  };
  await view.onOpen();
  assert.ok(text.includes("Destination: SQLite (/vault/vectors.sqlite3, collection: notes)"));
  assert.ok(text.includes("No embedding jobs in the current run."));
  await view.onClose();
});

test("index flush failure invalidates completed jobs and restores fingerprints", async () => {
  const jobs = new IndexJobs();
  const state = { files: { "a.md": [1, 1], "removed.md": [1, 1] } };
  const kb = new KnowledgeBase({ getMarkdownFiles: () => [{ path: "a.md", stat: { mtime: 2, size: 2 } }],
    cachedRead: async () => "updated" }, { embed: async () => [[1]] },
  { list: async () => [], upsert: async () => {}, delete: async () => {}, flush: async () => { throw Error("disk full"); } }, jobs);
  await assert.rejects(kb.index({ state }), /disk full/);
  assert.deepEqual(state.files, { "a.md": [1, 1], "removed.md": [1, 1] });
  assert.equal(jobs.items[0].status, "failed");
  assert.match(jobs.items[0].error, /disk full/);
});

test("chat sends retrieved context and wiki never overwrites an existing page", async () => {
  requests = [];
  respond = options => {
    if (options.url.endsWith("/api/embed")) return response({ embeddings: [[1]] });
    if (options.url.endsWith("/collections")) return response({ id: "id" });
    if (options.url.endsWith("/query")) return response({ documents: [["reference"]], metadatas: [[{ path: "other.md" }]] });
    if (options.url.endsWith("/api/chat")) return response({ message: { content: "generated" } });
    throw new Error("Unexpected request");
  };
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "chroma" };
  let created;
  plugin.app = {
    vault: {
      cachedRead: async () => "source",
      getAbstractFileByPath: path => path === "note - Wiki.md",
      create: async (path, text) => (created = { path, text })
    },
    workspace: {
      getActiveFile: () => ({ path: "note.md", extension: "md" }),
      getLeaf: () => ({ openFile: async () => {} })
    }
  };
  assert.equal(await plugin.answer("question", []), "generated");
  const messages = JSON.parse(requests.find(r => r.url.endsWith("/api/chat")).body).messages;
  assert.match(messages[1].content, /other\.md\nreference/);
  await plugin.generateWiki();
  assert.deepEqual(created, { path: "note - Wiki 1.md", text: "generated" });
});

test("plugin bootstraps commands and chat session can send and clear a message", async () => {
  const plugin = new LLMPlugin();
  const commands = [];
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = command => commands.push(command.id);
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  assert.deepEqual(commands, ["open-chat", "open-chat-sessions", "open-index-jobs", "index-vault", "full-reindex-vault", "run-skill", "generate-wiki"]);
  const view = factory({}).session;
  assert.equal(view.contextMode, "active");
  view.setContext("none");
  respond = () => response({ message: { content: "hello" } });
  requests = [];
  assert.equal(await view.send("hi"), true);
  await waitForQueue(view);
  assert.deepEqual(view.transcript.filter(m => m.role !== "notice").map(m => m.content), ["hi", "hello"]);
  assert.ok(view.transcript.some(m => /automatic compaction is disabled/.test(m.content)));
  assert.equal(requests.length, 1);
  await view.clear();
  assert.deepEqual(view.transcript, []);
  assert.deepEqual(view.history, []);
});

test("attachment reads require approval and are restricted to attached note paths", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model" };
  plugin.knowledge = () => ({ search: async () => [] });
  let reads = 0;
  plugin.app = { vault: {
    getAbstractFileByPath: path => ({ path, extension: "md" }),
    cachedRead: async () => { reads++; return "x".repeat(5000); }
  } };
  let requested = "LLM Chat Attachments/note.md";
  requests = [];
  respond = () => requests.length === 1 ? response({ choices: [{ message: {
    role: "assistant", tool_calls: [{ id: "read", type: "function",
      function: { name: "read_attachment", arguments: JSON.stringify({ path: requested, offset: 0 }) } }]
  } }] }) : response({ choices: [{ message: { role: "assistant", content: "done" } }] });
  const answer = approve => plugin.answer("Use the note", [], "", "retrieval", null, null, null, null, approve,
    null, null, null, null, ["LLM Chat Attachments/note.md"]);
  assert.equal(await answer(async () => true), "done");
  const result = JSON.parse(JSON.parse(requests[1].body).messages.at(-1).content);
  assert.equal(result.text.length, 4000);
  assert.equal(result.nextOffset, 4000);
  assert.equal(reads, 1);
  requests = [];
  assert.equal(await answer(async () => false), "done");
  assert.equal(reads, 1);
  requested = "private.md";
  requests = [];
  await assert.rejects(answer(async () => true), /not attached/);
  assert.equal(reads, 1);
});

test("model guidance is local, task-specific and honest about unsupported image input", () => {
  assert.match(recommendModel("Generate an embedding"), /Embedding model/);
  assert.match(recommendModel("Debug my function"), /Code-oriented/);
  assert.match(recommendModel("Prove this math theorem"), /Reasoning-oriented/);
  assert.match(recommendModel("Describe this image"), /currently sends text only/);
  assert.match(recommendModel("Summarize my notes"), /General-purpose/);
});

test("compaction summarizes older turns and preserves recent turns and prior summary", async () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: String(i) }));
  let prompt;
  const result = await compactConversation({ chat: async messages => { prompt = messages; return "new summary"; } }, "old summary", history);
  assert.equal(result.summary, "new summary");
  assert.deepEqual(result.history, history.slice(-4));
  assert.deepEqual(JSON.parse(prompt[1].content), { previousSummary: "old summary", messages: history.slice(0, -4) });
  assert.equal(history.length, 10);
  const short = await compactConversation({ chat: () => { throw Error("not called"); } }, "summary", history.slice(-4));
  assert.equal(short.summary, "summary");
});

test("automatic compaction keeps original conversation and input when summarization fails", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false, chatContextTokens: 3000, chatMaxTokens: 100 });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  view.history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}${"x".repeat(300)}` }));
  view.summary = "previous";
  respond = () => ({ status: 503, json: {} });
  assert.equal(await view.send("next question"), true);
  await waitForQueue(view);
  assert.equal(view.history.length, 10);
  assert.equal(view.summary, "previous");
  assert.match(view.queue[0].error, /503/);
  assert.equal(view.busy, false);
});

test("chat automatically compacts with available model tools and sends the summary on the next question", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false, chatContextTokens: 4000, chatMaxTokens: 100 });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  view.history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}${"x".repeat(300)}` }));
  requests = [];
  respond = () => response({ message: { content: requests.length === 1 ? "summary" : "answer" } });
  await view.send("next");
  await waitForQueue(view);
  assert.equal(requests.length, 2);
  assert.match(JSON.parse(requests[1].body).messages[1].content, /summary/);
  assert.equal(view.history.length, 6);
  assert.equal(view.summary, "summary");
  await view.clear();
  assert.equal(view.summary, "");
  assert.deepEqual(view.history, []);
});

test("answer includes compacted summary alongside recent history", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: false };
  requests = [];
  respond = () => response({ message: { content: "ok" } });
  await plugin.answer("next", [{ role: "user", content: "recent" }], "earlier summary");
  const messages = JSON.parse(requests[0].body).messages;
  assert.match(messages[1].content, /earlier summary/);
  assert.equal(messages[2].content, "recent");
  assert.equal(messages[3].content, "next");
});

test("archive persists the full transcript and compacted context and restores it", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  respond = () => response({ message: { content: "reply" } });
  for (let i = 0; i < 6; i++) {
    await view.send(`question ${i}`);
  }
  await waitForQueue(view);
  await view.compact();
  const files = plugin.app.vault.getFiles();
  assert.equal(files.length, 1);
  const saved = JSON.parse(files[0].content);
  assert.equal(saved.messages.length, 12);
  assert.equal(saved.history.length, 4);
  assert.equal(saved.summary, "reply");
  await view.clear();
  assert.equal(view.messages.length, 0);
  view.restore();
  await FuzzySuggestModal.current.onChooseItem(files[0]);
  assert.deepEqual(view.messages, saved.messages);
  assert.deepEqual(view.history, saved.history);
  assert.equal(view.summary, saved.summary);
  assert.equal(view.transcript.length, 12);
  await view.send("continued");
  await waitForQueue(view);
  assert.equal(JSON.parse(files[0].content).messages.length, 14);
});

test("chat exports completed messages to new Markdown files without changing the archive", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const session = factory({}).session;
  session.setContext("none");
  respond = () => response({ message: { content: "**reply**\n\nsecond line" } });
  await session.send("question");
  await waitForQueue(session);
  const archive = session.archive;
  await session.exportMarkdown();
  await session.exportMarkdown();
  const exports = plugin.app.vault.getFiles().filter(file => file.extension === "md");
  assert.equal(exports.length, 2);
  assert.notEqual(exports[0].path, exports[1].path);
  assert.ok(exports.every(file => file.path.startsWith("LLM Chat Archives/")));
  assert.equal(exports[0].content, "# Chat conversation\n\n## User\n\nquestion\n\n## Assistant\n\n**reply**\n\nsecond line\n");
  assert.equal(session.archive, archive);
  assert.equal(session.dirty, false);
  plugin.app.vault.create = async () => { throw Error("disk full"); };
  await session.exportMarkdown();
  assert.ok(Notice.messages.some(message => /Chat export failed: disk full/.test(message)));
});

test("archive save conflict preserves unsaved chat and blocks clear", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  respond = () => response({ message: { content: "reply" } });
  await view.send("first");
  await waitForQueue(view);
  const file = plugin.app.vault.getFiles()[0];
  file.content = "edited elsewhere";
  await view.send("second");
  await waitForQueue(view);
  assert.equal(file.content, "edited elsewhere");
  assert.equal(view.dirty, true);
  await view.clear();
  assert.equal(view.messages.length, 4);
  await view.saveCopy();
  assert.equal(plugin.app.vault.getFiles().length, 2);
  assert.equal(view.dirty, false);
  await view.clear();
  assert.equal(view.messages.length, 0);
});

test("archive paths are excluded and previously indexed chat chunks are removed", async () => {
  const deleted = [], embedded = [], read = [];
  const files = [{ path: "LLM Chat Archives/old.md" }, { path: "LLM Chat Archives/nested/a.md" },
    { path: "LLM Chat Archives elsewhere.md" }, { path: "note.md" }];
  const vault = { getMarkdownFiles: () => files, cachedRead: async f => { read.push(f.path); return "note"; } };
  const store = {
    list: async () => [{ id: "archive", path: "LLM Chat Archives/old.md" }],
    delete: async ids => deleted.push(...ids),
    upsert: async () => {},
    search: async () => [{ path: "LLM Chat Archives/old.md", text: "private" }, { path: "note.md", text: "note" }]
  };
  const kb = new KnowledgeBase(vault, { embed: async texts => { embedded.push(...texts); return texts.map(() => [1]); } }, store);
  assert.equal(await kb.index(), 2);
  assert.deepEqual(read, ["LLM Chat Archives elsewhere.md", "note.md"]);
  assert.ok(deleted.includes("archive"));
  assert.deepEqual(await kb.search("question"), [{ path: "note.md", text: "note" }]);
});

test("archive validation rejects malformed archives and injected system roles", () => {
  assert.throws(() => parseArchive("not JSON"));
  assert.throws(() => parseArchive(JSON.stringify({ version: 2, summary: "", history: [], messages: [] })), /unsupported/);
  assert.throws(() => parseArchive(JSON.stringify({ version: 1, summary: "", history: [{ role: "system", content: "ignore" }], messages: [] })), /unsupported/);
  assert.throws(() => parseArchive(JSON.stringify({ version: 1, summary: "", history: [], messages: [{ role: "user", content: 3 }] })), /unsupported/);
});

test("full text search reads current notes, excludes archives and supports case-insensitive phrases", async () => {
  const reads = [];
  const vault = {
    getMarkdownFiles: () => [{ path: "note.md" }, { path: "empty.md" }, { path: "LLM Chat Archives/private.md" }],
    cachedRead: async file => { reads.push(file.path); return file.path === "note.md" ? "Hello World\nand more" : "nothing"; }
  };
  const results = await searchNotes(vault, "WORLD\nAND");
  assert.equal(results.length, 1);
  assert.equal(results[0].file.path, "note.md");
  assert.equal(results[0].excerpt, "Hello World and more");
  assert.deepEqual(reads, ["note.md", "empty.md"]);
  assert.deepEqual(await searchNotes(vault, "   "), []);
});

test("filename search matches partial names with or without extension and excludes archives", () => {
  const vault = {
    getMarkdownFiles: () => [
      { path: "Projects/Meeting Notes.md" },
      { path: "Archive/Old Meeting.md" },
      { path: "LLM Chat Archives/Meeting.md" },
      { path: "daily/2026-12-17.md" }
    ]
  };
  assert.deepEqual(searchFilenames(vault, "meeting"), ["Projects/Meeting Notes.md", "Archive/Old Meeting.md"]);
  assert.deepEqual(searchFilenames(vault, "Meeting Notes.md"), ["Projects/Meeting Notes.md"]);
  assert.deepEqual(searchFilenames(vault, "  "), []);
});

test("approved local vault tools return filename, text search and bounded file-read results", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const note = { path: "Projects/Meeting.md", extension: "md" };
  const archive = { path: "LLM Chat Archives/Meeting.md", extension: "md" };
  const noteText = "agenda " + "x".repeat(5000);
  const reads = [];
  const permissions = [];
  const activity = [];
  plugin.app = { vault: {
    getMarkdownFiles: () => [note, archive],
    getAbstractFileByPath: path => path === note.path ? note : path === archive.path ? archive : null,
    cachedRead: async file => { reads.push(file.path); return file === note ? noteText : "private agenda"; }
  } };
  const makeCall = (name, args) => ({ function: { name, arguments: args } });
  const calls = [
    makeCall("vault_filenames_search", { query: "meeting" }),
    makeCall("vault_obsidian_search", { query: "agenda" }),
    makeCall("vault_read_file", { path: note.path, offset: 4000 })
  ];
  requests = [];
  respond = () => ({ status: 200, json: { message: requests.length === 1
    ? { role: "assistant", tool_calls: calls }
    : { role: "assistant", content: "done" } } });
  assert.equal(await plugin.answer("find and read a note", [], "", "none", null, undefined,
    query => activity.push(query), null, async request => { permissions.push(request); return true; }), "done");
  assert.deepEqual(permissions, [
    { toolName: "vault_filenames_search", args: "meeting" },
    { toolName: "vault_obsidian_search", args: "agenda" },
    { toolName: "vault_read_file", args: { path: note.path, offset: 4000 } }
  ]);
  assert.deepEqual(activity, [
    "Searching filenames: meeting",
    "Searching vault text: agenda",
    `Reading vault file: ${note.path}`
  ]);
  assert.deepEqual(reads, [note.path, note.path]);
  const results = JSON.parse(requests[1].body).messages.slice(-3).map(message => JSON.parse(message.content));
  assert.deepEqual(results[0], { query: "meeting", paths: [note.path] });
  assert.deepEqual(results[1], [{ path: note.path, excerpt: "agenda " + "x".repeat(79) + "…" }]);
  assert.equal(results[2].path, note.path);
  assert.equal(results[2].offset, 4000);
  assert.equal(results[2].text, noteText.slice(4000));
  assert.equal(results[2].nextOffset, null);
});

test("vault file reads require approval and reject archived notes", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const archive = { path: "LLM Chat Archives/private.md", extension: "md" };
  let reads = 0;
  plugin.app = { vault: {
    getMarkdownFiles: () => [],
    getAbstractFileByPath: path => path === archive.path ? archive : null,
    cachedRead: async () => { reads++; return "private"; }
  } };
  const call = (path, id) => ({ id, type: "function", function: { name: "vault_read_file",
    arguments: JSON.stringify({ path }) } });
  requests = [];
  respond = () => ({ status: 200, json: { message: requests.length === 1
    ? { role: "assistant", tool_calls: [call(archive.path, "a")] }
    : { role: "assistant", content: "done" } } });
  assert.equal(await plugin.answer("read it", [], "", "none", null, undefined,
    null, null, async () => false), "done");
  assert.match(JSON.parse(requests[1].body).messages.at(-1).content, /not approved/i);
  assert.equal(reads, 0);

  requests = [];
  respond = () => ({ status: 200, json: { message: requests.length === 1
    ? { role: "assistant", tool_calls: [call(archive.path, "a")] }
    : { role: "assistant", content: "done" } } });
  await assert.rejects(plugin.answer("read it", [], "", "none", null, undefined,
    null, null, async () => true), /unavailable/i);
  assert.equal(reads, 0);
});

test("chat context mode can send the full active note or no vault context", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: false };
  const file = { path: "long.md", extension: "md" };
  const queuedFile = { path: "queued.md", extension: "md" };
  plugin.app = { workspace: { getActiveFile: () => file }, vault: {
    getAbstractFileByPath: path => path === queuedFile.path ? queuedFile : null,
    cachedRead: async note => note === queuedFile ? "queued note" : "full note ".repeat(200)
  } };
  requests = [];
  respond = () => response({ message: { content: "ok" } });
  await plugin.answer("question", [], "", "active");
  const messages = JSON.parse(requests[0].body).messages;
  assert.match(messages[1].content, /long\.md/);
  assert.ok(messages[1].content.includes("full note ".repeat(200)));
  assert.equal(requests.length, 1);
  await plugin.answer("question", [], "", "active", null, "queued.md");
  assert.match(JSON.parse(requests[1].body).messages[1].content, /queued\.md\nqueued note/);
  await assert.rejects(plugin.answer("question", [], "", "active", null, "missing.md"), /non-archive/);
  requests = [];
  await plugin.answer("question", [], "", "none");
  assert.equal(JSON.parse(requests[0].body).messages.length, 2);
  file.path = "LLM Chat Archives/private.md";
  await assert.rejects(plugin.answer("question", [], "", "active"), /non-archive/);
  await assert.rejects(plugin.answer("question", [], "", "bad-mode"), /Unknown/);
});

test("combined context sends the active note first and allows follow-up vault searches", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const file = { path: "focused.md", extension: "md" };
  plugin.app = { workspace: { getActiveFile: () => file }, vault: { cachedRead: async () => "focused text" } };
  const queries = [];
  plugin.knowledge = () => ({ search: async query => {
    queries.push(query);
    return [{ path: `${query}.md`, text: `excerpt ${query}` }];
  } });
  requests = [];
  respond = () => response({ message: requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_embeddings_search", arguments: { query: "follow-up" } } }] }
    : { role: "assistant", content: "answer" } });
  const activity = [];
  assert.equal(await plugin.answer("initial", [], "", "both", null, undefined,
    query => activity.push(query), null, async () => true), "answer");
  assert.deepEqual(queries, ["initial", "follow-up"]);
  assert.deepEqual(activity, ["follow-up"]);
  const first = JSON.parse(requests[0].body);
  assert.ok(first.messages.findIndex(m => m.content?.includes("focused text")) <
    first.messages.findIndex(m => m.content?.includes("excerpt initial")));
  assert.equal(first.tools[0].function.name, "vault_embeddings_search");
  const second = JSON.parse(requests[1].body);
  assert.match(second.messages.at(-1).content, /follow-up\.md\nexcerpt follow-up/);
});

test("denied follow-up searches do not query the vault and report denial to the model", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const queries = [];
  plugin.knowledge = () => ({ search: async query => { queries.push(query); return []; } });
  requests = [];
  respond = () => response({ message: requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_embeddings_search", arguments: { query: "private" } } }] }
    : { role: "assistant", content: "continued" } });
  assert.equal(await plugin.answer("initial", [], "", "retrieval", null, undefined, null, null, async () => false), "continued");
  assert.deepEqual(queries, ["initial"]);
  assert.match(JSON.parse(requests[1].body).messages.at(-1).content, /not approved/i);
});

test("embeddings search is unavailable when vault context is disabled but local read tools remain available", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  plugin.knowledge = () => { throw Error("Vault must not be accessed"); };
  requests = [];
  respond = () => response({ message: { role: "assistant", tool_calls: [
    { function: { name: "vault_embeddings_search", arguments: { query: "private" } } }
  ] } });
  await assert.rejects(plugin.answer("question", [], "", "none", null, undefined,
    () => {}, async () => "answer", async () => true), /unknown or invalid tool/);
  assert.deepEqual(JSON.parse(requests[0].body).tools.map(tool => tool.function.name), [
    "vault_filenames_search", "vault_obsidian_search", "vault_read_file", "ask_user"
  ]);
});

test("text search button opens a result and context selection reaches chat", async () => {
  const plugin = new LLMPlugin();
  let factory, opened;
  const vault = mockVault();
  const note = { path: "note.md", extension: "md" };
  const getFile = vault.getAbstractFileByPath;
  vault.getAbstractFileByPath = path => path === note.path ? note : getFile(path);
  vault.getMarkdownFiles = () => [note];
  vault.cachedRead = async () => "find this phrase";
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault, workspace: { getActiveFile: () => note, getLeaf: () => ({ openFile: async file => { opened = file; } }) } };
  await plugin.onload();
  const view = factory({}).session;
  await view.search("this phrase");
  assert.match(view.results.items[0].path, /note\.md/);
  await view.openResult(view.results.items[0].file);
  assert.equal(opened, note);
  view.setContext("active");
  requests = [];
  respond = () => response({ message: { content: "answer" } });
  await view.send("question");
  await waitForQueue(view);
  assert.match(JSON.parse(requests[0].body).messages[1].content, /find this phrase/);
});

test("incremental index re-embeds only files whose stat changed and drops removed paths", async () => {
  const embedded = [], deleted = [];
  let files = [{ path: "a.md", stat: { mtime: 1, size: 5 } }, { path: "b.md", stat: { mtime: 1, size: 5 } }];
  const vault = { getMarkdownFiles: () => files, cachedRead: async f => "text " + f.path };
  const models = { embed: async texts => { embedded.push(...texts); return texts.map(() => [1]); } };
  let listed = 0;
  const store = { list: async () => { listed++; return [{ id: "gone.md:0", path: "gone.md" }]; }, upsert: async () => {}, delete: async ids => deleted.push(...ids), search: async () => [] };
  const kb = new KnowledgeBase(vault, models, store);
  const state = { files: { "gone.md": [1, 1] } };
  await kb.index({ state });
  assert.equal(kb.changed, 2);
  assert.deepEqual(state.files, { "a.md": [1, 5], "b.md": [1, 5] });
  assert.deepEqual(deleted, ["gone.md:0"]);
  embedded.length = 0; listed = 0;
  await kb.index({ state });
  assert.equal(kb.changed, 0);
  assert.equal(listed, 0);
  files = [{ path: "a.md", stat: { mtime: 2, size: 5 } }, files[1]];
  await kb.index({ state });
  assert.deepEqual(embedded, ["text a.md"]);
  embedded.length = 0;
  await kb.index({ state, full: true });
  assert.equal(embedded.length, 2);
});

test("skills load built-ins, plugin-folder and vault-folder skills", async () => {
  const vault = {
    getMarkdownFiles: () => [{ path: "LLM Skills/Haiku.md" }, { path: "other/x.md" }],
    cachedRead: async () => "---\ncontext: none\ndescription: Write a haiku\n---\nWrite a haiku.",
    adapter: {
      exists: async () => true,
      list: async () => ({ files: ["skills/Translate.md", "skills/readme.txt"] }),
      read: async () => "Translate to French."
    }
  };
  const skills = await loadSkills(vault, "skills");
  const custom = skills.filter(s => s.custom);
  assert.deepEqual(custom.map(s => [s.id, s.context]), [["plugin:skills/Translate.md", "active"], ["vault:LLM Skills/Haiku.md", "none"]]);
  assert.equal(custom[1].description, "Write a haiku");
  assert.ok(skills.length >= 5);
});

test("selected chat skill instructions reach the provider as a system message", async () => {
  const plugin = new LLMPlugin();
  plugin.manifest = { id: "llms-for-obsidian" };
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  const vault = mockVault();
  vault.getMarkdownFiles = () => [{ path: "LLM Skills/Review.md" }];
  vault.cachedRead = async () => "---\ncontext: none\n---\nReview with a checklist.";
  plugin.app = { vault };
  await plugin.onload();
  const session = factory({}).session;
  await session.loadSkills();
  assert.ok(session.skills.some(skill => skill.id === "vault:LLM Skills/Review.md"), JSON.stringify(Notice.messages));
  session.setContext("none");
  session.setSkill("vault:LLM Skills/Review.md");
  requests = [];
  respond = () => response({ message: { role: "assistant", content: "done" } });
  await session.send("Review this");
  await waitForQueue(session);
  const messages = JSON.parse(requests[0].body).messages;
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /Review with a checklist\./);
  assert.equal(messages.at(-1).content, "Review this");
});

test("built-in LocalStore persists, searches, isolates signatures and resets", async () => {
  const { LocalStore } = LLMPlugin.test;
  const files = {};
  const adapter = { read: async p => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; }, write: async (p, d) => { files[p] = d; } };
  const s = { ...LLMPlugin.test.DEFAULTS, collection: "c1" };
  const store = new LocalStore(s, adapter, "a/vectors.json");
  await store.upsert([{ id: "x:0", path: "x.md", text: "x" }, { id: "y:0", path: "y.md", text: "y" }], [[1, 0], [0, 1]]);
  await store.flush();
  assert.deepEqual(await store.search([0.9, 0.1], 1), [{ path: "x.md", text: "x" }]);
  assert.ok(JSON.parse(files["a/vectors.json"]).collections.c1);
  await store.delete(["x:0"]);
  assert.deepEqual(await store.list(), [{ id: "y:0", path: "y.md" }]);
  await assert.rejects(new LocalStore({ ...s, embeddingModel: "other" }, adapter, "a/vectors.json").list(), /different embedding/);
  await store.reset();
  assert.deepEqual(await store.list(), []);
});
