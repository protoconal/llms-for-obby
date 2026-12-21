const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForQueue, response, mockVault, Notice, LLMPlugin, h, obsidian } = require("../../test-support/plugin-harness");
const { requireWithMocks } = require("../../test-support/obsidian-mock");
const { DEFAULTS } = requireWithMocks("src/settings/settings-schema", { obsidian, svelte: {} });
const { compactConversation } = requireWithMocks("src/chat/loop/compaction", { obsidian });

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
  assert.ok(messages.some(message => /other\.md\nreference/.test(message.content)));
  assert.ok(messages.some(message => /currently active and actively focused note.*\[\[note\.md\]\]/.test(message.content)));
  await plugin.generateWiki();
  assert.deepEqual(created, { path: "note - Wiki 1.md", text: "generated" });
});

test("wiki generation attributes note text to its files and applies the current chat's note defaults", async () => {
  h.requests = [];
  h.respond = options => {
    if (options.url.endsWith("/api/embed")) return response({ embeddings: [[1]] });
    if (options.url.endsWith("/collections")) return response({ id: "id" });
    if (options.url.endsWith("/query")) return response({ documents: [["write to other@example.com"]], metadatas: [[{ path: "other.md" }]] });
    if (options.url.endsWith("/api/chat")) return response({ message: { content: "generated" } });
    throw new Error("Unexpected request");
  };
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, vectorStore: "chroma" };
  let active = { path: "note.md", extension: "md" };
  plugin.app = {
    vault: { cachedRead: async () => "mail me at me@example.com", getAbstractFileByPath: () => null, create: async () => ({}) },
    workspace: { getActiveFile: () => active, getLeaf: () => ({ openFile: async () => {} }) }
  };
  const prompts = [];
  plugin.confirmSensitiveContent = async rules => { prompts.push(rules); return true; };
  Notice.messages = [];
  await plugin.generateWiki();
  assert.deepEqual(prompts.map(rules => rules.find(rule => rule.ruleId === "email-address").paths.sort()), [["note.md", "other.md"]]);

  plugin.chatManager = { current: { notePiiActions: new Map([["other.md", new Map([["email-address", "block"]])]]) } };
  prompts.length = 0;
  h.requests = [];
  await plugin.generateWiki();
  assert.equal(prompts.length, 0);
  assert.ok(!h.requests.some(r => r.url.endsWith("/api/chat")));
  assert.match(Notice.messages.at(-1), /Wiki generation failed: Chat request blocked by default action \(Email address on other\.md\)/);

  active = { path: "LLM Chat Archives/old.md", extension: "md" };
  await plugin.generateWiki();
  assert.match(Notice.messages.at(-1), /Open a non-archive Markdown note first/);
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
    contextMode: "retrieval", activeNotePath: null,
    attachmentPaths: ["LLM Chat Attachments/note.md"]
  }, { capabilities: { requestToolPermission: approve } });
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
  assert.equal(await answer(async () => true), "done");
  assert.deepEqual(JSON.parse(JSON.parse(h.requests[1].body).messages.at(-1).content),
    { error: "The requested note is not attached to this message." });
  assert.equal(reads, 1);
});

