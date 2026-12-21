const zlib = require("node:zlib");
const { zipSync, unzipSync } = require("fflate");

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_CONTEXT_BYTES = 32 * 1024 * 1024;
const FILE_NAME = "context.json";

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function crc32(bytes) {
  // zlib.crc32 needs a newer Node than older supported Obsidian versions bundle.
  if (typeof zlib.crc32 === "function") return zlib.crc32(bytes);
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// fflate does not verify CRC-32, so compare it with the central directory entry to detect corrupted data.
function declaredCrc(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const directory = view.getUint32(i + 16, true);
    if (view.getUint16(i + 10, true) !== 1 || directory + 46 > bytes.byteLength ||
        view.getUint32(directory, true) !== 0x02014b50) break;
    return view.getUint32(directory + 16, true);
  }
  throw new Error("invalid central directory");
}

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
  let crc;
  try {
    crc = declaredCrc(bytes);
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
  if (crc32(file) !== crc) throw new Error("The archive is corrupted: context.json failed its integrity check.");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file));
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- the input may contain sensitive chat content
    throw new Error("The archived context is not valid UTF-8 JSON.");
  }
}

module.exports = { createArchive, readArchive };
