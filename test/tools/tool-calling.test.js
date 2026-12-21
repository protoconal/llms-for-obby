const test = require("node:test");
const assert = require("node:assert/strict");
const { createObsidianMock, requireWithMocks } = require("../../test-support/obsidian-mock");

let respond;
const requests = [];
const obsidian = createObsidianMock({ requestUrl: async options => {
  requests.push(options);
  return respond(options);
} });
const { ModelClient } = requireWithMocks("src/models/client", { obsidian });

const settings = { chatProvider: "openai", chatUrl: "https://example.com/v1", chatModel: "model", chatKey: "",
  piiScanEnabled: false, toolPolicies: {
    vault_embeddings_search: "allow", vault_filenames_search: "allow", vault_list_files: "allow",
    vault_obsidian_search: "allow", vault_read_file: "allow", read_attachment: "allow", ask_user: "allow"
  } };
const ok = message => ({ status: 200, json: { choices: [{ message }] } });
const toolCall = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const call = (id, query) => toolCall(id, "vault_embeddings_search", { query });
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
  assert.equal(second.tools[0].function.name, "vault_embeddings_search");
  assert.deepEqual(second.messages.slice(-2), [
    { role: "tool", tool_call_id: "a", content: "excerpt: first" },
    { role: "tool", tool_call_id: "b", content: "excerpt: second" }
  ]);
  assert.equal(JSON.parse(requests[2].body).messages.at(-1).tool_call_id, "c");
});

test("audit copies of the conversation are shared between requests instead of re-copied", async t => {
  quiet(t);
  const sent = [];
  const events = [];
  respond = () => requests.length === 1
    ? ok({ role: "assistant", content: null, tool_calls: [call("a", "first")] })
    : ok({ role: "assistant", content: "answer" });
  const client = new ModelClient(settings);
  await client.chat([{ role: "user", content: "question" }], {
    searchVault: async query => `excerpt: ${query}`,
    onRequestSent: request => sent.push(request),
    onContextEvent: event => events.push(event)
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].messages[0], sent[0].messages[0]);
  const [first, second] = events.filter(event => event.type === "request");
  assert.equal(second.payload.messages[0], first.payload.messages[0]);
  assert.equal(second.payload.messages[0], sent[0].messages[0]);
  assert.equal(second.payload.tools[0], first.payload.tools[0]);
  const response = events.find(event => event.type === "response");
  assert.equal(second.payload.messages[1], response.result.choices[0].message);
  assert.deepEqual(second.payload.messages.map(message => message.role), ["user", "assistant", "tool"]);
  assert.equal(second.payload.stream, false);
});

test("tool result observer distinguishes success, denial and execution failure", async t => {
  quiet(t);
  const results = [];
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("first", "first"), call("second", "second")] })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  await client.chat([], { searchVault: async () => "result", onToolResult: event => results.push(event.status) });
  assert.deepEqual(results, ["success", "success"]);

  requests.length = 0;
  results.length = 0;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("denied", "query")] })
    : ok({ role: "assistant", content: "done" });
  await new ModelClient({ ...settings, toolPolicies: { vault_embeddings_search: "deny" } }).chat([], {
    searchVault: async () => "not called", onToolResult: event => results.push(event.status)
  });
  assert.deepEqual(results, ["denied"]);

  requests.length = 0;
  results.length = 0;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("broken", "query")] })
    : ok({ role: "assistant", content: "recovered" });
  assert.equal(await client.chat([], {
    searchVault: async () => { throw new Error("search failed"); },
    onToolResult: event => results.push(event.status)
  }), "recovered");
  assert.deepEqual(results, ["failed"]);
  const toolMessage = JSON.parse(requests[1].body).messages.find(message => message.role === "tool");
  assert.deepEqual(JSON.parse(toolMessage.content), { error: "search failed" });
});

test("cancelling a turn stops it instead of reporting the tool failure to the model", async t => {
  quiet(t);
  const controller = new AbortController();
  respond = () => ok({ role: "assistant", tool_calls: [call("slow", "query")] });
  await assert.rejects(new ModelClient(settings).chat([], {
    signal: controller.signal,
    searchVault: async () => { controller.abort(); throw new Error("ignored"); }
  }), error => error.name === "AbortError");
  assert.equal(requests.length, 1);
});

