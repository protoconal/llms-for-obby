const { isArchivePath } = require("./archive-path");
const { extractFileText, vaultFiles } = require("./file-text");

async function searchNotes(vault, query, limit = 50, includeBinaryFiles = false) {
  const term = query.trim();
  if (!term) return [];
  // A case-insensitive regex avoids lowercasing a copy of every note, and its indexes refer to the original text.
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const results = [];
  for (const file of vaultFiles(vault, includeBinaryFiles)) {
    if (isArchivePath(file.path)) continue;
    const text = await extractFileText(vault, file);
    const match = pattern.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index - 80);
    const end = Math.min(text.length, match.index + match[0].length + 80);
    results.push({ file, excerpt: (start ? "…" : "") + text.slice(start, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "") });
    if (results.length >= limit) break;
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
