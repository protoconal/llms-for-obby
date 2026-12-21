# Refactor plan: duplication and legibility

This plan turns the code review of 21 December 2026 into small tasks. It is
written so that each task can be done by someone who has not read the whole
codebase. Do the tasks in the order given; each one is a single commit.

Written against commit `dbcc267`. Line numbers are deliberately omitted because
several files were being edited at the time; find code by the function, class
and string names given here.

## Progress

Tick a box in the same commit that completes the task.

Phase 0, restore the baseline
- [x] 0.1 Lint passes under ESLint 10
- [x] 0.2 Tests can load the plugin bundle built with Svelte 5.61
- [x] 0.3 Four tests match the features they check

Phase A, bug fixes
- [x] A1 MCP schema sanitizer keeps parameters named `title`, `description`, …
- [x] A2 Tool-activity line is not prefixed twice
- [x] A3 Usage tooltip shows a separator instead of a literal `<br>`
- [x] A4 Streaming request errors are redacted
- [x] A5 Ollama `thinking` counts as reasoning in the max-tokens error
- [x] A6 Remove the no-op branch in `pruneStaleNoteDefaults`

Phase B, shared helpers
- [x] B1 One `freezeJson`
- [x] B2 One home for policy values and limits
- [x] B3 Context-mode helpers
- [x] B4 Plugin data paths
- [x] B5 `SnapshotFile` for the two alternating-snapshot stores
- [x] B6 Settings helpers (save with rollback, model selection, toggles)
- [x] B7 One renderer for privacy matches
- [x] B8 Base class for the three chat views
- [x] B9 Unique vault paths and "create and open note"
- [x] B10 Small helpers in `http.js`, `chat-session.js`, `queue-runner.js`

Phase C, structural changes
- [x] C1 `NotePrivacyDefaults` class
- [x] C2 Move display and summary code out of `chat-session.js`
- [x] C3 Tool definitions in one dependency-free module
- [x] C4 Split `tool-policy.js`
- [x] C5 Break up `runChat`
- [x] C6 Move the MCP and Privacy settings tabs into their own modules
- [x] C7 Shared `Drawer.svelte`
- [x] C8 Rename the "search permission" names

Phase D lists changes that need the owner's decision. Do not start them.

## Ground rules

These apply to every task.

1. **Phase A changes behaviour; phases B and C must not.** In B and C, no
   user-visible text, error message, log line, setting key, file format or
   model-facing tool name or schema may change unless the task says so. Tests
   assert on many error messages, so copy strings exactly.
2. **Move code, do not rewrite it.** When a task says "move", cut and paste the
   body and change only what is needed to make it compile (parameter names,
   `this.` prefixes). Do not simplify boolean conditions, reorder statements or
   reorder `await`s while moving.
3. **One task, one commit.** Stage files by explicit path. Never use
   `git add -A` or `git add .`.
4. **Do not edit tests** except where a task names the test file and the edit.
   If an unrelated test fails, undo your change and work out why.
5. **No new dependencies and no new tooling.**
6. **Style:** CommonJS `require` in `.js` files, `import` in `.svelte` files,
   two-space indent, double quotes, semicolons. Match the surrounding code.
   Comment only where the code is not self-explanatory; describe what the code
   does, not that it was moved.
7. **Lint rules to remember:** an empty `catch` block must contain a comment.
   A `catch (error)` block that throws a *new* error must pass the caught one
   on, `new Error(message, { cause: error })`. Rethrowing the same error
   (`throw error;`) is fine. See task 0.1 for the two accepted exceptions.
8. **Keep these modules free of `obsidian`.** Tests load them without the
   Obsidian mock, so they must not `require("obsidian")` directly or through
   another module:
   everything in `src/policy/`, `src/mcp/chat-tools.js`,
   `src/mcp/connections.js`, `src/mcp/http-client.js`, `src/mcp/schema.js`,
   `src/mcp/server.js`, `src/tools/registry.js`, `src/tools/subplugin-registry.js`,
   `src/tools/vault-tools.js`, `src/vault/file-text.js`, `src/vault/list-files.js`,
   `src/vault/search.js`, `src/retrieval/sqliteserver.js`.
   Note that `src/models/http.js` requires `obsidian`, and so does everything
   that requires it, including `src/models/limits.js` and `src/tools/tools.js`.
9. **Avoid circular requires.** Existing chain to keep in mind:
   `policy/tool-policy` → `policy/privacy-targets` → `mcp/chat-tools`. Nothing
   under `src/mcp/` may require `policy/tool-policy` or the modules split from it.

### Stop and report instead of guessing when

- the baseline in "Setup" does not match what is recorded there;
- a task's "find" text is not in the file (the file changed since this plan);
- a test fails and the cause is not a stale import or renamed symbol;
- a step would change a user-visible string, a stored file format or a tool schema;
- a task needs the UI checked and you cannot see the UI.

## Setup

Other people commit to `main` in the primary checkout while this work is going
on. Before starting, ask the owner to confirm that in-progress work on
`src/chat/chat-session.js`, `src/chat/ChatPanel.svelte`,
`src/chat/NoteDefaultsPanel.svelte`, `src/chat/ToolActionsPanel.svelte`,
`src/chat/SkillsPanel.svelte` and `src/vault/skills.js` has been committed.
Phases B and C rewrite parts of those files, and uncommitted edits to them
would conflict.

Then use a separate worktree and branch so the two streams of work do not collide:

```bash
git worktree add ../llms-refactor -b refactor/cleanup main
cd ../llms-refactor
npm ci
```

If the worktree already exists, use it. Always run `npm ci` in the checkout
you work in: the tools must match `package-lock.json`. A checkout whose
`node_modules` predates the ESLint 10 and Svelte 5.61 updates reports a
different, misleading baseline.

Baseline at commit `dbcc267`, with dependencies installed by `npm ci`:

- `npm run lint` reports 13 errors, all from the rule `preserve-caught-error`.
- `npm test` builds, then fails: ten test files cannot load the built plugin
  (`ReferenceError: window is not defined`), and two tests in
  `test/integration/release.test.js` fail.

Phase 0 repairs this. After Phase 0, and after every later task:

- `npm run lint` prints no errors;
- `npm test` reports 245 tests plus any tests added by later tasks, 0 failed,
  2 skipped (the two live OpenRouter tests, skipped without an API key).

If the baseline you see before Phase 0 is different from the one above, or if
Phase 0 does not produce the result above, stop and report.

One test is timing-sensitive: "discovery timeout covers all pages rather than
restarting for each page" in `test/mcp/http-client.test.js` failed in about one
run in three while this plan was being checked. If it is the only failure,
run `npm test` again; treat it as a real failure only if it fails twice in a row.

### Checking a task

- Full check, required before every commit: `npm run lint && npm test`.
- Quick check while working: `npm run build && node --test test/<folder>/<file>.test.js`.
  Always rebuild first: seven test files load the built `main.js`, not `src/`.
- ESLint does not read `.svelte` files. For Svelte changes the build is the
  only automatic check; read its output and fix any new warning.
- Tasks marked **UI check** also need `npm run test:e2e` and a look at the
  running plugin (`npm run obsidian:e2e -- --visible`, then
  `http://localhost:6080/vnc.html`).

Commit messages follow the existing style: `fix: …` or `test: …` in phase 0,
`fix: …` in phase A, `refactor: …` in phases B and C.

---

## Phase 0: restore the baseline

These three tasks change no plugin behaviour. They make `npm run lint` and
`npm test` usable as the safety net for everything after them. Until 0.3 is
done the full check cannot pass, so for these three tasks use the check stated
at the end of each task.

### 0.1 Lint passes under ESLint 10

ESLint 10 added `preserve-caught-error` to its recommended rules: when a
`catch` block throws a new error, the caught error must be attached as
`cause`. Thirteen places break it. Fix each in one of three ways.

**(a) The new error already quotes the caught error's message: add the cause.**
Change `new Error(MESSAGE)` to `new Error(MESSAGE, { cause: error })`. Find
each by its message text:

| File | Message starts with |
|---|---|
| `scripts/obsidian-e2e.mjs` | `Browser desktop did not become ready:` |
| `scripts/obsidian-e2e.mjs` | `Obsidian debugging endpoint did not become ready:` |
| `src/chat/chat-session-manager.js` | `Chat removed from the list, but some snapshots could not be deleted:` |
| `src/mcp/schema.js` | `Invalid MCP input schema: ${error.message}` |
| `src/policy/tool-policy.js` | `Privacy rule "${name}" has an invalid RE2 pattern:` |
| `src/policy/tool-policy.js` | `Could not parse privacy rules JSON:` |
| `src/retrieval/sqlitestore.js` | `SQLite operation failed:` |

One more in `src/retrieval/sqlitestore.js`, message `sqlite-vec extension
unavailable:`. It sits in an inner `catch (_)` but reports the outer error,
`first`. Change that inner `catch (_) {` to `catch {` and add
`{ cause: first }` to the `new Error(...)`.

**(b) The new error deliberately says nothing about the caught one: drop the
binding.** These four catch a `JSON.parse` failure. Its message quotes the text
being parsed, which here is chat history, tool arguments or database rows, so
it must not travel with the new error. Change `catch (_) {` to `catch {` and
nothing else:

| File | Message |
|---|---|
| `src/chat/chat-queue-store.js` | `Chat queue snapshot ${path} is unreadable. Restore it before continuing.` |
| `src/chat/chat-session-manager.js` | `Chat session list ${path} is unreadable. Restore it before continuing.` |
| `src/retrieval/sqlitestore.js` | `SQLite returned invalid JSON.` |
| `src/tools/tools.js` | `Chat endpoint requested a tool with invalid JSON arguments.` |

**(c) One explicit exception.** In `src/models/http.js`, `streamChatRequest`,
the `catch (error)` around `fetch` throws `Request could not complete: …`. Put
this line directly above that `throw`:

```js
// eslint-disable-next-line preserve-caught-error -- like jsonRequest, pass on only the message, not the original error object
```

Do not add `cause` there. Task A4 makes that message redacted text, and the
original error object would carry the unredacted text alongside it.

Check: `npm run lint` prints no errors. No test changes. (`npm test` still
fails at this point; task 0.2 deals with that.)

### 0.2 Tests can load the plugin bundle built with Svelte 5.61

Since Svelte 5.61, compiled components read `window`, `document` and a few DOM
prototypes as soon as they are loaded, not when they are first mounted.
Obsidian provides those; plain Node does not, so every test that loads the
built `main.js` fails with `ReferenceError: window is not defined`.

In `test-support/obsidian-mock.js`, add this function above the comment that
starts ``// Loads `modulePath` ``:

```js
// Svelte's client runtime reads a few DOM globals as soon as the plugin bundle is loaded. Obsidian provides them;
// plain Node does not, so tests supply the minimum the runtime touches while loading.
function provideDomGlobals() {
  if (typeof globalThis.window !== "undefined") return;
  class Node {
    get firstChild() { return null; }
    get nextSibling() { return null; }
  }
  class Element extends Node {}
  class Text extends Node {}
  Object.assign(globalThis, { window: globalThis, document: {}, Node, Element, Text });
}
```

and call it as the first statement of `requireWithMocks`:

```js
function requireWithMocks(modulePath, replacements) {
  provideDomGlobals();
  const original = Module._load;
```

Do not change `esbuild.config.mjs` or the Svelte version; the bundle is
correct for Obsidian.

Check: `npm test` now runs 245 tests with four failures, the ones fixed in 0.3.

### 0.3 Four tests match the features they check

Four tests still expect behaviour from before recent feature commits. The
features are intended; only the expectations are out of date. Change only
these lines:

1. `test/chat/chat-context.test.js`, test "plugin bootstraps commands and chat
   session can send and clear a message": in the expected command list, add
   `"open-skills"` between `"open-chat-sessions"` and `"open-index-jobs"`.
2. `test/models/models-api.test.js`, test "connection tests use sample input,
   report dimensions and restore buttons on failure":
   `assert.equal(body.options.num_predict, 16);` becomes
   `assert.equal(body.options.num_predict, 256);` (the default of the
   "Test connection max tokens" setting).
3. `test/integration/release.test.js`, test "release workflow creates missing
   releases and uploads assets": the workflow now asks GitHub for the notes
   and passes them as a file. Replace the expected `create` call

   ```js
   ["release", "create", "v1.0.0", "--repo", "owner/repo", "--generate-notes"],
   ```

   with these two calls:

   ```js
   ["api", "-X", "POST", "repos/owner/repo/releases/generate-notes", "-f", "tag_name=v1.0.0", "--jq", ".body"],
   ["release", "create", "v1.0.0", "--repo", "owner/repo", "--notes-file", "release-notes.md"],
   ```

4. Same file, test "release workflow propagates create and upload failures":
   `["view", "create"]` becomes `["view", "-X", "create"]` (the notes request
   now comes between the two; its second argument is `-X`). Leave the
   `["view", "upload"]` assertion below it alone.

Check: `npm run lint` clean; `npm test` reports 245 tests, 0 failed, 2 skipped.

---

## Phase A: bug fixes

### A1 MCP schema sanitizer keeps parameters named `title`, `description`, …

**Problem.** `sanitizeMcpInputSchema` in `src/mcp/chat-tools.js` deletes the
keys `title`, `description`, `examples` and `default` from every object in the
schema. `properties` is a map from parameter name to schema, so a parameter
called `title` is deleted while `required` still lists it.

**Change.** Replace the whole function with:

```js
const ANNOTATION_KEYS = ["title", "description", "examples", "default"];

// Server-written annotations are untrusted text, so they are removed from every schema object.
// `properties` maps parameter names to schemas: its keys are names and must be kept.
function stripAnnotations(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return;
  for (const key of ANNOTATION_KEYS) delete schema[key];
  if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
    for (const child of Object.values(schema.properties)) stripAnnotations(child);
  }
  stripAnnotations(schema.items);
  stripAnnotations(schema.additionalProperties);
}

function sanitizeMcpInputSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return schema;
  const copy = JSON.parse(JSON.stringify(schema));
  stripAnnotations(copy);
  return copy;
}
```

`properties`, `items` and `additionalProperties` are the only places a nested
schema can appear in the subset accepted by `src/mcp/schema.js`.

**Test.** In `test/mcp/chat-tools.test.js`, give the `setup` helper an optional
third parameter `tools = [tool]` and use it in `listTools`. Add one test with a
tool whose `inputSchema.properties` are `title`, `description`, `default` and
`examples` (the last one `{ type: "array", items: { type: "string", title: "t" } }`),
each with its own `description`, and `required: ["title"]`. Enable that tool in
`toolSettings`. Assert that:

- `Object.keys(parameters.properties)` equals those four names;
- `parameters.properties.title.description` is `undefined`;
- `parameters.properties.examples.items.title` is `undefined`.

The two existing assertions about stripped descriptions must still pass.

### A2 Tool-activity line is not prefixed twice

**Problem.** `src/tools/vault-tools.js` passes complete lines such as
`Searching filenames: budget` to `onSearch`, except `searchVault`, which passes
the bare query. `src/chat/queue-runner.js` then prefixes every line with
`Searching vault: `, giving `Searching vault: Searching filenames: budget`.

**Change.**

- `src/tools/vault-tools.js`, `searchVault`: `if (onSearch) onSearch(query);`
  becomes ``if (onSearch) onSearch(`Searching vault: ${query}`);``.
- `src/chat/queue-runner.js`: the `onSearch` callback becomes
  `activity => { session.toolActivity = activity; session.emit(); }`.
- `src/types.js`: change the `onSearch` typedef to
  `{(activity: string) => void} [onSearch] Receives a display-ready line such as "Searching vault: budget".`

**Test.** In `test/chat/chat-context.test.js`, the test "combined context sends
the active note first and allows follow-up vault searches" asserts
`activity` equals `["follow-up"]`. Change the expected value to
`["Searching vault: follow-up"]`. No other test should need changing.

### A3 Usage tooltip shows a separator instead of a literal `<br>`

In `src/chat/ChatPanel.svelte`, function `contextLabel`, the first `return`
contains `` ` <br> ${usage.contextLimit} published token limit` ``. Svelte
escapes text, so the tag is shown as text. Replace ` <br> ` with ` · ` so it
matches the second `return` in the same function. Do not touch the `<br>` that
is written directly in the template near "Includes chat and compaction
requests only"; that one is real markup.

