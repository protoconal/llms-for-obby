const { isLoopbackHost } = require("../shared/loopback");

// undici 8 builds a zstd decompressor when it loads. Obsidian's Electron comes from the installer, which can be older
// than the app version, so fail with an explanation instead of a TypeError from inside undici.
function assertRuntimeSupport(zlib = require("node:zlib")) {
  if (typeof zlib.createZstdDecompress !== "function") {
    throw failure("UNSUPPORTED", "MCP needs a newer Obsidian installer (Node.js 22.15 or later); download the latest installer from obsidian.md");
  }
}

// The MCP SDK, its schema tables and undici are large; they load only when a server is first contacted.
let loaded = null;
function dependencies() {
  assertRuntimeSupport();
  if (!loaded) {
    const { ErrorCode, ListToolsResultSchema, ToolListChangedNotificationSchema } = require("@modelcontextprotocol/sdk/types.js");
    const { fetch, Response } = require("undici");
    loaded = {
      Client: require("@modelcontextprotocol/sdk/client/index.js").Client,
      StreamableHTTPClientTransport: require("@modelcontextprotocol/sdk/client/streamableHttp.js").StreamableHTTPClientTransport,
      ErrorCode, ListToolsResultSchema, ToolListChangedNotificationSchema, fetch, Response
    };
  }
  return loaded;
}

const MAX_DISCOVERY_PAGES = 100;
const MAX_DISCOVERED_TOOLS = 500;
const MAX_DISCOVERY_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

class McpHttpClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "McpHttpClientError";
    this.code = code;
  }
}

function failure(code, message) {
  return new McpHttpClientError(code, message);
}

