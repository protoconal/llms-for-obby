const { Notice } = require("obsidian");
const { ChatArchives, ArchivePicker } = require("./archive");
const { searchNotes } = require("../vault/search");
const { ChatQueueStore } = require("./chat-queue-store");
const { MESSAGE_LIMIT, createAttachment } = require("./chat-attachments");
const { QUESTION_ANSWER_LIMIT } = require("../constants");
const { compactConversation } = require("./compaction");
const { processQueue } = require("./queue-runner");
const { applyModelSelection } = require("../settings/model-providers");
const { DEFAULT_PII_RULES, TOOL_POLICY_VALUES, getToolPolicy } = require("../policy/tool-policy");
const { getToolDefinitions } = require("../tools/tools");
const { parseSlashSkill } = require("../vault/skills");

const EXTERNAL_ARGS_BYTE_LIMIT = 8192;

function displayExternalArgs(args) {
  try {
    const json = JSON.stringify(args);
    return typeof json === "string" && new TextEncoder().encode(json).length <= EXTERNAL_ARGS_BYTE_LIMIT ? json : null;
  } catch (_) {
    return null;
  }
}

function displayToolArgs(args) {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return `Query: ${args.length > 500 ? args.slice(0, 500) + "…" : args}`;
  if (typeof args === "object" && !Array.isArray(args) && typeof args.path === "string") {
    if (typeof args.recursive === "boolean") {
      const folder = args.path || "/";
      return args.recursive ? `Folder: ${folder} (recursive)` : `Folder: ${folder}`;
    }
    return args.offset > 0 ? `File: ${args.path} (offset ${args.offset})` : `File: ${args.path}`;
  }
  return displayExternalArgs(args) || "";
}

