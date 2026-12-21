# Change the signature of `plugin.answer()`

This is item D3 of the [refactor plan](refactor-plan.md). It is written so that
it can be carried out by someone who has not read the whole codebase.

## The problem

`LLMPlugin.answer(question, options)` in `src/main.js` takes one flat object of
25 options. Six describe the request, three are session data, and sixteen are
callbacks. `answer()` uses a few callbacks itself and passes the rest on to the
chat loop, one name at a time, in three separate places. Adding a callback
means editing `src/chat/queue-runner.js`, the parameter list of `answer()`, the
forwarding code in `answer()`, and `runChat`.

Two things are also invisible in a flat list:

- Some callbacks switch a feature on by being present. Without
  `requestToolPermission`, no vault tools are offered to the model.
- A misspelt or misplaced option is silently ignored.

## The new signature

```js
plugin.answer(question, request, hooks)
```

| Argument | Contents |
|---|---|
| `request` | Data. What to send and this chat's standing decisions: `history`, `summary`, `contextMode`, `skill`, `activeNotePath`, `attachmentPaths`, `silencedPiiRules`, `notePiiActions`, `sessionToolPolicies`. |
| `hooks.capabilities` | Callbacks the turn needs in order to offer a feature. Leaving one out switches that feature off: `askUser`, `requestToolPermission`, `requestExternalToolPermission`, `onSensitiveContent`, `onExternalSensitiveContent`, `onCompaction`. |
| `hooks.observers` | Callbacks that are only told what happened. Return values are ignored and leaving one out changes nothing else: `onSearch`, `onLimitWarning`, `onUsage`, `onRequestSent`, `onBeforePrivacyScan`, `onReasoning`, `onStreamContent`, `onCompactionUsage`, `onSensitiveContentAutoAction`, `onToolPolicyDecision`. |

Before and after, as a caller writes it:

```js
// before
plugin.answer("find it", { contextMode: "none", onSearch: showActivity, requestToolPermission: approve });

// after
plugin.answer("find it", { contextMode: "none" },
  { capabilities: { requestToolPermission: approve }, observers: { onSearch: showActivity } });
```

Inside `answer()` the two hook groups are spread into the chat loop's options
as they are, so nothing is forwarded name by name any more. A new module holds
the three lists of accepted names and rejects anything else, so a typo or a
callback left in `request` raises an error instead of doing nothing.

### What does not change

- **Behaviour.** Every callback keeps its name, arguments, return value and
  meaning. Only where it is passed changes.
- **`ModelClient.chat(messages, options)` and `runChat`.** Their options stay
  flat. About sixty test calls use them directly, and `answer()` can feed them
  with two spreads.
- **`compactConversation`, `vaultTools`, the privacy gate, `ChatSession`.**
- **`runSkill` in `src/main.js`.** It calls `this.answer(text, { contextMode, skill })`,
  which is already a valid request with no hooks.

## Ground rules

1. No user-visible text changes. The only new strings are the developer-facing
   errors in step 1.
2. Do not rename any option or callback.
3. Move code; do not rewrite it. The callback bodies in `queue-runner.js` are
   moved character for character.
4. Edit only the tests named in step 5, and only as described there.
5. One commit at the end, staged by explicit path. Never `git add -A`.
6. Find code by the names and text given here, not by line number.

Stop and report instead of guessing when the baseline below does not hold, when
text this plan tells you to find is not there, or when a test fails for a
reason this plan does not predict.

## Setup

Other work is in progress in the main checkout, including uncommitted edits to
`test/chat/chat-context.test.js` and `test/chat/chat-queue.test.js`, which this
change also edits. Ask the owner to confirm that work is committed, then work
on a fresh branch in a separate worktree:

```bash
git worktree add ../llms-answer-signature -b refactor/answer-signature main
cd ../llms-answer-signature
npm ci
```

Record the baseline before step 1:

```bash
npm run lint
npm test 2>&1 | tee /tmp/answer-baseline.log | grep -E "^# (tests|fail|skipped)"
grep "^not ok" /tmp/answer-baseline.log | sed 's/^not ok [0-9]* - //' | sort > /tmp/answer-baseline-failures.txt
```

