const { Notice } = require("obsidian");
const { ChatArchives, ArchivePicker, StaleArchiveError } = require("./archive");
const { ChatQueueStore } = require("./chat-queue-store");
const { MESSAGE_LIMIT, createAttachment } = require("./chat-attachments");
const { QUESTION_ANSWER_LIMIT } = require("../../shared/constants");
const { compactConversation } = require("../loop/compaction");
const { processQueue } = require("./queue-runner");
const { PRIVACY_NOTICE } = require("./notice-kind");
const { modelChoiceValue, selectModel } = require("../../settings/model-providers");
const { saveSetting } = require("../../settings/save-setting");
const { DEFAULT_PII_RULES } = require("../../policy/pii-rules");
const { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS } = require("../../policy/policy-values");
const { getToolDefinitions } = require("../../tools/tool-catalog");
const { parseSlashSkill } = require("../../vault/skills");
const { usesActiveNote, usesVault, toContextMode } = require("./context-mode");
const { NotePrivacyDefaults } = require("./note-privacy-defaults");
const { displayExternalArgs, displayToolArgs, toolTrace } = require("./tool-display");
const { toolActionsSummary: summarizeToolActions, noteDefaultsSummary: summarizeNoteDefaults,
  chatModelOptions } = require("./session-summaries");
const { abortError } = require("../../models/http");

