const test = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { requireWithMocks } = require("../../test-support/obsidian-mock");

class Element {
  setText() {}
  createEl() { return new Element(); }
  empty() {}
}
class Modal {
  constructor() { this.contentEl = new Element(); this.titleEl = new Element(); }
  open() {
    this.onOpen();
    Modal.shown.push(this.details.kind);
    if (Modal.decisions.length) setImmediate(() => this.decide(Modal.decisions.shift()));
  }
  close() { this.onClose(); }
}
Modal.shown = [];
Modal.decisions = [];
class Setting {
  addButton(callback) {
    callback({ setButtonText() { return this; }, setCta() { return this; }, onClick() { return this; } });
    return this;
  }
}
class Notice {}
const { LocalMcpController } = requireWithMocks("src/mcp/server-controller", { obsidian: { Modal, Setting, Notice } });

function plugin() {
  const file = { path: "note.md", extension: "md", content: "Contact test@example.com." };
  return {
    app: { vault: {
      getMarkdownFiles: () => [file],
      getAbstractFileByPath: path => path === file.path ? file : undefined,
      cachedRead: async item => item.content
    } },
    settings: { localMcpTools: ["vault_read_file"], piiScanEnabled: false, piiRules: [
      { id: "email", name: "Email", pattern: String.raw`\b\S+@\S+\b`, targets: ["all_vault_content"] }
    ] }
  };
}

test("local server uses separate execution and privacy approvals for real client calls", async t => {
  Modal.shown = [];
  Modal.decisions = [true, false, true, true];
  const controller = new LocalMcpController(plugin());
  t.after(() => controller.close());
  await controller.start();
  const state = controller.state();
  const client = new Client({ name: "host-integration", version: "1" }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(state.url), {
    requestInit: { headers: { authorization: `Bearer ${state.token}` } }
  }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["vault_read_file"]);
  const denied = await client.callTool({ name: "vault_read_file", arguments: { path: "note.md" } });
  assert.equal(denied.isError, true);
  assert.doesNotMatch(JSON.stringify(denied), /test@example\.com/);
  const approved = await client.callTool({ name: "vault_read_file", arguments: { path: "note.md" } });
  assert.match(approved.content[0].text, /test@example\.com/);
  assert.deepEqual(Modal.shown, ["call", "disclosure", "call", "disclosure"]);
  await controller.stop();
  assert.equal(controller.state().running, false);
  await assert.rejects(fetch(state.url));
});

test("local server stops safely while starting and requires explicit tool selection", async () => {
  const noTools = plugin();
  noTools.settings.localMcpTools = [];
  const disabled = new LocalMcpController(noTools);
  await assert.rejects(disabled.start(), /Select at least one/);
  await disabled.close();

  const controller = new LocalMcpController(plugin());
  const starting = controller.start();
  const stopping = controller.close();
  await assert.rejects(starting, /stopped while starting/);
  await stopping;
  assert.equal(controller.state().running, false);
  await assert.rejects(controller.start(), /cannot start/);
});

test("local server exposes semantic search only when selected and executes it through knowledge search", async t => {
  Modal.shown = [];
  Modal.decisions = [true];
  const testPlugin = plugin();
  const queries = [];
  testPlugin.settings.localMcpTools = ["vault_embeddings_search"];
  testPlugin.knowledge = () => ({
    search: async query => {
      queries.push(query);
      return [{ path: "note.md", text: "A relevant passage." }];
    }
  });
  const controller = new LocalMcpController(testPlugin);
  t.after(() => controller.close());
  await controller.start();
  const client = new Client({ name: "semantic-search-test", version: "1" }, { capabilities: {} });
  t.after(() => client.close());
  const state = controller.state();
  await client.connect(new StreamableHTTPClientTransport(new URL(state.url), {
    requestInit: { headers: { authorization: `Bearer ${state.token}` } }
  }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["vault_embeddings_search"]);
  const result = await client.callTool({
    name: "vault_embeddings_search", arguments: { query: "related topic" }
  });
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /A relevant passage/);
  assert.deepEqual(queries, ["related topic"]);
  assert.deepEqual(Modal.shown, ["call"]);
});
