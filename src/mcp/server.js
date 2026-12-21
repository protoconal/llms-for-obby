const { randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const http = require("node:http");
const { z } = require("zod");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { ListToolsRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { READ_RANGE_CHARS } = require("../constants");
const { isArchivePath } = require("../vault/archive-path");

const ENDPOINT = "/mcp";
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_SESSIONS = 32;
const MAX_SOURCES = 500;

const READ_ONLY_TOOLS = Object.freeze({
  vault_embeddings_search: {
    description: "Semantic search of indexed notes.",
    schema: { query: z.string().trim().min(1).max(2000) }
  },
  vault_filenames_search: {
    description: "Find supported vault files by filename.",
    schema: { query: z.string().trim().min(1).max(2000) }
  },
  vault_list_files: {
    description: "List files and folders in a vault directory; optionally recursive.",
    schema: {
      path: z.string().max(1000).default(""),
      recursive: z.boolean().default(false)
    }
  },
  vault_obsidian_search: {
    description: "Literal Obsidian text search; returns paths and snippets.",
    schema: { query: z.string().trim().min(1).max(2000) }
  },
  vault_read_file: {
    description: "Read a bounded portion of a supported vault file's text.",
    schema: {
    path: z.string().min(1).max(1000).refine(path => path.trim().length > 0),
      offset: z.number().int().min(0).safe().default(0)
    }
  }
});

function failureResponse(text = "Tool call failed.") {
  return { isError: true, content: [{ type: "text", text }] };
}

function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function jsonSnapshot(value, maximumBytes) {
  let serialized;
  try { serialized = JSON.stringify(value); }
  catch { throw new Error("Invalid JSON value."); }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > maximumBytes) {
    throw new Error("JSON value exceeds the size limit.");
  }
  return JSON.parse(serialized);
}

function validateSources(sources) {
  if (sources === undefined) return [];
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) throw new Error("Invalid result sources.");
  return sources.map(source => {
    if (!source || typeof source !== "object" || Array.isArray(source) ||
        typeof source.path !== "string" || !source.path || source.path.length > 1000 ||
        !Number.isSafeInteger(source.start) || source.start < 0 ||
        !Number.isSafeInteger(source.end) || source.end < source.start ||
        Object.keys(source).some(key => !["path", "start", "end"].includes(key))) {
      throw new Error("Invalid result sources.");
    }
    return { path: source.path, start: source.start, end: source.end };
  });
}

function isBoundedReadResult(result, args) {
  let value = result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return false; }
  }
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => ["path", "offset", "text", "nextOffset"].includes(key)) &&
    Object.keys(value).length === 4 &&
    value.path === args.path && value.offset === args.offset &&
    typeof value.text === "string" && value.text.length <= READ_RANGE_CHARS &&
    (value.nextOffset === null ||
      (Number.isSafeInteger(value.nextOffset) &&
        value.nextOffset === value.offset + value.text.length &&
        value.nextOffset > value.offset));
}

function constantTimeMatches(provided, expected) {
  const actualBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length) {
    timingSafeEqual(expectedBytes, Buffer.alloc(expectedBytes.length));
    return false;
  }
  return timingSafeEqual(actualBytes, expectedBytes);
}

/**
 * Optional, in-process MCP server for explicitly selected built-in read-only vault tools.
 *
 * Host integration:
 *   const server = new LoopbackMcpServer({
 *     getVault: () => activeVault,
 *     getSelectedTools: () => selectedNames,
 *     executeTool: async ({ source, toolName, args, vault }) =>
 *       ({ result: serializedResult, sources: [{ path, start, end }] }),
 *     requestApproval: async ({ source, toolName, args, vault }) => approved,
 *     checkResultPrivacy: async ({ source, toolName, args, result, sources, vault }) => allowed
 *   });
 *   const { url, credential } = await server.enable();
 *   await server.stop(); // revokes the credential and closes all sessions
 *
 * `executeTool` must dispatch only to existing built-in read-only vault handlers, preserving
 * their archive exclusions and extraction limits; this class independently enforces archive
 * exclusion and bounded output for direct file reads.
 * All callbacks are required before tools are exposed. Approval and result privacy are
 * independent checks. `getSelectedTools` is consulted both at registration and invocation.
 */
class LoopbackMcpServer {
  #getVault;
  #getSelectedTools;
  #executeTool;
  #requestApproval;
  #checkResultPrivacy;
  #httpServer;
  #sessions = new Map();
  #credential;
  #vault;
  #active = false;
  #stopping;
  #port;

  constructor(options) {
    const allowed = new Set([
      "getVault", "getSelectedTools", "executeTool", "requestApproval", "checkResultPrivacy"
    ]);
    if (!options || typeof options !== "object" || Array.isArray(options) ||
        Object.keys(options).some(key => !allowed.has(key))) {
      throw new Error("Invalid local MCP server options.");
    }
    for (const key of ["getVault", "getSelectedTools", "executeTool"]) {
      if (typeof options[key] !== "function") throw new Error(`Local MCP server requires ${key}.`);
    }
    for (const key of ["requestApproval", "checkResultPrivacy"]) {
      if (options[key] !== undefined && typeof options[key] !== "function") {
        throw new Error(`Local MCP server ${key} must be a function.`);
      }
    }
    this.#getVault = options.getVault;
    this.#getSelectedTools = options.getSelectedTools;
    this.#executeTool = options.executeTool;
    this.#requestApproval = options.requestApproval;
    this.#checkResultPrivacy = options.checkResultPrivacy;
  }

