const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

function element() {
  return {
    addClass() {},
    setText() {},
    toggleClass() {},
    createDiv: element,
    createEl() {},
    createSpan() {},
    querySelector() { return null; },
    empty() {}
  };
}

class Setting {
  constructor() {
    Setting.instances.push(this);
    this.settingEl = element();
    this.controlEl = element();
    this.buttons = [];
  }
  setName(name) { this.name = name; return this; }
  setDesc() { return this; }
  setHeading() { return this; }
  addButton(build) {
    const button = {
      setButtonText(label) { this.label = label; return this; },
      setCta() { return this; },
      setWarning() { return this; },
      setDisabled() { return this; },
      onClick(click) { this.click = click; return this; }
    };
    build(button);
    this.buttons.push(button);
    return this;
  }
  input(key, build) {
    const control = {
      inputEl: {},
      setPlaceholder() { return this; },
      addOption() { return this; },
      setDisabled() { return this; },
      setValue(value) { this.value = value; return this; },
      onChange(change) {
        this.change = value => change(this.setValue(value).value);
        return this;
      }
    };
    build(control);
    this[key] = control;
    return this;
  }
  addText(build) { return this.input("text", build); }
  addToggle(build) { return this.input("toggle", build); }
  addDropdown(build) { return this.input("dropdown", build); }
}

class Modal {
  modalEl = element();
  contentEl = element();
  titleEl = element();
  open() { this.onOpen(); }
  close() { this.onClose(); }
}

const obsidian = createObsidianMock({ Setting, Modal });
const { mcpClientPanel } = requireWithMocks("src/settings/mcp-panel", { obsidian });

function setup({ connected = false, toolSettings = [], saveError } = {}) {
  Setting.instances = [];
  obsidian.Notice.messages.length = 0;
  const server = {
    id: "mcp-18302361-2bbf-4398-9a82-71dc7e54f7f9",
    name: "Notes",
    url: "https://notes.example/mcp",
    toolSettings
  };
  const tools = [{ name: "lookup", inputSchema: { type: "object", properties: {} } }];
  const calls = [];
  let status = connected ? "connected" : "disconnected";
  let render;
  const plugin = {
    settings: { mcpServers: [server] },
    async saveSettings() {
      calls.push(["save", structuredClone(this.settings.mcpServers)]);
      if (saveError) throw saveError;
    },
    mcpConnections: {
      state: () => ({ status, tools }),
      subscribe(listener) { render = listener; return () => { render = null; }; },
      async connect(entry, credential) {
        calls.push(["connect", entry.id, credential]);
        status = "connected";
        render(entry.id);
      },
      async disconnect(id) {
        calls.push(["disconnect", id]);
        status = "disconnected";
        render(id);
      }
    }
  };
  mcpClientPanel(element(), plugin, { app: {}, redraw: () => calls.push(["redraw"]) });
  const setting = name => Setting.instances.findLast(item => item.name === name);
  const button = label => Setting.instances.flatMap(item => item.buttons).find(item => item.label === label);
  return { server, plugin, calls, setting, button };
}

test("MCP connect clears the masked token and does not reuse or persist it", async () => {
  const { server, plugin, calls, setting, button } = setup();
  const before = structuredClone(plugin.settings.mcpServers);
  const token = setting("Bearer token (optional)").text;
  assert.equal(token.inputEl.type, "password");
  assert.deepEqual(calls, []);
  token.change("test-token");
  await button("Connect").click();
  assert.equal(token.value, "");
  await button("Disconnect").click();
  await button("Connect").click();
  assert.deepEqual(calls, [
    ["connect", server.id, "test-token"], ["disconnect", server.id], ["connect", server.id, ""]
  ]);
  assert.deepEqual(plugin.settings.mcpServers, before);
});

test("editing the MCP URL disconnects the old server and clears its tool permissions before saving", async () => {
  const { server, plugin, calls, setting, button } = setup({
    connected: true, toolSettings: [{ name: "lookup", enabled: true, policy: "allow" }]
  });
  button("Edit").click();
  const url = "https://replacement.example/mcp";
  setting("Streamable HTTP URL").text.change(url);
  await button("Save").click();

  const updated = { ...server, url, toolSettings: [] };
  assert.deepEqual(calls, [["disconnect", server.id], ["save", [updated]], ["redraw"]]);
  assert.deepEqual(plugin.settings.mcpServers, [updated]);
});

test("a failed MCP tool settings save restores both the toggle and the prior settings", async () => {
  const { server, plugin, calls, setting } = setup({ connected: true, saveError: new Error("storage unavailable") });
  const before = structuredClone(plugin.settings.mcpServers);
  const { toggle } = setting("lookup");
  assert.equal(toggle.value, false);
  await toggle.change(true);
  assert.deepEqual(calls, [["save", [{ ...server, toolSettings: [{ name: "lookup", enabled: true, policy: "ask" }] }]]]);
  assert.equal(toggle.value, false);
  assert.deepEqual(plugin.settings.mcpServers, before);
  assert.match(obsidian.Notice.messages[0], /MCP tool setting not saved: storage unavailable/);
});
