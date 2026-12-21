const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { h, response, obsidian: harnessObsidian } = require("../../test-support/plugin-harness");

let mockRequestUrl = async () => { throw new Error("unexpected request"); };
const obsidian = createObsidianMock({ requestUrl: (...args) => mockRequestUrl(...args) });
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
const { ModelClient } = requireWithMocks("src/models/client", { obsidian: harnessObsidian });
const { migrateModelProviders, applyModelSelection, validateProvider, fetchProviderModels } =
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
  mockRequestUrl = async options => {
    h.requests.push(options);
    return h.respond(options);
  };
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
  const notices = [];
  providersTab({ createDiv: options => notices.push(options) }, plugin, () => {});
  // The key-storage notice lives on the Providers tab, next to where keys are entered.
  assert.equal(notices.length, 1);
  assert.equal(notices[0].cls, "llms-notice");
  assert.match(notices[0].text, /unencrypted in plugin data.*Remote endpoints receive your prompts/);
  plugin.app = { secretStorage: { getSecret: () => null, setSecret() {} } };
  const secure = [];
  providersTab({ createDiv: options => secure.push(options) }, plugin, () => {});
  assert.match(secure[0].text, /^API keys are kept in Obsidian's secret storage, not in the vault\. Remote endpoints receive/);
  plugin.app = {};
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

test("fetchProviderModels queries Ollama, OpenAI, and OpenRouter endpoints and surfaces errors", async () => {
  const calls = [];
  mockRequestUrl = async options => {
    calls.push(options);
    if (options.url.endsWith("/api/tags")) {
      return { status: 200, json: { models: [{ name: "qwen3:8b" }, { name: "llama3.2" }] } };
    }
    if (options.url === "https://openrouter.ai/api/v1/models") {
      return { status: 200, json: { data: [{ id: "anthropic/claude-sonnet" }, { id: "z-ai/glm-5.3-flash" }] } };
    }
    if (options.url === "https://openrouter.ai/api/v1/embeddings/models") {
      return { status: 200, json: { data: [{ id: "perplexity/pplx-embed" }] } };
    }
    if (options.url === "https://empty.example/v1/models") {
      return { status: 200, json: { data: [] } };
    }
    return { status: 500, text: "boom" };
  };
  const ollama = await fetchProviderModels({ type: "ollama", url: "http://127.0.0.1:11434", key: "" });
  assert.deepEqual(ollama.chat, ["llama3.2", "qwen3:8b"]);
  assert.deepEqual(ollama.embedding, ["llama3.2", "qwen3:8b"]);

  const openrouter = await fetchProviderModels({ type: "openai", url: "https://openrouter.ai/api/v1", key: "or-key" });
  assert.deepEqual(openrouter.chat, ["anthropic/claude-sonnet", "z-ai/glm-5.3-flash"]);
  assert.deepEqual(openrouter.embedding, ["perplexity/pplx-embed"]);
  assert.equal(calls.find(c => c.url === "https://openrouter.ai/api/v1/models").headers.Authorization, "Bearer or-key");

  await assert.rejects(fetchProviderModels({ type: "openai", url: "https://empty.example/v1", key: "" }), /No models/);
  await assert.rejects(fetchProviderModels({ type: "openai", url: "https://broken.example/v1", key: "" }), /500|failed/i);
});

test("provider item Add models button fetches models, opens picker modal, and adds selected models", async () => {
  const notices = [];
  class Notice { constructor(message) { notices.push(message); } }
  class Element {
    empty() {}
    createDiv() { return new Element(); }
  }
  class Modal {
    constructor() { Modal.current = this; this.titleEl = { setText() {} }; this.contentEl = new Element(); }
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
    addToggle(callback) { return this.addControl(callback); }
    addDropdown(callback) { return this.addControl(callback); }
    addControl(callback) {
      const control = { inputEl: {}, addOption() { return this; }, setPlaceholder() { return this; },
        setValue(value) { this.value = value; return this; },
        setButtonText(text) { this.text = text; return this; }, setCta() { return this; },
        setDisabled(disabled) { this.disabled = disabled; return this; },
        onChange(fn) { this.change = fn; return this; }, onClick(fn) { this.click = fn; return this; } };
      (this.controls ||= []).push(control); callback(control); return this;
    }
  }
  Setting.instances = [];
  let failFetch = false;
  mockRequestUrl = async () => failFetch
    ? { status: 503, text: "unavailable" }
    : { status: 200, json: { models: [{ name: "llama3.2" }, { name: "gemma3:4b" }] } };
  const ui = { ...obsidian, Modal, Setting, Notice };
  delete require.cache[require.resolve("../../src/settings/providers-panel.js")];
  const { providersTab } = requireWithMocks("src/settings/providers-panel.js", { obsidian: ui });
  const settings = { ...DEFAULTS };
  migrateModelProviders(settings);
  let saved = 0;
  let refreshed = 0;
  const plugin = { app: {}, settings, saveSettings: async () => { saved++; } };
  providersTab({ createDiv() {} }, plugin, () => { refreshed++; });

  const providerRow = Setting.instances.find(s => s.name === "Current chat");
  const addModelsBtn = providerRow.controls.find(c => c.text === "Add models");
  failFetch = true;
  await addModelsBtn.click();
  assert.ok(notices.some(n => /Could not fetch models/.test(n)));

  failFetch = false;
  await addModelsBtn.click();
  const gemmaRow = Setting.instances.findLast(s => s.name === "gemma3:4b");
  gemmaRow.controls[0].change(true);
  const saveBtn = Setting.instances.findLast(s => s.controls?.some(c => c.text === "Add selected")).controls[0];
  await saveBtn.click();
  assert.equal(saved, 1);
  assert.equal(refreshed, 1);
  assert.deepEqual(settings.modelProviders[0].chatModels, ["llama3.2", "gemma3:4b"]);
});
