const { Modal, Setting, Notice } = require("obsidian");
const { randomUUID } = require("node:crypto");
const { validateServer } = require("../mcp/connections");
const { validateToolSettings } = require("../mcp/chat-tools");
const { compileMcpInputSchema } = require("../mcp/schema");
const { saveSetting } = require("./save-setting");
const { addPolicyOptions } = require("./controls");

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

function mcpClientPanel(el, plugin, { app, redraw }) {
  const servers = plugin.settings.mcpServers;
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
      const next = server
        ? previous.map(item => item.id === server.id ? entry : item)
        : [...previous, entry];
      await saveSetting(plugin, "mcpServers", next);
      redraw();
    };
    new Setting(el).setName("Servers").setDesc("Connections are manual and do not start when Obsidian opens.")
      .addButton(button => button.setButtonText("Add server").onClick(() =>
        new McpServerModal(app, null, changes => save(null, changes)).open()));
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
      await saveSetting(plugin, "mcpServers", previous.map(item => item.id === id ? { ...item, toolSettings } : item));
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
        new McpServerModal(app, server, changes => save(server, changes)).open()));
      heading.addButton(button => button.setButtonText("Remove").setWarning().onClick(async () => {
        try {
          await plugin.mcpConnections.disconnect(server.id);
          await saveSetting(plugin, "mcpServers", plugin.settings.mcpServers.filter(item => item.id !== server.id));
          redraw();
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
            row.addDropdown(dropdown => addPolicyOptions(dropdown)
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
    return plugin.mcpConnections.subscribe(id => renderers.get(id)?.());
  }


module.exports = { mcpClientPanel };
