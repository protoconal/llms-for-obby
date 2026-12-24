const { PluginSettingTab, Setting, Notice, openExternal } = require("obsidian");
const { ModelClient } = require("../models/client");
const { getToolDefinitions } = require("../tools/tool-catalog");
const { DEFAULTS, PANEL_TEXT_SIZES, parsePositiveNumber } = require("./settings-schema");
const { LARGE_FILE_FALLBACKS } = require("../vault/search");
const { getToolPolicy } = require("../policy/tool-policy");
const { toolPolicyOrAsk } = require("../policy/policy-values");
const { mount, unmount } = require("svelte");
const StoragePanel = require("./StoragePanel.svelte").default;
const { providersTab, modelSelector } = require("./providers-panel");
const { serverPanel } = require("./server-panel");
const { mcpClientPanel } = require("./mcp-panel");
const { privacyPanel } = require("./privacy-panel");
const { saveSetting } = require("./save-setting");
const { addPolicyOptions } = require("./controls");
const { secureStorageAvailable } = require("./secrets");
const { isLoopbackHost } = require("../shared/loopback");
const { approveDlp } = require("../policy/llm-dlp");
const { isLocalEmbeddingEndpoint } = require("../retrieval/embedding-privacy");

function safeHostname(url) {
  try { return new URL(url).hostname; }
  catch { return ""; }
}

const TABS = [
  ["panels", "Panels"],
  ["chat", "Chat"],
  ["embeddings", "Embeddings"],
  ["providers", "Providers"],
  ["storage", "Storage"],
  ["indexing", "Indexing"],
  ["ocr", "OCR"],
  ["mcp", "MCP"],
  ["policy", "Policy"],
  ["privacy", "Privacy"]
];

const ISSUE_URL = "https://github.com/protoconal/llms-for-vaults/issues/new?template=bug_report.yml";

class LLMSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.tab = "panels";
    require("../vault/file-text").configureOcr(app.vault, plugin.settings);
  }
  display() {
    const { containerEl: el } = this;
    this.hide();
    el.empty();
    el.addClass("llms-settings");
    el.createEl("h2", { text: "LLMs for Vaults" });
    const nav = el.createDiv({ cls: "llms-tabs", attr: { role: "tablist" } });
    const body = el.createDiv({ cls: "llms-tab-body" });
    for (const [id, label] of TABS) {
      const button = nav.createEl("button", { text: label, cls: "llms-tab" + (id === this.tab ? " is-active" : ""), attr: { role: "tab" } });
      button.onclick = () => { this.tab = id; this.display(); };
    }
    this[this.tab + "Tab"](body);
  }
  panelsTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Panels").setHeading()
      .setDesc("Open a plugin panel in the main workspace.");
    const textSize = new Setting(el).setName("Text size")
      .setDesc("Scale chat messages, the message box, and the indexing jobs queue. 100% uses the theme's UI size.");
    textSize.descEl.id = "llms-panel-text-size-help";
    textSize.addDropdown(dropdown => {
      dropdown.selectEl.setAttribute("aria-label", "Text size");
      dropdown.selectEl.setAttribute("aria-describedby", textSize.descEl.id);
      for (const size of PANEL_TEXT_SIZES) dropdown.addOption(String(size), `${size}%`);
      // Saving must not steal focus while keyboard users step through sizes.
      let save = Promise.resolve();
      dropdown.setValue(String(plugin.settings.panelTextSize)).onChange(value => {
        save = save.then(async () => {
          const size = Number(value);
          try {
            if (!PANEL_TEXT_SIZES.includes(size)) throw new Error("Invalid panel text size.");
            await saveSetting(plugin, "panelTextSize", size);
            plugin.refreshPanelTextSize();
          } catch (error) {
            if (dropdown.getValue() === value) dropdown.setValue(String(plugin.settings.panelTextSize));
            new Notice(`Could not change panel text size: ${error.message}`);
          }
        });
        return save;
      });
    });
    for (const [name, description, open] of [
      ["Chat", "Open the chat panel.", () => this.plugin.openChat()],
      ["Indexing / Embeddings Queue", "View indexing progress and embedding approvals.", () => this.plugin.openJobs()],
      ["Chats", "Switch between chat workspaces and sessions.", () => this.plugin.openChatSessions()]
    ]) {
      new Setting(el).setName(name).setDesc(description)
        .addButton(button => button.setButtonText("Open").onClick(open));
    }
    new Setting(el).setName("Report an issue")
      .setDesc("Open the GitHub bug report form in your browser.")
      .addButton(button => button.setButtonText("Report issue").onClick(() => openExternal(ISSUE_URL)));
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
      plugin.settings[key] = parsePositiveNumber(value, integer);
      await plugin.saveSettings();
    }));
  }
  toggle(el, name, description, key) {
    const { plugin } = this;
    const stored = plugin.settings[key];
    new Setting(el).setName(name).setDesc(description)
      .addToggle(t => t.setValue(typeof stored === "boolean" ? stored : DEFAULTS[key]).onChange(async value => {
        plugin.settings[key] = value;
        await plugin.saveSettings();
      }));
  }
  testConnection(el, kind) {
    const label = kind === "chat" ? "Chat" : "Embedding";
    const setting = new Setting(el).setName(`Test ${label.toLowerCase()} API`)
      .setDesc("Sends a short sample, not vault content. Remote providers may charge for this request.");
    setting.addButton(b => b.setButtonText("Test connection").onClick(async () => {
      b.setDisabled(true).setButtonText("Testing...");
      setting.setDesc("Testing...");
      try {
        const configured = this.plugin.settings.testChatMaxTokens;
        const testMaxTokens = configured === 0 ? 0 : (parsePositiveNumber(configured, true) || DEFAULTS.testChatMaxTokens);
        const settings = { ...this.plugin.settings, chatMaxTokens: testMaxTokens };
        const models = new ModelClient(settings);
        let result;
        if (kind === "chat") {
          await models.chat([{ role: "user", content: "Reply with the word OK." }], {
            onSensitiveContent: rules => typeof this.plugin.confirmSensitiveContent === "function"
              ? this.plugin.confirmSensitiveContent(rules) : false
          });
          result = "Chat API test succeeded.";
        } else {
          const sampleDoc = (this.plugin.settings.testEmbeddingDocument || "").trim() || DEFAULTS.testEmbeddingDocument;
          const sampleQuery = (this.plugin.settings.testEmbeddingQuery || "").trim() || DEFAULTS.testEmbeddingQuery;
          if (settings.dlpEnabled === true && !isLocalEmbeddingEndpoint(settings.embeddingUrl)) {
            await approveDlp(settings, [sampleDoc, sampleQuery], rules =>
              typeof this.plugin.confirmSensitiveContent === "function"
                ? this.plugin.confirmSensitiveContent(rules, new URL(settings.embeddingUrl).origin) : false);
          }
          const [document] = await models.embed([sampleDoc]);
          const [query] = await models.embed([sampleQuery], "query");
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
    modelSelector(el, plugin, "chat");
    new Setting(el).setName("Testing").setHeading();
    this.number(el, "Test connection max tokens", "Token cap for Test chat API (default 256; 0 leaves it to the provider). Reasoning models need budget for thinking plus output.", "testChatMaxTokens", true);
    this.testConnection(el, "chat");
    new Setting(el).setName("Chat").setHeading();
    this.number(el, "Max reply tokens", "Caps chat reply length; 0 leaves it to the provider.", "chatMaxTokens", true);
    this.number(el, "Request timeout (seconds)", "How long a chat, embedding or model-list request may run before it is cancelled (for streaming, how long it may stay silent). Default 600; 0 disables the timeout.", "requestTimeoutSeconds", true);
    this.number(el, "Chat context tokens", "Context window for compaction; 0 uses published metadata when available. Set this to the actual configured window for Ollama or other providers without metadata.", "chatContextTokens", true);
    this.toggle(el, "Silence request limit warnings",
      "Hide Request limit notices in chat transcripts. Warnings are still logged to the developer console.",
      "suppressRequestLimitWarnings");
    this.toggle(el, "Include tool calls in chat exports",
      "Include tool call notices when exporting a chat to Markdown.", "includeToolCallsInExport");
    this.toggle(el, "Stream chat responses",
      "Stream assistant replies and reasoning traces live while generating (uses fetch instead of Obsidian requestUrl).",
      "streamChatResponses");
    this.toggle(el, "Enable scheduled indexing",
      "Allow scheduled indexing after a manual index. Chat context is controlled by its toggles.",
      "useRetrieval");
    new Setting(el).setName("Tools").setHeading();
    this.number(el, "Max tool calls", "Maximum tool calls allowed per chat message; 0 uses the default of 20.", "maxToolCalls", true);
    this.toggle(el, "Bypass tool call limit",
      "When enabled, the Max tool calls limit is ignored. This can allow unbounded provider tool loops.",
      "bypassToolCallLimit");
    new Setting(el).setName("Vault text search").setHeading();
    this.number(el, "Max file size for fast search (MB)",
      "vault_obsidian_search uses RE2, which runs out of memory on very large files. Larger files use the fallbacks below. Default 2; 0 removes the limit.",
      "textSearchMaxFileMB");
    this.largeFileFallbacks(el);
  }
  largeFileFallbacks(el) {
    const { plugin } = this;
    const labels = {
      embeddings: ["Indexed chunks", "Search the file's stored embedding chunks, one at a time, when the file has not changed since it was indexed."],
      javascript: ["JavaScript search", "Search the whole file with JavaScript's regular expressions. Slower, and holds the file in memory."]
    };
    new Setting(el).setName("Large file fallbacks")
      .setDesc("Tried in order for files over the size limit; the first one that applies is used. Files no enabled fallback can search are skipped.");
    const enabled = plugin.settings.textSearchLargeFileFallbacks;
    const save = async list => { plugin.settings.textSearchLargeFileFallbacks = list; await plugin.saveSettings(); this.display(); };
    const order = [...enabled, ...LARGE_FILE_FALLBACKS.filter(id => !enabled.includes(id))];
    order.forEach(id => {
      const index = enabled.indexOf(id);
      const setting = new Setting(el).setName(`${index >= 0 ? `${index + 1}. ` : ""}${labels[id][0]}`).setDesc(labels[id][1]);
      if (index >= 0) {
        setting.addExtraButton(b => b.setIcon("arrow-up").setTooltip("Try earlier").setDisabled(index === 0).onClick(() => {
          if (index === 0) return;
          const list = [...enabled];
          [list[index - 1], list[index]] = [list[index], list[index - 1]];
          return save(list);
        }));
        setting.addExtraButton(b => b.setIcon("arrow-down").setTooltip("Try later").setDisabled(index === enabled.length - 1).onClick(() => {
          if (index === enabled.length - 1) return;
          const list = [...enabled];
          [list[index], list[index + 1]] = [list[index + 1], list[index]];
          return save(list);
        }));
      }
      setting.addToggle(t => t.setValue(index >= 0).onChange(value =>
        save(value ? [...enabled, id] : enabled.filter(entry => entry !== id))));
    });
  }
  embeddingsTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Connection").setHeading();
    modelSelector(el, plugin, "embedding");
    new Setting(el).setName("Testing").setHeading();
    this.text(el, "Test document text", "Sample document text sent by Test embedding API (leave blank for default).", "testEmbeddingDocument");
    this.text(el, "Test query text", "Sample query text sent by Test embedding API (leave blank for default).", "testEmbeddingQuery");
    this.testConnection(el, "embeddings");
  }
  providersTab(el) { providersTab(el, this.plugin, () => this.display()); }
  storageTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Vector store").setHeading();
    new Setting(el).setName("Backend").setDesc("The built-in index needs no setup. The others are optional.")
      .addDropdown(d => d.addOption("local", "Built-in (no setup)").addOption("chroma", "ChromaDB server").addOption("sqlite", "SQLite + sqlite-vec (advanced)")
        .setValue(plugin.settings.vectorStore).onChange(async value => { plugin.settings.vectorStore = value; await plugin.saveSettings(); plugin.startSqliteServer(); this.display(); }));
    this.text(el, "Collection", "Use a separate collection for each vault and embedding model.", "collection");
    if (plugin.settings.vectorStore === "chroma") {
      this.text(el, "ChromaDB URL", "ChromaDB v2 server URL.", "chromaUrl");
      this.text(el, "ChromaDB token", secureStorageAvailable(plugin.app)
        ? "Optional bearer token for an authenticated server; stored in Obsidian's secret storage. Sent only over HTTPS or to a loopback host."
        : "Optional bearer token for an authenticated server. This Obsidian version has no secret storage (needs 1.11.4 or later), so it is stored unencrypted in plugin data. Sent only over HTTPS or to a loopback host.",
      "chromaToken", true);
      if (/^http:/i.test(plugin.settings.chromaUrl) && !isLoopbackHost(safeHostname(plugin.settings.chromaUrl))) {
        el.createDiv({ cls: "llms-notice", text: "This ChromaDB URL uses plain HTTP to a non-loopback host, so note text sent for indexing and search is not encrypted in transit. Use HTTPS if the network is not fully trusted." });
      }
      this.text(el, "ChromaDB tenant", "Existing tenant name.", "chromaTenant");
      this.text(el, "ChromaDB database", "Existing database name.", "chromaDatabase");
    } else if (plugin.settings.vectorStore === "sqlite") {
      el.createDiv({ cls: "llms-notice", text: "SQLite requires desktop, a separately installed SQLite CLI and the sqlite-vec extension. See the README. The plugin runs one background sqlite3 process per database, started on first use." });
      this.toggle(el, "Binary prefilter",
        "Shortlist candidates by 1-bit (sign) vectors, then rank them by full-precision cosine. Much faster on large indexes, but a match the shortlist misses is not found. Turn off to score every stored vector at full precision.",
        "sqliteBinarySearch");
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
  ocrTab(el) {
    this.toggle(el, "Include PDFs and images",
      "Opt in to locally extracting text from PDFs and PNG/JPEG images for indexing and vault tools. Extracted text is sent to the configured embedding provider during indexing. Requires Poppler and Tesseract.",
      "includeBinaryFiles");
    const { ocrCommand, testOcrTools } = require("../vault/file-text");
    for (const [tool, key] of [["tesseract", "tesseractPath"], ["pdftotext", "pdftotextPath"], ["pdftoppm", "pdftoppmPath"]]) {
      const description = "Absolute executable path; leave blank to use PATH. Enter the path only, without quotes or arguments.";
      const setting = new Setting(el).setName(`${tool} executable`).setDesc(description);
      setting.addText(text => text.setPlaceholder(`Use ${tool} on PATH`).setValue(this.plugin.settings[key] ?? "")
        .onChange(async value => {
          this.plugin.settings[key] = value.trim();
          try {
            ocrCommand(this.plugin.settings, tool);
            setting.setDesc(description);
          } catch (error) { setting.setDesc(error.message); }
          try { await this.plugin.saveSettings(); }
          catch (error) { setting.setDesc(`Could not save ${tool} path: ${error.message}`); }
        }));
    }
    const test = new Setting(el).setName("Test OCR executables")
      .setDesc("Runs each configured executable with its version flag; no vault content is sent.");
    test.addButton(button => button.setButtonText("Test executables").onClick(async () => {
      button.setDisabled(true);
      try {
        await testOcrTools(this.plugin.settings);
        test.setDesc("All OCR executables ran successfully.");
      } catch (error) {
        test.setDesc(`OCR executable test failed: ${error.message}`);
        new Notice(`OCR executable test failed: ${error.message}`, 10000);
      } finally { button.setDisabled(false); }
    }));
    el.createDiv({ cls: "llms-notice", text: "PDF pages without embedded text are OCRed in English; images on pages with embedded text are not scanned separately. OCR can miss or misread content. Reindex after changing this setting." });
  }
  mcpTab(el) {
    serverPanel(el, this.plugin, () => this.display());
    this.mcpUnsubscribe = mcpClientPanel(el, this.plugin, { app: this.app, redraw: () => this.display() });
  }
  policyTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Tool call policies").setHeading();
    const fallback = new Setting(el).setName("Default policy")
      .setDesc("Used for new and unconfigured built-in tools. MCP and Obsidian subplugin tools have separate per-tool policies. Deny policies cannot be bypassed by the chat-session approval bypass.")
      .addDropdown(d => addPolicyOptions(d)
        .setValue(toolPolicyOrAsk(plugin.settings.defaultToolPolicy))
        .onChange(async value => {
          plugin.settings.defaultToolPolicy = value;
          await plugin.saveSettings();
        }));
    fallback.settingEl.addClass("llms-policy-default");
    this.toggle(el, "Scan chat requests for personal information",
      "Checks outbound chat messages and MCP or Obsidian subplugin tool arguments. Matches require separate approval for each destination; file-specific chat exceptions do not apply to tool calls.",
      "piiScanEnabled");
    for (const tool of getToolDefinitions()) {
      const name = tool.function.name;
      new Setting(el).setName(name).setDesc(tool.function.description)
        .addDropdown(d => addPolicyOptions(d)
          .setValue(getToolPolicy(plugin.settings, name)).onChange(async value => {
            plugin.settings.toolPolicies = { ...(plugin.settings.toolPolicies || {}), [name]: value };
            await plugin.saveSettings();
          }));
    }
    new Setting(el).setName("Trusted Obsidian subplugin tools").setHeading()
      .setDesc("These tools run in-process with Obsidian's existing privileges; registration does not sandbox or restrict them. Each tool is disabled until explicitly enabled.");
    const subpluginEntries = plugin.subpluginToolEntries?.() || [];
    if (!subpluginEntries.length) el.createDiv({ cls: "llms-notice", text: "No trusted Obsidian subplugin tools are currently registered." });
    for (const tool of subpluginEntries) {
      const name = tool.definition.function.name;
      const configured = plugin.settings.subpluginTools?.[name] || {};
      const setting = new Setting(el).setName(`${tool.subplugin.providerName}: ${tool.subplugin.toolName}`)
        .setDesc(tool.definition.function.description);
      const saveToolSetting = async changes => {
        const previous = plugin.settings.subpluginTools;
        const current = previous?.[name] || { enabled: false, policy: "ask" };
        const next = {
          ...(previous || {}),
          [name]: { ...current, ...changes }
        };
        try { await saveSetting(plugin, "subpluginTools", next); return true; }
        catch (error) {
          new Notice(`Subplugin tool setting not saved: ${error.message}`);
          return false;
        }
      };
      let policyDropdown;
      setting.addToggle(toggle => toggle.setValue(configured.enabled === true)
        .onChange(async enabled => {
          const saved = await saveToolSetting({ enabled });
          if (!saved) toggle.setValue(!enabled);
          policyDropdown.setDisabled(plugin.settings.subpluginTools?.[name]?.enabled !== true);
        }));
      setting.addDropdown(dropdown => {
        policyDropdown = addPolicyOptions(dropdown)
          .setValue(toolPolicyOrAsk(configured.policy))
          .setDisabled(configured.enabled !== true)
          .onChange(async policy => {
          if (!await saveToolSetting({ policy })) {
            dropdown.setValue(toolPolicyOrAsk(configured.policy));
          }
          });
      });
    }
  }
  privacyTab(el) { privacyPanel(el, this.plugin, { app: this.app, redraw: () => this.display() }); }
  hide() {
    if (this.component) { unmount(this.component); this.component = null; }
    if (this.mcpUnsubscribe) { this.mcpUnsubscribe(); this.mcpUnsubscribe = null; }
  }
}

module.exports = { LLMSettings, DEFAULTS };
