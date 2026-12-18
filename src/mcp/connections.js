const { McpHttpClient, validateUrl } = require("./http-client");

function validateServer(name, address) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    throw new Error("Server name must be between 1 and 100 characters.");
  }
  if (typeof address !== "string" || address.length > 2048 || address.includes("?")) {
    throw new Error("Server URL must not contain a query string and must be at most 2,048 characters.");
  }
  const url = validateUrl(address.trim());
  return { name: name.trim(), url: url.href };
}

function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

class McpConnections {
  constructor(createClient = options => new McpHttpClient(options)) {
    this.createClient = createClient;
    this.sessions = new Map();
    this.listeners = new Set();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(id) {
    for (const listener of this.listeners) {
      try { listener(id); }
      catch { console.error("[LLMs for Obsidian] MCP status listener failed."); }
    }
  }

  state(id) {
    const session = this.sessions.get(id);
    return session ? { status: session.status, tools: session.tools, error: session.error } :
      { status: "disconnected", tools: [], error: "" };
  }

  snapshotTools(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== "connected") throw new Error("MCP server is not connected.");
    const tools = session.tools;
    return tools.map(tool => {
      const serialized = JSON.stringify(tool);
      const definition = freezeJson(JSON.parse(serialized));
      const isCurrent = () => this.sessions.get(id) === session && session.status === "connected" &&
        session.tools === tools && JSON.stringify(tool) === serialized;
      return Object.freeze({
        definition,
        destination: session.url,
        isCurrent,
        call: async (args, options) => {
          if (!isCurrent()) {
            throw new Error("MCP connection or tool list changed; request the tool again.");
          }
          return session.client.callTool(definition.name, args, options);
        }
      });
    });
  }

  async connect(server, token = "") {
    if (this.sessions.has(server.id)) throw new Error("Disconnect this server before connecting again.");
    const { url } = validateServer(server.name, server.url);
    const session = { status: "connecting", tools: [], error: "", client: null, version: 0, url };
    const current = () => this.sessions.get(server.id) === session;
    const client = this.createClient({
      url, ...(token && { bearerToken: token }),
      onToolsChanged: () => {
        if (!current()) return;
        session.version++;
        session.status = "stale";
        session.tools = [];
        this.emit(server.id);
      },
      onError: error => {
        if (!current()) return;
        session.version++;
        session.status = "error";
        session.tools = [];
        session.error = error.message;
        this.emit(server.id);
      },
      onClose: () => {
        if (!current()) return;
        if (session.status === "disconnecting") return;
        session.version++;
        if (session.status !== "error") session.error = "MCP connection closed.";
        session.status = "error";
        session.tools = [];
        this.emit(server.id);
      }
    });
    session.client = client;
    this.sessions.set(server.id, session);
    this.emit(server.id);
    try {
      await client.connect();
      if (!current() || session.status === "disconnecting") throw new Error("MCP connection was closed.");
      if (session.status === "error") throw new Error(session.error);
      session.status = "connected";
      await this.refresh(server.id);
    } catch (error) {
      if (current() && !["stale", "error", "disconnecting"].includes(session.status)) {
        session.status = "error";
        session.tools = [];
        session.error = error.message;
        this.emit(server.id);
      }
      throw error;
    }
  }

  async refresh(id) {
    const session = this.sessions.get(id);
    if (!session || !["connected", "stale"].includes(session.status)) throw new Error("MCP server is not connected.");
    session.status = "refreshing";
    session.tools = [];
    const version = session.version;
    this.emit(id);
    try {
      const tools = await session.client.listTools();
      if (this.sessions.get(id) !== session) throw new Error("MCP connection was closed.");
      if (session.version !== version) throw new Error("MCP connection or tool list changed during discovery.");
      session.status = "connected";
      session.tools = tools;
      session.error = "";
      this.emit(id);
    } catch (error) {
      if (this.sessions.get(id) === session && session.version === version) {
        session.status = "error";
        session.error = error.message;
        this.emit(id);
      }
      throw error;
    }
  }

  async disconnect(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.status === "disconnecting") throw new Error("MCP server is already disconnecting.");
    session.status = "disconnecting";
    session.version++;
    this.emit(id);
    try {
      await session.client.close();
      if (this.sessions.get(id) === session) this.sessions.delete(id);
    } catch (error) {
      if (this.sessions.get(id) === session) {
        session.status = "error";
        session.error = error.message;
      }
      throw error;
    } finally { this.emit(id); }
  }

  async close() {
    const results = await Promise.allSettled([...this.sessions.keys()].map(id => this.disconnect(id)));
    this.listeners.clear();
    if (results.some(result => result.status === "rejected")) throw new Error("One or more MCP connections could not be closed.");
  }
}

module.exports = { McpConnections, validateServer };
