const { pluginDataPath } = require("../../shared/plugin-paths");
const { SnapshotFile } = require("../../shared/snapshot-file");

function invalidList(record) {
  return !Array.isArray(record.items) || !record.items.length ||
    !record.items.every(item => item && typeof item.id === "string" &&
      /^(?:default|s-[a-z0-9-]+)$/.test(item.id) &&
      typeof item.name === "string" && !!item.name.trim()) ||
    new Set(record.items.map(item => item.id)).size !== record.items.length ||
    !record.items.some(item => item.id === record.currentId);
}

class ChatSessionManager {
  constructor(vault, pluginId, createSession) {
    this.adapter = vault.adapter;
    this.snapshots = new SnapshotFile(vault.adapter, pluginDataPath(vault, pluginId, "chat-sessions"), {
      label: "Chat session list",
      unsupported: "Vault adapter does not support persistent chat sessions."
    });
    this.createSession = createSession;
    this.sessions = new Map();
    this.listeners = new Set();
    this.items = [];
    this.currentId = "";
    this.error = "";
    this.loading = true;
    this.operations = Promise.resolve();
    this.ready = this.initialize();
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit() { for (const listener of this.listeners) listener(); }
  get current() { return this.sessions.get(this.currentId) || null; }
  getSession(id) {
    if (!this.sessions.has(id)) {
      const session = this.createSession(id);
      session.subscribe(() => this.emit());
      this.sessions.set(id, session);
    }
    return this.sessions.get(id);
  }
  async initialize() {
    try {
      const record = await this.snapshots.load(record => !invalidList(record));
      if (record) {
        this.items = record.items;
        this.currentId = record.currentId;
      } else {
        const items = [{ id: "default", name: "Chat 1" }];
        await this.save(items, "default");
        this.items = items;
        this.currentId = "default";
      }
      for (const item of this.items) this.getSession(item.id);
      this.error = "";
    } catch (error) {
      this.error = error.message;
    } finally {
      this.loading = false;
      this.emit();
    }
  }
  async retry() {
    if (!this.error || this.loading) return;
    this.loading = true;
    this.emit();
    this.ready = this.initialize();
    await this.ready;
  }
  async save(items, currentId) {
    return this.snapshots.save({ items, currentId });
  }
  run(operation) {
    const result = this.operations.then(async () => {
      await this.ready;
      if (this.error) throw new Error(this.error);
      return operation();
    });
    this.operations = result.catch(() => {});
    return result;
  }
  create() {
    return this.run(async () => {
      let id;
      do { id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`; }
      while (this.items.some(item => item.id === id));
      const item = { id, name: `Chat ${this.items.length + 1}` };
      const items = [...this.items, item];
      await this.save(items, id);
      this.items = items;
      this.currentId = id;
      this.getSession(id);
      this.emit();
    });
  }
  switchTo(id) {
    return this.run(async () => {
      if (!this.items.some(item => item.id === id)) throw new Error("Chat session not found.");
      if (this.currentId === id) return;
      await this.save(this.items, id);
      this.currentId = id;
      this.emit();
    });
  }
  rename(id, name) {
    return this.run(async () => {
      name = name.trim();
      if (!name || name.length > 100) throw new Error("Chat name must contain 1 to 100 characters.");
      if (!this.items.some(item => item.id === id)) throw new Error("Chat session not found.");
      const items = this.items.map(item => item.id === id ? { ...item, name } : item);
      await this.save(items, this.currentId);
      this.items = items;
      this.emit();
    });
  }
  remove(id) {
    return this.run(async () => {
      if (this.items.length <= 1) throw new Error("Create another chat before deleting the last session.");
      const session = this.sessions.get(id);
      if (!session) throw new Error("Chat session not found.");
      if (session.loading || session.busy || session.processing || session.queue.length || session.storageError) {
        throw new Error("Cannot delete a chat with active, queued, or unsaved work.");
      }
      if (typeof this.adapter.remove !== "function") throw new Error("Vault adapter cannot delete chat snapshots.");
      const items = this.items.filter(item => item.id !== id);
      const currentId = this.currentId === id ? items[0].id : this.currentId;
      await this.save(items, currentId);
      this.items = items;
      this.currentId = currentId;
      this.sessions.delete(id);
      this.emit();
      try {
        await session.store.remove();
      } catch (error) {
        throw new Error(`Chat removed from the list, but some snapshots could not be deleted: ${error.message}`, { cause: error });
      }
    });
  }
}

module.exports = { ChatSessionManager };
