const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

const obsidian = createObsidianMock();
const { ChatSession } = requireWithMocks("src/chat/session/chat-session", { obsidian });
const { ChatSessionManager } = requireWithMocks("src/chat/session/chat-session-manager", { obsidian });

function setup(answer = async question => `reply to ${question}`, files = new Map()) {
  const adapter = {
    exists: async path => files.has(path),
    read: async path => files.get(path),
    write: async (path, data) => files.set(path, data),
    remove: async path => files.delete(path)
  };
  const vault = { configDir: ".obsidian", adapter, getAbstractFileByPath: () => null };
  const plugin = { manifest: { id: "llms" }, app: { vault }, settings: {}, answer };
  const create = id => {
    const session = new ChatSession(plugin, () => ({}), id);
    session.trySave = async () => { session.dirty = false; };
    return session;
  };
  return { manager: new ChatSessionManager(vault, "llms", create), adapter, files, plugin, create };
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail("Timed out waiting for chat");
}

test("branching an earlier completed turn rebuilds context and persists an independent session", async () => {
  const calls = [];
  const { manager, plugin, create } = setup(async (question, request) => {
    calls.push({ question, request });
    return `reply to ${question}`;
  });
  await manager.ready;
  const original = manager.current;
  await original.ready;
  original.setContext("none");
  await original.send("first");
  await until(() => !original.processing && original.messages.length === 2);
  const turnId = original.messages[1].turnId;
  await original.send("later");
  await until(() => !original.processing && original.messages.length === 4);
  original.summary = "contains later information";
  original.history = original.history.slice(-2);
  original.usage.requests = 3;
  original.sessionToolPolicies.set("vault_read", "allow");
  original.notePiiActions.set("private.md", new Map([["rule", "allow"]]));
  original.bypassAskPolicies = true;
  original.archive = { file: { path: "LLM Chat Archives/original.json" }, content: "original" };

  await manager.branch("default", turnId);
  const child = manager.current;
  const childId = manager.currentId;
  assert.notEqual(child, original);
  assert.deepEqual(child.messages.map(message => message.content), ["first", "reply to first"]);
  assert.deepEqual(child.history, [
    { role: "user", content: "first" }, { role: "assistant", content: "reply to first" }
  ]);
  assert.equal(child.summary, "");
  assert.equal(child.archive, null);
  assert.equal(child.dirty, true);
  assert.equal(child.usage.requests, 0);
  assert.equal(child.sessionToolPolicies.size, 0);
  assert.equal(child.notePiiActions.size, 0);
  assert.equal(child.bypassAskPolicies, false);
  assert.deepEqual(child.queue, []);
  assert.equal(original.messages.length, 4);

  const reloaded = new ChatSessionManager(plugin.app.vault, "llms", create);
  await reloaded.ready;
  await reloaded.current.ready;
  assert.equal(reloaded.currentId, childId);
  assert.deepEqual(reloaded.current.messages, child.messages);
  assert.equal(reloaded.current.archive, null);
  reloaded.current.setContext("none");
  await reloaded.current.send("alternate");
  await until(() => !reloaded.current.processing && reloaded.current.messages.length === 4);
  assert.deepEqual(calls.at(-1).request.history, child.history);
  assert.equal(calls.at(-1).request.summary, "");
  assert.equal(original.archive.file.path, "LLM Chat Archives/original.json");
});

test("branch points exclude intermediate questions and survive archive restoration", async () => {
  const { manager } = setup(async (question, request, hooks) => {
    const answer = await hooks.capabilities.askUser({ type: "text", question: "Which?" });
    return `chosen ${answer}`;
  });
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.setContext("none");
  await source.send("choose");
  await until(() => !!source.pendingQuestion);
  source.answerQuestion("one");
  await until(() => !source.processing && source.messages.length === 4);
  assert.equal(source.messages[1].turnId, undefined);
  assert.equal(source.messages[3].turnId, source.transcript.at(-1).turnId);
  const archive = {
    summary: "", history: source.history, messages: source.messages,
    file: { path: "LLM Chat Archives/saved.json" }, content: "{}"
  };
  source.archives.list = () => [archive.file];
  source.archives.load = async () => archive;
  source.dirty = false;
  source.restore();
  await obsidian.FuzzySuggestModal.current.onChooseItem(archive.file);
  assert.equal(source.transcript[3].turnId, source.messages[3].turnId);
  await manager.branch("default", source.messages[3].turnId);
  assert.deepEqual(manager.current.history.map(message => message.content), ["choose", "Which?", "one", "chosen one"]);
});

test("legacy chats can branch at their latest completed conversation", async () => {
  const { manager } = setup();
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.messages = [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }];
  source.transcript = [{ role: "notice", content: "old notice" }, ...source.messages];
  source.summary = "old summary";
  await manager.branch("default");
  assert.deepEqual(manager.current.transcript, source.messages);
  assert.equal(manager.current.summary, "");
  assert.deepEqual(manager.current.history, source.messages);
});

test("a freshly created branch can be branched again before it is saved", async () => {
  const { manager } = setup();
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.messages = [{ role: "user", content: "q" }, { role: "assistant", content: "a" }];
  source.transcript = source.messages.map(message => ({ ...message }));
  await manager.branch("default");
  const first = manager.current;
  assert.equal(first.dirty, true);
  await manager.branch(manager.currentId);
  assert.notEqual(manager.current, first);
  assert.deepEqual(manager.current.history, first.history);
  assert.equal(manager.items.length, 3);
});

test("branching rejects active work and rolls back an unpublished snapshot", async () => {
  const { manager, adapter, files } = setup();
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.messages = [{ role: "user", content: "q" }, { role: "assistant", content: "a" }];
  source.transcript = source.messages.map(message => ({ ...message }));
  source.queue.push({ status: "failed" });
  await assert.rejects(manager.branch("default"), /queued work/);
  source.queue = [];
  await assert.rejects(manager.branch("default", "missing"), /could not be found/);

  const write = adapter.write;
  adapter.write = async (path, data) => {
    if (path.includes("chat-sessions")) throw Error("disk full");
    return write(path, data);
  };
  await assert.rejects(manager.branch("default"), /disk full/);
  assert.equal(manager.currentId, "default");
  assert.equal(manager.items.length, 1);
  assert.equal([...files.keys()].filter(path => path.includes("chat-queue-s-")).length, 0);
});

test("branch state is retained if a list write succeeds but reports an error", async () => {
  const { manager, adapter, plugin, create } = setup();
  await manager.ready;
  const source = manager.current;
  await source.ready;
  source.messages = [{ role: "user", content: "q" }, { role: "assistant", content: "a" }];
  source.transcript = source.messages.map(message => ({ ...message }));
  const write = adapter.write;
  adapter.write = async (path, data) => {
    await write(path, data);
    if (path.includes("chat-sessions")) throw Error("write interrupted");
  };
  await assert.rejects(manager.branch("default"), /branch is present/);
  assert.notEqual(manager.currentId, "default");
  const restored = new ChatSessionManager(plugin.app.vault, "llms", create);
  await restored.ready;
  await restored.current.ready;
  assert.deepEqual(restored.current.messages, source.messages);
});
