const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

let mockRequestUrl = null;
const mocks = {
  obsidian: createObsidianMock({ requestUrl: (...args) => mockRequestUrl(...args) }),
  svelte: {}, "ChatManagerPanel.svelte": { default: {} }, "ChatSessionsPanel.svelte": { default: {} }, "SkillsPanel.svelte": { default: {} }
};
const { ChatSession } = requireWithMocks("src/chat/session/chat-session", mocks);
const { compactConversation } = requireWithMocks("src/chat/loop/compaction", mocks);
const { chatInputEstimate } = requireWithMocks("src/tools/tool-catalog", mocks);
const { ChatSessionManager } = requireWithMocks("src/chat/session/chat-session-manager", mocks);
const { MESSAGE_LIMIT } = requireWithMocks("src/chat/session/chat-attachments", mocks);
const { toolNoticeDetails, compactToolArgument } = require("../../src/chat/session/tool-display");
const { isPrivacyNotice } = require("../../src/chat/session/notice-kind");

function setup(answer, files = new Map()) {
  const adapter = {
    exists: async path => files.has(path),
    read: async path => files.get(path),
    write: async (path, data) => { files.set(path, data); }
  };
  const vault = { configDir: ".obsidian", adapter, getAbstractFileByPath: () => null };
  const workspace = { getActiveFile: () => ({ path: "first.md", extension: "md" }) };
  const plugin = { manifest: { id: "llms" }, app: { vault, workspace }, settings: {}, answer };
  const session = new ChatSession(plugin, () => ({}));
  session.trySave = async () => {};
  return { session, adapter, files, plugin };
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for queue");
}

test("queue runs in order and captures full input, active file, skill and conversation", async () => {
  const first = deferred();
  const calls = [];
  const { session, plugin } = setup(async (...args) => {
    calls.push(args);
    return calls.length === 1 ? first.promise : "second answer";
  });
  session.setContext("active");
  session.skills = [{ id: "one", name: "One", instructions: "original" }];
  session.setSkill("one");
  assert.equal(await session.send("  first\n  "), true);
  await until(() => calls.length === 1);
  plugin.app.workspace.getActiveFile = () => ({ path: "second.md" });
  session.skills[0].instructions = "changed";
  assert.equal(await session.send("second"), true);
  assert.equal(calls.length, 1);
  first.resolve("first answer");
  await until(() => calls.length === 2 && !session.busy);
  assert.equal(calls[0][0], "  first\n  ");
  assert.equal(calls[0][1].activeNotePath, "first.md");
  assert.equal(calls[0][1].skill.instructions, "original");
  assert.equal(calls[1][1].activeNotePath, "second.md");
  assert.deepEqual(calls[1][1].history, [{ role: "user", content: "  first\n  " }, { role: "assistant", content: "first answer" }]);
  assert.deepEqual(session.queue, []);
});

