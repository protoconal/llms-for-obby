const { endpoint, jsonRequest, isOpenRouter } = require("./http");

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// UTF-8 bytes are a sizing heuristic, not a tokenizer or a guaranteed bound.
function estimatedTokens(text) {
  return new TextEncoder().encode(text).length;
}

const CATALOG_TTL_MS = 60 * 60 * 1000;
const CATALOG_FAILURE_TTL_MS = 60 * 1000;

// Time-limited cache of model-catalog lookups, shareable between clients so each chat message or search does
// not download the catalog again. Failed lookups are remembered briefly so an outage is not retried per request.
class CatalogCache {
  constructor(now = Date.now) {
    this.now = now;
    this.entries = new Map();
  }
  load(key, loader) {
    const cached = this.entries.get(key);
    if (cached && cached.expires > this.now()) return cached.promise;
    const entry = { promise: null, expires: Infinity };
    entry.promise = loader().then(result => {
      entry.expires = this.now() + (result.limits ? CATALOG_TTL_MS : CATALOG_FAILURE_TTL_MS);
      return result;
    }, error => { this.entries.delete(key); throw error; });
    this.entries.set(key, entry);
    return entry.promise;
  }
  clear() { this.entries.clear(); }
}

// Published model limits (OpenRouter catalog) and the user-facing warnings about unknown or inexact limits.
class ModelLimits {
  constructor(settings, catalog = new CatalogCache()) {
    this.settings = settings;
    this.warnings = [];
    this.catalog = catalog;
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
    const { limits, warnings } = await this.catalog.load(JSON.stringify([url, model, kind]), async () => {
      let entry;
      try {
        // Public metadata needs no API key or billable inference request.
        const result = await jsonRequest(url);
        if (!Array.isArray(result?.data)) throw new Error("Invalid model catalog.");
        entry = result.data.find(item => item && (item.id === model || item.canonical_slug === model));
        if (!entry) throw new Error("Model not found in catalog.");
      } catch (error) {
        return { limits: null, warnings: [`OpenRouter ${kind} limit discovery failed; using unknown limits and adaptive batching where applicable.`] };
      }
      const context = positiveInteger(entry.context_length);
      return {
        limits: { context, promptTokens: positiveInteger(entry.per_request_limits?.prompt_tokens) },
        warnings: context ? [] : [`OpenRouter ${kind} model context limit is not published; using unknown context limits.`]
      };
    });
    for (const warning of warnings) await this.warn(warning, onLimitWarning);
    return limits;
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

module.exports = { CatalogCache, ModelLimits, positiveInteger, estimatedTokens };
