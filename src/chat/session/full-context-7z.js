const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_CONTEXT_BYTES = 32 * 1024 * 1024;
const FILE_NAME = "context.json";

function checkPassword(password) {
  if (typeof password !== "string" || !password || password.includes("\0")) {
    throw new Error("Enter a non-empty archive password.");
  }
}

async function createEncryptedArchive(context, password, loadSevenZip) {
  checkPassword(password);
  const content = new TextEncoder().encode(JSON.stringify(context));
  if (content.byteLength > MAX_CONTEXT_BYTES) throw new Error("Full context exceeds the 32 MiB archive limit.");
  const zip = await loadSevenZip();
  zip.FS.writeFile(FILE_NAME, content);
  try {
    zip.callMain(["a", "-t7z", "-mhe=on", `-p${password}`, "archive.7z", FILE_NAME]);
  } catch (_) {
    // The archive library's errors may contain command arguments, including the password.
    // eslint-disable-next-line preserve-caught-error
    throw new Error("Could not create the encrypted 7z archive.");
  }
  const bytes = zip.FS.readFile("archive.7z");
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("Encrypted archive exceeds the 64 MiB limit.");
  return bytes;
}

async function readEncryptedArchive(bytes, password, loadSevenZip) {
  checkPassword(password);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("Invalid 7z archive or archive exceeds the 64 MiB limit.");
  }
  const output = [];
  const zip = await loadSevenZip(text => output.push(text));
  zip.FS.writeFile("archive.7z", bytes);
  try {
    zip.callMain(["l", "-slt", `-p${password}`, "archive.7z"]);
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- do not expose archive command arguments
    throw new Error("Could not open the archive. Check the password and archive integrity.");
  }
  const listing = output.join("\n").split("----------\n");
  if (listing.length !== 2 || !/^Type = 7z$/m.test(listing[0])) {
    throw new Error("Invalid full-context 7z archive contents.");
  }
  const entries = listing[1].split(/\n\s*\n/).filter(entry => entry.trim());
  if (entries.length !== 1) throw new Error("The archive must contain exactly one encrypted context file.");
  const fields = Object.fromEntries(entries[0].split("\n").map(line => {
    const split = line.indexOf(" = ");
    return split < 0 ? ["", ""] : [line.slice(0, split), line.slice(split + 3)];
  }));
  const size = Number(fields.Size);
  if (fields.Path !== FILE_NAME || fields.Encrypted !== "+" || !/^\d+$/.test(fields.Size || "") ||
      !Number.isSafeInteger(size) || size < 0 || size > MAX_CONTEXT_BYTES ||
      /(?:^|\s)[dl]/i.test(fields.Attributes || "")) {
    throw new Error("The archive must contain one encrypted context file of at most 32 MiB.");
  }
  try {
    zip.callMain(["x", "-y", `-p${password}`, "archive.7z", FILE_NAME]);
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- do not expose archive command arguments
    throw new Error("Could not decrypt the archive. Check the password and archive integrity.");
  }
  let file;
  try {
    file = zip.FS.readFile(FILE_NAME);
  } catch (_) {
    // 7z can report a failed extraction without throwing, leaving no output file.
    // eslint-disable-next-line preserve-caught-error -- do not expose archive internals
    throw new Error("Could not decrypt the archive. Check the password and archive integrity.");
  }
  if (file.byteLength !== size) throw new Error("The extracted context size does not match the archive.");
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file));
  } catch (_) {
    // eslint-disable-next-line preserve-caught-error -- the input may contain sensitive chat content
    throw new Error("The decrypted context is not valid UTF-8 JSON.");
  }
}

module.exports = { createEncryptedArchive, readEncryptedArchive };
