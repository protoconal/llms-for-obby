const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { LoopbackMcpServer } = require("../../src/mcp/server");

const vault = {};

async function connectMcp(t, started, headers = {}) {
  const client = new Client({ name: "local-server-test", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(started.url), {
    requestInit: { headers: { authorization: `Bearer ${started.credential}`, ...headers } }
  });
  t.after(async () => { try { await client.close(); } catch { return undefined; } });
  await client.connect(transport);
  return client;
}

function makeServer(overrides = {}) {
  const options = {
    getVault: () => vault,
    getSelectedTools: () => ["vault_obsidian_search"],
    executeTool: async ({ toolName, args }) => ({
      result: JSON.stringify({ toolName, query: args.query }),
      sources: [{ path: "Notes/example.md", start: 0, end: 12 }]
    }),
    requestApproval: async () => true,
    checkResultPrivacy: async () => true,
    ...overrides
  };
  return new LoopbackMcpServer(options);
}

async function initializeFetch(started, overrides = {}) {
  return fetch(started.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${started.credential}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...overrides.headers
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1" }
    } })
  });
}

test("serves selected read-only built-ins over the official MCP Streamable HTTP client", async t => {
  const calls = [];
  const server = makeServer({
    getSelectedTools: () => ["vault_obsidian_search", "vault_read_file", "not-a-tool"],
    requestApproval: async call => { calls.push(["approval", call]); return true; },
    executeTool: async call => {
      calls.push(["execute", call]);
      return { result: { query: call.args.query }, sources: [{ path: "Notes/a.md", start: 0, end: 5 }] };
    },
    checkResultPrivacy: async call => {
      calls.push(["privacy", call]);
      if (call.result && typeof call.result === "object") call.result.query = "modified";
      return true;
    }
  });
  t.after(() => server.stop());
  const started = await server.enable();
  const client = await connectMcp(t, started);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ["vault_obsidian_search", "vault_read_file"]);
  const result = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "meeting" } });
  assert.deepEqual(result, { content: [{ type: "text", text: "{\"query\":\"meeting\"}" }] });
  const invalid = await client.callTool({
    name: "vault_obsidian_search", arguments: { query: "meeting", path: "untrusted" }
  });
  assert.equal(invalid.isError, true);
  assert.deepEqual(calls.map(([type]) => type), ["approval", "execute", "privacy"]);
  assert.equal(calls[0][1].toolName, "vault_obsidian_search");
  assert.equal(calls[0][1].source, "local-mcp");
  assert.deepEqual(calls[0][1].args, { query: "meeting" });
  assert.deepEqual(calls[1][1].args, { query: "meeting" });
  assert.deepEqual(calls[2][1].sources, [{ path: "Notes/a.md", start: 0, end: 5 }]);
  assert.deepEqual(calls[2][1].result, { query: "meeting" });
});

test("rejects invalid credentials, Origin, and Host before MCP requests", async t => {
  const server = makeServer();
  t.after(() => server.stop());
  const started = await server.enable();

  const badCredential = await fetch(started.url, {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: "{}"
  });
  assert.equal(badCredential.status, 401);

  const badOrigin = await initializeFetch(started, { headers: { origin: "http://attacker.example" } });
  assert.equal(badOrigin.status, 403);

  const badHost = await new Promise((resolve, reject) => {
    const request = http.request(started.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${started.credential}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        host: "attacker.example"
      }
    }, resolve);
    request.on("error", reject);
    request.end(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw-test", version: "1" }
    } }));
  });
  assert.equal(badHost.statusCode, 403);

  const allowed = await initializeFetch(started, {
    headers: { origin: `http://127.0.0.1:${new URL(started.url).port}` }
  });
  assert.equal(allowed.status, 200);
});

test("does not advertise tools without approval and privacy callbacks", async t => {
  const server = makeServer({ requestApproval: undefined });
  t.after(() => server.stop());
  const started = await server.enable();
  const client = await connectMcp(t, started);
  assert.deepEqual((await client.listTools()).tools, []);
});