test("chat exposes separate filename, directory listing, Obsidian text, embedding and bounded file-read tools", async t => {
  quiet(t);
  const names = [];
  const readArgs = [];
  const listArgs = [];
  const calls = [
    toolCall("a", "vault_filenames_search", { query: "meeting" }),
    toolCall("l", "vault_list_files", { path: "Notes", recursive: true }),
    toolCall("b", "vault_obsidian_search", { query: "agenda" }),
    toolCall("c", "vault_read_file", { path: "Notes/Meeting.md" }),
    toolCall("d", "vault_embeddings_search", { query: "project notes" })
  ];
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: calls })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  assert.equal(await client.chat([], {
    searchFilenames: async query => { names.push(["filenames", query]); return '["Notes/Meeting.md"]'; },
    listFiles: async args => { listArgs.push(args); return '{"path":"Notes","recursive":true,"entries":["Meeting.md"],"truncated":false}'; },
    searchNotes: async query => { names.push(["text", query]); return '[{"path":"Notes/Meeting.md"}]'; },
    readFile: async args => { readArgs.push(args); return '{"path":"Notes/Meeting.md","offset":0,"text":"content","nextOffset":null}'; },
    searchVault: async query => { names.push(["embeddings", query]); return "semantic excerpt"; }
  }), "done");
  assert.deepEqual(names, [["filenames", "meeting"], ["text", "agenda"], ["embeddings", "project notes"]]);
  assert.deepEqual(listArgs, [{ path: "Notes", recursive: true }]);
  assert.deepEqual(readArgs, [{ path: "Notes/Meeting.md", offset: 0 }]);
  const first = JSON.parse(requests[0].body);
  assert.deepEqual(first.tools.map(tool => tool.function.name), [
    "vault_embeddings_search", "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file"
  ]);
  assert.deepEqual(JSON.parse(requests[1].body).messages.slice(-5).map(message => message.content), [
    '["Notes/Meeting.md"]',
    '{"path":"Notes","recursive":true,"entries":["Meeting.md"],"truncated":false}',
    '[{"path":"Notes/Meeting.md"}]',
    '{"path":"Notes/Meeting.md","offset":0,"text":"content","nextOffset":null}',
    "semantic excerpt"
  ]);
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

test("chat stops offering tools after 20 searches and rejects excessive calls", async t => {
  quiet(t);
  respond = () => requests.length <= 20
    ? ok({ role: "assistant", tool_calls: [call(String(requests.length), "query")] })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient(settings);
  assert.equal(await client.chat([{ role: "user", content: "q" }], { searchVault: async () => "result" }), "done");
  assert.equal(requests.length, 21);
  assert.equal(JSON.parse(requests[20].body).tools, undefined);
  requests.length = 0;
  respond = () => ok({ role: "assistant", tool_calls: Array.from({ length: 21 }, (_, i) => call(String(i), "query")) });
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
    { id: "x", type: "function", function: { name: "vault_embeddings_search", arguments: "not JSON" } },
    call("x", " ".repeat(2)),
    call("x", "x".repeat(2001))
  ]) {
    respond = () => ok({ role: "assistant", tool_calls: [bad] });
    await assert.rejects(client.chat([], { searchVault }), /invalid|unknown/i);
  }
  assert.equal(executed, false);
});

test("chat rejects invalid vault file reads before running them", async t => {
  quiet(t);
  const client = new ModelClient(settings);
  let executed = false;
  for (const args of [
    { path: "" },
    { path: "note.md", offset: -1 },
    { path: "note.md", offset: 1.5 },
    { path: "note.md", unexpected: true }
  ]) {
    respond = () => ok({ role: "assistant", tool_calls: [
      toolCall("read", "vault_read_file", args)
    ] });
    await assert.rejects(client.chat([], {
      readFile: async () => { executed = true; return ""; }
    }), /invalid vault file read/i);
  }
  assert.equal(executed, false);
});

