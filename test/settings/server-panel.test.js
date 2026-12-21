const test = require("node:test");
const assert = require("node:assert/strict");
const { requireWithMocks } = require("../../test-support/obsidian-mock");

class Setting {
  constructor() { Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setHeading() { return this; }
  setDesc() { return this; }
  addToggle(callback) {
    this.toggle = {
      setValue(value) { this.value = value; return this; },
      setDisabled(value) { this.disabled = value; return this; },
      onChange(handler) { this.change = handler; return this; }
    };
    callback(this.toggle);
    return this;
  }
  addButton(callback) {
    this.button = {
      setButtonText(text) { this.text = text; return this; },
      setDisabled(value) { this.disabled = value; return this; },
      onClick(handler) { this.click = handler; return this; }
    };
    callback(this.button);
    return this;
  }
  addText(callback) {
    this.text = { inputEl: {}, setValue(value) { this.value = value; return this; } };
    callback(this.text);
    return this;
  }
}
Setting.instances = [];
class Notice {}
const { serverPanel } = requireWithMocks("src/settings/server-panel", { obsidian: { Setting, Notice } });
const el = { createDiv() {} };
const find = name => Setting.instances.find(setting => setting.name === name);

test("local server tool selection persists and start runs only on explicit action", async () => {
  Setting.instances = [];
  let started = 0, saved = 0, redrawn = 0;
  const plugin = {
    settings: { localMcpTools: [] },
    saveSettings: async () => { saved++; },
    localMcpServer: { state: () => ({ running: false }), start: async () => { started++; } }
  };
  serverPanel(el, plugin, () => { redrawn++; });
  assert.equal(started, 0);
  await find("vault_embeddings_search").toggle.change(true);
  assert.deepEqual(plugin.settings.localMcpTools, ["vault_embeddings_search"]);
  await find("vault_read_file").toggle.change(true);
  assert.deepEqual(plugin.settings.localMcpTools, ["vault_embeddings_search", "vault_read_file"]);
  assert.equal(saved, 2);
  await find("Stopped").button.click();
  assert.equal(started, 1);
  assert.equal(redrawn, 1);
});

test("running server disables selection, masks credentials, and stops on request", async () => {
  Setting.instances = [];
  let stopped = 0, redrawn = 0;
  const plugin = {
    settings: { localMcpTools: ["vault_read_file"] },
    localMcpServer: {
      state: () => ({ running: true, url: "http://127.0.0.1:1234/mcp", token: "secret" }),
      stop: async () => { stopped++; }
    }
  };
  serverPanel(el, plugin, () => { redrawn++; });
  assert.equal(find("vault_read_file").toggle.disabled, true);
  const credential = find("Client credential");
  assert.equal(credential.text.inputEl.type, "password");
  assert.equal(credential.text.inputEl.readOnly, true);
  credential.button.click();
  assert.equal(credential.text.inputEl.type, "text");
  await find("Running").button.click();
  assert.equal(stopped, 1);
  assert.equal(redrawn, 1);
});
