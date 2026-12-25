const test = require("node:test");
const assert = require("node:assert/strict");
const { response, mockVault, LLMPlugin, h, obsidian } = require("../../test-support/plugin-harness");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
const { ChromaStore } = requireWithMocks("src/retrieval/chromastore", { obsidian });
const { KnowledgeBase, chunkNote } = requireWithMocks("src/retrieval/knowledge", { obsidian });
const { IndexJobs } = requireWithMocks("src/retrieval/jobs", { obsidian });
const { LocalStore, releaseLocalStores } = requireWithMocks("src/retrieval/localstore", { obsidian });

test("Chroma v2 adapter creates, lists, upserts, searches and deletes", async () => {
  h.requests = [];
  h.respond = options => {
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
  assert.equal(h.requests.filter(r => r.url.endsWith("/collections")).length, 1);
  assert.match(h.requests[0].url, /\/api\/v2\/tenants\/default_tenant\/databases\/default_database\/collections$/);
  assert.deepEqual(JSON.parse(h.requests[2].body).embeddings, [[1]]);
  assert.deepEqual(JSON.parse(h.requests[4].body).ids, ["a"]);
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
  assert.deepEqual(states, [["a.md", "running"], ["a.md", "completed"],
    ["b.md", "running"], ["b.md", "failed"], ["c.md", "not started"]]);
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
  plugin.manifest = { id: "llms-for-vaults" };
  h.respond = options => {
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
    "Built-in (.obsidian/plugins/llms-for-vaults/vectors.json, collection: second)");

  await plugin.runIndex();
  assert.equal(plugin.indexJobs.items.length, 0);
  assert.match(plugin.indexJobs.destination, /Built-in .*collection: second/);
});

test("text search uses stored chunks only for files unchanged since they were indexed", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, textSearchMaxFileMB: 0.5, textSearchLargeFileFallbacks: ["embeddings"] };
  const requested = [];
  plugin.knowledge = () => ({ store: { chunksForPath: async path => { requested.push(path); return [{ id: `${path}:0`, text: "chunk" }]; } } });
  plugin.indexState = { config: plugin.indexConfig(), files: { "a.md": [1, 4] } };
  const options = plugin.textSearchOptions();
  assert.equal(options.maxRe2FileBytes, 524288);
  assert.deepEqual(options.largeFileFallbacks, ["embeddings"]);
  assert.deepEqual(await options.indexedChunks({ path: "a.md", stat: { mtime: 1, size: 4 } }), [{ id: "a.md:0", text: "chunk" }]);
  assert.equal(await options.indexedChunks({ path: "a.md", stat: { mtime: 2, size: 4 } }), null);
  assert.equal(await options.indexedChunks({ path: "b.md", stat: { mtime: 1, size: 4 } }), null);
  plugin.settings.collection = "other";
  assert.equal(await options.indexedChunks({ path: "a.md", stat: { mtime: 1, size: 4 } }), null);
  assert.deepEqual(requested, ["a.md"]);
});

// Records everything a view builds so tests can assert on text, classes and attributes.
function fakeDom() {
  const all = [];
  const make = (options = {}) => {
    const el = {
      text: options.text ?? "", cls: options.cls ?? "", attr: { ...options.attr }, style: {}, listeners: {},
      empty() { el.text = ""; el.children = []; },
      setText(text) { el.text = text; },
      setAttr(name, value) { el.attr[name] = value; },
      addEventListener(event, callback) { el.listeners[event] = callback; },
      createEl(tag, child) { return el.add(tag, child); },
      createSpan(child) { return el.add("span", child); },
      add(tag, child) { const created = make(child); created.tag = tag; el.children.push(created); all.push(created); return created; },
      children: []
    };
    return el;
  };
  const root = make();
  return { root, all, texts: () => all.map(el => el.text), withClass: name => all.filter(el => String(el.cls).split(" ").includes(name)) };
}

