const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { SubpluginToolRegistry, subpluginToolName } = require("../../src/tools/subplugin-registry");
const { privacyToolTargets, persistedDynamicTargets } = require("../../src/policy/privacy-targets");
const { validatePiiRules, exportPiiRules, importPiiRules } = require("../../src/policy/pii-rules");
const { LLMPlugin, mockVault } = require("../../test-support/plugin-harness");
const modelRequests = [];
let respond;
const obsidian = createObsidianMock({ requestUrl: async options => {
  modelRequests.push(options);
  return respond(options);
} });
const { ModelClient } = requireWithMocks("src/models/client", { obsidian });
const { chatInputEstimate } = requireWithMocks("src/tools/tool-catalog", { obsidian });

const schema = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false
};

function provider(handler = async args => JSON.stringify(args)) {
  return {
    apiVersion: 1,
    id: "example-provider",
    name: "Example provider",
    tools: [{ name: "echo", description: "Echo text.", inputSchema: schema, handler }]
  };
}

test("trusted tool registrations are namespaced, disabled by default, and disposed cleanly", () => {
  const registry = new SubpluginToolRegistry();
  const settings = { defaultToolPolicy: "allow", subpluginTools: {} };
  const dispose = registry.register(provider(), settings);
  const [entry] = registry.list();
  assert.equal(entry.definition.function.name, subpluginToolName("example-provider", "echo"));
  assert.match(entry.definition.function.name, /^obsidian_[a-f0-9]{48}$/);
  assert.equal(entry.available(), false);
  assert.throws(() => entry.policy(), /no longer available/);

  settings.subpluginTools[entry.definition.function.name] = { enabled: true };
  assert.equal(entry.available(), true);
  assert.equal(entry.policy(), "ask");
  assert.ok(Object.isFrozen(entry.definition.function.parameters));
  assert.equal(entry.parse({ text: "hello" }).text, "hello");
  assert.throws(() => entry.parse({ text: 10 }), /schema/i);
  assert.throws(() => registry.register(provider(), settings), /already registered/);

  dispose();
  assert.equal(entry.available(), false);
  assert.deepEqual(registry.list(), []);
  const replacement = registry.register(provider(), settings);
  replacement();
});

test("schema and provider validation reject unsupported or ambiguous registrations atomically", () => {
  const registry = new SubpluginToolRegistry();
  const settings = {};
  assert.throws(() => registry.register({ ...provider(), apiVersion: 2 }, settings), /version/);
  assert.throws(() => registry.register({ ...provider(), id: "bad id" }, settings), /provider ID/);
  const bad = provider();
  bad.tools[0].inputSchema = { type: "object", $ref: "https://example.test/schema" };
  assert.throws(() => registry.register(bad, settings), /schema/i);
  assert.throws(() => registry.register({ ...provider(), tools: [provider().tools[0], provider().tools[0]] }, settings), /definition/i);
  assert.deepEqual(registry.list(), []);
});

test("Ask approval is separate from the session bypass and provider removal is rechecked per call", async () => {
  let handlerCalls = 0;
  respond = () => {
    if (modelRequests.length === 1) return { status: 200, json: { choices: [{ message: {
      role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: {
        name: subpluginToolName("example-provider", "echo"), arguments: '{"text":"hello"}'
      } }]
    } }] } };
    return { status: 200, json: { choices: [{ message: { role: "assistant", content: "done" } }] } };
  };
  const settings = {
    chatProvider: "openai", chatUrl: "https://example.test/v1", chatModel: "model", piiScanEnabled: false,
    bypassToolCallLimit: true, subpluginTools: {}
  };
  const registry = new SubpluginToolRegistry();
  const dispose = registry.register(provider(async () => { handlerCalls++; return "result"; }), settings);
  const [entry] = registry.list();
  settings.subpluginTools[entry.definition.function.name] = { enabled: true, policy: "ask" };
  assert.ok(chatInputEstimate([], { externalTools: registry.list() }) > chatInputEstimate([]));
  const approvals = [];
  modelRequests.length = 0;
  assert.equal(await new ModelClient(settings).chat([], {
    externalTools: registry.list(),
    requestExternalToolPermission: async request => { approvals.push(request); return false; }
  }), "done");
  assert.equal(JSON.parse(modelRequests[0].body).tools[0].function.name, entry.definition.function.name);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].destination, "Obsidian (in-process)");
  assert.equal(handlerCalls, 0);

  modelRequests.length = 0;
  respond = () => ({ status: 200, json: { choices: [{ message: {
    role: "assistant", tool_calls: [{ id: "call-2", type: "function", function: {
      name: subpluginToolName("example-provider", "echo"), arguments: '{"text":"hello"}'
    } }]
  } }] } });
  await assert.rejects(new ModelClient(settings).chat([], {
    externalTools: registry.list(),
    requestExternalToolPermission: async () => { dispose(); return true; }
  }), /no longer available/);
  assert.equal(handlerCalls, 0);
});