- `npm run lint` must print no errors. If it does not, stop and report.
- Note the number after `# tests`. The suite was still growing while this
  plan was written (`main` at `f85522f` plus uncommitted work): 246 tests
  with 0 failed at first, 248 an hour later.
- `/tmp/answer-baseline-failures.txt` should be empty. At the 248-test point
  it held one name, "chat automatically compacts with available model tools
  and sends the summary on the next question", which failed on the untouched
  tree because of the other work in progress. If that test, or any other, is
  failing before you start, tell the owner; if they say to go ahead, the
  failures listed in that file are the ones this change is allowed to leave
  failing, and no others.

The test "discovery timeout covers all pages rather than restarting for each
page" in `test/mcp/http-client.test.js` is timing-sensitive and fails now and
then. If it shows up as a failure, run `npm test` again; treat it as real only
if it fails twice in a row.

Checks used below: `npm run lint`, and `npm test` (which rebuilds the plugin
first; several test files load the built `main.js`).

---

## Step 1: add the contract module

Create `src/chat/chat-hooks.js` with exactly this content. It requires nothing.

```js
// The contract between plugin.answer() and whoever runs a chat turn. ChatRequest and ChatHooks in src/types.js
// describe the shapes; the lists here are what answer() accepts.

const REQUEST_FIELDS = ["history", "summary", "contextMode", "skill", "activeNotePath", "attachmentPaths",
  "silencedPiiRules", "notePiiActions", "sessionToolPolicies"];

// Capabilities are things the caller can do for the turn. Leaving one out switches the matching feature off:
//   askUser                        the ask_user tool
//   requestToolPermission          the vault tools
//   requestExternalToolPermission  MCP and Obsidian subplugin tools
//   onSensitiveContent             sending a request that matches a privacy rule; without it the request is blocked
//   onExternalSensitiveContent     sending matching arguments to an external tool; without it the call is blocked
//   onCompaction                   automatic compaction and prompt-budget enforcement
const CAPABILITY_NAMES = ["askUser", "requestToolPermission", "requestExternalToolPermission", "onSensitiveContent",
  "onExternalSensitiveContent", "onCompaction"];

// Observers are told what happened. Their return values are ignored, and leaving one out changes nothing else.
const OBSERVER_NAMES = ["onSearch", "onLimitWarning", "onUsage", "onRequestSent", "onBeforePrivacyScan", "onReasoning",
  "onStreamContent", "onCompactionUsage", "onSensitiveContentAutoAction", "onToolPolicyDecision"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Rejects fields answer() does not know, so a callback passed in the request is reported instead of ignored.
function checkChatRequest(request) {
  if (!isPlainObject(request)) throw new Error("Chat request must be an object.");
  for (const key of Object.keys(request)) {
    if (!REQUEST_FIELDS.includes(key)) throw new Error(`Unknown chat request field: ${key}.`);
  }
}

function hookGroup(hooks, group, names) {
  const given = hooks[group] ?? {};
  if (!isPlainObject(given)) throw new Error(`Chat hooks "${group}" must be an object.`);
  const result = {};
  for (const [name, hook] of Object.entries(given)) {
    if (!names.includes(name)) throw new Error(`Unknown chat hook: ${group}.${name}.`);
    if (hook === null || hook === undefined) continue;
    if (typeof hook !== "function") throw new Error(`Chat hook ${group}.${name} must be a function.`);
    result[name] = hook;
  }
  return result;
}

// Returns { capabilities, observers } containing only the hooks that were given.
function normalizeChatHooks(hooks) {
  if (!isPlainObject(hooks)) throw new Error("Chat hooks must be an object.");
  for (const key of Object.keys(hooks)) {
    if (key !== "capabilities" && key !== "observers") throw new Error(`Unknown chat hook group: ${key}.`);
  }
  return {
    capabilities: hookGroup(hooks, "capabilities", CAPABILITY_NAMES),
    observers: hookGroup(hooks, "observers", OBSERVER_NAMES)
  };
}

module.exports = { REQUEST_FIELDS, CAPABILITY_NAMES, OBSERVER_NAMES, checkChatRequest, normalizeChatHooks };
```