test("Stop cancels the running turn, releases pending prompts and leaves a retryable job", async () => {
  let signal;
  const { session } = setup(async (_question, request) => {
    signal = request.signal;
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  assert.equal(await session.send("question"), true);
  await until(() => signal !== undefined);
  assert.equal(signal.aborted, false);
  const permission = session.requestToolPermission({ toolName: "vault_read_file", args: {} });
  session.stop();
  assert.equal(signal.aborted, true);
  assert.equal(await permission, false);
  await until(() => session.queue[0]?.status === "failed" && !session.busy);
  assert.match(session.queue[0].error, /Chat cancelled\. Retry/);
  assert.equal(session.abortController, null);
  session.stop();
});

test("failure pauses later jobs until explicit retry or removal", async () => {
  let calls = 0;
  const { session } = setup(async () => { if (++calls === 1) throw Error("offline"); return "ok"; });
  assert.equal(await session.send("one"), true);
  assert.equal(await session.send("two"), true);
  await until(() => session.queue[0]?.status === "failed");
  assert.equal(calls, 1);
  assert.match(session.queue[0].error, /offline/);
  await session.retryJob(session.queue[0].id);
  await until(() => calls === 3 && !session.busy);
  assert.deepEqual(session.queue, []);
});

test("an interrupted running job is restored paused without automatic duplicate", async () => {
  const pending = deferred();
  const first = setup(() => pending.promise);
  await first.session.send("possibly sent");
  await until(() => first.session.queue[0]?.status === "running");
  await first.session.operations;
  let calls = 0;
  const restored = setup(async () => { calls++; return "ok"; }, first.files);
  await restored.session.ready;
  assert.equal(restored.session.queue[0].status, "failed");
  assert.match(restored.session.queue[0].error, /possible duplicate/);
  assert.equal(calls, 0);
  await restored.session.removeJob(restored.session.queue[0].id);
  assert.equal(restored.session.queue.length, 0);
});

test("failed persistence keeps draft unaccepted and prevents execution until repaired", async () => {
  let calls = 0;
  const { session, adapter } = setup(async () => { calls++; return "ok"; });
  await session.ready;
  const write = adapter.write;
  adapter.write = async () => { throw Error("disk full"); };
  assert.equal(await session.send("must keep"), false);
  assert.match(session.storageError, /disk full/);
  assert.equal(calls, 0);
  adapter.write = write;
  await session.retryStorage();
  assert.equal(await session.send("must keep"), true);
  await until(() => calls === 1 && !session.busy);
});

test("conversation and queued choices survive restart after a failed job", async () => {
  const first = setup(async question => { if (question === "fail") throw Error("no"); return "reply"; });
  await first.session.send("previous");
  await until(() => first.session.messages.length === 2 && !first.session.busy);
  await first.session.send("fail");
  await until(() => first.session.queue[0]?.status === "failed");
  const restored = setup(async () => "unused", first.files);
  await restored.session.ready;
  assert.deepEqual(restored.session.messages, first.session.messages);
  assert.deepEqual(restored.session.history, first.session.history);
  assert.equal(restored.session.queue[0].question, "fail");
  assert.equal(restored.session.queue[0].status, "failed");
});

test("a response that cannot be saved pauses rather than sending the next job", async () => {
  const first = deferred();
  let calls = 0;
  const { session, adapter } = setup(async () => { calls++; return first.promise; });
  await session.send("one");
  await until(() => calls === 1);
  await session.send("two");
  const write = adapter.write;
  adapter.write = async () => { throw Error("disk full"); };
  first.resolve("answer");
  await until(() => !!session.storageError);
  assert.equal(calls, 1);
  assert.equal(session.queue[0].question, "two");
  adapter.write = write;
  await session.retryStorage();
  await until(() => calls === 2 && !session.busy);
});

test("successful compaction preserves full transcript and reports summarized context", async () => {
  let received;
  const { session, files } = setup(async (...args) => {
    received = args[1].history.slice(-4);
    await args[2].observers.onCompactionUsage({ promptTokens: 10, completionTokens: 3, totalTokens: 13, cost: 0.001 });
    args[2].capabilities.onCompaction({ history: received, summary: "summary" });
    return "ok";
  });
  await session.ready;
  session.history = Array.from({ length: 12 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
  session.messages = session.history.map(message => ({ ...message }));
  await session.send("next");
  await until(() => !!received && !session.busy);
  assert.equal(received.length, 4);
  assert.equal(session.history.length, 6);
  assert.equal(session.messages.length, 14);
  assert.equal(session.usage.totalTokens, 13);
  assert.equal(session.usage.reportedCost, 0.001);
  assert.equal(session.usage.lastPromptTokens, null);
  assert.ok(session.transcript.some(message => /summarized/.test(message.content)));
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.equal(restored.session.storageError, "");
  assert.equal(restored.session.summary, "summary");
});

test("failed compaction leaves conversation intact and pauses the job", async () => {
  const { session } = setup(async () => { throw Error("summarizer failed"); });
  await session.ready;
  session.history = Array.from({ length: 10 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
  session.summary = "previous";
  await session.send("next");
  await until(() => session.queue[0]?.status === "failed");
  assert.equal(session.history.length, 10);
  assert.equal(session.summary, "previous");
  assert.match(session.queue[0].error, /summarizer failed/);
});

test("budget compaction summarizes whole older exchanges and retains recent messages", async () => {
  const history = Array.from({ length: 12 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: `${i}: ${"x".repeat(120)}` }));
  const calls = [];
  const models = { chat: async messages => {
    calls.push(JSON.parse(messages[1].content));
    return "summary";
  } };
  const buildMessages = (recent, summary) => [
    { role: "system", content: summary }, ...recent, { role: "user", content: "next" }
  ];
  const exactBudget = chatInputEstimate(buildMessages(history, ""));
  await compactConversation(models, "", history, { budget: exactBudget, buildMessages });
  assert.equal(calls.length, 0);
  await compactConversation(models, "", history, { budget: exactBudget - 1, buildMessages });
  assert.ok(calls.length > 0);
  calls.length = 0;
  const compacted = await compactConversation(models, "", history, { budget: 800, buildMessages });
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(call => call.messages[0].role === "user" && call.messages.at(-1).role === "assistant"));
  assert.deepEqual(compacted.history, history.slice(-4));
  assert.ok(chatInputEstimate(buildMessages(compacted.history, compacted.summary)) <= 800);
  assert.equal(history.length, 12);
});

test("manual compaction passes privacy approval to each summary request", async () => {
  const history = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user", content: `message ${index}`
  }));
  const approvals = [];
  let summaries = 0;
  const onSensitiveContent = async rules => { approvals.push(rules); return true; };
  const models = { chat: async (_messages, options) => {
    assert.equal(options.onSensitiveContent, onSensitiveContent);
    await options.onSensitiveContent([{ ruleId: "email", name: "Email", count: 1 }]);
    return `summary ${++summaries}`;
  } };
  await compactConversation(models, "", history, { onSensitiveContent });
  assert.ok(summaries > 0);
  assert.equal(approvals.length, summaries);
});

test("unknown budgets do not trigger automatic compaction and oversized recent input is reported", async () => {
  const history = [{ role: "user", content: "old" }, { role: "assistant", content: "reply" }];
  const models = { chat: async () => { throw Error("unexpected inference"); } };
  const buildMessages = recent => [{ role: "system", content: "x".repeat(1000) }, ...recent];
  assert.deepEqual(await compactConversation(models, "", history, { budget: null, buildMessages }),
    { summary: "", history });
  await assert.rejects(compactConversation(models, "", history, { budget: 500, buildMessages }),
    /most recent conversation retained.*No content was omitted/);
});

test("failed incremental summary does not mutate the source conversation", async () => {
  const history = Array.from({ length: 8 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(120) }));
  const original = JSON.stringify(history);
  let calls = 0;
  const models = { chat: async () => { if (++calls === 2) throw Error("offline"); return "summary"; } };
  await assert.rejects(compactConversation(models, "earlier", history, {
    budget: 800, buildMessages: (recent, summary) => [{ role: "system", content: summary }, ...recent]
  }), /offline/);
  assert.equal(JSON.stringify(history), original);
});

test("context toggles combine independently and are captured in queued jobs", async () => {
  const first = deferred();
  const calls = [];
  const { session, files } = setup(async (...args) => { calls.push(args); return first.promise; });
  assert.equal(session.contextMode, "active");
  session.toggleContext("retrieval");
  assert.equal(session.contextMode, "both");
  await session.send("one");
  await until(() => calls.length === 1);
  session.toggleContext("active");
  assert.equal(session.contextMode, "retrieval");
  await session.send("two");
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.deepEqual(restored.session.queue.map(job => job.contextMode), ["both", "retrieval"]);
  assert.deepEqual(restored.session.queue.map(job => job.activeNotePath), ["first.md", null]);
  assert.equal(restored.session.queue[0].status, "failed");
  first.resolve("done");
  await until(() => !session.busy && !session.queue.length);
  session.toggleContext("retrieval");
  assert.equal(session.contextMode, "none");
});

