const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForQueue, response, mockVault, Notice, LLMPlugin, h, api: { DEFAULTS, recommendModel, compactConversation } } = require("../../test-support/plugin-harness");

test("chat sends retrieved context and wiki never overwrites an existing page", async () => {
  h.requests = [];
  h.respond = options => {
    if (options.url.endsWith("/api/embed")) return response({ embeddings: [[1]] });
    if (options.url.endsWith("/collections")) return response({ id: "id" });
    if (options.url.endsWith("/query")) return response({ documents: [["reference"]], metadatas: [[{ path: "other.md" }]] });
    if (options.url.endsWith("/api/chat")) return response({ message: { content: "generated" } });
    throw new Error("Unexpected request");
  };
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "chroma" };
  let created;
  plugin.app = {
    vault: {
      cachedRead: async () => "source",
      getAbstractFileByPath: path => path === "note - Wiki.md",
      create: async (path, text) => (created = { path, text })
    },
    workspace: {
      getActiveFile: () => ({ path: "note.md", extension: "md" }),
      getLeaf: () => ({ openFile: async () => {} })
    }
  };
  assert.equal(await plugin.answer("question"), "generated");
  const messages = JSON.parse(h.requests.find(r => r.url.endsWith("/api/chat")).body).messages;
  assert.match(messages[1].content, /other\.md\nreference/);
  await plugin.generateWiki();
  assert.deepEqual(created, { path: "note - Wiki 1.md", text: "generated" });
});

test("plugin bootstraps commands and chat session can send and clear a message", async () => {
  const plugin = new LLMPlugin();
  const commands = [];
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = command => commands.push(command.id);
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  assert.deepEqual(commands, ["open-chat", "open-chat-sessions", "open-skills", "open-index-jobs", "index-vault", "full-reindex-vault", "run-skill", "generate-wiki"]);
  const view = factory({}).session;
  assert.equal(view.contextMode, "active");
  view.setContext("none");
  h.respond = () => response({ message: { content: "hello" } });
  h.requests = [];
  assert.equal(await view.send("hi"), true);
  await waitForQueue(view);
  assert.deepEqual(view.transcript.filter(m => m.role !== "notice").map(m => m.content), ["hi", "hello"]);
  assert.ok(view.transcript.some(m => /automatic compaction is disabled/.test(m.content)));
  assert.equal(h.requests.length, 1);
  await view.clear();
  assert.deepEqual(view.transcript, []);
  assert.deepEqual(view.history, []);
});

test("attachment reads require approval and are restricted to attached note paths", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model" };
  plugin.knowledge = () => ({ search: async () => [] });
  let reads = 0;
  plugin.app = { vault: {
    getAbstractFileByPath: path => ({ path, extension: "md" }),
    cachedRead: async () => { reads++; return "x".repeat(5000); }
  } };
  let requested = "LLM Chat Attachments/note.md";
  h.requests = [];
  h.respond = () => h.requests.length === 1 ? response({ choices: [{ message: {
    role: "assistant", tool_calls: [{ id: "read", type: "function",
      function: { name: "read_attachment", arguments: JSON.stringify({ path: requested, offset: 0 }) } }]
  } }] }) : response({ choices: [{ message: { role: "assistant", content: "done" } }] });
  const answer = approve => plugin.answer("Use the note", {
    contextMode: "retrieval", activeNotePath: null, requestToolPermission: approve,
    attachmentPaths: ["LLM Chat Attachments/note.md"]
  });
  assert.equal(await answer(async () => true), "done");
  const result = JSON.parse(JSON.parse(h.requests[1].body).messages.at(-1).content);
  assert.equal(result.text.length, 4000);
  assert.equal(result.nextOffset, 4000);
  assert.equal(reads, 1);
  h.requests = [];
  assert.equal(await answer(async () => false), "done");
  assert.equal(reads, 1);
  requested = "private.md";
  h.requests = [];
  await assert.rejects(answer(async () => true), /not attached/);
  assert.equal(reads, 1);
});