test("Ollama tool calls use object arguments and tool_name responses", async t => {
  quiet(t);
  respond = () => ({ status: 200, json: { message: requests.length === 1
    ? { role: "assistant", tool_calls: [{ function: { name: "vault_embeddings_search", arguments: { query: "note" } } }] }
    : { role: "assistant", content: "done" } } });
  const client = new ModelClient({ ...settings, chatProvider: "ollama", chatUrl: "http://localhost:11434" });
  assert.equal(await client.chat([], { searchVault: async () => "excerpt" }), "done");
  assert.deepEqual(JSON.parse(requests[1].body).messages.at(-1),
    { role: "tool", tool_name: "vault_embeddings_search", content: "excerpt" });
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

test("tool policies ask, allow and deny through the shared evaluator", async t => {
  quiet(t);
  const searchVault = t.mock.fn(async () => "excerpt");
  let approved;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("ask", "question")] })
    : ok({ role: "assistant", content: "done" });
  const askClient = new ModelClient({ ...settings, piiScanEnabled: false,
    toolPolicies: { vault_embeddings_search: "ask" } });
  assert.equal(await askClient.chat([], {
    searchVault,
    requestToolPermission: async request => { approved = request; return true; }
  }), "done");
  assert.deepEqual(approved, { toolName: "vault_embeddings_search", args: "question" });
  assert.equal(searchVault.mock.callCount(), 1);

  requests.length = 0;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("deny", "question")] })
    : ok({ role: "assistant", content: "done" });
  const deniedSearch = t.mock.fn(async () => "should not run");
  let permissionPrompted = false;
  const decisions = [];
  const denyClient = new ModelClient({ ...settings, piiScanEnabled: false,
    toolPolicies: { vault_embeddings_search: "deny" } });
  assert.equal(await denyClient.chat([], {
    searchVault: deniedSearch,
    requestToolPermission: async () => { permissionPrompted = true; return true; },
    onToolPolicyDecision: decision => decisions.push(decision)
  }), "done");
  assert.equal(deniedSearch.mock.callCount(), 0);
  assert.equal(permissionPrompted, false);
  assert.deepEqual(decisions, [{ toolName: "vault_embeddings_search", policy: "deny", allowed: false }]);
  assert.match(JSON.parse(requests[1].body).messages.at(-1).content, /denied by policy/);
});

test("PII matches block requests and the approval prompt shows the matched text with its rule", async t => {
  quiet(t);
  const privacyRule = { id: "private-token", name: "Private token",
    pattern: "private-token-[A-Z]+", targets: ["vault_embeddings_search"] };
  const prompts = [];
  let searched = false;
  respond = () => ok({ role: "assistant", tool_calls: [call("sensitive", "private-token-ABC")] });
  const client = new ModelClient({ ...settings, piiScanEnabled: true, piiRules: [privacyRule],
    toolPolicies: { vault_embeddings_search: "allow" } });
  await assert.rejects(client.chat([], {
    searchVault: async () => { searched = true; return "result"; },
    onSensitiveContent: rules => { prompts.push(rules); return false; }
  }), /privacy rules matched.*not approved/);
  assert.equal(requests.length, 1);
  assert.equal(searched, false);
  assert.deepEqual(prompts.map(rules => rules.map(({ contexts, paths, ...rule }) => rule)), [[{ ruleId: "private-token", name: "Private token", count: 1,
    matches: ["private-token-ABC"], moreMatches: false }]]);
});

test("PII approval separately checks tool arguments and results before the next request", async t => {
  quiet(t);
  const prompts = [];
  let searches = 0;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("sensitive", "private-token-ABC")] })
    : ok({ role: "assistant", content: "done" });
  const client = new ModelClient({ ...settings, piiScanEnabled: true, piiRules: [{
    id: "private-token", name: "Private token", pattern: "private-token-[A-Z]+",
    targets: ["vault_embeddings_search"]
  }], toolPolicies: { vault_embeddings_search: "allow" } });
  assert.equal(await client.chat([], {
    searchVault: async () => { searches++; return "private-token-XYZ"; },
    onSensitiveContent: rules => { prompts.push(rules); return true; }
  }), "done");
  assert.equal(searches, 1);
  assert.equal(requests.length, 2);
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[0].map(({ contexts, paths, ...rule }) => rule), [{ ruleId: "private-token", name: "Private token", count: 1,
    matches: ["private-token-ABC"], moreMatches: false }]);
  assert.deepEqual(prompts[1].map(({ contexts, paths, ...rule }) => rule), [{ ruleId: "private-token", name: "Private token", count: 1,
    matches: ["private-token-XYZ"], moreMatches: false }]);
  assert.equal(JSON.parse(requests[1].body).messages.at(-1).content, "private-token-XYZ");
});