test("keeps direct file reads out of archives and enforces bounded read output", async t => {
  let text = "safe text";
  let executions = 0;
  let privacyChecks = 0;
  const paths = [];
  const server = makeServer({
    getSelectedTools: () => ["vault_read_file"],
    executeTool: async ({ args }) => {
      executions++;
      paths.push(args.path);
      return { result: JSON.stringify({
        path: args.path, offset: args.offset, text,
        nextOffset: null
      }) };
    },
    checkResultPrivacy: async () => { privacyChecks++; return true; }
  });
  t.after(() => server.stop());
  const started = await server.enable();
  const client = await connectMcp(t, started);

  const archive = await client.callTool({
    name: "vault_read_file", arguments: { path: "LLM Chat Archives/private.md" }
  });
  assert.equal(archive.isError, true);
  assert.equal(executions, 0);

  const blankPath = await client.callTool({ name: "vault_read_file", arguments: { path: "   " } });
  assert.equal(blankPath.isError, true);
  assert.equal(executions, 0);

  text = "x".repeat(4001);
  const tooLarge = await client.callTool({ name: "vault_read_file", arguments: { path: "Notes/file.md" } });
  assert.equal(tooLarge.isError, true);
  assert.equal(privacyChecks, 0);

  text = "safe text";
  const bounded = await client.callTool({ name: "vault_read_file", arguments: { path: " Notes/file.md " } });
  assert.equal(bounded.isError, undefined);
  assert.equal(executions, 2);
  assert.equal(privacyChecks, 1);
  assert.equal(paths[1], " Notes/file.md ");
});

test("denies invocation when selection, vault, approval, or result privacy changes", async t => {
  let selected = ["vault_obsidian_search"];
  let currentVault = vault;
  let allowApproval = true;
  let allowPrivacy = true;
  const executed = [];
  const server = makeServer({
    getVault: () => currentVault,
    getSelectedTools: () => selected,
    requestApproval: async () => allowApproval,
    executeTool: async args => { executed.push(args); return { result: "private result" }; },
    checkResultPrivacy: async () => allowPrivacy
  });
  t.after(() => server.stop());
  const started = await server.enable();
  const client = await connectMcp(t, started);

  const deniedApproval = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "one" } });
  allowApproval = false;
  const initialDenied = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "two" } });
  assert.equal(initialDenied.isError, true);
  assert.equal(executed.length, 1);
  assert.equal(deniedApproval.isError, undefined);

  allowApproval = true;
  allowPrivacy = false;
  const privacyDenied = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "three" } });
  assert.equal(privacyDenied.isError, true);
  assert.equal(JSON.stringify(privacyDenied).includes("private result"), false);

  allowPrivacy = true;
  selected = [];
  const unselected = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "four" } });
  assert.equal(unselected.isError, true);
  currentVault = {};
  selected = ["vault_obsidian_search"];
  const wrongVault = await client.callTool({ name: "vault_obsidian_search", arguments: { query: "five" } });
  assert.equal(wrongVault.isError, true);
  assert.equal(executed.length, 2);
});

test("credential revocation and stop close active sessions", async t => {
  const server = makeServer();
  const started = await server.enable();
  const client = await connectMcp(t, started);
  await client.listTools();

  await server.revokeCredential();
  const revoked = await initializeFetch(started);
  assert.equal(revoked.status, 401);
  await assert.rejects(client.listTools());

  await server.stop();
  await assert.rejects(fetch(started.url));
  await client.close();
  await server.stop();
});

test("surfaces sanitized session shutdown errors and still stops listening", async t => {
  const server = makeServer();
  const started = await server.enable();
  const client = await connectMcp(t, started);
  await client.listTools();

  const originalClose = StreamableHTTPServerTransport.prototype.close;
  const originalError = console.error;
  const logged = [];
  StreamableHTTPServerTransport.prototype.close = async () => {
    throw new Error("private arguments, result, and credential");
  };
  console.error = message => logged.push(message);
  try {
    await assert.rejects(server.stop(), error => {
      assert.equal(error.message, "Local MCP server shutdown did not complete cleanly.");
      assert.doesNotMatch(error.message, /private|credential|arguments|result/);
      return true;
    });
  } finally {
    StreamableHTTPServerTransport.prototype.close = originalClose;
    console.error = originalError;
  }
  assert.deepEqual(logged, ["[LLMs for Obsidian] Local MCP session shutdown failed."]);
  await assert.rejects(fetch(started.url));
  await client.close();
});
