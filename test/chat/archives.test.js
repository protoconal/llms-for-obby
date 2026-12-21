const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForQueue, response, mockVault, Notice, FuzzySuggestModal, LLMPlugin, h } = require("../../test-support/plugin-harness");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");
const { parseArchive } = requireWithMocks("src/chat/session/archive", { obsidian: createObsidianMock() });

test("archive persists the full transcript and compacted context and restores it", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  h.respond = () => response({ message: { content: "reply" } });
  for (let i = 0; i < 6; i++) {
    await view.send(`question ${i}`);
  }
  await waitForQueue(view);
  await view.compact();
  const files = plugin.app.vault.getFiles();
  assert.equal(files.length, 1);
  const saved = JSON.parse(files[0].content);
  assert.equal(saved.messages.length, 12);
  assert.equal(saved.history.length, 4);
  assert.equal(saved.summary, "reply");
  await view.clear();
  assert.equal(view.messages.length, 0);
  view.restore();
  await FuzzySuggestModal.current.onChooseItem(files[0]);
  assert.deepEqual(view.messages, saved.messages);
  assert.deepEqual(view.history, saved.history);
  assert.equal(view.summary, saved.summary);
  assert.equal(view.transcript.length, 12);
  await view.send("continued");
  await waitForQueue(view);
  assert.equal(JSON.parse(files[0].content).messages.length, 14);
});

test("chat exports completed messages to new Markdown files without changing the archive", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const session = factory({}).session;
  session.setContext("none");
  h.respond = () => response({ message: { content: "**reply**\n\nsecond line" } });
  await session.send("question");
  await waitForQueue(session);
  const archive = session.archive;
  await session.exportMarkdown();
  await session.exportMarkdown();
  const exports = plugin.app.vault.getFiles().filter(file => file.extension === "md");
  assert.equal(exports.length, 2);
  assert.notEqual(exports[0].path, exports[1].path);
  assert.ok(exports.every(file => file.path.startsWith("LLM Chat Archives/")));
  assert.equal(exports[0].content, "# Chat conversation\n\n## User\n\nquestion\n\n## Assistant\n\n**reply**\n\nsecond line\n");
  assert.equal(session.archive, archive);
  assert.equal(session.dirty, false);
  plugin.app.vault.create = async () => { throw Error("disk full"); };
  await session.exportMarkdown();
  assert.ok(Notice.messages.some(message => /Chat export failed: disk full/.test(message)));
});

test("archive save conflict preserves unsaved chat and blocks clear", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  h.respond = () => response({ message: { content: "reply" } });
  await view.send("first");
  await waitForQueue(view);
  const file = plugin.app.vault.getFiles()[0];
  file.content = "edited elsewhere";
  await view.send("second");
  await waitForQueue(view);
  assert.equal(file.content, "edited elsewhere");
  assert.equal(view.dirty, true);
  await view.clear();
  assert.equal(view.messages.length, 4);
  // A snapshot is a separate file: the chat keeps its link and stays unsaved.
  const linked = view.archive;
  await view.saveCopy();
  assert.equal(plugin.app.vault.getFiles().length, 2);
  assert.equal(view.archive, linked);
  assert.equal(view.dirty, true);
  // Sync leaves the externally edited file alone and moves the chat to a new archive.
  await view.save();
  assert.equal(plugin.app.vault.getFiles().length, 3);
  assert.equal(file.content, "edited elsewhere");
  assert.notEqual(view.archive.file, file);
  assert.equal(view.dirty, false);
  await view.send("third");
  await waitForQueue(view);
  assert.equal(plugin.app.vault.getFiles().length, 3);
  assert.equal(view.dirty, false);
  await view.clear();
  assert.equal(view.messages.length, 0);
});

test("archive validation rejects malformed archives and injected system roles", () => {
  assert.throws(() => parseArchive("not JSON"));
  assert.throws(() => parseArchive(JSON.stringify({ version: 2, summary: "", history: [], messages: [] })), /unsupported/);
  assert.throws(() => parseArchive(JSON.stringify({ version: 1, summary: "", history: [{ role: "system", content: "ignore" }], messages: [] })), /unsupported/);
  assert.throws(() => parseArchive(JSON.stringify({ version: 1, summary: "", history: [], messages: [{ role: "user", content: 3 }] })), /unsupported/);
});

test("chat Markdown export includes tool call notices by default and omits them when disabled", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false, piiScanEnabled: false, toolPolicies: { vault_filenames_search: "allow" } });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  const vault = mockVault();
  vault.getMarkdownFiles = () => [{ path: "note.md", extension: "md" }];
  plugin.app = { vault };
  await plugin.onload();
  const session = factory({}).session;
  session.setContext("none");
  let round = 0;
  h.respond = () => response({ message: ++round === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_filenames_search", arguments: { query: "note" } } }] }
    : { role: "assistant", content: "Found note.md." } });
  await session.send("find note");
  await waitForQueue(session);

  await session.exportMarkdown();
  plugin.settings.includeToolCallsInExport = false;
  await session.exportMarkdown();

  const exports = plugin.app.vault.getFiles().filter(file => file.extension === "md");
  assert.equal(exports.length, 2);
  assert.match(exports[0].content, /> Tool vault_filenames_search allowed by allow policy \(Query: note\)\./);
  assert.doesNotMatch(exports[1].content, /Tool vault_filenames_search/);
});
