const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const mocks = { obsidian: createObsidianMock() };
const { approveEmbedding, isLocalEmbeddingEndpoint } = requireWithMocks("src/retrieval/embedding-privacy", mocks);
const { KnowledgeBase } = requireWithMocks("src/retrieval/knowledge", mocks);
const { IndexJobs, JobsView } = requireWithMocks("src/retrieval/jobs", mocks);

const settings = {
  embeddingUrl: "https://embed.example.com/v1",
  piiScanEnabled: false,
  piiRules: [
    { id: "secret", name: "Secret", pattern: "SECRET", targets: ["all_vault_content"] },
    { id: "tool", name: "Tool only", pattern: "TOOL", targets: ["vault_read_file"] }
  ]
};

test("embedding endpoint locality uses the shared loopback host definition", () => {
  for (const url of ["http://localhost:11434", "http://127.0.0.1", "http://[::1]", "http://LOCALHOST"]) {
    assert.equal(isLocalEmbeddingEndpoint(url), true, url);
  }
  for (const url of ["https://public.example", "https://localhost.example", "http://127.9.8.7", "http://10.2.3.4",
    "http://172.31.2.3", "http://192.168.3.4", "http://[fd12::1]", "http://[::ffff:192.168.1.1]",
    "http://[2001:4860::1]", "http://private-host"]) {
    assert.equal(isLocalEmbeddingEndpoint(url), false, url);
  }
  assert.throws(() => isLocalEmbeddingEndpoint("https://user:pass@example.com"), /without credentials/);
});

test("remote embeddings always scan global rules and require explicit approval", async () => {
  const prompts = [];
  const ask = async details => { prompts.push(details); return true; };
  assert.equal(await approveEmbedding(settings, ["plain TOOL"], { type: "query" }, ask), true);
  assert.equal(prompts.length, 0);
  assert.equal(await approveEmbedding(settings, ["SECRET"], { type: "file", path: "note.md" }, ask), true);
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].source, { type: "file", path: "note.md" });
  assert.equal(prompts[0].destination, "https://embed.example.com");
  assert.deepEqual(prompts[0].rules.map(rule => rule.ruleId), ["secret"]);
  assert.equal(await approveEmbedding(settings, ["SECRET"], { type: "query" }, null), false);
  assert.equal(await approveEmbedding({ ...settings, embeddingUrl: "http://192.168.0.2" },
    ["SECRET"], { type: "query" }, null), false);
  assert.equal(await approveEmbedding({ ...settings, embeddingUrl: "http://127.0.0.1:11434" },
    ["SECRET"], { type: "query" }, null), true);
});

test("denied files are skipped without embedding or changing fingerprints, and other files continue", async () => {
  const files = ["denied.md", "approved.md", "ordinary.md"].map(path => ({
    path, extension: "md", stat: { mtime: 2, size: 2 }
  }));
  const vault = { getMarkdownFiles: () => files,
    cachedRead: async item => item.path === "ordinary.md" ? "plain" : "SECRET" };
  const sent = [], upserts = [], prompts = [];
  const models = { embed: async texts => { sent.push(...texts); return texts.map(() => [1]); } };
  const store = { list: async () => [{ id: "denied.md:0", path: "denied.md" }],
    upsert: async chunks => upserts.push(...chunks), delete: async () => {} };
  const jobs = new IndexJobs();
  const state = { files: { "denied.md": [1, 1] } };
  const kb = new KnowledgeBase(vault, models, store, jobs, { embeddingPrivacy: settings,
    requestApproval: async request => { prompts.push(request.source.path); return request.source.path === "approved.md"; } });
  assert.equal(await kb.index({ state }), 3);
  assert.deepEqual(prompts, ["denied.md", "approved.md"]);
  assert.deepEqual(sent, ["SECRET", "plain"]);
  assert.deepEqual(upserts.map(chunk => chunk.path), ["approved.md", "ordinary.md"]);
  assert.deepEqual(state.files["denied.md"], [1, 1]);
  assert.equal(kb.skipped, 1);
  assert.equal(jobs.items[0].status, "skipped");
});

test("remote query denial blocks embedding; local or approved queries proceed", async () => {
  let calls = 0;
  const models = { embed: async () => { calls++; return [[1]]; } };
  const store = { search: async () => [] };
  const kb = new KnowledgeBase({}, models, store, null, { embeddingPrivacy: settings, requestApproval: async () => false });
  await assert.rejects(kb.search("SECRET"), /query blocked/);
  assert.equal(calls, 0);
  await kb.search("ordinary");
  assert.equal(calls, 1);
  await kb.search("SECRET", async () => true);
  assert.equal(calls, 2);
});

test("a denied full reindex is retried and attachment denial never embeds", async () => {
  const file = { path: "note.md", extension: "md", stat: { mtime: 1, size: 6 } };
  const state = { files: { [file.path]: [1, 6] } };
  let embeddings = 0;
  const kb = new KnowledgeBase({ getMarkdownFiles: () => [file], cachedRead: async () => "SECRET" },
    { embed: async () => { embeddings++; return [[1]]; } },
    { list: async () => [], upsert: async () => {}, delete: async () => {} }, null,
    { embeddingPrivacy: settings, requestApproval: async () => false });
  await kb.index({ state, full: true });
  assert.equal(state.files[file.path], undefined);
  await kb.index({ state });
  assert.equal(kb.skipped, 1);
  await assert.rejects(kb.indexAttachment(file), /not approved/);
  assert.equal(embeddings, 0);
});

test("jobs independently resolve simultaneous approvals and show matched context", async () => {
  const jobs = new IndexJobs();
  const view = new JobsView(null, jobs);
  let buttons = [], rendered = [];
  const element = () => ({
    empty() { buttons = []; rendered = []; },
    createEl(tag, options = {}) {
      if (options.text) rendered.push(options.text);
      return { ...element(), addEventListener(event, callback) {
        if (tag === "button" && event === "click") buttons.push({ text: options.text, callback });
      } };
    },
    createSpan: element
  });
  view.contentEl = element();
  await view.onOpen();
  const first = jobs.requestApproval({ source: { type: "file", path: "a.md" }, destination: "https://example.com",
    rules: [{ name: "Secret", matches: ["SECRET"], contexts: ["before SECRET after"] }] });
  const second = jobs.requestApproval({ source: { type: "query" }, destination: "https://example.com", rules: [] });
  assert.ok(rendered.includes("Context: before SECRET after"));
  buttons.find(button => button.text === "Skip file").callback();
  assert.equal(await first, false);
  buttons.find(button => button.text === "Approve once").callback();
  assert.equal(await second, true);
  await view.onClose();
});

test("closing the last jobs view denies pending approvals", async () => {
  const jobs = new IndexJobs();
  const view = new JobsView(null, jobs);
  const element = () => ({ empty() {}, createEl: element, createSpan: element, addEventListener() {} });
  view.contentEl = element();
  await view.onOpen();
  const request = jobs.requestApproval({ source: { type: "query" }, destination: "https://example.com", rules: [] });
  assert.equal(jobs.pendingApprovals.length, 1);
  await view.onClose();
  assert.equal(await request, false);
  assert.equal(jobs.pendingApprovals.length, 0);
});
