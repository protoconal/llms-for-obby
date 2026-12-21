# Clean-up plan: file layout

Findings from a review of the source tree at `697e979`. The aim is to make it
obvious where code lives. Every step moves or renames files and updates
`require` paths; none changes behaviour.

## Status

- [x] 1 Rename `src/tools/tools.js` to `tool-catalog.js`
- [x] 2 Move `snapshot-file.js` out of `src/chat/`
- [x] 3 Move `model-recommendation.js` to `src/models/`
- [x] 4 Move `mcp/server-panel.js` to `src/settings/`
- [x] 5 Move `src/format.js` to `src/settings/format.js`
- [x] 6 Move `SECURITY-REVIEW.md` into `docs/`
- [x] 7 Ignore `.worktrees/`
- [x] 8 Update the docs that describe the layout
- [x] 9 Split `src/chat/`
- [x] 10 Group the root utilities under `src/shared/`
- [x] 11 Smaller moves and test layout

## Ground rules

1. Move or rename with `git mv` so history follows the file.
2. No behaviour or user-visible text changes.
3. After each step run `npm run lint` and `npm test`. The only failure allowed
   is "chat automatically compacts with available model tools and sends the
   summary on the next question", which fails on the committed tree because of
   work in progress in the main checkout.
4. Find importers with `grep -rn` on the old module name across `src`, `test`,
   `test-support`, `scripts`, `docs` and `esbuild.config.mjs`.

## Steps

### 1 Rename `src/tools/tools.js` to `tool-catalog.js`

The file holds the table of built-in tools, their argument validators and
`getToolDefinitions`. `tools/tools.js` says nothing, and it sits beside
`definitions.js`, `registry.js` and `vault-tools.js`.

### 2 Move `snapshot-file.js` out of `src/chat/`

`SnapshotFile` is generic storage code (two alternating JSON snapshots). It is
used by `chat-queue-store.js` and `chat-session-manager.js`, but knows nothing
about chat. It goes to `src/snapshot-file.js`, next to `plugin-paths.js`.

### 3 Move `model-recommendation.js` to `src/models/`

`recommendModel` suggests a kind of model for a task. Its only caller is
`chat/chat-views.js`; the subject belongs with the other model code.

### 4 Move `mcp/server-panel.js` to `src/settings/`

Its test moves from `test/mcp/` to `test/settings/` with it.

It builds a settings section. The other settings sections (`mcp-panel.js`,
`privacy-panel.js`, `providers-panel.js`) are in `src/settings/`.

### 5 Move `src/format.js` next to its caller

`formatBytes` is one 8-line function with one caller,
`settings/StoragePanel.svelte`. It moves to `src/settings/format.js`. (Merging
it into `controls.js` would mix unrelated code.)

### 6 Move `SECURITY-REVIEW.md` into `docs/`

It is a review report, not a repository policy. Add it to the index in
`docs/README.md`.

### 7 Ignore `.worktrees/`

Plans in `docs/` ask contributors to use `git worktree` under `.worktrees/`.
Add `.worktrees/` to `.gitignore`.

### 8 Update the docs

`docs/development.md` lists where code lives. Update it for steps 1–5, and fix
its line about `src/types.js` once the `answer()` signature plan lands. Add
this plan to `docs/README.md`. Update path mentions in `docs/refactor-plan.md`
only where they name a moved file as a live path.

### 9 Split `src/chat/`

Done. 25 files, `chat-session.js` at 633 lines, Svelte panels mixed with logic.
The layers import downwards only (`ui` → `session` → `loop`):

- `chat/ui/`: the `.svelte` panels and `chat-views.js`
- `chat/session/`: `chat-session.js`, `chat-session-manager.js`,
  `chat-queue-store.js`, `queue-runner.js`, `session-summaries.js`,
  `archive.js`, `chat-attachments.js`, `context-mode.js`,
  `note-privacy-defaults.js`, `tool-display.js`
- `chat/loop/`: `chat-loop.js`, `compaction.js`, `privacy-gate.js`,
  `chat-hooks.js`

`tool-display.js` is in `session/` rather than `ui/`: `chat-session.js` is its
only caller. `queue-runner.js` is in `session/` because it drives the session's
queue. The tests stay flat in `test/chat/`.

### 10 Group the root utilities

Done. `constants.js`, `diagnostics.js`, `json.js`, `plugin-paths.js`,
`snapshot-file.js` and `types.js` are in `src/shared/`. Only `main.js` is left
at the root of `src/`.

### 11 Smaller moves and test layout

Done:

- `test/policy/tool-policy.test.js` is now `policy.test.js`: it covers
  `pii-rules`, `pii-scan` and `tool-policy`, not just the last.
- `test/vault/ocr-paths.test.js` and `ocr-settings.test.js` are now
  `file-text-ocr-paths.test.js` and `file-text-ocr-settings.test.js`; they test
  `src/vault/file-text.js`.

Reviewed and left alone:

- `policy/sensitive-matches-view.js` renders policy matches (it builds on
  `groupMatchesByText` from `pii-scan.js`) and is used by `main.js`,
  `mcp/server-approvals.js`, `retrieval/jobs.js` and the chat panel. No single
  views folder fits, so it stays in `policy/`.
- `privacy-gate.js` moved to `chat/loop/` with the chat split; it is the loop's
  gate, not shared policy.
