function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

class ToolRegistry {
  constructor() {
    this.providers = new Map();
    this.tools = new Map();
  }

  register(providerId, entries) {
    if (typeof providerId !== "string" || !/^[a-zA-Z0-9._-]{1,100}$/.test(providerId)) {
      throw new Error("Invalid tool provider ID.");
    }
    if (this.providers.has(providerId)) throw new Error(`Tool provider already registered: ${providerId}.`);
    if (!Array.isArray(entries) || !entries.length) throw new Error("A tool provider must register at least one tool.");

    const names = new Set();
    const registered = entries.map(entry => {
      const definition = entry?.definition;
      const name = definition?.function?.name;
      if (definition?.type !== "function" || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
          typeof definition.function.description !== "string" || !definition.function.parameters ||
          typeof definition.function.parameters !== "object" || Array.isArray(definition.function.parameters) ||
          typeof entry.parse !== "function") {
        throw new Error("Invalid tool definition.");
      }
      if (names.has(name) || this.tools.has(name)) throw new Error(`Tool name already registered: ${name}.`);
      names.add(name);
      const copy = JSON.parse(JSON.stringify(definition));
      return Object.freeze({ ...entry, definition: freezeJson(copy), providerId });
    });

    this.providers.set(providerId, registered);
    for (const entry of registered) this.tools.set(entry.definition.function.name, entry);
    return () => {
      if (this.providers.get(providerId) !== registered) return;
      this.providers.delete(providerId);
      for (const entry of registered) this.tools.delete(entry.definition.function.name);
    };
  }

  list() { return [...this.tools.values()]; }

  get(name) { return this.tools.get(name); }
}

module.exports = { ToolRegistry };
