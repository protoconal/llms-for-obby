const { endpoint, jsonRequest } = require("../models/http");

const PAGE_SIZE = 1000;
const PAGE_CONCURRENCY = 4;

// Vector stores implement upsert, delete, list and search using chunks with path and text.
class ChromaStore {
  constructor(settings) {
    this.settings = settings;
    this.collectionId = null;
  }
  // Optional bearer token for authenticated ChromaDB servers; it is only sent over HTTPS or to loopback hosts.
  request(url, method, body) {
    return jsonRequest(url, method, body, this.settings.chromaToken || "");
  }
  base() {
    const s = this.settings;
    return endpoint(s.chromaUrl, `/api/v2/tenants/${encodeURIComponent(s.chromaTenant)}/databases/${encodeURIComponent(s.chromaDatabase)}`);
  }
  // The collection ID is cached for the store's lifetime; if the server no longer knows it (deleted or recreated
  // collection), the next lookup fetches it again.
  async collectionRequest(path, method, body) {
    try { return await this.request(`${await this.collection()}${path}`, method, body); }
    catch (error) {
      if (error.status !== 404 || !this.collectionId) throw error;
      this.collectionId = null;
      return this.request(`${await this.collection()}${path}`, method, body);
    }
  }
  async collection() {
    if (!this.collectionId) {
      const result = await this.request(`${this.base()}/collections`, "POST",
        { name: this.settings.collection, get_or_create: true });
      if (!result.id) throw new Error("ChromaDB did not return a collection ID.");
      this.collectionId = result.id;
    }
    return `${this.base()}/collections/${encodeURIComponent(this.collectionId)}`;
  }
  async upsert(chunks, vectors) {
    if (!chunks.length) return;
    await this.collectionRequest("/upsert", "POST", {
      ids: chunks.map(c => c.id), documents: chunks.map(c => c.text),
      metadatas: chunks.map(c => ({ path: c.path })), embeddings: vectors
    });
  }
  async delete(ids) {
    if (ids.length) await this.collectionRequest("/delete", "POST", { ids });
  }
  async page(url, offset) {
    const result = await this.request(url, "POST", { include: ["metadatas"], limit: PAGE_SIZE, offset });
    if (!Array.isArray(result.ids) || !Array.isArray(result.metadatas) || result.ids.length !== result.metadatas.length) {
      throw new Error("ChromaDB returned invalid collection entries.");
    }
    return result.ids.map((id, i) => ({ id, path: result.metadatas[i] && result.metadatas[i].path }));
  }
  // The first page is fetched alone; when it is full, the collection size is read once and the remaining pages are
  // fetched in parallel instead of one round trip per 1,000 chunks.
  async list() {
    const url = `${await this.collection()}/get`;
    const entries = await this.page(url, 0);
    if (entries.length < PAGE_SIZE) return entries;
    let total = Number(await this.request(`${await this.collection()}/count`, "GET"));
    if (!Number.isSafeInteger(total) || total < entries.length) total = Infinity;
    for (let offset = PAGE_SIZE; offset < total;) {
      const offsets = [];
      while (offsets.length < PAGE_CONCURRENCY && offset < total) { offsets.push(offset); offset += PAGE_SIZE; }
      const pages = await Promise.all(offsets.map(start => this.page(url, start)));
      for (const items of pages) entries.push(...items);
      if (pages[pages.length - 1].length < PAGE_SIZE) break;
    }
    return entries;
  }
  async chunksForPath(path) {
    const url = `${await this.collection()}/get`;
    const chunks = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const result = await this.request(url, "POST", { where: { path }, include: ["documents"], limit: PAGE_SIZE, offset });
      if (!Array.isArray(result.ids) || !Array.isArray(result.documents) || result.ids.length !== result.documents.length) {
        throw new Error("ChromaDB returned invalid collection entries.");
      }
      result.ids.forEach((id, i) => chunks.push({ id, text: result.documents[i] }));
      if (result.ids.length < PAGE_SIZE) return chunks;
    }
  }
  async stats() {
    const entries = await this.list();
    return { store: "ChromaDB", chunks: entries.length, notes: new Set(entries.map(e => e.path)).size, textBytes: null, fileBytes: null };
  }
  async search(vector, limit = 5) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid search limit.");
    const result = await this.collectionRequest("/query", "POST", {
      query_embeddings: [vector], n_results: limit, include: ["documents", "metadatas"]
    });
    const documents = result.documents && result.documents[0];
    const metadatas = result.metadatas && result.metadatas[0];
    if (!Array.isArray(documents) || !Array.isArray(metadatas) || documents.length !== metadatas.length) {
      throw new Error("ChromaDB returned invalid search results.");
    }
    return documents.map((text, i) => ({ text, path: metadatas[i] && metadatas[i].path }));
  }
}

module.exports = { ChromaStore };
