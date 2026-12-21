const { ARCHIVE_FOLDER } = require("../../vault/archive-path");
const { uniquePath } = require("../../vault/unique-path");
const { ATTACHMENT_FOLDER } = require("./chat-attachments");
const { createEncryptedArchive, readEncryptedArchive } = require("./full-context-7z");
const { fullContextData, parseFullContext } = require("./full-context-data");
const { sevenZipLoader } = require("./seven-zip-loader");

async function exportFullContext(session, name, password) {
  if (session.loading || session.busy || session.processing || session.storageError) {
    throw new Error("Wait for the chat to finish before exporting.");
  }
  const vault = session.plugin.app.vault;
  const data = fullContextData(session, name);
  const bytes = await createEncryptedArchive(data, password, sevenZipLoader(vault, session.plugin.manifest.id));
  if (!vault.getAbstractFileByPath(ARCHIVE_FOLDER)) await vault.createFolder(ARCHIVE_FOLDER);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = uniquePath(vault, `${ARCHIVE_FOLDER}/${stamp}-full-context`, "7z");
  return vault.createBinary(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function attachmentSnapshots(events) {
  const files = new Map();
  for (const event of events) {
    if (event.type !== "attachment") continue;
    if (typeof event.path !== "string" || typeof event.content !== "string" ||
        !event.path.startsWith(`${ATTACHMENT_FOLDER}/`) ||
        !/^[^/\\\0]+\.md$/i.test(event.path.slice(ATTACHMENT_FOLDER.length + 1))) {
      throw new Error("An archived attachment has an unsupported or unsafe path.");
    }
    if (files.has(event.path) && files.get(event.path) !== event.content) {
      throw new Error(`The archive contains different versions of ${event.path}; it cannot be restored automatically.`);
    }
    files.set(event.path, event.content);
  }
  return files;
}

async function importFullContext(manager, plugin, bytes, password) {
  const vault = plugin.app.vault;
  const raw = await readEncryptedArchive(bytes, password, sevenZipLoader(vault, plugin.manifest.id));
  const data = parseFullContext(raw);
  const files = attachmentSnapshots(data.events);
  for (const [path, content] of files) {
    const existing = vault.getAbstractFileByPath(path);
    if (existing && (existing.extension !== "md" || await vault.cachedRead(existing) !== content)) {
      throw new Error(`Attachment conflicts with an existing file: ${path}`);
    }
  }
  if (files.size && !vault.getAbstractFileByPath(ATTACHMENT_FOLDER)) await vault.createFolder(ATTACHMENT_FOLDER);
  const created = [];
  try {
    for (const [path, content] of files) {
      const existing = vault.getAbstractFileByPath(path);
      if (!existing) created.push(await vault.create(path, content));
      else if (existing.extension !== "md" || await vault.cachedRead(existing) !== content) {
        throw new Error(`Attachment conflicts with an existing file: ${path}`);
      }
    }
    await manager.importFullContext(data);
  } catch (error) {
    if (error.publishedSessionId || error.publicationUnknown) {
      throw new Error(`Import publication could not be safely rolled back; restored attachments were retained: ${error.message}`, { cause: error });
    }
    for (const file of created) {
      try { await vault.delete(file); }
      catch (cleanup) {
        throw new Error(`Import failed: ${error.message}. Could not remove restored attachment ${file.path}: ${cleanup.message}`, { cause: cleanup });
      }
    }
    throw error;
  }
}

module.exports = { exportFullContext, importFullContext, attachmentSnapshots };