A hook given as `null` or `undefined` is dropped, which is how the chat queue
says "tools are off for this message".

Check: `npm run lint` prints no errors.

## Step 2: replace the `AnswerOptions` typedef

In `src/types.js`, delete the whole `AnswerOptions` typedef block (from
`/**` above `@typedef {object} AnswerOptions` to its closing `*/`) and put
these four blocks in its place:

```js
/**
 * What plugin.answer() sends: the conversation so far, the context to attach, and this chat's standing decisions.
 * @typedef {object} ChatRequest
 * @property {{role: string, content: string}[]} [history]
 * @property {string} [summary]
 * @property {"none"|"active"|"retrieval"|"both"} [contextMode] Defaults to "retrieval" when the useRetrieval setting is on, otherwise "none".
 * @property {Skill|null} [skill]
 * @property {string|null} [activeNotePath]  undefined means the active file.
 * @property {string[]} [attachmentPaths]
 * @property {Map<string, Set<string>>} [silencedPiiRules] Note path to the rule ids the privacy scan skips for that note.
 * @property {Map<string, Map<string, "allow"|"redact"|"block">>} [notePiiActions] Note path to this chat's default action per rule id.
 * @property {Map<string, "ask"|"allow"|"deny">} [sessionToolPolicies] Built-in tool name to this chat's policy override.
 */

/**
 * Things the caller can do for a chat turn. Leaving one out switches the matching feature off.
 * @typedef {object} ChatCapabilities
 * @property {(question: {question: string, type: "text"|"single"|"multiple"|"boolean", options: string[]}) => Promise<string|boolean|string[]>} [askUser] Without it the ask_user tool is not offered.
 * @property {(request: {toolName: string, args: object|string}) => Promise<boolean>} [requestToolPermission] Decides a built-in tool call whose policy is Ask. Without it no vault tools are offered.
 * @property {(request: {toolName: string, provider: string, destination: string, args: object, source?: string}) => Promise<boolean>} [requestExternalToolPermission] One-time MCP or trusted subplugin call decision. JSON args over 8192 UTF-8 bytes are denied. Without it no external tools are offered.
 * @property {(rules: object[]) => Promise<boolean|{action: "redact"}>} [onSensitiveContent] Asked when an outgoing request matches privacy rules. Without it such a request is blocked.
 * @property {(rules: object[], destination: string) => Promise<boolean>} [onExternalSensitiveContent] Separate one-time approval for the external recipient. Without it a matching external tool call is blocked.
 * @property {(context: {history: object[], summary: string}) => Promise<void>|void} [onCompaction] Receives the compacted conversation to keep. Giving it turns on automatic compaction and prompt-budget enforcement.
 */

/**
 * Notifications about a chat turn. Return values are ignored; leaving one out changes nothing else.
 * @typedef {object} ChatObservers
 * @property {(activity: string) => void} [onSearch] Receives a display-ready line such as "Searching vault: budget".
 * @property {(message: string) => Promise<void>|void} [onLimitWarning]
 * @property {(usage: {promptTokens: number|null, completionTokens: number|null, totalTokens: number|null, cost: number|null, contextEstimate: number, contextLimit: number|null}) => Promise<void>|void} [onUsage] Called after each chat request.
 * @property {(request: {url: string, providerOrigin: string, model: string, messages: object[], toolNames: string[], unredactedPaths: string[], redactedPaths: string[]}) => Promise<void>|void} [onRequestSent] Called just before each chat request is sent.
 * @property {() => Promise<void>|void} [onBeforePrivacyScan] Called before each privacy scan of the outgoing conversation.
 * @property {(text: string, info: {streaming: boolean}) => void} [onReasoning]
 * @property {(text: string) => void} [onStreamContent]
 * @property {(usage: object) => Promise<void>|void} [onCompactionUsage] Like onUsage, for the summary requests made by automatic compaction.
 * @property {(event: {action: "block"|"redact", entries: {action: string, path: string, ruleId: string, ruleName: string}[]}) => Promise<void>|void} [onSensitiveContentAutoAction] A note's default action was applied without asking.
 * @property {(decision: {toolName: string, policy: string, allowed: boolean, scope?: string, args?: object|string}) => Promise<void>|void} [onToolPolicyDecision]
 */

/**
 * How a chat turn reaches whoever runs it. src/chat/chat-hooks.js lists the accepted names.
 * @typedef {object} ChatHooks
 * @property {ChatCapabilities} [capabilities]
 * @property {ChatObservers} [observers]
 */
```

