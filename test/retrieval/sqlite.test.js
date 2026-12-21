const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { signedAddon, signingKey } = require("../../test-support/addon-signing");
const obsidian = createObsidianMock({ Platform: { isDesktopApp: true } });
const Plugin = requireWithMocks("main.js", { obsidian });
const { SQLiteStore } = requireWithMocks("src/retrieval/sqlitestore", { obsidian });
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", { obsidian });
const { IndexJobs } = requireWithMocks("src/retrieval/jobs", { obsidian });
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
const { sqliteManager } = requireWithMocks("src/retrieval/sqliteserver", { obsidian });

test("SQLite vec persists, isolates collections, updates, searches and deletes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "vectors.sqlite3");
  const s = { ...DEFAULTS, collection: "a ' \" ; DROP TABLE chunks; --" };
  const store = new SQLiteStore(s, db);
  assert.deepEqual(await store.list(), []);
  await store.upsert([
    { id: "a:0", path: "a.md", text: "target ' ; DROP TABLE chunks; --" },
    { id: "b:0", path: "b.md", text: "other" }
  ], [[1, 0], [0, 1]]);
  const reopened = new SQLiteStore(s, db);
  assert.deepEqual(await reopened.list(), [{ id: "a:0", path: "a.md" }, { id: "b:0", path: "b.md" }]);
  assert.deepEqual(await reopened.search([1, 0], 1), [{ path: "a.md", text: "target ' ; DROP TABLE chunks; --" }]);
  await reopened.upsert([{ id: "a:0", path: "new.md", text: "updated" }], [[0, 1]]);
  assert.deepEqual(await reopened.search([0, 1], 1), [{ path: "new.md", text: "updated" }]);
  const other = new SQLiteStore({ ...s, collection: "other" }, db);
  await other.upsert([{ id: "a:0", path: "independent.md", text: "independent" }], [[1, 0, 0]]);
  await reopened.delete(["a:0", "b:0"]);
  assert.deepEqual(await reopened.list(), []);
  assert.equal((await other.list()).length, 1);
  await assert.rejects(other.upsert([{ id: "x", path: "x", text: "x" }], [[1, 2]]), /Collection uses/);
  await assert.rejects(other.search([1, 2]), /Collection uses/);
  const changed = new SQLiteStore({ ...s, collection: "other", embeddingModel: "another" }, db);
  await assert.rejects(changed.list(), /Collection uses/);
  assert.equal((await other.list()).length, 1);
  await assert.rejects(other.search([0, 0, 0]), /non-zero/);
});

test("SQLite index reconciles notes and persists with a fresh store", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "index.sqlite3");
  let notes = { "first.md": "one", "gone.md": "two" };
  const vault = { getMarkdownFiles: () => Object.keys(notes).map(path => ({ path })), cachedRead: async f => notes[f.path] };
  const model = { embed: async texts => texts.map(() => [1, 0]) };
  const kb = () => new KnowledgeBase(vault, model, new SQLiteStore(DEFAULTS, db));
  assert.equal(await kb().index(), 2);
  notes = { "first.md": "changed" };
  await kb().index();
  assert.deepEqual(await kb().search("question"), [{ path: "first.md", text: "changed" }]);
});

test("plugin selects SQLite only for desktop vaults and retains Chroma default", () => {
  const plugin = new Plugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "sqlite" };
  plugin.manifest = { id: "llms-for-vaults" };
  plugin.app = { vault: { configDir: ".obsidian", adapter: { getBasePath: () => "/vault" } } };
  const sqliteStore = plugin.knowledge().store;
  assert.equal(sqliteStore.databasePath, path.join("/vault", ".obsidian", "plugins", "llms-for-vaults", "vectors.sqlite3"));
  plugin.app.vault.adapter = {};
  assert.throws(() => plugin.knowledge(), /desktop vault/);
  plugin.settings.vectorStore = "chroma";
  assert.equal(plugin.knowledge().store.settings.vectorStore, "chroma");
});

