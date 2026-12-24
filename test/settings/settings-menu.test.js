const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const externalLinks = [];

class Setting {
  constructor() { this.descEl = {}; Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  setHeading() { return this; }
  addDropdown(callback) {
    const dropdown = {
      selectEl: { setAttribute() {} },
      addOption() { return this; },
      setValue(value) { this.value = value; return this; },
      getValue() { return this.value; },
      onChange(change) { this.change = value => change(this.setValue(value).value); return this; }
    };
    callback(dropdown);
    this.dropdown = dropdown;
    return this;
  }
  addButton(callback) {
    const button = {
      setButtonText(text) { this.text = text; return this; },
      onClick(click) { this.click = click; return this; }
    };
    callback(button);
    this.button = button;
    return this;
  }
}
Setting.instances = [];

const obsidian = createObsidianMock({
  PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
  openExternal: url => externalLinks.push(url),
  Setting
});
const { LLMSettings } = requireWithMocks("src/settings/settings", {
  obsidian,
  "../models/client": { ModelClient: class {} },
  "../tools/tool-catalog": { getToolDefinitions: () => [] },
  "../policy/tool-policy": { getToolPolicy: () => "ask" },
  "../policy/policy-values": { toolPolicyOrAsk: () => "ask" },
  svelte: { mount: () => {}, unmount: () => {} },
  "./StoragePanel.svelte": { default: {} },
  "./providers-panel": { providersTab: () => {}, modelSelector: () => {} },
  "./server-panel": { serverPanel: () => {} },
  "./mcp-panel": { mcpClientPanel: () => {} },
  "./privacy-panel": { privacyPanel: () => {} },
  "./controls": { addPolicyOptions: () => {} },
  "./secrets": { secureStorageAvailable: () => true },
  "../shared/loopback": { isLoopbackHost: () => true },
  "../vault/file-text": { configureOcr: () => {} }
});

function container() {
  return {
    empty() {},
    addClass() {},
    createEl() { return { onclick: null }; },
    createDiv() { return container(); }
  };
}

test("Panels settings page opens the main workspace panels", () => {
  Setting.instances = [];
  externalLinks.length = 0;
  const opened = [];
  const plugin = {
    settings: {},
    openChat: () => opened.push("chat"),
    openJobs: () => opened.push("jobs"),
    openChatSessions: () => opened.push("sessions")
  };
  const settings = new LLMSettings({ vault: {} }, plugin);
  settings.containerEl = container();
  settings.display();

  const buttons = Setting.instances.filter(setting => setting.button);
  assert.deepEqual(buttons.map(setting => setting.name), [
    "Chat", "Indexing / Embeddings Queue", "Chats", "Report an issue"
  ]);
  buttons.slice(0, 3).forEach(setting => setting.button.click());
  assert.deepEqual(opened, ["chat", "jobs", "sessions"]);
  buttons[3].button.click();
  assert.deepEqual(externalLinks, [
    "https://github.com/protoconal/llms-for-vaults/issues/new?template=bug_report.yml"
  ]);
});

test("the Panels text size is saved before refreshing views and restored if saving fails", async () => {
  Setting.instances = [];
  obsidian.Notice.messages.length = 0;
  const saved = [];
  const shown = [];
  const plugin = {
    settings: { panelTextSize: 100 },
    async saveSettings() { saved.push(this.settings.panelTextSize); },
    refreshPanelTextSize() { shown.push(this.settings.panelTextSize); }
  };
  new LLMSettings({ vault: {} }, plugin).panelsTab(container());
  const { dropdown } = Setting.instances.find(setting => setting.name === "Text size");
  await dropdown.change("85");
  assert.deepEqual(saved, [85]);
  assert.deepEqual(shown, [85]);

  plugin.saveSettings = async () => { throw new Error("storage unavailable"); };
  await dropdown.change("150");
  assert.equal(plugin.settings.panelTextSize, 85);
  assert.equal(dropdown.value, "85");
  assert.deepEqual(shown, [85]);
  assert.match(obsidian.Notice.messages[0], /storage unavailable/);
});