No test (Svelte components are not unit-tested). Run the build.

### A4 Streaming request errors are redacted

**Problem.** In `src/models/http.js`, `jsonRequest` removes the API key and the
prompt text from error messages. `streamChatRequest` does not, so a provider
that echoes the request in an error body leaks it into the chat transcript.

**Change.** All in `src/models/http.js`:

1. Move the two closures `sensitiveValues` and `sanitize` out of `jsonRequest`
   to module level as `sensitiveValues(key, body)` and
   `redactError(value, key, body)`. Keep their bodies as they are; they now take
   `key` and `body` as parameters instead of closing over them. Inside
   `jsonRequest`, `fail` calls `redactError(message, key, body)`.
2. Add two more module-level helpers and use them in both `jsonRequest` and
   `streamChatRequest`, replacing the duplicated lines:

   ```js
   const { LOOPBACK_HOSTS } = require("../constants");

   function requestContext(method, target, body) {
     return `${method} ${target.origin}${target.pathname}${body && body.model ? ` (model: ${body.model})` : ""}`;
   }

   function requestHeaders(target, key) {
     const headers = { "Content-Type": "application/json" };
     if (key) {
       if (target.protocol !== "https:" && !LOOPBACK_HOSTS.includes(target.hostname)) {
         throw new Error("Refusing to send an API key over plain HTTP to a non-local host. Use HTTPS.");
       }
       headers.Authorization = "Bearer " + key;
     }
     return headers;
   }
   ```

   `target` is the `new URL(url)` both functions already create.
3. In `streamChatRequest`:
   - the `catch` around `fetch` throws
     ``new Error(redactError(`Request could not complete: ${context}. ${error.message}`, key, body))``;
     keep the `eslint-disable-next-line` comment from task 0.1 directly above it;
   - the error-body line becomes
     `detail = redactError(await response.text(), key, body).slice(0, 500);`.
     Redact first and truncate second, so a secret cut in half by the
     truncation cannot survive.

**Test.** In `test/tools/tool-calling.test.js`, add a test next to the existing
streaming test. Set `global.fetch` (restore it with `t.after`, as that test
does) to return
`{ ok: false, status: 401, text: async () => 'bad key sk-test-secret for "my private note text"' }`.
Call `new ModelClient({ ...settings, chatKey: "sk-test-secret", streamChatResponses: true }).chat([{ role: "user", content: "my private note text" }])`
and assert it rejects with an error whose message matches `/HTTP 401/`,
contains `[redacted]`, and contains neither `sk-test-secret` nor
`my private note text`.

### A5 Ollama `thinking` counts as reasoning in the max-tokens error

**Problem.** In `runChat` (`src/chat/chat-loop.js`), `hasReasoning` checks
`message.reasoning` and `message.reasoning_content` but not Ollama's
`message.thinking`, so an Ollama model that runs out of tokens while thinking
gets the wrong advice.

**Change.** Add at module level:

```js
// Providers report reasoning under different names; returns the first non-empty one, trimmed.
function reasoningText(message) {
  for (const key of ["reasoning", "reasoning_content", "thinking"]) {
    if (typeof message?.[key] === "string" && message[key].trim()) return message[key].trim();
  }
  return "";
}
```

Use it for `nonStreamReasoning` (`const nonStreamReasoning = reasoningText(message);`)
and for `hasReasoning` (`const hasReasoning = !!reasoningText(message);`).

**Test.** In `test/tools/tool-calling.test.js`, extend "chat reports max_tokens
exhaustion while reasoning…" with an Ollama case:
`respond = () => ({ status: 200, json: { done_reason: "length", message: { role: "assistant", content: "", thinking: "Thinking..." } } })`,
client settings `{ ...settings, chatProvider: "ollama", chatUrl: "http://127.0.0.1:11434" }`,
expect rejection matching `/hit the max tokens limit while reasoning/`.

### A6 Remove the no-op branch in `pruneStaleNoteDefaults`

In `src/chat/chat-session.js`, `pruneStaleNoteDefaults` ends its loop with

```js
if (this.silencedPiiRules.delete(path)) changed = true;
else changed = true;
```

Replace with `this.silencedPiiRules.delete(path);` and `changed = true;` on two
lines. No test.

---

## Phase B: shared helpers

### B1 One `freezeJson`

Create `src/json.js`:

```js
// Recursively freezes a JSON-compatible value and returns it.
function freezeJson(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

module.exports = { freezeJson };
```

Delete the three identical local copies and require this one instead in
`src/tools/registry.js`, `src/mcp/connections.js` and `src/mcp/server.js`.

### B2 One home for policy values and limits

Create `src/policy/policy-values.js`. It must not require anything:

```js
const TOOL_POLICY_VALUES = ["ask", "allow", "deny"];
const NOTE_PII_ACTIONS = ["allow", "redact", "block"];

// A missing or unrecognised stored policy is treated as Ask.
function toolPolicyOrAsk(value) {
  return TOOL_POLICY_VALUES.includes(value) ? value : "ask";
}

module.exports = { TOOL_POLICY_VALUES, NOTE_PII_ACTIONS, toolPolicyOrAsk };
```

Add to `src/constants.js`: `EXTERNAL_ARGS_BYTE_LIMIT: 8192` and
`SUBPLUGIN_SOURCE: "trusted Obsidian subplugin"`.

Then replace, file by file:

| File | Replace |
|---|---|
| `src/policy/tool-policy.js` | Delete the local `TOOL_POLICY_VALUES` and remove it from `module.exports`. In `getToolPolicy`, both `TOOL_POLICY_VALUES.includes(x) ? x : "ask"` become `toolPolicyOrAsk(x)`. |
| `src/tools/subplugin-registry.js` | Delete `POLICIES`; `toolSetting` uses `toolPolicyOrAsk(current?.policy)`. `source: "trusted Obsidian subplugin"` becomes `source: SUBPLUGIN_SOURCE`. |
| `src/mcp/chat-tools.js` | Delete `POLICIES`; use `TOOL_POLICY_VALUES.includes(entry.policy)`. Delete `MAX_ARGUMENT_BYTES`; use `EXTERNAL_ARGS_BYTE_LIMIT`. |
| `src/chat/chat-session.js` | Import `TOOL_POLICY_VALUES`, `NOTE_PII_ACTIONS`, `toolPolicyOrAsk` from `policy-values` (not from `tool-policy`). Delete the local `EXTERNAL_ARGS_BYTE_LIMIT`. Every `["allow", "redact", "block"]` becomes `NOTE_PII_ACTIONS`. Every `TOOL_POLICY_VALUES.includes(x) ? x : "ask"` becomes `toolPolicyOrAsk(x)`. Leave the checks that fall back to `null` or that only test membership. |
| `src/chat/chat-queue-store.js` | `["allow", "redact", "block"]` → `NOTE_PII_ACTIONS`; `["ask", "allow", "deny"]` → `TOOL_POLICY_VALUES`. |
| `src/settings/settings.js` | Import from `policy-values`; the three `… ? … : "ask"` expressions become `toolPolicyOrAsk(…)`. |
| `src/chat/chat-loop.js` | Every `external.source === "trusted Obsidian subplugin"` becomes `external.source === SUBPLUGIN_SOURCE`. |
| `src/chat/ChatPanel.svelte` | `state.pendingPermission.source === "trusted Obsidian subplugin"` uses `SUBPLUGIN_SOURCE` imported from `"../constants"`. |

Leave `MAX_ARGUMENT_CHARS` in `src/mcp/server-approvals.js` alone: it counts
characters of pretty-printed JSON, not bytes.

Check: `grep -rn '"ask", "allow", "deny"\|"allow", "redact", "block"\|[:=] "trusted Obsidian subplugin"' src`
shows only `policy-values.js` and `constants.js`. (The same words also appear
inside longer user-facing sentences in `main.js`, `settings.js` and `types.js`;
leave those.)

### B3 Context-mode helpers

Create `src/chat/context-mode.js` (no requires):

