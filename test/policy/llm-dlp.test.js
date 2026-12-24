const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const obsidian = createObsidianMock({ Platform: { isDesktopApp: true } });
const http = requireWithMocks("src/models/http", { obsidian });
let respond;
let requests;
let metadata;
const mocks = { obsidian, "/models/http": { ...http, jsonRequest: async (url, method, body, key, options) => {
  const request = { url, method, body, key, options };
  requests.push(request);
  if (url.endsWith("/api/show")) return metadata;
  return respond(request);
} } };
const { scanDlp, approveDlp, validateDlpSettings, createChatDlpApproval } = requireWithMocks("src/policy/llm-dlp", mocks);
const { approveEmbedding } = requireWithMocks("src/retrieval/embedding-privacy", mocks);
const { runChat } = requireWithMocks("src/chat/loop/chat-loop", mocks);
const { createPrivacyGate } = requireWithMocks("src/chat/loop/privacy-gate", mocks);
const { SUBPLUGIN_SOURCE } = require("../../src/shared/constants");
const settings = { dlpEnabled: true, piiScanEnabled: false, piiRules: [],
  chatProvider: "openai", chatUrl: "https://chat.example/v1", chatModel: "chat",
  embeddingUrl: "https://embedding.example/v1" };
const verdict = categories => ({ done: true, done_reason: "stop", message: { content: JSON.stringify({ categories }) } });
const limits = { discover: async () => ({}), warn: async () => {} };
test.beforeEach(() => {
  requests = [];
  metadata = { model_info: { "general.architecture": "qwen3" } };
  respond = () => verdict([]);
});

test("DLP is opt-in and accepts only loopback URLs without credentials", async () => {
  assert.deepEqual(await scanDlp({}, "private"), []);
  assert.equal(requests.length, 0);
  for (const dlpUrl of ["https://dlp.example", "http://192.168.1.2", "http://localhost.example",
    "https://user:pass@localhost", "http://localhost?redirect=remote", "file:///tmp/x"]) {
    assert.throws(() => validateDlpSettings({ dlpUrl }), /loopback|credentials|HTTP/);
  }
  for (const dlpUrl of ["http://localhost:11434", "http://127.0.0.1:11434", "http://[::1]:11434"]) {
    assert.equal(validateDlpSettings({ dlpUrl }).model, "qwen3:4b");
  }
  assert.throws(() => validateDlpSettings({ dlpModel: "" }), /model/);
});

test("DLP model names reject whitespace and every ASCII control character", () => {
  for (let code = 0; code <= 0x1f; code++) {
    assert.throws(() => validateDlpSettings({ dlpModel: `model${String.fromCharCode(code)}name` }), /model/);
  }
  for (const whitespace of [" ", "\u00a0", "\u1680", "\u2000", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff"]) {
    assert.throws(() => validateDlpSettings({ dlpModel: `model${whitespace}name` }), /model/);
  }
  assert.equal(validateDlpSettings({ dlpModel: "model-name:latest" }).model, "model-name:latest");
  assert.equal(validateDlpSettings({ dlpModel: "model\ud800name" }).model, "model\ud800name");
  assert.throws(() => validateDlpSettings({ dlpModel: "model\ud800 name" }), /model/);
});

test("development remote bypass requires literal true and preserves scan and approval protections", async () => {
  const remote = { ...settings, dlpUrl: "http://192.168.1.2:11434", dlpAllowRemoteDev: true };
  for (const value of [undefined, false, "true", 1]) {
    await assert.rejects(scanDlp({ ...remote, dlpAllowRemoteDev: value }, "synthetic input"), /loopback/);
  }
  assert.equal(requests.length, 0);
  respond = request => {
    assert.equal(request.url, "http://192.168.1.2:11434/api/chat");
    assert.equal(request.options.requireNodeTransport, true);
    assert.equal(request.options.includeErrorDetails, false);
    assert.equal(request.key, "");
    return verdict(["health"]);
  };
  await assert.rejects(approveDlp(remote, "synthetic input", null), /explicit approval/);
  await approveDlp(remote, "synthetic input", async () => true);
  metadata = { remote_model: "cloud", model_info: {} };
  requests = [];
  await assert.rejects(scanDlp(remote, "synthetic input"), /locally installed/);
  assert.equal(requests.length, 1);
  for (const dlpUrl of ["file:///tmp/x", "https://user:pass@remote.example", "https://remote.example?x=1"]) {
    assert.throws(() => validateDlpSettings({ ...remote, dlpUrl }), /HTTP|credentials/);
  }
});

test("bounded overlapping scans cover the entire input and return categories, not secret text", async () => {
  const input = { text: "prefix " + "x".repeat(3980) + "synthetic-secret-at-boundary" + "y".repeat(4500) + " final" };
  respond = request => {
    assert.equal(request.body.think, false);
    assert.equal(request.body.truncate, false);
    assert.equal(request.body.shift, false);
    assert.equal(request.key, "");
    assert.equal(request.options.includeErrorDetails, false);
    assert.equal(request.options.requireNodeTransport, true);
    return verdict(["health", "credentials"]);
  };
  const findings = await scanDlp(settings, input);
  assert.deepEqual(findings.map(finding => finding.ruleId), ["llm-dlp:health", "llm-dlp:credentials"]);
  assert.ok(findings.every(finding => finding.canRedact === false));
  assert.ok(!JSON.stringify(findings).includes("synthetic-secret"));
  const chunks = requests.filter(request => request.url.endsWith("/api/chat")).map(request => request.body.messages[1].content);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every(chunk => chunk.length <= 4000));
  assert.equal(chunks[0].slice(-512), chunks[1].slice(0, 512));
  assert.equal(chunks[0] + chunks.slice(1).map(chunk => chunk.slice(512)).join(""), JSON.stringify(input));
});

