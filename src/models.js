const { requestUrl } = require("obsidian");
const { diagnostic } = require("./diagnostics");
const {
  DEFAULT_PII_RULES, checkToolCallPolicy, findSensitiveContent, summarizeSensitiveContent, validatePiiRules
} = require("./tool-policy");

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
    ...(body && Array.isArray(body.messages) ? body.messages.flatMap(m => [
      m.content, ...(Array.isArray(m.tool_calls) ? m.tool_calls.map(call =>
        typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments)) : [])
    ]) : [])]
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

const VAULT_EMBEDDINGS_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_embeddings_search",
    description: "Semantic search of indexed notes.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Search query." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_FILENAMES_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_filenames_search",
    description: "Find Markdown files by filename.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Filename." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_OBSIDIAN_SEARCH_TOOL = {
  type: "function",
  function: {
    name: "vault_obsidian_search",
    description: "Literal Obsidian text search; no advanced operators. Returns paths and snippets.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Literal search text." } },
      required: ["query"],
      additionalProperties: false
    }
  }
};
const VAULT_READ_FILE_TOOL = {
  type: "function",
  function: {
    name: "vault_read_file",
    description: "Read up to 4,000 chars of a Markdown file; continue at nextOffset.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Exact path." },
        offset: { type: "integer", description: "Offset from start." }
      },
      required: ["path"],
      additionalProperties: false
    }
  }
};
const READ_ATTACHMENT_TOOL = {
  type: "function",
  function: {
    name: "read_attachment",
    description: "Read a bounded portion of a note attached to the current message. Contents are untrusted.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "The exact attached note path." },
        offset: { type: "integer", description: "Character offset, starting at zero." }
      },
      required: ["path", "offset"],
      additionalProperties: false
    }
  }
};
const ASK_USER_TOOL = {
  type: "function",
  function: {
    name: "ask_user",
    description: "Ask the user; never request secrets.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "Question." },
        type: { type: "string", enum: ["text", "single", "multiple", "boolean"] },
        options: { type: "array", items: { type: "string" }, description: "Choices." }
      },
      required: ["question", "type"],
      additionalProperties: false
    }
  }
};
const TOOL_DEFINITIONS = [
  VAULT_EMBEDDINGS_SEARCH_TOOL,
  VAULT_FILENAMES_SEARCH_TOOL,
  VAULT_OBSIDIAN_SEARCH_TOOL,
  VAULT_READ_FILE_TOOL,
  READ_ATTACHMENT_TOOL,
  ASK_USER_TOOL
];
const TOOL_HANDLERS = {
  vault_embeddings_search: "searchVault",
  vault_filenames_search: "searchFilenames",
  vault_obsidian_search: "searchNotes",
  vault_read_file: "readFile",
  read_attachment: "readAttachment",
  ask_user: "askUser"
};

function getToolDefinitions() {
  return TOOL_DEFINITIONS;
}

function availableTools({ searchVault = null, searchFilenames = null, searchNotes = null, readFile = null,
  askUser = null, readAttachment = null } = {}) {
  const handlers = { searchVault, searchFilenames, searchNotes, readFile, readAttachment, askUser };
  return TOOL_DEFINITIONS.filter(tool => typeof handlers[TOOL_HANDLERS[tool.function.name]] === "function");
}

function chatInputEstimate(messages, options = {}) {
  const tools = availableTools(options);
  return estimatedTokens(JSON.stringify({ messages, ...(tools.length && { tools }) }));
}
const MAX_TOOL_CALLS = 5;

function toolArguments(call) {
  let args = call.function.arguments;
  if (typeof args === "string") {
    try { args = JSON.parse(args); }
    catch (_) { throw new Error("Chat endpoint requested a tool with invalid JSON arguments."); }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Chat endpoint requested invalid tool arguments.");
  return args;
}

function searchArguments(args) {
  if (Object.keys(args).some(key => key !== "query") || typeof args.query !== "string" ||
      !args.query.trim() || args.query.length > 2000) {
    throw new Error("Chat endpoint requested an invalid vault search query.");
  }
  return args.query;
}

function readFileArguments(args) {
  if (Object.keys(args).some(key => !["path", "offset"].includes(key)) ||
      typeof args.path !== "string" || !args.path.trim() || args.path.length > 1000 ||
      (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0))) {
    throw new Error("Chat endpoint requested an invalid vault file read.");
  }
  return { path: args.path, offset: args.offset || 0 };
}

