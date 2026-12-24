const { isArchivePath } = require("../vault/archive-path");
const { diagnostic, failureDetails } = require("../shared/diagnostics");

const { CHUNK_SIZE, EMBEDDING_BATCH_SIZE } = require("../shared/constants");
const { extractFileText, isSupportedFile, vaultFiles } = require("../vault/file-text");
const { approveEmbedding } = require("./embedding-privacy");
const { abortError } = require("../models/http");

const EMBEDDING_CONCURRENCY = 3;
const SEARCH_RESULTS = 5;
const SEARCH_OVERFETCH = 3;
const FLUSH_INTERVAL_MS = 60 * 1000;
// A periodic flush waits at least this many times as long as the previous flush took. The built-in store rewrites its
// whole file on every flush, so for large indexes this keeps flushing to about 5% of the run instead of dominating it.
const FLUSH_COST_RATIO = 20;

const MIN_CHUNK_SIZE = CHUNK_SIZE / 2;
// Boundaries in order of preference: sentence or line end, then comma-like punctuation, then any whitespace.
const BOUNDARIES = [
  /[.!?…]["')\]”’]*\s+|[。！？]["')\]”’」』]*|\n+/g,
  /[,;:，、；：]\s*/g,
  /\s+/g
];

// End offset of the last boundary in `window` that leaves at least MIN_CHUNK_SIZE characters, or -1.
function lastBoundary(window, pattern) {
  let end = -1;
  pattern.lastIndex = 0;
  for (let match; (match = pattern.exec(window));) {
    const stop = match.index + match[0].length;
    if (stop >= MIN_CHUNK_SIZE) end = stop;
  }
  return end;
}

// Chunks hold at most CHUNK_SIZE characters, are contiguous, and are identified by `path:startOffset`.
/** @returns {import("../shared/types").Chunk[]} */
function chunkNote(path, text) {
  const chunks = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + CHUNK_SIZE, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      let cut = -1;
      for (const pattern of BOUNDARIES) if ((cut = lastBoundary(window, pattern)) > 0) break;
      if (cut > 0) end = start + cut;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    }
    const content = text.slice(start, end);
    if (content.trim()) chunks.push({ id: `${path}:${start}`, path, text: content });
    start = end;
  }
  return chunks;
}