test("SQLite indexing jobs identify the database and collection", async () => {
  const plugin = new Plugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "sqlite", collection: "notes" };
  plugin.manifest = { id: "llms-for-vaults" };
  plugin.indexJobs = new IndexJobs();
  plugin.app = { vault: { configDir: ".obsidian", adapter: { getBasePath: () => "/vault" },
    getMarkdownFiles: () => [] } };
  plugin.loadIndexState = async () => ({ config: "", files: {} });
  plugin.saveIndexState = async () => {};
  const knowledge = plugin.knowledge.bind(plugin);
  plugin.knowledge = () => {
    const kb = knowledge();
    kb.store.list = async () => [];
    kb.store.delete = async () => {};
    return kb;
  };
  await plugin.runIndex({ auto: true });
  const database = path.join("/vault", ".obsidian", "plugins", "llms-for-vaults", "vectors.sqlite3");
  assert.equal(plugin.indexJobs.destination, `SQLite (${database}, collection: notes)`);
});

test("SQLite removes previously indexed archives even if subsequent embedding fails", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "vectors.sqlite3");
  const store = new SQLiteStore(DEFAULTS, db);
  await store.upsert([
    { id: "archive", path: "LLM Chat Archives/private.md", text: "private" },
    { id: "note", path: "note.md", text: "original" }
  ], [[1, 0], [1, 0]]);
  const vault = {
    getMarkdownFiles: () => [{ path: "LLM Chat Archives/private.md" }, { path: "note.md" }],
    cachedRead: async () => "updated"
  };
  const kb = new KnowledgeBase(vault, { embed: async () => { throw Error("offline"); } }, store);
  await assert.rejects(kb.index(), /offline/);
  assert.deepEqual(await store.list(), [{ id: "note", path: "note.md" }]);
});

test("SQLite reports recorded embedding metadata and resets a collection despite a mismatch", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "vectors.sqlite3");
  const s = { ...DEFAULTS, collection: "meta" };
  await new SQLiteStore(s, db).upsert([{ id: "a:0", path: "a.md", text: "héllo" }], [[1, 0]]);
  const stats = await new SQLiteStore({ ...s, embeddingModel: "other" }, db).stats();
  assert.equal(stats.chunks, 1);
  assert.equal(stats.textBytes, 6);
  assert.ok(stats.fileBytes > 0);
  assert.deepEqual(stats.embedding, { provider: s.embeddingProvider, url: s.embeddingUrl, model: s.embeddingModel, dimensions: 2, matches: false });
  const changed = new SQLiteStore({ ...s, embeddingModel: "other" }, db);
  await changed.reset();
  assert.equal((await changed.stats()).embedding, null);
  await changed.upsert([{ id: "a:0", path: "a.md", text: "x" }], [[1, 0, 0]]);
});

test("SQLite runs as one background process that the manager tracks and can kill", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const db = path.join(dir, "vectors.sqlite3");
  const manager = sqliteManager;
  manager.stopAll();
  assert.deepEqual(manager.list(), []);
  const store = new SQLiteStore(DEFAULTS, db);
  await store.upsert([{ id: "a:0", path: "a.md", text: "x" }], [[1, 0]]);
  await store.list();
  const [info] = manager.list();
  assert.equal(info.databasePath, db);
  assert.ok(info.pid > 0);
  assert.ok(info.requests >= 2);
  assert.equal(manager.list().length, 1);
  assert.equal(manager.stopAll(), 1);
  assert.deepEqual(manager.list(), []);
  const alive = () => { try { process.kill(info.pid, 0); return true; } catch (_) { return false; } };
  for (let i = 0; i < 50 && alive(); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(alive(), false, "process should be gone");
  assert.equal((await store.list()).length, 1, "restarts on demand");
  assert.equal(manager.list().length, 1);
  await assert.rejects(store.search([1, 0, 0]), /Collection uses/);
  assert.equal((await store.list()).length, 1, "recovers after a failed statement");
});

test("SQLite server keeps multi-byte characters split across output chunks", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-fake-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "fake-sqlite3");
  fs.writeFileSync(cli, `#!/usr/bin/env node
process.stdin.on("data", data => {
  const sentinel = /\\.print (\\S+)/.exec(data.toString())[1];
  const out = Buffer.from("é€\\n" + sentinel + "\\n");
  process.stdout.write(out.subarray(0, 1));
  setTimeout(() => process.stdout.write(out.subarray(1, 4)), 20);
  setTimeout(() => process.stdout.write(out.subarray(4)), 40);
});
`, { mode: 0o755 });
  const { SQLiteServer } = require("../../src/retrieval/sqliteserver");
  const server = new SQLiteServer({ cli, extension: "unused", databasePath: path.join(dir, "db") });
  t.after(() => server.stop());
  assert.equal((await server.run("SELECT 1;")).trim(), "é€");
});

