const { requestUrl } = require("obsidian");
const { diagnostic } = require("./diagnostics");

function endpoint(base, path) {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Endpoint must be an HTTP(S) URL without credentials, query, or fragment.");
  }
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  return base.slice(0, end) + path;
}

async function jsonRequest(url, method = "GET", body, key = "") {
  const target = new URL(url);
  const context = `${method} ${target.origin}${target.pathname}${body && body.model ? ` (model: ${body.model})` : ""}`;
  const sensitive = [key, ...(body && Array.isArray(body.input) ? body.input : [body && body.input]),
    ...(body && Array.isArray(body.documents) ? body.documents : []),
    ...(body && Array.isArray(body.messages) ? body.messages.map(m => m.content) : [])]
    .filter(value => typeof value === "string" && value.length).sort((a, b) => b.length - a.length);
  const sanitize = value => {
    let text = String(value);
    for (const value of sensitive) {
      text = text.split(value).join("[redacted]");
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped !== value) text = text.split(escaped).join("[redacted]");
    }
    return text.replace(/\s+/g, " ").slice(0, 2000);
  };
  const fail = (message, status) => {
    const error = new Error(sanitize(message));
    if (status !== undefined) error.status = status;
    console.error("[LLMs for Obsidian]", error.message);
    return error;
  };
  const headers = { "Content-Type": "application/json" };
  if (key) {
    const { protocol, hostname } = new URL(url);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
    if (protocol !== "https:" && !loopback) throw new Error("Refusing to send an API key over plain HTTP to a non-local host. Use HTTPS.");
    headers.Authorization = "Bearer " + key;
  }
  let response;
  const started = Date.now();
  const count = Array.isArray(body?.input) ? body.input.length : undefined;
  diagnostic("API request started", { count });
  try {
    response = await requestUrl({
      url, method, headers, body: body === undefined ? undefined : JSON.stringify(body), throw: false
    });
  } catch (error) {
    diagnostic("API request failed", { durationMs: Date.now() - started });
    throw fail(`Request could not complete: ${context}. ${error.message}`);
  }
  diagnostic("API response received", { httpStatus: response.status, durationMs: Date.now() - started, count });
  if (response.status < 200 || response.status >= 300) {
    let detail = response.text;
    if (!detail) {
      try { detail = JSON.stringify(response.json); }
      catch (_) { detail = "Response body was not valid JSON."; }
    }
    throw fail(`Request failed (HTTP ${response.status}): ${context}. ${detail || "No response body. Check endpoint and configuration."}`, response.status);
  }
  try { return response.json; }
  catch (_) {
    throw fail(`Invalid JSON response: ${context} (HTTP ${response.status}).`);
  }
}