test("privacy scanning applies to active notes, retrieved excerpts and file reads", async () => {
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
    return true;
  };
  assert.equal(await plugin.answer("SECRET", { contextMode: "both", activeNotePath: "one.md",
    silencedPiiRules }, { capabilities: { onSensitiveContent } }), "done");
  assert.deepEqual(prompts[0][0].paths.sort(), ["one.md", "two.md"]);
  assert.equal(prompts.length, 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.includes("piiFileSources"), false);

  h.requests = [];
  const toolPrompts = [];
  h.respond = () => h.requests.length === 1 ? response({ choices: [{ message: {
    role: "assistant", tool_calls: [{ id: "read", type: "function",
      function: { name: "vault_read_file", arguments: JSON.stringify({ path: "one.md", offset: 0 }) } }]
  } }] }) : response({ choices: [{ message: { role: "assistant", content: "done" } }] });
  assert.equal(await plugin.answer("read it", { contextMode: "none", silencedPiiRules,
  }, {
    capabilities: {
      requestToolPermission: async () => true,
      onSensitiveContent: rules => { toolPrompts.push(rules); return true; }
    }
  }), "done");
  assert.equal(toolPrompts.length, 1);
  assert.deepEqual(toolPrompts[0][0].paths, ["one.md"]);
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
  await assert.rejects(plugin.answer("read it", { contextMode: "none" }, {
    capabilities: {
      requestToolPermission: async () => true,
      onSensitiveContent: rules => { detected = rules; return false; }
    }
  }), /privacy rules matched/);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(detected[0].paths, ["documents/synthetic-contact.png"]);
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
  h.respond = () => response({ message: { content: h.requests.length <= 2 ? "summary" : "answer" } });
  await view.send("next");
  await waitForQueue(view);
  assert.equal(h.requests.length, 3);
  assert.match(JSON.parse(h.requests[2].body).messages[1].content, /summary/);
  assert.equal(view.history.length, 4);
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
    contextMode: "none" }, {
    capabilities: { requestToolPermission: async request => { permissions.push(request); return true; } },
    observers: { onSearch: query => activity.push(query) }
  }), "done");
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
  assert.equal(await plugin.answer("read it", { contextMode: "none" },
    { capabilities: { requestToolPermission: async () => false } }), "done");
  assert.match(JSON.parse(h.requests[1].body).messages.at(-1).content, /not approved/i);
  assert.equal(reads, 0);

  h.requests = [];
  h.respond = () => ({ status: 200, json: { message: h.requests.length === 1
    ? { role: "assistant", tool_calls: [call(archive.path, "a")] }
    : { role: "assistant", content: "done" } } });
  assert.equal(await plugin.answer("read it", { contextMode: "none" },
    { capabilities: { requestToolPermission: async () => true } }), "done");
  assert.match(JSON.parse(JSON.parse(h.requests[1].body).messages.at(-1).content).error, /unavailable/i);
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
  assert.match(messages[1].content, /currently active and actively focused note/i);
  assert.match(messages[1].content, /\[ACTIVELY FOCUSED NOTE\] long\.md/);
  assert.match(messages[1].content, /long\.md/);
  assert.ok(messages[1].content.includes("full note ".repeat(200)));
  assert.equal(h.requests.length, 1);
  await plugin.answer("question", { contextMode: "active", activeNotePath: "queued.md" });
  const captured = JSON.parse(h.requests[1].body).messages[1].content;
  assert.match(captured, /captured as the user's active context for this turn/i);
  assert.match(captured, /may no longer be the note currently in focus/i);
  assert.match(captured, /queued\.md\nqueued note/);
  await assert.rejects(plugin.answer("question", { contextMode: "active", activeNotePath: "missing.md" }), /non-archive/);
  h.requests = [];
  await plugin.answer("question", { contextMode: "none" });
  const withoutActiveBody = JSON.parse(h.requests[0].body).messages;
  assert.equal(withoutActiveBody.length, 3);
  assert.match(withoutActiveBody[1].content, /currently active and actively focused note.*\[\[long\.md\]\]/);
  assert.match(withoutActiveBody[1].content, /contents are not included/i);
  file.path = "LLM Chat Archives/private.md";
  await assert.rejects(plugin.answer("question", { contextMode: "active" }), /non-archive/);
  await assert.rejects(plugin.answer("question", { contextMode: "bad-mode" }), /Unknown/);
});

test("with no note open the active-note context is simply empty instead of an error", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS, useRetrieval: false };
  let open = null;
  plugin.app = { workspace: { getActiveFile: () => open }, vault: {
    getAbstractFileByPath: () => null,
    cachedRead: async () => "note text"
  } };
  h.respond = () => response({ message: { content: "ok" } });
  for (const request of [{ contextMode: "active" }, { contextMode: "active", activeNotePath: null },
    { contextMode: "active", activeNotePath: "" }]) {
    h.requests = [];
    assert.equal(await plugin.answer("question", request), "ok");
    assert.deepEqual(JSON.parse(h.requests[0].body).messages.map(message => message.role), ["system", "user"]);
  }
  // An open note that cannot be used, or a requested path that no longer exists, is still reported.
  open = { path: "image.png", extension: "png" };
  await assert.rejects(plugin.answer("question", { contextMode: "active" }), /non-archive/);
  open = null;
  await assert.rejects(plugin.answer("question", { contextMode: "active", activeNotePath: "gone.md" }), /non-archive/);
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
    contextMode: "both" }, {
    capabilities: { requestToolPermission: async () => true },
    observers: { onSearch: query => activity.push(query) }
  }), "answer");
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
  assert.equal(await plugin.answer("initial", { contextMode: "retrieval" },
    { capabilities: { requestToolPermission: async () => false } }), "continued");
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
    contextMode: "none" }, {
    capabilities: { askUser: async () => "answer", requestToolPermission: async () => true },
    observers: { onSearch: () => {} }
  }), /unknown or invalid tool/);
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
    contextMode: "none"
  }, {
    capabilities: { requestToolPermission: async () => {
      plugin.settings.chatModel = "model-changed";
      return true;
    } }
  });
  assert.equal(answer, "done");
  assert.equal(h.requests.length, 2);
  assert.equal(JSON.parse(h.requests[0].body).model, "model-initial");
  assert.equal(JSON.parse(h.requests[1].body).model, "model-initial");
});


test("selected chat skill instructions reach the provider as a system message", async () => {
  const plugin = new LLMPlugin();
  plugin.manifest = { id: "llms-for-vaults" };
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

test("answer rejects misplaced or unknown request fields and hooks", async () => {
  const plugin = new LLMPlugin();
  plugin.settings = { ...DEFAULTS };
  await assert.rejects(plugin.answer("q", { contextMode: "none", onSearch: () => {} }), /Unknown chat request field: onSearch\./);
  await assert.rejects(plugin.answer("q", { contextMode: "none" }, { observers: { onSerach: () => {} } }),
    /Unknown chat hook: observers\.onSerach\./);
  await assert.rejects(plugin.answer("q", { contextMode: "none" }, { observers: { requestToolPermission: async () => true } }),
    /Unknown chat hook: observers\.requestToolPermission\./);
  await assert.rejects(plugin.answer("q", { contextMode: "none" }, { capabilities: { askUser: "yes" } }),
    /Chat hook capabilities\.askUser must be a function\./);
});
