const { requestUrl, Platform } = require("obsidian");
const { diagnostic } = require("../shared/diagnostics");
const { isLoopbackHost } = require("../shared/loopback");

const MIN_REDACTED_LENGTH = 4;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ERROR_BODY_CHARS = 4096;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;

function abortError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function isAbortError(error) {
  return error?.name === "AbortError";
}

// Request options from the user's timeout setting (seconds; 0 disables) and an optional AbortSignal.
function requestOptionsFor(settings, signal) {
  const seconds = Number(settings?.requestTimeoutSeconds);
  return { signal, timeout: settings?.requestTimeoutSeconds === undefined || !Number.isFinite(seconds) || seconds < 0
    ? DEFAULT_TIMEOUT_MS : seconds * 1000 };
}

// Combines a caller's AbortSignal with a deadline. `touch()` restarts the deadline, which makes it an idle timeout for streams.
function requestControl({ signal, timeout = DEFAULT_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const limit = Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 2147483647) : 0;
  let timer = null;
  const touch = () => {
    if (!limit) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(abortError(`Request timed out after ${limit < 1000 ? `${limit} ms` : `${Math.round(limit / 1000)} seconds`}.`));
    }, limit);
  };
  const onAbort = () => controller.abort(abortError("Request cancelled."));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener?.("abort", onAbort, { once: true });
  touch();
  return {
    signal: controller.signal,
    touch,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }
  };
}

