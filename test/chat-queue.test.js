const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === "obsidian") return { ItemView: class {}, Notice: class {}, FuzzySuggestModal: class {} };
  if (name === "svelte") return {};
  if (name.endsWith("ChatPanel.svelte")) return { default: {} };
  return originalLoad.call(this, name, ...args);
};
const { ChatSession } = require("../src/chat");
Module._load = originalLoad;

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
  assert.equal(calls[0][5], "first.md");
  assert.equal(calls[0][4].instructions, "original");
  assert.equal(calls[1][5], "second.md");
  assert.deepEqual(calls[1][1], [{ role: "user", content: "  first\n  " }, { role: "assistant", content: "first answer" }]);
  assert.deepEqual(session.queue, []);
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

test("automatic compaction preserves full transcript and reports summarized context", async () => {
  let received;
  const { session, files } = setup(async (_question, history) => { received = history; return "ok"; });
  await session.ready;
  session.history = Array.from({ length: 12 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
  session.messages = session.history.map(message => ({ ...message }));
  session.models = () => ({ chat: async () => "summary" });
  await session.send("next");
  await until(() => !!received && !session.busy);
  assert.equal(received.length, 4);
  assert.equal(session.history.length, 6);
  assert.equal(session.messages.length, 14);
  assert.ok(session.transcript.some(message => /summarized/.test(message.content)));
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.equal(restored.session.storageError, "");
  assert.equal(restored.session.summary, "summary");
});

test("failed automatic compaction leaves conversation intact and pauses the job", async () => {
  let answered = false;
  const { session } = setup(async () => { answered = true; return "ok"; });
  await session.ready;
  session.history = Array.from({ length: 10 }, (_, i) =>
    ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
  session.summary = "previous";
  session.models = () => ({ chat: async () => { throw Error("summarizer failed"); } });
  await session.send("next");
  await until(() => session.queue[0]?.status === "failed");
  assert.equal(session.history.length, 10);
  assert.equal(session.summary, "previous");
  assert.equal(answered, false);
  assert.match(session.queue[0].error, /summarizer failed/);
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
  assert.equal(restored.session.queue[0].status, "failed");
  first.resolve("done");
  await until(() => !session.busy && !session.queue.length);
  session.toggleContext("retrieval");
  assert.equal(session.contextMode, "none");
});

test("structured questions wait for an answer and preserve the exchange", async () => {
  let answer;
  const { session, files } = setup(async (...args) => {
    answer = await args[7]({ question: "Choose?", type: "multiple", options: ["one", "two"] });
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
  const { session } = setup(async (...args) => args[7]({ question: "Proceed?", type: "boolean", options: [] }));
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
  assert.equal(argumentsReceived[6], null);
  assert.equal(argumentsReceived[7], null);
});

test("searches require a decision unless the session-only guard is bypassed", async () => {
  const { session, files } = setup(async () => "unused");
  await session.ready;
  const denied = session.requestSearchPermission("private query");
  await until(() => !!session.pendingPermission);
  session.decideSearchPermission(false);
  assert.equal(await denied, false);
  assert.match(session.transcript.at(-1).content, /search denied/);
  session.toggleSearchGuards();
  assert.equal(await session.requestSearchPermission("another query"), true);
  assert.match(session.transcript.at(-1).content, /guard bypassed/);
  const restored = setup(async () => "unused", files);
  await restored.session.ready;
  assert.equal(restored.session.ignoreSearchGuards, false);
  session.toggleSearchGuards();
  const pending = session.requestSearchPermission("third query");
  await until(() => !!session.pendingPermission);
  session.toggleSearchGuards();
  assert.equal(await pending, true);
});
