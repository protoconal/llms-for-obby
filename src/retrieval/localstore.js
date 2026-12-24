// Dependency-free vector store: an exact cosine scan over vectors kept in memory and persisted as one JSON
// file through the Obsidian vault adapter, so it works on every platform without extra installs.
const { CollectionMismatchError, signatureOf, describeEmbedding } = require("./collection-signature");

// Chunks live in memory as Float32Array vectors (with a non-enumerable cached norm) and are written to disk as
// base64 strings, so each vector is held once instead of as both a string and a decoded copy.
const encodeVector = v => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
function decodeVector(text) {
  const bytes = Buffer.from(text, "base64");
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length - bytes.length % 4));
}
function memoryChunk(path, text, v) {
  let sq = 0;
  for (let i = 0; i < v.length; i++) sq += v[i] * v[i];
  const chunk = { path, text, v };
  Object.defineProperty(chunk, "norm", { value: Math.sqrt(sq) || 1 });
  return chunk;
}
const serializeVectors = (_key, value) => value instanceof Float32Array ? encodeVector(value) : value;

class DamagedIndexError extends Error {
  constructor(reason) {
    super(`The built-in index file is damaged (${reason}). Use Reset collection on the Storage tab, then index the vault again.`);
    this.name = "DamagedIndexError";
  }
}

// Replaces each persisted base64 vector with its in-memory form; repeated paths share one string. Collections and
// chunk tables have no prototype, so a collection or chunk ID such as "__proto__" or "constructor" is just a key.
// Throws DamagedIndexError instead of silently dropping anything that does not have the expected shape.
function hydrate(data) {
  const paths = new Map();
  const collections = Object.create(null);
  for (const [name, collection] of Object.entries(data.collections)) {
    if (!collection || typeof collection !== "object" || typeof collection.signature !== "string" ||
        !Number.isSafeInteger(collection.dimensions) || collection.dimensions < 0 ||
        !collection.chunks || typeof collection.chunks !== "object" || Array.isArray(collection.chunks)) {
      throw new DamagedIndexError(`collection "${name}" is malformed`);
    }
    const chunks = Object.create(null);
    for (const [id, chunk] of Object.entries(collection.chunks)) {
      if (!chunk || typeof chunk.path !== "string" || typeof chunk.text !== "string" || typeof chunk.v !== "string") {
        throw new DamagedIndexError(`chunk "${id}" is malformed`);
      }
      const vector = decodeVector(chunk.v);
      if (!vector.length || (collection.dimensions && vector.length !== collection.dimensions) ||
          vector.some(n => !Number.isFinite(n))) {
        throw new DamagedIndexError(`chunk "${id}" has an invalid vector`);
      }
      let path = paths.get(chunk.path);
      if (path === undefined) paths.set(chunk.path, path = chunk.path);
      chunks[id] = memoryChunk(path, chunk.text, vector);
    }
    collections[name] = { signature: collection.signature, dimensions: collection.dimensions, chunks };
  }
  data.collections = collections;
}

const FILES = new Map();