test("session file silencing applies to active notes, retrieved excerpts and file reads only", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model",
    piiRules: [{ id: "secret", name: "Secret", pattern: "SECRET", targets: ["all_vault_content"] }],
    toolPolicies: { vault_read_file: "allow" } };
  plugin.app = { vault: {
    getAbstractFileByPath: path => ({ path, extension: "md" }),
    cachedRead: async () => "SECRET"
  } };
  plugin.knowledge = () => ({ search: async () => [{ path: "one.md", text: "SECRET" }, { path: "two.md", text: "SECRET" }] });
  const silencedPiiRules = new Map();
  const prompts = [];
  h.requests = [];
  h.respond = () => response({ choices: [{ message: { role: "assistant", content: "done" } }] });
  const onSensitiveContent = rules => {
    prompts.push(rules);
    return prompts.length === 1 ? { action: "silence", ruleId: "secret", path: "one.md" } : true;
  };
  assert.equal(await plugin.answer("SECRET", { contextMode: "both", activeNotePath: "one.md",
    silencedPiiRules, onSensitiveContent }), "done");
  assert.deepEqual(prompts[0][0].paths.sort(), ["one.md", "two.md"]);
  assert.deepEqual(prompts[1][0].paths, ["two.md"]);
  assert.equal(prompts[1][0].count, 2); // Other file and the user prompt still need approval.
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.includes("piiFileSources"), false);

  h.requests = [];
  const toolPrompts = [];
  h.respond = () => h.requests.length === 1 ? response({ choices: [{ message: {
    role: "assistant", tool_calls: [{ id: "read", type: "function",
      function: { name: "vault_read_file", arguments: JSON.stringify({ path: "one.md", offset: 0 }) } }]
  } }] }) : response({ choices: [{ message: { role: "assistant", content: "done" } }] });
  assert.equal(await plugin.answer("read it", { contextMode: "none", silencedPiiRules,
    requestToolPermission: async () => true,
    onSensitiveContent: rules => { toolPrompts.push(rules); return true; } }), "done");
  assert.equal(toolPrompts.length, 0);
  assert.equal(JSON.parse(JSON.parse(h.requests[1].body).messages.at(-1).content).text, "SECRET");
});

test("extracted image text is checked for PII before it is sent to chat", async () => {
  const { readFile } = require("node:fs/promises");
  const { join } = require("node:path");
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model",
    includeBinaryFiles: true,
    piiRules: [{ id: "email", name: "Email", pattern: "TEST\\.USER@EXAMPLE\\.COM", targets: ["all_vault_content"] }],
    toolPolicies: { vault_read_file: "allow" } };
  plugin.app = { vault: {
    getAbstractFileByPath: path => ({ path, extension: "png" }),
    readBinary: async () => readFile(join(__dirname, "../fixtures/vault/documents/synthetic-contact.png"))
  } };
  h.requests = [];
  h.respond = () => response({ choices: [{ message: { role: "assistant", tool_calls: [{
    id: "read", type: "function", function: { name: "vault_read_file",
      arguments: JSON.stringify({ path: "documents/synthetic-contact.png", offset: 0 }) }
  }] } }] });
  let detected;
  await assert.rejects(plugin.answer("read it", { contextMode: "none", requestToolPermission: async () => true,
    onSensitiveContent: rules => { detected = rules; return false; } }), /privacy rules matched/);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(detected[0].paths, ["documents/synthetic-contact.png"]);
});

test("model guidance is local, task-specific and honest about unsupported image input", () => {
  assert.match(recommendModel("Generate an embedding"), /Embedding model/);
  assert.match(recommendModel("Debug my function"), /Code-oriented/);
  assert.match(recommendModel("Prove this math theorem"), /Reasoning-oriented/);
  assert.match(recommendModel("Describe this image"), /currently sends text only/);
  assert.match(recommendModel("Summarize my notes"), /General-purpose/);
});

test("compaction summarizes older turns and preserves recent turns and prior summary", async () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: String(i) }));
  let prompt;
  const result = await compactConversation({ chat: async messages => { prompt = messages; return "new summary"; } }, "old summary", history);
  assert.equal(result.summary, "new summary");
  assert.deepEqual(result.history, history.slice(-4));
  assert.deepEqual(JSON.parse(prompt[1].content), { previousSummary: "old summary", messages: history.slice(0, -4) });
  assert.equal(history.length, 10);
  const short = await compactConversation({ chat: () => { throw Error("not called"); } }, "summary", history.slice(-4));
  assert.equal(short.summary, "summary");
});