test("privacy rules retain identities for unavailable MCP and subplugin tools", async () => {
  modelRequests.length = 0;
  respond = () => ({ status: 200, json: { choices: [{ message: { role: "assistant", content: "done" } }] } });
  const { mcpToolName } = require("../../src/mcp/chat-tools");
  const settings = {
    chatProvider: "openai", chatUrl: "https://example.test/v1", chatModel: "model",
    piiScanEnabled: true, mcpServers: [], subpluginTools: {},
    piiRules: [
      { id: "offline-mcp", name: "Offline MCP", pattern: "sensitive", targets: [mcpToolName("mcp-server", "offline-tool")] },
      { id: "offline-subplugin", name: "Offline subplugin", pattern: "sensitive", targets: [subpluginToolName("offline-provider", "offline-tool")] }
    ]
  };
  assert.equal(await new ModelClient(settings).chat([]), "done");
  assert.equal(modelRequests.length, 1);
});

test("never-configured dynamic privacy targets stay visible and editable after provider removal", () => {
  const { mcpToolName } = require("../../src/mcp/chat-tools");
  const settings = { subpluginTools: {}, mcpServers: [{ id: "new-server", name: "New server" }], piiRules: [] };
  const registry = new SubpluginToolRegistry();
  const unregister = registry.register(provider(), settings);
  let discovered = [{ name: "new-tool" }];
  const plugin = {
    settings,
    subpluginToolEntries: () => registry.list(),
    mcpConnections: { state: () => ({ tools: discovered }) }
  };
  const subpluginName = subpluginToolName("example-provider", "echo");
  const mcpName = mcpToolName("new-server", "new-tool");
  const before = new Map(privacyToolTargets(plugin, ["vault_read_file"]));
  assert.equal(before.get(subpluginName), "Obsidian: Example provider / echo");
  assert.equal(before.get(mcpName), "MCP: New server / new-tool");
  settings.piiRules = validatePiiRules([{
    id: "dynamic", name: "Dynamic", pattern: "sensitive", targets: [subpluginName, mcpName]
  }], [...before.keys()]);
  assert.deepEqual(settings.subpluginTools, {});
  assert.equal(settings.mcpServers[0].toolSettings, undefined);
  unregister();
  discovered = [];
  settings.mcpServers = [];
  const after = new Map(privacyToolTargets(plugin, ["vault_read_file"]));
  assert.match(after.get(subpluginName), /Obsidian tool \(unavailable\)/);
  assert.match(after.get(mcpName), /MCP tool \(unavailable\)/);
  assert.deepEqual(validatePiiRules(settings.piiRules, ["vault_read_file"]), settings.piiRules);
  assert.deepEqual(importPiiRules(exportPiiRules(settings.piiRules, [...after.keys()]), [], [...after.keys()]),
    settings.piiRules);
  assert.deepEqual(persistedDynamicTargets([{ targets: ["unknown-tool", "mcp_invalid", subpluginName, mcpName] }]),
    [subpluginName, mcpName]);
});

test("plugin instance exposes versioned registration and cleans providers up on unload", async () => {
  const plugin = new LLMPlugin();
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = () => {};
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault(), workspace: { onLayoutReady: () => {} } };
  await plugin.onload();
  const unregister = plugin.registerToolProvider(provider());
  const [entry] = plugin.subpluginToolEntries();
  plugin.settings.subpluginTools[entry.definition.function.name] = { enabled: true };
  assert.equal(entry.available(), true);
  plugin.onunload();
  assert.equal(entry.available(), false);
  assert.deepEqual(plugin.subpluginToolEntries(), []);
  assert.throws(() => plugin.registerToolProvider(provider()), /unloading/);
  unregister();
});
