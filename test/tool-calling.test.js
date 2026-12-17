const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

let respond;
const requests = [];
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === "obsidian") return { requestUrl: async options => {
    requests.push(options);
    return respond(options);
  } };
  return load.call(this, name, ...args);
};
const { ModelClient } = require("../src/models");
Module._load = load;

const settings = { chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model", chatKey: "" };
const ok = message => ({ status: 200, json: { choices: [{ message }] } });
const call = (id, query) => ({ id, type: "function", function: { name: "search_vault", arguments: JSON.stringify({ query }) } });
const quiet = t => {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  requests.length = 0;
};

test("chat executes multiple search rounds and sends results using tool call IDs", async t => {
  quiet(t);
  const queries = [];
  respond = () => requests.length === 1
    ? ok({ role: "assistant", content: null, tool_calls: [call("a", "first"), call("b", "second")] })
    : requests.length === 2 ? ok({ role: "assistant", tool_calls: [call("c", "third")] })
      : ok({ role: "assistant", content: "answer" });
  const client = new ModelClient(settings);
  const answer = await client.chat([{ role: "user", content: "question" }], {
    searchVault: async query => { queries.push(query); return `excerpt: ${query}`; }
  });
  assert.equal(answer, "answer");
  assert.deepEqual(queries, ["first", "second", "third"]);
  const second = JSON.parse(requests[1].body);
  assert.equal(second.tools[0].function.name, "search_vault");
  assert.deepEqual(second.messages.slice(-2), [
    { role: "tool", tool_call_id: "a", content: "excerpt: first" },
    { role: "tool", tool_call_id: "b", content: "excerpt: second" }
  ]);
  assert.equal(JSON.parse(requests[2].body).messages.at(-1).tool_call_id, "c");
});

test("chat stops offering tools after five searches and rejects excessive calls", async t => {
  quiet(t);
  respond = () => requests.length <= 5
    ? ok({ role: "assistant", tool_calls: [call(String(requests.length), "query")] })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  assert.equal(await client.chat([{ role: "user", content: "q" }], { searchVault: async () => "result" }), "done");
  assert.equal(requests.length, 6);
  assert.equal(JSON.parse(requests[5].body).tools, undefined);
  requests.length = 0;
  respond = () => ok({ role: "assistant", tool_calls: Array.from({ length: 6 }, (_, i) => call(String(i), "query")) });
  let executed = false;
  await assert.rejects(client.chat([], { searchVault: async () => { executed = true; return ""; } }), /tool call limit/);
  assert.equal(executed, false);
});

test("chat rejects unknown tools and malformed queries without running a search", async t => {
  quiet(t);
  let executed = false;
  const searchVault = async () => { executed = true; return ""; };
  const client = new ModelClient(settings);
  for (const bad of [
    { id: "x", type: "function", function: { name: "delete_file", arguments: "{}" } },
    { id: "x", type: "function", function: { name: "search_vault", arguments: "not JSON" } },
    call("x", " ".repeat(2)),
    call("x", "x".repeat(2001))
  ]) {
    respond = () => ok({ role: "assistant", tool_calls: [bad] });
    await assert.rejects(client.chat([], { searchVault }), /invalid|unknown/i);
  }
  assert.equal(executed, false);
});

test("Ollama tool calls use object arguments and tool_name responses", async t => {
  quiet(t);
  respond = () => ({ status: 200, json: { message: requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "search_vault", arguments: { query: "note" } } }] }
    : { role: "assistant", content: "done" } } });
  const client = new ModelClient({ ...settings, chatProvider: "ollama", chatUrl: "http://localhost:11434" });
  assert.equal(await client.chat([], { searchVault: async () => "excerpt" }), "done");
  assert.deepEqual(JSON.parse(requests[1].body).messages.at(-1),
    { role: "tool", tool_name: "search_vault", content: "excerpt" });
});

test("user questions pause the request and return structured answers", async t => {
  quiet(t);
  let resolveAnswer;
  const prompt = new Promise(resolve => { resolveAnswer = resolve; });
  let asked;
  respond = () => requests.length === 1 ? ok({ role: "assistant", tool_calls: [{
    id: "question-1", type: "function", function: { name: "ask_user",
      arguments: JSON.stringify({ question: "Which notes?", type: "multiple", options: ["A", "B"] }) }
  }] }) : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  const pending = client.chat([], { askUser: question => { asked = question; return prompt; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(asked, { question: "Which notes?", type: "multiple", options: ["A", "B"] });
  assert.equal(requests.length, 1);
  resolveAnswer(["A", "B"]);
  assert.equal(await pending, "done");
  assert.deepEqual(JSON.parse(JSON.parse(requests[1].body).messages.at(-1).content), { answer: ["A", "B"] });
});

test("invalid user questions are rejected before displaying a prompt", async t => {
  quiet(t);
  let asked = false;
  respond = () => ok({ role: "assistant", tool_calls: [{
    id: "question-1", type: "function", function: { name: "ask_user",
      arguments: JSON.stringify({ question: "Pick", type: "single", options: ["one"] }) }
  }] });
  await assert.rejects(new ModelClient(settings).chat([], { askUser: async () => { asked = true; } }), /invalid question choices/);
  assert.equal(asked, false);
});

test("OpenRouter keeps ZDR and requires tool-capable providers across tool rounds", async t => {
  quiet(t);
  let posts = 0;
  respond = options => {
    if (options.method === "GET") return { status: 200, json: { data: [{ id: "model", context_length: 8192 }] } };
    posts++;
    return posts === 1 ? ok({ role: "assistant", tool_calls: [call("a", "note")] })
      : ok({ role: "assistant", content: "done" });
  };
  const client = new ModelClient({ ...settings, chatUrl: "https://openrouter.ai/api/v1" });
  assert.equal(await client.chat([], { searchVault: async () => "excerpt" }), "done");
  const bodies = requests.filter(request => request.method === "POST").map(request => JSON.parse(request.body));
  assert.deepEqual(bodies.map(body => body.provider), [
    { zdr: true, require_parameters: true }, { zdr: true, require_parameters: true }
  ]);
});
