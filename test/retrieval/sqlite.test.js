const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { signedAddon, signingKey } = require("../../test-support/addon-signing");
const obsidian = createObsidianMock({ Platform: { isDesktopApp: true } });
const Plugin = requireWithMocks("main.js", { obsidian });
const { SQLiteStore, SCHEMA_VERSION } = requireWithMocks("src/retrieval/sqlitestore", { obsidian });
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

test("SQLite ranks large results within a 2 MiB heap and preserves exact result order", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-search-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const store = new SQLiteStore(DEFAULTS, path.join(dir, "vectors.sqlite3"));
  await store.upsert([{ id: "seed", path: "seed.md", text: "seed" }], [[0, 1]]);
  await store.delete(["seed"]);
  await store.execute(`
    PRAGMA cache_size=-128;
    PRAGMA temp_store=MEMORY;
    WITH RECURSIVE seq(n) AS (SELECT 150 UNION ALL SELECT n-1 FROM seq WHERE n>1)
    INSERT INTO chunk_vectors(collection,id,path,embedding,text)
    SELECT ${store.collection}, printf('%04d',n), printf('%d.md',n),
           vec_f32(CASE WHEN n>75 THEN '[1,0]' ELSE '[0,1]' END), printf('%032768d',n) FROM seq;
  `);
  await store.execute("PRAGMA hard_heap_limit=2097152;", false);

  const results = await store.search([1, 0], 100);
  const paths = Array.from({ length: 100 }, (_, i) => `${i < 75 ? i + 76 : i - 74}.md`);
  assert.deepEqual(results.map(row => row.path), paths);
  assert.deepEqual(results[0], { path: "76.md", text: "76".padStart(32768, "0") });
});

test("SQLite keeps binary signatures in step with writes and rescores binary candidates by cosine", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-bits-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const store = new SQLiteStore({ ...DEFAULTS, collection: "bits" }, path.join(dir, "vectors.sqlite3"));
  const other = new SQLiteStore({ ...DEFAULTS, collection: "other" }, path.join(dir, "vectors.sqlite3"));
  const bits = async () => (await store.execute(`SELECT chunk_bits.collection, hex(bits) AS bits FROM chunk_bits
    JOIN chunk_vectors ON chunk_vectors.rowid=chunk_bits.chunk ORDER BY id;`, false)).map(row => `${row.collection}:${row.bits}`);
  // Same sign pattern as the query, so binary ranking ties and cosine must order them.
  const close = [1, 1, 1, 1, -1, -1, -1, -1], closer = [1, 0.9, 1, 1, -1, -1, -1, -1];
  await store.upsert([
    { id: "a", path: "a.md", text: "a" }, { id: "b", path: "b.md", text: "b" }, { id: "c", path: "c.md", text: "c" }
  ], [close, closer, [-1, -1, -1, -1, 1, 1, 1, 1]]);
  await other.upsert([{ id: "a", path: "other.md", text: "other" }], [[1, 0, 0]]);
  assert.deepEqual(await bits(), ["bits:0F", "bits:0F", "bits:F0"]);

  const query = [1, 0.9, 1, 1, -1, -1, -1, -1];
  assert.deepEqual((await store.search(query, 3)).map(row => row.path), ["b.md", "a.md", "c.md"]);
  await store.upsert([{ id: "c", path: "c.md", text: "c" }], [query]);
  assert.deepEqual(await bits(), ["bits:0F", "bits:0F", "bits:0F"]);
  assert.deepEqual((await store.search(query, 3)).map(row => row.path), ["b.md", "c.md", "a.md"]);
  await store.delete(["c"]);
  assert.deepEqual(await bits(), ["bits:0F", "bits:0F"]);
  await store.reset();
  assert.deepEqual(await bits(), []);
  assert.deepEqual((await other.search([1, 0, 0], 1)).map(row => row.path), ["other.md"]);
});