test("malformed, incomplete, duplicate, unknown and oversized classifications fail closed", async () => {
  const bad = [
    { done: false, message: { content: '{"categories":[]}' } },
    { ...verdict([]), done_reason: "length" },
    { ...verdict([]), message: { content: "not JSON" } },
    { ...verdict([]), message: { content: '{"categories":[],"reason":"private text"}' } },
    verdict(["unknown"]), verdict(["health", "health"]),
    { ...verdict([]), message: { content: '{"categories":"health"}' } },
    { ...verdict([]), message: { content: " ".repeat(2049) } }
  ];
  for (const result of bad) {
    respond = () => result;
    await assert.rejects(approveDlp(settings, "input", async () => true), /DLP scan blocked/);
  }
  requests = [];
  await assert.rejects(scanDlp(settings, "x".repeat(128001)), /scan limit/);
  assert.equal(requests.length, 0);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(scanDlp(settings, "input", { signal: controller.signal }), /cancelled/);
});

test("cloud-model metadata is rejected before any sensitive content is sent", async () => {
  for (const value of [
    { remote_host: "https://ollama.com", remote_model: "cloud", model_info: {} }, {}, null
  ]) {
    metadata = value;
    requests = [];
    await assert.rejects(scanDlp(settings, "private input"), /locally installed/);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body, { model: "qwen3:4b" });
  }
});

test("flags require literal true approval; scanner failures never become approvals", async () => {
  respond = () => verdict(["health"]);
  for (const decision of [undefined, false, { action: "redact" }, "true"]) {
    await assert.rejects(approveDlp(settings, "input", async () => decision), /explicit approval/);
  }
  await assert.rejects(approveDlp(settings, "input", null), /explicit approval/);
  await approveDlp(settings, "input", async () => true);
  respond = () => { throw new Error("reader offline"); };
  let asked = false;
  await assert.rejects(approveDlp(settings, "input", async () => { asked = true; return true; }), /reader offline/);
  assert.equal(asked, false);
});

test("chat endpoints are gated by DLP regardless of loopback or remote host", async () => {
  const messages = [{ role: "user", content: "synthetic private medical record" }];
  respond = request => request.url.endsWith("/api/chat") ? verdict(["health"])
    : { choices: [{ message: { content: "answer" } }] };
  let audited = 0;
  await assert.rejects(runChat(settings, limits, messages, { onRequestSent: () => { audited++; } }), /explicit approval/);
  assert.equal(audited, 0);
  assert.ok(requests.every(request => new URL(request.url).hostname === "127.0.0.1"));
  assert.equal(await runChat(settings, limits, messages, { onSensitiveContent: async () => true }), "answer");
  assert.deepEqual(requests.at(-2).body.messages[1].content, JSON.stringify(requests.at(-1).body));

  requests = [];
  await assert.rejects(runChat({ ...settings, chatUrl: "http://localhost:8080/v1" }, limits, messages),
    /explicit approval/);
  assert.equal(requests.some(request => request.url.endsWith("/api/show")), true);
  assert.equal(requests.some(request => request.url === "http://localhost:8080/v1/chat/completions"), false);
  assert.equal(await runChat({ ...settings, chatUrl: "http://localhost:8080/v1" }, limits, messages,
    { onSensitiveContent: async () => true }), "answer");
});

test("tool results are scanned again in subsequent remote chat rounds", async () => {
  let chatCalls = 0;
  respond = request => {
    if (request.url.endsWith("/api/chat")) {
      return verdict(request.body.messages[1].content.includes("private diagnosis") ? ["health"] : []);
    }
    chatCalls++;
    return { choices: [{ message: { role: "assistant", tool_calls: [{
      id: "call", type: "function", function: { name: "vault_read_file", arguments: '{"path":"note.md"}' }
    }] } }] };
  };
  await assert.rejects(runChat({ ...settings, defaultToolPolicy: "allow" }, limits, [{ role: "user", content: "Read note" }],
    { readFile: async () => "private diagnosis" }), /explicit approval/);
  assert.equal(chatCalls, 1);
});