test("structured questions wait for an answer and preserve the exchange", async () => {
  let answer;
  const { session, files } = setup(async (...args) => {
    answer = await args[2].capabilities.askUser({ question: "Choose?", type: "multiple", options: ["one", "two"] });
    return "done";
  });
  await session.send("question");
  await until(() => !!session.pendingQuestion);
  session.answerQuestion(["one", "two"]);
  await until(() => !session.busy && session.messages.length === 4);
  assert.deepEqual(answer, ["one", "two"]);
  assert.deepEqual(session.history.map(message => message.content), ["question", "Choose?", '["one","two"]', "done"]);
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.deepEqual(restored.session.history, session.history);
});

test("cancelling a structured question pauses the job", async () => {
  const { session } = setup(async (...args) => args[2].capabilities.askUser({ question: "Proceed?", type: "boolean", options: [] }));
  await session.send("question");
  await until(() => !!session.pendingQuestion);
  session.cancelQuestion();
  await until(() => session.queue[0]?.status === "failed");
  assert.match(session.queue[0].error, /cancelled/);
});

test("previously queued jobs retain their original no-tools behavior", async () => {
  const first = setup(async () => "unused");
  await first.session.ready;
  await new Promise(resolve => setImmediate(resolve));
  first.session.queue = [{ id: "old", question: "old question", contextMode: "retrieval",
    activeNotePath: null, skill: null, status: "queued", error: "", started: false }];
  await first.session.persist();
  let argumentsReceived;
  const restored = setup(async (...args) => { argumentsReceived = args; return "done"; }, first.files);
  await restored.session.ready;
  await until(() => argumentsReceived && !restored.session.busy);
  assert.equal(argumentsReceived[2].observers.onSearch, null);
  assert.equal(argumentsReceived[2].capabilities.askUser, null);
  assert.equal(argumentsReceived[2].capabilities.requestExternalToolPermission, null);
  assert.equal(typeof argumentsReceived[2].capabilities.onExternalSensitiveContent, "function");
});

test("searches require a decision unless the session-only guard is bypassed", async () => {
  const { session, files } = setup(async () => "unused");
  await session.ready;
  const denied = session.requestToolPermission({ toolName: "vault_read_file", args: { path: "Notes/a.md", offset: 0 } });
  await until(() => !!session.pendingPermission);
  assert.equal(session.pendingPermission.argsDisplay, "File: Notes/a.md");
  session.decideToolPermission(false);
  assert.equal(await denied, false);
  assert.match(session.transcript.at(-1).content, /Tool vault_read_file denied\./);
  const queryApproved = session.requestToolPermission({ toolName: "vault_obsidian_search", args: "meeting notes" });
  await until(() => !!session.pendingPermission);
  assert.equal(session.pendingPermission.argsDisplay, "Query: meeting notes");
  session.decideToolPermission(true);
  assert.equal(await queryApproved, true);
  assert.equal(session.transcript.at(-1).content, "Tool vault_obsidian_search approved (Query: meeting notes).");
  session.toggleAskBypass();
  assert.equal(await session.requestToolPermission({ toolName: "vault_read_file", args: { path: "Notes/a.md", offset: 4000 } }), true);
  assert.equal(session.transcript.at(-1).content, "Tool vault_read_file automatically approved (Ask-policy bypass) (File: Notes/a.md (offset 4000)).");
  await session.reportToolPolicyDecision({ toolName: "vault_read_file", policy: "allow", allowed: true, args: { path: "Notes/b.md", offset: 0 } });
  assert.equal(session.transcript.at(-1).content, "Tool vault_read_file allowed by allow policy (File: Notes/b.md).");
  await session.reportLimitWarning("Remote chat providers may truncate inputs.");
  await session.reportLimitWarning("Remote chat providers may truncate inputs.");
  assert.equal(session.transcript.filter(m => m.content === "Request limit: Remote chat providers may truncate inputs.").length, 1);
  session.plugin.settings = { ...(session.plugin.settings || {}), suppressRequestLimitWarnings: true };
  await session.reportLimitWarning("Another limit warning.");
  assert.equal(session.transcript.some(m => m.content === "Request limit: Another limit warning."), false);
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.equal(restored.session.bypassAskPolicies, false);
  session.toggleAskBypass();
  const pending = session.requestToolPermission({ toolName: "vault_read_file" });
  await until(() => !!session.pendingPermission);
  session.toggleAskBypass();
  assert.equal(await pending, true);
});

test("tool outcomes persist separately from approval and interrupted calls become unknown", async () => {
  const { session, files } = setup(async () => "unused");
  await session.ready;
  const decision = session.requestToolPermission({ toolName: "vault_obsidian_search", args: "meeting" });
  session.decideToolPermission(true, "session");
  await decision;
  assert.equal(session.transcript.at(-1).toolStatus, "running");
  await session.reportToolResult({ status: "success" });
  await session.reportToolPolicyDecision({ toolName: "vault_read_file", policy: "allow", allowed: true, args: { path: "missing.md" } });
  await session.reportToolResult({ status: "failed" });
  await session.reportToolPolicyDecision({ toolName: "vault_list_files", policy: "deny", allowed: false });
  await session.reportToolResult({ status: "denied" });
  await session.reportToolPolicyDecision({ toolName: "vault_obsidian_search", policy: "allow", allowed: true });

  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.deepEqual(restored.session.transcript.map(notice => notice.toolStatus),
    ["success", "failed", "denied", "unknown"]);
});