class LocalStore {
  constructor(settings, adapter, filePath) {
    this.settings = settings;
    this.adapter = adapter;
    this.filePath = filePath;
    this.collectionName = settings.collection;
    this.signatureValue = signatureOf(settings);
  }
  // One shared in-memory copy per file so short-lived store instances see each other's writes. A missing or
  // unreadable file means an empty index; a readable file with the wrong contents is an error, unless `lenient`
  // (used by reset) which replaces it.
  async file({ lenient = false } = {}) {
    let entry = FILES.get(this.filePath);
    if (!entry) {
      entry = { data: { collections: Object.create(null) }, dirty: false, bytes: 0, revision: 0, flushPromise: null };
      FILES.set(this.filePath, entry);
      entry.loading = (async () => {
        let raw = null;
        try { raw = await this.adapter.read(this.filePath); }
        catch (_) { /* a missing or unreadable file means an empty index */ }
        if (raw !== null) {
          try {
            const parsed = JSON.parse(raw);
            if (!parsed || !parsed.collections || typeof parsed.collections !== "object" || Array.isArray(parsed.collections)) {
              throw new DamagedIndexError("unexpected contents");
            }
            hydrate(parsed);
            entry.data = parsed;
            entry.bytes = Buffer.byteLength(raw);
          } catch (error) {
            if (!lenient) throw error instanceof DamagedIndexError ? error : new DamagedIndexError("not valid JSON");
            entry.dirty = true;
            entry.revision++;
          }
        }
        entry.loading = null;
      })();
      entry.loading.catch(() => {
        if (FILES.get(this.filePath) === entry) FILES.delete(this.filePath);
      });
    }
    if (entry.loading) await entry.loading;
    return entry;
  }
  async collection(create = false) {
    const entry = await this.file();
    let c = entry.data.collections[this.collectionName];
    if (c && c.signature !== this.signatureValue) {
      throw new CollectionMismatchError();
    }
    if (!c && create) c = entry.data.collections[this.collectionName] = { signature: this.signatureValue, dimensions: 0, chunks: Object.create(null) };
    return { entry, c };
  }
  async list() {
    const { c } = await this.collection();
    if (!c) return [];
    const ids = [];
    for (const id in c.chunks) ids.push({ id, path: c.chunks[id].path });
    return ids;
  }
  async chunksForPath(path) {
    const { c } = await this.collection();
    if (!c) return [];
    const chunks = [];
    for (const id in c.chunks) if (c.chunks[id].path === path) chunks.push({ id, text: c.chunks[id].text });
    return chunks;
  }
  async upsert(chunks, vectors) {
    if (!chunks.length) return;
    if (chunks.length !== vectors.length) throw new Error("Chunk and vector counts do not match.");
    const dimensions = vectors[0].length;
    if (!dimensions || vectors.some(v => v.length !== dimensions || v.some(n => !Number.isFinite(n)))) {
      throw new Error("Embedding dimensions do not match.");
    }
    const { entry, c } = await this.collection(true);
    if (c.dimensions && c.dimensions !== dimensions) throw new CollectionMismatchError();
    c.dimensions = dimensions;
    chunks.forEach((chunk, i) => { c.chunks[chunk.id] = memoryChunk(chunk.path, chunk.text, Float32Array.from(vectors[i])); });
    entry.dirty = true;
    entry.revision++;
  }
  async delete(ids) {
    const { entry, c } = await this.collection();
    if (!c) return;
    for (const id of ids) if (id in c.chunks) { delete c.chunks[id]; entry.dirty = true; entry.revision++; }
  }
  async search(vector, limit = 5) {
    const { c } = await this.collection();
    if (!c) return [];
    if (c.dimensions && c.dimensions !== vector.length) throw new CollectionMismatchError();
    if (!(limit >= 1)) return [];
    const norm = Math.sqrt(vector.reduce((s, n) => s + n * n, 0)) || 1;
    // Keep only the best `limit` hits (score descending, id ascending on ties) instead of sorting every chunk.
    const better = (a, b) => a.score !== b.score ? a.score > b.score : a.id < b.id;
    const top = [];
    for (const id in c.chunks) {
      const chunk = c.chunks[id];
      const v = chunk.v;
      let dot = 0;
      for (let i = 0; i < v.length; i++) dot += v[i] * vector[i];
      const score = dot / (chunk.norm * norm);
      if (top.length === limit && !better({ id, score }, top[top.length - 1])) continue;
      const hit = { id, path: chunk.path, text: chunk.text, score };
      let at = top.length;
      while (at > 0 && better(hit, top[at - 1])) at--;
      top.splice(at, 0, hit);
      if (top.length > limit) top.pop();
    }
    return top.map(({ path, text }) => ({ path, text }));
  }
  async flush() {
    const entry = await this.file();
    if (entry.flushPromise) return entry.flushPromise;
    entry.flushPromise = (async () => {
      while (entry.dirty) {
        const revision = entry.revision;
        const raw = JSON.stringify(entry.data, serializeVectors);
        await this.adapter.write(this.filePath, raw);
        entry.bytes = Buffer.byteLength(raw);
        if (entry.revision === revision) entry.dirty = false;
      }
    })();
    try { await entry.flushPromise; }
    finally { entry.flushPromise = null; }
  }
  async stats() {
    const entry = await this.file();
    const c = entry.data.collections[this.collectionName];
    const notes = new Set();
    let chunks = 0, textBytes = 0;
    if (c) for (const id in c.chunks) {
      chunks++;
      notes.add(c.chunks[id].path);
      textBytes += Buffer.byteLength(c.chunks[id].text);
    }
    const result = {
      store: "Built-in local index", chunks, notes: notes.size, textBytes, fileBytes: entry.bytes, canReset: true, embedding: null
    };
    if (c && c.dimensions) {
      result.embedding = describeEmbedding(c.signature, this.signatureValue, c.dimensions);
    }
    return result;
  }
  async reset() {
    const entry = await this.file({ lenient: true });
    delete entry.data.collections[this.collectionName];
    entry.dirty = true;
    entry.revision++;
    await this.flush();
  }
}

// Drops the shared in-memory copies of index files that are fully persisted, e.g. on unload or when another store is selected.
function releaseLocalStores() {
  for (const [path, entry] of FILES) if (!entry.dirty) FILES.delete(path);
}

module.exports = { DamagedIndexError, LocalStore, releaseLocalStores };