test("jobs view displays the destination even when no notes changed", async () => {
  const { JobsView } = requireWithMocks("src/retrieval/jobs", { obsidian });
  const jobs = new IndexJobs();
  jobs.begin([], "SQLite (/vault/vectors.sqlite3, collection: notes)");
  const dom = fakeDom();
  const view = new JobsView(null, jobs);
  view.contentEl = dom.root;
  await view.onOpen();
  assert.ok(dom.texts().includes("Destination: SQLite (/vault/vectors.sqlite3, collection: notes)"));
  assert.ok(dom.texts().includes("No embedding jobs in the current run."));
  assert.equal(dom.withClass("llms-jobs-summary").length, 0);
  await view.onClose();
});

test("jobs view shows progress, per-status counts and colour classes, and keeps them current", async () => {
  const { JobsView } = requireWithMocks("src/retrieval/jobs", { obsidian });
  const jobs = new IndexJobs();
  const [a, b, c] = jobs.begin([{ path: "Notes/Deep/a.md" }, { path: "b.md" }, { path: "c.md" }], "Built-in");
  const dom = fakeDom();
  const view = new JobsView(null, jobs);
  view.contentEl = dom.root;
  await view.onOpen();
  const chips = () => dom.withClass("llms-jobs-summary")[0].children.map(chip => chip.text);
  assert.deepEqual(chips(), ["3 queued"]);
  assert.equal(dom.withClass("llms-job-folder")[0].text, "Notes/Deep/");
  assert.equal(dom.withClass("llms-job-name")[0].text, "a.md");
  assert.equal(dom.withClass("llms-job-name")[1].text, "b.md");

  jobs.update(a, "running");
  jobs.update(a, "saving");
  jobs.update(a, "completed");
  jobs.update(b, "failed", "offline");
  jobs.update(c, "not started");
  assert.deepEqual(jobs.progress(), { total: 3, done: 3, counts: { queued: 0, running: 0, saving: 0, completed: 1, failed: 1, "not started": 1 } });
  assert.deepEqual(chips(), ["1 completed", "1 failed", "1 not started"]);
  assert.equal(dom.withClass("llms-jobs-progress-text")[0].text, "3 of 3 notes processed");
  assert.equal(dom.withClass("llms-jobs-track")[0].attr["aria-valuenow"], "3");
  assert.equal(dom.withClass("llms-jobs-bar")[0].style.width, "100%");
  assert.match(dom.withClass("llms-job-error")[1].text, /offline/);
  await view.onClose();
});

test("the index scheduler does not run before the first index or while scheduling is disabled or busy", async t => {
  const hour = 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: 48 * hour });
  const plugin = new LLMPlugin();
  plugin.app = { vault: mockVault() };
  plugin.settings = { ...DEFAULTS, useRetrieval: true, autoIndexHours: 1, fullReindexDays: 1 };
  const runIndex = t.mock.method(plugin, "runIndex", async () => {});

  await plugin.tick();
  assert.equal(runIndex.mock.callCount(), 0, "no previous indexing run");

  const state = await plugin.loadIndexState();
  state.lastRun = state.lastFull = hour;
  plugin.settings.useRetrieval = false;
  await plugin.tick();
  assert.equal(runIndex.mock.callCount(), 0, "scheduling is off");

  plugin.settings.useRetrieval = true;
  plugin.indexing = true;
  await plugin.tick();
  assert.equal(runIndex.mock.callCount(), 0, "indexing is already running");

  plugin.indexing = false;
  plugin.settings.autoIndexHours = plugin.settings.fullReindexDays = 0;
  await plugin.tick();
  assert.equal(runIndex.mock.callCount(), 0, "both intervals are disabled");
});