test("tool notices distinguish user approvals, bypasses and saved policies", () => {
  assert.deepEqual(toolNoticeDetails("Tool vault_obsidian_search approved (session default) (Query: meeting notes)."), {
    name: "vault_obsidian_search", approval: "Approved by you", scope: "This chat (saved default)", argument: "Query: meeting notes"
  });
  assert.deepEqual(toolNoticeDetails("Tool vault_read_file automatically approved (Ask-policy bypass) (File: Notes/a.md (offset 4000))."), {
    name: "vault_read_file", approval: "Automatically allowed by Ask-policy bypass", scope: "This chat",
    argument: "File: Notes/a.md (offset 4000)"
  });
  assert.deepEqual(toolNoticeDetails("Tool vault_obsidian_search allowed by session allow policy (Query: test)."), {
    name: "vault_obsidian_search", approval: "Allowed by configured policy", scope: "This chat", argument: "Query: test"
  });
});

test("privacy notices are recognised by tag, with the old text prefix only for untagged notices", () => {
  assert.equal(isPrivacyNotice({ role: "notice", kind: "privacy", content: "anything" }), true);
  assert.equal(isPrivacyNotice({ role: "notice", content: "Privacy scan denied: Email address (1)." }), true);
  assert.equal(isPrivacyNotice({ role: "notice", kind: "other", content: "Privacy scan denied: x." }), false);
  assert.equal(isPrivacyNotice({ role: "assistant", content: "Privacy scan redacted: x." }), false);
  assert.equal(isPrivacyNotice({ role: "notice", content: "Request limit: 5" }), false);
});

test("tool summary arguments are shortened to one line of at most 20 characters", () => {
  assert.equal(compactToolArgument("Query: test"), "Query: test");
  assert.equal(compactToolArgument("Query: a very long search about quarterly planning\nnotes"), "Query: a very long search a…");
  assert.equal(compactToolArgument("Folder: Projects (recursive)"), "Folder: Projects");
  assert.equal(compactToolArgument("File: Notes/a.md (offset 4000)"), "File: Notes/a.md");
  assert.equal(compactToolArgument('{"path":"x","content":"long long long"}'), '{"path":"x","content…');
  assert.equal(compactToolArgument(""), "");
});

test("chat session lists configured chat models and persists model changes with rollback on error", async () => {
  const { session } = setup(async () => "unused");
  await session.ready;
  let saved = 0;
  let failSave = false;
  session.plugin.settings = {
    chatProvider: "openai", chatUrl: "https://a.test/v1", chatKey: "k1", chatModel: "model-a",
    chatSelection: { providerId: "p1", model: "model-a" },
    modelProviders: [
      { id: "p1", name: "Alpha", type: "openai", url: "https://a.test/v1", key: "k1", chatModels: ["model-a", "model-b"], embeddingModels: [] },
      { id: "p2", name: "Beta", type: "ollama", url: "http://127.0.0.1:11434", key: "", chatModels: ["llama3.2"], embeddingModels: [] }
    ]
  };
  session.plugin.saveSettings = async () => {
    if (failSave) throw new Error("disk full");
    saved++;
  };
  assert.deepEqual(session.chatModels().map(option => option.label), [
    "Alpha: model-a", "Alpha: model-b", "Beta: llama3.2"
  ]);
  assert.equal(session.selectedChatModel(), JSON.stringify(["p1", "model-a"]));
  await session.selectChatModel(JSON.stringify(["p2", "llama3.2"]));
  assert.equal(saved, 1);
  assert.equal(session.plugin.settings.chatProvider, "ollama");
  assert.equal(session.plugin.settings.chatModel, "llama3.2");
  assert.equal(session.selectedChatModel(), JSON.stringify(["p2", "llama3.2"]));
  failSave = true;
  await session.selectChatModel(JSON.stringify(["p1", "model-b"]));
  assert.equal(session.plugin.settings.chatModel, "llama3.2");
  assert.equal(session.selectedChatModel(), JSON.stringify(["p2", "llama3.2"]));
});

test("privacy redaction and sent-request traces work without persisting sensitive payload data", async () => {
  const rules = [{ ruleId: "email", name: "Email address", count: 1, paths: ["note.md"], matches: ["secret@example.com"] }];
  const decisions = [];
  const { session, files } = setup(async (_question, _request, hooks) => {
    decisions.push(await hooks.capabilities.onSensitiveContent(rules));
    await hooks.observers.onRequestSent({
      url: "https://example.test/v1/chat/completions",
      model: "model-a",
      messages: [{ role: "user", content: "Email [REDACTED: Email address]" }],
      toolNames: ["vault_read_file"]
    });
    return "reply";
  });
  await session.send("question");
  await until(() => !!session.pendingSensitiveContent);
  session.redactSensitiveContentPermission();
  await until(() => !session.busy && !session.queue.length);
  await session.operations;
  assert.deepEqual(decisions, [{ action: "redact" }]);
  assert.ok(session.transcript.some(entry => entry.content === "Privacy scan redacted: Email address (1)." && entry.kind === "privacy"));
  const assistantEntry = session.transcript.find(entry => entry.role === "assistant");
  assert.equal(session.requestTraces.get(assistantEntry)[0].messages[0].content, "Email [REDACTED: Email address]");
  assert.equal([...files.values()].some(content => /secret@example\.com|sentRequests/.test(String(content))), false);
});