```js
const CONTEXT_MODES = ["none", "active", "retrieval", "both"];
const usesActiveNote = mode => mode === "active" || mode === "both";
const usesVault = mode => mode === "retrieval" || mode === "both";
// The mode that enables exactly the given sources.
const toContextMode = (active, vault) => active ? (vault ? "both" : "active") : (vault ? "retrieval" : "none");

module.exports = { CONTEXT_MODES, usesActiveNote, usesVault, toContextMode };
```

Use it wherever a file spells these out:

- `src/chat/chat-session.js`: `toggleContext`, and every
  `x === "active" || x === "both"` / `x === "retrieval" || x === "both"` in `send`.
- `src/main.js`, `answer`: the list in the "Unknown chat context mode." check,
  and the two conditions for the active note and for `hasVault`.
- `src/chat/chat-queue-store.js`: the list `["retrieval", "active", "none", "both"]`.
- `src/chat/ChatPanel.svelte`: `enabled(kind)` and the "Vault embeddings: On/Off" line in the queue.

Leave `CONTEXTS` in `src/vault/skills.js` alone; skills have no `both` mode.

### B4 Plugin data paths

Create `src/plugin-paths.js`:

```js
const PLUGIN_ID = "llms-for-obsidian";

// Vault-relative path of a file in this plugin's data folder, for use with vault.adapter.
function pluginDataPath(vault, pluginId, name) {
  return `${vault.configDir || ".obsidian"}/plugins/${pluginId || PLUGIN_ID}/${name}`;
}

module.exports = { PLUGIN_ID, pluginDataPath };
```

Replace the hand-built template strings:

- `src/main.js`: `indexStatePath()` (`"index-state.json"`), the `LocalStore`
  path in `knowledge()` (`"vectors.json"`), `skillsDir()` (`"skills"`). Pass
  `this.app.vault` and `this.manifest?.id`.
- `src/chat/chat-queue-store.js`: ``pluginDataPath(vault, pluginId, `chat-queue${suffix}`)``.
- `src/chat/chat-session-manager.js`: `pluginDataPath(vault, pluginId, "chat-sessions")`.

Leave the SQLite path in `knowledge()` (an absolute filesystem path built with
`path.join`) and `esbuild.config.mjs` as they are.

### B5 `SnapshotFile` for the two alternating-snapshot stores

`ChatQueueStore` and `ChatSessionManager` both keep two JSON files,
`<base>-0.json` and `<base>-1.json`, write them alternately and load the one
with the higher `sequence`. **The files on disk must not change**: users
already have them.

Create `src/chat/snapshot-file.js`:

```js
// Two alternating JSON snapshots, <base>-0.json and <base>-1.json. Each save writes the slot the previous save
// did not use, so an interrupted write leaves the last good snapshot intact. On load the highest sequence wins.
class SnapshotFile {
  constructor(adapter, base, { label, unsupported }) {
    this.adapter = adapter;
    this.base = base;
    this.label = label;
    this.unsupported = unsupported;
    this.sequence = 0;
  }
  paths() { return [0, 1].map(slot => `${this.base}-${slot}.json`); }
  // Returns the newest record, or null when no snapshot exists. `isValid(record)` checks the caller's own fields.
  async load(isValid) {
    const { adapter } = this;
    if (!adapter || !adapter.exists || !adapter.read || !adapter.write) throw new Error(this.unsupported);
    const records = [];
    for (const path of this.paths()) {
      if (!(await adapter.exists(path))) continue;
      let record;
      try { record = JSON.parse(await adapter.read(path)); }
      catch { throw new Error(`${this.label} ${path} is unreadable. Restore it before continuing.`); }
      if (!record || record.version !== 1 || !Number.isSafeInteger(record.sequence) || record.sequence < 1 ||
          !isValid(record)) {
        throw new Error(`${this.label} ${path} is invalid. Restore it before continuing.`);
      }
      records.push(record);
    }
    if (!records.length) return null;
    records.sort((a, b) => b.sequence - a.sequence);
    this.sequence = records[0].sequence;
    return records[0];
  }
  async save(fields) {
    const sequence = this.sequence + 1;
    await this.adapter.write(`${this.base}-${sequence % 2}.json`, JSON.stringify({ version: 1, sequence, ...fields }));
    this.sequence = sequence;
  }
  async remove() {
    for (const path of this.paths()) if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }
}

module.exports = { SnapshotFile };
```

**`src/chat/chat-queue-store.js`.**

- Constructor: `this.snapshots = new SnapshotFile(vault.adapter, <path from B4>, { label: "Chat queue snapshot", unsupported: "Vault adapter does not support persistent chat storage." });`
- Move the validators (`validMessages`, `validNotePiiActions`,
  `validNoteAllowStamps`, `validSessionToolPolicies`) out of the loop to module level.
- Move the long condition into a module-level function **without rewriting its
  logic**. Copy the text starting at `!record.state ||` through the end of the
  condition into `function invalidState(state) { return …; }`, replacing
  `record.state` with `state`. The `version` and `sequence` checks before it
  now live in `SnapshotFile`.
- `load()` becomes:
  `const record = await this.snapshots.load(record => !invalidState(record.state)); return record ? record.state : null;`
- `save(state)` becomes `return this.snapshots.save({ state });`
- Add `remove() { return this.snapshots.remove(); }`.
- Delete `this.adapter`, `this.base` and `this.sequence`.

**`src/chat/chat-session-manager.js`.**

- Constructor: keep `this.adapter`; replace `this.base` and `this.sequence`
  with `this.snapshots = new SnapshotFile(vault.adapter, <path from B4>, { label: "Chat session list", unsupported: "Vault adapter does not support persistent chat sessions." });`
- `initialize()`: replace the capability check and the read loop with
  `const record = await this.snapshots.load(record => !invalidList(record));`,
  where `invalidList(record)` is a module-level function holding the existing
  condition from `!Array.isArray(record.items) ||` to its end, unchanged. If
  `record` is not null, take `items` and `currentId` from it; otherwise create
  the default list exactly as now.
- `save(items, currentId)` becomes `return this.snapshots.save({ items, currentId });`
- `remove(id)`: replace the loop that builds `${session.store.base}-${i}.json`
  with `await session.store.remove();` inside the existing `try`. Keep the
  `typeof this.adapter.remove !== "function"` check and both error messages.

The existing tests in `test/chat/chat-queue.test.js` cover loading, corruption
and deletion; they must pass unchanged.

### B6 Settings helpers

**(a) Save one setting with rollback.** Create `src/settings/save-setting.js`
(no `obsidian` import):

```js
// Assigns one top-level setting and saves. If saving fails, the previous value is restored and the error rethrown.
async function saveSetting(plugin, key, value) {
  const previous = plugin.settings[key];
  plugin.settings[key] = value;
  try { await plugin.saveSettings(); }
  catch (error) { plugin.settings[key] = previous; throw error; }
}

module.exports = { saveSetting };
```

Eight places follow this shape:

```js
const previous = plugin.settings.X;
plugin.settings.X = NEXT;
try { await plugin.saveSettings(); }
catch (error) { plugin.settings.X = previous; HANDLER }
```

Rewrite each as `try { await saveSetting(plugin, "X", NEXT); } catch (error) { HANDLER }`.
Where `HANDLER` is only `throw error;`, drop the `try`/`catch`. Where `NEXT` is
computed from the current value, compute it into a variable first. Statements
that today run inside the `try` after a successful save (for example
`savedScope = "global";` or `return true;`) stay inside the `try`, after the
`saveSetting` call. The places:

1. `src/chat/chat-session.js`, `requestSearchPermission` (`toolPolicies`)
2. `src/mcp/server-panel.js`, the tool toggle (`localMcpTools`)
3. `src/settings/settings.js`, `save` in `mcpTab` (`mcpServers`)
4. `src/settings/settings.js`, `updateTool` in `mcpTab` (`mcpServers`)
5. `src/settings/settings.js`, the "Remove" button in `mcpTab` (`mcpServers`)
6. `src/settings/settings.js`, `saveToolSetting` in `policyTab` (`subpluginTools`)
7. `src/settings/providers-panel.js`, the "Remove" button (`modelProviders`)

Do **not** convert the places that snapshot the whole settings object with
`{ ...settings }` and restore with `Object.assign` (the two modals in
`providers-panel.js`); they change several keys at once.

**(b) Model selection.** In `src/settings/model-providers.js` add and export:

```js
const MODEL_KINDS = ["chat", "embedding"];

// Dropdown value for one provider/model pair.
function modelChoiceValue(providerId, model) {
  return JSON.stringify([providerId, model]);
}

// Selects the pair encoded by modelChoiceValue and saves. All settings are restored if anything fails.
async function selectModel(plugin, kind, value) {
  const settings = plugin.settings;
  const previous = { ...settings };
  try {
    const [providerId, model] = JSON.parse(value);
    settings[`${kind}Selection`] = { providerId, model };
    applyModelSelection(settings, kind);
    await plugin.saveSettings();
  } catch (error) {
    Object.assign(settings, previous);
    throw error;
  }
}
```

- `ChatSession.selectChatModel` keeps its early return and its `Notice`, and
  calls `await selectModel(this.plugin, "chat", value)` inside `try`.
- `modelSelector` in `providers-panel.js` calls `selectModel(plugin, kind, value)`;
  its `catch` resets the dropdown from ``plugin.settings[`${kind}Selection`]``
  (already restored by `selectModel`) and shows the same `Notice`.
- Use `modelChoiceValue` for every `JSON.stringify([provider.id, model])` and
  `JSON.stringify([selection.providerId, selection.model])` in those two files.
- Use `MODEL_KINDS` for every literal `["chat", "embedding"]` in
  `model-providers.js` and `providers-panel.js`.

**(c) Toggles and policy dropdowns in `src/settings/settings.js`.** Add a
method beside `text()` and `number()`:

```js
toggle(el, name, description, key) {
  const { plugin } = this;
  const stored = plugin.settings[key];
  new Setting(el).setName(name).setDesc(description)
    .addToggle(t => t.setValue(typeof stored === "boolean" ? stored : DEFAULTS[key]).onChange(async value => {
      plugin.settings[key] = value;
      await plugin.saveSettings();
    }));
}
```

Use it for the seven toggles that only set one key: `suppressRequestLimitWarnings`,
`includeToolCallsInExport`, `streamChatResponses`, `useRetrieval`,
`bypassToolCallLimit`, `includeBinaryFiles`, `piiScanEnabled`. Keep each name
and description exactly. Do not convert toggles that do anything else in
`onChange`.

Move `policyOptions` out of `policyTab` into a new file
`src/settings/controls.js` as `addPolicyOptions(dropdown)`, which adds the
three options and returns the dropdown:

```js
// Adds the Ask / Allow / Deny choices to an Obsidian dropdown and returns it.
function addPolicyOptions(dropdown) {
  return dropdown.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny");
}

module.exports = { addPolicyOptions };
```

Use it in `policyTab`, and in `mcpTab` in place of the inline
`.addOption("ask", "Ask").addOption("allow", "Allow").addOption("deny", "Deny")`.
It lives in its own file, not in `settings.js`, because task C6 moves `mcpTab`
to a module that `settings.js` requires; that module could not require
`settings.js` back.

### B7 One renderer for privacy matches

The same list is built with Obsidian's `createEl` in `confirmSensitiveContent`
(`src/main.js`), `JobsView.render` (`src/retrieval/jobs.js`) and
`ServerApprovalModal.onOpen` (`src/mcp/server-approvals.js`).

Create `src/policy/sensitive-matches-view.js` (no `obsidian` import):

```js
const { groupMatchesByText } = require("./tool-policy");

const MORE_MATCHES_TEXT = "More matches were found than are shown here.";

// Lists each matched text with the rules it breaks, using Obsidian's createEl helpers on `el`.
function renderSensitiveMatches(el, rules, { label = "Breaks", contexts = true, ruleClass = "" } = {}) {
  const list = el.createEl("ul");
  for (const group of groupMatchesByText(rules)) {
    const item = list.createEl("li");
    item.createEl("code", { text: group.text });
    item.createEl("div", { text: `${label}: ${group.rules.join(", ")}`, ...(ruleClass && { cls: ruleClass }) });
    if (contexts) for (const context of group.contexts) item.createEl("div", { text: `Context: ${context}` });
  }
  if (rules.some(rule => rule.moreMatches)) el.createEl("p", { text: MORE_MATCHES_TEXT });
}

module.exports = { MORE_MATCHES_TEXT, renderSensitiveMatches };
```

Call it with these options so the output is identical to today:

- `main.js`: `renderSensitiveMatches(modal.contentEl, rules, { contexts: false, ruleClass: "setting-item-description" })`
- `jobs.js`: `renderSensitiveMatches(section, pending.rules)`
- `server-approvals.js`: `renderSensitiveMatches(contentEl, details.rules, { label: "Rules" })`

In `src/chat/ChatPanel.svelte`, import `MORE_MATCHES_TEXT` and use it for the
same sentence. Remove `groupMatchesByText` imports that become unused.

### B8 Base class for the three chat views

In `src/chat/chat-views.js`, `ChatView`, `ChatSessionsView` and `SkillsView`
repeat the constructor, the first two lines of `onOpen` and all of `onClose`.

- Add `const CHAT_VIEW_TYPE = "llms-chat";`, return it from
  `ChatView.getViewType()`, export it, and use it in `src/main.js` in place of
  the local `VIEW_TYPE`. Add it to the re-export in `src/chat/chat.js`.
- Add a base class and make the three views extend it:

  ```js
  class PanelView extends ItemView {
    constructor(leaf, plugin, models) {
      super(leaf);
      this.plugin = plugin;
      this.manager = getChatManager(plugin, models);
    }
    get session() { return this.manager.current || this.manager.getSession("default"); }
    prepare() {
      this.contentEl.empty();
      this.contentEl.addClass("llms-chat-root");
    }
    async onClose() {
      if (this.component) { unmount(this.component); this.component = null; }
    }
  }
  ```

- Each `onOpen` starts with `this.prepare();`. Keep `await this.manager.ready`
  where it is today (`ChatView` and `ChatSessionsView` have it, `SkillsView`
  does not) and keep each `mount(...)` call as it is.
- `useSkillInChat` in `SkillsView` uses `this.session`.

### B9 Unique vault paths and "create and open note"

Create `src/vault/unique-path.js`:

```js
// First of `${stem}.${extension}`, `${stem}${separator}1.${extension}`, `${stem}${separator}2.${extension}`, …
// that does not exist in the vault.
function uniquePath(vault, stem, extension, separator = "-") {
  let path = `${stem}.${extension}`;
  for (let n = 1; vault.getAbstractFileByPath(path); n++) path = `${stem}${separator}${n}.${extension}`;
  return path;
}

module.exports = { uniquePath };
```

Use it in:

- `src/chat/archive.js`, `ChatArchives.create`: ``uniquePath(this.vault, `${ARCHIVE_FOLDER}/${stamp}`, extension)``
- `src/chat/chat-attachments.js`, the branch without `id`: ``uniquePath(vault, `${ATTACHMENT_FOLDER}/${kind}-${stamp}`, "md")``
- `src/main.js`: add the method below and call it from the end of `runSkill`
  and `generateWiki`, replacing the four duplicated lines in each.

  ```js
  async createAndOpenNote(base, content) {
    const path = uniquePath(this.app.vault, base, "md", " ");
    const created = await this.app.vault.create(path, content);
    await this.app.workspace.getLeaf(false).openFile(created);
    new Notice(`Created ${path}`);
  }
  ```

### B10 Small helpers

**`src/models/http.js`** (after A4):

- Add and export:

  ```js
  // Provider base URLs must be plain http(s) URLs without credentials, query or fragment.
  function parseBaseUrl(base, label = "Endpoint") {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`${label} must be an HTTP(S) URL without credentials, query, or fragment.`);
    }
    return url;
  }
  ```

  `endpoint` calls `parseBaseUrl(base)`. `isLocalEmbeddingEndpoint` in
  `src/retrieval/embedding-privacy.js` calls
  `parseBaseUrl(base, "Embedding endpoint")` in place of its own copy of the check.
- In `streamChatRequest`, the two handlers repeat the same five lines that add
  a reasoning chunk and a content chunk and call `onDelta`. Put them in one
  inner function `addDelta(reasoningChunk, contentChunk)` and call it from both.
- The read loop and the code after it both choose between `handleOllamaLine`
  and `handleOpenAiEvent`. Put that choice in one inner function
  `handleLine(line)` and call it from both places.