test("automatic compaction keeps original conversation and input when summarization fails", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false, chatContextTokens: 3000, chatMaxTokens: 100 });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  view.history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}${"x".repeat(300)}` }));
  view.summary = "previous";
  h.respond = () => ({ status: 503, json: {} });
  assert.equal(await view.send("next question"), true);
  await waitForQueue(view);
  assert.equal(view.history.length, 10);
  assert.equal(view.summary, "previous");
  assert.match(view.queue[0].error, /503/);
  assert.equal(view.busy, false);
});

test("chat automatically compacts with available model tools and sends the summary on the next question", async () => {
  const plugin = new LLMPlugin();
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false, chatContextTokens: 4300, chatMaxTokens: 100 });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault: mockVault() };
  await plugin.onload();
  const view = factory({}).session;
  view.setContext("none");
  view.history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}${"x".repeat(300)}` }));
  h.requests = [];
  h.respond = () => response({ message: { content: h.requests.length === 1 ? "summary" : "answer" } });
  await view.send("next");
  await waitForQueue(view);
  assert.equal(h.requests.length, 2);
  assert.match(JSON.parse(h.requests[1].body).messages[1].content, /summary/);
  assert.equal(view.history.length, 6);
  assert.equal(view.summary, "summary");
  await view.clear();
  assert.equal(view.summary, "");
  assert.deepEqual(view.history, []);
});

test("answer includes compacted summary alongside recent history", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: false };
  h.requests = [];
  h.respond = () => response({ message: { content: "ok" } });
  await plugin.answer("next", { history: [{ role: "user", content: "recent" }], summary: "earlier summary" });
  const messages = JSON.parse(h.requests[0].body).messages;
  assert.match(messages[1].content, /earlier summary/);
  assert.equal(messages[2].content, "recent");
  assert.equal(messages[3].content, "next");
});

test("approved local vault tools return filename, text search and bounded file-read results", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const note = { path: "Projects/Meeting.md", extension: "md" };
  const archive = { path: "LLM Chat Archives/Meeting.md", extension: "md" };
  const noteText = "agenda " + "x".repeat(5000);
  const reads = [];
  const permissions = [];
  const activity = [];
  plugin.app = { vault: {
    getMarkdownFiles: () => [note, archive],
    getAbstractFileByPath: path => path === note.path ? note : path === archive.path ? archive : null,
    cachedRead: async file => { reads.push(file.path); return file === note ? noteText : "private agenda"; }
  } };
  const makeCall = (name, args) => ({ function: { name, arguments: args } });
  const calls = [
    makeCall("vault_filenames_search", { query: "meeting" }),
    makeCall("vault_obsidian_search", { query: "agenda" }),
    makeCall("vault_read_file", { path: note.path, offset: 4000 })
  ];
  h.requests = [];
  h.respond = () => ({ status: 200, json: { message: h.requests.length === 1
    ? { role: "assistant", tool_calls: calls }
    : { role: "assistant", content: "done" } } });
  assert.equal(await plugin.answer("find and read a note", {
    contextMode: "none", onSearch: query => activity.push(query),
    requestToolPermission: async request => { permissions.push(request); return true; } }), "done");
  assert.deepEqual(permissions, [
    { toolName: "vault_filenames_search", args: "meeting" },
    { toolName: "vault_obsidian_search", args: "agenda" },
    { toolName: "vault_read_file", args: { path: note.path, offset: 4000 } }
  ]);
  assert.deepEqual(activity, [
    "Searching filenames: meeting",
    "Searching vault text: agenda",
    `Reading vault file: ${note.path}`
  ]);
  assert.deepEqual(reads, [note.path, note.path]);
  const results = JSON.parse(h.requests[1].body).messages.slice(-3).map(message => JSON.parse(message.content));
  assert.deepEqual(results[0], { query: "meeting", paths: [note.path] });
  assert.deepEqual(results[1], [{ path: note.path, excerpt: "agenda " + "x".repeat(79) + "…" }]);
  assert.equal(results[2].path, note.path);
  assert.equal(results[2].offset, 4000);
  assert.equal(results[2].text, noteText.slice(4000));
  assert.equal(results[2].nextOffset, null);
});