In `docs/development.md`, the sentence that ends "…JSDoc typedefs for chunks,
stores, jobs and `answer()` options." becomes "…JSDoc typedefs for chunks,
stores, jobs and the `answer()` request and hooks."

Check: `grep -rn "AnswerOptions" src docs --exclude=refactor-plan.md --exclude=change_answer_signature.md`
shows one remaining hit, the JSDoc line above `answer()` in `src/main.js`.
Step 3 removes it.

## Step 3: change `answer()` in `src/main.js`

Four edits. After this step the tests fail in the ways listed at the end of
the step; that is expected until steps 4 and 5 are done.

**3a.** Add the import next to the other `./chat/…` requires at the top:

```js
const { checkChatRequest, normalizeChatHooks } = require("./chat/chat-hooks");
```

**3b.** Replace the JSDoc line and the whole parameter list. Find:

```js
  /** @param {import("./types").AnswerOptions} options */
  async answer(question, {
    history = [], summary = "", contextMode = this.settings.useRetrieval ? "retrieval" : "none", skill = null,
    activeNotePath = undefined, attachmentPaths = [], onSearch = null, askUser = null, requestToolPermission = null,
    onLimitWarning = null, onUsage = null, onRequestSent = null, onBeforePrivacyScan = null,
    onReasoning = null, onStreamContent = null, onCompaction = null, onCompactionUsage = null,
    onSensitiveContent = null, onSensitiveContentAutoAction = null, onToolPolicyDecision = null,
    silencedPiiRules = null, notePiiActions = null, sessionToolPolicies = null,
    requestExternalToolPermission = null, onExternalSensitiveContent = null
  } = {}) {
```

Replace with:

```js
  /**
   * Answers one question. `request` says what to send; `hooks` is how the turn reaches whoever runs it.
   * @param {string} question
   * @param {import("./types").ChatRequest} [request]
   * @param {import("./types").ChatHooks} [hooks]
   * @returns {Promise<string>}
   */
  async answer(question, request = {}, hooks = {}) {
    checkChatRequest(request);
    const { history = [], summary = "", contextMode = this.settings.useRetrieval ? "retrieval" : "none", skill = null,
      activeNotePath = undefined, attachmentPaths = [],
      silencedPiiRules = null, notePiiActions = null, sessionToolPolicies = null } = request;
    const { capabilities, observers } = normalizeChatHooks(hooks);
    // answer() itself uses the hooks named here; everything in the two rest objects goes to the chat loop as given.
    const { onCompaction = null, ...loopCapabilities } = capabilities;
    const { onSearch = null, onCompactionUsage = null, ...loopObservers } = observers;
    const { requestToolPermission = null, requestExternalToolPermission = null, onSensitiveContent = null } = loopCapabilities;
    const { onLimitWarning = null } = loopObservers;
```

**3c.** In the `const options = { … }` object, leave the `...vaultTools({ … })`
entry and the last three entries (`silencedPiiRules`, `notePiiActions`,
`sessionToolPolicies`) exactly as they are. Replace the entries between them.
Find:

```js
      ...(askUser && { askUser }),
      ...(requestToolPermission && { requestToolPermission }),
      ...(onToolPolicyDecision && { onToolPolicyDecision }),
      ...(onSensitiveContent && { onSensitiveContent }),
      ...(onSensitiveContentAutoAction && { onSensitiveContentAutoAction }),
      ...(requestExternalToolPermission && { requestExternalToolPermission,
        externalTools: [
          ...mcpChatTools(this.settings, this.mcpConnections, this.localMcpServer?.state().url),
          ...this.subpluginToolEntries()
        ] }),
      ...(onExternalSensitiveContent && { onExternalSensitiveContent }),
```