**`src/chat/chat-session.js`:**

- Add a module-level `emptyUsage()` returning the usage object literal; use it
  in the constructor and in `clear()`.
- Add a method and use it everywhere a notice is appended (the lines
  `this.transcript = [...this.transcript, notice]; await this.persist();`):

  ```js
  // Call inside this.exclusive().
  async appendNotice(content) {
    const notice = { role: "notice", content };
    this.transcript = [...this.transcript, notice];
    await this.persist();
  }
  ```

  Keep each notice's text exactly. `reportLimitWarning` keeps its duplicate check.
- `decideSensitiveContentPermission` and `redactSensitiveContentPermission`
  end with the same block. Move it into one method taking the pending request,
  the value to resolve with, the verb (`approved`, `denied` or `redacted`) and
  the applied defaults. The two failure notices must stay
  `Could not save privacy approval notice: …` and
  `Could not save privacy redaction notice: …`.

**`src/chat/queue-runner.js`:**

- The four lines that reset `busy`, `toolActivity`, `streamingReasoning` and
  `streamingContent` appear at the end of the loop body and in `finally`. Move
  them to a module-level `clearActivity(session)` and call it in both places.
- `session.history` and `session.messages` are assigned with the same three
  trailing elements. Build
  `const exchange = [{ role: "user", content: job.question }, ...result.interactions, { role: "assistant", content: answer }];`
  once and spread it into both.

---

## Phase C: structural changes

### C1 `NotePrivacyDefaults` class

`ChatSession` keeps three maps in step by hand in seven methods:
`notePiiActions` (path → rule id → action), `silencedPiiRules` (path → set of
rule ids) and `noteAllowStamps` (path → `mtime:size`).

Create `src/chat/note-privacy-defaults.js` exporting class
`NotePrivacyDefaults`. Its constructor takes `stampOf`, a function from path to
stamp or `null`, and creates `this.actions`, `this.silenced` and `this.stamps`
as empty `Map`s. Put a comment above the class saying what each map holds.

Move code into these methods. None of them emits or persists.

| Method | Body comes from |
|---|---|
| `set(path, ruleId, action)` | The block shared by `setNotePiiDefault` (inner loop, up to but not including the `applied` bookkeeping) and `setNotePiiAction` (after its validation): set the action; for `allow` add to `silenced` and record the stamp; otherwise remove from `silenced` and, if that set becomes empty, delete it and the stamp. |
| `reset(path, ruleId)` | `resetNotePiiAction`, without `emit` and persist. |
| `setAll(path, ruleIds, action)` | The middle of `setAllNotePiiActions`. Move it as written; do **not** implement it by calling `set` in a loop, because it treats `silenced` differently. Return `false` where the original returns early on `!actions.size`, otherwise `true`. |
| `resetPath(path)` | `resetNoteDefaultsForPath`. Return `false` where the original returns early. |
| `clear()` | Calls `.clear()` on the three maps. |
| `pruneStale()` | `pruneStaleNoteDefaults`. Return `changed`. |
| `restore(savedActions, savedStamps)` | The two blocks in `initialize()` that read `state.notePiiActions` and `state.noteAllowStamps`. Note that restoring an `allow` adds to `silenced` but does not record a stamp. |
| `toJSON()` | Returns `{ notePiiActions, noteAllowStamps }` built as in `state()`. |

In `ChatSession`:

- The constructor creates `this.noteDefaults = new NotePrivacyDefaults(path => this.fileStamp(path));`
  and then sets `this.notePiiActions = this.noteDefaults.actions`,
  `this.silencedPiiRules = this.noteDefaults.silenced` and
  `this.noteAllowStamps = this.noteDefaults.stamps`. Those three properties
  stay because `queue-runner.js`, `ChatPanel.svelte` and the tests read them,
  and `runChat` adds to `silencedPiiRules` directly.
- **Never assign new maps to those properties.** Always mutate, so every
  holder of a reference sees the change. This is why `clear()` calls `.clear()`.
- Each retained public method keeps its name, arguments, validation, `emit()` and
  `persistDefaultsQuietly()` calls, and delegates the map work.
- `state()` spreads `this.noteDefaults.toJSON()`.

Keep the tests for the retained defaults methods passing.

### C2 Move display and summary code out of `chat-session.js`

Pure moves. `ChatSession` keeps its method names and delegates.

- New `src/chat/tool-display.js`: move `displayExternalArgs`, `displayToolArgs`
  and `toolTrace` (module-level functions at the top of `chat-session.js`).
- New `src/chat/session-summaries.js`: move the bodies of `toolActionsSummary`,
  `noteDefaultsSummary` and `chatModels` into functions
  `toolActionsSummary(session)`, `noteDefaultsSummary(session)` and
  `chatModelOptions(settings)`, replacing `this` with `session`. In
  `ChatSession`, each becomes a one-line method, for example
  `toolActionsSummary() { return toolActionsSummary(this); }`.

### C3 Tool definitions in one dependency-free module

Each built-in vault tool is described three times: JSON Schema in
`src/tools/tools.js`, zod in `src/mcp/server.js`, and a name list plus an
option map in `src/mcp/server-vault.js`. `server.js` cannot require `tools.js`
(rule 8), so the shared part moves to a module with no requires.

1. Create `src/tools/definitions.js`. Move the seven `*_TOOL` constants there
   unchanged and export them, plus:

   ```js
   // Built-in tools that only read the vault; the local MCP server may expose exactly these.
   const READ_ONLY_TOOL_NAMES = [
     "vault_embeddings_search", "vault_filenames_search", "vault_list_files", "vault_obsidian_search", "vault_read_file"
   ];
   const DEFINITIONS = [VAULT_EMBEDDINGS_SEARCH_TOOL, VAULT_FILENAMES_SEARCH_TOOL, VAULT_LIST_FILES_TOOL,
     VAULT_OBSIDIAN_SEARCH_TOOL, VAULT_READ_FILE_TOOL, READ_ATTACHMENT_TOOL, ASK_USER_TOOL];

   function toolDescription(name) {
     return DEFINITIONS.find(tool => tool.function.name === name).function.description;
   }
   ```

2. `src/tools/tools.js` requires the constants from `./definitions`. Nothing
   else in it changes.
3. `src/mcp/server-vault.js`: delete `SERVER_TOOL_NAMES` and `OPTIONS`. Use
   `READ_ONLY_TOOL_NAMES`, and `toolByName(name).option` for the handler key.
4. `src/mcp/server-controller.js` and `src/mcp/server-panel.js`: import
   `READ_ONLY_TOOL_NAMES` from `../tools/definitions` in place of
   `SERVER_TOOL_NAMES`.
5. `src/mcp/server.js`: keep the zod schemas (the MCP SDK needs them) in an
   object `INPUT_SCHEMAS` keyed by tool name, and build `READ_ONLY_TOOLS` from
   the shared names and descriptions:

   ```js
   const READ_ONLY_TOOLS = Object.freeze(Object.fromEntries(READ_ONLY_TOOL_NAMES.map(name => {
     if (!INPUT_SCHEMAS[name]) throw new Error(`Missing local MCP input schema for ${name}.`);
     return [name, { description: toolDescription(name), schema: INPUT_SCHEMAS[name] }];
   })));
   ```

   Fix the indentation of the `path:` line in the `vault_read_file` schema while there.

**Intended behaviour change:** two descriptions advertised by the local MCP
server change to match the chat tool descriptions (`vault_obsidian_search` and
`vault_read_file`). No test asserts on them.

If `docs/development.md` names a file you changed here, update that sentence.

### C4 Split `tool-policy.js`

`src/policy/tool-policy.js` is mostly privacy scanning. Split it into three
files. Moves only, then two small clean-ups.

| New file | Contents | Requires |
|---|---|---|
| `src/policy/pii-rules.js` | `ALL_VAULT_CONTENT`, `MAX_PII_RULES`, `MAX_RULE_PATTERN_LENGTH`, `LEGACY_EMAIL_PATTERN`, `DEFAULT_PII_RULES`, `upgradeDefaultPiiRules`, `validatePiiRules`, `exportPiiRules`, `importPiiRules` | `re2-wasm`, `./privacy-targets` |
| `src/policy/pii-scan.js` | Everything from `MAX_SHOWN_MATCHES` to `groupMatchesByText`: `annotateFileSources`, `findSensitiveContent`, `redactSensitiveContent`, `summarizeSensitiveContent`, `groupMatchesByText` and their private helpers | `re2-wasm`, `./pii-rules` |
| `src/policy/tool-policy.js` | `getToolPolicy`, `checkToolCallPolicy` | `./policy-values` |