function toolTrace(args) {
  const display = displayToolArgs(args);
  if (!display) return "";
  const singleLine = display.replace(/\s+/g, " ").trim();
  const bounded = singleLine.length > 120 ? singleLine.slice(0, 119) + "…" : singleLine;
  return ` (${bounded})`;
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
    this.streamingReasoning = "";
    this.streamingContent = "";
    this.pendingQuestion = null;
    this.pendingPermission = null;
    this.pendingSensitiveContent = null;
    this.silencedPiiRules = new Map();
    this.notePiiActions = new Map();
    this.noteAllowStamps = new Map();
    this.unredactedDisclosures = new Map();
    this.sessionToolPolicies = new Map();
    this.requestTraces = new WeakMap();
    this.reasoningTraces = new WeakMap();
    this.noticeActions = new WeakMap();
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
      notePiiActions: Object.fromEntries([...this.notePiiActions].map(([path, actions]) => [path, Object.fromEntries(actions)])),
      noteAllowStamps: Object.fromEntries(this.noteAllowStamps),
      sessionToolPolicies: Object.fromEntries(this.sessionToolPolicies),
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
        if (state.notePiiActions && typeof state.notePiiActions === "object") {
          for (const [path, rules] of Object.entries(state.notePiiActions)) {
            const actions = new Map();
            for (const [ruleId, action] of Object.entries(rules || {})) {
              if (!["allow", "redact", "block"].includes(action)) continue;
              actions.set(ruleId, action);
              if (action === "allow") {
                const silenced = this.silencedPiiRules.get(path) || new Set();
                silenced.add(ruleId);
                this.silencedPiiRules.set(path, silenced);
              }
            }
            if (actions.size) this.notePiiActions.set(path, actions);
          }
        }
        if (state.noteAllowStamps && typeof state.noteAllowStamps === "object") {
          for (const [path, stamp] of Object.entries(state.noteAllowStamps)) {
            if (typeof stamp === "string") this.noteAllowStamps.set(path, stamp);
          }
        }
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
  async requestSearchPermission({ toolName, args } = {}) {
    this.toolActivity = "";
    const argsDisplay = displayToolArgs(args);
    const bypassed = this.ignoreSearchGuards;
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
    } else if (scope === "global" && this.plugin?.settings) {
      const previous = this.plugin.settings.toolPolicies;
      this.plugin.settings.toolPolicies = { ...(previous || {}), [toolName]: policy };
      try {
        await this.plugin.saveSettings();
        savedScope = "global";
      } catch (error) {
        this.plugin.settings.toolPolicies = previous;
        new Notice(`Tool policy not saved: ${error.message}`, 10000);
      }
    }
    await this.exclusive(async () => {
      const trace = approved ? toolTrace(args) : "";
      const scopeSuffix = savedScope === "session" ? " (session default)" : savedScope === "global" ? " (global default)" : "";
      const notice = {
        role: "notice",
        content: `Tool ${toolName} ${bypassed ? "automatically approved (Ask-policy bypass)" : approved ? "approved" : "denied"}${scopeSuffix}${trace}.`
      };
      if (savedScope !== "once") {
        this.noticeActions.set(notice, [{ kind: "tool", scope: savedScope, toolName, policy }]);
      }
      this.transcript = [...this.transcript, notice];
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
  decideSearchPermission(approved, scope = "once") {
    if (!this.pendingPermission || typeof approved !== "boolean") return;
    const pending = this.pendingPermission;
    this.pendingPermission = null;
    this.emit();
    if (pending.external) pending.resolve(approved);
    else pending.resolve({ approved, scope });
  }
  fileStamp(path) {
    const file = this.plugin?.app?.vault?.getAbstractFileByPath?.(path);
    return file?.stat ? `${file.stat.mtime}:${file.stat.size}` : null;
  }
  pruneStaleNoteDefaults() {
    let changed = false;
    for (const [path, stamp] of [...this.noteAllowStamps]) {
      if (this.fileStamp(path) === stamp) continue;
      this.noteAllowStamps.delete(path);
      const actions = this.notePiiActions.get(path);
      if (actions) {
        for (const [ruleId, action] of [...actions]) {
          if (action === "allow") actions.delete(ruleId);
        }
        if (!actions.size) this.notePiiActions.delete(path);
      }
      if (this.silencedPiiRules.delete(path)) changed = true;
      else changed = true;
    }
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
        const actions = this.notePiiActions.get(path) || new Map();
        actions.set(rule.ruleId, action);
        this.notePiiActions.set(path, actions);
        if (action === "allow") {
          const silenced = this.silencedPiiRules.get(path) || new Set();
          silenced.add(rule.ruleId);
          this.silencedPiiRules.set(path, silenced);
          const stamp = this.fileStamp(path);
          if (stamp !== null) this.noteAllowStamps.set(path, stamp);
        } else {
          const silenced = this.silencedPiiRules.get(path);
          if (silenced) {
            silenced.delete(rule.ruleId);
            if (!silenced.size) {
              this.silencedPiiRules.delete(path);
              this.noteAllowStamps.delete(path);
            }
          }
        }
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
    const actions = this.notePiiActions.get(path);
    if (actions) {
      actions.delete(ruleId);
      if (!actions.size) this.notePiiActions.delete(path);
    }
    const silenced = this.silencedPiiRules.get(path);
    if (silenced) {
      silenced.delete(ruleId);
      if (!silenced.size) {
        this.silencedPiiRules.delete(path);
        this.noteAllowStamps.delete(path);
      }
    }
    this.emit();
    this.persistDefaultsQuietly();
  }
  setNotePiiAction(path, ruleId, action) {
    if (typeof path !== "string" || !path || typeof ruleId !== "string" || !ruleId) return;
    if (!action || action === "ask" || action === "default") {
      this.resetNotePiiAction(ruleId, path);
      return;
    }
    if (!["allow", "redact", "block"].includes(action)) return;
    const actions = this.notePiiActions.get(path) || new Map();
    actions.set(ruleId, action);
    this.notePiiActions.set(path, actions);
    if (action === "allow") {
      const silenced = this.silencedPiiRules.get(path) || new Set();
      silenced.add(ruleId);
      this.silencedPiiRules.set(path, silenced);
      const stamp = this.fileStamp(path);
      if (stamp !== null) this.noteAllowStamps.set(path, stamp);
    } else {
      const silenced = this.silencedPiiRules.get(path);
      if (silenced) {
        silenced.delete(ruleId);
        if (!silenced.size) {
          this.silencedPiiRules.delete(path);
          this.noteAllowStamps.delete(path);
        }
      }
    }
    this.emit();
    this.persistDefaultsQuietly();
  }
  setAllNotePiiActions(path, action) {
    if (typeof path !== "string" || !path) return;
    if (!action || action === "ask" || action === "default") {
      this.resetNoteDefaultsForPath(path);
      return;
    }
    if (!["allow", "redact", "block"].includes(action)) return;
    const settings = this.plugin?.settings || {};
    const configuredRules = Array.isArray(settings.piiRules) ? settings.piiRules : DEFAULT_PII_RULES;
    const actions = this.notePiiActions.get(path) || new Map();
    for (const rule of configuredRules) {
      if (typeof rule?.id !== "string" || !rule.id) continue;
      actions.set(rule.id, action);
    }
    if (!actions.size) return;
    this.notePiiActions.set(path, actions);
    if (action === "allow") {
      this.silencedPiiRules.set(path, new Set(actions.keys()));
      const stamp = this.fileStamp(path);
      if (stamp !== null) this.noteAllowStamps.set(path, stamp);
    } else {
      this.silencedPiiRules.delete(path);
      this.noteAllowStamps.delete(path);
    }
    this.emit();
    this.persistDefaultsQuietly();
  }
  resetNoteDefaultsForPath(path) {
    if (!this.notePiiActions.has(path) && !this.silencedPiiRules.has(path)) return;
    this.notePiiActions.delete(path);
    this.silencedPiiRules.delete(path);
    this.noteAllowStamps.delete(path);
    this.emit();
    this.persistDefaultsQuietly();
  }
  resetAllNotePiiActions() {
    if (!this.notePiiActions.size && !this.silencedPiiRules.size) return;
    this.notePiiActions.clear();
    this.silencedPiiRules.clear();
    this.noteAllowStamps.clear();
    this.emit();
    this.persistDefaultsQuietly();
  }
  noteDefaultsSummary() {
    const settings = this.plugin?.settings || {};
    const configuredRules = Array.isArray(settings.piiRules) ? settings.piiRules : DEFAULT_PII_RULES;
    const ruleNames = new Map(configuredRules.map(rule => [rule.id, rule.name]));
    const byPath = new Map();
    const addEntry = (path, ruleId, action) => {
      let group = byPath.get(path);
      if (!group) {
        group = {
          path,
          unredactedOrigins: [...(this.unredactedDisclosures.get(path) || [])],
          rules: []
        };
        byPath.set(path, group);
      }
      if (!group.rules.some(item => item.ruleId === ruleId)) {
        group.rules.push({
          ruleId,
          ruleName: ruleNames.get(ruleId) || ruleId,
          action
        });
      }
    };
    for (const [path, actions] of this.notePiiActions || []) {
      for (const [ruleId, action] of actions) addEntry(path, ruleId, action);
    }
    for (const [path, rules] of this.silencedPiiRules || []) {
      for (const ruleId of rules) addEntry(path, ruleId, "allow");
    }
    const notes = [...byPath.values()];
    const counts = { allow: 0, redact: 0, block: 0 };
    let ruleCount = 0;
    for (const note of notes) {
      for (const rule of note.rules) {
        ruleCount++;
        if (rule.action in counts) counts[rule.action]++;
      }
    }
    const activeNotePath = this.plugin?.app?.workspace?.getActiveFile?.()?.path || "";
    const vaultFiles = typeof this.plugin?.app?.vault?.getMarkdownFiles === "function"
      ? this.plugin.app.vault.getMarkdownFiles().map(file => file.path).sort((a, b) => a.localeCompare(b))
      : [];
    const availableNotes = [...new Set([
      ...(activeNotePath ? [activeNotePath] : []),
      ...notes.map(note => note.path),
      ...vaultFiles
    ])];
    const availableRules = configuredRules
      .filter(rule => typeof rule?.id === "string" && rule.id)
      .map(rule => ({ id: rule.id, name: rule.name || rule.id }));
    return {
      piiScanEnabled: settings.piiScanEnabled === true,
      noteCount: notes.length,
      ruleCount,
      counts,
      notes,
      activeNotePath,
      availableNotes,
      availableRules
    };
  }
  async resetToolPolicy(toolName, scope) {
    if (scope === "session") {
      this.sessionToolPolicies.delete(toolName);
      this.emit();
      this.persistDefaultsQuietly();
      return;
    }
    if (scope === "global" && this.plugin?.settings) {
      const previous = this.plugin.settings.toolPolicies;
      this.plugin.settings.toolPolicies = { ...(previous || {}), [toolName]: "ask" };
      try { await this.plugin.saveSettings(); }
      catch (error) {
        this.plugin.settings.toolPolicies = previous;
        new Notice(`Tool policy not reset: ${error.message}`, 10000);
      }
      this.emit();
    }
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
    const settings = this.plugin?.settings || {};
    const defaultToolPolicy = TOOL_POLICY_VALUES.includes(settings.defaultToolPolicy)
      ? settings.defaultToolPolicy : "ask";
    const builtinTools = getToolDefinitions().map(tool => {
      const name = tool.function.name;
      const globalPolicy = getToolPolicy(settings, name);
      const rawSession = this.sessionToolPolicies.get(name);
      const sessionPolicy = TOOL_POLICY_VALUES.includes(rawSession) ? rawSession : null;
      const effectivePolicy = sessionPolicy || globalPolicy;
      const bypassed = this.ignoreSearchGuards && effectivePolicy === "ask";
      return {
        name,
        description: tool.function.description || "",
        globalPolicy,
        sessionPolicy,
        effectivePolicy,
        bypassed,
        effectiveAction: bypassed ? "allow" : effectivePolicy
      };
    });
    const externalTools = [];
    const servers = Array.isArray(settings.mcpServers) ? settings.mcpServers : [];
    for (const server of servers) {
      if (!server || typeof server.id !== "string" || !Array.isArray(server.toolSettings)) continue;
      const status = this.plugin?.mcpConnections?.state?.(server.id)?.status || "disconnected";
      for (const tool of server.toolSettings) {
        if (!tool || tool.enabled !== true || typeof tool.name !== "string") continue;
        externalTools.push({
          id: `mcp:${server.id}:${tool.name}`,
          source: "mcp",
          provider: server.name || server.id,
          name: tool.name,
          description: "",
          policy: TOOL_POLICY_VALUES.includes(tool.policy) ? tool.policy : "ask",
          status
        });
      }
    }
    const subpluginEntries = typeof this.plugin?.subpluginToolEntries === "function"
      ? this.plugin.subpluginToolEntries() : [];
    for (const tool of subpluginEntries) {
      const fullName = tool?.definition?.function?.name;
      const configured = fullName ? settings.subpluginTools?.[fullName] : null;
      if (configured?.enabled !== true) continue;
      externalTools.push({
        id: `subplugin:${fullName}`,
        source: "subplugin",
        provider: tool.subplugin?.providerName || "Subplugin",
        name: tool.subplugin?.toolName || fullName,
        description: tool.definition?.function?.description || "",
        policy: TOOL_POLICY_VALUES.includes(configured.policy) ? configured.policy : "ask",
        status: "connected"
      });
    }
    return {
      defaultToolPolicy,
      ignoreSearchGuards: this.ignoreSearchGuards,
      piiScanEnabled: settings.piiScanEnabled === true,
      overrideCount: builtinTools.filter(tool => tool.sessionPolicy !== null).length,
      builtinTools,
      externalTools
    };
  }
  activeNoticeActions(message) {
    const actions = this.noticeActions.get(message);
    if (!actions?.length) return [];
    return actions.filter(item => {
      if (item.kind === "privacy") {
        if (this.notePiiActions.get(item.path)?.get(item.ruleId) === item.action) return true;
        return item.action === "allow" && this.silencedPiiRules.get(item.path)?.has(item.ruleId) === true;
      }
      if (item.kind === "tool") {
        if (item.scope === "session") return this.sessionToolPolicies.get(item.toolName) === item.policy;
        if (item.scope === "global") return this.plugin?.settings?.toolPolicies?.[item.toolName] === item.policy;
      }
      return false;
    });
  }
  decideSensitiveContentPermission(approved, rememberDefault = false) {
    if (!this.pendingSensitiveContent || typeof approved !== "boolean") return;
    const pending = this.pendingSensitiveContent;
    this.pendingSensitiveContent = null;
    const applied = rememberDefault && pending.destination === undefined
      ? this.setNotePiiDefault(pending.rules, approved ? "allow" : "block") : [];
    this.emit();
    pending.resolve(approved);
    this.exclusive(async () => {
      const suffix = applied.length ? " (saved as default for note)" : "";
      const notice = {
        role: "notice",
        content: `Privacy scan ${approved ? "approved" : "denied"}: ${pending.rules.map(rule => `${rule.name} (${rule.count})`).join(", ")}${suffix}.`
      };
      if (applied.length) this.noticeActions.set(notice, applied);
      this.transcript = [...this.transcript, notice];
      await this.persist();
      this.emit();
    }).catch(error => new Notice(`Could not save privacy approval notice: ${error.message}`));
  }
  redactSensitiveContentPermission(rememberDefault = false) {
    const pending = this.pendingSensitiveContent;
    if (!pending || pending.destination !== undefined) return;
    this.pendingSensitiveContent = null;
    const applied = rememberDefault ? this.setNotePiiDefault(pending.rules, "redact") : [];
    this.emit();
    pending.resolve({ action: "redact" });
    this.exclusive(async () => {
      const suffix = applied.length ? " (saved as default for note)" : "";
      const notice = {
        role: "notice",
        content: `Privacy scan redacted: ${pending.rules.map(rule => `${rule.name} (${rule.count})`).join(", ")}${suffix}.`
      };
      if (applied.length) this.noticeActions.set(notice, applied);
      this.transcript = [...this.transcript, notice];
      await this.persist();
      this.emit();
    }).catch(error => new Notice(`Could not save privacy redaction notice: ${error.message}`));
  }
  async reportSensitiveContentAutoAction({ action, entries }) {
    if (!entries?.length) return;
    const verb = action === "block" ? "blocked" : "redacted";
    const summary = entries.map(item => `${item.ruleName} on ${item.path}`).join(", ");
    await this.exclusive(async () => {
      const notice = {
        role: "notice",
        content: `Privacy scan ${verb} by note default: ${summary}.`
      };
      this.noticeActions.set(notice, entries.map(item => ({ kind: "privacy", ...item })));
      this.transcript = [...this.transcript, notice];
      await this.persist();
    });
    this.emit();
  }
  silenceSensitiveRule(ruleId, path) {
    const pending = this.pendingSensitiveContent;
    if (!pending || pending.destination !== undefined ||
        !pending.rules.some(rule => rule.ruleId === ruleId && rule.paths?.includes(path))) return;
    const rules = this.silencedPiiRules.get(path) || new Set();
    rules.add(ruleId);
    this.silencedPiiRules.set(path, rules);
    const actions = this.notePiiActions.get(path) || new Map();
    actions.set(ruleId, "allow");
    this.notePiiActions.set(path, actions);
    const stamp = this.fileStamp(path);
    if (stamp !== null) this.noteAllowStamps.set(path, stamp);
    this.pendingSensitiveContent = null;
    this.emit();
    pending.resolve({ action: "silence", ruleId, path });
  }
  unsilenceSensitiveRule(ruleId, path) {
    this.resetNotePiiAction(ruleId, path);
  }
  async reportToolPolicyDecision({ toolName, policy, allowed, scope, args }) {
    await this.exclusive(async () => {
      const trace = allowed ? toolTrace(args) : "";
      const policyLabel = scope === "session" ? `session ${policy}` : policy;
      const notice = {
        role: "notice",
        content: `Tool ${toolName} ${allowed ? "allowed" : "denied"} by ${policyLabel} policy${trace}.`
      };
      if (!toolName.includes(": ") && (policy === "allow" || policy === "deny")) {
        this.noticeActions.set(notice, [{
          kind: "tool", scope: scope === "session" ? "session" : "global", toolName, policy
        }]);
      }
      this.transcript = [...this.transcript, notice];
      await this.persist();
    });
    this.emit();
  }
  async reportLimitWarning(message) {
    if (this.plugin?.settings?.suppressRequestLimitWarnings === true) return;
    const content = `Request limit: ${message}`;
    let added = false;
    await this.exclusive(async () => {
      if (this.transcript.some(entry => entry.role === "notice" && entry.content === content)) return;
      this.transcript = [...this.transcript, { role: "notice", content }];
      await this.persist();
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
  toggleSearchGuards() {
    this.ignoreSearchGuards = !this.ignoreSearchGuards;
    if (this.ignoreSearchGuards && this.pendingPermission && !this.pendingPermission.external) this.decideSearchPermission(true);
    this.emit();
  }
  setSkill(id) { this.skillId = id; this.emit(); }
  chatModels() {
    const settings = this.plugin?.settings;
    const providers = Array.isArray(settings?.modelProviders) ? settings.modelProviders : [];
    const withChat = providers.filter(provider => Array.isArray(provider.chatModels) && provider.chatModels.length);
    const multipleProviders = withChat.length > 1;
    const options = [];
    for (const provider of withChat) {
      for (const model of provider.chatModels) {
        options.push({
          value: JSON.stringify([provider.id, model]),
          label: multipleProviders ? `${provider.name}: ${model}` : model,
          title: `${provider.name}: ${model}`
        });
      }
    }
    if (!options.length && settings?.chatModel) {
      options.push({ value: "", label: settings.chatModel, title: settings.chatModel });
    }
    return options;
  }
  selectedChatModel() {
    const selection = this.plugin?.settings?.chatSelection;
    return selection?.providerId && selection?.model !== undefined
      ? JSON.stringify([selection.providerId, selection.model])
      : "";
  }
  async selectChatModel(value) {
    const settings = this.plugin?.settings;
    if (!settings || !value) return;
    const previous = { ...settings };
    try {
      const [providerId, model] = JSON.parse(value);
      settings.chatSelection = { providerId, model };
      applyModelSelection(settings, "chat");
      await this.plugin.saveSettings();
    } catch (error) {
      Object.assign(settings, previous);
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
    this.notePiiActions.clear();
    this.noteAllowStamps.clear();
    this.unredactedDisclosures.clear();
    this.sessionToolPolicies.clear();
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
      const includeToolCalls = this.plugin?.settings?.includeToolCallsInExport !== false;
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
    const slash = parseSlashSkill(question, this.skills);
    const skill = slash ? slash.skill : (this.skills.find(s => s.id === this.skillId) || null);
    let contextMode = attachments.length
      ? (this.contextMode === "active" || this.contextMode === "both" ? "both" : "retrieval")
      : this.contextMode;
    if (slash) {
      if (skill.context === "active" && contextMode !== "active" && contextMode !== "both") {
        contextMode = contextMode === "retrieval" ? "both" : "active";
      } else if (skill.context === "retrieval" && contextMode !== "retrieval" && contextMode !== "both") {
        contextMode = contextMode === "active" ? "both" : "retrieval";
      }
    }
    const file = (contextMode === "active" || contextMode === "both") && this.plugin.app.workspace && this.plugin.app.workspace.getActiveFile();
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