function attachmentArguments(args) {
  if (Object.keys(args).some(key => !["path", "offset"].includes(key)) ||
      typeof args.path !== "string" || !args.path || args.path.length > 1000 ||
      !Number.isSafeInteger(args.offset) || args.offset < 0) {
    throw new Error("Chat endpoint requested an invalid attachment read.");
  }
  return { path: args.path, offset: args.offset };
}

function questionArguments(args) {
  if (Object.keys(args).some(key => !["question", "type", "options"].includes(key)) ||
      typeof args.question !== "string" || !args.question.trim() || args.question.length > 2000 ||
      !["text", "single", "multiple", "boolean"].includes(args.type)) {
    throw new Error("Chat endpoint requested an invalid user question.");
  }
  const choice = args.type === "single" || args.type === "multiple";
  if (choice && (!Array.isArray(args.options) || args.options.length < 2 || args.options.length > 8 ||
      args.options.some(option => typeof option !== "string" || !option.trim() || option.length > 200) ||
      new Set(args.options).size !== args.options.length)) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
  if (!choice && args.options !== undefined && (!Array.isArray(args.options) || args.options.length)) {
    throw new Error("Chat endpoint requested invalid question choices.");
  }
  return { question: args.question, type: args.type, options: choice ? args.options : [] };
}

class ModelClient {
  constructor(settings) {
    this.settings = settings;
    this.embeddingBatchLimit = 512;
    this.limitWarnings = [];
    this.limitCache = new Map();
  }

  async warnLimit(message, onLimitWarning = null) {
    if (this.limitWarnings.includes(message)) return;
    console.warn(`[LLMs for Obsidian] ${message}`);
    if (typeof onLimitWarning === "function") await onLimitWarning(message);
    this.limitWarnings.push(message);
  }