test("SQLite prefilters with binary signatures and backfills them once for an existing index", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-backfill-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const databasePath = path.join(dir, "vectors.sqlite3");
  const store = new SQLiteStore({ ...DEFAULTS, collection: "old" }, databasePath);
  const extension = store.extensionPath();
  const vector = n => `[${Array.from({ length: 8 }, (_, bit) => (n >> bit) & 1 ? 1 : -1).join(",")}]`;
  const rows = Array.from({ length: 256 }, (_, n) =>
    `('old', '${String(n).padStart(3, "0")}', '${n}.md', vec_f32('${vector(n)}'), 'text')`).join(",");
  // An index from the previous release: embedding-first rows, including legacy JSON text, but no binary table.
  require("node:child_process").execFileSync("sqlite3", ["-cmd", `.load ${extension}`, databasePath, `
    CREATE TABLE collections (name TEXT PRIMARY KEY, signature TEXT NOT NULL, dimensions INTEGER NOT NULL);
    CREATE TABLE chunk_vectors (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, embedding BLOB NOT NULL, text TEXT NOT NULL, PRIMARY KEY(collection, id));
    INSERT INTO collections VALUES ('old', '${store.signatureValue.replace(/'/g, "''")}', 8);
    INSERT INTO chunk_vectors VALUES ${rows}, ('old', 'legacy', 'legacy.md', '${vector(0x81)}', 'legacy');`]);

  // Eight vectors differ from 0xa5 by one sign; ties are broken by ID, so 37 (0x25) follows the exact match.
  const target = JSON.parse(vector(0xa5));
  assert.deepEqual((await store.search(target, 2)).map(row => row.path), ["165.md", "37.md"]);
  const [{ count }] = await store.execute("SELECT COUNT(*) AS count FROM chunk_bits;", false);
  assert.equal(count, 257);
  assert.deepEqual((await store.search(JSON.parse(vector(0x81)), 2)).map(row => row.path), ["129.md", "legacy.md"]);

  // A row that has no signature cannot be a candidate, which shows search did not fall back to a full scan.
  await store.execute("DELETE FROM chunk_bits WHERE chunk=(SELECT rowid FROM chunk_vectors WHERE id='165');", false);
  sqliteManager.stopAll();
  assert.equal((await store.search(target, 1))[0].path, "37.md");
  assert.equal((await store.execute("SELECT COUNT(*) AS count FROM chunk_bits;", false))[0].count, 256, "backfill runs once");
  // With the prefilter turned off every stored vector is scored, including the one without a signature.
  const exact = new SQLiteStore({ ...DEFAULTS, collection: "old", sqliteBinarySearch: false }, databasePath);
  assert.deepEqual((await exact.search(target, 2)).map(row => row.path), ["165.md", "37.md"]);
  assert.deepEqual(await exact.chunksForPath("legacy.md"), [{ id: "legacy", text: "legacy" }]);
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
  assert.deepEqual(tables.map(row => row.name), ["chunk_bits", "chunk_vectors", "collections"]);
  assert.deepEqual(await store.execute("PRAGMA user_version;", false), [{ user_version: SCHEMA_VERSION }]);
});

test("SQLite schema migrations are versioned, applied from the recorded version and refuse newer databases", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-sqlite-version-"));
  t.after(() => { sqliteManager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sqlite = (databasePath, sql) => require("node:child_process").execFileSync("sqlite3", [databasePath, sql], { encoding: "utf8" }).trim();

  // A version 1 database (embedding-first, no binary signatures) gets only the binary signature migration.
  const v1 = path.join(dir, "v1.sqlite3");
  const store = new SQLiteStore({ ...DEFAULTS, collection: "c" }, v1);
  sqlite(v1, `
    CREATE TABLE collections (name TEXT PRIMARY KEY, signature TEXT NOT NULL, dimensions INTEGER NOT NULL);
    CREATE TABLE chunk_vectors (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, embedding BLOB NOT NULL, text TEXT NOT NULL, PRIMARY KEY(collection, id));
    INSERT INTO collections VALUES ('c', '${store.signatureValue.replace(/'/g, "''")}', 8);
    INSERT INTO chunk_vectors VALUES ('c', 'a.md:0', 'a.md', '[1,1,1,1,-1,-1,-1,-1]', 'alpha');
    PRAGMA user_version=1;`);
  assert.deepEqual(await store.search([1, 1, 1, 1, -1, -1, -1, -1], 1), [{ path: "a.md", text: "alpha" }]);
  sqliteManager.stopAll();
  assert.equal(sqlite(v1, "PRAGMA user_version;"), String(SCHEMA_VERSION));
  assert.equal(sqlite(v1, "SELECT hex(bits) FROM chunk_bits;"), "0F");
  assert.equal(sqlite(v1, "SELECT count(*) FROM sqlite_master WHERE type='trigger' OR name='chunk_vectors_path';"), "4");

  // A database written by a newer plugin version is left untouched.
  const newer = path.join(dir, "newer.sqlite3");
  sqlite(newer, `CREATE TABLE marker (x); PRAGMA user_version=${SCHEMA_VERSION + 1};`);
  const future = new SQLiteStore({ ...DEFAULTS, collection: "c" }, newer);
  await assert.rejects(future.list(), new RegExp(`schema version ${SCHEMA_VERSION + 1}.*supports up to ${SCHEMA_VERSION}`));
  sqliteManager.stopAll();
  assert.equal(sqlite(newer, "SELECT group_concat(name) FROM sqlite_master;"), "marker");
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
