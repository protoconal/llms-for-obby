const { endpoint, jsonRequest } = require("./http");
const { CatalogCache, ModelLimits } = require("./limits");
const { EmbeddingClient } = require("./embeddings");
const { runChat } = require("../chat/chat-loop");
const { chatInputEstimate, getToolDefinitions } = require("../tools/tools");

// Chat and embedding access for the configured providers. The work lives in focused modules:
// http (requests), limits (published limits and budgets), embeddings (batching), tools and chat-loop (tool calling).
class ModelClient {
  // Pass a shared CatalogCache so the OpenRouter model catalog is fetched once per TTL, not once per client.
  constructor(settings, catalog = undefined) {
    this.settings = settings;
    this.modelLimits = new ModelLimits(settings, catalog);
    this.embeddings = new EmbeddingClient(settings, this.modelLimits);
  }
  get limitWarnings() { return this.modelLimits.warnings; }
  limits(kind, onLimitWarning = null) { return this.modelLimits.discover(kind, onLimitWarning); }
  chatBudget(onLimitWarning = null) { return this.modelLimits.chatBudget(onLimitWarning); }
  embed(texts, inputType = "document") { return this.embeddings.embed(texts, inputType); }
  chat(messages, options = {}) { return runChat(this.settings, this.modelLimits, messages, options); }
}

module.exports = { endpoint, jsonRequest, ModelClient, CatalogCache, chatInputEstimate, getToolDefinitions };