test("SQLite stores float32 BLOBs and still searches legacy JSON-text embeddings", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-blob-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const store = new SQLiteStore({ ...DEFAULTS, collection: "blob" }, path.join(dir, "vectors.sqlite3"));
  await store.upsert([{ id: "new", path: "new.md", text: "new" }], [[1, 0]]);
  await store.execute(`INSERT INTO chunk_vectors(collection,id,path,text,embedding) VALUES(${store.collection},'legacy','legacy.md','legacy','[0,1]');`, false);
  const types = await store.execute(`SELECT id, typeof(embedding) AS type FROM chunk_vectors ORDER BY id;`, false);
  assert.deepEqual(types, [{ id: "legacy", type: "text" }, { id: "new", type: "blob" }]);
  assert.equal((await store.search([1, 0], 1))[0].path, "new.md");
  assert.equal((await store.search([0, 1], 1))[0].path, "legacy.md");
});

test("an index from an earlier version moves to the embedding-first table once and stays searchable", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-migrate-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const databasePath = path.join(dir, "vectors.sqlite3");
  const store = new SQLiteStore({ ...DEFAULTS, collection: "old" }, databasePath);
  // The layout earlier versions created: text before embedding, in `chunks`.
  require("node:child_process").execFileSync("sqlite3", [databasePath, `
    CREATE TABLE collections (name TEXT PRIMARY KEY, signature TEXT NOT NULL, dimensions INTEGER NOT NULL);
    CREATE TABLE chunks (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, text TEXT NOT NULL, embedding TEXT NOT NULL, PRIMARY KEY(collection, id));
    INSERT INTO collections VALUES ('old', '${store.signatureValue.replace(/'/g, "''")}', 2);
    INSERT INTO chunks VALUES ('old', 'a.md:0', 'a.md', 'alpha', '[1,0]'), ('old', 'b.md:0', 'b.md', 'beta', '[0,1]');`]);
  assert.deepEqual((await store.list()).map(entry => entry.id).sort(), ["a.md:0", "b.md:0"]);
  assert.deepEqual(await store.search([0, 1], 1), [{ path: "b.md", text: "beta" }]);
  const tables = await store.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;", false);
  assert.deepEqual(tables.map(row => row.name), ["chunk_vectors", "collections"]);
});

test("SQLiteStore prefers a bundled vec0 extension in <plugin>/bin before node_modules", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-ext-"));
  const trust = require("../../src/retrieval/addon-public-key");
  const key = signingKey();
  const original = trust.key;
  trust.key = key.publicKey;
  t.after(() => { trust.key = original; fs.rmSync(dir, { recursive: true, force: true }); });
  const store = new SQLiteStore(DEFAULTS, path.join(dir, "vectors.sqlite3"));
  const fallback = store.extensionPath();
  assert.ok(fs.existsSync(fallback));
  const suffix = process.platform === "win32" ? "dll" : process.platform === "darwin" ? "dylib" : "so";
  const bundled = path.join(dir, "bin", `vec0.${suffix}`);
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, "");
  // Without a checksum manifest the bundled file is not trusted, so resolution falls back to node_modules.
  assert.equal(store.extensionPath(), fallback);
  signedAddon(dir, key);
  assert.equal(store.extensionPath(), process.platform === "win32" ? bundled.replace(/\\/g, "/") : bundled);
  fs.writeFileSync(bundled, "tampered");
  assert.throws(() => store.extensionPath(), /failed its SHA-256 integrity check/);
});

test("the knowledge base is reused until a setting changes", () => {
  const plugin = new Plugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "chroma" };
  plugin.manifest = { id: "llms-for-vaults" };
  plugin.app = { vault: { configDir: ".obsidian", adapter: {} } };
  const first = plugin.knowledge();
  assert.equal(plugin.knowledge(), first);
  plugin.settings.chromaUrl = "https://chroma.example";
  assert.notEqual(plugin.knowledge(), first);
});
