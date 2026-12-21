const { createHash } = require("node:crypto");
const { compileMcpInputSchema } = require("../mcp/schema");
const { ToolRegistry } = require("./registry");
const { toolPolicyOrAsk } = require("../policy/policy-values");
const { SUBPLUGIN_SOURCE } = require("../shared/constants");

const API_VERSION = 1;
const MAX_TOOLS_PER_PROVIDER = 100;
const MAX_DEFINITION_BYTES = 1024 * 1024;

function subpluginToolName(providerId, toolName) {
  const digest = createHash("sha256").update(JSON.stringify([providerId, toolName])).digest("hex").slice(0, 48);
  return `obsidian_${digest}`;
}

function toolSetting(settings, name) {
  const current = settings?.subpluginTools?.[name];
  return {
    enabled: current?.enabled === true,
    policy: toolPolicyOrAsk(current?.policy)
  };
}

class SubpluginToolRegistry {
  constructor() {
    this.registry = new ToolRegistry();
    this.providers = new Map();
    this.disposers = new Map();
  }

  register(provider, settings, isUnloading = () => false) {
    const getSettings = typeof settings === "function" ? settings : () => settings;
    if (!provider || typeof provider !== "object" || Array.isArray(provider) || provider.apiVersion !== API_VERSION) {
      throw new Error(`Unsupported Obsidian tool API version; expected ${API_VERSION}.`);
    }
    if (typeof provider.id !== "string" || !/^[a-zA-Z0-9._-]{1,100}$/.test(provider.id)) {
      throw new Error("Invalid Obsidian tool provider ID.");
    }
    if (typeof provider.name !== "string" || !provider.name.trim() || provider.name.length > 100) {
      throw new Error("Invalid Obsidian tool provider name.");
    }
    if (!Array.isArray(provider.tools) || !provider.tools.length || provider.tools.length > MAX_TOOLS_PER_PROVIDER) {
      throw new Error(`An Obsidian tool provider must register 1 to ${MAX_TOOLS_PER_PROVIDER} tools.`);
    }
    if (this.providers.has(provider.id)) throw new Error(`Obsidian tool provider already registered: ${provider.id}.`);

    let definitionBytes = 0;
    const names = new Set();
    const staged = provider.tools.map(tool => {
      if (!tool || typeof tool !== "object" || Array.isArray(tool) ||
          typeof tool.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name) ||
          typeof tool.description !== "string" || tool.description.length > 500 ||
          typeof tool.handler !== "function") {
        throw new Error("Invalid Obsidian tool definition.");
      }
      names.add(tool.name);
      let serialized;
      try { serialized = JSON.stringify(tool.inputSchema); }
      catch { throw new Error(`Invalid schema for Obsidian tool "${tool.name}".`); }
      if (typeof serialized !== "string") throw new Error(`Invalid schema for Obsidian tool "${tool.name}".`);
      definitionBytes += Buffer.byteLength(serialized, "utf8");
      if (definitionBytes > MAX_DEFINITION_BYTES) throw new Error("Obsidian tool definitions exceed the 1 MiB limit.");
      const parse = compileMcpInputSchema(tool.inputSchema);
      const handler = tool.handler;
      const modelName = subpluginToolName(provider.id, tool.name);
      const external = {
        provider: provider.name.trim(),
        destination: "Obsidian (in-process)",
        toolName: tool.name,
        source: SUBPLUGIN_SOURCE
      };
      let registered;
      const available = () => !isUnloading() && this.registry.get(modelName) === registered &&
        toolSetting(getSettings(), modelName).enabled;
      const policy = () => {
        if (!available()) throw new Error(`Obsidian tool "${provider.name}: ${tool.name}" is no longer available.`);
        return toolSetting(getSettings(), modelName).policy;
      };
      return {
        definition: { type: "function", function: {
          name: modelName,
          description: `Obsidian subplugin ${provider.name.trim()}, tool ${tool.name}: ${tool.description}`,
          parameters: tool.inputSchema
        } },
        external,
        subplugin: { providerId: provider.id, providerName: provider.name.trim(), toolName: tool.name },
        available,
        policy,
        parse,
        execute: async args => {
          if (!available()) throw new Error(`Obsidian tool "${provider.name}: ${tool.name}" is no longer available.`);
          return handler(args);
        },
        bind: entry => { registered = entry; }
      };
    });

    const disposeRegistry = this.registry.register(provider.id, staged);
    for (const entry of staged) {
      entry.bind(this.registry.get(entry.definition.function.name));
    }
    const metadata = {
      id: provider.id,
      name: provider.name.trim(),
      tools: staged.map(entry => this.registry.get(entry.definition.function.name))
    };
    this.providers.set(provider.id, metadata);
    this.disposers.set(provider.id, disposeRegistry);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      disposeRegistry();
      if (this.providers.get(provider.id) === metadata) this.providers.delete(provider.id);
      if (this.disposers.get(provider.id) === disposeRegistry) this.disposers.delete(provider.id);
    };
  }

  list() { return this.registry.list(); }
  providerList() { return [...this.providers.values()].map(provider => ({ ...provider, tools: [...provider.tools] })); }
  close() {
    for (const dispose of this.disposers.values()) dispose();
    this.providers.clear();
    this.disposers.clear();
  }
}

module.exports = { API_VERSION, SubpluginToolRegistry, subpluginToolName, toolSetting };
