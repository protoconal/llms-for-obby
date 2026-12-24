const { isArchivePath } = require("./archive-path");
const { extractFileText, vaultFiles } = require("./file-text");
const { diagnostic } = require("../shared/diagnostics");
const { RE2 } = require("re2-wasm");

const SEARCH_CONCURRENCY = 4;
const MAX_RE2_SEARCH_LENGTH = 1024;
const EXCERPT_CONTEXT = 80;
// re2-wasm copies each searched text into a fixed 16 MiB heap and aborts with an OOM at roughly 6 MB of text.
const DEFAULT_MAX_RE2_FILE_BYTES = 2 * 1024 * 1024;
// Ways to search a file that is too large for RE2, tried in the configured order.
const LARGE_FILE_FALLBACKS = ["embeddings", "javascript"];

function sanitizeLargeFileFallbacks(value) {
  if (!Array.isArray(value)) return [...LARGE_FILE_FALLBACKS];
  return [...new Set(value.filter(entry => LARGE_FILE_FALLBACKS.includes(entry)))];
}

// Literal, case-insensitive matcher. RE2 runs in wasm, so its index counts code points and is converted to UTF-16.
function literalMatcher(term) {
  const escaped = Array.from(term, char => ".*+?^${}()|[]\\".includes(char) ? `\\${char}` : char).join("");
  // RE2's Unicode case folding can differ from JavaScript's, and long patterns can exhaust its wasm heap.
  const useRe2 = term.length <= MAX_RE2_SEARCH_LENGTH && Array.from(term).every(char => char.codePointAt(0) < 128);
  const re2 = useRe2 ? new RE2(escaped, "iu") : null;
  let native = null;
  const nativeFind = text => {
    native ??= new RegExp(escaped, "iu");
    const match = native.exec(text);
    return match && { offset: match.index, length: match[0].length };
  };
  return {
    usesRe2: useRe2,
    // Throws if RE2 runs out of wasm memory; the caller then treats the text as too large for RE2.
    find(text, { forceNative = false } = {}) {
      if (!re2 || forceNative || !text.isWellFormed()) return nativeFind(text);
      const match = re2.exec(text);
      if (!match) return null;
      let offset = 0;
      for (let point = 0; point < match.index; point++) offset += text.codePointAt(offset) > 0xffff ? 2 : 1;
      return { offset, length: match[0].length };
    },
    dispose() { if (re2) re2.wrapper.delete(); }
  };
}

function excerpt(text, offset, length, { atStart = true, atEnd = true } = {}) {
  const first = Math.max(0, offset - EXCERPT_CONTEXT);
  const end = Math.min(text.length, offset + length + EXCERPT_CONTEXT);
  return (first || !atStart ? "…" : "") + text.slice(first, end).replace(/\s+/g, " ") + (end < text.length || !atEnd ? "…" : "");
}

// Chunk IDs are `path:startOffset`; chunks are returned in file order with their start offsets.
function orderedChunks(path, chunks) {
  return chunks.filter(chunk => typeof chunk.id === "string" && chunk.id.startsWith(`${path}:`) && typeof chunk.text === "string")
    .map(chunk => ({ text: chunk.text, start: Number(chunk.id.slice(path.length + 1)) }))
    .filter(chunk => Number.isSafeInteger(chunk.start) && chunk.start >= 0)
    .sort((a, b) => a.start - b.start);
}

// Searches indexed chunks one at a time, each with enough of its neighbours to catch a match that crosses a chunk
// boundary and to show excerpt context, so no single call to the matcher sees more than about one chunk of text.
function searchChunks(matcher, term, chunks) {
  const overlap = term.length * 2;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index];
    const previous = chunks[index - 1], next = chunks[index + 1];
    const before = previous && previous.start + previous.text.length === chunk.start
      ? previous.text.slice(-EXCERPT_CONTEXT) : "";
    const after = next && chunk.start + chunk.text.length === next.start
      ? next.text.slice(0, overlap + EXCERPT_CONTEXT) : "";
    const window = before + chunk.text + after;
    const match = matcher.find(window);
    // A match that starts in a neighbour belongs to that neighbour's own search.
    if (!match || match.offset < before.length || match.offset >= before.length + chunk.text.length) continue;
    return excerpt(window, match.offset, match.length,
      { atStart: chunk.start - before.length === 0,
        atEnd: after ? after.length === next.text.length && index + 2 === chunks.length : index + 1 === chunks.length });
  }
  return null;
}

