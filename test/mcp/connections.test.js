const test = require("node:test");
const assert = require("node:assert/strict");
const { McpConnections, validateServer } = require("../../src/mcp/connections");

const server = { id: "server-1", name: "Test", url: "http://127.0.0.1:8080/mcp" };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function harness(overrides = {}) {
  let options;
  let closed = 0;
  const client = {
    connect: async () => {},
    listTools: async () => [{ name: "echo" }],
    close: async () => { closed++; },
    ...overrides
  };
  const manager = new McpConnections(value => { options = value; return client; });
  return { manager, client, options: () => options, closed: () => closed };
}

test("validates server names and refuses URLs that could persist credentials", () => {
  assert.deepEqual(validateServer("  Example  ", "http://localhost:3000/mcp"), {
    name: "Example", url: "http://localhost:3000/mcp"
  });
  for (const [name, url] of [
    ["", server.url], ["x".repeat(101), server.url], ["test", "http://example.com/mcp"],
    ["test", "https://user:pass@example.com/mcp"], ["test", "https://example.com/mcp?token=secret"],
    ["test", "https://example.com/mcp#fragment"]
  ]) assert.throws(() => validateServer(name, url));
});

test("connects manually, discovers tools, refreshes changed lists, and disconnects", async () => {
  const h = harness();
  const events = [];
  const unsubscribe = h.manager.subscribe(id => events.push([id, h.manager.state(id).status]));
  await h.manager.connect(server, "secret");
  assert.equal(h.options().bearerToken, "secret");
  assert.deepEqual(h.manager.state(server.id), { status: "connected", tools: [{ name: "echo" }], error: "" });
  assert.equal(JSON.stringify(h.manager.state(server.id)).includes("secret"), false);
  h.options().onToolsChanged();
  assert.deepEqual(h.manager.state(server.id), { status: "stale", tools: [], error: "" });
  await h.manager.refresh(server.id);
  await h.manager.disconnect(server.id);
  assert.equal(h.manager.state(server.id).status, "disconnected");
  assert.equal(h.closed(), 1);
  assert.deepEqual(events.map(([, status]) => status), [
    "connecting", "refreshing", "connected", "stale", "refreshing", "connected", "disconnecting", "disconnected"
  ]);
  unsubscribe();
});

test("a tool-list change during discovery cannot restore stale results", async () => {
  const pending = deferred();
  const h = harness({ listTools: () => pending.promise });
  const connecting = h.manager.connect(server);
  await new Promise(resolve => setImmediate(resolve));
  h.options().onToolsChanged();
  pending.resolve([{ name: "old" }]);
  await assert.rejects(connecting, /changed during discovery/);
  assert.deepEqual(h.manager.state(server.id), { status: "stale", tools: [], error: "" });
  await h.manager.disconnect(server.id);
});

test("disconnecting an in-flight connection prevents it becoming active", async () => {
  const pending = deferred();
  const h = harness({ connect: () => pending.promise });
  const connecting = h.manager.connect(server);
  await h.manager.disconnect(server.id);
  pending.resolve();
  await assert.rejects(connecting, /connection was closed/);
  assert.equal(h.manager.state(server.id).status, "disconnected");
});

test("unexpected errors and closure clear tools, and cleanup failures remain visible", async () => {
  const h = harness();
  await h.manager.connect(server);
  h.options().onError(new Error("MCP operation failed"));
  assert.deepEqual(h.manager.state(server.id), { status: "error", tools: [], error: "MCP operation failed" });
  h.client.close = async () => { throw new Error("close failed"); };
  await assert.rejects(h.manager.disconnect(server.id), /close failed/);
  assert.equal(h.manager.state(server.id).status, "error");
  h.client.close = async () => {};
  await h.manager.disconnect(server.id);
  await h.manager.connect(server);
  h.options().onClose();
  assert.equal(h.manager.state(server.id).error, "MCP connection closed.");
  assert.deepEqual(h.manager.state(server.id).tools, []);
  await h.manager.close();
});

test("tool snapshots dispatch only while their connection and discovered definitions remain current", async () => {
  const calls = [];
  const h = harness({
    listTools: async () => [{ name: "echo", inputSchema: { type: "object" } }],
    callTool: async (...args) => { calls.push(args); return { content: [{ type: "text", text: "ok" }] }; }
  });
  assert.throws(() => h.manager.snapshotTools(server.id), /not connected/);
  await h.manager.connect(server);
  const [first] = h.manager.snapshotTools(server.id);
  assert.ok(Object.isFrozen(first.definition.inputSchema));
  assert.deepEqual(await first.call({ message: "hello" }, { timeout: 50 }), {
    content: [{ type: "text", text: "ok" }]
  });
  assert.deepEqual(calls, [["echo", { message: "hello" }, { timeout: 50 }]]);

  h.options().onToolsChanged();
  await assert.rejects(first.call({}), /changed/);
  await h.manager.refresh(server.id);
  const [second] = h.manager.snapshotTools(server.id);
  await assert.rejects(first.call({}), /changed/);
  h.manager.state(server.id).tools[0].name = "modified";
  await assert.rejects(second.call({}), /changed/);

  await h.manager.refresh(server.id);
  const [third] = h.manager.snapshotTools(server.id);
  await h.manager.disconnect(server.id);
  await h.manager.connect(server);
  await assert.rejects(third.call({}), /changed/);
  assert.equal(calls.length, 1);
  await h.manager.close();
});