test("default actions remember per-note privacy choices and session/global tool policies", async () => {
  const { session } = setup(async () => "unused");
  await session.ready;
  let saved = 0;
  session.plugin.settings = { toolPolicies: { vault_read_file: "ask" } };
  session.plugin.saveSettings = async () => { saved++; };

  const blockPending = session.requestSensitiveContentPermission([
    { ruleId: "payment-card", name: "Payment card number", count: 1, paths: ["pii test.md"], matches: ["5010"] }
  ]);
  await until(() => !!session.pendingSensitiveContent);
  session.decideSensitiveContentPermission(false, true);
  assert.equal(await blockPending, false);
  await session.operations;
  assert.equal(session.notePiiActions.get("pii test.md").get("payment-card"), "block");
  session.resetNotePiiAction("payment-card", "pii test.md");
  assert.equal(session.notePiiActions.has("pii test.md"), false);

  const sessionTool = session.requestToolPermission({ toolName: "vault_obsidian_search", args: "notes" });
  await until(() => !!session.pendingPermission);
  session.decideToolPermission(true, "session");
  assert.equal(await sessionTool, true);
  assert.equal(session.sessionToolPolicies.get("vault_obsidian_search"), "allow");

  const globalTool = session.requestToolPermission({ toolName: "vault_read_file", args: { path: "a.md", offset: 0 } });
  await until(() => !!session.pendingPermission);
  session.decideToolPermission(false, "global");
  assert.equal(await globalTool, false);
  assert.equal(saved, 1);
  assert.equal(session.plugin.settings.toolPolicies.vault_read_file, "deny");

  let stat = { mtime: 100, size: 50 };
  session.plugin.app.vault.getAbstractFileByPath = path => path === "pii test.md" ? { path, stat } : null;
  const allowPending = session.requestSensitiveContentPermission([
    { ruleId: "payment-card", name: "Payment card number", count: 1, paths: ["pii test.md"], matches: ["5010"] }
  ]);
  await until(() => !!session.pendingSensitiveContent);
  session.decideSensitiveContentPermission(true, true);
  assert.equal(await allowPending, true);
  assert.equal(session.silencedPiiRules.get("pii test.md").has("payment-card"), true);
  session.pruneStaleNoteDefaults();
  assert.equal(session.silencedPiiRules.get("pii test.md").has("payment-card"), true);
  stat = { mtime: 200, size: 70 };
  session.pruneStaleNoteDefaults();
  assert.equal(session.silencedPiiRules.has("pii test.md"), false);
  assert.equal(session.notePiiActions.has("pii test.md"), false);

  session.recordUnredactedDisclosure(["pii test.md"], "https://openrouter.ai");
  assert.deepEqual([...session.unredactedDisclosures.get("pii test.md")], ["https://openrouter.ai"]);
});

test("external tool permission always requires a decision and never saves arguments", async () => {
  const { session, files } = setup(async () => "unused");
  await session.ready;
  session.toggleAskBypass();
  const request = { toolName: "lookup", provider: "server", destination: "https://example.test/mcp",
    args: { secret: "private-argument", long: "x".repeat(5000) } };
  const pending = session.requestExternalToolPermission(request);
  assert.equal(session.pendingPermission.external, true);
  assert.equal(session.pendingPermission.provider, request.provider);
  assert.equal(session.pendingPermission.destination, request.destination);
  assert.equal(session.pendingPermission.toolName, request.toolName);
  assert.equal(session.pendingPermission.argsDisplay, JSON.stringify(request.args));
  await session.persist();
  let settled = false;
  pending.then(() => { settled = true; });
  session.toggleAskBypass();
  session.toggleAskBypass();
  await Promise.resolve();
  assert.equal(settled, false);
  assert.ok(session.pendingPermission);
  session.decideToolPermission(false);
  assert.equal(await pending, false);
  assert.equal(session.pendingPermission, null);
  assert.equal(JSON.stringify(session.transcript).includes("private-argument"), false);
  assert.equal([...files.values()].some(content => String(content).includes("private-argument")), false);

  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(await session.requestExternalToolPermission({ ...request, args: cyclic }), false);
  assert.equal(await session.requestExternalToolPermission({ ...request, args: { text: "é".repeat(4096) } }), false);
  assert.equal(session.pendingPermission, null);
  const boundaryArgs = { text: "x".repeat(8181) };
  assert.equal(Buffer.byteLength(JSON.stringify(boundaryArgs)), 8192);
  const boundary = session.requestExternalToolPermission({ ...request, args: boundaryArgs });
  assert.equal(session.pendingPermission.argsDisplay, JSON.stringify(boundaryArgs));
  session.decideToolPermission(true);
  assert.equal(await boundary, true);
});

test("queue forwards distinct external tool and recipient-specific privacy approvals", async () => {
  const rules = [{ ruleId: "secret", name: "Secret", count: 1, paths: ["one.md"], matches: ["private-match"] }];
  const request = { toolName: "lookup", provider: "server", destination: "server A", args: { q: "private-argument" } };
  const decisions = [];
  const { session, files } = setup(async (_question, _request, hooks) => {
    decisions.push(await hooks.capabilities.requestExternalToolPermission(request));
    decisions.push(await hooks.capabilities.onSensitiveContent(rules));
    decisions.push(await hooks.capabilities.onExternalSensitiveContent(rules, "server A"));
    decisions.push(await hooks.capabilities.onExternalSensitiveContent(rules, "server B"));
    return "done";
  });
  await session.send("question");
  await until(() => !!session.pendingPermission);
  session.decideToolPermission(true);
  await until(() => !!session.pendingSensitiveContent);
  assert.equal(session.pendingSensitiveContent.destination, undefined);
  session.decideSensitiveContentPermission(true);
  await until(() => session.pendingSensitiveContent?.destination === "server A");
  assert.ok(session.pendingSensitiveContent);
  session.decideSensitiveContentPermission(true);
  await until(() => session.pendingSensitiveContent?.destination === "server B");
  session.decideSensitiveContentPermission(false);
  await until(() => !session.busy && !session.queue.length);
  await session.operations;
  assert.deepEqual(decisions, [true, true, true, false]);
  assert.equal([...files.values()].some(content => /private-argument|private-match/.test(String(content))), false);
});

