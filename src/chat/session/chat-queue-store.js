const { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS } = require("../../policy/policy-values");
const { CONTEXT_MODES } = require("./context-mode");
const { pluginDataPath } = require("../../shared/plugin-paths");
const { SnapshotFile } = require("../../shared/snapshot-file");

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

function invalidState(state) {
  return !state || !Array.isArray(state.queue) ||
    !validMessages(state.history, ["user", "assistant"]) ||
    !validMessages(state.messages, ["user", "assistant"]) ||
    !validMessages(state.transcript, ["user", "assistant", "error", "notice"]) ||
    typeof state.summary !== "string" ||
    (state.usage !== undefined && (!state.usage || typeof state.usage !== "object")) ||
    !validNotePiiActions(state.notePiiActions) ||
    !validNoteAllowStamps(state.noteAllowStamps) ||
    !validSessionToolPolicies(state.sessionToolPolicies) ||
    !state.queue.every(job => job && typeof job.id === "string" && typeof job.question === "string" &&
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
      typeof job.started === "boolean" && typeof job.error === "string");
}

// Alternating snapshots leave the last successful write intact if a write is interrupted.
class ChatQueueStore {
  constructor(vault, pluginId, sessionId = "default") {
    const suffix = sessionId === "default" ? "" : `-${sessionId}`;
    this.snapshots = new SnapshotFile(vault.adapter, pluginDataPath(vault, pluginId, `chat-queue${suffix}`), {
      label: "Chat queue snapshot",
      unsupported: "Vault adapter does not support persistent chat storage."
    });
  }
  async load() {
    const record = await this.snapshots.load(record => !invalidState(record.state));
    return record ? record.state : null;
  }
  async save(state) {
    return this.snapshots.save({ state });
  }
  remove() { return this.snapshots.remove(); }
}

module.exports = { ChatQueueStore, invalidState };