  /**
   * Bind the listener to IPv4 loopback only. The generated bearer credential is returned
   * once and remains valid only until `stop()` / `disable()` / `revokeCredential()`.
   */
  async enable({ port = 0 } = {}) {
    if (this.#active || this.#httpServer) throw new Error("Local MCP server is already enabled.");
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid local MCP port.");
    let vault;
    try { vault = this.#getVault(); } catch { vault = null; }
    if (!vault || typeof vault !== "object") throw new Error("A running vault is required for the local MCP server.");

    this.#vault = vault;
    this.#credential = randomBytes(32).toString("hex");
    const server = http.createServer((request, response) => {
      this.#handleRequest(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        if (!response.writableEnded) response.end("Request failed.");
      });
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 60_000;
    server.maxHeadersCount = 32;
    this.#httpServer = server;
    try {
      await new Promise((resolve, reject) => {
        const onError = error => reject(error);
        server.once("error", onError);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", onError);
          resolve();
        });
      });
    } catch {
      this.#credential = undefined;
      this.#vault = undefined;
      this.#httpServer = undefined;
      throw new Error("Could not start the local MCP server.");
    }
    const address = server.address();
    this.#port = address.port;
    this.#active = true;
    return {
      url: `http://127.0.0.1:${this.#port}${ENDPOINT}`,
      credential: this.#credential
    };
  }

  async disable() { return this.stop(); }

  async revokeCredential() {
    this.#credential = undefined;
    await this.#closeSessions();
  }

  async stop() {
    if (this.#stopping) return this.#stopping;
    if (!this.#httpServer) {
      this.#credential = undefined;
      this.#vault = undefined;
      this.#active = false;
      return;
    }
    const server = this.#httpServer;
    this.#active = false;
    this.#credential = undefined;
    this.#stopping = (async () => {
      let cleanupFailed = false;
      try { await this.#closeSessions(); } catch { cleanupFailed = true; }
      server.closeAllConnections?.();
      try {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } catch {
        cleanupFailed = true;
      } finally {
        this.#httpServer = undefined;
        this.#vault = undefined;
        this.#port = undefined;
        this.#stopping = undefined;
      }
      if (cleanupFailed) throw new Error("Local MCP server shutdown did not complete cleanly.");
    })();
    return this.#stopping;
  }