test("chat usage tracker accumulates and survives restart", async () => {
  const { session, files } = setup(async (...args) => {
    await args[2].observers.onUsage({
      promptTokens: 12,
      completionTokens: 4,
      totalTokens: 16,
      cost: 0.00125,
      contextEstimate: 120,
      contextLimit: 8192
    });
    return "done";
  });
  await session.ready;
  await session.send("question");
  await until(() => session.usage.requests === 1 && !session.busy);
  assert.equal(session.usage.promptTokens, 12);
  assert.equal(session.usage.completionTokens, 4);
  assert.equal(session.usage.totalTokens, 16);
  assert.equal(session.usage.reportedCost, 0.00125);
  assert.equal(session.usage.contextEstimate, 120);
  assert.equal(session.usage.contextLimit, 8192);
  assert.equal(session.usage.lastPromptTokens, 12);

  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.deepEqual(restored.session.usage, session.usage);
  await restored.session.reportUsage({ promptTokens: null, contextEstimate: 240, contextLimit: null });
  assert.equal(restored.session.usage.lastPromptTokens, null);
  assert.equal(restored.session.usage.contextEstimate, 240);
  assert.equal(restored.session.usage.contextLimit, null);
});

test("chat sessions preserve legacy data and run independently while switching", async () => {
  const pending = deferred();
  const first = setup(async question => question === "first" ? pending.promise : "reply");
  await first.session.ready;
  await first.session.reportUsage({ promptTokens: 7, contextEstimate: 30, contextLimit: null });
  const { plugin, files } = first;
  plugin.app.vault.adapter.remove = async path => { files.delete(path); };
  const makeManager = () => new ChatSessionManager(plugin.app.vault, "llms", id => {
    const session = new ChatSession(plugin, () => ({}), id);
    session.trySave = async () => {};
    return session;
  });
  const manager = makeManager();
  await manager.ready;
  assert.equal(manager.error, "");
  const original = manager.current;
  await original.ready;
  assert.equal(original.usage.promptTokens, 7);
  await original.send("first");
  await until(() => original.busy);
  await manager.create();
  const secondId = manager.currentId;
  const second = manager.current;
  await second.ready;
  assert.notEqual(second, original);
  await second.send("second");
  await until(() => second.messages.length === 2 && !second.busy);
  assert.equal(original.busy, true);
  assert.equal(second.usage.promptTokens, 0);
  await assert.rejects(manager.remove("default"), /active, queued/);
  await manager.rename(secondId, "Research");
  await manager.switchTo("default");
  pending.resolve("first reply");
  await until(() => !original.busy && original.messages.length === 2);
  const restored = makeManager();
  await restored.ready;
  await Promise.all([...restored.sessions.values()].map(session => session.ready));
  assert.equal(restored.currentId, "default");
  assert.equal(restored.items.find(item => item.id === secondId).name, "Research");
  assert.equal(restored.sessions.get(secondId).messages[0].content, "second");
  assert.equal(restored.current.usage.promptTokens, 7);
  await restored.remove(secondId);
  assert.equal(restored.items.length, 1);
  assert.ok(![...files.keys()].some(path => path.includes(`chat-queue-${secondId}-`)));
});

test("session changes are not applied if the session list cannot be saved", async () => {
  const { plugin, adapter } = setup(async () => "unused");
  const manager = new ChatSessionManager(plugin.app.vault, "llms", id => new ChatSession(plugin, () => ({}), id));
  await manager.ready;
  const write = adapter.write;
  adapter.write = async () => { throw Error("disk full"); };
  await assert.rejects(manager.create(), /disk full/);
  assert.deepEqual(manager.items, [{ id: "default", name: "Chat 1" }]);
  assert.equal(manager.currentId, "default");
  adapter.write = write;
});

test("an unreadable session list blocks changes until storage is repaired", async () => {
  const { plugin, files } = setup(async () => "unused");
  const path = ".obsidian/plugins/llms/chat-sessions-1.json";
  files.set(path, "{");
  const manager = new ChatSessionManager(plugin.app.vault, "llms", id => new ChatSession(plugin, () => ({}), id));
  await manager.ready;
  assert.match(manager.error, /unreadable/);
  await assert.rejects(manager.create(), /unreadable/);
  assert.equal(manager.items.length, 0);
  files.delete(path);
  await manager.retry();
  assert.equal(manager.error, "");
  assert.equal(manager.currentId, "default");
});

test("message limit accepts 25,000 characters and rejects longer text", async () => {
  const { session } = setup(async () => "answer");
  await session.ready;
  assert.equal(await session.send("x".repeat(MESSAGE_LIMIT)), true);
  await until(() => !session.queue.length);
  assert.equal(await session.send("x".repeat(MESSAGE_LIMIT + 1)), false);
});

test("attached messages enable retrieval and pause until the attachment is indexed", async () => {
  const calls = [];
  const { session, plugin } = setup(async (...args) => { calls.push(args); return "answer"; });
  let attempts = 0;
  plugin.indexChatAttachment = async path => {
    assert.equal(path, "LLM Chat Attachments/paste.md");
    if (++attempts === 1) throw Error("embedding offline");
  };
  await session.ready;
  session.setContext("none");
  assert.equal(await session.send("Summarize this", ["LLM Chat Attachments/paste.md"]), true);
  await until(() => session.queue[0]?.status === "failed");
  assert.match(session.queue[0].error, /embedding offline/);
  assert.equal(calls.length, 0);
  await session.retryJob(session.queue[0].id);
  await until(() => !session.queue.length);
  assert.equal(attempts, 2);
  assert.match(calls[0][0], /Summarize this[\s\S]*LLM Chat Attachments\/paste.md/);
  assert.equal(calls[0][1].contextMode, "retrieval");
});

