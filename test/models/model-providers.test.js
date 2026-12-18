const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { h, response, api: { DEFAULTS, ModelClient } } = require("../../test-support/plugin-harness");

const obsidian = createObsidianMock();
const { migrateModelProviders, applyModelSelection, validateProvider } =
  requireWithMocks("src/settings/model-providers.js", { obsidian });

test("migrates existing connections without losing independent keys or models", () => {
  const settings = { ...DEFAULTS, chatProvider: "openai", chatUrl: "https://example.com/v1",
    chatModel: "chat-one", chatKey: "chat-key", embeddingProvider: "openai",
    embeddingUrl: "https://example.com/v1", embeddingModel: "embed-one", embeddingKey: "embedding-key" };
  migrateModelProviders(settings);
  assert.equal(settings.modelProviders.length, 2);
  assert.deepEqual(settings.modelProviders.map(p => p.key), ["chat-key", "embedding-key"]);
  const saved = structuredClone(settings.modelProviders);
  migrateModelProviders(settings);
  assert.deepEqual(settings.modelProviders, saved);
  applyModelSelection(settings, "chat");
  applyModelSelection(settings, "embedding");
  assert.equal(settings.chatKey, "chat-key");
  assert.equal(settings.embeddingKey, "embedding-key");
  assert.equal(settings.embeddingModel, "embed-one");

  const shared = { ...DEFAULTS };
  migrateModelProviders(shared);
  assert.equal(shared.modelProviders.length, 1);
  assert.deepEqual(shared.modelProviders[0].chatModels, ["llama3.2"]);
  assert.deepEqual(shared.modelProviders[0].embeddingModels, ["nomic-embed-text"]);
});

test("selected models use their provider's endpoint and key independently", async () => {
  const settings = { ...DEFAULTS };
  migrateModelProviders(settings);
  settings.modelProviders.push({ id: "remote", name: "Remote", type: "openai",
    url: "https://example.com/v1", key: "remote-key", chatModels: ["first", "second"], embeddingModels: ["embed"] });
  settings.chatSelection = { providerId: "remote", model: "second" };
  applyModelSelection(settings, "chat");
  applyModelSelection(settings, "embedding");
  h.requests = [];
  h.respond = () => response({ choices: [{ message: { content: "ok" } }] });
  await new ModelClient(settings).chat([]);
  assert.equal(h.requests[0].url, "https://example.com/v1/chat/completions");
  assert.equal(h.requests[0].headers.Authorization, "Bearer remote-key");
  assert.equal(JSON.parse(h.requests[0].body).model, "second");
  assert.equal(settings.embeddingProvider, "ollama");
  assert.throws(() => applyModelSelection({ ...settings, chatSelection: { providerId: "remote", model: "missing" } }, "chat"), /no longer configured/);
  assert.throws(() => validateProvider({ ...settings.modelProviders[1], chatModels: ["first"] }, settings), /Select a different chat model/);
  assert.throws(() => validateProvider({ ...settings.modelProviders[1], url: "https://user:password@example.com" }, settings), /credentials/);
  const restored = JSON.parse(JSON.stringify(settings));
  migrateModelProviders(restored);
  applyModelSelection(restored, "chat");
  assert.equal(restored.chatModel, "second");
  assert.equal(restored.chatKey, "remote-key");
});

test("provider panel saves multiple model IDs and reports failed persistence", async () => {
  class Modal {
    constructor() { Modal.current = this; this.titleEl = { setText() {} }; this.contentEl = { empty() {} }; }
    open() { this.onOpen(); }
    close() { this.onClose(); }
  }
  class Setting {
    constructor() { Setting.instances.push(this); }
    setName(name) { this.name = name; return this; }
    setDesc(desc) { this.desc = desc; return this; }
    setHeading() { return this; }
    addButton(callback) { return this.addControl(callback); }
    addText(callback) { return this.addControl(callback); }
    addTextArea(callback) { return this.addControl(callback); }
    addDropdown(callback) { return this.addControl(callback); }
    addControl(callback) {
      const control = { inputEl: {}, addOption() { return this; }, setValue(value) { this.value = value; return this; },
        setButtonText() { return this; }, setCta() { return this; }, setDisabled() { return this; },
        onChange(fn) { this.change = fn; return this; }, onClick(fn) { this.click = fn; return this; } };
      (this.controls ||= []).push(control); callback(control); return this;
    }
  }
  Setting.instances = [];
  const ui = { ...obsidian, Modal, Setting };
  const { providersTab, modelSelector } = requireWithMocks("src/settings/providers-panel.js", { obsidian: ui });
  const settings = { ...DEFAULTS };
  migrateModelProviders(settings);
  let fail = false;
  const plugin = { app: {}, settings, saveSettings: async () => { if (fail) throw new Error("disk full"); } };
  providersTab({}, plugin, () => {});
  Setting.instances.find(s => s.name === "Add provider").controls[0].click();
  const field = name => Setting.instances.findLast(s => s.name === name).controls[0];
  field("Name").change("Remote");
  field("Base URL").change("https://example.com/v1");
  field("API key").change("secret");
  field("Chat models").change("first\nsecond");
  field("Embedding models").change("embed");
  const save = Setting.instances.findLast(s => !s.name && s.controls?.[0]?.click);
  fail = true;
  await save.controls[0].click();
  assert.equal(settings.modelProviders.length, 1);
  assert.match(save.desc, /disk full/);
  fail = false;
  await save.controls[0].click();
  assert.deepEqual(settings.modelProviders[1].chatModels, ["first", "second"]);
  modelSelector({}, plugin, "chat");
  await field("Chat model").change(JSON.stringify([settings.modelProviders[1].id, "second"]));
  assert.equal(settings.chatModel, "second");
  assert.equal(settings.chatKey, "secret");
  assert.equal(settings.embeddingModel, "nomic-embed-text");
  fail = true;
  await field("Chat model").change(JSON.stringify([settings.modelProviders[0].id, "llama3.2"]));
  assert.equal(settings.chatModel, "second");
  assert.equal(settings.chatKey, "secret");
  assert.equal(field("Chat model").value, JSON.stringify([settings.modelProviders[1].id, "second"]));
});
