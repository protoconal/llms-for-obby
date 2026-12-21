const { diagnostic } = require("../shared/diagnostics");
const { endpoint, jsonRequest, isOpenRouter, requestOptionsFor } = require("./http");
const { estimatedTokens } = require("./limits");
const { EMBEDDING_BATCH_SIZE } = require("../shared/constants");

// Batched embedding requests that shrink their batch size when a provider reports a request limit.
class EmbeddingClient {
  constructor(settings, limits) {
    this.settings = settings;
    this.limits = limits;
    this.embeddingBatchLimit = EMBEDDING_BATCH_SIZE;
  }

  async embed(texts, inputType = "document", { signal } = {}) {
    if (!texts.length) return [];
    const limits = await this.limits.discover("embedding");
    if (this.settings.embeddingProvider !== "ollama") {
      await this.limits.warn("Remote embedding providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.");
    }
    for (const text of texts) {
      const estimate = estimatedTokens(text);
      if (limits?.promptTokens && estimate > limits.promptTokens) {
        throw new Error(`Embedding input may exceed the published ${limits.promptTokens}-token per-request prompt limit; its UTF-8 byte-based estimate is ${estimate} bytes, not an exact token count.`);
      }
      if (limits?.context && estimate >= limits.context) {
        throw new Error(`Embedding input may exceed the published ${limits.context}-token model context; its UTF-8 byte-based estimate is ${estimate} bytes, not an exact token count.`);
      }
    }
    const vectors = [];
    for (let start = 0; start < texts.length;) {
      let end = start, estimated = 0;
      while (end < texts.length && end - start < this.embeddingBatchLimit) {
        const next = estimatedTokens(texts[end]);
        if (end > start && limits?.promptTokens && estimated + next > limits.promptTokens) break;
        estimated += next;
        end++;
      }
      const batch = texts.slice(start, end);
      try {
        vectors.push(...await this.embedBatch(batch, inputType, signal));
        start += batch.length;
      } catch (error) {
        const batchLimitError = error.status === 413 || (error.status === 400 &&
          /(?:input total size exceeds (?:the )?maximum number of allowed tokens|too many (?:inputs|documents|items)|(?:batch|input array|number of (?:inputs|documents|items)|total (?:input )?tokens)[^.]{0,100}(?:limit|maximum|max|exceed|too (?:large|many))|(?:limit|maximum|max)[^.]{0,100}(?:batch|documents|inputs|total (?:input )?tokens))/i.test(error.message));
        if (!batchLimitError || batch.length <= 1) throw error;
        this.embeddingBatchLimit = Math.max(1, Math.floor(batch.length / 2));
        diagnostic("Embedding request limit detected; retrying smaller batches", { batchSize: this.embeddingBatchLimit });
      }
    }
    return vectors;
  }

  async embedBatch(texts, inputType, signal) {
    const s = this.settings;
    const options = requestOptionsFor(s, signal);
    let vectors;
    if (s.embeddingProvider === "ollama") {
      const result = await jsonRequest(endpoint(s.embeddingUrl, "/api/embed"), "POST",
        { model: s.embeddingModel, input: texts, truncate: false }, s.embeddingKey, options);
      vectors = result.embeddings;
    } else {
      const openRouterZdr = isOpenRouter(s.embeddingUrl);
      const result = await jsonRequest(endpoint(s.embeddingUrl, "/embeddings"), "POST",
        { model: s.embeddingModel, input: texts,
          ...(/^(?:perplexity\/)?pplx-embed-v2-/.test(s.embeddingModel) && { input_type: inputType }),
          ...(openRouterZdr && { provider: { zdr: true } }) }, s.embeddingKey, options);
      if (Array.isArray(result.data)) {
        const indexed = result.data.some(item => item && item.index !== undefined);
        if (indexed && (result.data.length !== texts.length ||
            result.data.some(item => !item || !Number.isInteger(item.index) || item.index < 0 || item.index >= texts.length) ||
            new Set(result.data.map(item => item.index)).size !== texts.length)) {
          throw new Error("Embedding endpoint returned invalid vectors.");
        }
        vectors = result.data.slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map(x => x?.embedding);
      }
    }
    if (!Array.isArray(vectors) || vectors.length !== texts.length ||
        vectors.some(v => !Array.isArray(v) || !v.length || v.some(n => !Number.isFinite(n)))) {
      throw new Error("Embedding endpoint returned invalid vectors.");
    }
    return vectors;
  }
}

module.exports = { EmbeddingClient };