test("large responses survive restart and retry indexing without regenerating the response", async () => {
  let answers = 0;
  const { session, plugin, files } = setup(async () => { answers++; return "x".repeat(MESSAGE_LIMIT + 1); });
  const notes = new Map();
  plugin.app.vault.getAbstractFileByPath = path => notes.get(path) || null;
  plugin.app.vault.createFolder = async path => { notes.set(path, { path }); };
  plugin.app.vault.create = async (path, content) => {
    const file = { path, content, extension: "md" };
    notes.set(path, file);
    return file;
  };
  plugin.app.vault.cachedRead = async file => file.content;
  let attempts = 0;
  plugin.indexChatAttachment = async () => { if (++attempts === 1) throw Error("embedding offline"); };
  await session.ready;
  session.setContext("none");
  assert.equal(await session.send("question"), true);
  await until(() => session.queue[0]?.status === "failed");
  assert.equal(answers, 1);
  assert.equal(session.queue[0].pendingResult.answer.length, MESSAGE_LIMIT + 1);
  const restored = setup(async () => { answers++; return "duplicate"; }, files);
  restored.plugin.app.vault.getAbstractFileByPath = plugin.app.vault.getAbstractFileByPath;
  restored.plugin.app.vault.createFolder = plugin.app.vault.createFolder;
  restored.plugin.app.vault.create = plugin.app.vault.create;
  restored.plugin.app.vault.cachedRead = plugin.app.vault.cachedRead;
  restored.plugin.indexChatAttachment = plugin.indexChatAttachment;
  await restored.session.ready;
  await restored.session.retryJob(restored.session.queue[0].id);
  await until(() => !restored.session.queue.length);
  assert.equal(answers, 1);
  assert.equal(attempts, 2);
  assert.match(restored.session.transcript.at(-1).content, /Response saved and indexed: \[\[LLM Chat Attachments\//);
  assert.equal([...notes.values()].filter(file => file.extension === "md").length, 1);
});

test("privacy approval shows matched text in the prompt but never records it in the transcript or saved state", async () => {
  const { session, files } = setup(async () => "unused");
  await session.ready;
  const rules = [{ ruleId: "phone", name: "Phone number", count: 1, matches: ["416-929-3021"], moreMatches: false }];
  const decision = session.requestSensitiveContentPermission(rules);
  assert.deepEqual(session.pendingSensitiveContent.rules[0].matches, ["416-929-3021"]);
  session.decideSensitiveContentPermission(true);
  assert.equal(await decision, true);
  await until(() => session.transcript.some(message => /Privacy scan approved/.test(message.content)));
  assert.match(session.transcript.at(-1).content, /Phone number \(1\)/);
  assert.equal(JSON.stringify(session.transcript).includes("416-929-3021"), false);
  assert.equal([...files.values()].some(content => String(content).includes("416-929-3021")), false);
});

test("toolActionsSummary reflects global defaults, session overrides, Ask bypass, and external tools", async () => {
  const { session, plugin } = setup(async () => "unused");
  plugin.settings = {
    defaultToolPolicy: "ask",
    piiScanEnabled: true,
    toolPolicies: { vault_read_file: "deny", ask_user: "allow" },
    mcpServers: [{
      id: "mcp-1",
      name: "Docs MCP",
      url: "https://mcp.example/rpc",
      toolSettings: [
        { name: "fetch_doc", enabled: true, policy: "ask" },
        { name: "disabled_tool", enabled: false, policy: "allow" }
      ]
    }],
    subpluginTools: {
      obsidian_sub1: { enabled: true, policy: "allow" },
      obsidian_sub2: { enabled: false, policy: "deny" }
    }
  };
  plugin.mcpConnections = { state: () => ({ status: "connected" }) };
  plugin.subpluginToolEntries = () => [
    {
      definition: { function: { name: "obsidian_sub1", description: "Subplugin tool 1" } },
      subplugin: { providerName: "Helper", toolName: "format_note" }
    },
    {
      definition: { function: { name: "obsidian_sub2", description: "Subplugin tool 2" } },
      subplugin: { providerName: "Helper", toolName: "disabled_sub" }
    }
  ];
  await session.ready;

  const initial = session.toolActionsSummary();
  assert.equal(initial.defaultToolPolicy, "ask");
  assert.equal(initial.piiScanEnabled, true);
  assert.equal(initial.overrideCount, 0);
  const readFile = initial.builtinTools.find(t => t.name === "vault_read_file");
  const askUser = initial.builtinTools.find(t => t.name === "ask_user");
  const obsidianSearch = initial.builtinTools.find(t => t.name === "vault_obsidian_search");
  assert.equal(readFile.globalPolicy, "deny");
  assert.equal(readFile.effectiveAction, "deny");
  assert.equal(askUser.globalPolicy, "allow");
  assert.equal(obsidianSearch.effectiveAction, "ask");
  assert.deepEqual(initial.externalTools.map(t => [t.source, t.provider, t.name, t.policy, t.status]), [
    ["mcp", "Docs MCP", "fetch_doc", "ask", "connected"],
    ["subplugin", "Helper", "format_note", "allow", "connected"]
  ]);

  session.setSessionToolPolicy("vault_read_file", "allow");
  session.setSessionToolPolicy("ask_user", "ask");
  session.setSessionToolPolicy("nonexistent_tool", "allow");
  session.toggleAskBypass();
  const updated = session.toolActionsSummary();
  assert.equal(updated.overrideCount, 2);
  assert.equal(updated.builtinTools.find(t => t.name === "vault_read_file").effectiveAction, "allow");
  assert.equal(updated.builtinTools.find(t => t.name === "ask_user").sessionPolicy, "ask");
  assert.equal(updated.builtinTools.find(t => t.name === "ask_user").bypassed, true);
  assert.equal(updated.builtinTools.find(t => t.name === "ask_user").effectiveAction, "allow");
  assert.equal(updated.builtinTools.find(t => t.name === "vault_obsidian_search").bypassed, true);

  session.setSessionToolPolicy("vault_read_file", "");
  assert.equal(session.toolActionsSummary().overrideCount, 1);
  session.resetAllSessionToolPolicies();
  assert.equal(session.toolActionsSummary().overrideCount, 0);
});

test("session ask override prompts even when global policy is allow", async () => {
  const { runChat } = requireWithMocks("src/chat/loop/chat-loop", mocks);
  const previousRequestUrl = mockRequestUrl;
  let calls = 0;
  mockRequestUrl = async () => {
    calls++;
    const json = calls === 1
      ? { message: { role: "assistant", tool_calls: [{ function: { name: "vault_read_file", arguments: { path: "note.md" } } }] } }
      : { message: { role: "assistant", content: "Done." } };
    return { status: 200, json, text: JSON.stringify(json) };
  };
  try {
    const limitsTracker = { discover: async () => null, warn: async () => {} };
    const prompted = [];
    const answer = await runChat(
      { chatProvider: "ollama", chatUrl: "http://127.0.0.1:11434", chatModel: "llama3.2", piiScanEnabled: false,
        toolPolicies: { vault_read_file: "allow" } },
      limitsTracker,
      [{ role: "user", content: "Read note.md" }],
      {
        readFile: async () => "file content",
        sessionToolPolicies: new Map([["vault_read_file", "ask"]]),
        requestToolPermission: async request => { prompted.push(request); return false; }
      }
    );
    assert.equal(answer, "Done.");
    assert.equal(prompted.length, 1);
    assert.equal(prompted[0].toolName, "vault_read_file");
  } finally {
    mockRequestUrl = previousRequestUrl;
  }
});

test("noteDefaultsSummary groups per-note privacy defaults and supports updating and resetting them", async () => {
  const { session, plugin, files } = setup(async () => "unused");
  plugin.settings = { piiScanEnabled: true };
  await session.ready;

  assert.equal(session.noteDefaultsSummary().noteCount, 0);
  assert.equal(session.noteDefaultsSummary().ruleCount, 0);

  session.setNotePiiAction("pii test.md", "payment-card", "redact");
  session.setNotePiiAction("Synthetic PII.md", "email-address", "allow");
  session.setNotePiiAction("Synthetic PII.md", "us-ssn", "block");
  session.recordUnredactedDisclosure(["Synthetic PII.md"], "https://openrouter.ai");

  const summary = session.noteDefaultsSummary();
  assert.equal(summary.piiScanEnabled, true);
  assert.equal(summary.noteCount, 2);
  assert.equal(summary.ruleCount, 3);
  assert.deepEqual(summary.counts, { allow: 1, redact: 1, block: 1 });
  const synthetic = summary.notes.find(n => n.path === "Synthetic PII.md");
  assert.deepEqual(synthetic.unredactedOrigins, ["https://openrouter.ai"]);
  assert.equal(synthetic.rules.find(r => r.ruleId === "email-address").ruleName, "Email address");
  assert.equal(session.silencedPiiRules.get("Synthetic PII.md")?.has("email-address"), true);

  session.setNotePiiAction("Synthetic PII.md", "email-address", "redact");
  assert.equal(session.silencedPiiRules.has("Synthetic PII.md"), false);
  assert.deepEqual(session.noteDefaultsSummary().counts, { allow: 0, redact: 2, block: 1 });

  session.setNotePiiAction("Synthetic PII.md", "us-ssn", "ask");
  assert.equal(session.noteDefaultsSummary().ruleCount, 2);

  session.resetNoteDefaultsForPath("Synthetic PII.md");
  assert.equal(session.noteDefaultsSummary().noteCount, 1);
  assert.equal(session.noteDefaultsSummary().notes[0].path, "pii test.md");

  session.setAllNotePiiActions("pii test.md", "redact");
  assert.equal(session.noteDefaultsSummary().ruleCount, session.noteDefaultsSummary().availableRules.length);

  await session.operations;
  const reloaded = setup(async () => "unused", files).session;
  reloaded.plugin.settings = { piiScanEnabled: true };
  await reloaded.ready;
  assert.equal(reloaded.noteDefaultsSummary().noteCount, 1);
  assert.equal(reloaded.noteDefaultsSummary().notes[0].path, "pii test.md");
  assert.equal(reloaded.noteDefaultsSummary().counts.redact, reloaded.noteDefaultsSummary().availableRules.length);

  session.resetAllNotePiiActions();
  assert.equal(session.noteDefaultsSummary().noteCount, 0);
  assert.equal(session.noteDefaultsSummary().ruleCount, 0);
});

test("slash skill commands resolve skill, infer active note context, and pass optional instructions", async () => {
  const calls = [];
  const { session, plugin } = setup(async (question, options) => {
    calls.push({ question, options });
    return "Summary done.";
  });
  plugin.app.workspace.getActiveFile = () => ({ path: "Meeting Notes.md", extension: "md" });
  session.skills = [
    { id: "summarize-note", name: "Summarize note", context: "active", instructions: "Summarize." },
    { id: "vault:LLM Skills/Weekly Digest.md", name: "Weekly Digest", context: "retrieval", instructions: "Digest.", custom: true }
  ];
  await session.ready;
  session.setContext("none");

  assert.equal(await session.send("/summarize-note"), true);
  await until(() => calls.length === 1 && !session.busy);
  assert.equal(calls[0].options.skill.id, "summarize-note");
  assert.equal(calls[0].options.contextMode, "active");
  assert.equal(calls[0].options.activeNotePath, "Meeting Notes.md");
  assert.match(calls[0].question, /Summarize note.*\[\[Meeting Notes\.md\]\]/);

  assert.equal(await session.send("/weekly-digest focus on launches"), true);
  await until(() => calls.length === 2 && !session.busy);
  assert.equal(calls[1].options.skill.id, "vault:LLM Skills/Weekly Digest.md");
  assert.equal(calls[1].options.contextMode, "retrieval");
  assert.equal(calls[1].question, "focus on launches");
});
