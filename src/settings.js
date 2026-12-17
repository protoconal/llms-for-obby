const { PluginSettingTab, Setting, Notice } = require("obsidian");
const { ModelClient, getToolDefinitions } = require("./models");
const { ALL_VAULT_CONTENT, DEFAULT_PII_RULES, exportPiiRules, getToolPolicy, importPiiRules, validatePiiRules } = require("./tool-policy");
const { mount, unmount } = require("svelte");
const StoragePanel = require("./StoragePanel.svelte").default;

const TOOL_NAMES = getToolDefinitions().map(tool => tool.function.name);
const DEFAULTS = {
  chatProvider: "ollama",
  chatUrl: "http://127.0.0.1:11434",
  chatModel: "llama3.2",
  chatKey: "",
  chatMaxTokens: 0,
  chatContextTokens: 0,
  maxToolCalls: 5,
  bypassToolCallLimit: false,
  toolPolicies: Object.fromEntries(TOOL_NAMES.map(name => [name, "ask"])),
  piiScanEnabled: true,
  piiRules: DEFAULT_PII_RULES.map(rule => ({ ...rule, targets: [...rule.targets] })),
  embeddingProvider: "ollama",
  embeddingUrl: "http://127.0.0.1:11434",
  embeddingModel: "nomic-embed-text",
  embeddingKey: "",
  chromaUrl: "http://127.0.0.1:8000",
  chromaTenant: "default_tenant",
  chromaDatabase: "default_database",
  collection: "obsidian-notes",
  vectorStore: "local",
  useRetrieval: true,
  autoIndexHours: 1,
  fullReindexDays: 7
};

const TABS = [
  ["chat", "Chat"],
  ["embeddings", "Embeddings"],
  ["storage", "Storage"],
  ["indexing", "Indexing"],
  ["policy", "Policy"],
  ["privacy", "Privacy"]
];

class LLMSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.tab = "chat";
  }
  display() {
    const { containerEl: el } = this;
    this.hide();
    el.empty();
    el.addClass("llms-settings");
    el.createEl("h2", { text: "LLMs for Obsidian" });
    el.createDiv({ cls: "llms-notice", text: "API keys are stored unencrypted in plugin data. Remote endpoints receive your prompts and any retrieved vault excerpts." });
    const nav = el.createDiv({ cls: "llms-tabs", attr: { role: "tablist" } });
    const body = el.createDiv({ cls: "llms-tab-body" });
    for (const [id, label] of TABS) {
      const button = nav.createEl("button", { text: label, cls: "llms-tab" + (id === this.tab ? " is-active" : ""), attr: { role: "tab" } });
      button.onclick = () => { this.tab = id; this.display(); };
    }
    this[this.tab + "Tab"](body);
  }
  text(el, name, description, key, password = false) {
    const { plugin } = this;
    new Setting(el).setName(name).setDesc(description).addText(t => {
      t.setValue(plugin.settings[key]).onChange(async value => { plugin.settings[key] = value.trim(); await plugin.saveSettings(); });
      if (password) t.inputEl.type = "password";
    });
  }
  number(el, name, description, key, integer = false) {
    const { plugin } = this;
    new Setting(el).setName(name).setDesc(description).addText(t => t.setValue(String(plugin.settings[key])).onChange(async value => {
      const n = Number(value);
      plugin.settings[key] = Number.isFinite(n) && n > 0 ? (integer ? Math.floor(n) : n) : 0;
      await plugin.saveSettings();
    }));
  }
  provider(el, name, key) {
    const { plugin } = this;
    new Setting(el).setName(name).addDropdown(d => d
      .addOption("ollama", "Ollama").addOption("openai", "OpenAI-compatible")
      .setValue(plugin.settings[key]).onChange(async value => { plugin.settings[key] = value; await plugin.saveSettings(); }));
  }
  testConnection(el, kind) {
    const label = kind === "chat" ? "Chat" : "Embedding";
    const setting = new Setting(el).setName(`Test ${label.toLowerCase()} API`)
      .setDesc("Sends a short sample, not vault content. Remote providers may charge for this request.");
    setting.addButton(b => b.setButtonText("Test connection").onClick(async () => {
      b.setDisabled(true).setButtonText("Testing...");
      setting.setDesc("Testing...");
      try {
        const settings = { ...this.plugin.settings, chatMaxTokens: 16 };
        const models = new ModelClient(settings);
        let result;
        if (kind === "chat") {
          await models.chat([{ role: "user", content: "Reply with the word OK." }], {
            onSensitiveContent: rules => typeof this.plugin.confirmSensitiveContent === "function"
              ? this.plugin.confirmSensitiveContent(rules) : false
          });
          result = "Chat API test succeeded.";
        } else {
          const [document] = await models.embed(["This is a connection test."]);
          const [query] = await models.embed(["connection test"], "query");
          if (document.length !== query.length) throw new Error("Document and query embedding dimensions differ.");
          result = `Embedding API test succeeded: ${document.length} dimensions (document and query).`;
        }
        setting.setDesc(result);
        new Notice(result);
      } catch (error) {
        const message = `${label} API test failed: ${error.message}`;
        setting.setDesc(message);
        new Notice(message, 10000);
      } finally {
        b.setDisabled(false).setButtonText("Test connection");
      }
    }));
  }
  chatTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Connection").setHeading();
    new Setting(el).setName("OpenRouter preset").setDesc("Sets the chat provider and URL; enter your model and API key below.")
      .addButton(b => b.setButtonText("Use OpenRouter").onClick(async () => {
        plugin.settings.chatProvider = "openai";
        plugin.settings.chatUrl = "https://openrouter.ai/api/v1";
        await plugin.saveSettings();
        this.display();
      }));
    this.provider(el, "Chat provider", "chatProvider");
    this.text(el, "Base URL", "Ollama root or OpenAI-compatible API base, including /v1.", "chatUrl");
    this.text(el, "Model", "Model name as understood by the endpoint.", "chatModel");
    this.text(el, "API key", "Optional bearer token.", "chatKey", true);
    this.testConnection(el, "chat");
    new Setting(el).setName("Behavior").setHeading();
    this.number(el, "Max reply tokens", "Caps chat reply length; 0 leaves it to the provider.", "chatMaxTokens", true);
    this.number(el, "Chat context tokens", "Context window for compaction; 0 uses published metadata when available. Set this to the actual configured window for Ollama or other providers without metadata.", "chatContextTokens", true);
    this.number(el, "Max tool calls", "Maximum tool calls allowed per chat message; 0 uses the default of 5.", "maxToolCalls", true);
    new Setting(el).setName("Bypass tool call limit")
      .setDesc("When enabled, the Max tool calls limit is ignored. This can allow unbounded provider tool loops.")
      .addToggle(t => t.setValue(plugin.settings.bypassToolCallLimit).onChange(async value => {
        plugin.settings.bypassToolCallLimit = value;
        await plugin.saveSettings();
      }));
    new Setting(el).setName("Enable scheduled indexing").setDesc("Allow scheduled indexing after a manual index. Chat context is controlled by its toggles.")
      .addToggle(t => t.setValue(plugin.settings.useRetrieval).onChange(async value => {
        plugin.settings.useRetrieval = value; await plugin.saveSettings();
      }));
  }
  embeddingsTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Embedding connection").setHeading();
    new Setting(el).setName("OpenRouter preset").setDesc("Sets the embedding provider and URL; enter your model and API key below.")
      .addButton(b => b.setButtonText("Use OpenRouter").onClick(async () => {
        plugin.settings.embeddingProvider = "openai";
        plugin.settings.embeddingUrl = "https://openrouter.ai/api/v1";
        await plugin.saveSettings();
        this.display();
      }));
    this.provider(el, "Embedding provider", "embeddingProvider");
    this.text(el, "Base URL", "Ollama root or OpenAI-compatible API base, including /v1.", "embeddingUrl");
    this.text(el, "Model", "Use the same model for indexing and searching.", "embeddingModel");
    this.text(el, "API key", "Optional bearer token.", "embeddingKey", true);
    this.testConnection(el, "embeddings");
  }
  storageTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Vector store").setHeading();
    new Setting(el).setName("Backend").setDesc("The built-in index needs no setup. The others are optional.")
      .addDropdown(d => d.addOption("local", "Built-in (no setup)").addOption("chroma", "ChromaDB server").addOption("sqlite", "SQLite + sqlite-vec (advanced)")
        .setValue(plugin.settings.vectorStore).onChange(async value => { plugin.settings.vectorStore = value; await plugin.saveSettings(); plugin.startSqliteServer(); this.display(); }));
    this.text(el, "Collection", "Use a separate collection for each vault and embedding model.", "collection");
    if (plugin.settings.vectorStore === "chroma") {
      this.text(el, "ChromaDB URL", "ChromaDB v2 server URL.", "chromaUrl");
      this.text(el, "ChromaDB tenant", "Existing tenant name.", "chromaTenant");
      this.text(el, "ChromaDB database", "Existing database name.", "chromaDatabase");
    } else if (plugin.settings.vectorStore === "sqlite") {
      el.createDiv({ cls: "llms-notice", text: "SQLite requires desktop, a separately installed SQLite CLI and the sqlite-vec extension. See the README. The plugin runs one background sqlite3 process per database, started on first use." });
    }
    if (plugin.settings.vectorStore === "sqlite" || plugin.sqliteServers().length) this.sqliteServerSetting(el);
    this.panel = el.createDiv();
    this.component = mount(StoragePanel, { target: this.panel, props: { load: () => plugin.storageStats(), reset: () => plugin.resetCollection() } });
  }
  sqliteServerSetting(el) {
    const { plugin } = this;
    const setting = new Setting(el).setName("SQLite background server");
    const describe = () => {
      const servers = plugin.sqliteServers();
      setting.setDesc(servers.length
        ? servers.map(s => `Running (pid ${s.pid}, ${s.requests} requests since ${new Date(s.startedAt).toLocaleTimeString()}): ${s.databasePath}`).join("\n") + "\nIt restarts automatically on the next index or search."
        : "Not running. It starts when SQLite is selected, and on the next index or search.");
    };
    describe();
    setting.addButton(b => b.setButtonText("Refresh").onClick(describe));
    setting.addButton(b => b.setButtonText("Kill server").setWarning().onClick(() => { plugin.stopSqliteServers(); describe(); }));
  }
  indexingTab(el) {
    new Setting(el).setName("Schedule").setHeading();
    this.number(el, "Auto-index interval (hours)", "Re-embeds only notes whose modified time or size changed. 0 disables. Starts after your first manual index.", "autoIndexHours");
    this.number(el, "Full re-index interval (days)", "Re-embeds every note to catch edits that keep the same modified time and size. 0 disables.", "fullReindexDays");
    new Setting(el).setName("Actions").setHeading();
    new Setting(el).setName("Index vault now").setDesc("Embeds new and changed notes.")
      .addButton(b => b.setButtonText("Index").setCta().onClick(() => this.plugin.runIndex()));
    new Setting(el).setName("Full re-index").setDesc("Re-embeds every note.")
      .addButton(b => b.setButtonText("Full re-index").onClick(() => this.plugin.runIndex({ full: true })));
  }
  policyTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Default policy by tool call").setHeading();
    el.createDiv({ cls: "llms-notice", text: "New and unconfigured tools default to Ask. Deny policies cannot be bypassed by the chat-session approval bypass." });
    for (const tool of getToolDefinitions()) {
      const name = tool.function.name;
      new Setting(el).setName(name).setDesc(tool.function.description)
        .addDropdown(d => d.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny")
          .setValue(getToolPolicy(plugin.settings, name)).onChange(async value => {
            plugin.settings.toolPolicies = { ...(plugin.settings.toolPolicies || {}), [name]: value };
            await plugin.saveSettings();
          }));
    }
    new Setting(el).setName("Scan chat requests for personal information")
      .setDesc("Checks outbound chat messages, including prompt history and vault context. A match always requires approval, even when a tool policy is Allow.")
      .addToggle(t => t.setValue(plugin.settings.piiScanEnabled === true).onChange(async value => {
        plugin.settings.piiScanEnabled = value;
        await plugin.saveSettings();
      }));
  }
  privacyTab(el) {
    const { plugin } = this;
    const toolNames = TOOL_NAMES;
    const readRules = () => Array.isArray(plugin.settings.piiRules) ? plugin.settings.piiRules : [];
    const saveRules = async (rules, validationSetting = null) => {
      try {
        plugin.settings.piiRules = validatePiiRules(rules, toolNames, { allowEmptyPatterns: true });
        await plugin.saveSettings();
        if (validationSetting) validationSetting.setDesc("RE2 pattern saved.");
        return true;
      } catch (error) {
        if (validationSetting) validationSetting.setDesc(error.message);
        else new Notice(`Privacy rules not saved: ${error.message}`);
        return false;
      }
    };
    new Setting(el).setName("Personal-information patterns").setHeading();
    el.createDiv({ cls: "llms-notice", text: "Each rule has one RE2 pattern and a target: all outbound chat content or selected tool calls. Empty patterns are ignored. Lookarounds and backreferences are not supported." });
    const importInput = el.createEl("input", { attr: { type: "file", accept: "application/json,.json" } });
    importInput.hidden = true;
    importInput.onchange = async () => {
      const file = importInput.files && importInput.files[0];
      if (!file) return;
      try {
        const merged = importPiiRules(await file.text(), readRules(), toolNames);
        plugin.settings.piiRules = merged;
        await plugin.saveSettings();
        new Notice(`Imported privacy rules. ${merged.length} rule(s) are now configured.`);
        this.display();
      } catch (error) {
        new Notice(`Could not import privacy rules: ${error.message}`);
      } finally { importInput.value = ""; }
    };
    new Setting(el).setName("Import/export rules")
      .setDesc("Imports JSON version 1 and merges rules by ID; matching IDs are updated.")
      .addButton(b => b.setButtonText("Import JSON").onClick(() => importInput.click()))
      .addButton(b => b.setButtonText("Export JSON").onClick(() => {
        try {
          const json = exportPiiRules(readRules(), toolNames);
          const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
          const link = el.createEl("a", { attr: { href: url, download: "llms-privacy-rules.json" } });
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) { new Notice(`Could not export privacy rules: ${error.message}`); }
      }));
    const targetOptions = [
      [ALL_VAULT_CONTENT, "All outbound chat content"],
      ...getToolDefinitions().map(tool => [tool.function.name, tool.function.name])
    ];
    for (const rule of readRules()) {
      const group = el.createDiv({ cls: "llms-privacy-rule" });
      new Setting(group).setName(rule.name).setHeading();
      const nameSetting = new Setting(group).setName("Rule name");
      nameSetting.addText(t => t.setValue(rule.name).onChange(value => saveRules(
        readRules().map(current => current.id === rule.id ? { ...current, name: value } : current), nameSetting)));
      const patternSetting = new Setting(group).setName("RE2 pattern").setDesc("One expression; matching text is never shown in the approval prompt.");
      patternSetting.addText(t => t.setValue(rule.pattern).onChange(value => saveRules(
        readRules().map(current => current.id === rule.id ? { ...current, pattern: value } : current), patternSetting)));
      const targetSetting = new Setting(group).setName("Applies to").setDesc("Choose all outbound content or one or more matching tool calls.");
      const select = targetSetting.controlEl.createEl("select", { attr: { multiple: "true", size: "5" } });
      select.multiple = true;
      for (const [value, label] of targetOptions) {
        const option = select.createEl("option", { text: label, attr: { value } });
        option.selected = rule.targets.includes(value);
      }
      select.onchange = () => saveRules(readRules().map(current => current.id === rule.id
        ? { ...current, targets: Array.from(select.selectedOptions, option => option.value) } : current), targetSetting);
      new Setting(group).addButton(b => b.setButtonText("Remove rule").setWarning().onClick(async () => {
        plugin.settings.piiRules = readRules().filter(current => current.id !== rule.id);
        await plugin.saveSettings();
        this.display();
      }));
    }
    new Setting(el).setName("Add pattern rule").setDesc("Adds an empty rule. Enter a name, RE2 pattern and one or more targets.")
      .addButton(b => b.setButtonText("Add rule").onClick(async () => {
        const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        plugin.settings.piiRules = [...readRules(), { id, name: "Custom rule", pattern: "", targets: [ALL_VAULT_CONTENT] }];
        await plugin.saveSettings();
        this.display();
      }));
  }
  hide() {
    if (this.component) { unmount(this.component); this.component = null; }
  }
}

module.exports = { LLMSettings, DEFAULTS };