// requestUrl cannot be cancelled, so stop waiting for it instead; the response is ignored.
function raceAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Reads at most `limit` characters of an error body so a hostile or broken endpoint cannot make us buffer it all.
async function readBoundedText(response, limit = MAX_ERROR_BODY_CHARS) {
  if (!response.body || typeof response.body.getReader !== "function") return (await response.text()).slice(0, limit);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    try { await reader.cancel(); } catch (_) { /* the body is already closed */ }
  }
  return text.slice(0, limit);
}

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
    if (target.protocol !== "https:" && !isLoopbackHost(target.hostname)) {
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

// Obsidian's requestUrl follows redirects, forwarding the Authorization header and (for 307/308) the request body to
// whichever host the redirect names. On desktop, requests therefore use Node's HTTP client, which follows none:
// a redirect is an error. requestUrl remains the transport where Node is unavailable (mobile).
function nodeTransport() {
  if (!Platform?.isDesktopApp) return null;
  try {
    return { http: require("node:http"), https: require("node:https"), zlib: require("node:zlib") };
  } catch (_) {
    return null;
  }
}

function decoded(response, zlib) {
  const encoding = String(response.headers["content-encoding"] || "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(zlib.createGunzip());
  if (encoding === "deflate") return response.pipe(zlib.createInflate());
  if (encoding === "br") return response.pipe(zlib.createBrotliDecompress());
  return response;
}

// Resolves to the same { status, text, json } shape as requestUrl. `signal` cancels the request itself.
function nodeRequest(transport, { url, method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === "https:" ? transport.https : transport.http;
    const requestHeaders = { ...headers, "Accept-Encoding": "gzip, deflate, br",
      ...(body !== undefined && { "Content-Length": Buffer.byteLength(body) }) };
    const request = client.request(target, { method, headers: requestHeaders, signal }, response => {
      const status = response.statusCode;
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        let destination = "another location";
        try { destination = new URL(response.headers.location, target).origin; } catch (_) { /* unparsable Location */ }
        reject(new Error(`Refused HTTP ${status} redirect to ${destination}; set the endpoint to the final URL instead.`));
        return;
      }
      const chunks = [];
      let size = 0;
      const stream = decoded(response, transport.zlib);
      stream.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          request.destroy();
          reject(new Error(`Response exceeded ${MAX_RESPONSE_BYTES} bytes.`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on("error", reject);
      stream.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status, text, get json() { return JSON.parse(text); } });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function jsonRequest(url, method = "GET", body, key = "", options = {}) {
  const target = new URL(url);
  const context = requestContext(method, target, body);
  const fail = (message, status) => {
    const error = new Error(redactError(message, key, body));
    if (status !== undefined) error.status = status;
    console.error("[LLMs for Vaults]", error.message);
    return error;
  };
  const headers = requestHeaders(target, key);
  let response;
  const started = Date.now();
  const count = Array.isArray(body?.input) ? body.input.length : undefined;
  diagnostic("API request started", { count });
  const control = requestControl(options);
  const transport = nodeTransport();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  try {
    if (options.requireNodeTransport === true && !transport) {
      throw new Error("A redirect-refusing desktop transport is required.");
    }
    response = await raceAbort(transport
      ? nodeRequest(transport, { url, method, headers, body: payload, signal: control.signal })
      : requestUrl({ url, method, headers, body: payload, throw: false }), control.signal);
  } catch (error) {
    diagnostic("API request failed", { durationMs: Date.now() - started });
    if (isAbortError(control.signal.reason) && control.signal.aborted) {
      throw abortError(redactError(`${control.signal.reason.message} ${context}.`, key, body));
    }
    throw fail(`Request could not complete: ${context}.${options.includeErrorDetails === false ? "" : ` ${error.message}`}`);
  } finally {
    control.dispose();
  }
  diagnostic("API response received", { httpStatus: response.status, durationMs: Date.now() - started, count });
  if (response.status < 200 || response.status >= 300) {
    let detail = options.includeErrorDetails === false ? "Response details withheld."
      : typeof response.text === "string" ? response.text.slice(0, MAX_ERROR_BODY_CHARS) : "";
    if (!detail) {
      try { detail = (JSON.stringify(response.json) ?? "").slice(0, MAX_ERROR_BODY_CHARS); }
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

async function streamChatRequest(url, body, key = "", ollama = false, onDelta = null, options = {}) {
  if (typeof fetch !== "function") throw new Error("Streaming requires fetch, which is unavailable in this environment.");
  const target = new URL(url);
  const context = requestContext("POST", target, body);
  const headers = requestHeaders(target, key);
  const started = Date.now();
  diagnostic("API stream started", {});
  // The timeout is an idle timeout here: it restarts whenever data arrives.
  const control = requestControl(options);
  try {
    const response = await openStream({ url, body, key, headers, context, control, started });
    return await consumeStream(response, ollama, onDelta, control, started);
  } catch (error) {
    if (control.signal.aborted && isAbortError(control.signal.reason)) {
      throw abortError(redactError(`${control.signal.reason.message} ${context}.`, key, body));
    }
    throw error;
  } finally {
    control.dispose();
  }
}

async function openStream({ url, body, key, headers, context, control, started }) {
  let response;
  try {
    // Redirects are refused so an Authorization header can never be replayed to another host.
    response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }),
      redirect: "error", signal: control.signal });
  } catch (error) {
    diagnostic("API stream failed", { durationMs: Date.now() - started });
    if (control.signal.aborted) throw error;
    // eslint-disable-next-line preserve-caught-error -- like jsonRequest, pass on only the message, not the original error object
    throw new Error(redactError(`Request could not complete: ${context}. ${error.message}`, key, body));
  }
  if (!response.ok) {
    let detail = "";
    try { detail = redactError(await readBoundedText(response), key, body).slice(0, 500); }
    catch (_) { /* ignore unreadable error body */ }
    const error = new Error(`Request failed (HTTP ${response.status}): ${context}. ${detail || "No response body."}`);
    error.status = response.status;
    throw error;
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    throw new Error(`Streaming response body unavailable: ${context}.`);
  }
  return response;
}

async function consumeStream(response, ollama, onDelta, control, started) {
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
      control.touch();
      totalBytes += value.byteLength;
      if (totalBytes > MAX_STREAM_BYTES) throw new Error(`Streaming response exceeded ${MAX_STREAM_BYTES} bytes.`);
      buffer += decoder.decode(value, { stream: true });
      // Walk the lines with a cursor and drop the consumed prefix once per chunk, not once per line.
      let start = 0;
      for (let newline; (newline = buffer.indexOf("\n", start)) >= 0; start = newline + 1) {
        handleLine(buffer.slice(start, newline));
      }
      if (start) buffer = buffer.slice(start);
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

module.exports = { DEFAULT_TIMEOUT_MS, endpoint, jsonRequest, streamChatRequest, isOpenRouter, parseBaseUrl, isAbortError, abortError,
  requestOptionsFor };