Replace with:

```js
      ...(requestExternalToolPermission && {
        externalTools: [
          ...mcpChatTools(this.settings, this.mcpConnections, this.localMcpServer?.state().url),
          ...this.subpluginToolEntries()
        ] }),
      ...loopCapabilities,
      ...loopObservers,
```

**3d.** Replace the final `return`. Find:

```js
    return models.chat(buildMessages(compacted.history, compacted.summary), {
      ...options,
      onLimitWarning,
      onUsage,
      onRequestSent,
      onBeforePrivacyScan,
      onReasoning,
      onStreamContent,
      enforceBudget: !!onCompaction
    });
```

Replace with:

```js
    return models.chat(buildMessages(compacted.history, compacted.summary), { ...options, enforceBudget: !!onCompaction });
```

Everything else in `answer()` stays as it is, including the
`compactConversation(...)` call: the names it uses (`onCompactionUsage`,
`onLimitWarning`, `onSensitiveContent`, `onCompaction`) are still defined by
the new lines in 3b.

Why this is equivalent: before, `answer()` forwarded each non-empty callback by
name. Now the same callbacks arrive in `loopCapabilities` and `loopObservers`
(with `null` ones already dropped by `normalizeChatHooks`) and are spread in.
The three callbacks the chat loop does not use (`onCompaction`, `onSearch`,
`onCompactionUsage`) are taken out first, as before.

Check: `npm run lint` prints no errors. `npm test` now fails, and every failure
that is not already in your baseline should be one of these two kinds:

- `Unknown chat request field: <name>.` from a test that still passes
  callbacks in the second argument;
- a `TypeError` in `test/chat/chat-queue.test.js` where a test reads a
  callback from the second argument of its `answer` stub.

If you see any other kind of failure, stop and report.

## Step 4: change the call in `src/chat/queue-runner.js`

Find the statement that starts
`const answer = await session.plugin.answer(job.question, {` and ends with
`});` just before the line `result = { answer, history: compacted.history, …`.
Replace the whole statement with the one below. Every callback body is the one
that is there now; only its position changes. If any body in your file differs
from the one shown here, keep the body from your file.

```js
          const answer = await session.plugin.answer(job.question, {
            history: session.history,
            summary: session.summary,
            contextMode: job.contextMode,
            skill: job.skill,
            activeNotePath: job.activeNotePath,
            attachmentPaths: job.attachments || [],
            silencedPiiRules: session.silencedPiiRules,
            notePiiActions: session.notePiiActions,
            sessionToolPolicies: session.sessionToolPolicies
          }, {
            capabilities: {
              askUser: tools ? question => session.askQuestion(question, interactions) : null,
              requestToolPermission: tools ? query => session.requestToolPermission(query) : null,
              requestExternalToolPermission: tools ? request => session.requestExternalToolPermission(request) : null,
              onSensitiveContent: rules => session.requestSensitiveContentPermission(rules),
              onExternalSensitiveContent: (rules, destination) =>
                session.requestSensitiveContentPermission(rules, destination ?? "the external tool destination"),
              onCompaction: context => { compacted = context; wasCompacted = true; }
            },
            observers: {
              onSearch: tools ? activity => { session.toolActivity = activity; session.emit(); } : null,
              onLimitWarning: message => session.reportLimitWarning(message),
              onUsage: usage => session.reportUsage(usage),
              onRequestSent: request => {
                sentRequests.push(request);
                session.recordUnredactedDisclosure(request.unredactedPaths, request.providerOrigin);
                session.streamingContent = "";
                if (turnReasoning && lastReasoningStreamed) {
                  turnReasoning += "\n\n";
                  session.streamingReasoning = turnReasoning;
                }
              },
              onBeforePrivacyScan: () => session.pruneStaleNoteDefaults(),
              onReasoning: (chunk, { streaming } = {}) => {
                if (!streaming && turnReasoning) turnReasoning += "\n\n";
                turnReasoning += chunk;
                lastReasoningStreamed = !!streaming;
                session.streamingReasoning = turnReasoning;
                session.emit();
              },
              onStreamContent: chunk => {
                session.streamingContent += chunk;
                session.emit();
              },
              onCompactionUsage: usage => session.reportUsage(usage, false),
              onSensitiveContentAutoAction: event => session.reportSensitiveContentAutoAction(event),
              onToolPolicyDecision: decision => session.reportToolPolicyDecision(decision)
            }
          });
```