test("the index scheduler honors interval boundaries and prefers a due full rebuild", async t => {
  const hour = 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: hour });
  const plugin = new LLMPlugin();
  plugin.app = { vault: mockVault() };
  plugin.settings = { ...DEFAULTS, useRetrieval: true, autoIndexHours: 1, fullReindexDays: 1 };
  const state = await plugin.loadIndexState();
  state.lastRun = state.lastFull = Date.now();
  const runIndex = t.mock.method(plugin, "runIndex", async () => {});
  const requests = () => runIndex.mock.calls.map(call => call.arguments);

  t.mock.timers.tick(hour - 1);
  await plugin.tick();
  assert.deepEqual(requests(), []);

  t.mock.timers.tick(1);
  await plugin.tick();
  assert.deepEqual(requests(), [[{ auto: true }]]);

  runIndex.mock.resetCalls();
  t.mock.timers.tick(23 * hour - 1);
  await plugin.tick();
  assert.deepEqual(requests(), [[{ auto: true }]], "full rebuild is not due yet");

  runIndex.mock.resetCalls();
  t.mock.timers.tick(1);
  await plugin.tick();
  assert.deepEqual(requests(), [[{ auto: true, full: true }]], "both are due; only the full rebuild runs");
});

test("scheduled indexing skips matching files and continues without opening approvals", async t => {
  const hour = 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: hour });
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: true, autoIndexHours: 1, fullReindexDays: 0,
    vectorStore: "local", embeddingProvider: "openai",
    embeddingUrl: "https://embed.example.com/v1", piiScanEnabled: false,
    piiRules: [{ id: "secret", name: "Secret", pattern: "SECRET", targets: ["all_vault_content"] }] };
  plugin.indexJobs = new IndexJobs();
  const vault = mockVault();
  vault.getMarkdownFiles = () => ["sensitive.md", "plain.md"].map(path => ({ path, stat: { mtime: 1, size: 1 } }));
  vault.cachedRead = async file => file.path === "sensitive.md" ? "SECRET" : "ordinary";
  plugin.app = { vault };
  plugin.manifest = { id: "llms-for-vaults" };
  plugin.openJobs = () => { throw new Error("scheduled indexing should not open a view"); };
  h.requests = [];
  h.respond = options => {
    if (options.url.endsWith("/embeddings")) return response({ data: [{ index: 0, embedding: [1] }] });
    throw new Error(`Unexpected request: ${options.url}`);
  };
  const state = await plugin.loadIndexState();
  state.config = plugin.indexConfig();
  state.lastRun = state.lastFull = Date.now();
  t.mock.timers.tick(hour);
  await plugin.tick();
  assert.deepEqual(plugin.indexJobs.items.map(item => item.status), ["skipped", "completed"]);
  const requests = h.requests.filter(request => request.url.endsWith("/embeddings"));
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].body).input, ["ordinary"]);
  assert.equal(plugin.indexState.files["sensitive.md"], undefined);
});

test("unloading during view activation denies an embedding approval", async () => {
  const plugin = new LLMPlugin();
  plugin.indexJobs = new IndexJobs();
  let finishOpening;
  plugin.openJobs = () => new Promise(resolve => { finishOpening = resolve; });
  const approval = plugin.requestEmbeddingApproval({ source: { type: "query" }, rules: [] });
  plugin.onunload();
  plugin.indexJobs.views = 1;
  finishOpening();
  assert.equal(await approval, false);
  assert.equal(plugin.indexJobs.pendingApprovals.length, 0);
});

