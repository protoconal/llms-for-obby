const { isArchivePath } = require("./archive-path");
const { extractFileText, vaultFiles } = require("./file-text");
const { RE2 } = require("re2-wasm");

const SEARCH_CONCURRENCY = 4;
const MAX_RE2_SEARCH_LENGTH = 1024;

async function searchNotes(vault, query, limit = 50, includeBinaryFiles = false) {
  const term = query.trim();
  if (!term) return [];
  const escaped = Array.from(term, char => ".*+?^${}()|[]\\".includes(char) ? `\\${char}` : char).join("");
  // RE2's Unicode case folding can differ from JavaScript's, and long patterns can exhaust its wasm heap.
  const useRe2 = term.length <= MAX_RE2_SEARCH_LENGTH && Array.from(term).every(char => char.codePointAt(0) < 128);
  const results = [];
  const files = vaultFiles(vault, includeBinaryFiles).filter(file => !isArchivePath(file.path));
  const pattern = useRe2 ? new RE2(escaped, "iu") : new RegExp(escaped, "iu");
  try {
    // Files are read a few at a time but matched in vault order.
    for (let start = 0; start < files.length; start += SEARCH_CONCURRENCY) {
      const batch = files.slice(start, start + SEARCH_CONCURRENCY);
      const texts = await Promise.all(batch.map(file => extractFileText(vault, file)));
      for (let index = 0; index < batch.length; index++) {
        const text = texts[index];
        const useNative = !useRe2 || !text.isWellFormed();
        const match = (useNative && useRe2 ? new RegExp(escaped, "iu") : pattern).exec(text);
        if (!match) continue;
        let offset = match.index;
        if (!useNative) {
          offset = 0;
          for (let point = 0; point < match.index; point++) offset += text.codePointAt(offset) > 0xffff ? 2 : 1;
        }
        const first = Math.max(0, offset - 80);
        const end = Math.min(text.length, offset + match[0].length + 80);
        results.push({ file: batch[index], excerpt: (first ? "…" : "") + text.slice(first, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "") });
        if (results.length >= limit) return results;
      }
    }
    return results;
  } finally {
    if (useRe2) pattern.wrapper.delete();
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

module.exports = { searchNotes, searchFilenames };