class KnowledgeBase {
  /** @param {import("../shared/types").VectorStore} store */
  constructor(vault, models, store, jobs = null, { includeBinaryFiles = false, embeddingPrivacy = null, requestApproval = null } = {}) {
    this.vault = vault;
    this.models = models;
    this.store = store;
    this.jobs = jobs;
    this.includeBinaryFiles = includeBinaryFiles;
    this.embeddingPrivacy = embeddingPrivacy;
    this.requestApproval = requestApproval;
  }
  // `staleCandidates` are the stored chunk IDs for this file; those no longer produced by the file are deleted.
  async indexFile(file, staleCandidates, requestApproval = this.requestApproval, signal = undefined) {
    const chunks = chunkNote(file.path, await extractFileText(this.vault, file));
    if (chunks.length && this.embeddingPrivacy && !await approveEmbedding(this.embeddingPrivacy,
      chunks.map(chunk => chunk.text), { type: "file", path: file.path }, requestApproval, { signal })) return false;
    const batches = [];
    for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
      batches.push(chunks.slice(start, start + EMBEDDING_BATCH_SIZE));
    }
    const embedBatch = async (batch, number) => {
      diagnostic("Embedding batch started", { batch: number, batchSize: batch.length, totalChunks: chunks.length });
      try {
        return await this.models.embed(batch.map(c => c.text), "document", { signal });
      } catch (error) {
        diagnostic("Embedding batch failed", { batch: number, batchSize: batch.length, totalChunks: chunks.length,
          ...failureDetails(error) }, true);
        throw error;
      }
    };
    const vectors = [];
    for (let first = 0; first < batches.length; first += EMBEDDING_CONCURRENCY) {
      const group = batches.slice(first, first + EMBEDDING_CONCURRENCY);
      for (const result of await Promise.all(group.map((batch, offset) => embedBatch(batch, first + offset + 1)))) {
        vectors.push(...result);
      }
    }
    await this.store.upsert(chunks, vectors);
    const newIds = new Set(chunks.map(c => c.id));
    await this.store.delete(staleCandidates.filter(id => !newIds.has(id)));
    return true;
  }
  async indexAttachment(file, requestApproval = this.requestApproval) {
    if (!file || file.extension !== "md" || isArchivePath(file.path)) throw new Error("Attachment note is unavailable.");
    const ids = (await this.store.list()).filter(e => e.path === file.path).map(e => e.id);
    if (!await this.indexFile(file, ids, requestApproval)) {
      throw new Error("Attachment indexing skipped: embedding content was not approved.");
    }
    if (typeof this.store.flush === "function") await this.store.flush();
  }
  // With `state` ({ files: { path: [mtime, size] } }) only files whose TFile.stat changed are
  // re-embedded, unless `full`; a fingerprint is recorded only after that file is fully stored.
  async index({ state = null, full = false, destination = null, requestApproval = this.requestApproval, signal = undefined } = {}) {
    const files = vaultFiles(this.vault, this.includeBinaryFiles);
    const paths = new Set(files.map(f => f.path));
    const print = f => f.stat ? [f.stat.mtime, f.stat.size] : null;
    const known = state && !full ? state.files : {};
    const changed = files.filter(f => { const p = print(f), k = known[f.path]; return !(p && k && p[0] === k[0] && p[1] === k[1]); });
    const removed = state ? Object.keys(state.files).filter(p => !paths.has(p)) : [];
    this.changed = changed.length;
    this.skipped = 0;
    const jobs = this.jobs ? this.jobs.begin(changed, destination) : [];
    if (state && !full && !changed.length && !removed.length) return files.length;
    const needsFlush = typeof this.store.flush === "function";
    let persistedFiles = needsFlush && state ? { ...state.files } : null;
    const saving = [];
    const completeSavedJobs = () => {
      for (const job of saving) this.jobs.update(job, "completed");
      saving.length = 0;
    };
    let activeJob = null;
    try {
      const existing = await this.store.list();
      const archives = existing.filter(e => isArchivePath(e.path)).map(e => e.id);
      if (archives.length) await this.store.delete(archives);
      const idsByPath = new Map();
      for (const entry of existing) {
        if (typeof entry.path !== "string") continue;
        const ids = idsByPath.get(entry.path);
        if (ids) ids.push(entry.id); else idsByPath.set(entry.path, [entry.id]);
      }
      let lastFlush = Date.now();
      let flushCost = 0;
      for (let index = 0; index < changed.length; index++) {
        if (signal?.aborted) throw abortError("Indexing cancelled.");
        const file = changed[index];
        activeJob = jobs[index];
        if (activeJob) this.jobs.update(activeJob, "running");
        if (!await this.indexFile(file, idsByPath.get(file.path) || [], requestApproval, signal)) {
          this.skipped++;
          if (state && full) delete state.files[file.path];
          if (activeJob) this.jobs.update(activeJob, "skipped", "Embedding content was not approved.");
          activeJob = null;
          continue;
        }
        if (state) { const p = print(file); if (p) state.files[file.path] = p; else delete state.files[file.path]; }
        if (activeJob) {
          if (needsFlush) {
            saving.push(activeJob);
            this.jobs.update(activeJob, "saving");
          } else {
            this.jobs.update(activeJob, "completed");
          }
        }
        activeJob = null;
        // A long run persists periodically so an interruption does not discard all embedding work.
        if (needsFlush && Date.now() - lastFlush >= Math.max(FLUSH_INTERVAL_MS, flushCost * FLUSH_COST_RATIO)) {
          const started = Date.now();
          await this.store.flush();
          lastFlush = Date.now();
          flushCost = lastFlush - started;
          if (state) persistedFiles = { ...state.files };
          completeSavedJobs();
        }
      }
      await this.store.delete(existing.filter(e => typeof e.path === "string" && !isArchivePath(e.path) && !paths.has(e.path)).map(e => e.id));
      for (const path of removed) delete state.files[path];
    } catch (error) {
      if (activeJob) this.jobs.update(activeJob, "failed", error.message);
      for (const job of jobs) if (job.status === "queued") this.jobs.update(job, "not started");
      throw error;
    } finally {
      try {
        if (needsFlush) await this.store.flush();
        completeSavedJobs();
      } catch (error) {
        if (state) state.files = persistedFiles;
        for (const job of saving) this.jobs.update(job, "failed", `Could not persist the index: ${error.message}`);
        // eslint-disable-next-line no-unsafe-finally -- a failed persist supersedes any earlier indexing error
        throw error;
      }
    }
    return files.length;
  }
  async search(query, requestApproval = this.requestApproval, { signal = undefined, limit = SEARCH_RESULTS } = {}) {
    if (this.embeddingPrivacy && !await approveEmbedding(this.embeddingPrivacy, [query],
      { type: "query" }, requestApproval, { signal })) {
      throw new Error("Embedding query blocked: content was not approved.");
    }
    const [vector] = await this.models.embed([query], "query", { signal });
    // Archived or disabled-type chunks are dropped after the store ranks them, so ask for spares to still return
    // `limit` results when some are filtered out.
    return (await this.store.search(vector, limit * SEARCH_OVERFETCH))
      .filter(result => isSupportedFile({ path: result.path }, this.includeBinaryFiles))
      .slice(0, limit);
  }
}

module.exports = { KnowledgeBase, chunkNote };
