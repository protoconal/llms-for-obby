const { Modal, Notice, Setting } = require("obsidian");
const { randomUUID } = require("node:crypto");
const { MODEL_KINDS, applyModelSelection, fetchProviderModels, validateProvider, modelChoiceValue, selectModel } = require("./model-providers");
const { saveSetting } = require("./save-setting");
const { clearProviderSecret, secureStorageAvailable } = require("./secrets");

class DiscoverModelsModal extends Modal {
  constructor(app, plugin, provider, discovered, onSaved) {
    super(app);
    this.plugin = plugin;
    this.provider = provider;
    this.discovered = discovered;
    this.onSaved = onSaved;
    this.kind = "chat";
    this.filter = "";
    this.selected = { chat: new Set(), embedding: new Set() };
  }
  onOpen() {
    this.titleEl.setText(`Add models from ${this.provider.name}`);
    new Setting(this.contentEl).setName("Model type")
      .setDesc("Choose whether to add selected IDs to chat models or embedding models.")
      .addDropdown(dropdown => dropdown
        .addOption("chat", "Chat models")
        .addOption("embedding", "Embedding models")
        .setValue(this.kind)
        .onChange(value => { this.kind = value; this.renderList(); }));
    new Setting(this.contentEl).setName("Filter")
      .addText(text => text.setPlaceholder("Filter model IDs…").onChange(value => {
        this.filter = value.trim().toLowerCase();
        this.renderList();
      }));
    this.listEl = this.contentEl.createDiv({ cls: "llms-model-picker-list" });
    this.statusSetting = new Setting(this.contentEl);
    this.statusSetting.addButton(button => {
      this.saveButton = button;
      button.setButtonText("Add selected").setCta().onClick(() => this.saveSelected());
    });
    this.renderList();
  }
  renderList() {
    this.listEl.empty();
    const existing = new Set(this.provider[`${this.kind}Models`] || []);
    const all = this.discovered[this.kind] || [];
    const matching = this.filter ? all.filter(id => id.toLowerCase().includes(this.filter)) : all;
    if (!matching.length) {
      this.listEl.createDiv({ cls: "setting-item-description", text: all.length ? "No models match the current filter." : "No models available for this type." });
    } else {
      for (const id of matching) {
        const already = existing.has(id);
        new Setting(this.listEl).setName(id).setDesc(already ? "Already added" : "")
          .addToggle(toggle => toggle
            .setValue(already || this.selected[this.kind].has(id))
            .setDisabled(already)
            .onChange(checked => {
              if (checked) this.selected[this.kind].add(id);
              else this.selected[this.kind].delete(id);
              this.updateSummary();
            }));
      }
    }
    this.updateSummary();
  }
  updateSummary() {
    const total = this.selected.chat.size + this.selected.embedding.size;
    this.statusSetting.setDesc(total ? `${total} new model${total === 1 ? "" : "s"} selected.` : "Select one or more models to add.");
    this.saveButton.setDisabled(total === 0);
  }
  async saveSelected() {
    const total = this.selected.chat.size + this.selected.embedding.size;
    if (!total) return;
    this.saveButton.setDisabled(true);
    const settings = this.plugin.settings;
    const previous = {
      ...settings,
      modelProviders: settings.modelProviders.map(item => ({
        ...item, chatModels: [...item.chatModels], embeddingModels: [...item.embeddingModels]
      }))
    };
    try {
      const target = settings.modelProviders.find(item => item.id === this.provider.id);
      if (!target) throw new Error("Provider no longer exists.");
      for (const kind of MODEL_KINDS) {
        const property = `${kind}Models`;
        const additions = [...this.selected[kind]].filter(id => !target[property].includes(id));
        target[property] = [...target[property], ...additions];
      }
      validateProvider(target, settings);
      for (const kind of MODEL_KINDS) applyModelSelection(settings, kind);
      await this.plugin.saveSettings();
    } catch (error) {
      Object.assign(settings, previous);
      this.statusSetting.setDesc(error.message);
      new Notice(`Models not added: ${error.message}`, 10000);
      this.saveButton.setDisabled(false);
      return;
    }
    this.close();
    new Notice(`Added ${total} model${total === 1 ? "" : "s"} to ${this.provider.name}.`);
    this.onSaved();
  }
  onClose() { this.contentEl.empty(); }
}

