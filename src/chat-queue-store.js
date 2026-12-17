// Alternating snapshots leave the last successful write intact if a write is interrupted.
class ChatQueueStore {
  constructor(vault, pluginId) {
    this.adapter = vault.adapter;
    this.base = `${vault.configDir || ".obsidian"}/plugins/${pluginId || "llms-for-obsidian"}/chat-queue`;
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
      catch (_) { throw new Error(`Chat queue snapshot ${path} is unreadable. Restore it before continuing.`); }
      if (!record || record.version !== 1 || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
          !record.state || !Array.isArray(record.state.queue) || !Array.isArray(record.state.history) ||
          !Array.isArray(record.state.messages) || !Array.isArray(record.state.transcript) ||
          typeof record.state.summary !== "string" ||
          !record.state.queue.every(job => job && typeof job.id === "string" && typeof job.question === "string" &&
            ["queued", "running", "failed"].includes(job.status))) {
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
