const { Modal, PluginSettingTab, Setting, Notice } = require("obsidian");
const { ModelClient } = require("../models/models");
const { getToolDefinitions } = require("../tools/tools");
const { DEFAULTS, TOOL_NAMES, parsePositiveNumber } = require("./settings-schema");
const { ALL_VAULT_CONTENT, TOOL_POLICY_VALUES, exportPiiRules, getToolPolicy, importPiiRules, validatePiiRules } = require("../policy/tool-policy");
const { mount, unmount } = require("svelte");
const StoragePanel = require("./StoragePanel.svelte").default;
const { randomUUID } = require("node:crypto");
const { validateServer } = require("../mcp/connections");
const { validateToolSettings } = require("../mcp/chat-tools");
const { compileMcpInputSchema } = require("../mcp/schema");
const { providersTab, modelSelector } = require("./providers-panel");
const { serverPanel } = require("../mcp/server-panel");
const { privacyToolTargets } = require("../policy/privacy-targets");

class RuleTargetsModal extends Modal {
  constructor(app, ruleName, options, selected, onSubmit) {
    super(app);
    this.ruleName = ruleName;
    this.options = options;
    this.all = selected.includes(ALL_VAULT_CONTENT);
    this.tools = new Set(selected.filter(value => value !== ALL_VAULT_CONTENT));
    this.onSubmit = onSubmit;
  }
  onOpen() {
    this.titleEl.setText(`Applies to: ${this.ruleName || "rule"}`);
    this.render();
  }
  render() {
    const { contentEl } = this;
    contentEl.empty();
    new Setting(contentEl).setName("All outbound content")
      .setDesc("Scan outbound chat requests and text sent to non-local embedding providers instead of individual tool calls.")
      .addToggle(t => t.setValue(this.all).onChange(value => { this.all = value; this.render(); }));
    if (!this.all) {
      const list = contentEl.createDiv({ cls: "llms-targets-list" });
      for (const [value, label] of this.options) {
        new Setting(list).setName(label).addToggle(t => t.setValue(this.tools.has(value)).onChange(on => {
          if (on) this.tools.add(value); else this.tools.delete(value);
          save.setDisabled(!this.tools.size);
        }));
      }
    }
    const footer = new Setting(contentEl);
    footer.addButton(b => b.setButtonText("Cancel").onClick(() => this.close()));
    const save = footer.addButton(b => b.setButtonText("Apply").setCta().onClick(() => {
      this.onSubmit(this.all ? [ALL_VAULT_CONTENT] : this.options.map(([value]) => value).filter(value => this.tools.has(value)));
      this.close();
    })).components[1];
    save.setDisabled(!this.all && !this.tools.size);
  }
  onClose() { this.contentEl.empty(); }
}

class McpServerModal extends Modal {
  constructor(app, server, onSave) {
    super(app);
    this.server = server;
    this.onSave = onSave;
    this.name = server?.name || "";
    this.url = server?.url || "";
  }
  onOpen() {
    this.modalEl.addClass("llms-mcp-modal");
    this.titleEl.setText(this.server ? "Edit MCP server" : "Add MCP server");
    const name = new Setting(this.contentEl).setName("Name")
      .addText(text => text.setValue(this.name).onChange(value => { this.name = value; }));
    name.settingEl.addClass("llms-mcp-field");
    const address = new Setting(this.contentEl).setName("Streamable HTTP URL")
      .setDesc("HTTPS is required except for loopback. URLs cannot contain credentials or query strings.")
      .addText(text => text.setPlaceholder("http://127.0.0.1:3000/mcp").setValue(this.url)
        .onChange(value => { this.url = value; }));
    address.settingEl.addClass("llms-mcp-field");
    const status = new Setting(this.contentEl).setName("Save server");
    status.addButton(button => button.setButtonText("Save").setCta().onClick(async () => {
      button.setDisabled(true);
      try {
        await this.onSave(validateServer(this.name, this.url));
        this.close();
      } catch (error) {
        status.setDesc(error.message);
        new Notice(`MCP server not saved: ${error.message}`, 10000);
      } finally { button.setDisabled(false); }
    }));
  }
  onClose() { this.contentEl.empty(); }
}

