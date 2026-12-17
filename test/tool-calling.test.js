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

test("attachment reads validate arguments and return bounded results to the model", async t => {
  quiet(t);
  const reads = [];
  const request = args => ({ id: "attachment", type: "function",
    function: { name: "read_attachment", arguments: JSON.stringify(args) } });
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [request({ path: "note.md", offset: 4000 })] })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  assert.equal(await client.chat([], { readAttachment: async args => { reads.push(args); return "excerpt"; } }), "done");
  assert.deepEqual(reads, [{ path: "note.md", offset: 4000 }]);
  assert.equal(JSON.parse(requests[1].body).messages.at(-1).content, "excerpt");
  requests.length = 0;
  respond = () => ok({ role: "assistant", tool_calls: [request({ path: "note.md", offset: -1 })] });
  await assert.rejects(client.chat([], { readAttachment: async () => { throw Error("must not run"); } }), /invalid attachment read/);
});

test("chat rejects an over-budget tool result before the next provider request", async t => {
  quiet(t);
  respond = () => ok({ role: "assistant", tool_calls: [call("a", "note")] });
  const client = new ModelClient({ ...settings, chatContextTokens: 2000, chatMaxTokens: 100 });
  await assert.rejects(client.chat([{ role: "user", content: "q" }], {
    searchVault: async () => "x".repeat(3000), enforceBudget: true
  }), /estimated prompt budget.*No content was omitted/);
  assert.equal(requests.length, 1);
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

test("chat uses a custom tool call limit and bypasses it only when explicitly enabled", async t => {
  quiet(t);
  let executed = 0;
  respond = () => ok({ role: "assistant", tool_calls: [call(String(requests.length), "query")] });

  await assert.rejects(
    new ModelClient({ ...settings, maxToolCalls: 2 }).chat([], {
      searchVault: async () => { executed++; return "result"; }
    }),
    /configured tool call limit of 2/
  );
  assert.equal(executed, 2);

  requests.length = 0;
  let round = 0;
  respond = () => ++round <= 3
    ? ok({ role: "assistant", tool_calls: [call(String(round), "query")] })
    : ok({ role: "assistant", content: "done" });
  const bypassed = new ModelClient({
    ...settings,
    maxToolCalls: 1,
    bypassToolCallLimit: true
  });
  assert.equal(await bypassed.chat([], { searchVault: async () => "result" }), "done");
  assert.equal(round, 4);

  requests.length = 0;
  round = 0;
  respond = () => ++round <= 2
    ? ok({ role: "assistant", tool_calls: [call(String(round), "query")] })
    : ok({ role: "assistant", content: "done" });
  await assert.rejects(
    new ModelClient({ ...settings, maxToolCalls: 1, bypassToolCallLimit: false }).chat([], {
      searchVault: async () => "result"
    }),
    /configured tool call limit of 1/
  );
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

test("chat reports provider usage, cost and context estimates", async t => {
  quiet(t);
  respond = () => ok({
    role: "assistant",
    content: "done",
    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, cost: "0.00125" }
  });
  const reported = [];
  const client = new ModelClient({
    ...settings,
    chatUrl: "https://openrouter.ai/api/v1"
  });
  respond = options => options.method === "GET"
    ? { status: 200, json: { data: [{ id: "model", context_length: 8192 }] } }
    : { status: 200, json: {
      choices: [{ message: { role: "assistant", content: "done" } }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, cost: "0.00125" }
    } };
  assert.equal(await client.chat([{ role: "user", content: "hello" }], {
    onUsage: usage => reported.push(usage)
  }), "done");
  assert.equal(reported.length, 1);
  assert.equal(reported[0].promptTokens, 12);
  assert.equal(reported[0].completionTokens, 4);
  assert.equal(reported[0].totalTokens, 16);
  assert.equal(reported[0].cost, 0.00125);
  assert.ok(reported[0].contextEstimate > 0);
  assert.equal(reported[0].contextLimit, 8192);
});