function limitResponse(response, onLimit) {
  if (!response.body) return response;
  const isSse = /^text\/event-stream(?:\s*;|$)/i.test((response.headers.get("content-type") || "").trim());
  let bytes = 0;
  let lineHasData = false;
  let pendingCR = false;
  let pendingReset = false;
  const rejectTooLarge = () => {
    const error = failure("LIMIT", "MCP response exceeded the size limit");
    onLimit(error);
    throw error;
  };
  // SSE event delimiters can span chunks; count each event independently.
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!isSse) {
        bytes += chunk.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) rejectTooLarge();
        controller.enqueue(chunk);
        return;
      }
      for (const byte of chunk) {
        if (pendingCR && byte !== 10) {
          if (pendingReset) bytes = 0;
          pendingCR = false;
          pendingReset = false;
        }
        if (++bytes > MAX_RESPONSE_BYTES) rejectTooLarge();
        if (pendingCR && byte === 10) {
          if (pendingReset) bytes = 0;
          pendingCR = false;
          pendingReset = false;
        } else if (byte === 13) {
          pendingCR = true;
          pendingReset = !lineHasData;
          lineHasData = false;
        } else if (byte === 10) {
          if (!lineHasData) bytes = 0;
          lineHasData = false;
        } else {
          lineHasData = true;
        }
      }
      controller.enqueue(chunk);
    }
  }));
  return new (dependencies().Response)(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function sanitize(error, signal) {
  if (error instanceof McpHttpClientError) return error;
  if (signal?.aborted) return failure("CANCELLED", "MCP request cancelled");
  const { ErrorCode } = dependencies();
  if (error?.code === ErrorCode.RequestTimeout) return failure("TIMEOUT", "MCP request timed out");
  if (error?.code === ErrorCode.ConnectionClosed) return failure("CLOSED", "MCP connection closed");
  if (error?.code === ErrorCode.MethodNotFound || error?.code === ErrorCode.UrlElicitationRequired) {
    return failure("UNSUPPORTED", "MCP server requires an unsupported feature or method");
  }
  if (typeof error?.message === "string" && error.message.startsWith("Server's protocol version is not supported:")) {
    return failure("UNSUPPORTED", "MCP protocol version is not supported by the SDK");
  }
  if (error?.code === 401 || error?.code === 403) return failure("AUTH", "MCP authentication or authorization failed");
  return failure("MCP_ERROR", "MCP operation failed");
}

function validateUrl(value) {
  if (typeof value !== "string" || value.includes("#") || !/^https?:\/\/[^/?#]+/i.test(value)) {
    throw failure("INVALID_URL", "Invalid MCP URL");
  }
  const authority = value.match(/^https?:\/\/([^/?#]+)/i)[1];
  if (authority.includes("@")) throw failure("INVALID_URL", "MCP URL must not contain credentials");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw failure("INVALID_URL", "Invalid MCP URL");
  }
  const host = url.hostname;
  const loopback = isLoopbackHost(host);
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw failure("INVALID_URL", "MCP URL must use HTTPS except on loopback");
  }
  return url;
}

function requestOptions(options, defaultTimeout) {
  if (!options || typeof options !== "object" || Object.keys(options).some(key => key !== "signal" && key !== "timeout")) {
    throw failure("UNSUPPORTED", "Only signal and timeout request options are supported");
  }
  const timeout = options.timeout ?? defaultTimeout;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2147483647) {
    throw failure("INVALID_OPTIONS", "Timeout must be a positive number of milliseconds");
  }
  const signal = options.signal;
  if (signal !== undefined && (!signal || typeof signal.addEventListener !== "function" || typeof signal.aborted !== "boolean")) {
    throw failure("INVALID_OPTIONS", "Invalid abort signal");
  }
  return { timeout, signal };
}

async function withRequestSignal(request, run) {
  if (request.signal?.aborted) throw failure("CANCELLED", "MCP request cancelled");
  if (!request.signal) return run(request);
  const controller = new AbortController();
  const abort = () => controller.abort("Request cancelled");
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    return await run({ ...request, signal: controller.signal });
  } finally {
    request.signal.removeEventListener("abort", abort);
  }
}

class McpHttpClient {
  #client;
  #transport;
  #state = "new";
  #timeout;
  #onToolsChanged;
  #onError;
  #onClose;
  #tools;
  #fatalError;
  #closing;
  #generation = 0;

  constructor(options = {}) {
    if (!options || typeof options !== "object" || Object.keys(options).some(key =>
      !["url", "bearerToken", "timeout", "onToolsChanged", "onError", "onClose"].includes(key))) {
      throw failure("UNSUPPORTED", "Unsupported MCP client option");
    }
    const { url, bearerToken, timeout = 60000, onToolsChanged, onError, onClose } = options;
    const endpoint = validateUrl(url);
    requestOptions({ timeout }, timeout);
    if (bearerToken !== undefined && (typeof bearerToken !== "string" || !bearerToken || /[^\x21-\x7e]/.test(bearerToken))) {
      throw failure("INVALID_OPTIONS", "Invalid bearer token");
    }
    if ((onToolsChanged !== undefined && typeof onToolsChanged !== "function") ||
        (onError !== undefined && typeof onError !== "function") ||
        (onClose !== undefined && typeof onClose !== "function")) {
      throw failure("INVALID_OPTIONS", "Callbacks must be functions");
    }
    this.#timeout = timeout;
    this.#onToolsChanged = onToolsChanged;
    this.#onError = onError;
    this.#onClose = onClose;
    const { Client, StreamableHTTPClientTransport, fetch: nodeFetch, ToolListChangedNotificationSchema } = dependencies();
    this.#client = new Client({ name: "llms-for-obsidian", version: "0.1.0" }, { capabilities: {} });
    this.#transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {} },
      // Force redirect rejection for GET, POST and DELETE, including SDK reconnections.
      fetch: async (input, init) => limitResponse(await nodeFetch(input, {
        ...init, headers: init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : undefined,
        redirect: "error"
      }),
        error => this.#failResponseLimit(error))
    });
    this.#client.onerror = error => {
      if (this.#state !== "closed" && !this.#fatalError) this.#reportError(sanitize(error));
    };
    this.#client.onclose = () => {
      this.#state = "closed";
      this.#tools = undefined;
      try { this.#onClose?.(); }
      catch { console.error("[LLMs for Obsidian] MCP close callback failed."); }
    };
    this.#client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.#generation++;
      this.#tools = undefined;
      if (this.#state === "connected") this.#onToolsChanged?.();
    });
  }

  async connect(options = {}) {
    const request = requestOptions(options, this.#timeout);
    if (this.#state !== "new") throw failure("STATE", "MCP client can only connect once");
    if (request.signal?.aborted) throw failure("CANCELLED", "MCP request cancelled");
    this.#state = "connecting";
    let timer;
    let abort;
    const interrupted = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(failure("TIMEOUT", "MCP connection timed out")), request.timeout);
      abort = () => reject(failure("CANCELLED", "MCP connection cancelled"));
      request.signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([withRequestSignal(request, sdkRequest => this.#client.connect(this.#transport, sdkRequest)), interrupted]);
      if (this.#state !== "connecting") throw failure("CLOSED", "MCP connection closed");
      this.#state = "connected";
      return {
        protocolVersion: this.#transport.protocolVersion,
        serverInfo: this.#client.getServerVersion(),
        capabilities: this.#client.getServerCapabilities(),
        instructions: this.#client.getInstructions()
      };
    } catch (error) {
      this.#state = "closed";
      try { await (this.#closing || this.#client.close()); }
      catch { throw failure("CLEANUP", "MCP connection failed and cleanup also failed"); }
      throw this.#fatalError || sanitize(error, request.signal);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
    }
  }

  async listTools(options = {}) {
    const request = requestOptions(options, this.#timeout);
    this.#assertConnected();
    if (!this.#client.getServerCapabilities()?.tools) throw failure("UNSUPPORTED", "MCP server does not support tools");
    const generation = ++this.#generation;
    this.#tools = undefined;
    const deadline = performance.now() + request.timeout;
    const tools = [];
    const cursors = new Set();
    let pages = 0;
    let bytes = 0;
    let cursor;
    try {
      do {
        if (++pages > MAX_DISCOVERY_PAGES) throw failure("LIMIT", "MCP tool discovery exceeded the page limit");
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw failure("TIMEOUT", "MCP tool discovery timed out");
        const page = await withRequestSignal({ ...request, timeout: remaining }, sdkRequest =>
          this.#client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, dependencies().ListToolsResultSchema, sdkRequest));
        if (performance.now() > deadline) throw failure("TIMEOUT", "MCP tool discovery timed out");
        bytes += new TextEncoder().encode(JSON.stringify(page.tools)).byteLength;
        if (tools.length + page.tools.length > MAX_DISCOVERED_TOOLS || bytes > MAX_DISCOVERY_BYTES) {
          throw failure("LIMIT", "MCP tool discovery exceeded the tool or definition size limit");
        }
        tools.push(...page.tools);
        cursor = page.nextCursor;
        if (cursor !== undefined) {
          if (cursors.has(cursor)) throw failure("PAGINATION", "MCP server repeated a pagination cursor");
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      if (generation !== this.#generation || this.#state !== "connected") {
        throw failure("STATE", "MCP tool list changed or connection closed during discovery");
      }
      const byName = new Map(tools.map(tool => [tool.name, tool]));
      if (byName.size !== tools.length) throw failure("INVALID_TOOLS", "MCP server returned duplicate tool names");
      this.#tools = byName;
      return tools;
    } catch (error) {
      throw this.#fatalError || sanitize(error, request.signal);
    }
  }

  async callTool(name, args = {}, options = {}) {
    const request = requestOptions(options, this.#timeout);
    this.#assertConnected();
    if (!this.#tools) throw failure("STATE", "List tools before calling a tool or after a list change");
    const tool = this.#tools.get(name);
    if (!tool) throw failure("UNKNOWN_TOOL", "Tool was not in the latest tool list");
    if (tool.execution?.taskSupport === "required") throw failure("UNSUPPORTED", "Task-based tool execution is not supported");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw failure("INVALID_OPTIONS", "Tool arguments must be an object");
    try {
      return await withRequestSignal(request, sdkRequest => this.#client.callTool({ name, arguments: args }, undefined, sdkRequest));
    } catch (error) {
      throw this.#fatalError || sanitize(error, request.signal);
    }
  }

  async close() {
    if (this.#state === "closed") {
      if (this.#closing) await this.#closing;
      return;
    }
    this.#state = "closed";
    this.#tools = undefined;
    try { await this.#client.close(); } catch (error) { throw sanitize(error); }
  }

  #assertConnected() {
    if (this.#state !== "connected") throw failure("STATE", "MCP client is not connected");
  }

  #reportError(error) {
    if (!this.#onError) return console.error(`[LLMs for Obsidian] ${error.message}.`);
    try { this.#onError(error); }
    catch { console.error("[LLMs for Obsidian] MCP error callback failed."); }
  }

  #failResponseLimit(error) {
    if (this.#fatalError) return;
    this.#fatalError = error;
    this.#state = "closed";
    this.#tools = undefined;
    this.#closing = this.#client.close().catch(() => { throw failure("CLEANUP", "MCP connection cleanup failed"); });
    this.#closing.catch(() => console.error("[LLMs for Obsidian] MCP connection cleanup failed."));
    this.#reportError(error);
  }
}

module.exports = { McpHttpClient, McpHttpClientError, assertRuntimeSupport, validateUrl };
