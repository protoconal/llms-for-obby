const { FuzzySuggestModal } = require("obsidian");
const { ARCHIVE_FOLDER, isArchivePath } = require("../../vault/archive-path");
const { uniquePath } = require("../../vault/unique-path");

function parseArchive(content) {
  const data = JSON.parse(content);
  const validMessages = messages => Array.isArray(messages) && messages.every(message =>
    message && (message.role === "user" || message.role === "assistant") && typeof message.content === "string");
  if (!data || data.version !== 1 || typeof data.summary !== "string" ||
      !validMessages(data.history) || !validMessages(data.messages)) {
    throw new Error("Invalid or unsupported chat archive.");
  }
  return { summary: data.summary, history: data.history, messages: data.messages };
}

// The chat's linked archive file can no longer be overwritten safely: it was moved, deleted or edited elsewhere.
class StaleArchiveError extends Error {
  constructor(message) {
    super(message);
    this.name = "StaleArchiveError";
  }
}

class ChatArchives {
  constructor(vault) { this.vault = vault; }
  async create(content, extension) {
    if (!this.vault.getAbstractFileByPath(ARCHIVE_FOLDER)) await this.vault.createFolder(ARCHIVE_FOLDER);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const path = uniquePath(this.vault, `${ARCHIVE_FOLDER}/${stamp}`, extension);
    return this.vault.create(path, content);
  }
  async exportMarkdown(messages, { includeToolCalls = false, transcript = null } = {}) {
    const entries = includeToolCalls && Array.isArray(transcript)
      ? transcript.filter(message => message && (
        message.role === "user" || message.role === "assistant" ||
        (message.role === "notice" && typeof message.content === "string" && message.content.startsWith("Tool "))
      ))
      : messages;
    const content = "# Chat conversation\n\n" + entries.map(message =>
      message.role === "notice"
        ? `> ${message.content}`
        : `## ${message.role === "user" ? "User" : "Assistant"}\n\n${message.content}`
    ).join("\n\n") + "\n";
    return this.create(content, "md");
  }
  list() {
    return this.vault.getFiles().filter(file => isArchivePath(file.path) && file.extension === "json")
      .sort((a, b) => b.path.localeCompare(a.path));
  }
  async load(file) {
    if (!file || !isArchivePath(file.path) || file.extension !== "json") throw new Error("Not a chat archive.");
    const content = await this.vault.read(file);
    return { ...parseArchive(content), file, content };
  }
  async save(state, previous) {
    const content = JSON.stringify({ version: 1, summary: state.summary, history: state.history, messages: state.messages }, null, 2) + "\n";
    if (previous) {
      if (!isArchivePath(previous.file.path) || previous.file.extension !== "json" ||
          this.vault.getAbstractFileByPath(previous.file.path) !== previous.file) {
        throw new StaleArchiveError("The linked archive was moved or deleted.");
      }
      await this.vault.process(previous.file, current => {
        if (current !== previous.content) throw new StaleArchiveError("The linked archive changed outside the plugin.");
        return content;
      });
      return { file: previous.file, content };
    }
    const file = await this.create(content, "json");
    return { file, content };
  }
}

class ArchivePicker extends FuzzySuggestModal {
  constructor(app, files, onChoose) {
    super(app);
    this.files = files;
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a chat archive to restore");
  }
  getItems() { return this.files; }
  getItemText(file) { return file.path; }
  onChooseItem(file) { return this.onChoose(file); }
}

module.exports = { ARCHIVE_FOLDER, isArchivePath, parseArchive, ChatArchives, ArchivePicker, StaleArchiveError };
