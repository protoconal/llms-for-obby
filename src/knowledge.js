const { isArchivePath } = require("./archive");
const { diagnostic, failureDetails } = require("./diagnostics");

const EMBEDDING_BATCH_SIZE = 512;

function chunkNote(path, text) {
  const chunks = [];
  for (let start = 0; start < text.length; start += 1500) {
    const content = text.slice(start, start + 1500);
    if (content.trim()) chunks.push({ id: `${path}:${start}`, path, text: content });
  }
  return chunks;
}

class KnowledgeBase {
  constructor(vault, models, store, jobs = null) {
    this.vault = vault;
    this.models = models;
    this.store = store;
    this.jobs = jobs;
  }
  async indexFile(file, existing) {
    const chunks = chunkNote(file.path, await this.vault.cachedRead(file));
    const vectors = [];
    for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
      const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE);
      diagnostic("Embedding batch started", { batch: Math.floor(start / EMBEDDING_BATCH_SIZE) + 1,
        batchSize: batch.length, totalChunks: chunks.length });
      try {
        vectors.push(...await this.models.embed(batch.map(c => c.text)));
      } catch (error) {
        diagnostic("Embedding batch failed", { batch: Math.floor(start / EMBEDDING_BATCH_SIZE) + 1,
          batchSize: batch.length, totalChunks: chunks.length, ...failureDetails(error) }, true);
        throw error;
      }
    }
    await this.store.upsert(chunks, vectors);
    const newIds = new Set(chunks.map(c => c.id));
    await this.store.delete(existing.filter(e => e.path === file.path && !newIds.has(e.id)).map(e => e.id));
  }
  async indexAttachment(file) {
    if (!file || file.extension !== "md" || isArchivePath(file.path)) throw new Error("Attachment note is unavailable.");
    await this.indexFile(file, await this.store.list());
    if (typeof this.store.flush === "function") await this.store.flush();
  }
  // With `state` ({ files: { path: [mtime, size] } }) only files whose TFile.stat changed are
  // re-embedded, unless `full`; a fingerprint is recorded only after that file is fully stored.
  async index({ state = null, full = false } = {}) {
    const files = this.vault.getMarkdownFiles().filter(file => !isArchivePath(file.path));
    const paths = new Set(files.map(f => f.path));
    const print = f => f.stat ? [f.stat.mtime, f.stat.size] : null;
    const known = state && !full ? state.files : {};
    const changed = files.filter(f => { const p = print(f), k = known[f.path]; return !(p && k && p[0] === k[0] && p[1] === k[1]); });
    const removed = state ? Object.keys(state.files).filter(p => !paths.has(p)) : [];
    this.changed = changed.length;
    const jobs = this.jobs ? this.jobs.begin(changed) : [];
    if (state && !full && !changed.length && !removed.length) return files.length;
    const originalFiles = state ? { ...state.files } : null;
    let activeJob = null;
    try {
      const existing = await this.store.list();
      const archives = existing.filter(e => isArchivePath(e.path)).map(e => e.id);
      if (archives.length) await this.store.delete(archives);
      for (let index = 0; index < changed.length; index++) {
        const file = changed[index];
        activeJob = jobs[index];
        if (activeJob) this.jobs.update(activeJob, "running");
        await this.indexFile(file, existing);
        if (state) { const p = print(file); if (p) state.files[file.path] = p; else delete state.files[file.path]; }
        if (activeJob) this.jobs.update(activeJob, "saving");
        activeJob = null;
      }
      await this.store.delete(existing.filter(e => typeof e.path === "string" && !isArchivePath(e.path) && !paths.has(e.path)).map(e => e.id));
      for (const path of removed) delete state.files[path];
    } catch (error) {
      if (activeJob) this.jobs.update(activeJob, "failed", error.message);
      for (const job of jobs) if (job.status === "queued") this.jobs.update(job, "not started");
      throw error;
    } finally {
      try {
        if (typeof this.store.flush === "function") await this.store.flush();
        for (const job of jobs) if (job.status === "saving") this.jobs.update(job, "completed");
      } catch (error) {
        if (state) state.files = originalFiles;
        for (const job of jobs) if (job.status === "saving") this.jobs.update(job, "failed", `Could not persist the index: ${error.message}`);
        throw error;
      }
    }
    return files.length;
  }
  async search(query) {
    const [vector] = await this.models.embed([query], "query");
    return (await this.store.search(vector)).filter(result => !isArchivePath(result.path));
  }
}

module.exports = { KnowledgeBase, chunkNote };