Each file exports only the public names listed (the ones `tool-policy.js`
exports today). Do not leave re-exports behind in `tool-policy.js`.

Update every importer so each name comes from its new file:
`src/main.js`, `src/chat/chat-loop.js`, `src/chat/chat-session.js`,
`src/chat/ChatPanel.svelte`, `src/mcp/server-approvals.js` (if it still imports
it after B7), `src/mcp/server-vault.js`, `src/policy/sensitive-matches-view.js`,
`src/retrieval/embedding-privacy.js`, `src/retrieval/jobs.js` (same),
`src/settings/settings.js`, `src/settings/settings-schema.js`, and the tests
`test/policy/tool-policy.test.js`, `test/tools/subplugin-registry.test.js`,
`test/tools/tool-calling.test.js`, `test/vault/file-text.test.js`. In tests,
change only the `require` lines.

Check: `grep -rn "tool-policy" src test` shows only imports of `getToolPolicy`
and `checkToolCallPolicy`.

Then, inside `src/policy/pii-scan.js`:

1. `collectMatches` and `redactString` contain the same loop that walks the
   regex matches and converts `match.index` to a UTF-16 offset. Add a generator
   and use it in both:

   ```js
   // Yields every non-empty match with UTF-16 start and end offsets (match.index counts code points).
   function* matchSpans(regex, text) {
     let codePointIndex = 0;
     let utf16Index = 0;
     regex.lastIndex = 0;
     for (let match = regex.exec(text); match; match = regex.exec(text)) {
       if (match[0].length === 0) { regex.lastIndex++; continue; }
       while (codePointIndex < match.index && utf16Index < text.length) {
         utf16Index += text.codePointAt(utf16Index) > 0xffff ? 2 : 1;
         codePointIndex++;
       }
       yield { text: match[0], start: utf16Index, end: utf16Index + match[0].length };
     }
   }
   ```

2. `findSensitiveContent` and `redactSensitiveContent` both build
   `compiledRules` the same way. Move that expression to `compileRules(rules)`.
3. The prefix `"[UNTRUSTED MCP TOOL RESULT:"` is written twice here and once in
   `formatMcpResult` (`src/mcp/chat-tools.js`). Export
   `MCP_RESULT_PREFIX = "[UNTRUSTED MCP TOOL RESULT:"` from `chat-tools.js`,
   build the header in `formatMcpResult` from it so the full text is unchanged,
   and require it in `pii-scan.js`.

Update the "Source layout" section of `docs/development.md` to name the new files.

### C5 Break up `runChat`

`runChat` in `src/chat/chat-loop.js` is one function of about 320 lines. Split
it into named functions. **This is extraction only**: the order of every
`await`, callback and thrown error must stay as it is.

Leave every `typeof x === "function"` check in place. Several callbacks mean
something by being absent (for example, no `requestToolPermission` means no
vault tools), so do not replace checks with default no-op functions.

1. New file `src/chat/privacy-gate.js` exporting:

   ```js
   function createPrivacyGate({ rules, conversation, silencedPiiRules, notePiiActions, onBeforePrivacyScan,
     onSensitiveContent, onSensitiveContentAutoAction, onExternalSensitiveContent }) {
     const approved = new WeakMap();
     async function approveConversation() { /* body of approveSensitiveContent */ }
     async function approveExternalArguments(task) { /* body of approveExternalArguments */ }
     return { approveConversation, approveExternalArguments };
   }
   ```

   Move the two closures' bodies unchanged (`approved` is today's
   `approvedSensitiveMessages`, `rules` is `piiRules`). `conversation` must be
   the same array `runChat` uses; the code changes it in place with `splice`.
2. In `chat-loop.js`, turn these parts of the loop into module-level functions
   with explicit parameters:

   | Function | Code it takes |
   |---|---|
   | `privacyRules(settings, externalTools)` | From `rememberedSubpluginNames` to the end of the `piiRules` expression |
   | `requestPayload(settings, conversation, tools, maxTokens)` | The `payload` expression |
   | `disclosedPaths(conversation)` | The loop that fills `unredacted` and `redacted`; returns `{ unredactedPaths, redactedPaths }` |
   | `usageReport(result, ollama, estimate, limits)` | The lines that compute `usage` and `cost`, and the object passed to `onUsage`; returns that object |
   | `emptyReplyError(result, message, ollama)` | The block that picks one of the three "no text" errors; returns the `Error` |
   | `toolTasks(calls, tools, available, ollama)` | The `calls.map(...)` that validates calls and builds `tasks` |
   | `decideToolCall(task, context)` | The `if (external) … else if (sessionPolicy …) … else …` chain that produces `policyDecision` |
   | `runToolCall(task, context)` | The chain that produces `content` and `sources` for an allowed call |

3. The pair of labels for an external tool is chosen in four places. Add

   ```js
   function externalLabels(external) {
     return external.source === SUBPLUGIN_SOURCE
       ? { tool: "Obsidian tool provider", origin: "Obsidian subplugin" }
       : { tool: "MCP tool", origin: "MCP" };
   }
   ```

   and use `tool` in the "is no longer available" errors and `origin` in the
   "request blocked" and "tool policy changed" errors. The resulting messages
   must be identical to today's.
4. `maxTokens` becomes `positiveInteger(s.chatMaxTokens) || 0` and
   `maxToolCalls` becomes `positiveInteger(s.maxToolCalls) || DEFAULT_MAX_TOOL_CALLS`
   (`positiveInteger` is already imported).

`test/tools/tool-calling.test.js`, `test/chat/chat-context.test.js` and
`test/mcp/chat-tools.test.js` cover this function and must pass unchanged.

### C6 Move the MCP and Privacy settings tabs into their own modules

`providersTab` and `serverPanel` already live outside `settings.js`. Do the
same for the two longest tabs.

- New `src/settings/mcp-panel.js` exporting `mcpClientPanel(el, plugin, { app, redraw })`.
  Move the body of `mcpTab` from the line `new Setting(el).setName("MCP client").setHeading();`
  to its end, together with the `McpServerModal` class. Replace `this.display()`
  with `redraw()` and `this.app` with `app`. The last line of `mcpTab` assigns
  `this.mcpUnsubscribe`; make the function **return** that unsubscribe function.
  `mcpTab` becomes:

  ```js
  mcpTab(el) {
    serverPanel(el, this.plugin, () => this.display());
    this.mcpUnsubscribe = mcpClientPanel(el, this.plugin, { app: this.app, redraw: () => this.display() });
  }
  ```

  The moved code uses `servers`, which `mcpTab` declares above the line where
  the move starts; declare `const servers = plugin.settings.mcpServers;` at the
  top of the new function. The function returns early when stored settings are
  invalid; return `undefined` there. `hide()` already checks before calling it.
- New `src/settings/privacy-panel.js` exporting `privacyPanel(el, plugin, { app, redraw })`.
  Move the body of `privacyTab` and the `RuleTargetsModal` class the same way.
  `privacyTab` becomes a one-line call.
- Each new file requires what its moved code uses (for example `saveSetting`,
  `addPolicyOptions` from `./controls`, `randomUUID`, `validateServer`). Neither
  may require `./settings`. Remove imports from `settings.js` that are no
  longer used there; ESLint reports them as unused variables.

Both new files may require `obsidian`.

### C7 Shared `Drawer.svelte` — UI check

`src/chat/ToolActionsPanel.svelte` and `src/chat/NoteDefaultsPanel.svelte` are
two drawers with the same shell: a collapsed bar with a chevron, title and
summary pills; a scrim; an open panel with a header and a "Collapse" button;
Escape to close. Their scripts repeat `toggle`, `close` and `onKeydown`, and
most of their shared CSS is identical.

Take screenshots of both drawers, collapsed and open, before starting.