const TABS = [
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

class LLMSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.tab = "chat";
    require("../vault/file-text").configureOcr(app.vault, plugin.settings);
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
      plugin.settings[key] = parsePositiveNumber(value, integer);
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
    this.number(el, "Chat context tokens", "Context window for compaction; 0 uses published metadata when available. Set this to the actual configured window for Ollama or other providers without metadata.", "chatContextTokens", true);
    new Setting(el).setName("Silence request limit warnings")
      .setDesc("Hide Request limit notices in chat transcripts. Warnings are still logged to the developer console.")
      .addToggle(t => t.setValue(plugin.settings.suppressRequestLimitWarnings === true).onChange(async value => {
        plugin.settings.suppressRequestLimitWarnings = value;
        await plugin.saveSettings();
      }));
    new Setting(el).setName("Include tool calls in chat exports")
      .setDesc("Include tool call notices when exporting a chat to Markdown.")
      .addToggle(t => t.setValue(plugin.settings.includeToolCallsInExport !== false).onChange(async value => {
        plugin.settings.includeToolCallsInExport = value;
        await plugin.saveSettings();
      }));
    new Setting(el).setName("Stream chat responses")
      .setDesc("Stream assistant replies and reasoning traces live while generating (uses fetch instead of Obsidian requestUrl).")
      .addToggle(t => t.setValue(plugin.settings.streamChatResponses === true).onChange(async value => {
        plugin.settings.streamChatResponses = value;
        await plugin.saveSettings();
      }));
    new Setting(el).setName("Enable scheduled indexing").setDesc("Allow scheduled indexing after a manual index. Chat context is controlled by its toggles.")
      .addToggle(t => t.setValue(plugin.settings.useRetrieval).onChange(async value => {
        plugin.settings.useRetrieval = value; await plugin.saveSettings();
      }));
    new Setting(el).setName("Tools").setHeading();
    this.number(el, "Max tool calls", "Maximum tool calls allowed per chat message; 0 uses the default of 5.", "maxToolCalls", true);
    new Setting(el).setName("Bypass tool call limit")
      .setDesc("When enabled, the Max tool calls limit is ignored. This can allow unbounded provider tool loops.")
      .addToggle(t => t.setValue(plugin.settings.bypassToolCallLimit).onChange(async value => {
        plugin.settings.bypassToolCallLimit = value;
        await plugin.saveSettings();
      }));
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
  ocrTab(el) {
    new Setting(el).setName("Include PDFs and images")
      .setDesc("Opt in to locally extracting text from PDFs and PNG/JPEG images for indexing and vault tools. Extracted text is sent to the configured embedding provider during indexing. Requires Poppler and Tesseract.")
      .addToggle(t => t.setValue(this.plugin.settings.includeBinaryFiles === true).onChange(async value => {
        this.plugin.settings.includeBinaryFiles = value;
        await this.plugin.saveSettings();
      }));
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
    const { plugin } = this;
    const servers = plugin.settings.mcpServers;
    serverPanel(el, plugin, () => this.display());
    new Setting(el).setName("MCP client").setHeading();
    el.createDiv({ cls: "llms-notice", text: "Connect to Streamable HTTP servers and enable individual tools for chat. External tools default to Ask, independently of the chat-session bypass. Trusted Obsidian subplugin tools are managed in Policy settings. OAuth is not yet available." });
    const invalid = server => {
      if (!server || typeof server.id !== "string" || !/^mcp-[0-9a-f-]{36}$/.test(server.id)) return true;
      try { validateServer(server.name, server.url); validateToolSettings(server); return false; }
      catch { return true; }
    };
    if (!Array.isArray(servers) || servers.some(invalid) ||
        new Set(servers.map(server => server.id)).size !== servers.length) {
      el.createDiv({ cls: "llms-storage-error", text: "Stored MCP server settings are invalid. No connections were started; repair the plugin data before editing them." });
      return;
    }
    const save = async (server, changes) => {
      if (server && server.url !== changes.url) await plugin.mcpConnections.disconnect(server.id);
      const previous = plugin.settings.mcpServers;
      const current = server && previous.find(item => item.id === server.id);
      if (server && !current) throw new Error("MCP server no longer exists.");
      const entry = { ...(current || {}), id: server?.id || `mcp-${randomUUID()}`, ...changes,
        ...(current && current.url !== changes.url && { toolSettings: [] }) };
      plugin.settings.mcpServers = server
        ? previous.map(item => item.id === server.id ? entry : item)
        : [...previous, entry];
      try { await plugin.saveSettings(); }
      catch (error) { plugin.settings.mcpServers = previous; throw error; }
      this.display();
    };
    new Setting(el).setName("Servers").setDesc("Connections are manual and do not start when Obsidian opens.")
      .addButton(button => button.setButtonText("Add server").onClick(() =>
        new McpServerModal(this.app, null, changes => save(null, changes)).open()));
    if (!servers.length) el.createDiv({ cls: "llms-notice", text: "No MCP servers configured." });
    const renderers = new Map();
    const updateTool = async (id, name, changes) => {
      const previous = plugin.settings.mcpServers;
      const server = previous.find(item => item.id === id);
      if (!server) throw new Error("MCP server no longer exists.");
      const entries = validateToolSettings(server);
      const existing = entries.find(item => item.name === name);
      const entry = { name, enabled: false, policy: "ask", ...existing, ...changes };
      const toolSettings = existing ? entries.map(item => item.name === name ? entry : item) : [...entries, entry];
      validateToolSettings({ toolSettings });
      plugin.settings.mcpServers = previous.map(item => item.id === id ? { ...item, toolSettings } : item);
      try { await plugin.saveSettings(); }
      catch (error) { plugin.settings.mcpServers = previous; throw error; }
      renderers.get(id)?.();
    };
    for (const server of servers) {
      const card = el.createDiv({ cls: "llms-mcp-server" });
      const heading = new Setting(card).setName(server.name).setDesc(server.url);
      heading.settingEl.addClass("llms-mcp-heading");
      let connectButton, refreshButton;
      let token = "";
      heading.addButton(button => {
        connectButton = button;
        button.onClick(async () => {
          try {
            if (plugin.mcpConnections.state(server.id).status === "disconnected") {
              const credential = token;
              token = "";
              tokenInput.setValue("");
              await plugin.mcpConnections.connect(server, credential);
            } else await plugin.mcpConnections.disconnect(server.id);
          } catch (error) {
            if (error.message !== "MCP connection was closed.") {
              new Notice(`MCP connection failed: ${error.message}`, 10000);
            }
          }
        });
      });
      heading.addButton(button => {
        refreshButton = button.setButtonText("Refresh tools");
        button.onClick(async () => {
          try { await plugin.mcpConnections.refresh(server.id); }
          catch (error) { new Notice(`MCP discovery failed: ${error.message}`, 10000); }
        });
      });
      heading.addButton(button => button.setButtonText("Edit").onClick(() =>
        new McpServerModal(this.app, server, changes => save(server, changes)).open()));
      heading.addButton(button => button.setButtonText("Remove").setWarning().onClick(async () => {
        try {
          await plugin.mcpConnections.disconnect(server.id);
          const previous = plugin.settings.mcpServers;
          plugin.settings.mcpServers = previous.filter(item => item.id !== server.id);
          try { await plugin.saveSettings(); }
          catch (error) { plugin.settings.mcpServers = previous; throw error; }
          this.display();
        } catch (error) { new Notice(`MCP server not removed: ${error.message}`, 10000); }
      }));
      let tokenInput;
      new Setting(card).setName("Bearer token (optional)")
        .setDesc("Kept in memory and cleared from this field on connect or when leaving the tab; not saved.")
        .addText(text => {
          tokenInput = text;
          text.inputEl.type = "password";
          text.onChange(value => { token = value; });
        });
      const status = card.createDiv({ cls: "llms-mcp-status", attr: { role: "status" } });
      const list = card.createDiv({ cls: "llms-mcp-tools" });
      const render = () => {
        const state = plugin.mcpConnections.state(server.id);
        connectButton.setButtonText(state.status === "disconnected" ? "Connect" :
          state.status === "disconnecting" ? "Disconnecting..." : "Disconnect");
        connectButton.setDisabled(state.status === "disconnecting");
        refreshButton.setDisabled(!["connected", "stale"].includes(state.status));
        const labels = {
          disconnected: "Disconnected", connecting: "Connecting...", disconnecting: "Disconnecting...", refreshing: "Discovering tools...",
          connected: `Connected: ${state.tools.length} tool(s)`, stale: "Tool list changed; refresh to inspect.",
          error: `Connection error: ${state.error}. Disconnect before retrying.`
        };
        status.setText(labels[state.status]);
        status.toggleClass("is-error", state.status === "error");
        list.empty();
        if (state.status === "connected") {
          if (!state.tools.length) list.createEl("p", { text: "The server exposes no tools." });
          const current = plugin.settings.mcpServers.find(entry => entry.id === server.id);
          if (!current) return;
          const configured = validateToolSettings(current);
          const discovered = new Set(state.tools.map(tool => tool.name));
          for (const entry of configured.filter(item => item.enabled && !discovered.has(item.name))) {
            list.createDiv({ cls: "llms-storage-error", text: `Enabled tool "${entry.name}" is no longer advertised by this server.` });
          }
          for (const tool of state.tools) {
            const item = list.createDiv({ cls: "llms-mcp-tool" });
            const selection = configured.find(entry => entry.name === tool.name);
            let unsupported = "";
            try {
              if (!tool.name || tool.name.length > 128) throw new Error("Unsupported tool name.");
              if (tool.execution?.taskSupport === "required") throw new Error("Task-based execution is not supported.");
              compileMcpInputSchema(tool.inputSchema);
            } catch (error) { unsupported = error.message; }
            const description = unsupported || (tool.description ? tool.description.slice(0, 500) : "No description provided.");
            const row = new Setting(item).setName(tool.name.slice(0, 128)).setDesc(description);
            row.controlEl.createSpan({ cls: "llms-mcp-control-label", text: "Chat" });
            row.addToggle(toggle => toggle.setValue(selection?.enabled === true)
              .setDisabled(!!unsupported && !selection?.enabled).onChange(async enabled => {
                try { await updateTool(server.id, tool.name, { enabled }); }
                catch (error) { toggle.setValue(!enabled); new Notice(`MCP tool setting not saved: ${error.message}`); }
              }));
            row.controlEl.createSpan({ cls: "llms-mcp-control-label", text: "Policy" });
            row.addDropdown(dropdown => dropdown.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny")
              .setValue(selection?.policy || "ask").setDisabled(!selection?.enabled)
              .onChange(async policy => {
                try { await updateTool(server.id, tool.name, { policy }); }
                catch (error) { dropdown.setValue(selection?.policy || "ask"); new Notice(`MCP policy not saved: ${error.message}`); }
              }));
            row.controlEl.querySelector(".checkbox-container")?.setAttribute("aria-label", `Enable ${tool.name} for chat`);
            row.controlEl.querySelector("select")?.setAttribute("aria-label", `Policy for ${tool.name}`);
          }
        }
      };
      renderers.set(server.id, render);
      render();
    }
    this.mcpUnsubscribe = plugin.mcpConnections.subscribe(id => renderers.get(id)?.());
  }
  policyTab(el) {
    const { plugin } = this;
    new Setting(el).setName("Tool call policies").setHeading();
    const policyOptions = d => d.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny");
    const fallback = new Setting(el).setName("Default policy")
      .setDesc("Used for new and unconfigured built-in tools. MCP and Obsidian subplugin tools have separate per-tool policies. Deny policies cannot be bypassed by the chat-session approval bypass.")
      .addDropdown(d => policyOptions(d)
        .setValue(TOOL_POLICY_VALUES.includes(plugin.settings.defaultToolPolicy) ? plugin.settings.defaultToolPolicy : "ask")
        .onChange(async value => {
          plugin.settings.defaultToolPolicy = value;
          await plugin.saveSettings();
        }));
    fallback.settingEl.addClass("llms-policy-default");
    new Setting(el).setName("Scan chat requests for personal information")
      .setDesc("Checks outbound chat messages and MCP or Obsidian subplugin tool arguments. Matches require separate approval for each destination; file-specific chat exceptions do not apply to tool calls.")
      .addToggle(t => t.setValue(plugin.settings.piiScanEnabled === true).onChange(async value => {
        plugin.settings.piiScanEnabled = value;
        await plugin.saveSettings();
      }));
    for (const tool of getToolDefinitions()) {
      const name = tool.function.name;
      new Setting(el).setName(name).setDesc(tool.function.description)
        .addDropdown(d => policyOptions(d)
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
        plugin.settings.subpluginTools = {
          ...(previous || {}),
          [name]: { ...current, ...changes }
        };
        try { await plugin.saveSettings(); return true; }
        catch (error) {
          plugin.settings.subpluginTools = previous;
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
        policyDropdown = policyOptions(dropdown)
          .setValue(TOOL_POLICY_VALUES.includes(configured.policy) ? configured.policy : "ask")
          .setDisabled(configured.enabled !== true)
          .onChange(async policy => {
          if (!await saveToolSetting({ policy })) {
            dropdown.setValue(TOOL_POLICY_VALUES.includes(configured.policy) ? configured.policy : "ask");
          }
          });
      });
    }
  }
  privacyTab(el) {
    const { plugin } = this;
    const privacyTargets = privacyToolTargets(plugin, TOOL_NAMES);
    const toolNames = privacyTargets.map(([name]) => name);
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
    el.createDiv({ cls: "llms-notice", text: "Each row is one rule: a name, one RE2 pattern, and the targets it applies to (all outbound chat and non-local embedding content, or selected tool calls, including configured MCP and Obsidian subplugin identities even while unavailable). Empty patterns are ignored. Matching text is shown in the approval prompt. Lookarounds and backreferences are not supported." });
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
    const targetOptions = [[ALL_VAULT_CONTENT, "All outbound content"], ...privacyTargets];
    const table = el.createEl("table", { cls: "llms-rules-table" });
    const headRow = table.createEl("thead").createEl("tr");
    for (const label of ["Name", "RE2 pattern", "Applies to", ""]) headRow.createEl("th", { text: label });
    const body = table.createEl("tbody");
    const rules = readRules();
    if (!rules.length) body.createEl("tr").createEl("td", { cls: "llms-rules-empty", text: "No rules configured.", attr: { colspan: "4" } });
    for (const rule of rules) {
      const row = body.createEl("tr", { cls: "llms-rule-row" });
      const update = (patch, cell) => saveRules(
        readRules().map(current => current.id === rule.id ? { ...current, ...patch } : current), cell);
      const field = (cell, input) => {
        const status = cell.createDiv({ cls: "llms-rule-status" });
        return async patch => {
          const ok = await update(patch, { setDesc: message => status.setText(message === "RE2 pattern saved." ? "" : message) });
          input.toggleClass("is-invalid", !ok);
        };
      };

      const nameCell = row.createEl("td");
      const nameInput = nameCell.createEl("input", { attr: { type: "text", "aria-label": "Rule name" } });
      nameInput.value = rule.name;
      const saveName = field(nameCell, nameInput);
      nameInput.oninput = () => saveName({ name: nameInput.value });

      const patternCell = row.createEl("td");
      const patternInput = patternCell.createEl("input", { cls: "llms-rule-pattern", attr: { type: "text", spellcheck: "false", "aria-label": "RE2 pattern" } });
      patternInput.value = rule.pattern;
      const savePattern = field(patternCell, patternInput);
      patternInput.oninput = () => savePattern({ pattern: patternInput.value });

      const targetCell = row.createEl("td");
      const toolOptions = targetOptions.filter(([value]) => value !== ALL_VAULT_CONTENT);
      const describeTargets = targets => targets.includes(ALL_VAULT_CONTENT) ? "All outbound content"
        : `${targets.length} of ${toolOptions.length} tools`;
      const targetButton = targetCell.createEl("button", { cls: "llms-rule-targets", text: describeTargets(rule.targets), attr: { "aria-label": "Choose what this rule applies to" } });
      const saveTargets = field(targetCell, targetButton);
      let currentTargets = rule.targets;
      targetButton.onclick = () => new RuleTargetsModal(this.app, rule.name, toolOptions, currentTargets, async targets => {
        await saveTargets({ targets });
        currentTargets = targets;
        targetButton.setText(describeTargets(targets));
      }).open();

      const actionCell = row.createEl("td", { cls: "llms-rule-actions" });
      const remove = actionCell.createEl("button", { cls: "mod-warning", text: "Remove", attr: { "aria-label": `Remove rule ${rule.name}` } });
      remove.onclick = async () => {
        plugin.settings.piiRules = readRules().filter(current => current.id !== rule.id);
        await plugin.saveSettings();
        this.display();
      };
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
    if (this.mcpUnsubscribe) { this.mcpUnsubscribe(); this.mcpUnsubscribe = null; }
  }
}

module.exports = { LLMSettings, DEFAULTS };