class ProviderModal extends Modal {
  constructor(app, plugin, provider, onSaved) {
    super(app);
    this.plugin = plugin;
    this.onSaved = onSaved;
    this.provider = provider ? { ...provider } : {
      id: randomUUID(), name: "", type: "openai", url: "", key: "", chatModels: [], embeddingModels: []
    };
  }
  onOpen() {
    const provider = this.provider;
    this.titleEl.setText("Model provider");
    new Setting(this.contentEl).setName("Name")
      .addText(text => text.setValue(provider.name).onChange(value => { provider.name = value.trim(); }));
    new Setting(this.contentEl).setName("API type")
      .addDropdown(dropdown => dropdown.addOption("ollama", "Ollama").addOption("openai", "OpenAI-compatible")
        .setValue(provider.type).onChange(value => { provider.type = value; }));
    new Setting(this.contentEl).setName("Base URL").setDesc("Ollama root or OpenAI-compatible API base, including /v1. Changing an active embedding endpoint requires a new collection and reindex.")
      .addText(text => text.setValue(provider.url).onChange(value => { provider.url = value.trim(); }));
    new Setting(this.contentEl).setName("API key")
      .setDesc(secureStorageAvailable(this.app)
        ? "Optional bearer token; stored in Obsidian's secret storage, not in the vault."
        : "Optional bearer token. This Obsidian version has no secret storage (needs 1.11.4 or later), so it is stored unencrypted in plugin data inside the vault.")
      .addText(text => {
        text.inputEl.type = "password";
        text.setValue(provider.key).onChange(value => { provider.key = value.trim(); });
      });
    for (const [kind, label] of [["chat", "Chat models"], ["embedding", "Embedding models"]]) {
      const property = `${kind}Models`;
      new Setting(this.contentEl).setName(label).setDesc("One model ID per line, as understood by the endpoint.")
        .addTextArea(text => text.setValue(provider[property].join("\n")).onChange(value => {
          provider[property] = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        }));
    }
    const status = new Setting(this.contentEl);
    status.addButton(button => button.setButtonText("Save").setCta().onClick(async () => {
      button.setDisabled(true);
      const settings = this.plugin.settings;
      const previous = { ...settings, modelProviders: [...settings.modelProviders] };
      try {
        validateProvider(provider, settings);
        const providers = settings.modelProviders;
        const index = providers.findIndex(item => item.id === provider.id);
        if (index < 0) providers.push(provider); else providers[index] = provider;
        for (const kind of MODEL_KINDS) {
          const selection = settings[`${kind}Selection`];
          if (selection?.providerId === provider.id && selection.model === "" && provider[`${kind}Models`].length) {
            settings[`${kind}Selection`] = { providerId: provider.id, model: provider[`${kind}Models`][0] };
          }
          applyModelSelection(settings, kind);
        }
        await this.plugin.saveSettings();
      } catch (error) {
        Object.assign(settings, previous);
        status.setDesc(error.message);
        new Notice(`Provider not saved: ${error.message}`, 10000);
        button.setDisabled(false);
        return;
      }
      button.setDisabled(false);
      this.close();
      this.onSaved();
    }));
  }
  onClose() { this.contentEl.empty(); }
}

function providersTab(el, plugin, refresh) {
  new Setting(el).setName("Model providers").setHeading()
    .setDesc("Add reusable connections and list the chat and embedding model IDs available on each.");
  el.createDiv({ cls: "llms-notice", text: (secureStorageAvailable(plugin.app)
    ? "API keys are kept in Obsidian's secret storage, not in the vault."
    : "This Obsidian version has no secret storage, so API keys are stored unencrypted in plugin data inside the vault.") +
    " Remote endpoints receive your prompts and any retrieved vault excerpts." });
  new Setting(el).setName("Add provider")
    .addButton(button => button.setButtonText("Add").onClick(() => new ProviderModal(plugin.app, plugin, null, refresh).open()));
  for (const provider of plugin.settings.modelProviders) {
    const active = MODEL_KINDS.filter(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id);
    const setting = new Setting(el).setName(provider.name)
      .setDesc(`${provider.type === "ollama" ? "Ollama" : "OpenAI-compatible"} · ${provider.url}${active.length ? ` · Active: ${active.join(", ")}` : ""}`);
    setting.addButton(button => button.setButtonText("Add models").onClick(async () => {
      button.setDisabled(true).setButtonText("Loading...");
      try {
        const discovered = await fetchProviderModels(provider);
        new DiscoverModelsModal(plugin.app, plugin, provider, discovered, refresh).open();
      } catch (error) {
        new Notice(`Could not fetch models from ${provider.name}: ${error.message}`, 10000);
      } finally {
        button.setDisabled(false).setButtonText("Add models");
      }
    }));
    setting.addButton(button => button.setButtonText("Edit").onClick(() => new ProviderModal(plugin.app, plugin, provider, refresh).open()));
    setting.addButton(button => button.setButtonText("Remove").setDisabled(active.length > 0).onClick(async () => {
      if (MODEL_KINDS.some(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id)) {
        new Notice("Select another model before removing this provider.");
        return;
      }
      try { await saveSetting(plugin, "modelProviders", plugin.settings.modelProviders.filter(item => item.id !== provider.id)); }
      catch (error) {
        new Notice(`Provider not removed: ${error.message}`, 10000);
        return;
      }
      clearProviderSecret(plugin.app, provider);
      refresh();
    }));
  }
}

function modelSelector(el, plugin, kind) {
  const selection = plugin.settings[`${kind}Selection`];
  const setting = new Setting(el).setName(kind === "chat" ? "Chat model" : "Embedding model")
    .setDesc(kind === "embedding"
      ? "Manage models in Providers. Changing the embedding model or provider requires a separate collection and reindex."
      : "Manage providers and model IDs in the Providers tab.");
  setting.addDropdown(dropdown => {
    for (const provider of plugin.settings.modelProviders) {
      for (const model of provider[`${kind}Models`]) {
        dropdown.addOption(modelChoiceValue(provider.id, model), `${provider.name}: ${model}`);
      }
    }
    dropdown.setValue(modelChoiceValue(selection.providerId, selection.model)).onChange(async value => {
      try {
        await selectModel(plugin, kind, value);
      } catch (error) {
        const restored = plugin.settings[`${kind}Selection`];
        dropdown.setValue(modelChoiceValue(restored.providerId, restored.model));
        new Notice(`Model not selected: ${error.message}`, 10000);
      }
    });
  });
}

module.exports = { providersTab, modelSelector };