test("index flush failure fails unsaved jobs and restores fingerprints", async () => {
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

test("checkpointed notes complete before the run ends and survive a later flush failure", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const jobs = new IndexJobs();
  const statuses = () => jobs.items.map(job => job.status);
  const state = { files: { "a.md": [1, 1], "b.md": [1, 1] } };
  const files = ["a.md", "b.md"].map(path => ({ path, stat: { mtime: 2, size: 2 } }));
  let flushes = 0;
  const kb = new KnowledgeBase({ getMarkdownFiles: () => files, cachedRead: async file => file.path }, {
    embed: async ([path]) => {
      if (path === "a.md") t.mock.timers.tick(61_000);
      else assert.deepEqual(statuses(), ["completed", "running"]);
      return [[1]];
    }
  }, {
    list: async () => [], upsert: async () => {}, delete: async () => {},
    flush: async () => {
      if (++flushes === 1) assert.deepEqual(statuses(), ["saving", "queued"]);
      else {
        assert.deepEqual(statuses(), ["completed", "saving"]);
        throw Error("disk full");
      }
    }
  }, jobs);
  await assert.rejects(kb.index({ state }), /disk full/);
  assert.deepEqual(statuses(), ["completed", "failed"]);
  assert.deepEqual(state.files, { "a.md": [2, 2], "b.md": [1, 1] });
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

test("search over-fetches so filtered archive results do not shrink the answer below the limit", async () => {
  const requested = [];
  const ranked = [
    ...Array.from({ length: 4 }, (_, i) => ({ path: `LLM Chat Archives/${i}.md`, text: "archived" })),
    ...Array.from({ length: 8 }, (_, i) => ({ path: `n${i}.md`, text: `note ${i}` }))
  ];
  const store = { search: async (vector, limit) => { requested.push(limit); return ranked.slice(0, limit); } };
  const kb = new KnowledgeBase({}, { embed: async texts => texts.map(() => [1]) }, store);
  assert.deepEqual((await kb.search("question")).map(result => result.path), ["n0.md", "n1.md", "n2.md", "n3.md", "n4.md"]);
  assert.deepEqual(requested, [15]);
  assert.equal((await kb.search("question", undefined, { limit: 2 })).length, 2);
});

test("periodic flushes back off in proportion to how long the last flush took", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const files = Array.from({ length: 6 }, (_, i) => ({ path: `n${i}.md` }));
  const vault = { getMarkdownFiles: () => files, cachedRead: async () => "text" };
  // Each file takes a minute to embed; each flush takes ten minutes, as rewriting a very large index might.
  const models = { embed: async texts => { t.mock.timers.tick(61_000); return texts.map(() => [1]); } };
  let flushes = 0;
  const store = { list: async () => [], upsert: async () => {}, delete: async () => {},
    flush: async () => { flushes++; t.mock.timers.tick(600_000); } };
  await new KnowledgeBase(vault, models, store).index();
  // One periodic flush after the first file (then 200 minutes must pass), plus the final flush.
  assert.equal(flushes, 2);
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

test("built-in LocalStore persists, searches, isolates signatures and resets", async () => {
  const files = {};
  const adapter = { read: async p => { if (!(p in files)) throw new Error("ENOENT"); return files[p]; }, write: async (p, d) => { files[p] = d; } };
  const s = { ...DEFAULTS, collection: "c1" };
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

test("LocalStore flush preserves mutations made during an adapter write", async t => {
  t.after(releaseLocalStores);
  const writeResolvers = [];
  const written = [];
  const data = new Map();
  const adapter = {
    read: async () => {
      if (!data.has(".obsidian/flush-race-vectors.json")) throw Error("missing");
      return data.get(".obsidian/flush-race-vectors.json");
    },
    write: (path, content) => new Promise(resolve => {
      writeResolvers.push(() => { written.push(content); data.set(path, content); resolve(); });
    })
  };
  const settings = { ...DEFAULTS, collection: "race" };
  const store = new LocalStore(settings, adapter, ".obsidian/flush-race-vectors.json");
  await store.upsert([{ id: "a", path: "a.md", text: "a" }], [[1, 0]]);
  const firstFlush = store.flush();
  await Promise.resolve();
  await store.upsert([{ id: "b", path: "b.md", text: "b" }], [[0, 1]]);
  const secondFlush = store.flush();
  while (writeResolvers.length < 1) await Promise.resolve();
  writeResolvers.shift()();
  while (writeResolvers.length < 1) await Promise.resolve();
  writeResolvers.shift()();
  await firstFlush;
  await secondFlush;
  const persisted = JSON.parse(data.get(".obsidian/flush-race-vectors.json")).collections.race.chunks;
  assert.deepEqual(Object.keys(persisted).sort(), ["a", "b"]);
});

test("concurrent LocalStore first loads share one in-memory entry", async t => {
  t.after(releaseLocalStores);
  let resolveRead;
  const adapter = {
    read: () => new Promise(resolve => { resolveRead = () => resolve(null); }),
    write: async () => {}
  };
  const settings = { ...DEFAULTS, collection: "race" };
  const first = new LocalStore(settings, adapter, ".obsidian/race-vectors.json");
  const second = new LocalStore(settings, adapter, ".obsidian/race-vectors.json");
  const upsert = first.upsert([{ id: "a", path: "a.md", text: "a" }], [[1, 0]]);
  await Promise.resolve();
  const list = second.list();
  resolveRead();
  await upsert;
  assert.deepEqual(await list, [{ id: "a", path: "a.md" }]);
  await first.flush();
  assert.deepEqual(await second.list(), [{ id: "a", path: "a.md" }]);
});

test("LocalStore search returns the best matches in order, breaks ties by id and sees replaced chunks", async () => {
  const data = new Map();
  const adapter = { read: async p => { if (!data.has(p)) throw Error("missing"); return data.get(p); }, write: async (p, c) => data.set(p, c) };
  const store = new LocalStore({ ...DEFAULTS, collection: "topk" }, adapter, ".obsidian/topk-vectors.json");
  const chunk = (id, path) => ({ id, path, text: id });
  await store.upsert([chunk("b", "b.md"), chunk("a", "a.md"), chunk("far", "far.md"), chunk("mid", "mid.md")],
    [[1, 0], [1, 0], [0, 1], [1, 1]]);
  assert.deepEqual((await store.search([1, 0], 3)).map(r => r.path), ["a.md", "b.md", "mid.md"]);
  assert.deepEqual(await store.search([1, 0], 0), []);
  await store.upsert([chunk("far", "far.md")], [[1, 0]]);
  assert.deepEqual((await store.search([1, 0], 4)).map(r => r.path), ["a.md", "b.md", "far.md", "mid.md"]);
});

test("LocalStore keeps one in-memory copy per vector, reloads from disk and releases only persisted indexes", async () => {
  const data = new Map();
  const adapter = { read: async p => { if (!data.has(p)) throw Error("missing"); return data.get(p); }, write: async (p, c) => data.set(p, c) };
  const settings = { ...DEFAULTS, collection: "memory" };
  const path = ".obsidian/memory-vectors.json";
  const store = new LocalStore(settings, adapter, path);
  await store.upsert([{ id: "a", path: "a.md", text: "a" }, { id: "b", path: "b.md", text: "b" }], [[1, 0], [0, 1]]);
  releaseLocalStores();
  assert.deepEqual(await store.list(), [{ id: "a", path: "a.md" }, { id: "b", path: "b.md" }], "unsaved changes survive a release");
  await store.flush();
  const persisted = JSON.parse(data.get(path)).collections.memory.chunks;
  assert.equal(typeof persisted.a.v, "string");
  assert.deepEqual(Object.keys(persisted.a).sort(), ["path", "text", "v"]);
  releaseLocalStores();
  const reloaded = new LocalStore(settings, adapter, path);
  assert.deepEqual(await reloaded.search([0.1, 1], 1), [{ path: "b.md", text: "b" }]);
  const stats = await reloaded.stats();
  assert.equal(stats.chunks, 2);
  assert.equal(stats.notes, 2);
  assert.equal(stats.textBytes, 2);
  await reloaded.upsert([{ id: "c", path: "c.md", text: "c" }], [[1, 1]]);
  await reloaded.flush();
  assert.equal(Object.keys(JSON.parse(data.get(path)).collections.memory.chunks).length, 3);
});
