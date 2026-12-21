const { Notice, Setting } = require("obsidian");
const { getToolDefinitions } = require("../tools/tools");
const { READ_ONLY_TOOL_NAMES } = require("../tools/definitions");
const { saveSetting } = require("../settings/save-setting");

function serverPanel(el, plugin, redraw) {
  const controller = plugin.localMcpServer;
  new Setting(el).setName("Local MCP server").setHeading();
  el.createDiv({ cls: "llms-notice", text: "Off by default. Local clients need a session-only credential. Every call requires approval, and sensitive results require separate approval before disclosure." });
  if (!controller) {
    el.createDiv({ cls: "llms-storage-error", text: "Local MCP server is unavailable on this platform." });
    return;
  }
  const selected = plugin.settings.localMcpTools;
  if (!Array.isArray(selected) || selected.some(name => !READ_ONLY_TOOL_NAMES.includes(name)) ||
      new Set(selected).size !== selected.length) {
    el.createDiv({ cls: "llms-storage-error", text: "Local MCP server tool settings are invalid. Repair plugin data before starting the server." });
    return;
  }
  const state = controller.state();
  for (const definition of getToolDefinitions().filter(item => READ_ONLY_TOOL_NAMES.includes(item.function.name))) {
    const { name, description } = definition.function;
    new Setting(el).setName(name).setDesc(description).addToggle(toggle => toggle
      .setValue(selected.includes(name)).setDisabled(state.running).onChange(async enabled => {
        const previous = plugin.settings.localMcpTools;
        const next = enabled ? [...previous, name] : previous.filter(item => item !== name);
        try { await saveSetting(plugin, "localMcpTools", next); }
        catch (error) {
          toggle.setValue(!enabled);
          new Notice(`Local MCP tool selection not saved: ${error.message}`, 10000);
        }
      }));
  }
  const control = new Setting(el).setName(state.running ? "Running" : "Stopped")
    .setDesc(state.running ? `Streamable HTTP endpoint: ${state.url}` : "Starts manually and binds only to 127.0.0.1.");
  control.addButton(button => button.setButtonText(state.running ? "Stop and revoke credential" : "Start local server")
    .onClick(async () => {
      button.setDisabled(true);
      try {
        if (state.running) await controller.stop();
        else await controller.start();
        redraw();
      } catch (error) {
        button.setDisabled(false);
        new Notice(`Local MCP server could not ${state.running ? "stop" : "start"}: ${error.message}`, 10000);
      }
    }));
  if (state.running) {
    let input;
    new Setting(el).setName("Client credential")
      .setDesc("Bearer token for this server session. Treat it as a secret; stopping the server revokes it.")
      .addText(text => {
        input = text.inputEl;
        input.type = "password";
        input.readOnly = true;
        text.setValue(state.token);
      })
      .addButton(button => button.setButtonText("Show").onClick(() => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        button.setButtonText(hidden ? "Hide" : "Show");
      }));
  }
}

module.exports = { serverPanel };