function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, reportedCost: null, requests: 0,
    contextEstimate: 0, contextLimit: null, lastPromptTokens: null };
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
    this.currentToolNotice = null;
    this.streamingReasoning = "";
    this.streamingContent = "";
    this.pendingQuestion = null;
    this.pendingPermission = null;
    this.pendingSensitiveContent = null;
    this.abortController = null;
    this.noteDefaults = new NotePrivacyDefaults(path => this.fileStamp(path));
    this.notePiiActions = this.noteDefaults.actions;
    this.silencedPiiRules = this.noteDefaults.silenced;
    this.noteAllowStamps = this.noteDefaults.stamps;
    this.unredactedDisclosures = new Map();
    this.sessionToolPolicies = new Map();
    this.requestTraces = new WeakMap();
    this.requestTraceEntries = [];
    this.reasoningTraces = new WeakMap();
    this.fullContextEvents = [];
    this.fullContextGap = false;
    this.fullContextPriorDecisions = [];
    this.bypassAskPolicies = false;
    this.usage = emptyUsage();
    this.skillId = "";
    this.skills = [];
    this.listeners = new Set();
    this.archives = new ChatArchives(plugin.app.vault);
    this.store = new ChatQueueStore(plugin.app.vault, plugin.manifest.id, sessionId);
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
  // Call inside this.exclusive().
  async appendNotice(content, extra = {}) {
    const notice = { role: "notice", content, ...extra };
    this.transcript = [...this.transcript, notice];
    await this.persist();
    return notice;
  }
  finishSensitiveContentPermission(pending, resolved, verb, applied) {
    pending.resolve(resolved);
    this.exclusive(async () => {
      const suffix = applied.length ? " (saved as default for note)" : "";
      const summary = pending.rules.map(rule => `${rule.name} (${rule.count})`).join(", ");
      await this.appendNotice(`Privacy scan ${verb}: ${summary}${suffix}.`, { kind: PRIVACY_NOTICE });
      this.emit();
    }).catch(error => new Notice(`Could not save privacy ${verb === "redacted" ? "redaction" : "approval"} notice: ${error.message}`));
  }
  setBusy(busy) { this.busy = busy; this.emit(); if (!busy) this.processQueue(); }
  state() {
    return {
      queue: this.queue, history: this.history, messages: this.messages, transcript: this.transcript,
      summary: this.summary, dirty: this.dirty, usage: this.usage,
      ...this.noteDefaults.toJSON(),
      sessionToolPolicies: Object.fromEntries(this.sessionToolPolicies),
      archive: this.archive ? { path: this.archive.file.path, content: this.archive.content } : null
    };
  }
  branchState(turnId = null) {
    if (!this.idle || this.processing) {
      throw new Error("Finish or remove queued work before branching.");
    }
    if (!this.messages.length || this.messages.at(-1).role !== "assistant") {
      throw new Error("There is no completed conversation to branch.");
    }
    let end = this.messages.length - 1;
    if (turnId !== null) {
      const matches = this.messages.flatMap((message, index) =>
        message.role === "assistant" && message.turnId === turnId ? [index] : []);
      if (typeof turnId !== "string" || !turnId || matches.length !== 1) {
        throw new Error("The selected completed turn could not be found.");
      }
      end = matches[0];
    }
    const messages = this.messages.slice(0, end + 1).map(message => ({ ...message }));
    const selected = messages.at(-1);
    let transcript;
    if (typeof selected.turnId === "string" && selected.turnId) {
      const matches = this.transcript.flatMap((message, index) =>
        message.role === "assistant" && message.turnId === selected.turnId ? [index] : []);
      if (matches.length !== 1 || this.transcript[matches[0]].content !== selected.content) {
        throw new Error("The selected turn does not match the chat transcript.");
      }
      transcript = this.transcript.slice(0, matches[0] + 1).map(message => ({ ...message }));
    } else {
      transcript = messages.map(message => ({ ...message }));
    }
    return {
      queue: [], messages, transcript,
      history: messages.map(({ role, content }) => ({ role, content })),
      summary: "", dirty: true, archive: null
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
        this.fullContextGap = state.messages.length > 0 || state.queue.length > 0;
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
        this.noteDefaults.restore(state.notePiiActions, state.noteAllowStamps);
        if (state.sessionToolPolicies && typeof state.sessionToolPolicies === "object") {
          for (const [toolName, policy] of Object.entries(state.sessionToolPolicies)) {
            if (TOOL_POLICY_VALUES.includes(policy)) this.sessionToolPolicies.set(toolName, policy);
          }
        }
        if (state.archive) {
          const file = this.plugin.app.vault.getAbstractFileByPath(state.archive.path);
          if (file) this.archive = { file, content: state.archive.content };
          else this.dirty = true;
        }
        let interrupted = false;
        for (const notice of this.transcript) {
          if (notice.toolStatus === "running") {
            notice.toolStatus = "unknown";
            interrupted = true;
          }
        }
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
    const active = usesActiveNote(this.contextMode);
    const vault = usesVault(this.contextMode);
    const nextActive = kind === "active" ? !active : active;
    const nextVault = kind === "retrieval" ? !vault : vault;
    this.setContext(toContextMode(nextActive, nextVault));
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
  // Cancels the running turn and any prompt it is waiting on. The job then fails as "Chat cancelled." and can be retried.
  stop() {
    if (!this.abortController) return;
    this.abortController.abort(abortError("Chat cancelled."));
    this.cancelQuestion();
    this.decideToolPermission(false);
    this.decideSensitiveContentPermission(false);
  }
  cancelQuestion() {
    if (!this.pendingQuestion) return;
    const pending = this.pendingQuestion;
    this.pendingQuestion = null;
    this.emit();
    pending.reject(new Error("Question cancelled; the chat job is paused."));
  }
  async requestToolPermission({ toolName, args } = {}) {
    this.toolActivity = "";
    const argsDisplay = displayToolArgs(args);
    const bypassed = this.bypassAskPolicies;
    const rawDecision = bypassed ? { approved: true, scope: "once" } : await new Promise(resolve => {
      this.pendingPermission = { toolName, ...(argsDisplay && { argsDisplay }), resolve };
      this.emit();
    });
    const approved = typeof rawDecision === "boolean" ? rawDecision : rawDecision?.approved === true;
    const scope = !bypassed && typeof rawDecision === "object" && ["session", "global"].includes(rawDecision.scope)
      ? rawDecision.scope : "once";
    const policy = approved ? "allow" : "deny";
    let savedScope = "once";
    if (scope === "session") {
      this.sessionToolPolicies.set(toolName, policy);
      savedScope = "session";
    } else if (scope === "global") {
      const next = { ...(this.plugin.settings.toolPolicies || {}), [toolName]: policy };
      try {
        await saveSetting(this.plugin, "toolPolicies", next);
        savedScope = "global";
      } catch (error) {
        new Notice(`Tool policy not saved: ${error.message}`, 10000);
      }
    }
    await this.exclusive(async () => {
      const trace = approved ? toolTrace(args) : "";
      const scopeSuffix = savedScope === "session" ? " (session default)" : savedScope === "global" ? " (global default)" : "";
      const content = `Tool ${toolName} ${bypassed ? "automatically approved (Ask-policy bypass)" : approved ? "approved" : "denied"}${scopeSuffix}${trace}.`;
      this.currentToolNotice = await this.appendNotice(content, { toolStatus: approved ? "running" : "denied" });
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
  decideToolPermission(approved, scope = "once") {
    if (!this.pendingPermission || typeof approved !== "boolean") return;
    const pending = this.pendingPermission;
    this.pendingPermission = null;
    this.emit();
    if (pending.external) pending.resolve(approved);
    else pending.resolve({ approved, scope });
  }
  fileStamp(path) {
    const file = this.plugin.app.vault.getAbstractFileByPath(path);
    return file?.stat ? `${file.stat.mtime}:${file.stat.size}` : null;
  }
  pruneStaleNoteDefaults() {
    const changed = this.noteDefaults.pruneStale();
    if (changed) this.emit();
  }
  recordUnredactedDisclosure(paths, providerOrigin) {
    if (!Array.isArray(paths) || !paths.length || !providerOrigin) return;
    let changed = false;
    for (const path of paths) {
      const origins = this.unredactedDisclosures.get(path) || new Set();
      if (!origins.has(providerOrigin)) {
        origins.add(providerOrigin);
        this.unredactedDisclosures.set(path, origins);
        changed = true;
      }
    }
    if (changed) this.emit();
  }
  setNotePiiDefault(rules, action) {
    const applied = [];
    for (const rule of rules || []) {
      for (const path of rule.paths || []) {
        this.noteDefaults.set(path, rule.ruleId, action);
        if (!applied.some(item => item.path === path && item.ruleId === rule.ruleId)) {
          applied.push({ kind: "privacy", action, path, ruleId: rule.ruleId, ruleName: rule.name });
        }
      }
    }
    return applied;
  }
  persistDefaultsQuietly() {
    this.exclusive(() => this.persistQuietly());
  }
  resetNotePiiAction(ruleId, path) {
    this.noteDefaults.reset(path, ruleId);
    this.emit();
    this.persistDefaultsQuietly();
  }
  setNotePiiAction(path, ruleId, action) {
    if (typeof path !== "string" || !path || typeof ruleId !== "string" || !ruleId) return;
    if (!action || action === "ask" || action === "default") {
      this.resetNotePiiAction(ruleId, path);
      return;
    }
    if (!NOTE_PII_ACTIONS.includes(action)) return;
    this.noteDefaults.set(path, ruleId, action);
    this.emit();
    this.persistDefaultsQuietly();
  }
  setAllNotePiiActions(path, action) {
    if (typeof path !== "string" || !path) return;
    if (!action || action === "ask" || action === "default") {
      this.resetNoteDefaultsForPath(path);
      return;
    }
    if (!NOTE_PII_ACTIONS.includes(action)) return;
    const settings = this.plugin.settings;
    const configuredRules = Array.isArray(settings.piiRules) ? settings.piiRules : DEFAULT_PII_RULES;
    const ruleIds = configuredRules.map(rule => rule?.id);
    if (!this.noteDefaults.setAll(path, ruleIds, action)) return;
    this.emit();
    this.persistDefaultsQuietly();
  }
  resetNoteDefaultsForPath(path) {
    if (!this.noteDefaults.resetPath(path)) return;
    this.emit();
    this.persistDefaultsQuietly();
  }
  resetAllNotePiiActions() {
    if (!this.notePiiActions.size && !this.silencedPiiRules.size) return;
    this.noteDefaults.clear();
    this.emit();
    this.persistDefaultsQuietly();
  }
  noteDefaultsSummary() {
    return summarizeNoteDefaults(this);
  }
  setSessionToolPolicy(toolName, policy) {
    if (!getToolDefinitions().some(tool => tool.function.name === toolName)) return;
    if (!policy || policy === "default") {
      this.sessionToolPolicies.delete(toolName);
    } else if (TOOL_POLICY_VALUES.includes(policy)) {
      this.sessionToolPolicies.set(toolName, policy);
    } else {
      return;
    }
    this.emit();
    this.persistDefaultsQuietly();
  }
  resetAllSessionToolPolicies() {
    if (!this.sessionToolPolicies.size) return;
    this.sessionToolPolicies.clear();
    this.emit();
    this.persistDefaultsQuietly();
  }
  toolActionsSummary() {
    return summarizeToolActions(this);
  }
  decideSensitiveContentPermission(approved, rememberDefault = false) {
    if (!this.pendingSensitiveContent || typeof approved !== "boolean") return;
    const pending = this.pendingSensitiveContent;
    this.pendingSensitiveContent = null;
    const applied = rememberDefault && pending.destination === undefined
      ? this.setNotePiiDefault(pending.rules, approved ? "allow" : "block") : [];
    this.emit();
    this.finishSensitiveContentPermission(pending, approved, approved ? "approved" : "denied", applied);
  }
  redactSensitiveContentPermission(rememberDefault = false) {
    const pending = this.pendingSensitiveContent;
    if (!pending || pending.destination !== undefined || pending.rules.some(rule => rule.canRedact === false)) return;
    this.pendingSensitiveContent = null;
    const applied = rememberDefault ? this.setNotePiiDefault(pending.rules, "redact") : [];
    this.emit();
    this.finishSensitiveContentPermission(pending, { action: "redact" }, "redacted", applied);
  }
  async reportSensitiveContentAutoAction({ action, entries }) {
    if (!entries?.length) return;
    const verb = action === "block" ? "blocked" : "redacted";
    const summary = entries.map(item => `${item.ruleName} on ${item.path}`).join(", ");
    await this.exclusive(async () => {
      await this.appendNotice(`Privacy scan ${verb} by note default: ${summary}.`, { kind: PRIVACY_NOTICE });
    });
    this.emit();
  }
  async reportToolPolicyDecision({ toolName, policy, allowed, scope, args }) {
    await this.exclusive(async () => {
      if (policy === "ask" && this.currentToolNotice?.content.startsWith(`Tool ${toolName} `)) return;
      const trace = allowed ? toolTrace(args) : "";
      const policyLabel = scope === "session" ? `session ${policy}` : policy;
      const decision = policy === "ask" ? (allowed ? "approved" : "denied")
        : `${allowed ? "allowed" : "denied"} by ${policyLabel} policy`;
      this.currentToolNotice = await this.appendNotice(`Tool ${toolName} ${decision}${trace}.`,
        { toolStatus: allowed ? "running" : "denied" });
    });
    this.emit();
  }
  async reportToolResult({ status }) {
    await this.exclusive(async () => {
      const notice = this.currentToolNotice;
      this.currentToolNotice = null;
      if (!notice || !this.transcript.includes(notice)) return;
      notice.toolStatus = status;
      await this.persist();
    });
    this.emit();
  }
  async reportLimitWarning(message) {
    if (this.plugin.settings.suppressRequestLimitWarnings === true) return;
    const content = `Request limit: ${message}`;
    let added = false;
    await this.exclusive(async () => {
      if (this.transcript.some(entry => entry.role === "notice" && entry.content === content)) return;
      await this.appendNotice(content);
      added = true;
    });
    if (added) this.emit();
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
  toggleAskBypass() {
    this.bypassAskPolicies = !this.bypassAskPolicies;
    if (this.bypassAskPolicies && this.pendingPermission && !this.pendingPermission.external) this.decideToolPermission(true);
    this.emit();
  }
  setSkill(id) { this.skillId = id; this.emit(); }
  chatModels() {
    return chatModelOptions(this.plugin.settings);
  }
  selectedChatModel() {
    const selection = this.plugin.settings.chatSelection;
    return selection?.providerId && selection?.model !== undefined
      ? modelChoiceValue(selection.providerId, selection.model)
      : "";
  }
  async selectChatModel(value) {
    if (!value) return;
    try {
      await selectModel(this.plugin, "chat", value);
    } catch (error) {
      new Notice(`Model not selected: ${error.message}`, 10000);
    }
    this.emit();
  }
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
    catch (error) {
      new Notice(`Chat archive not saved: ${error.message}` +
        (error instanceof StaleArchiveError ? " Use Sync Chat to Archives to save the chat to a new archive." : ""));
    }
  }
  async compactHistory() {
    const result = await compactConversation(this.models(), this.summary, this.history,
      { onUsage: usage => this.reportUsage(usage, false),
        onSensitiveContent: rules => this.requestSensitiveContentPermission(rules),
        onContextEvent: event => this.fullContextEvents.push({ ...event, phase: "manual-compaction" }) });
    this.summary = result.summary;
    this.history = result.history;
    this.dirty = true;
  }
  async clear() {
    await this.ready;
    if (this.busy || this.queue.length || this.storageError) return;
    if (this.dirty) { new Notice("Save the conversation before clearing it."); return; }
    this.history = []; this.messages = []; this.transcript = []; this.summary = ""; this.archive = null;
    this.requestTraces = new WeakMap();
    this.requestTraceEntries = [];
    this.fullContextEvents = []; this.fullContextGap = false; this.fullContextPriorDecisions = [];
    this.noteDefaults.clear();
    this.unredactedDisclosures.clear();
    this.sessionToolPolicies.clear();
    this.usage = emptyUsage();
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
  // Sync: overwrite the linked archive. If it was moved, deleted or edited elsewhere, that file is left as it is and
  // the chat is saved to a new archive, which it syncs to from then on.
  async save() {
    if (!this.idle) return;
    await this.withBusy("Chat archive not saved", async () => {
      try {
        await this.saveArchive();
        new Notice("Chat archive saved.");
      } catch (error) {
        if (!(error instanceof StaleArchiveError) || !this.messages.length) throw error;
        this.archive = await this.archives.save(this, null);
        this.dirty = false;
        new Notice(`${error.message} The chat was saved to a new archive instead, ${this.archive.file.path}, and syncs to it from now on.`);
      }
    });
  }
  // Snapshot: a new archive file that is never updated again. The chat stays linked to its own archive and keeps
  // its unsaved state.
  async saveCopy() {
    if (!this.idle || !this.messages.length) return;
    await this.withBusy("Snapshot not saved", async () => {
      const snapshot = await this.archives.save(this, null);
      new Notice(`Snapshot saved to ${snapshot.file.path}.`);
    }, { persist: false });
  }
  async exportMarkdown() {
    if (!this.idle || !this.messages.length) return;
    await this.withBusy("Chat export failed", async () => {
      const includeToolCalls = this.plugin.settings.includeToolCallsInExport !== false;
      const file = await this.archives.exportMarkdown(this.messages, {
        includeToolCalls,
        transcript: this.transcript
      });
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
        this.transcript = data.messages.map(m => ({ ...m }));
        this.requestTraces = new WeakMap();
        this.requestTraceEntries = [];
        this.reasoningTraces = new WeakMap();
        this.fullContextEvents = [];
        this.fullContextGap = data.messages.length > 0;
        this.fullContextPriorDecisions = [];
        this.archive = { file: data.file, content: data.content };
        this.dirty = false;
      });
    }).open();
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
    const slash = parseSlashSkill(question, this.skills);
    const skill = slash ? slash.skill : (this.skills.find(s => s.id === this.skillId) || null);
    let contextMode = attachments.length
      ? (usesActiveNote(this.contextMode) ? "both" : "retrieval")
      : this.contextMode;
    if (slash) {
      if (skill.context === "active" && !usesActiveNote(contextMode)) {
        contextMode = contextMode === "retrieval" ? "both" : "active";
      } else if (skill.context === "retrieval" && !usesVault(contextMode)) {
        contextMode = contextMode === "active" ? "both" : "retrieval";
      }
    }
    const file = usesActiveNote(contextMode) && this.plugin.app.workspace && this.plugin.app.workspace.getActiveFile();
    const promptText = slash
      ? (slash.rest || (file ? `Apply the "${skill.name}" skill to [[${file.path}]].` : `Apply the "${skill.name}" skill.`))
      : question;
    const attachedQuestion = attachments.length
      ? `${promptText}${promptText.trim() ? "\n\n" : ""}Attached notes: ${attachments.map(path => `[[${path}]]`).join(", ")}`
      : promptText;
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
