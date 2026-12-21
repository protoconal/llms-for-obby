const { sqliteManager } = require("./sqliteserver");
const { verifyBinary } = require("./binary-integrity");
const { loadableExtension, sqliteAddonStatus } = require("./addon-release");
const { CollectionMismatchError, signatureOf, describeEmbedding } = require("./collection-signature");

function sqlText(value) {
  return "CAST(X'" + Buffer.from(value, "utf8").toString("hex") + "' AS TEXT)";
}

// Backslashes are path separators only on Windows; elsewhere they are valid filename characters.
function forwardSlashes(value) {
  return process.platform === "win32" ? value.replace(/\\/g, "/") : value;
}

function vectorJSON(vector) {
  if (!Array.isArray(vector) || !vector.length ||
      vector.some(n => !Number.isFinite(n) || Math.abs(n) > 3.402823466e38) ||
      !vector.some(n => Math.abs(n) >= 1.401298464e-45)) {
    throw new Error("SQLite vectors must contain finite, non-zero float32 values.");
  }
  // Nine significant digits round-trip every float32, and are about 40% shorter than the full double text.
  return JSON.stringify(vector.map(n => Number(n.toPrecision(9))));
}

// vectorJSON only emits finite numbers, so its output is safe to embed as a plain SQL string literal.
// This avoids the 2x size of hex encoding for the largest part of every statement.
function vectorLiteral(vector) {
  const json = vectorJSON(vector);
  if (!/^\[[-0-9.eE+,]+\]$/.test(json)) throw new Error("SQLite vectors must contain finite, non-zero float32 values.");
  return `'${json}'`;
}

// Embeddings are stored before the chunk text: a search reads every embedding, and SQLite has to walk a long text
// value's overflow pages to reach a column stored after it, which roughly halves search speed on large indexes.
// Databases from earlier versions keep chunks in `chunks` (text before embedding) and are moved over once, in one
// transaction; values, including legacy JSON-text embeddings, are copied unchanged.
const CHUNK_TABLE_SCHEMA = `
      CREATE TABLE IF NOT EXISTS chunk_vectors (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, embedding BLOB NOT NULL, text TEXT NOT NULL, PRIMARY KEY(collection, id));
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS chunks (collection TEXT NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL, text TEXT NOT NULL, embedding TEXT NOT NULL, PRIMARY KEY(collection, id));
      INSERT OR IGNORE INTO chunk_vectors(collection, id, path, embedding, text) SELECT collection, id, path, embedding, text FROM chunks;
      DROP TABLE chunks;
      COMMIT;`;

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
  async execute(sql, guard = true) {
    const server = this.server();
    // The persistent tables are created once per sqlite3 process; the temporary guard is per request.
    const schema = (server.schemaReady ? "" : `
      CREATE TABLE IF NOT EXISTS collections (name TEXT PRIMARY KEY, signature TEXT NOT NULL, dimensions INTEGER NOT NULL);
      ${CHUNK_TABLE_SCHEMA}
    `) + (guard ? `
      DROP TABLE IF EXISTS temp.collection_guard;
      CREATE TEMP TABLE collection_guard (ok INTEGER CHECK(ok=1));
      INSERT INTO collection_guard SELECT CASE WHEN signature=${this.signature} THEN 1 ELSE 0 END FROM collections WHERE name=${this.collection};
    ` : "");
    let output;
    try { output = await server.run(schema + sql); }
    catch (error) {
      const message = error.stderr || "";
      if (message.includes("CHECK constraint failed: ok=1")) throw new CollectionMismatchError();
      if (/^Unable to start|^SQLite output exceeds|^SQLite server was stopped/.test(error.message)) throw error;
      throw new Error(`SQLite operation failed: ${message || error.message}`, { cause: error });
    }
    server.schemaReady = true;
    try { return output.trim() ? JSON.parse(output) : []; }
    catch { throw new Error("SQLite returned invalid JSON."); }
  }
  async list() {
    return this.execute(`SELECT id, path FROM chunk_vectors WHERE collection=${this.collection};`);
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
      rows += `${i ? "," : ""}(${this.collection},${sqlText(c.id)},${sqlText(c.path)},${sqlText(c.text)},vec_f32(${vectorLiteral(vectors[i])}))`;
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
    return this.execute(`
      INSERT INTO collection_guard SELECT CASE WHEN dimensions=${vector.length} THEN 1 ELSE 0 END FROM collections WHERE name=${this.collection};
      SELECT path,text FROM chunk_vectors WHERE collection=${this.collection}
      ORDER BY vec_distance_cosine(embedding, (SELECT vec_f32(${encoded}))) ASC, id ASC LIMIT ${limit};
    `);
  }
}

module.exports = { SQLiteStore };