test("redacting PII replaces matches before sending and reports the redacted payload to onRequestSent", async t => {
  quiet(t);
  const sent = [];
  const contextEvents = [];
  respond = () => ok({ role: "assistant", content: "safe reply" });
  const client = new ModelClient({ ...settings, piiScanEnabled: true, piiRules: [{
    id: "email", name: "Email address", pattern: String.raw`(?i)\b\S+@\S+\.\S+\b`, targets: ["all_vault_content"]
  }] });
  const original = [{ role: "user", content: "Email me at secret@example.com please." }];
  assert.equal(await client.chat(original, {
    onSensitiveContent: () => ({ action: "redact" }),
    onRequestSent: payload => sent.push(payload),
    onContextEvent: event => contextEvents.push(event)
  }), "safe reply");
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].body).messages[0].content, "Email me at [REDACTED: Email address] please.");
  assert.equal(original[0].content, "Email me at secret@example.com please.");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, settings.chatModel);
  assert.equal(sent[0].messages[0].content, "Email me at [REDACTED: Email address] please.");
  assert.equal(contextEvents[0].type, "request");
  assert.equal(contextEvents[0].payload.messages[0].content, "Email me at [REDACTED: Email address] please.");
  assert.equal(contextEvents[1].type, "response");
  assert.equal(JSON.stringify(contextEvents).includes("secret@example.com"), false);
});

test("note privacy defaults auto-block or auto-redact attributed files and session tool policies override Ask", async t => {
  quiet(t);
  const { annotateFileSources } = require("../../src/policy/pii-scan");
  const emailRule = { id: "email", name: "Email address", pattern: String.raw`(?i)\b\S+@\S+\.\S+\b`, targets: ["all_vault_content"] };
  const noteMsg = annotateFileSources({ role: "system", content: "Note: secret@example.com" }, [
    { path: "secret.md", start: 6, end: 24 }
  ]);
  const client = new ModelClient({ ...settings, piiScanEnabled: true, piiRules: [emailRule] });

  const autoEvents = [];
  await assert.rejects(client.chat([noteMsg], {
    notePiiActions: new Map([["secret.md", new Map([["email", "block"]])]]),
    onSensitiveContentAutoAction: event => autoEvents.push(event),
    onSensitiveContent: () => { throw new Error("should not prompt"); }
  }), /blocked by default action.*Email address on secret\.md/);
  assert.equal(requests.length, 0);
  assert.equal(autoEvents[0].action, "block");

  respond = () => ok({ role: "assistant", content: "ok" });
  const sentPayloads = [];
  assert.equal(await client.chat([noteMsg], {
    notePiiActions: new Map([["secret.md", new Map([["email", "redact"]])]]),
    onSensitiveContentAutoAction: event => autoEvents.push(event),
    onRequestSent: payload => sentPayloads.push(payload),
    onSensitiveContent: () => { throw new Error("should not prompt"); }
  }), "ok");
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].body).messages[0].content, "Note: [REDACTED: Email address]");
  assert.equal(autoEvents[1].action, "redact");
  assert.deepEqual(sentPayloads[0].redactedPaths, ["secret.md"]);
  assert.deepEqual(sentPayloads[0].unredactedPaths, []);

  assert.equal(await client.chat([noteMsg], {
    onSensitiveContent: () => true,
    onRequestSent: payload => sentPayloads.push(payload)
  }), "ok");
  assert.deepEqual(sentPayloads[1].unredactedPaths, ["secret.md"]);
  assert.equal(sentPayloads[1].providerOrigin, "https://example.com");

  requests.length = 0;
  let searched = 0;
  respond = () => requests.length === 1
    ? ok({ role: "assistant", tool_calls: [call("s1", "q")] })
    : ok({ role: "assistant", content: "done" });
  const decisions = [];
  assert.equal(await new ModelClient({ ...settings, toolPolicies: { vault_embeddings_search: "ask" } }).chat([], {
    searchVault: async () => { searched++; return "hit"; },
    sessionToolPolicies: new Map([["vault_embeddings_search", "allow"]]),
    requestToolPermission: () => { throw new Error("should not prompt"); },
    onToolPolicyDecision: decision => decisions.push(decision)
  }), "done");
  assert.equal(searched, 1);
  assert.equal(decisions[0].scope, "session");
  assert.equal(decisions[0].allowed, true);
});

