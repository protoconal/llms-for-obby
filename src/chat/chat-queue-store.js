const { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS } = require("../policy/policy-values");
const { CONTEXT_MODES } = require("./context-mode");
const { pluginDataPath } = require("../plugin-paths");

// Alternating snapshots leave the last successful write intact if a write is interrupted.
class ChatQueueStore {
  constructor(vault, pluginId, sessionId = "default") {
    this.adapter = vault.adapter;
    const suffix = sessionId === "default" ? "" : `-${sessionId}`;
    this.base = pluginDataPath(vault, pluginId, `chat-queue${suffix}`);
    this.sequence = 0;
  }
  async load() {
    if (!this.adapter || !this.adapter.exists || !this.adapter.read || !this.adapter.write) {
      throw new Error("Vault adapter does not support persistent chat storage.");
    }
    const records = [];
    for (let i = 0; i < 2; i++) {
      const path = `${this.base}-${i}.json`;
      if (!(await this.adapter.exists(path))) continue;
      let record;
      try { record = JSON.parse(await this.adapter.read(path)); }
      catch { throw new Error(`Chat queue snapshot ${path} is unreadable. Restore it before continuing.`); }
      const validMessages = (messages, roles) => Array.isArray(messages) && messages.every(message =>
        message && roles.includes(message.role) && typeof message.content === "string");
      const validNotePiiActions = value => value === undefined || (
        value && typeof value === "object" && !Array.isArray(value) &&
        Object.values(value).every(rules => rules && typeof rules === "object" && !Array.isArray(rules) &&
          Object.values(rules).every(action => NOTE_PII_ACTIONS.includes(action)))
      );
      const validNoteAllowStamps = value => value === undefined || (
        value && typeof value === "object" && !Array.isArray(value) &&
        Object.values(value).every(stamp => typeof stamp === "string")
      );
      const validSessionToolPolicies = value => value === undefined || (
        value && typeof value === "object" && !Array.isArray(value) &&
        Object.values(value).every(policy => TOOL_POLICY_VALUES.includes(policy))
      );
      if (!record || record.version !== 1 || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
          !record.state || !Array.isArray(record.state.queue) ||
          !validMessages(record.state.history, ["user", "assistant"]) ||
          !validMessages(record.state.messages, ["user", "assistant"]) ||
          !validMessages(record.state.transcript, ["user", "assistant", "error", "notice"]) ||
          typeof record.state.summary !== "string" ||
          (record.state.usage !== undefined && (!record.state.usage || typeof record.state.usage !== "object")) ||
          !validNotePiiActions(record.state.notePiiActions) ||
          !validNoteAllowStamps(record.state.noteAllowStamps) ||
          !validSessionToolPolicies(record.state.sessionToolPolicies) ||
          !record.state.queue.every(job => job && typeof job.id === "string" && typeof job.question === "string" &&
            ["queued", "running", "failed"].includes(job.status) &&
            CONTEXT_MODES.includes(job.contextMode) &&
            (job.activeNotePath === null || typeof job.activeNotePath === "string") &&
            (job.skill === null || (job.skill && typeof job.skill === "object")) &&
            (job.toolsEnabled === undefined || typeof job.toolsEnabled === "boolean") &&
            (job.attachments === undefined || (Array.isArray(job.attachments) && job.attachments.every(path => typeof path === "string"))) &&
            (job.pendingResult === undefined || (job.pendingResult && typeof job.pendingResult.answer === "string" &&
              typeof job.pendingResult.summary === "string" &&
              validMessages(job.pendingResult.history, ["user", "assistant"]) &&
              validMessages(job.pendingResult.interactions, ["user", "assistant"]) &&
              typeof job.pendingResult.wasCompacted === "boolean")) &&
            typeof job.started === "boolean" && typeof job.error === "string")) {
        throw new Error(`Chat queue snapshot ${path} is invalid. Restore it before continuing.`);
      }
      records.push(record);
    }
    records.sort((a, b) => b.sequence - a.sequence);
    if (!records.length) return null;
    this.sequence = records[0].sequence;
    return records[0].state;
  }
  async save(state) {
    const sequence = this.sequence + 1;
    await this.adapter.write(`${this.base}-${sequence % 2}.json`, JSON.stringify({ version: 1, sequence, state }));
    this.sequence = sequence;
  }
}

module.exports = { ChatQueueStore };
