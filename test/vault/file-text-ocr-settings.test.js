const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { extractFileText } = require("../../src/vault/file-text");

class Setting {
  constructor() { Setting.instances.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  addToggle(callback) {
    callback({ setValue() { return this; }, onChange() { return this; } });
    return this;
  }
  addText(callback) {
    const text = {
      setPlaceholder() { return this; },
      setValue(value) { this.value = value; return this; },
      onChange(change) { this.change = change; return this; }
    };
    this.text = text;
    callback(text);
    return this;
  }
  addButton(callback) {
    const button = {
      setButtonText() { return this; },
      setDisabled(value) { this.disabled = value; return this; },
      onClick(click) { this.click = click; return this; }
    };
    this.button = button;
    callback(button);
    return this;
  }
}
Setting.instances = [];
const obsidian = createObsidianMock({ Setting });
const { LLMSettings } = requireWithMocks("src/settings/settings", {
  obsidian, svelte: {}, "StoragePanel.svelte": { default: {} }
});

test("OCR settings restore at startup, save edits and report validation failures", async () => {
  const vault = { readBinary: async () => Buffer.from("data") };
  const plugin = { settings: { tesseractPath: "/missing/tesseract" }, saveSettings: async () => { plugin.saved++; }, saved: 0 };
  const tab = new LLMSettings({ vault }, plugin);
  await assert.rejects(extractFileText(vault, { path: "image.png" }), /Could not run \/missing\/tesseract/);
  tab.ocrTab({ createDiv() {} });
  const setting = Setting.instances.find(item => item.name === "tesseract executable");
  assert.equal(setting.text.value, "/missing/tesseract");
  await setting.text.change("relative/path");
  assert.equal(plugin.saved, 1);
  assert.match(setting.description, /absolute path/);
  const button = Setting.instances.find(item => item.name === "Test OCR executables");
  await button.button.click();
  assert.match(button.description, /OCR executable test failed:.*absolute path/);
  assert.equal(button.button.disabled, false);
  await assert.rejects(extractFileText(vault, { path: "image.png" }), /absolute path/);
});