test("vault file reads require approval and reject archived notes", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const archive = { path: "LLM Chat Archives/private.md", extension: "md" };
  let reads = 0;
  plugin.app = { vault: {
    getMarkdownFiles: () => [],
    getAbstractFileByPath: path => path === archive.path ? archive : null,
    cachedRead: async () => { reads++; return "private"; }
  } };
  const call = (path, id) => ({ id, type: "function", function: { name: "vault_read_file",
    arguments: JSON.stringify({ path }) } });
  h.requests = [];
  h.respond = () => ({ status: 200, json: { message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [call(archive.path, "a")] }
    : { role: "assistant", content: "done" } } });
  assert.equal(await plugin.answer("read it", { contextMode: "none", requestToolPermission: async () => false }), "done");
  assert.match(JSON.parse(h.requests[1].body).messages.at(-1).content, /not approved/i);
  assert.equal(reads, 0);

  h.requests = [];
  h.respond = () => ({ status: 200, json: { message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [call(archive.path, "a")] }
    : { role: "assistant", content: "done" } } });
  await assert.rejects(plugin.answer("read it", { contextMode: "none", requestToolPermission: async () => true }), /unavailable/i);
  assert.equal(reads, 0);
});

test("chat context mode can send the full active note or no vault context", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: false };
  const file = { path: "long.md", extension: "md" };
  const queuedFile = { path: "queued.md", extension: "md" };
  plugin.app = { workspace: { getActiveFile: () => file }, vault: {
    getAbstractFileByPath: path => path === queuedFile.path ? queuedFile : null,
    cachedRead: async note => note === queuedFile ? "queued note" : "full note ".repeat(200)
  } };
  h.requests = [];
  h.respond = () => response({ message: { content: "ok" } });
  await plugin.answer("question", { contextMode: "active" });
  const messages = JSON.parse(h.requests[0].body).messages;
  assert.match(messages[1].content, /long\.md/);
  assert.ok(messages[1].content.includes("full note ".repeat(200)));
  assert.equal(h.requests.length, 1);
  await plugin.answer("question", { contextMode: "active", activeNotePath: "queued.md" });
  assert.match(JSON.parse(h.requests[1].body).messages[1].content, /queued\.md\nqueued note/);
  await assert.rejects(plugin.answer("question", { contextMode: "active", activeNotePath: "missing.md" }), /non-archive/);
  h.requests = [];
  await plugin.answer("question", { contextMode: "none" });
  assert.equal(JSON.parse(h.requests[0].body).messages.length, 2);
  file.path = "LLM Chat Archives/private.md";
  await assert.rejects(plugin.answer("question", { contextMode: "active" }), /non-archive/);
  await assert.rejects(plugin.answer("question", { contextMode: "bad-mode" }), /Unknown/);
});

test("combined context sends the active note first and allows follow-up vault searches", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const file = { path: "focused.md", extension: "md" };
  plugin.app = { workspace: { getActiveFile: () => file }, vault: { cachedRead: async () => "focused text" } };
  const queries = [];
  plugin.knowledge = () => ({ search: async query => {
    queries.push(query);
    return [{ path: `${query}.md`, text: `excerpt ${query}` }];
  } });
  h.requests = [];
  h.respond = () => response({ message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_embeddings_search", arguments: { query: "follow-up" } } }] }
    : { role: "assistant", content: "answer" } });
  const activity = [];
  assert.equal(await plugin.answer("initial", {
    contextMode: "both", onSearch: query => activity.push(query), requestToolPermission: async () => true }), "answer");
  assert.deepEqual(queries, ["initial", "follow-up"]);
  assert.deepEqual(activity, ["Searching vault: follow-up"]);
  const first = JSON.parse(h.requests[0].body);
  assert.ok(first.messages.findIndex(m => m.content?.includes("focused text")) <
    first.messages.findIndex(m => m.content?.includes("excerpt initial")));
  assert.equal(first.tools[0].function.name, "vault_embeddings_search");
  const second = JSON.parse(h.requests[1].body);
  assert.match(second.messages.at(-1).content, /follow-up\.md\nexcerpt follow-up/);
});

test("denied follow-up searches do not query the vault and report denial to the model", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  const queries = [];
  plugin.knowledge = () => ({ search: async query => { queries.push(query); return []; } });
  h.requests = [];
  h.respond = () => response({ message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_embeddings_search", arguments: { query: "private" } } }] }
    : { role: "assistant", content: "continued" } });
  assert.equal(await plugin.answer("initial", { contextMode: "retrieval", requestToolPermission: async () => false }), "continued");
  assert.deepEqual(queries, ["initial"]);
  assert.match(JSON.parse(h.requests[1].body).messages.at(-1).content, /not approved/i);
});

