const { randomUUID } = require("node:crypto");
const { endpoint } = require("../models/http");

function migrateModelProviders(settings) {
  if (settings.modelProviders !== undefined) return;
  const providers = [];
  for (const kind of ["chat", "embedding"]) {
    const type = settings[`${kind}Provider`];
    const url = settings[`${kind}Url`];
    const key = settings[`${kind}Key`];
    const model = settings[`${kind}Model`];
    let provider = providers.find(item => item.type === type && item.url === url && item.key === key);
    if (!provider) {
      provider = { id: randomUUID(), name: kind === "chat" ? "Current chat" : "Current embedding",
        type, url, key, chatModels: [], embeddingModels: [] };
      providers.push(provider);
    }
    provider[`${kind}Models`].push(model);
    settings[`${kind}Selection`] = { providerId: provider.id, model };
  }
  settings.modelProviders = providers;
}

function applyModelSelection(settings, kind) {
  const selection = settings[`${kind}Selection`];
  const provider = settings.modelProviders.find(item => item.id === selection?.providerId);
  if (!provider || !provider[`${kind}Models`].includes(selection.model)) {
    throw new Error(`The selected ${kind} model is no longer configured.`);
  }
  settings[`${kind}Provider`] = provider.type;
  settings[`${kind}Url`] = provider.url;
  settings[`${kind}Key`] = provider.key;
  settings[`${kind}Model`] = selection.model;
}

function validateProvider(provider, settings) {
  if (!provider.name.trim()) throw new Error("Enter a provider name.");
  if (!["ollama", "openai"].includes(provider.type)) throw new Error("Select a supported API type.");
  endpoint(provider.url, "/");
  for (const kind of ["chat", "embedding"]) {
    const models = provider[`${kind}Models`];
    if (new Set(models).size !== models.length) throw new Error(`Duplicate ${kind} model names are not allowed.`);
    const selection = settings[`${kind}Selection`];
    if (selection?.providerId === provider.id && !models.includes(selection.model) &&
        !(selection.model === "" && models.length)) {
      throw new Error(`Select a different ${kind} model before removing the active one.`);
    }
  }
}

module.exports = { migrateModelProviders, applyModelSelection, validateProvider };
