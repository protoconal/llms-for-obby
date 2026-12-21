// Shared stand-in for the `obsidian` module, which only exists inside the Obsidian app.
const Module = require("node:module");
const path = require("node:path");

function createObsidianMock(overrides = {}) {
  class Plugin {
    constructor() {
      this.manifest = { id: "llms-for-obsidian" };
    }
    registerInterval(interval) { interval?.unref?.(); }
  }
  class PluginSettingTab {}
  class ItemView {}
  class Modal {}
  class FuzzySuggestModal {
    constructor() { FuzzySuggestModal.current = this; }
    setPlaceholder() {}
    open() {}
  }
  class Notice {
    constructor(message) { Notice.messages.push(message); }
  }
  Notice.messages = [];
  class Setting {
    constructor() { Setting.instances.push(this); }
    setName(name) { this.name = name; return this; }
    setDesc(description) { this.description = description; return this; }
    addButton(callback) {
      const button = {
        setButtonText(text) { this.text = text; return this; },
        setDisabled(disabled) { this.disabled = disabled; return this; },
        onClick(click) { this.click = click; return this; }
      };
      this.button = button;
      callback(button);
      return this;
    }
  }
  Setting.instances = [];
  return { Plugin, PluginSettingTab, ItemView, Modal, FuzzySuggestModal, Notice, Setting, ...overrides };
}

// Svelte's client runtime reads a few DOM globals as soon as the plugin bundle is loaded. Obsidian provides them;
// plain Node does not, so tests supply the minimum the runtime touches while loading.
function provideDomGlobals() {
  if (typeof globalThis.window !== "undefined") return;
  class Node {
    get firstChild() { return null; }
    get nextSibling() { return null; }
  }
  class Element extends Node {}
  class Text extends Node {}
  Object.assign(globalThis, { window: globalThis, document: {}, Node, Element, Text });
}

// Loads `modulePath` (relative to the repository root, e.g. "src/chat") while `require` calls matching a key of `replacements` (exact name or suffix) return the
// given value. The `obsidian` entry is mandatory; pass extras such as { svelte: {} } for other modules.
function requireWithMocks(modulePath, replacements) {
  provideDomGlobals();
  const original = Module._load;
  Module._load = function (name, ...args) {
    for (const [key, value] of Object.entries(replacements)) if (name === key || name.endsWith(key)) return value;
    return original.call(this, name, ...args);
  };
  try { return require(path.resolve(__dirname, "..", modulePath)); }
  finally { Module._load = original; }
}

module.exports = { createObsidianMock, requireWithMocks };
