const { requestUrl } = require("obsidian");
const { diagnostic } = require("../shared/diagnostics");
const { LOOPBACK_HOSTS } = require("../shared/constants");

const MIN_REDACTED_LENGTH = 4;

// Strings to redact from error text. Built only when a request fails; very short fragments are skipped
// because redacting them would garble the message without protecting anything.
function sensitiveValues(key, body) {
  return [key, ...(body && Array.isArray(body.input) ? body.input : [body && body.input]),
    ...(body && Array.isArray(body.documents) ? body.documents : []),
    ...(body && Array.isArray(body.messages) ? body.messages.flatMap(m => [
      m.content, ...(Array.isArray(m.tool_calls) ? m.tool_calls.map(call =>
        typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments)) : [])
    ]) : [])]
    .filter(value => typeof value === "string" && value.length && (value === key || value.length >= MIN_REDACTED_LENGTH))
    .sort((a, b) => b.length - a.length);
}

function redactError(value, key, body) {
  let text = String(value);
  for (const sensitive of sensitiveValues(key, body)) {
    text = text.split(sensitive).join("[redacted]");
    const escaped = JSON.stringify(sensitive).slice(1, -1);
    if (escaped !== sensitive) text = text.split(escaped).join("[redacted]");
  }
  return text.replace(/\s+/g, " ").slice(0, 2000);
}

function requestContext(method, target, body) {
  return `${method} ${target.origin}${target.pathname}${body && body.model ? ` (model: ${body.model})` : ""}`;
}

function requestHeaders(target, key) {
  const headers = { "Content-Type": "application/json" };
  if (key) {
    if (target.protocol !== "https:" && !LOOPBACK_HOSTS.includes(target.hostname)) {
      throw new Error("Refusing to send an API key over plain HTTP to a non-local host. Use HTTPS.");
    }
    headers.Authorization = "Bearer " + key;
  }
  return headers;
}

function endpoint(base, path) {
  parseBaseUrl(base);
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  return base.slice(0, end) + path;
}

// Provider base URLs must be plain http(s) URLs without credentials, query or fragment.
function parseBaseUrl(base, label = "Endpoint") {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} must be an HTTP(S) URL without credentials, query, or fragment.`);
  }
  return url;
}

async function jsonRequest(url, method = "GET", body, key = "") {
  const target = new URL(url);
  const context = requestContext(method, target, body);
  const fail = (message, status) => {
    const error = new Error(redactError(message, key, body));
    if (status !== undefined) error.status = status;
    console.error("[LLMs for Obsidian]", error.message);
    return error;
  };
  const headers = requestHeaders(target, key);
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

const MAX_STREAM_BYTES = 16 * 1024 * 1024;

async function streamChatRequest(url, body, key = "", ollama = false, onDelta = null) {
  if (typeof fetch !== "function") throw new Error("Streaming requires fetch, which is unavailable in this environment.");
  const target = new URL(url);
  const context = requestContext("POST", target, body);
  const headers = requestHeaders(target, key);
  const started = Date.now();
  diagnostic("API stream started", {});
  let response;
  try {
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }) });
  } catch (error) {
    diagnostic("API stream failed", { durationMs: Date.now() - started });
    // eslint-disable-next-line preserve-caught-error -- like jsonRequest, pass on only the message, not the original error object
    throw new Error(redactError(`Request could not complete: ${context}. ${error.message}`, key, body));
  }
  if (!response.ok) {
    let detail = "";
    try { detail = redactError(await response.text(), key, body).slice(0, 500); }
    catch (_) { /* ignore unreadable error body */ }
    const error = new Error(`Request failed (HTTP ${response.status}): ${context}. ${detail || "No response body."}`);
    error.status = response.status;
    throw error;
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    throw new Error(`Streaming response body unavailable: ${context}.`);
  }

  let content = "";
  let reasoning = "";
  let finishReason = null;
  let usage = null;
  let promptEvalCount;
  let evalCount;
  const openAiToolCalls = new Map();
  const ollamaToolCalls = [];
  const addDelta = (reasoningChunk, contentChunk) => {
    if (reasoningChunk) reasoning += reasoningChunk;
    if (contentChunk) content += contentChunk;
    if ((reasoningChunk || contentChunk) && typeof onDelta === "function") {
      onDelta({ reasoning: reasoningChunk, content: contentChunk });
    }
  };

  const handleOpenAiEvent = data => {
    const trimmed = data.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch (_) { return; }
    if (parsed.usage) usage = parsed.usage;
    const choice = parsed.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    const reasoningChunk = typeof delta.reasoning === "string" ? delta.reasoning
      : typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
    const contentChunk = typeof delta.content === "string" ? delta.content : "";
    addDelta(reasoningChunk, contentChunk);
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : openAiToolCalls.size;
        const entry = openAiToolCalls.get(idx) || { id: "", type: "function", function: { name: "", arguments: "" } };
        if (typeof tc.id === "string" && tc.id) entry.id = tc.id;
        if (typeof tc.type === "string" && tc.type) entry.type = tc.type;
        if (typeof tc.function?.name === "string") entry.function.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") entry.function.arguments += tc.function.arguments;
        openAiToolCalls.set(idx, entry);
      }
    }
  };

  const handleOllamaLine = line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch (_) { return; }
    if (parsed.done_reason) finishReason = parsed.done_reason;
    if (Number.isFinite(parsed.prompt_eval_count)) promptEvalCount = parsed.prompt_eval_count;
    if (Number.isFinite(parsed.eval_count)) evalCount = parsed.eval_count;
    const msg = parsed.message || {};
    const reasoningChunk = typeof msg.thinking === "string" ? msg.thinking : "";
    const contentChunk = typeof msg.content === "string" ? msg.content : "";
    addDelta(reasoningChunk, contentChunk);
    if (Array.isArray(msg.tool_calls)) ollamaToolCalls.push(...msg.tool_calls);
  };
  const handleLine = line => {
    if (ollama) handleOllamaLine(line);
    else if (line.startsWith("data:")) handleOpenAiEvent(line.slice(5));
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_STREAM_BYTES) throw new Error(`Streaming response exceeded ${MAX_STREAM_BYTES} bytes.`);
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      handleLine(buffer);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) { /* reader already released */ }
  }
  diagnostic("API stream completed", { httpStatus: response.status, durationMs: Date.now() - started });

  if (ollama) {
    return {
      message: {
        role: "assistant",
        content,
        ...(reasoning && { thinking: reasoning }),
        ...(ollamaToolCalls.length && { tool_calls: ollamaToolCalls })
      },
      done_reason: finishReason,
      prompt_eval_count: promptEvalCount,
      eval_count: evalCount
    };
  }
  const toolCalls = [...openAiToolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
  return {
    choices: [{
      finish_reason: finishReason,
      message: {
        role: "assistant",
        content,
        ...(reasoning && { reasoning }),
        ...(toolCalls.length && { tool_calls: toolCalls })
      }
    }],
    ...(usage && { usage })
  };
}

module.exports = { endpoint, jsonRequest, streamChatRequest, isOpenRouter, parseBaseUrl };
