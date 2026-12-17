const ATTACHMENT_FOLDER = "LLM Chat Attachments";
const MESSAGE_LIMIT = 25000;

async function createAttachment(vault, content, kind, id = "") {
  if (!vault.getAbstractFileByPath(ATTACHMENT_FOLDER)) {
    try { await vault.createFolder(ATTACHMENT_FOLDER); }
    catch (error) {
      if (!vault.getAbstractFileByPath(ATTACHMENT_FOLDER)) throw error;
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (id) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Invalid attachment identifier.");
    const path = `${ATTACHMENT_FOLDER}/${kind}-${id}.md`;
    const existing = vault.getAbstractFileByPath(path);
    if (existing) {
      if (await vault.cachedRead(existing) !== content) throw new Error(`Attachment ${path} was changed; restore it before retrying.`);
      return existing;
    }
    return vault.create(path, content);
  }
  let path = `${ATTACHMENT_FOLDER}/${kind}-${stamp}.md`, suffix = 1;
  while (vault.getAbstractFileByPath(path)) path = `${ATTACHMENT_FOLDER}/${kind}-${stamp}-${suffix++}.md`;
  return vault.create(path, content);
}

module.exports = { ATTACHMENT_FOLDER, MESSAGE_LIMIT, createAttachment };
