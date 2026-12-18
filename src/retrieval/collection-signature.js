// A collection is bound to the embedding provider, URL, model and vector dimensions that built it.
class CollectionMismatchError extends Error {
  constructor() {
    super("Collection uses a different embedding provider, URL, model or vector dimension; choose a new collection.");
    this.name = "CollectionMismatchError";
  }
}

function signatureOf(settings) {
  return JSON.stringify([settings.embeddingProvider, settings.embeddingUrl, settings.embeddingModel]);
}

// Embedding details recorded for a stored collection, and whether they match the current settings.
function describeEmbedding(storedSignature, currentSignature, dimensions) {
  const [provider, url, model] = JSON.parse(storedSignature);
  return { provider, url, model, dimensions, matches: storedSignature === currentSignature };
}

module.exports = { CollectionMismatchError, signatureOf, describeEmbedding };
