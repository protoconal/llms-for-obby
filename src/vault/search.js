const { isArchivePath } = require("./archive-path");
const { extractFileText, vaultFiles } = require("./file-text");

const SEARCH_CONCURRENCY = 4;

async function searchNotes(vault, query, limit = 50, includeBinaryFiles = false) {
  const term = query.trim();
  if (!term) return [];
  // A case-insensitive regex avoids lowercasing a copy of every note, and its indexes refer to the original text.
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const results = [];
  const files = vaultFiles(vault, includeBinaryFiles).filter(file => !isArchivePath(file.path));
  // Files are read a few at a time (OCR of binary files dominates) but matched in vault order, so results and the
  // early exit at `limit` are the same as a sequential scan.
  for (let start = 0; start < files.length; start += SEARCH_CONCURRENCY) {
    const batch = files.slice(start, start + SEARCH_CONCURRENCY);
    const texts = await Promise.all(batch.map(file => extractFileText(vault, file)));
    for (let index = 0; index < batch.length; index++) {
      const text = texts[index];
      const match = pattern.exec(text);
      if (!match) continue;
      const first = Math.max(0, match.index - 80);
      const end = Math.min(text.length, match.index + match[0].length + 80);
      results.push({ file: batch[index], excerpt: (first ? "…" : "") + text.slice(first, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "") });
      if (results.length >= limit) return results;
    }
  }
  return results;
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