1. Create `src/chat/Drawer.svelte`:
   - Props: `title`, `open = $bindable(false)`, `onToggle = null`, `bodyGap = "10px"`,
     and snippets `pills`, `openPills`, `beforeBody` and `children`.
   - Script: `panelId`, `toggle`, `close` and `onKeydown`, moved from either panel.
   - Markup: the shell both panels share, wrapped in
     `<div class="drawer-root" style="display: contents">`. Render the snippets
     with `{@render pills?.()}` inside the collapsed bar's `.summary-pills`,
     `{@render openPills?.()}` inside the open header's `.summary-pills`,
     `{@render beforeBody?.()}` between the header and the body, and
     `{@render children()}` inside `<div class="drawer-body" style:gap={bodyGap}>`.
   - Use neutral class names: `drawer-collapsed`, `drawer-toggle`,
     `drawer-scrim`, `drawer`.
2. Move a CSS rule into `Drawer.svelte` **only if** its selector (after
   replacing `tool-actions` / `note-defaults` with `drawer`) and its
   declarations are identical in both panels. When this plan was written that
   was true of every shared rule except `.drawer-body`, whose `gap` is `10px`
   in one panel and `8px` in the other; that is what `bodyGap` is for.
3. Rules for elements the panels render inside the snippets (`.pill` and its
   variants, `.muted`, `.overview-*`, `.section-heading`) do not match across
   component boundaries when written normally. Write them in `Drawer.svelte`
   as `.drawer-root :global(.pill) { … }` and so on.
4. Each panel becomes `<Drawer title="…" bind:open {onToggle} …>` with its
   content in snippets, keeps the CSS rules that only it uses, and loses its
   copy of the script functions. `NoteDefaultsPanel` passes `bodyGap="8px"`.
5. Props and callbacks that `ChatPanel.svelte` passes to the two panels must
   not change.

Check: build with no new warnings, `npm run test:e2e`, then compare both
drawers with the screenshots: collapsed bar, open drawer, pills, scrim click
closes, Escape closes, opening one closes the other. If anything differs and
you cannot see why, move that rule back into the panels.

### C8 Rename the "search permission" names

These names date from when only search needed approval; they now cover every
built-in tool.

| Old | New |
|---|---|
| `requestSearchPermission` | `requestToolPermission` |
| `decideSearchPermission` | `decideToolPermission` |
| `ignoreSearchGuards` | `bypassAskPolicies` |
| `toggleSearchGuards` | `toggleAskBypass` |
| `onToggleSearchGuards` (prop of `ToolActionsPanel`) | `onToggleAskBypass` |
| CSS class `llms-storage-error` | `llms-error` |

For each row: `grep -rn "<old>" src test styles.css docs --exclude=refactor-plan.md`,
rename every hit (tests included, names only), and confirm the same grep then
prints nothing.
`ignoreSearchGuards` is not saved to disk, so no migration is needed. Do not
rename `.storage-error` in `ChatPanel.svelte`; that is a different, scoped class.

---

## Phase D: needs the owner's decision

Do not do these as part of this plan without an explicit owner decision.
Resolved items are marked; the remaining items are still open. Each changes
behaviour, deletes something that has tests, or has no single obviously right
answer.

1. **Code with no caller in `src/`.** Either delete it with its tests or wire
   it into the UI:
   - `SubpluginToolRegistry.providerList`, `ModelClient.limitWarnings`;
   - the `noteDefaults` and `sessionToolPolicies` fields built in `snapshot()`
     in `ChatPanel.svelte` and never read;
   - the branch in `compactConversation` that accepts a function as `options`;
   - `scripts/convert-epub.js`, a stub that copies the file; the pipeline uses
     `convert-epub.py`.
2. **One definition of "loopback" (resolved).** Both `src/models/http.js` and
   `src/mcp/http-client.js` use `LOOPBACK_HOSTS` from `src/constants.js`. Plain
   HTTP is allowed only for `localhost`, `127.0.0.1` and `[::1]`; other
   `127.x.x.x` addresses are rejected.
3. **`plugin.answer` takes 25 options** that are threaded through
   `queue-runner.js`, `main.js` and `chat-loop.js`. Grouping them into one
   hooks object changes a signature that about twenty tests call.
4. **Guards for partial test mocks (resolved).** `ChatSession` and its
   summaries now require initialized plugin settings and a plugin manifest.
   The shared Obsidian mock supplies the manifest and `registerInterval`, and
   `listFiles` uses the Vault tree APIs instead of synthesizing a tree from a
   flat file list.
5. **Test-only exports and bundle-backed re-exports (resolved, D5).**

   **Decision and recommended resolution:** remove the test-only export surface
   and stop using `src/main.js` as a source of implementation classes. Keep one
   explicit bundle-smoke test, but migrate feature tests to the modules that
   own the behavior. The re-export modules `src/chat/chat.js` and
   `src/models/models.js` should not remain as test shims: if no production
   caller needs a facade after direct imports are added, delete the facade and
   update imports.

   **Inventory to establish before changing code:**
   - `module.exports.test` in `src/main.js` and every symbol it exposes.
   - Every test and helper that imports `LLMPlugin.test`, `Plugin.test`,
     `src/chat/chat`, or `src/models/models`.
   - Every production import of `src/chat/chat` and `src/models/models`.
   - Whether each test needs the built bundle or needs only a source module
     plus `requireWithMocks`.

   **Implementation plan:**
   1. Split test imports from `test-support/plugin-harness.js`: preserve
      loading the built `main.js` and the shared HTTP/Obsidian mocks, but remove
      `api: LLMPlugin.test` from the default helper surface.
   2. Import `DEFAULTS` and `LLMSettings` from `src/settings/settings.js`.
      Import model HTTP/classes from `src/models/http.js`,
      `src/models/limits.js`, and `src/models/models.js` if the
      `ModelClient` facade is retained; otherwise import `ModelClient` and
      `CatalogCache` from their implementation modules.
   3. Import chat/session behavior from `src/chat/chat-session.js`,
      `src/chat/compaction.js`, `src/chat/model-recommendation.js`, and the
      existing chat view modules rather than `src/chat/chat.js`.
   4. Import retrieval, archive, search, skill and vault behavior from their
      owning modules instead of `LLMPlugin.test`.
   5. Update `src/main.js` to import implementation modules directly. Delete
      `src/chat/chat.js` and `src/models/models.js` only if the inventory shows
      no remaining caller or external compatibility requirement.
   6. Remove `module.exports.test` and the production-only test aggregation
      object from `src/main.js`.
   7. Add or retain one focused bundle smoke test that loads `main.js` through
      `requireWithMocks`, verifies the plugin class can be constructed, and
      checks bundle initialization reaches a known Obsidian API boundary. Feature
      behavior must be tested in source-module tests, not through the smoke
      bundle.

   **Acceptance:**
   - No implementation test depends on `LLMPlugin.test` or `Plugin.test`.
   - No test-only exports remain in `src/main.js`.
   - Direct source-module imports replace `src/chat/chat.js` and
     `src/models/models.js` if those facades are removed.
   - The built bundle still loads with the existing Obsidian mock and keeps
     plugin registration, settings and model behavior unchanged.
   - `npm run build`, `npm run lint`, focused migrated tests and `npm test`
     pass.
6. **Built-in arguments use bounded JSON Schema validation (resolved).** Each
   built-in definition is compiled with `compileMcpInputSchema` from
   `src/mcp/schema.js`. The schemas enforce structural and representable
   bounds; `src/tools/tools.js` retains normalization and semantic checks for
   trimmed text and conditional/unique user choices. Validation failures keep
   the existing tool-specific messages sent back to the model.
7. **Redaction internals (resolved).** Scanning and redaction use one
   `walkTextValue` JSON/MCP traversal. Internal text functions take a context
   object instead of positional parameter chains:
   - `extractTextSegments(text, { sources, depth })`
   - `redactString(text, context)`
   - `redactTextValue(text, context)`
   - `redactValue(value, context)`

   D7 acceptance:
   - preserve JSON-string, nested-JSON, MCP-envelope, source-provenance,
     silenced-rule and only-file-rule behaviour;
   - keep `findSensitiveContent`, `redactSensitiveContent` and their public
     argument shapes unchanged;
   - add no dependencies or privacy metadata changes;
   - verify the focused policy tests, lint and the full test suite.