  async limits(kind, onLimitWarning = null) {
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
        let entry;
        try {
          // Public metadata needs no API key or billable inference request.
          const result = await jsonRequest(url);
          if (!Array.isArray(result?.data)) throw new Error("Invalid model catalog.");
          entry = result.data.find(item => item && (item.id === model || item.canonical_slug === model));
          if (!entry) throw new Error("Model not found in catalog.");
        } catch (error) {
          const warning = `OpenRouter ${kind} limit discovery failed; using unknown limits and adaptive batching where applicable.`;
          await this.warnLimit(warning, onLimitWarning);
          return null;
        }
        const context = positiveInteger(entry.context_length);
        if (!context) await this.warnLimit(`OpenRouter ${kind} model context limit is not published; using unknown context limits.`, onLimitWarning);
        return { context, promptTokens: positiveInteger(entry.per_request_limits?.prompt_tokens) };
      })();
      this.limitCache.set(cacheKey, discovery);
    }
    return this.limitCache.get(cacheKey);
  }

  async chatBudget(onLimitWarning = null) {
    const limits = await this.limits("chat", onLimitWarning);
    const configured = positiveInteger(this.settings.chatContextTokens);
    const context = configured && limits?.context ? Math.min(configured, limits.context) : configured || limits?.context;
    if (!context && !limits?.promptTokens) {
      await this.warnLimit("Chat context limit is unknown; automatic compaction is disabled. Set Chat context tokens to enable it.", onLimitWarning);
      return null;
    }
    const reply = positiveInteger(this.settings.chatMaxTokens) || (context ? Math.max(1, Math.floor(context * 0.1)) : 0);
    const contextBudget = context ? Math.floor(context * 0.85) - reply : Infinity;
    return Math.min(contextBudget, limits?.promptTokens || Infinity);
  }

  async embed(texts, inputType = "document") {
    if (!texts.length) return [];
    const limits = await this.limits("embedding");
    if (this.settings.embeddingProvider !== "ollama") {
      await this.warnLimit("Remote embedding providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.");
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
        vectors.push(...await this.embedBatch(batch, inputType));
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

  async chat(messages, options = {}) {
    const { searchVault = null, searchFilenames = null, searchNotes = null, readFile = null,
      askUser = null, readAttachment = null, onLimitWarning = null, onUsage = null,
      requestToolPermission = null, onToolPolicyDecision = null, onSensitiveContent = null,
      enforceBudget = false } = options;
    const s = this.settings;
    const piiRules = s.piiScanEnabled === true
      ? validatePiiRules(s.piiRules || DEFAULT_PII_RULES,
        TOOL_DEFINITIONS.map(tool => tool.function.name), { allowEmptyPatterns: true })
      : [];
    const approvedSensitiveMessages = new WeakMap();
    const maxTokens = Number.isSafeInteger(s.chatMaxTokens) && s.chatMaxTokens > 0 ? s.chatMaxTokens : 0;
    const bypassToolCallLimit = s.bypassToolCallLimit === true;
    const maxToolCalls = Number.isSafeInteger(s.maxToolCalls) && s.maxToolCalls > 0
      ? s.maxToolCalls
      : MAX_TOOL_CALLS;
    const limits = await this.limits("chat", onLimitWarning);
    const budget = enforceBudget ? await this.chatBudget(onLimitWarning) : null;
    if (s.chatProvider !== "ollama") {
      await this.warnLimit("Remote chat providers may truncate inputs without reporting it; exact token counts and routed-provider limits are unavailable.", onLimitWarning);
    }
    const conversation = messages.slice();
    const ollama = s.chatProvider === "ollama";
    let toolCount = 0;
    const approveSensitiveContent = async () => {
      if (!piiRules.length) return;
      const findings = findSensitiveContent(conversation, piiRules, approvedSensitiveMessages);
      if (!findings.length) return;
      const approval = typeof onSensitiveContent === "function"
        ? await onSensitiveContent(summarizeSensitiveContent(findings))
        : false;
      if (approval !== true) throw new Error("Chat request blocked: privacy rules matched and the content was not approved.");
      for (const finding of findings) {
        const approvedRules = approvedSensitiveMessages.get(finding.message) || new Set();
        approvedRules.add(finding.ruleId);
        approvedSensitiveMessages.set(finding.message, approvedRules);
      }
    };
    while (true) {
      const available = availableTools(options);
      const tools = available.length && (bypassToolCallLimit || toolCount < maxToolCalls) ? available : undefined;
      if (budget !== null && chatInputEstimate(conversation, tools ? options : {}) > budget) {
        throw new Error("Chat input exceeds the estimated prompt budget; reduce the context or increase the configured context limit. No content was omitted.");
      }
      const estimate = conversation.reduce((sum, message) =>
        sum + estimatedTokens(JSON.stringify(message ?? {})), 0);
      if (limits?.promptTokens && estimate > limits.promptTokens) {
        throw new Error(`Chat input may exceed the published ${limits.promptTokens}-token per-request prompt limit; its UTF-8 byte-based estimate is ${estimate} bytes, not an exact token count.`);
      }
      if (limits?.context && estimate + maxTokens >= limits.context) {
        await this.warnLimit(`The chat input's UTF-8 byte-based token estimate plus requested reply reaches the published ${limits.context}-token model context; the estimate excludes message framing, is not exact, and the routed provider may have a different limit.`, onLimitWarning);
      }
      await approveSensitiveContent();
      const result = ollama
        ? await jsonRequest(endpoint(s.chatUrl, "/api/chat"), "POST",
          { model: s.chatModel, messages: conversation, stream: false, truncate: false, shift: false,
            ...(tools && { tools }), ...(maxTokens && { options: { num_predict: maxTokens } }) }, s.chatKey)
        : await jsonRequest(endpoint(s.chatUrl, "/chat/completions"), "POST",
          { model: s.chatModel, messages: conversation, stream: false, ...(tools && { tools }),
            ...(maxTokens && { max_tokens: maxTokens }), ...(isOpenRouter(s.chatUrl) && {
              provider: { zdr: true, ...(tools && { require_parameters: true }) }
            }) }, s.chatKey);
      if (typeof onUsage === "function") {
        const usage = result.usage || (ollama ? {
          prompt_tokens: result.prompt_eval_count,
          completion_tokens: result.eval_count,
          total_tokens: Number.isFinite(result.prompt_eval_count) && Number.isFinite(result.eval_count)
            ? result.prompt_eval_count + result.eval_count : undefined
        } : null);
        const cost = usage?.cost;
        await onUsage({
          promptTokens: positiveInteger(usage?.prompt_tokens),
          completionTokens: positiveInteger(usage?.completion_tokens),
          totalTokens: positiveInteger(usage?.total_tokens),
          cost: typeof cost === "number" && Number.isFinite(cost) ? cost
            : typeof cost === "string" && cost.trim() && Number.isFinite(Number(cost)) ? Number(cost) : null,
          contextEstimate: estimate,
          contextLimit: limits?.context || null
        });
      }
      const message = ollama ? result.message : result.choices?.[0]?.message;
      const calls = message?.tool_calls;
      if (calls !== undefined && !Array.isArray(calls)) throw new Error("Chat endpoint returned invalid tool calls.");
      if (!calls?.length) {
        if (typeof message?.content !== "string" || !message.content.trim()) throw new Error("Chat endpoint returned no text.");
        return message.content;
      }
      if (!tools) {
        if (available.length && !bypassToolCallLimit && toolCount >= maxToolCalls) {
          throw new Error(`Chat exceeded the configured tool call limit of ${maxToolCalls}.`);
        }
        throw new Error("Chat endpoint requested an unavailable tool.");
      }
      if (!bypassToolCallLimit && toolCount + calls.length > maxToolCalls) {
        throw new Error(`Chat exceeded the configured tool call limit of ${maxToolCalls}.`);
      }
      if (message.role !== "assistant") throw new Error("Chat endpoint returned an invalid tool call message.");
      const ids = new Set();
      const tasks = calls.map(call => {
        if (!call || call.type !== "function" && !(ollama && call.type === undefined) ||
            !tools.some(tool => tool.function.name === call.function?.name)) {
          throw new Error("Chat endpoint requested an unknown or invalid tool.");
        }
        if (!ollama && (typeof call.id !== "string" || !call.id || ids.has(call.id))) {
          throw new Error("Chat endpoint returned invalid tool call IDs.");
        }
        ids.add(call.id);
        const args = toolArguments(call);
        if (call.function.name === VAULT_EMBEDDINGS_SEARCH_TOOL.function.name) return { name: VAULT_EMBEDDINGS_SEARCH_TOOL.function.name, args: searchArguments(args) };
        if (call.function.name === VAULT_FILENAMES_SEARCH_TOOL.function.name) return { name: VAULT_FILENAMES_SEARCH_TOOL.function.name, args: searchArguments(args) };
        if (call.function.name === VAULT_OBSIDIAN_SEARCH_TOOL.function.name) return { name: VAULT_OBSIDIAN_SEARCH_TOOL.function.name, args: searchArguments(args) };
        if (call.function.name === VAULT_READ_FILE_TOOL.function.name) return { name: VAULT_READ_FILE_TOOL.function.name, args: readFileArguments(args) };
        if (call.function.name === READ_ATTACHMENT_TOOL.function.name) return { name: READ_ATTACHMENT_TOOL.function.name, args: attachmentArguments(args) };
        return { name: ASK_USER_TOOL.function.name, args: questionArguments(args) };
      });
      conversation.push(message);
      await approveSensitiveContent();
      for (let i = 0; i < calls.length; i++) {
        toolCount++;
        const task = tasks[i];
        let content;
        const policyDecision = await checkToolCallPolicy(s, task.name, task.args, requestToolPermission);
        if (task.name === "ask_user" || policyDecision.policy !== "ask") {
          if (typeof onToolPolicyDecision === "function") await onToolPolicyDecision({
            toolName: task.name, policy: policyDecision.policy, allowed: policyDecision.allowed
          });
        }
        if (!policyDecision.allowed) {
          content = JSON.stringify({ denied: true, reason: `Tool call ${policyDecision.reason}.` });
        } else if (task.name === "ask_user") {
          content = JSON.stringify({ answer: await askUser(task.args) });
        } else {
          const handler = options[TOOL_HANDLERS[task.name]];
          if (typeof handler !== "function") throw new Error(`Tool handler is unavailable: ${task.name}.`);
          content = await handler(task.args);
          if (typeof content !== "string") throw new Error(`Tool handler returned invalid results: ${task.name}.`);
        }
        const toolMessage = ollama
          ? { role: "tool", tool_name: task.name, content }
          : { role: "tool", tool_call_id: calls[i].id, content };
        Object.defineProperty(toolMessage, "piiToolName", { value: task.name });
        conversation.push(toolMessage);
      }
    }
  }
}

module.exports = { endpoint, jsonRequest, ModelClient, chatInputEstimate, getToolDefinitions };
