const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

let handler;
const obsidian = createObsidianMock({ requestUrl: options => handler(options) });
const { jsonRequest, streamChatRequest, requestOptionsFor, isAbortError } = requireWithMocks("src/models/http", { obsidian });

const quiet = t => t.mock.method(console, "error", () => {});
const never = () => new Promise(() => {});

test("requests stop waiting when their timeout elapses", async t => {
  quiet(t);
  handler = never;
  await assert.rejects(jsonRequest("https://example.com/v1/x", "POST", { input: ["secret text"] }, "sk-secret", { timeout: 20 }),
    error => isAbortError(error) && /timed out after 20 ms/.test(error.message) && !error.message.includes("sk-secret"));
});

test("a caller's AbortSignal cancels a pending request, including one that is already aborted", async t => {
  quiet(t);
  handler = never;
  const controller = new AbortController();
  const pending = jsonRequest("https://example.com/v1/x", "POST", {}, "", { signal: controller.signal, timeout: 0 });
  controller.abort();
  await assert.rejects(pending, error => isAbortError(error) && /cancelled/.test(error.message));
  await assert.rejects(jsonRequest("https://example.com/v1/x", "GET", undefined, "", { signal: controller.signal }),
    error => isAbortError(error));
});

test("a completed request is unaffected by a later abort or a disabled timeout", async () => {
  handler = async () => ({ status: 200, json: { ok: true } });
  const controller = new AbortController();
  assert.deepEqual(await jsonRequest("https://example.com/v1/x", "GET", undefined, "", { signal: controller.signal, timeout: 0 }), { ok: true });
  controller.abort();
});

test("error bodies are truncated before they are processed", async t => {
  quiet(t);
  handler = async () => ({ status: 500, text: "x".repeat(5_000_000) });
  await assert.rejects(jsonRequest("https://example.com/v1/x"), error => error.status === 500 && error.message.length < 2300);
});

test("DLP callers can suppress provider error details, including partial echoed secrets", async t => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args.join(" ")));
  handler = async () => ({ status: 500, text: "partial-private-fragment" });
  await assert.rejects(jsonRequest("http://localhost/api/chat", "POST", { messages: [
    { content: "full partial-private-fragment note" }
  ] }, "", { includeErrorDetails: false }), /HTTP 500.*Response details withheld/);
  handler = () => { throw new Error("partial-private-fragment"); };
  await assert.rejects(jsonRequest("http://localhost/api/chat", "POST", {}, "", { includeErrorDetails: false }),
    error => !error.message.includes("partial-private-fragment"));
  assert.ok(logs.every(log => !log.includes("partial-private-fragment")));
});

test("requests requiring redirect protection never fall back to requestUrl", async t => {
  quiet(t);
  let called = false;
  handler = async () => { called = true; return { status: 200, json: {} }; };
  await assert.rejects(jsonRequest("http://localhost/api/chat", "POST", { input: "private" }, "",
    { requireNodeTransport: true }), /redirect-refusing desktop transport is required/);
  assert.equal(called, false);
});

test("timeout settings: seconds, zero disables, default otherwise", () => {
  assert.equal(requestOptionsFor({ requestTimeoutSeconds: 30 }).timeout, 30000);
  assert.equal(requestOptionsFor({ requestTimeoutSeconds: 0 }).timeout, 0);
  assert.equal(requestOptionsFor({}).timeout, 600000);
  assert.equal(requestOptionsFor({ requestTimeoutSeconds: -1 }).timeout, 600000);
  const signal = new AbortController().signal;
  assert.equal(requestOptionsFor({}, signal).signal, signal);
});

function sseResponse(chunks, { stall = false, signal } = {}) {
  const encoder = new TextEncoder();
  return { ok: true, status: 200, body: new ReadableStream({
    async start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (!stall) controller.close();
      else signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    }
  }) };
}

test("streaming refuses redirects, passes the abort signal and cancels a stalled stream", async t => {
  quiet(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let init;
  globalThis.fetch = async (_url, options) => {
    init = options;
    return sseResponse(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"]);
  };
  const result = await streamChatRequest("https://example.com/v1/chat", { model: "m" }, "sk", false, null, { timeout: 0 });
  assert.equal(result.choices[0].message.content, "hi");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);

  globalThis.fetch = async (_url, options) => sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n'], { stall: true, signal: options.signal });
  await assert.rejects(streamChatRequest("https://example.com/v1/chat", {}, "", false, null, { timeout: 30 }),
    error => isAbortError(error) && /timed out/.test(error.message));

  const controller = new AbortController();
  globalThis.fetch = async (_url, options) => sseResponse([], { stall: true, signal: options.signal });
  const pending = streamChatRequest("https://example.com/v1/chat", {}, "", false, null, { signal: controller.signal, timeout: 0 });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, error => isAbortError(error) && /cancelled/.test(error.message));
});

test("streaming error responses are read only up to a bound", async t => {
  quiet(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let pulled = 0;
  globalThis.fetch = async () => ({ ok: false, status: 502, body: new ReadableStream({
    pull(controller) { pulled++; controller.enqueue(new TextEncoder().encode("e".repeat(1024))); }
  }) });
  await assert.rejects(streamChatRequest("https://example.com/v1/chat", {}, "", false, null, { timeout: 0 }),
    error => error.status === 502);
  assert.ok(pulled < 20, `read ${pulled} chunks`);
});

test("desktop requests refuse redirects so the key and body never reach the redirect target", async t => {
  quiet(t);
  const http = require("node:http");
  const zlib = require("node:zlib");
  delete require.cache[require.resolve("../../src/models/http")];
  const desktop = requireWithMocks("src/models/http", {
    obsidian: createObsidianMock({ Platform: { isDesktopApp: true }, requestUrl: () => assert.fail("requestUrl must not be used on desktop") })
  });
  const targetHits = [];
  const target = http.createServer((request, response) => { targetHits.push(request.headers.authorization); response.end("{}"); });
  const origin = http.createServer((request, response) => {
    request.resume();
    if (request.url === "/gzip") {
      response.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      response.end(zlib.gzipSync(JSON.stringify({ ok: request.headers.authorization === "Bearer sk-secret" })));
      return;
    }
    const code = Number(request.url.slice(1));
    response.writeHead(code, { location: `http://localhost:${target.address().port}/stolen` });
    response.end();
  });
  await Promise.all([target, origin].map(server => new Promise(resolve => server.listen(0, "127.0.0.1", resolve))));
  t.after(() => { target.close(); origin.close(); });
  const base = `http://127.0.0.1:${origin.address().port}`;
  for (const code of [301, 302, 307, 308]) {
    await assert.rejects(desktop.jsonRequest(`${base}/${code}`, "POST", { input: ["private note"] }, "sk-secret"),
      error => new RegExp(`Refused HTTP ${code} redirect to http://localhost:`).test(error.message) && !error.message.includes("sk-secret"));
  }
  assert.deepEqual(targetHits, []);
  assert.deepEqual(await desktop.jsonRequest(`${base}/gzip`, "GET", undefined, "sk-secret"), { ok: true });
});
