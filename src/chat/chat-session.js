const { Notice } = require("obsidian");
const { ChatArchives, ArchivePicker } = require("./archive");
const { searchNotes } = require("../vault/search");
const { ChatQueueStore } = require("./chat-queue-store");
const { MESSAGE_LIMIT, createAttachment } = require("./chat-attachments");
const { QUESTION_ANSWER_LIMIT } = require("../constants");
const { compactConversation } = require("./compaction");
const { processQueue } = require("./queue-runner");

const EXTERNAL_ARGS_BYTE_LIMIT = 8192;

function displayExternalArgs(args) {
  try {
    const json = JSON.stringify(args);
    return typeof json === "string" && new TextEncoder().encode(json).length <= EXTERNAL_ARGS_BYTE_LIMIT ? json : null;
  } catch (_) {
    return null;
  }
}

// Chat state and actions, independent of rendering. The Svelte panel subscribes and re-reads state on change.
class ChatSession {
  constructor(plugin, models, sessionId = "default") {
    this.plugin = plugin;
    this.models = models;
    this.history = [];
    this.messages = [];
    this.transcript = [];
    this.summary = "";
    this.busy = false;
    this.archive = null;
    this.dirty = false;
    this.contextMode = "active";
    this.toolActivity = "";
    this.pendingQuestion = null;
    this.pendingPermission = null;
    this.pendingSensitiveContent = null;
    this.silencedPiiRules = new Map();
    this.ignoreSearchGuards = false;
    this.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, reportedCost: null, requests: 0,
      contextEstimate: 0, contextLimit: null, lastPromptTokens: null };
    this.skillId = "";
    this.skills = [];
    this.results = null;
    this.listeners = new Set();
    this.archives = new ChatArchives(plugin.app.vault);
    this.store = new ChatQueueStore(plugin.app.vault, plugin.manifest && plugin.manifest.id, sessionId);
    this.queue = [];
    this.storageError = "";
    this.loading = true;
    this.loadFailed = false;
    this.processing = false;
    this.operations = Promise.resolve();
    this.ready = this.initialize();
  }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit() { for (const listener of this.listeners) listener(); }
  setBusy(busy) { this.busy = busy; this.emit(); if (!busy) this.processQueue(); }
  state() {
    return {
      queue: this.queue, history: this.history, messages: this.messages, transcript: this.transcript,
      summary: this.summary, dirty: this.dirty, usage: this.usage,
      archive: this.archive ? { path: this.archive.file.path, content: this.archive.content } : null
    };
  }
  async initialize() {
    try {
      const state = await this.store.load();
      if (state) {
        this.queue = state.queue;
        this.history = state.history;
        this.messages = state.messages;
        this.transcript = state.transcript;
        this.summary = state.summary;
        if (state.usage && typeof state.usage === "object") {
          this.usage = {
            promptTokens: Number.isSafeInteger(state.usage.promptTokens) ? state.usage.promptTokens : 0,
            completionTokens: Number.isSafeInteger(state.usage.completionTokens) ? state.usage.completionTokens : 0,
            totalTokens: Number.isSafeInteger(state.usage.totalTokens) ? state.usage.totalTokens : 0,
            reportedCost: typeof state.usage.reportedCost === "number" && Number.isFinite(state.usage.reportedCost) ? state.usage.reportedCost : null,
            requests: Number.isSafeInteger(state.usage.requests) ? state.usage.requests : 0,
            contextEstimate: Number.isSafeInteger(state.usage.contextEstimate) ? state.usage.contextEstimate : 0,
            contextLimit: Number.isSafeInteger(state.usage.contextLimit) ? state.usage.contextLimit : null,
            lastPromptTokens: Number.isSafeInteger(state.usage.lastPromptTokens) && state.usage.lastPromptTokens >= 0
              ? state.usage.lastPromptTokens : null
          };
        }
        this.dirty = !!state.dirty;
        if (state.archive) {
          const file = this.plugin.app.vault.getAbstractFileByPath(state.archive.path);
          if (file) this.archive = { file, content: state.archive.content };
          else this.dirty = true;
        }
        let interrupted = false;
        for (const job of this.queue) {
          if (job.status === "running") {
            job.status = "failed";
            job.error = job.pendingResult
              ? "Interrupted while saving or indexing the response. Retry to finish without regenerating it."
              : "Interrupted while running. The provider may have processed this request; retry only if you accept a possible duplicate.";
            interrupted = true;
          }
        }
        if (interrupted) await this.persist();
      }
    } catch (error) {
      this.loadFailed = true;
      this.storageError = error.message;
      new Notice(`Chat queue storage failed: ${error.message}`);
    } finally {
      this.loading = false;
      this.emit();
    }
    if (!this.storageError) this.processQueue();
  }
  exclusive(operation) {
    const result = this.operations.then(operation);
    this.operations = result.catch(() => {});
    return result;
  }
  async persist() {
    try {
      await this.store.save(this.state());
      this.storageError = "";
    } catch (error) {
      this.storageError = error.message;
      new Notice(`Chat queue not saved; processing paused: ${error.message}`);
      this.emit();
      throw error;
    }
  }
  // persist() already reports failures (notice and storageError); callers that cannot act on one use this.
  async persistQuietly() {
    try { await this.persist(); } catch (_) { /* reported by persist() */ }
  }
  async retryStorage() {
    await this.ready;
    if (this.loadFailed) {
      this.loading = true;
      this.loadFailed = false;
      this.storageError = "";
      this.ready = this.initialize();
      await this.ready;
      return;
    }
    await this.exclusive(() => this.persistQuietly());
    this.emit();
    this.processQueue();
  }
  setContext(mode) { this.contextMode = mode; this.emit(); }
  toggleContext(kind) {
    const active = this.contextMode === "active" || this.contextMode === "both";
    const vault = this.contextMode === "retrieval" || this.contextMode === "both";
    const nextActive = kind === "active" ? !active : active;
    const nextVault = kind === "retrieval" ? !vault : vault;
    this.setContext(nextActive ? (nextVault ? "both" : "active") : (nextVault ? "retrieval" : "none"));
  }
  async askQuestion(question, interactions) {
    this.toolActivity = "";
    const answer = await new Promise((resolve, reject) => {
      this.pendingQuestion = { ...question, resolve, reject };
      this.emit();
    });
    const formatted = Array.isArray(answer) ? JSON.stringify(answer) : String(answer);
    const messages = [{ role: "assistant", content: question.question }, { role: "user", content: formatted }];
    interactions.push(...messages);
    await this.exclusive(async () => {
      this.transcript = [...this.transcript, ...messages];
      await this.persist();
    });
    this.emit();
    return answer;
  }
  answerQuestion(answer) {
    const pending = this.pendingQuestion;
    if (!pending) return;
    const valid = pending.type === "text" ? typeof answer === "string" && !!answer.trim() && answer.length <= QUESTION_ANSWER_LIMIT
      : pending.type === "boolean" ? typeof answer === "boolean"
        : pending.type === "single" ? pending.options.includes(answer)
          : Array.isArray(answer) && answer.length > 0 && new Set(answer).size === answer.length &&
            answer.every(option => pending.options.includes(option));
    if (!valid) { new Notice("Please provide a valid answer."); return; }
    this.pendingQuestion = null;
    this.emit();
    pending.resolve(answer);
  }
  cancelQuestion() {
    if (!this.pendingQuestion) return;
    const pending = this.pendingQuestion;
    this.pendingQuestion = null;
    this.emit();
    pending.reject(new Error("Question cancelled; the chat job is paused."));
  }
  async requestSearchPermission({ toolName }) {
    this.toolActivity = "";
    const bypassed = this.ignoreSearchGuards;
    const approved = bypassed || await new Promise(resolve => {
      this.pendingPermission = { toolName, resolve };
      this.emit();
    });
    await this.exclusive(async () => {
      this.transcript = [...this.transcript, { role: "notice",
        content: `Tool ${toolName} ${bypassed ? "automatically approved (Ask-policy bypass)" : approved ? "approved" : "denied"}.` }];
      await this.persist();
    });
    this.emit();
    return approved;
  }
  async requestExternalToolPermission({ toolName, provider, destination, args, source = null }) {
    this.toolActivity = "";
    const argsDisplay = displayExternalArgs(args);
    if (argsDisplay === null) return false;
    return new Promise(resolve => {
      this.pendingPermission = { external: true, toolName, provider, destination, argsDisplay, source, resolve };
      this.emit();
    });
  }
  async requestSensitiveContentPermission(rules, destination) {
    this.toolActivity = "";
    return new Promise(resolve => {
      this.pendingSensitiveContent = { rules, destination, resolve };
      this.emit();
    });
  }
  decideSearchPermission(approved) {
    if (!this.pendingPermission || typeof approved !== "boolean") return;
    const pending = this.pendingPermission;
    this.pendingPermission = null;
    this.emit();
    pending.resolve(approved);
  }
  decideSensitiveContentPermission(approved) {
    if (!this.pendingSensitiveContent || typeof approved !== "boolean") return;
    const pending = this.pendingSensitiveContent;
    this.pendingSensitiveContent = null;
    this.emit();
    pending.resolve(approved);
    this.exclusive(async () => {
      this.transcript = [...this.transcript, { role: "notice",
        content: `Privacy scan ${approved ? "approved" : "denied"}: ${pending.rules.map(rule => `${rule.name} (${rule.count})`).join(", ")}.` }];
      await this.persist();
    }).catch(error => new Notice(`Could not save privacy approval notice: ${error.message}`));
  }
  silenceSensitiveRule(ruleId, path) {
    const pending = this.pendingSensitiveContent;
    if (!pending || pending.destination !== undefined ||
        !pending.rules.some(rule => rule.ruleId === ruleId && rule.paths?.includes(path))) return;
    const rules = this.silencedPiiRules.get(path) || new Set();
    rules.add(ruleId);
    this.silencedPiiRules.set(path, rules);
    this.pendingSensitiveContent = null;
    this.emit();
    pending.resolve({ action: "silence", ruleId, path });
  }
  unsilenceSensitiveRule(ruleId, path) {
    const rules = this.silencedPiiRules.get(path);
    if (!rules) return;
    rules.delete(ruleId);
    if (!rules.size) this.silencedPiiRules.delete(path);
    this.emit();
  }
  async reportToolPolicyDecision({ toolName, policy, allowed }) {
    await this.exclusive(async () => {
      this.transcript = [...this.transcript, { role: "notice",
        content: `Tool ${toolName} ${allowed ? "allowed" : "denied"} by ${policy} policy.` }];
      await this.persist();
    });
    this.emit();
  }
  async reportLimitWarning(message) {
    await this.exclusive(async () => {
      this.transcript = [...this.transcript, { role: "notice", content: `Request limit: ${message}` }];
      await this.persist();
    });
    this.emit();
  }
  async reportUsage(usage, updateContext = true) {
    await this.exclusive(async () => {
      this.usage.promptTokens += Number.isSafeInteger(usage.promptTokens) ? usage.promptTokens : 0;
      this.usage.completionTokens += Number.isSafeInteger(usage.completionTokens) ? usage.completionTokens : 0;
      this.usage.totalTokens += Number.isSafeInteger(usage.totalTokens) ? usage.totalTokens : 0;
      if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) {
        this.usage.reportedCost = (this.usage.reportedCost || 0) + usage.cost;
      }
      this.usage.requests++;
      if (updateContext) {
        this.usage.lastPromptTokens = Number.isSafeInteger(usage.promptTokens) && usage.promptTokens >= 0
          ? usage.promptTokens : null;
        this.usage.contextEstimate = Number.isSafeInteger(usage.contextEstimate) ? usage.contextEstimate : 0;
        this.usage.contextLimit = Number.isSafeInteger(usage.contextLimit) ? usage.contextLimit : null;
      }
      await this.persist();
    });
    this.emit();
  }
  toggleSearchGuards() {
    this.ignoreSearchGuards = !this.ignoreSearchGuards;
    if (this.ignoreSearchGuards && this.pendingPermission && !this.pendingPermission.external) this.decideSearchPermission(true);
    this.emit();
  }
  setSkill(id) { this.skillId = id; this.emit(); }
  async loadSkills() {
    try { this.skills = await this.plugin.skills(); this.emit(); }
    catch (error) { new Notice(`Could not load skills: ${error.message}`); }
  }
  async saveArchive() {
    if (!this.messages.length) return;
    this.archive = await this.archives.save(this, this.archive);
    this.dirty = false;
  }
  async trySave() {
    try { await this.saveArchive(); }
    catch (error) { new Notice(`Chat archive not saved: ${error.message}`); }
  }
  async compactHistory() {
    const result = await compactConversation(this.models(), this.summary, this.history,
      { onUsage: usage => this.reportUsage(usage, false),
        onSensitiveContent: rules => this.requestSensitiveContentPermission(rules) });
    this.summary = result.summary;
    this.history = result.history;
    this.dirty = true;
  }
  async clear() {
    await this.ready;
    if (this.busy || this.queue.length || this.storageError) return;
    if (this.dirty) { new Notice("Save the conversation before clearing it."); return; }
    this.history = []; this.messages = []; this.transcript = []; this.summary = ""; this.archive = null; this.results = null;
    this.silencedPiiRules.clear();
    this.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, reportedCost: null, requests: 0,
      contextEstimate: 0, contextLimit: null, lastPromptTokens: null };
    await this.exclusive(() => this.persistQuietly());
    this.emit();
  }
  get idle() { return !this.busy && !this.queue.length && !this.storageError && !this.loading; }
  // Runs a user action while the session is busy: failures become a notice, and state is persisted afterwards.
  async withBusy(failure, action, { persist = true } = {}) {
    this.setBusy(true);
    try { await action(); }
    catch (error) { new Notice(`${failure}: ${error.message}`); }
    finally {
      if (persist) await this.exclusive(() => this.persistQuietly());
      this.setBusy(false);
    }
  }
  async save() {
    if (!this.idle) return;
    await this.withBusy("Chat archive not saved", async () => { await this.saveArchive(); new Notice("Chat archive saved."); });
  }
  async saveCopy() {
    if (!this.idle || !this.messages.length) return;
    await this.withBusy("Chat archive not saved", async () => {
      this.archive = await this.archives.save(this, null);
      this.dirty = false;
      new Notice("New chat archive saved.");
    });
  }
  async exportMarkdown() {
    if (!this.idle || !this.messages.length) return;
    await this.withBusy("Chat export failed", async () => {
      const file = await this.archives.exportMarkdown(this.messages);
      new Notice(`Chat exported to ${file.path}`);
    }, { persist: false });
  }
  restore() {
    if (!this.idle) return;
    if (this.dirty) { new Notice("Save the conversation before restoring another archive."); return; }
    const files = this.archives.list();
    if (!files.length) { new Notice("No chat archives found."); return; }
    new ArchivePicker(this.plugin.app, files, async file => {
      if (!this.idle || this.dirty) return;
      await this.withBusy("Could not restore chat", async () => {
        const data = await this.archives.load(file);
        this.summary = data.summary;
        this.history = data.history;
        this.messages = data.messages;
        this.transcript = data.messages.map(m => ({ role: m.role === "user" ? "user" : "assistant", content: m.content }));
        this.archive = { file: data.file, content: data.content };
        this.dirty = false;
      });
    }).open();
  }
  async search(query) {
    if (this.busy) return;
    query = query.trim();
    if (!query) { new Notice("Enter text to search."); return; }
    await this.withBusy("Text search failed", async () => {
      const results = await searchNotes(this.plugin.app.vault, query, 50, this.plugin.settings.includeBinaryFiles === true);
      this.results = { query, items: results.map(r => ({ file: r.file, path: r.file.path, excerpt: r.excerpt })) };
    }, { persist: false });
  }
  closeResults() { this.results = null; this.emit(); }
  async openResult(file) {
    try { await this.plugin.app.workspace.getLeaf(false).openFile(file); }
    catch (error) { new Notice(`Could not open note: ${error.message}`); }
  }
  async compact() {
    if (!this.idle) return;
    await this.withBusy("Compaction failed", async () => {
      if (this.history.length <= 4) new Notice("Not enough conversation to compact.");
      else { await this.compactHistory(); await this.trySave(); new Notice("Conversation compacted."); }
    });
  }
  async createAttachment(text) {
    return (await createAttachment(this.plugin.app.vault, text, "message")).path;
  }
  // Success means the input is durably queued, not that the provider answered.
  async send(question, attachments = []) {
    if (!Array.isArray(attachments) || attachments.some(path => typeof path !== "string")) {
      throw new Error("Invalid chat attachments.");
    }
    if (typeof question !== "string" || (!question.trim() && !attachments.length)) return false;
    if (question.length > MESSAGE_LIMIT) { new Notice(`Messages are limited to ${MESSAGE_LIMIT} characters.`); return false; }
    const contextMode = attachments.length
      ? (this.contextMode === "active" || this.contextMode === "both" ? "both" : "retrieval")
      : this.contextMode;
    const skill = this.skills.find(s => s.id === this.skillId) || null;
    const file = (contextMode === "active" || contextMode === "both") && this.plugin.app.workspace && this.plugin.app.workspace.getActiveFile();
    const attachedQuestion = attachments.length
      ? `${question}${question.trim() ? "\n\n" : ""}Attached notes: ${attachments.map(path => `[[${path}]]`).join(", ")}`
      : question;
    const job = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, question: attachedQuestion, contextMode, attachments,
      skill: skill ? JSON.parse(JSON.stringify(skill)) : null, activeNotePath: file ? file.path : null,
      toolsEnabled: true, status: "queued", error: "", started: false };
    await this.ready;
    const accepted = await this.exclusive(async () => {
      if (this.storageError || this.loadFailed) return false;
      this.queue.push(job);
      try { await this.persist(); return true; }
      catch (_) { this.queue = this.queue.filter(item => item !== job); return false; }
    });
    this.emit();
    if (accepted) this.processQueue();
    return accepted;
  }
  async retryJob(id) {
    await this.ready;
    await this.exclusive(async () => {
      const job = this.queue.find(item => item.id === id);
      if (!job || job.status !== "failed" || this.storageError) return;
      job.status = "queued"; job.error = "";
      await this.persistQuietly();
    });
    this.emit(); this.processQueue();
  }
  async removeJob(id) {
    await this.ready;
    await this.exclusive(async () => {
      const index = this.queue.findIndex(item => item.id === id && item.status !== "running");
      if (index < 0 || this.storageError) return;
      this.queue.splice(index, 1);
      await this.persistQuietly();
    });
    this.emit(); this.processQueue();
  }
  processQueue() { return processQueue(this); }
}

module.exports = { ChatSession };
