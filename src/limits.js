const { endpoint, jsonRequest, isOpenRouter } = require("./http");

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// UTF-8 bytes are a sizing heuristic, not a tokenizer or a guaranteed bound.
function estimatedTokens(text) {
  return new TextEncoder().encode(text).length;
}

// Published model limits (OpenRouter catalog) and the user-facing warnings about unknown or inexact limits.
class ModelLimits {
  constructor(settings) {
    this.settings = settings;
    this.warnings = [];
    this.cache = new Map();
  }

  async warn(message, onLimitWarning = null) {
    if (this.warnings.includes(message)) return;
    console.warn(`[LLMs for Obsidian] ${message}`);
    if (typeof onLimitWarning === "function") await onLimitWarning(message);
    this.warnings.push(message);
  }

  async discover(kind, onLimitWarning = null) {
    const s = this.settings;
    const base = kind === "embedding" ? s.embeddingUrl : s.chatUrl;
    const provider = kind === "embedding" ? s.embeddingProvider : s.chatProvider;
    const model = kind === "embedding" ? s.embeddingModel : s.chatModel;
    if (provider === "ollama" || !isOpenRouter(base)) return null;
    const path = kind === "embedding" ? "/embeddings/models" : "/models";
    const url = endpoint(base, path);
    const cacheKey = JSON.stringify([url, model]);
    if (!this.cache.has(cacheKey)) {
      const discovery = (async () => {
        let entry;
        try {
          // Public metadata needs no API key or billable inference request.
          const result = await jsonRequest(url);
          if (!Array.isArray(result?.data)) throw new Error("Invalid model catalog.");
          entry = result.data.find(item => item && (item.id === model || item.canonical_slug === model));
          if (!entry) throw new Error("Model not found in catalog.");
        } catch (error) {
          const warning = `OpenRouter ${kind} limit discovery failed; using unknown limits and adaptive batching where applicable.`;
          await this.warn(warning, onLimitWarning);
          return null;
        }
        const context = positiveInteger(entry.context_length);
        if (!context) await this.warn(`OpenRouter ${kind} model context limit is not published; using unknown context limits.`, onLimitWarning);
        return { context, promptTokens: positiveInteger(entry.per_request_limits?.prompt_tokens) };
      })();
      this.cache.set(cacheKey, discovery);
    }
    return this.cache.get(cacheKey);
  }

  async chatBudget(onLimitWarning = null) {
    const limits = await this.discover("chat", onLimitWarning);
    const configured = positiveInteger(this.settings.chatContextTokens);
    const context = configured && limits?.context ? Math.min(configured, limits.context) : configured || limits?.context;
    if (!context && !limits?.promptTokens) {
      await this.warn("Chat context limit is unknown; automatic compaction is disabled. Set Chat context tokens to enable it.", onLimitWarning);
      return null;
    }
    const reply = positiveInteger(this.settings.chatMaxTokens) || (context ? Math.max(1, Math.floor(context * 0.1)) : 0);
    const contextBudget = context ? Math.floor(context * 0.85) - reply : Infinity;
    return Math.min(contextBudget, limits?.promptTokens || Infinity);
  }
}

module.exports = { ModelLimits, positiveInteger, estimatedTokens };
