const { ModelLimits } = require("./limits");
const { EmbeddingClient } = require("./embeddings");
const { runChat } = require("../chat/loop/chat-loop");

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
  embed(texts, inputType = "document", options = {}) { return this.embeddings.embed(texts, inputType, options); }
  chat(messages, options = {}) { return runChat(this.settings, this.modelLimits, messages, options); }
}

module.exports = { ModelClient };
