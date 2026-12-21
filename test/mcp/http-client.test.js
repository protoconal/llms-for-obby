const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { gzipSync } = require("node:zlib");
const { McpHttpClient, assertRuntimeSupport } = require("../../src/mcp/http-client");

async function fixture(t, options = {}) {
  const requests = [];
  let stream;
  let streamReady;
  const ready = new Promise(resolve => { streamReady = resolve; });
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = body ? JSON.parse(body) : undefined;
    requests.push({ method: req.method, headers: req.headers, message });
    if (options.handle?.(req, res, message)) return;
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": ready\n\n");
      stream = res;
      streamReady();
      return;
    }
    if (!message || !Object.hasOwn(message, "id")) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (message.method === "initialize") {
      result = {
        protocolVersion: options.protocolVersion || "2025-03-26",
        capabilities: options.capabilities || { tools: { listChanged: true } },
        serverInfo: { name: "fixture", version: "1" }
      };
    } else if (message.method === "tools/list") {
      result = options.list?.(message.params) || { tools: [{ name: "echo", inputSchema: { type: "object" } }] };
    } else if (message.method === "tools/call") {
      result = { content: [{ type: "text", text: message.params.arguments.text || "done" }] };
    }
    const response = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    if (options.sse && message.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${response}\n\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(response);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests,
    ready,
    writeStream(data) { stream.write(data); },
    notify(message) { stream.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`); }
  };
}

function isCode(code) {
  return error => error.code === code && !error.message.includes("secret");
}

test("negotiates, paginates, calls via SSE, observes changes, and closes", async t => {
  const f = await fixture(t, {
    sse: true,
    list: ({ cursor }) => cursor
      ? { tools: [{ name: "task", inputSchema: { type: "object" }, execution: { taskSupport: "required" } }] }
      : { tools: [{ name: "echo", inputSchema: { type: "object" } }], nextCursor: "page2" }
  });
  let changed;
  const notification = new Promise(resolve => { changed = resolve; });
  const client = new McpHttpClient({ url: f.url, bearerToken: "secret", onToolsChanged: changed });
  t.after(() => client.close());
  const info = await client.connect();
  assert.equal(info.protocolVersion, "2025-03-26");
  assert.equal(info.serverInfo.name, "fixture");
  await f.ready;
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ["echo", "task"]);
  assert.deepEqual(await client.callTool("echo", { text: "hello" }), { content: [{ type: "text", text: "hello" }] });
  await assert.rejects(client.callTool("task"), isCode("UNSUPPORTED"));
  const calls = f.requests.filter(r => r.message?.method === "tools/call");
  assert.equal(calls.length, 1);
  assert.ok(f.requests.every(r => r.headers.authorization === "Bearer secret"));
  assert.equal(calls[0].headers["mcp-protocol-version"], "2025-03-26");
  f.notify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await notification;
  await assert.rejects(client.callTool("echo"), isCode("STATE"));
  await client.listTools();
  await client.close();
  await client.close();
  await assert.rejects(client.listTools(), isCode("STATE"));
  await assert.rejects(client.connect(), isCode("STATE"));
});

test("rejects unsafe URLs and invalid options without leaking input", () => {
  for (const url of ["http://example.com/mcp", "http://localhost.example.com/", "http://127.9.8.7/mcp", "https://u:secret@example.com/", "https://@example.com/", "https://example.com/#", "file:///mcp"]) {
    assert.throws(() => new McpHttpClient({ url }), isCode("INVALID_URL"));
  }
  for (const url of ["http://localhost/mcp", "http://[::1]/mcp", "http://127.0.0.1/mcp", "https://example.com/mcp"]) {
    assert.doesNotThrow(() => new McpHttpClient({ url }));
  }
  assert.throws(() => new McpHttpClient({ url: "https://example.com", bearerToken: "secret\nx" }), isCode("INVALID_OPTIONS"));
  assert.throws(() => new McpHttpClient({ url: "https://example.com", timeout: 0 }), isCode("INVALID_OPTIONS"));
  assert.throws(() => new McpHttpClient({ url: "https://example.com", authProvider: {} }), isCode("UNSUPPORTED"));
});

test("an installer too old for undici gets an explanation instead of a TypeError from inside undici", () => {
  assert.throws(() => assertRuntimeSupport({}),
    error => error.code === "UNSUPPORTED" && /newer Obsidian installer \(Node\.js 22\.15 or later\)/.test(error.message));
  assert.doesNotThrow(() => assertRuntimeSupport({ createZstdDecompress() {} }));
  assert.doesNotThrow(() => assertRuntimeSupport());
  assert.doesNotThrow(() => new McpHttpClient({ url: "https://example.com" }));
});

test("rejects redirects before sending credentials to another origin", async t => {
  const target = await fixture(t);
  const source = await fixture(t, {
    handle(req, res) { res.writeHead(307, { location: target.url }).end(); return true; }
  });
  const client = new McpHttpClient({ url: source.url, bearerToken: "secret" });
  await assert.rejects(client.connect(), isCode("MCP_ERROR"));
  assert.equal(source.requests[0].headers.authorization, "Bearer secret");
  assert.equal(target.requests.length, 0);
  await client.close();
});

test("rejects GET redirects after initialization without leaking credentials", async t => {
  const target = await fixture(t);
  let onError;
  const errorSeen = new Promise(resolve => { onError = resolve; });
  const source = await fixture(t, {
    handle(req, res) {
      if (req.method === "GET") { res.writeHead(302, { location: target.url }).end(); return true; }
      return false;
    }
  });
  const client = new McpHttpClient({ url: source.url, bearerToken: "secret", onError });
  t.after(() => client.close());
  await client.connect();
  assert.ok(isCode("MCP_ERROR")(await errorSeen));
  assert.equal(target.requests.length, 0);
});

test("surfaces unsupported versions, missing tools, and pagination cycles", async t => {
  const badVersion = await fixture(t, { protocolVersion: "secret-unsupported" });
  const a = new McpHttpClient({ url: badVersion.url });
  await assert.rejects(a.connect(), isCode("UNSUPPORTED"));
  const noTools = await fixture(t, { capabilities: {} });
  const b = new McpHttpClient({ url: noTools.url });
  t.after(() => b.close());
  await b.connect();
  await assert.rejects(b.listTools(), isCode("UNSUPPORTED"));
  const repeated = await fixture(t, { list: () => ({ tools: [], nextCursor: "repeat" }) });
  const c = new McpHttpClient({ url: repeated.url });
  t.after(() => c.close());
  await c.connect();
  await assert.rejects(c.listTools(), isCode("PAGINATION"));
});

test("rejects duplicate tool names across discovery pages", async t => {
  let duplicate = false;
  const f = await fixture(t, { list: ({ cursor }) => ({
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
    ...(duplicate && !cursor && { nextCursor: "page2" })
  }) });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  await client.listTools();
  duplicate = true;
  await assert.rejects(client.listTools(), isCode("INVALID_TOOLS"));
  await assert.rejects(client.callTool("echo"), isCode("STATE"));
});

test("overlapping discovery cannot replace a newer tool list", async t => {
  let release;
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  let first = true;
  const f = await fixture(t, {
    handle(req, res, message) {
      if (message?.method !== "tools/list" || !first) return false;
      first = false;
      release = () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "old", inputSchema: { type: "object" } }] }
      }));
      started();
      return true;
    }
  });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  const older = client.listTools();
  await firstStarted;
  assert.deepEqual((await client.listTools()).map(tool => tool.name), ["echo"]);
  release();
  await assert.rejects(older, isCode("STATE"));
  await assert.rejects(client.callTool("old"), isCode("UNKNOWN_TOOL"));
  assert.deepEqual(await client.callTool("echo"), { content: [{ type: "text", text: "done" }] });
});

test("discovery accepts 500 tools but rejects 501 without retaining the prior list", async t => {
  let count = 500;
  const f = await fixture(t, { list: () => ({ tools: Array.from({ length: count }, (_, index) => ({
    name: `tool_${index}`, inputSchema: { type: "object" }
  })) }) });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  assert.equal((await client.listTools()).length, 500);
  count = 501;
  await assert.rejects(client.listTools(), isCode("LIMIT"));
  await assert.rejects(client.callTool("tool_0"), isCode("STATE"));
});

test("discovery accepts 100 pages but rejects a 101st page", async t => {
  let count = 100;
  const f = await fixture(t, { list: ({ cursor }) => {
    const page = cursor ? Number(cursor) : 1;
    return { tools: [], ...(page < count && { nextCursor: String(page + 1) }) };
  } });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  assert.deepEqual(await client.listTools(), []);
  count = 101;
  await assert.rejects(client.listTools(), isCode("LIMIT"));
  assert.equal(f.requests.filter(request => request.message?.method === "tools/list").length, 200);
});

test("discovery enforces the serialized definition byte limit without truncation", async t => {
  const tool = { name: "echo", description: "", inputSchema: { type: "object" } };
  const padding = 1024 * 1024 - Buffer.byteLength(JSON.stringify([tool]));
  tool.description = "x".repeat(padding);
  const f = await fixture(t, { list: () => ({ tools: [tool] }) });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  assert.equal((await client.listTools())[0].description.length, padding);
  tool.description += "x";
  await assert.rejects(client.listTools(), isCode("LIMIT"));
});

test("discovery timeout covers all pages rather than restarting for each page", async t => {
  let page = 0;
  const f = await fixture(t, {
    handle(req, res, message) {
      if (message?.method !== "tools/list") return false;
      page++;
      setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: message.id, result: { tools: [], nextCursor: "next" }
      })), page === 1 ? 180 : 300);
      return true;
    }
  });
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  await assert.rejects(client.listTools({ timeout: 400 }), isCode("TIMEOUT"));
  const requests = f.requests.filter(request => request.message?.method === "tools/list");
  assert.equal(requests.length, 2);
});

for (const sse of [false, true]) {
  test(`limits ${sse ? "SSE event" : "JSON response"} bytes without truncating results`, async t => {
    let responseBytes = 2 * 1024 * 1024;
    const f = await fixture(t, {
      handle(req, res, message) {
        if (message?.method !== "tools/call") return false;
        const result = { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "" }] } };
        const encode = () => sse
          ? `event: message\r\ndata: ${JSON.stringify(result)}\r\n\r\n`
          : JSON.stringify(result);
        result.result.content[0].text = "x".repeat(responseBytes - Buffer.byteLength(encode()));
        res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" }).end(encode());
        return true;
      }
    });
    const errors = [];
    const client = new McpHttpClient({ url: f.url, onError: error => errors.push(error) });
    t.after(() => client.close());
    await client.connect();
    await client.listTools();
    assert.ok((await client.callTool("echo")).content[0].text.length > 2000000);
    responseBytes++;
    await assert.rejects(client.callTool("echo", {}, { timeout: 3000 }), isCode("LIMIT"));
    assert.ok(errors.some(isCode("LIMIT")));
    assert.equal(f.requests.filter(request => request.message?.method === "tools/call").length, 2);
    await assert.rejects(client.callTool("echo"), isCode("STATE"));
  });
}

test("response limits apply after HTTP decompression", async t => {
  const f = await fixture(t, {
    handle(req, res, message) {
      if (message?.method !== "tools/call") return false;
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id,
        result: { content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] } });
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" }).end(gzipSync(body));
      return true;
    }
  });
  const client = new McpHttpClient({ url: f.url, onError: () => {} });
  t.after(() => client.close());
  await client.connect();
  await client.listTools();
  await assert.rejects(client.callTool("echo"), isCode("LIMIT"));
});

for (const newline of ["\n", "\r", "\r\n"]) {
  test(`SSE size accounting resets between events with ${JSON.stringify(newline)} delimiters`, async t => {
    const f = await fixture(t);
    let count = 0;
    let finish;
    const notified = new Promise(resolve => { finish = resolve; });
    const client = new McpHttpClient({
      url: f.url, timeout: 5000,
      onToolsChanged: () => { if (++count === 2) finish(); }
    });
    t.after(() => client.close());
    await client.connect();
    await f.ready;
    const notification = { jsonrpc: "2.0", method: "notifications/tools/list_changed", params: { padding: "x".repeat(1100000) } };
    const event = `event: message${newline}data: ${JSON.stringify(notification)}${newline}${newline}`;
    f.writeStream(event.slice(0, -1));
    f.writeStream(event.slice(-1));
    f.writeStream(event);
    f.writeStream(`: keepalive${newline}`);
    await Promise.race([notified, new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MCP notifications timed out")), 3000);
      notified.then(() => clearTimeout(timer));
    })]);
    assert.equal(count, 2);
    assert.deepEqual((await client.listTools()).map(tool => tool.name), ["echo"]);
  });
}

test("an oversized unsolicited SSE event reports the limit and closes the connection", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  let report;
  const reported = new Promise(resolve => { report = resolve; });
  const client = new McpHttpClient({ url: f.url, onError: report });
  t.after(() => client.close());
  await client.connect();
  await f.ready;
  f.writeStream(`data: ${"x".repeat(2 * 1024 * 1024)}\n\n`);
  assert.ok(isCode("LIMIT")(await reported));
  await assert.rejects(client.listTools(), isCode("STATE"));
});

test("does not retry failed calls and sanitizes server errors", async t => {
  const f = await fixture(t, {
    handle(req, res, message) {
      if (message?.method !== "tools/call") return false;
      res.writeHead(500).end("secret");
      return true;
    }
  });
  const client = new McpHttpClient({ url: f.url, bearerToken: "secret" });
  t.after(() => client.close());
  await client.connect();
  await client.listTools();
  await assert.rejects(client.callTool("echo"), isCode("MCP_ERROR"));
  assert.equal(f.requests.filter(r => r.message?.method === "tools/call").length, 1);
});

test("timeouts and cancellation stop waiting without retrying tool calls", async t => {
  const f = await fixture(t, {
    handle(req, res, message) {
      if (message?.method !== "tools/call") return false;
      res.writeHead(202).end();
      return true;
    }
  });
  const client = new McpHttpClient({ url: f.url, timeout: 1000 });
  t.after(() => client.close());
  await client.connect();
  await client.listTools();
  await assert.rejects(client.callTool("echo", {}, { timeout: 30 }), isCode("TIMEOUT"));
  const controller = new AbortController();
  const pending = client.callTool("echo", {}, { signal: controller.signal });
  setTimeout(() => controller.abort("secret"), 30);
  await assert.rejects(pending, isCode("CANCELLED"));
  const cancelled = f.requests.filter(r => r.message?.method === "notifications/cancelled");
  assert.ok(cancelled.every(r => !JSON.stringify(r.message).includes("secret")));
  assert.equal(f.requests.filter(r => r.message?.method === "tools/call").length, 2);
  await assert.rejects(client.callTool("echo", {}, { signal: controller.signal }), isCode("CANCELLED"));
  assert.equal(f.requests.filter(r => r.message?.method === "tools/call").length, 2);
  await assert.rejects(client.callTool("echo", {}, { task: {} }), isCode("UNSUPPORTED"));
});

test("a later abort does not cancel completed requests", async t => {
  const f = await fixture(t);
  const client = new McpHttpClient({ url: f.url });
  t.after(() => client.close());
  await client.connect();
  const controller = new AbortController();
  await client.listTools({ signal: controller.signal });
  await client.callTool("echo", {}, { signal: controller.signal });
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.requests.filter(r => r.message?.method === "notifications/cancelled").length, 0);
});

test("connection timeout includes the initialized notification", async t => {
  const f = await fixture(t, {
    handle(req, res, message) {
      return message?.method === "notifications/initialized";
    }
  });
  const client = new McpHttpClient({ url: f.url, timeout: 50 });
  await assert.rejects(client.connect(), isCode("TIMEOUT"));
  await assert.rejects(client.listTools(), isCode("STATE"));
  await client.close();
});