Keep the `tools ? … : null` forms. A test checks that these callbacks are
`null` when tools are off.

Check: `npm run lint` prints no errors.

## Step 5: update the tests

Use this table for every call and every stub. It is the same split as in
`src/chat/chat-hooks.js`.

| Name | Where it goes |
|---|---|
| `history`, `summary`, `contextMode`, `skill`, `activeNotePath`, `attachmentPaths`, `silencedPiiRules`, `notePiiActions`, `sessionToolPolicies` | stays in the second argument |
| `askUser`, `requestToolPermission`, `requestExternalToolPermission`, `onSensitiveContent`, `onExternalSensitiveContent`, `onCompaction` | third argument, inside `capabilities` |
| `onSearch`, `onLimitWarning`, `onUsage`, `onRequestSent`, `onBeforePrivacyScan`, `onReasoning`, `onStreamContent`, `onCompactionUsage`, `onSensitiveContentAutoAction`, `onToolPolicyDecision` | third argument, inside `observers` |

### 5a. `test/chat/chat-context.test.js`: calls to `plugin.answer`

When this plan was written, eleven of the nineteen calls passed callbacks. Move the callbacks; change
nothing else in each call. The other eight calls pass only request fields and
stay as they are.

| Test | Call starts with | Callbacks to move |
|---|---|---|
| attachment reads require approval and are restricted to attached note paths | `answer("Use the note"` | `requestToolPermission` |
| privacy scanning applies to active notes, retrieved excerpts and file reads | `answer("SECRET"` | `onSensitiveContent` |
| same test | `answer("read it"` | `requestToolPermission`, `onSensitiveContent` |
| extracted image text is checked for PII before it is sent to chat | `answer("read it"` | `requestToolPermission`, `onSensitiveContent` |
| approved local vault tools return filename, text search and bounded file-read results | `answer("find and read a note"` | `requestToolPermission`, `onSearch` |
| vault file reads require approval and reject archived notes | `answer("read it"` (twice) | `requestToolPermission` |
| combined context sends the active note first and allows follow-up vault searches | `answer("initial"` | `requestToolPermission`, `onSearch` |
| denied follow-up searches do not query the vault and report denial to the model | `answer("initial"` | `requestToolPermission` |
| embeddings search is unavailable when vault context is disabled but local read tools remain available | `answer("question"` | `askUser`, `requestToolPermission`, `onSearch` |
| in-flight chat turn snapshots settings so concurrent model changes do not affect it | `answer("question"` | `requestToolPermission` |

Two worked examples:

```js
// before
plugin.answer("SECRET", { contextMode: "both", activeNotePath: "one.md",
  silencedPiiRules, onSensitiveContent })
// after
plugin.answer("SECRET", { contextMode: "both", activeNotePath: "one.md",
  silencedPiiRules }, { capabilities: { onSensitiveContent } })

// before
plugin.answer("find and read a note", {
  contextMode: "none", onSearch: query => activity.push(query),
  requestToolPermission: async request => { permissions.push(request); return true; } })
// after
plugin.answer("find and read a note", { contextMode: "none" }, {
  capabilities: { requestToolPermission: async request => { permissions.push(request); return true; } },
  observers: { onSearch: query => activity.push(query) } })
```

### 5b. `test/chat/chat-queue.test.js`: stubs of `answer`

In this file `setup(fn)` installs `fn` as `plugin.answer`. The stubs receive
`(question, request, hooks)` now. Places that read request fields from the
second argument (`args[1].history`, `calls[0][1].activeNotePath`,
`calls[0].options.skill`, and so on) stay as they are. Change only these:

| Find | Replace with |
|---|---|
| `args[1].onCompactionUsage(` | `args[2].observers.onCompactionUsage(` |
| `args[1].onCompaction(` | `args[2].capabilities.onCompaction(` |
| `args[1].askUser(` (two places) | `args[2].capabilities.askUser(` |
| `args[1].onUsage(` | `args[2].observers.onUsage(` |
| `argumentsReceived[1].onSearch` | `argumentsReceived[2].observers.onSearch` |
| `argumentsReceived[1].askUser` | `argumentsReceived[2].capabilities.askUser` |
| `argumentsReceived[1].requestExternalToolPermission` | `argumentsReceived[2].capabilities.requestExternalToolPermission` |
| `argumentsReceived[1].onExternalSensitiveContent` | `argumentsReceived[2].capabilities.onExternalSensitiveContent` |

Two stubs are written as `setup(async (_, options) => {`. Change each to
`setup(async (_question, _request, hooks) => {` and, inside that stub only:

| Find | Replace with |
|---|---|
| `options.onSensitiveContent(` | `hooks.capabilities.onSensitiveContent(` |
| `options.onRequestSent(` | `hooks.observers.onRequestSent(` |
| `options.requestExternalToolPermission(` | `hooks.capabilities.requestExternalToolPermission(` |
| `options.onExternalSensitiveContent(` (two places) | `hooks.capabilities.onExternalSensitiveContent(` |

Do **not** change the test "manual compaction passes privacy approval to each
summary request". Its `options.onSensitiveContent` belongs to a stub of
`models.chat`, whose options are not part of this change.

### 5c. One new test

Add at the end of `test/chat/chat-context.test.js`:

```js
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
```

(`onSerach` is misspelt on purpose.)

## Step 6: final check and commit

- `npm run lint` prints no errors.
- `npm test` reports exactly one more test than the baseline you recorded, 2
  skipped, and the same failures as the baseline (normally none):

  ```bash
  npm test 2>&1 | tee /tmp/answer-after.log | grep -E "^# (tests|fail|skipped)"
  grep "^not ok" /tmp/answer-after.log | sed 's/^not ok [0-9]* - //' | sort | diff /tmp/answer-baseline-failures.txt - && echo "same failures as baseline"
  ```
- `grep -rn "AnswerOptions" src test docs --exclude=refactor-plan.md --exclude=change_answer_signature.md`
  prints nothing.
- `grep -rn "\.answer(" src` shows two calls: the one in
  `src/chat/queue-runner.js` changed in step 4, and `runSkill` in
  `src/main.js`, unchanged.

Commit the files you touched by path:

```bash
git add src/chat/chat-hooks.js src/types.js src/main.js src/chat/queue-runner.js \
  test/chat/chat-context.test.js test/chat/chat-queue.test.js docs/development.md
git commit -m "refactor: answer takes a request and grouped hooks"
```

In `docs/refactor-plan.md`, Phase D item 3 can then be marked as done.

---

## Not part of this change

These were considered and left out. Each would be its own piece of work.

1. **Grouped options for `ModelClient.chat` and `runChat`.** The chat loop
   still takes one flat object and unpacks sixteen names. Changing it touches
   about sixty test calls for little gain, because `answer()` no longer does
   any name-by-name forwarding.
2. **Building the hooks outside `processQueue`.** The hooks object in
   `queue-runner.js` could move to its own function. Its callbacks update
   local variables of `processQueue` (`turnReasoning`, `compacted`, and
   others), so that means turning those variables into fields of a per-turn
   object, which is a rewrite, not a move.
3. **Renaming `onSensitiveContent` and `onExternalSensitiveContent`.** They
   return a decision, so `approve…` names would suit them better than `on…`.
   The names are also used by `ModelClient.chat`, the privacy gate, manual
   compaction, the settings connection test and wiki generation.
4. **An explicit switch for automatic compaction.** Compaction is on exactly
   when `onCompaction` is given. That is documented now, and it is deliberate:
   a caller that cannot store the compacted conversation would pay for the
   same summary again on every turn.
