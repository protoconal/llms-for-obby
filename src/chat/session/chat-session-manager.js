const { pluginDataPath } = require("../../shared/plugin-paths");
const { SnapshotFile } = require("../../shared/snapshot-file");
const { ChatQueueStore } = require("./chat-queue-store");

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
    this.vault = vault;
    this.pluginId = pluginId;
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
  branch(sourceId, turnId = null) {
    return this.run(async () => {
      const sourceItem = this.items.find(item => item.id === sourceId);
      if (!sourceItem) throw new Error("Chat session not found.");
      const source = this.getSession(sourceId);
      await source.ready;
      const state = await source.exclusive(() => source.branchState(turnId));
      await this.publishState(state, `${sourceItem.name.slice(0, 91)} (branch)`);
    });
  }
  importFullContext(data) {
    return this.run(async () => {
      const session = await this.publishState(data.state, `${(data.name || "Chat").slice(0, 91)} (import)`, "Import");
      session.requestTraces = new WeakMap();
      session.requestTraceEntries = [];
      session.reasoningTraces = new WeakMap();
      session.fullContextEvents = data.events;
      session.fullContextGap = data.earlierContextUnavailable;
      session.fullContextPriorDecisions = data.priorDecisions;
      session.contextMode = data.contextMode;
      for (const trace of data.displayTraces) {
        const message = session.transcript[trace.index];
        if (trace.requests.length) {
          session.requestTraces.set(message, trace.requests);
          session.requestTraceEntries.push(...trace.requests);
        }
        if (trace.reasoning) session.reasoningTraces.set(message, trace.reasoning);
      }
      session.emit();
    });
  }
  async publishState(state, name, kind = "Branch") {
      let id, store;
      do {
        id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        store = new ChatQueueStore(this.vault, this.pluginId, id);
      } while (this.items.some(item => item.id === id) ||
        (await Promise.all(store.snapshots.paths().map(path => this.adapter.exists(path)))).some(Boolean));
      const item = { id, name };
      const items = [...this.items, item];
      try {
        await store.save(state);
      } catch (error) {
        if (typeof this.adapter.remove !== "function") {
          throw new Error(`${kind} could not be saved: ${error.message}. Unlisted ${kind.toLowerCase()} snapshots may remain.`, { cause: error });
        }
        try { await store.remove(); }
        catch (cleanup) {
          throw new Error(`${kind} could not be saved: ${error.message}. Snapshot cleanup failed: ${cleanup.message}`, { cause: cleanup });
        }
        throw error;
      }
      try {
        await this.save(items, id);
      } catch (error) {
        let record;
        try { record = await this.snapshots.load(value => !invalidList(value)); }
        catch (readError) {
          const failure = new Error(`${kind} list could not be saved: ${error.message}. Its state was retained because the list could not be checked: ${readError.message}`, { cause: readError });
          failure.publicationUnknown = true;
          throw failure;
        }
        if (record?.items.some(entry => entry.id === id)) {
          this.items = record.items;
          this.currentId = record.currentId;
          this.getSession(id);
          this.emit();
          const failure = new Error(`${kind} list write reported an error, but the ${kind.toLowerCase()} is present: ${error.message}`, { cause: error });
          failure.publishedSessionId = id;
          throw failure;
        }
        if (typeof this.adapter.remove !== "function") {
          throw new Error(`${kind} could not be saved: ${error.message}. Unlisted ${kind.toLowerCase()} snapshots remain.`, { cause: error });
        }
        try { await store.remove(); }
        catch (cleanup) {
          throw new Error(`${kind} could not be saved: ${error.message}. Snapshot cleanup failed: ${cleanup.message}`, { cause: cleanup });
        }
        throw error;
      }
      this.items = items;
      this.currentId = id;
      const branch = this.getSession(id);
      await branch.ready;
      this.emit();
      return branch;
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
