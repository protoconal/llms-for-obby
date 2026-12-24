const { sqliteManager } = require("./sqliteserver");
const { verifyBinary } = require("./binary-integrity");
const { loadableExtension, sqliteAddonStatus } = require("./addon-release");
const { CollectionMismatchError, signatureOf, describeEmbedding } = require("./collection-signature");
const { diagnostic } = require("../shared/diagnostics");

function sqlText(value) {
  return "CAST(X'" + Buffer.from(value, "utf8").toString("hex") + "' AS TEXT)";
}

// Backslashes are path separators only on Windows; elsewhere they are valid filename characters.
function forwardSlashes(value) {
  return process.platform === "win32" ? value.replace(/\\/g, "/") : value;
}

function vectorLiteral(vector) {
  const invalid = "SQLite vectors must contain finite, non-zero float32 values.";
  if (!Array.isArray(vector) || !vector.length) throw new Error(invalid);
  // sqlite-vec reads float32 BLOBs in native byte order.
  const floats = new Float32Array(vector.length);
  let nonZero = false;
  for (let i = 0; i < vector.length; i++) {
    const n = vector[i];
    if (!Number.isFinite(n) || Math.abs(n) > 3.402823466e38) throw new Error(invalid);
    if (Math.abs(n) >= 1.401298464e-45) nonZero = true;
    floats[i] = n;
  }
  if (!nonZero) throw new Error(invalid);
  return `X'${Buffer.from(floats.buffer).toString("hex")}'`;
}

// Binary search first ranks this many candidates per requested result by Hamming distance, then rescores them exactly.
const BINARY_RESCORE_FACTOR = 20;
const MIN_BINARY_CANDIDATES = 100;

// The database schema version is kept in `PRAGMA user_version`. Each entry of MIGRATIONS moves the schema from its
// index to the next version; pending ones run together in one transaction on first use, which ends by recording the
// new version. Databases from before versioning report 0, so every step also tolerates the state it would create.
const MIGRATIONS = [
  // 1: embeddings are stored before the chunk text. A search reads every embedding, and SQLite has to walk a long text
  // value's overflow pages to reach a column stored after it, which roughly halves search speed on large indexes.
  // Databases from earlier versions keep chunks in `chunks` (text before embedding); they are moved over unchanged,
  // including legacy JSON-text embeddings.
  `
      CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY, signature TEXT NOT NULL, dimensions INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS chunk_vectors (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, embedding BLOB NOT NULL, text TEXT NOT NULL, PRIMARY KEY(collection, id));
      CREATE TABLE IF NOT EXISTS chunks (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, text TEXT NOT NULL, embedding TEXT NOT NULL, PRIMARY KEY(collection, id));
      INSERT OR IGNORE INTO chunk_vectors(collection, id, path, embedding, text) SELECT collection, id, path, embedding, text FROM chunks;
      DROP TABLE chunks;`,
  // 2: `chunk_bits` holds one sign bit per dimension for a cheap first search pass, filled from the existing rows and
  // then kept in step with every write by triggers. sqlite-vec can only quantize vectors whose length is a multiple of
  // 8; other collections have no bits and use the exact scan. Also indexes chunks by note for per-note lookups.
  `
      CREATE INDEX IF NOT EXISTS chunk_vectors_path ON chunk_vectors(collection, path);
      CREATE TABLE IF NOT EXISTS chunk_bits (collection TEXT NOT NULL, chunk INTEGER NOT NULL, bits BLOB NOT NULL, PRIMARY KEY(collection, chunk)) WITHOUT ROWID;
      DELETE FROM chunk_bits;
      INSERT INTO chunk_bits(collection, chunk, bits)
        SELECT collection, rowid, vec_quantize_binary(embedding) FROM chunk_vectors WHERE vec_length(embedding) % 8 = 0;
      DROP TRIGGER IF EXISTS chunk_bits_insert;
      DROP TRIGGER IF EXISTS chunk_bits_update;
      DROP TRIGGER IF EXISTS chunk_bits_delete;
      CREATE TRIGGER chunk_bits_insert AFTER INSERT ON chunk_vectors WHEN vec_length(new.embedding) % 8 = 0 BEGIN
        INSERT OR REPLACE INTO chunk_bits(collection, chunk, bits) VALUES(new.collection, new.rowid, vec_quantize_binary(new.embedding));
      END;
      CREATE TRIGGER chunk_bits_update AFTER UPDATE OF collection, embedding ON chunk_vectors BEGIN
        DELETE FROM chunk_bits WHERE collection=old.collection AND chunk=old.rowid;
        INSERT INTO chunk_bits(collection, chunk, bits) SELECT new.collection, new.rowid, vec_quantize_binary(new.embedding)
          WHERE vec_length(new.embedding) % 8 = 0;
      END;
      CREATE TRIGGER chunk_bits_delete AFTER DELETE ON chunk_vectors BEGIN
        DELETE FROM chunk_bits WHERE collection=old.collection AND chunk=old.rowid;
      END;`
];
const SCHEMA_VERSION = MIGRATIONS.length;

