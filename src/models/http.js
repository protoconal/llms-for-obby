const { requestUrl } = require("obsidian");
const { diagnostic } = require("../diagnostics");

const MIN_REDACTED_LENGTH = 4;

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
  // Strings to redact from error text. Built only when a request fails; very short fragments are skipped
  // because redacting them would garble the message without protecting anything.
  const sensitiveValues = () => [key, ...(body && Array.isArray(body.input) ? body.input : [body && body.input]),
    ...(body && Array.isArray(body.documents) ? body.documents : []),
    ...(body && Array.isArray(body.messages) ? body.messages.flatMap(m => [
      m.content, ...(Array.isArray(m.tool_calls) ? m.tool_calls.map(call =>
        typeof call?.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call?.function?.arguments)) : [])
    ]) : [])]
    .filter(value => typeof value === "string" && value.length && (value === key || value.length >= MIN_REDACTED_LENGTH))
    .sort((a, b) => b.length - a.length);
  const sanitize = value => {
    let text = String(value);
    for (const value of sensitiveValues()) {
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

module.exports = { endpoint, jsonRequest, isOpenRouter };
