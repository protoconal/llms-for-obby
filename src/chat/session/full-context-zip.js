const { zipSync, unzipSync } = require("fflate");

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_CONTEXT_BYTES = 32 * 1024 * 1024;
const FILE_NAME = "context.json";

function createArchive(context) {
  const content = new TextEncoder().encode(JSON.stringify(context));
  if (content.byteLength > MAX_CONTEXT_BYTES) throw new Error("Full context exceeds the 32 MiB archive limit.");
  const bytes = zipSync({ [FILE_NAME]: content }, { level: 6 });
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("Archive exceeds the 64 MiB limit.");
  return bytes;
}

function readArchive(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("Invalid zip archive or archive exceeds the 64 MiB limit.");
  }
  let entries = 0;
  let files;
  try {
    files = unzipSync(bytes, {
      // Runs before inflating, so oversized or unexpected entries are never decompressed.
      filter: entry => {
        if (++entries !== 1 || entry.name !== FILE_NAME || entry.originalSize > MAX_CONTEXT_BYTES) {
          throw new Error("unexpected entry");
        }
        return true;
      }
    });
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- the input may contain sensitive chat content
    throw new Error("The archive must be a valid zip containing exactly one context.json file of at most 32 MiB.");
  }
  const file = files[FILE_NAME];
  if (!file || file.byteLength > MAX_CONTEXT_BYTES) {
    throw new Error("The archive must be a valid zip containing exactly one context.json file of at most 32 MiB.");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file));
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- the input may contain sensitive chat content
    throw new Error("The archived context is not valid UTF-8 JSON.");
  }
}

module.exports = { createArchive, readArchive };