function fileExcerpt(matcher, text, options) {
  const match = matcher.find(text, options);
  return match && excerpt(text, match.offset, match.length);
}

/**
 * @param {object} [options]
 * @param {number} [options.maxRe2FileBytes] Larger files (by size on disk, or by extracted text) skip RE2.
 * @param {string[]} [options.largeFileFallbacks] Ordered strategies for such files: "embeddings" and/or "javascript".
 * @param {(file: object) => Promise<{id: string, text: string}[] | null>} [options.indexedChunks] Up-to-date stored
 *   chunks of a file, or null when the file is not indexed or has changed since it was indexed.
 */
async function searchNotes(vault, query, limit = 50, includeBinaryFiles = false, {
  maxRe2FileBytes = DEFAULT_MAX_RE2_FILE_BYTES, largeFileFallbacks = LARGE_FILE_FALLBACKS, indexedChunks = null
} = {}) {
  const term = query.trim();
  if (!term) return [];
  const results = [];
  const skipped = [];
  const files = vaultFiles(vault, includeBinaryFiles).filter(file => !isArchivePath(file.path));
  const matcher = literalMatcher(term);
  const tooLarge = bytes => maxRe2FileBytes > 0 && bytes > maxRe2FileBytes;

  async function largeFile(file, text) {
    for (const strategy of largeFileFallbacks) {
      if (strategy === "embeddings" && indexedChunks) {
        let chunks = null;
        try { chunks = await indexedChunks(file); }
        catch (_) { diagnostic("Indexed chunks unavailable for text search"); }
        if (chunks) return searchChunks(matcher, term, orderedChunks(file.path, chunks));
      } else if (strategy === "javascript") {
        return fileExcerpt(matcher, text ?? await extractFileText(vault, file), { forceNative: true });
      }
    }
    skipped.push(file.path);
    return null;
  }

  async function searchFile(file) {
    if (matcher.usesRe2 && tooLarge(file.stat?.size)) return largeFile(file);
    const text = await extractFileText(vault, file);
    if (matcher.usesRe2 && tooLarge(Buffer.byteLength(text, "utf8"))) return largeFile(file, text);
    try { return fileExcerpt(matcher, text); }
    catch (error) {
      if (!matcher.usesRe2) throw error;
      diagnostic("RE2 text search failed; trying large-file fallbacks");
      return largeFile(file, text);
    }
  }

  try {
    // Files are searched a few at a time but reported in vault order.
    for (let start = 0; start < files.length; start += SEARCH_CONCURRENCY) {
      const batch = files.slice(start, start + SEARCH_CONCURRENCY);
      const excerpts = await Promise.all(batch.map(searchFile));
      for (let index = 0; index < batch.length; index++) {
        if (excerpts[index] === null) continue;
        results.push({ file: batch[index], excerpt: excerpts[index] });
        if (results.length >= limit) return results;
      }
    }
    return results;
  } finally {
    matcher.dispose();
    if (skipped.length) diagnostic("Text search skipped files too large for RE2", { files: skipped.length });
  }
}

function searchFilenames(vault, query, limit = 50, includeBinaryFiles = false) {
  const term = query.trim().replace(/\.md$/i, "").toLowerCase();
  if (!term.trim()) return [];
  const results = [];
  for (const file of vaultFiles(vault, includeBinaryFiles)) {
    if (isArchivePath(file.path)) continue;
    const filename = file.path.split("/").pop().replace(/\.md$/i, "");
    if (!filename.toLowerCase().includes(term)) continue;
    results.push(file.path);
    if (results.length >= limit) break;
  }
  return results;
}

module.exports = { searchNotes, searchFilenames, sanitizeLargeFileFallbacks, DEFAULT_MAX_RE2_FILE_BYTES, LARGE_FILE_FALLBACKS };
