const { randomUUID } = require("node:crypto");
const { endpoint, jsonRequest, isOpenRouter } = require("../models/http");
const { environmentKey } = require("./env-keys");

const MODEL_KINDS = ["chat", "embedding"];

// Dropdown value for one provider/model pair.
function modelChoiceValue(providerId, model) {
  return JSON.stringify([providerId, model]);
}

// Selects the pair encoded by modelChoiceValue and saves. All settings are restored if anything fails.
async function selectModel(plugin, kind, value) {
  const settings = plugin.settings;
  const previous = { ...settings };
  try {
    const [providerId, model] = JSON.parse(value);
    settings[`${kind}Selection`] = { providerId, model };
    applyModelSelection(settings, kind);
    await plugin.saveSettings();
  } catch (error) {
    Object.assign(settings, previous);
    throw error;
  }
}

function migrateModelProviders(settings) {
  if (settings.modelProviders !== undefined) return;
  const providers = [];
  for (const kind of MODEL_KINDS) {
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
  settings[`${kind}Key`] = provider.key || environmentKey(kind, provider.url);
  settings[`${kind}Model`] = selection.model;
}

function validateProvider(provider, settings) {
  if (!provider.name.trim()) throw new Error("Enter a provider name.");
  if (!["ollama", "openai"].includes(provider.type)) throw new Error("Select a supported API type.");
  endpoint(provider.url, "/");
  for (const kind of MODEL_KINDS) {
    const models = provider[`${kind}Models`];
    if (new Set(models).size !== models.length) throw new Error(`Duplicate ${kind} model names are not allowed.`);
    const selection = settings[`${kind}Selection`];
    if (selection?.providerId === provider.id && !models.includes(selection.model) &&
        !(selection.model === "" && models.length)) {
      throw new Error(`Select a different ${kind} model before removing the active one.`);
    }
  }
}

function extractModelIds(items, field = "id") {
  if (!Array.isArray(items)) return null;
  const ids = items
    .map(item => (item && typeof item[field] === "string" ? item[field].trim() : ""))
    .filter(Boolean);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

async function fetchProviderModels(provider) {
  if (!provider || typeof provider !== "object") throw new Error("Invalid provider.");
  if (!["ollama", "openai"].includes(provider.type)) throw new Error("Unsupported provider API type.");
  if (provider.type === "ollama") {
    const result = await jsonRequest(endpoint(provider.url, "/api/tags"), "GET", undefined, provider.key || "");
    const models = extractModelIds(result?.models, "name");
    if (!models) throw new Error("Provider returned an unexpected model list format.");
    if (!models.length) throw new Error("No models were returned by this Ollama endpoint.");
    return { chat: models, embedding: models };
  }
  const result = await jsonRequest(endpoint(provider.url, "/models"), "GET", undefined, provider.key || "");
  const chat = extractModelIds(result?.data, "id");
  if (!chat) throw new Error("Provider returned an unexpected model list format.");
  let embedding = chat;
  if (isOpenRouter(provider.url)) {
    try {
      const embedResult = await jsonRequest(endpoint(provider.url, "/embeddings/models"), "GET", undefined, provider.key || "");
      const embedIds = extractModelIds(embedResult?.data, "id");
      if (embedIds?.length) embedding = embedIds;
    } catch (_) {
      // Fall back to the main OpenRouter /models list if /embeddings/models is unavailable.
    }
  }
  if (!chat.length && !embedding.length) throw new Error("No models were returned by this endpoint.");
  return { chat, embedding };
}

module.exports = { MODEL_KINDS, migrateModelProviders, applyModelSelection, validateProvider, fetchProviderModels,
  modelChoiceValue, selectModel };