  async #closeSessions() {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    const closed = await Promise.all(sessions.map(session => this.#closeSession(session)));
    if (closed.some(success => !success)) throw new Error("One or more local MCP sessions could not be closed.");
  }

  async #closeSession(session) {
    let failed = false;
    try { await session.transport.close(); } catch { failed = true; }
    try { await session.mcp.close(); } catch { failed = true; }
    if (failed) this.#reportSessionShutdownFailure();
    return !failed;
  }

  #reportSessionShutdownFailure() {
    console.error("[LLMs for Obsidian] Local MCP session shutdown failed.");
  }

  #validHost(request) {
    const host = request.headers.host;
    return typeof host === "string" && host === `127.0.0.1:${this.#port}`;
  }

  #validOrigin(request) {
    const origin = request.headers.origin;
    if (origin === undefined) return true;
    return typeof origin === "string" && origin === `http://127.0.0.1:${this.#port}`;
  }

  #authorized(request) {
    const authorization = request.headers.authorization;
    const prefix = "Bearer ";
    if (typeof authorization !== "string" || !authorization.startsWith(prefix) ||
        authorization.length > prefix.length + 256 || !this.#credential) return false;
    return constantTimeMatches(authorization.slice(prefix.length), this.#credential);
  }

  async #readBody(request) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > MAX_REQUEST_BYTES) throw new Error("Request too large.");
      chunks.push(chunk);
    }
    if (!bytes) throw new Error("Missing request body.");
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("Invalid request body."); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid request body.");
    return body;
  }

  #selectedTools() {
    try {
      const selected = this.#getSelectedTools();
      if (!Array.isArray(selected) || selected.length > 100 ||
          selected.some(name => typeof name !== "string")) return new Set();
      return new Set(selected.filter(name => Object.hasOwn(READ_ONLY_TOOLS, name)));
    } catch {
      return new Set();
    }
  }

  #makeSession() {
    const server = new McpServer({ name: "llms-for-obsidian-local", version: "0.1.0" });
    const selected = this.#selectedTools();
    const callbacksAvailable = [this.#requestApproval, this.#checkResultPrivacy, this.#executeTool]
      .every(callback => typeof callback === "function");
    const entries = callbacksAvailable ? [...selected] : [];
    if (!entries.length) {
      server.server.registerCapabilities({ tools: { listChanged: false } });
      server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    }
    for (const toolName of entries) {
      const metadata = READ_ONLY_TOOLS[toolName];
      const inputSchema = z.object(metadata.schema).strict();
      server.registerTool(toolName, {
        description: metadata.description,
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
      }, async args => this.#invokeTool(toolName, args));
    }

    let transport;
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: sessionId => {
        if (!this.#active || this.#sessions.size >= MAX_SESSIONS) {
          void transport.close();
          return;
        }
        this.#sessions.set(sessionId, { transport, mcp: server });
      },
      onsessionclosed: sessionId => this.#sessions.delete(sessionId),
      maxRequestBodySize: MAX_REQUEST_BYTES
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) this.#sessions.delete(id);
      void server.close().catch(() => this.#reportSessionShutdownFailure());
    };
    return { transport, mcp: server };
  }

  async #invokeTool(toolName, args) {
    const credential = this.#credential;
    try {
      if (!this.#active || !credential || typeof this.#requestApproval !== "function" ||
          typeof this.#checkResultPrivacy !== "function" || !Object.hasOwn(READ_ONLY_TOOLS, toolName) ||
          !this.#selectedTools().has(toolName) || !this.#sameVault()) return failureResponse();
      const parsed = z.object(READ_ONLY_TOOLS[toolName].schema).strict().parse(args);
      if (toolName === "vault_read_file" && isArchivePath(parsed.path)) return failureResponse();
      if (toolName === "vault_list_files" && isArchivePath(parsed.path.replace(/^\/+|\/+$/g, ""))) return failureResponse();
      const safeArgs = freezeJson(jsonSnapshot(parsed, 16 * 1024));

      if (await this.#requestApproval({
        source: "local-mcp", toolName, args: safeArgs, vault: this.#vault
      }) !== true ||
          !this.#active || this.#credential !== credential ||
          !this.#selectedTools().has(toolName) || !this.#sameVault()) {
        return failureResponse("Tool call denied.");
      }

      const execution = await this.#executeTool({
        source: "local-mcp", toolName, args: safeArgs, vault: this.#vault
      });
      if (!this.#active || this.#credential !== credential ||
          !this.#selectedTools().has(toolName) || !this.#sameVault() ||
          !execution || typeof execution !== "object" || Array.isArray(execution) ||
          !Object.hasOwn(execution, "result") ||
          Object.keys(execution).some(key => !["result", "sources"].includes(key))) return failureResponse();

      const result = freezeJson(jsonSnapshot(execution.result, MAX_RESULT_BYTES));
      if (toolName === "vault_read_file" && !isBoundedReadResult(result, safeArgs)) {
        return failureResponse();
      }
      const sources = freezeJson(validateSources(execution.sources));
      if (await this.#checkResultPrivacy({
        source: "local-mcp", toolName, args: safeArgs, result, sources, vault: this.#vault
      }) !== true || !this.#active || this.#credential !== credential ||
          !this.#selectedTools().has(toolName) || !this.#sameVault()) {
        return failureResponse("Tool result was not approved for disclosure.");
      }

      const text = typeof result === "string" ? result : JSON.stringify(result);
      if (Buffer.byteLength(text, "utf8") > MAX_RESULT_BYTES) return failureResponse();
      return { content: [{ type: "text", text }] };
    } catch {
      return failureResponse();
    }
  }

  #sameVault() {
    try { return this.#getVault() === this.#vault && this.#vault !== null; }
    catch { return false; }
  }

  async #handleRequest(request, response) {
    const reject = (status, text) => {
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end(text);
    };
    if (!this.#active || request.url !== ENDPOINT) return reject(404, "Not found.");
    if (!this.#validHost(request) || !this.#validOrigin(request)) return reject(403, "Request origin rejected.");
    if (!this.#authorized(request)) return reject(401, "Authentication required.");
    if (!["POST", "GET", "DELETE"].includes(request.method)) return reject(405, "Method not allowed.");

    let body;
    if (request.method === "POST") {
      try { body = await this.#readBody(request); }
      catch {
        if (!response.headersSent) reject(400, "Invalid request body.");
        return;
      }
    }

    const sessionId = request.headers["mcp-session-id"];
    let session = typeof sessionId === "string" ? this.#sessions.get(sessionId) : undefined;
    if (request.method === "POST" && !sessionId) {
      if (body?.method !== "initialize" || this.#sessions.size >= MAX_SESSIONS) {
        return reject(400, "Invalid MCP session.");
      }
      session = this.#makeSession();
      try { await session.mcp.connect(session.transport); }
      catch {
        await this.#closeSession(session);
        return reject(500, "Could not initialize MCP session.");
      }
    } else if (!session) {
      return reject(404, "MCP session not found.");
    }
    if (!this.#active) return reject(503, "Server stopped.");
    response.setHeader("cache-control", "no-store");
    try {
      await session.transport.handleRequest(request, response, body);
    } catch {
      if (!response.headersSent) reject(500, "MCP request failed.");
      else if (!response.writableEnded) response.end();
    }
  }
}

module.exports = { LoopbackMcpServer };