test("chat reports max_tokens exhaustion while reasoning clearly when no text is returned", async t => {
  quiet(t);
  respond = () => ({ status: 200, json: { choices: [{ finish_reason: "length", message: { role: "assistant", content: "", reasoning: "Thinking..." } }] } });
  await assert.rejects(new ModelClient(settings).chat([]), /hit the max tokens limit while reasoning/);
  respond = () => ({ status: 200, json: { done_reason: "length", message: { role: "assistant", content: "", thinking: "Thinking..." } } });
  await assert.rejects(new ModelClient({ ...settings, chatProvider: "ollama", chatUrl: "http://127.0.0.1:11434" }).chat([]),
    /hit the max tokens limit while reasoning/);
  respond = () => ({ status: 200, json: { choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }] } });
  await assert.rejects(new ModelClient(settings).chat([]), /hit the max tokens limit before returning text/);
});

test("streaming request errors redact API keys and private prompt text", async t => {
  quiet(t);
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async () => ({
    ok: false,
    status: 401,
    text: async () => "bad key sk-test-secret for \"my private note text\""
  });
  await assert.rejects(
    new ModelClient({ ...settings, chatKey: "sk-test-secret", streamChatResponses: true })
      .chat([{ role: "user", content: "my private note text" }]),
    error => {
      assert.match(error.message, /HTTP 401/);
      assert.match(error.message, /\[redacted\]/);
      assert.doesNotMatch(error.message, /sk-test-secret/);
      assert.doesNotMatch(error.message, /my private note text/);
      return true;
    }
  );
});

test("chat reports non-streaming reasoning and streams OpenAI SSE and Ollama NDJSON deltas when enabled", async t => {
  quiet(t);
  const nonStreamReasoning = [];
  respond = () => ({ status: 200, json: { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "final", reasoning: "step 1" } }] } });
  assert.equal(await new ModelClient(settings).chat([], {
    onReasoning: (chunk, meta) => nonStreamReasoning.push([chunk, meta.streaming])
  }), "final");
  assert.deepEqual(nonStreamReasoning, [["step 1", false]]);

  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  const encoder = new TextEncoder();
  const makeStream = chunks => new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });

  global.fetch = async () => ({
    ok: true, status: 200,
    body: makeStream([
      'data: {"choices":[{"delta":{"reasoning":"think "}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning":"more","content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n',
      "data: [DONE]\n\n"
    ])
  });
  const streamedReasoning = [];
  const streamedContent = [];
  const usageReports = [];
  assert.equal(await new ModelClient({ ...settings, streamChatResponses: true }).chat([], {
    onReasoning: (chunk, meta) => streamedReasoning.push([chunk, meta.streaming]),
    onStreamContent: chunk => streamedContent.push(chunk),
    onUsage: usage => usageReports.push(usage)
  }), "Hello");
  assert.deepEqual(streamedReasoning, [["think ", true], ["more", true]]);
  assert.deepEqual(streamedContent, ["Hel", "lo"]);
  assert.equal(usageReports[0].totalTokens, 6);

  global.fetch = async () => ({
    ok: true, status: 200,
    body: makeStream([
      '{"message":{"role":"assistant","thinking":"local thought","content":""},"done":false}\n',
      '{"message":{"role":"assistant","content":"local reply"},"done":true,"done_reason":"stop","prompt_eval_count":3,"eval_count":2}\n'
    ])
  });
  const ollamaReasoning = [];
  const ollamaContent = [];
  assert.equal(await new ModelClient({ ...settings, chatProvider: "ollama", chatUrl: "http://127.0.0.1:11434", streamChatResponses: true }).chat([], {
    onReasoning: chunk => ollamaReasoning.push(chunk),
    onStreamContent: chunk => ollamaContent.push(chunk)
  }), "local reply");
  assert.deepEqual(ollamaReasoning, ["local thought"]);
  assert.deepEqual(ollamaContent, ["local reply"]);
});