function isOpenRouter(base) {
  const url = new URL(base);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    (url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai"));
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// UTF-8 bytes are a sizing heuristic, not a tokenizer or a guaranteed bound.
function estimatedTokens(text) {
  return new TextEncoder().encode(text).length;
}

class ModelClient {
  constructor(settings) {
    this.settings = settings;
    this.embeddingBatchLimit = 512;
    this.limitWarnings = [];
    this.limitCache = new Map();
  }

  warnLimit(message) {
    if (this.limitWarnings.includes(message)) return;
    this.limitWarnings.push(message);
    console.warn(`[LLMs for Obsidian] ${message}`);
  }

  async limits(kind) {
    const s = this.settings;
    const base = kind === "embedding" ? s.embeddingUrl : s.chatUrl;
    const provider = kind === "embedding" ? s.embeddingProvider : s.chatProvider;
    const model = kind === "embedding" ? s.embeddingModel : s.chatModel;
    if (provider === "ollama" || !isOpenRouter(base)) return null;
    const path = kind === "embedding" ? "/embeddings/models" : "/models";
    const url = endpoint(base, path);
    const cacheKey = JSON.stringify([url, model]);
    if (!this.limitCache.has(cacheKey)) {
      const discovery = (async () => {
        try {
          // Public metadata needs no API key or billable inference request.
          const result = await jsonRequest(url);
          if (!Array.isArray(result?.data)) throw new Error("Invalid model catalog.");
          const entry = result.data.find(item => item && (item.id === model || item.canonical_slug === model));
          if (!entry) throw new Error("Model not found in catalog.");
          const context = positiveInteger(entry.context_length);
          if (!context) this.warnLimit(`OpenRouter ${kind} model context limit is not published; using unknown context limits.`);
          return { context, promptTokens: positiveInteger(entry.per_request_limits?.prompt_tokens) };
        } catch (error) {
          const warning = `OpenRouter ${kind} limit discovery failed; using unknown limits and adaptive batching where applicable.`;
          this.warnLimit(warning);
          return null;
        }
      })();
      this.limitCache.set(cacheKey, discovery);
    }
    return this.limitCache.get(cacheKey);
  }

  async embed(texts, inputType = "document") {
    if (!texts.length) return [];
    const limits = await this.limits("embedding");
    if (this.settings.embeddingProvider !== "ollama") {
      this.warnLimit("Remote embedding providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.");
    }
    if (limits?.context && texts.some(text => estimatedTokens(text) >= limits.context)) {
      this.warnLimit(`An embedding input's UTF-8 byte-based token estimate reaches the published ${limits.context}-token model context; this estimate is not exact and the routed provider may have a different limit.`);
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
        vectors.push(...await this.embedBatch(batch, inputType));
        start += batch.length;
      } catch (error) {
        const batchLimitError = error.status === 413 || (error.status === 400 &&
          /(?:too many (?:inputs|documents|items)|(?:batch|input array|number of (?:inputs|documents|items)|total (?:input )?tokens)[^.]{0,100}(?:limit|maximum|max|exceed|too (?:large|many))|(?:limit|maximum|max)[^.]{0,100}(?:batch|documents|inputs|total (?:input )?tokens))/i.test(error.message));
        if (!batchLimitError || batch.length <= 1) throw error;
        this.embeddingBatchLimit = Math.max(1, Math.floor(batch.length / 2));
        diagnostic("Embedding request limit detected; retrying smaller batches", { batchSize: this.embeddingBatchLimit });
      }
    }
    return vectors;
  }

  async embedBatch(texts, inputType) {
    const s = this.settings;
    let vectors;
    if (s.embeddingProvider === "ollama") {
      const result = await jsonRequest(endpoint(s.embeddingUrl, "/api/embed"), "POST",
        { model: s.embeddingModel, input: texts, truncate: false }, s.embeddingKey);
      vectors = result.embeddings;
    } else {
      const openRouterZdr = isOpenRouter(s.embeddingUrl);
      const result = await jsonRequest(endpoint(s.embeddingUrl, "/embeddings"), "POST",
        { model: s.embeddingModel, input: texts,
          ...(/^(?:perplexity\/)?pplx-embed-v2-/.test(s.embeddingModel) && { input_type: inputType }),
          ...(openRouterZdr && { provider: { zdr: true } }) }, s.embeddingKey);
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

  async chat(messages) {
    const s = this.settings;
    const maxTokens = Number.isSafeInteger(s.chatMaxTokens) && s.chatMaxTokens > 0 ? s.chatMaxTokens : 0;
    const limits = await this.limits("chat");
    if (s.chatProvider !== "ollama") {
      this.warnLimit("Remote chat providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.");
    }
    if (limits?.context) {
      const estimate = messages.reduce((sum, message) =>
        sum + estimatedTokens(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")), 0);
      if (estimate + maxTokens >= limits.context) {
        this.warnLimit(`The chat input's UTF-8 byte-based token estimate plus requested reply reaches the published ${limits.context}-token model context; the estimate excludes message framing, is not exact, and the routed provider may have a different limit.`);
      }
    }
    let content;
    if (s.chatProvider === "ollama") {
      const result = await jsonRequest(endpoint(s.chatUrl, "/api/chat"), "POST",
        { model: s.chatModel, messages, stream: false, truncate: false, shift: false, ...(maxTokens && { options: { num_predict: maxTokens } }) }, s.chatKey);
      content = result.message && result.message.content;
    } else {
      const openRouterZdr = isOpenRouter(s.chatUrl);
      const result = await jsonRequest(endpoint(s.chatUrl, "/chat/completions"), "POST",
        { model: s.chatModel, messages, stream: false, ...(maxTokens && { max_tokens: maxTokens }),
          ...(openRouterZdr && { provider: { zdr: true } }) }, s.chatKey);
      content = result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content;
    }
    if (typeof content !== "string" || !content.trim()) throw new Error("Chat endpoint returned no text.");
    return content;
  }
}

module.exports = { endpoint, jsonRequest, ModelClient };