test("reuses unchanged DLP chunks across chat rounds but asks for approval each time", async () => {
  metadata.modified_at = "2026-01-01T00:00:00Z";
  const history = ["Synthetic private profile",
    ...Array.from({ length: 700 }, (_, i) => `Synthetic context line ${i}.`)].join("\n");
  let chatCalls = 0;
  const approvals = [];
  const scans = [0, 0, 0];
  respond = request => {
    if (request.url.endsWith("/api/chat")) {
      scans[chatCalls]++;
      const { content } = request.body.messages[1];
      return verdict([
        ...(content.includes("private profile") ? ["personal"] : []),
        ...(content.includes("private diagnosis") ? ["health"] : [])
      ]);
    }
    if (++chatCalls === 3) return { choices: [{ message: { content: "answer" } }] };
    return { choices: [{ message: { role: "assistant", tool_calls: [{
      id: `call-${chatCalls}`, type: "function", function: { name: "vault_read_file", arguments: '{"path":"note.md"}' }
    }] } }] };
  };
  assert.equal(await runChat({ ...settings, defaultToolPolicy: "allow" }, limits, [{ role: "user", content: history }], {
    readFile: async () => chatCalls === 1 ? "ordinary result" : "private diagnosis",
    onSensitiveContent: async findings => { approvals.push(findings.map(finding => finding.ruleId)); return true; }
  }), "answer");
  assert.deepEqual(approvals, [
    ["llm-dlp:personal"], ["llm-dlp:personal"], ["llm-dlp:personal", "llm-dlp:health"]
  ]);
  assert.equal(requests.filter(request => request.url.endsWith("/api/show")).length, 3);
  assert.deepEqual(scans, [6, 1, 1]);
});

test("cached DLP verdicts require the same verified reader revision", async () => {
  const approve = createChatDlpApproval(settings, null);
  const input = "synthetic input";
  metadata.modified_at = "2026-01-01T00:00:00Z";
  await approve(input);
  await approve(input);
  assert.deepEqual(requests.map(request => request.url.split("/").at(-1)), ["show", "chat", "show"]);

  metadata.modified_at = "2026-01-01T00:01:00Z";
  respond = () => verdict(["health"]);
  await assert.rejects(approve(input), /explicit approval/);
  assert.equal(requests.at(-1).url.endsWith("/api/chat"), true);

  metadata.remote_model = "cloud";
  await assert.rejects(approve(input), /locally installed/);
  assert.equal(requests.at(-1).url.endsWith("/api/show"), true);

  delete metadata.remote_model;
  delete metadata.modified_at;
  await assert.rejects(approve(input), /explicit approval/);
  await assert.rejects(approve(input), /explicit approval/);
  assert.deepEqual(requests.slice(-4).map(request => request.url.split("/").at(-1)), ["show", "chat", "show", "chat"]);
});

test("remote embeddings combine pattern and DLP approvals, while local embeddings bypass both", async () => {
  respond = () => verdict(["health"]);
  const embeddingSettings = { ...settings, piiRules: [
    { id: "secret", name: "Secret", pattern: "SECRET", targets: ["all_vault_content"] }
  ] };
  assert.equal(await approveEmbedding(embeddingSettings, ["SECRET"], { type: "query" }, null), false);
  let asked = 0;
  assert.equal(await approveEmbedding(embeddingSettings, ["SECRET"], { type: "query" }, async request => {
    asked++;
    assert.deepEqual(request.rules.map(rule => rule.ruleId), ["secret", "llm-dlp:health"]);
    return true;
  }), true);
  assert.equal(asked, 1);
  requests = [];
  assert.equal(await approveEmbedding({ ...embeddingSettings, embeddingUrl: "http://127.0.0.1" },
    ["SECRET"], { type: "query" }, null), true);
  assert.equal(requests.length, 0);
});

test("external arguments require separate DLP approval for MCP and in-process subplugins", async () => {
  respond = () => verdict(["credentials"]);
  for (const source of ["MCP", SUBPLUGIN_SOURCE]) {
    const task = { name: "external", args: { token: "synthetic token" },
      tool: { external: { destination: "external destination", source } } };
    const gate = createPrivacyGate({ rules: [], conversation: [], settings });
    await assert.rejects(gate.approveExternalArguments(task), /explicit approval/);
    let asked = 0;
    const approvedGate = createPrivacyGate({ rules: [], conversation: [], settings,
      onExternalSensitiveContent: async (findings, destination) => {
        asked++;
        assert.equal(destination, "external destination");
        assert.equal(findings[0].ruleId, "llm-dlp:credentials");
        return true;
      } });
    await approvedGate.approveExternalArguments(task);
    assert.equal(asked, 1);
  }
});