test("embeddings search is unavailable when vault context is disabled but local read tools remain available", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  plugin.knowledge = () => { throw Error("Vault must not be accessed"); };
  h.requests = [];
  h.respond = () => response({ message: { role: "assistant", tool_calls: [
    { function: { name: "vault_embeddings_search", arguments: { query: "private" } } }
  ] } });
  await assert.rejects(plugin.answer("question", {
    contextMode: "none", onSearch: () => {}, askUser: async () => "answer", requestToolPermission: async () => true }), /unknown or invalid tool/);
  assert.deepEqual(JSON.parse(h.requests[0].body).tools.map(tool => tool.function.name), [
    "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file", "ask_user"
  ]);
});

test("in-flight chat turn snapshots settings so concurrent model changes do not affect it", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, chatModel: "model-initial", piiScanEnabled: false };
  const vault = mockVault();
  vault.getMarkdownFiles = () => [];
  plugin.app = { vault };
  h.requests = [];
  h.respond = () => response({ message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_filenames_search", arguments: { query: "note" } } }] }
    : { role: "assistant", content: "done" } });
  const answer = await plugin.answer("question", {
    contextMode: "none",
    requestToolPermission: async () => {
      plugin.settings.chatModel = "model-changed";
      return true;
    }
  });
  assert.equal(answer, "done");
  assert.equal(h.requests.length, 2);
  assert.equal(JSON.parse(h.requests[0].body).model, "model-initial");
  assert.equal(JSON.parse(h.requests[1].body).model, "model-initial");
});

test("text search button opens a result and context selection reaches chat", async () => {
  const plugin = new LLMPlugin();
  let factory, opened;
  const vault = mockVault();
  const note = { path: "note.md", extension: "md" };
  const getFile = vault.getAbstractFileByPath;
  vault.getAbstractFileByPath = path => path === note.path ? note : getFile(path);
  vault.getMarkdownFiles = () => [note];
  vault.cachedRead = async () => "find this phrase";
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  plugin.app = { vault, workspace: { getActiveFile: () => note, getLeaf: () => ({ openFile: async file => { opened = file; } }) } };
  await plugin.onload();
  const view = factory({}).session;
  await view.search("this phrase");
  assert.match(view.results.items[0].path, /note\.md/);
  await view.openResult(view.results.items[0].file);
  assert.equal(opened, note);
  view.setContext("active");
  h.requests = [];
  h.respond = () => response({ message: { content: "answer" } });
  await view.send("question");
  await waitForQueue(view);
  assert.match(JSON.parse(h.requests[0].body).messages[1].content, /find this phrase/);
});

test("selected chat skill instructions reach the provider as a system message", async () => {
  const plugin = new LLMPlugin();
  plugin.manifest = { id: "llms-for-obsidian" };
  let factory;
  plugin.loadData = async () => ({ useRetrieval: false });
  plugin.registerView = (type, create) => { if (type === "llms-chat") factory = create; };
  plugin.addSettingTab = () => {};
  plugin.addRibbonIcon = () => {};
  plugin.addCommand = () => {};
  const vault = mockVault();
  vault.getMarkdownFiles = () => [{ path: "LLM Skills/Review.md" }];
  vault.cachedRead = async () => "---\ncontext: none\n---\nReview with a checklist.";
  plugin.app = { vault };
  await plugin.onload();
  const session = factory({}).session;
  await session.loadSkills();
  assert.ok(session.skills.some(skill => skill.id === "vault:LLM Skills/Review.md"), JSON.stringify(Notice.messages));
  session.setContext("none");
  session.setSkill("vault:LLM Skills/Review.md");
  h.requests = [];
  h.respond = () => response({ message: { role: "assistant", content: "done" } });
  await session.send("Review this");
  await waitForQueue(session);
  const messages = JSON.parse(h.requests[0].body).messages;
  assert.equal(messages[0].role, "system");
  assert.match(messages[0].content, /Review with a checklist\./);
  assert.equal(messages.at(-1).content, "Review this");
});
