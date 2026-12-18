const { Modal, Notice, Setting } = require("obsidian");
const { randomUUID } = require("node:crypto");
const { applyModelSelection, validateProvider } = require("./model-providers");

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
    new Setting(this.contentEl).setName("API key").setDesc("Optional bearer token; stored unencrypted in plugin data.")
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
        for (const kind of ["chat", "embedding"]) {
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
  new Setting(el).setName("Add provider")
    .addButton(button => button.setButtonText("Add").onClick(() => new ProviderModal(plugin.app, plugin, null, refresh).open()));
  for (const provider of plugin.settings.modelProviders) {
    const active = ["chat", "embedding"].filter(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id);
    const setting = new Setting(el).setName(provider.name)
      .setDesc(`${provider.type === "ollama" ? "Ollama" : "OpenAI-compatible"} · ${provider.url}${active.length ? ` · Active: ${active.join(", ")}` : ""}`);
    setting.addButton(button => button.setButtonText("Edit").onClick(() => new ProviderModal(plugin.app, plugin, provider, refresh).open()));
    setting.addButton(button => button.setButtonText("Remove").setDisabled(active.length > 0).onClick(async () => {
      if (["chat", "embedding"].some(kind => plugin.settings[`${kind}Selection`]?.providerId === provider.id)) {
        new Notice("Select another model before removing this provider.");
        return;
      }
      const previous = plugin.settings.modelProviders;
      plugin.settings.modelProviders = previous.filter(item => item.id !== provider.id);
      try { await plugin.saveSettings(); }
      catch (error) {
        plugin.settings.modelProviders = previous;
        new Notice(`Provider not removed: ${error.message}`, 10000);
        return;
      }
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
        dropdown.addOption(JSON.stringify([provider.id, model]), `${provider.name}: ${model}`);
      }
    }
    dropdown.setValue(JSON.stringify([selection.providerId, selection.model])).onChange(async value => {
      const previous = { ...plugin.settings };
      try {
        const [providerId, model] = JSON.parse(value);
        plugin.settings[`${kind}Selection`] = { providerId, model };
        applyModelSelection(plugin.settings, kind);
        await plugin.saveSettings();
      } catch (error) {
        Object.assign(plugin.settings, previous);
        const restored = previous[`${kind}Selection`];
        dropdown.setValue(JSON.stringify([restored.providerId, restored.model]));
        new Notice(`Model not selected: ${error.message}`, 10000);
      }
    });
  });
}

module.exports = { providersTab, modelSelector };
