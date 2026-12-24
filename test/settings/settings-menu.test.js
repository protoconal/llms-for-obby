const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const externalLinks = [];

class Setting {
  constructor() { Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  setHeading() { return this; }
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
  "./settings-schema": { DEFAULTS: {}, parsePositiveNumber: () => 0 },
  "../policy/tool-policy": { getToolPolicy: () => "ask" },
  "../policy/policy-values": { toolPolicyOrAsk: () => "ask" },
  svelte: { mount: () => {}, unmount: () => {} },
  "./StoragePanel.svelte": { default: {} },
  "./providers-panel": { providersTab: () => {}, modelSelector: () => {} },
  "./server-panel": { serverPanel: () => {} },
  "./mcp-panel": { mcpClientPanel: () => {} },
  "./privacy-panel": { privacyPanel: () => {} },
  "./save-setting": { saveSetting: async () => {} },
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