class SQLiteStore {
  constructor(settings, databasePath, { version } = {}) {
    this.version = version;
    this.settings = settings;
    this.databasePath = databasePath;
    this.collection = sqlText(settings.collection);
    this.signatureValue = signatureOf(settings);
    this.signature = sqlText(this.signatureValue);
  }
  // Prefer a sqlite3 binary shipped in <plugin>/bin, falling back to PATH. A bundled binary runs only when
  // bin-checksums.json lists it with a matching SHA-256 (a mismatch is an error, not a silent fallback).
  cliPath() {
    const path = require("node:path"), fs = require("node:fs");
    const pluginDir = path.dirname(this.databasePath);
    const bundled = path.join(pluginDir, "bin", process.platform === "win32" ? "sqlite3.exe" : "sqlite3");
    const cli = fs.existsSync(bundled) && verifyBinary(pluginDir, bundled) === "verified" ? bundled : "sqlite3";
    return forwardSlashes(cli);
  }
  // Prefer a vec0 extension shipped in <plugin>/bin, then resolve sqlite-vec from the plugin folder, then fall back to normal resolution.
  // Extensions inside the plugin folder are checked against bin-checksums.json before they are loaded.
  extensionPath() {
    const path = require("node:path"), fs = require("node:fs");
    const pluginDir = path.dirname(this.databasePath);
    const bundled = path.join(pluginDir, "bin", loadableExtension());
    let extension;
    if (fs.existsSync(bundled) && verifyBinary(pluginDir, bundled) === "verified") {
      extension = bundled;
    } else {
      try {
        const { createRequire } = require("node:module");
        extension = createRequire(path.join(pluginDir, "package.json"))("sqlite-vec").getLoadablePath();
      } catch (first) {
        try { extension = require("sqlite-vec").getLoadablePath(); }
        catch {
          const addon = sqliteAddonStatus(pluginDir, { version: this.version });
          const remedy = addon.needed
            ? `Download ${addon.asset} from ${addon.url} and unzip it into ${path.dirname(pluginDir)}, or install sqlite-vec in ${pluginDir} with "npm ci --omit=dev".`
            : `Install it in ${pluginDir} with "npm ci --omit=dev".`;
          throw new Error(`sqlite-vec extension unavailable: ${first.message}. ${remedy} See setup instructions.`, { cause: first });
        }
      }
      // An extension from the user's own `npm ci` is not part of the release checksums, so it is checked only if listed.
      verifyBinary(pluginDir, extension, { optional: true });
    }
    if (/[\r\n]/.test(extension)) throw new Error("Invalid sqlite-vec installation path.");
    return forwardSlashes(extension);
  }
  // Binary paths are resolved and verified again whenever a new sqlite3 process is about to start, and reused while
  // the current one runs, so each query does not repeat the filesystem checks.
  server() {
    if (!this.binaries || !sqliteManager.isRunning(this.databasePath)) {
      this.binaries = { cli: this.cliPath(), extension: this.extensionPath() };
    }
    return sqliteManager.acquire({ ...this.binaries, databasePath: this.databasePath });
  }
  // Starts the background process now rather than on the first query.
  start() { this.server().start(); }
  async run(server, sql) {
    let output;
    try { output = await server.run(sql); }
    catch (error) {
      const message = error.stderr || "";
      if (message.includes("CHECK constraint failed: ok=1")) throw new CollectionMismatchError();
      if (/^Unable to start|^SQLite output exceeds|^SQLite server was stopped/.test(error.message)) throw error;
      throw new Error(`SQLite operation failed: ${message || error.message}`, { cause: error });
    }
    try { return output.trim() ? JSON.parse(output) : []; }
    catch { throw new Error("SQLite returned invalid JSON."); }
  }
  // Brings the database to SCHEMA_VERSION. Steps tolerate being repeated, so a second process that read the old
  // version before another one migrated only redoes the same work.
  async migrate(server) {
    const [{ user_version: version } = {}] = await this.run(server, "PRAGMA user_version;");
    if (!Number.isSafeInteger(version) || version < 0) throw new Error("SQLite returned an invalid schema version.");
    if (version > SCHEMA_VERSION) {
      throw new Error(`The SQLite index uses schema version ${version}, but this plugin version supports up to ${SCHEMA_VERSION}. Update the plugin or use a different database.`);
    }
    if (version === SCHEMA_VERSION) return;
    diagnostic("SQLite schema migration", { from: version, to: SCHEMA_VERSION });
    await this.run(server, `BEGIN IMMEDIATE;${MIGRATIONS.slice(version).join("")}
      PRAGMA user_version=${SCHEMA_VERSION};
      COMMIT;`);
  }
  async execute(sql, guard = true) {
    const server = this.server();
    // Migrations are checked once per sqlite3 process; the temporary guard is per request.
    if (!server.schema) server.schema = this.migrate(server).catch(error => { server.schema = null; throw error; });
    await server.schema;
    return this.run(server, (guard ? `
      DROP TABLE IF EXISTS temp.collection_guard;
      CREATE TEMP TABLE collection_guard (ok INTEGER CHECK(ok=1));
      INSERT INTO collection_guard SELECT CASE WHEN signature=${this.signature} THEN 1 ELSE 0 END FROM collections WHERE name=${this.collection};
    ` : "") + sql);
  }
  async list() {
    return this.execute(`SELECT id, path FROM chunk_vectors WHERE collection=${this.collection};`);
  }
  // Stored chunks of one note, for searching text that is too large to search directly.
  async chunksForPath(path) {
    return this.execute(`SELECT id, text FROM chunk_vectors WHERE collection=${this.collection} AND path=${sqlText(path)};`);
  }
  async stats() {
    const fs = require("node:fs/promises");
    let fileBytes = 0;
    for (const suffix of ["", "-wal", "-journal"]) {
      try { fileBytes += (await fs.stat(this.databasePath + suffix)).size; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const [row] = await this.execute(`SELECT COUNT(*) AS chunks, COUNT(DISTINCT path) AS notes, COALESCE(SUM(LENGTH(CAST(text AS BLOB))),0) AS textBytes FROM chunk_vectors WHERE collection=${this.collection};`, false);
    const [meta] = await this.execute(`SELECT signature, dimensions FROM collections WHERE name=${this.collection};`, false);
    const result = { store: "SQLite + sqlite-vec", chunks: row.chunks, notes: row.notes, textBytes: row.textBytes, fileBytes, canReset: true, embedding: null };
    if (meta) {
      result.embedding = describeEmbedding(meta.signature, this.signatureValue, meta.dimensions);
    }
    return result;
  }
  // Clears this collection, including its recorded embedding signature, without the signature guard.
  async reset() {
    await this.execute(`BEGIN IMMEDIATE; DELETE FROM chunk_vectors WHERE collection=${this.collection}; DELETE FROM collections WHERE name=${this.collection}; COMMIT;`, false);
  }
  async upsert(chunks, vectors) {
    if (!chunks.length) return;
    if (chunks.length !== vectors.length) throw new Error("Chunk and vector counts do not match.");
    const dimensions = vectors[0].length;
    if (vectors.some(v => v.length !== dimensions)) throw new Error("Embedding dimensions do not match.");
    // One statement keeps the file's upsert atomic; build it row by row so no per-vector array is held beside it.
    let rows = "";
    chunks.forEach((c, i) => {
      rows += `${i ? "," : ""}(${this.collection},${sqlText(c.id)},${sqlText(c.path)},${sqlText(c.text)},${vectorLiteral(vectors[i])})`;
    });
    await this.execute(`
      BEGIN IMMEDIATE;
      INSERT INTO collections(name,signature,dimensions) VALUES(${this.collection},${this.signature},${dimensions}) ON CONFLICT(name) DO NOTHING;
      INSERT INTO collection_guard SELECT CASE WHEN signature=${this.signature} AND dimensions=${dimensions} THEN 1 ELSE 0 END FROM collections WHERE name=${this.collection};
      INSERT INTO chunk_vectors(collection,id,path,text,embedding) VALUES ${rows}
        ON CONFLICT(collection,id) DO UPDATE SET path=excluded.path,text=excluded.text,embedding=excluded.embedding;
      COMMIT;
    `);
  }
  async delete(ids) {
    if (!ids.length) return;
    await this.execute(`BEGIN IMMEDIATE; DELETE FROM chunk_vectors WHERE collection=${this.collection} AND id IN (${ids.map(sqlText).join(",")}); COMMIT;`);
  }
  async search(vector, limit = 5) {
    const encoded = vectorLiteral(vector);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid search limit.");
    // Rank rowids first and fetch the payload only for winners, so long note text stays out of the top-k sorter.
    // Unless binary search is turned off, quantizable vectors are prefiltered by sign-bit Hamming distance and only
    // those candidates are rescored by cosine; otherwise every vector is scored exactly.
    const candidates = Math.max(MIN_BINARY_CANDIDATES, limit * BINARY_RESCORE_FACTOR);
    const binary = this.settings.sqliteBinarySearch !== false && vector.length % 8 === 0;
    // Restore the bit subtype after the scalar subquery, where SQLite can strip it from the BLOB.
    const ranked = binary ? `
        SELECT chunk_vectors.rowid FROM (
          SELECT chunk FROM chunk_bits WHERE collection=${this.collection}
          ORDER BY vec_distance_hamming(vec_bit(bits), vec_bit((SELECT vec_quantize_binary(${encoded})))) ASC, chunk ASC
          LIMIT ${candidates}
        ) AS candidates JOIN chunk_vectors ON chunk_vectors.rowid=candidates.chunk
        ORDER BY vec_distance_cosine(chunk_vectors.embedding, ${encoded}) ASC, chunk_vectors.id ASC LIMIT ${limit}` : `
        SELECT rowid FROM chunk_vectors WHERE collection=${this.collection}
        ORDER BY vec_distance_cosine(embedding, ${encoded}) ASC, id ASC LIMIT ${limit}`;
    return this.execute(`
      INSERT INTO collection_guard SELECT CASE WHEN dimensions=${vector.length} THEN 1 ELSE 0 END FROM collections WHERE name=${this.collection};
      SELECT (SELECT path FROM chunk_vectors WHERE rowid=ranked.rowid) AS path,
             (SELECT text FROM chunk_vectors WHERE rowid=ranked.rowid) AS text
      FROM (${ranked}
      ) AS ranked;
    `);
  }
}

module.exports = { SQLiteStore, SCHEMA_VERSION };
