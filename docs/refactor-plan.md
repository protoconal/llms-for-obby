# Remaining refactor decisions

The structural refactor work described in earlier revisions is complete. The
items below are intentionally unimplemented because they need an owner
decision or are coupled to test-surface changes.

## Code with no current production caller

Either delete the code and its tests or wire it into the UI:

- `SubpluginToolRegistry.providerList`
- `ModelClient.limitWarnings`
- the `noteDefaults` and `sessionToolPolicies` fields built in
  `ChatPanel.svelte` and never read
- the branch in `compactConversation` that accepts a function as `options`
- `scripts/convert-epub.js`, a stub that copies the file; the pipeline uses
  `scripts/convert-epub.py`

## Test-only exports

The test-only export surface and bundle-backed re-exports should be removed
after feature tests migrate to their owning source modules.

- Inventory `module.exports.test` in `src/main.js` and imports of
  `LLMPlugin.test`, `Plugin.test`, `src/chat/chat.js`, and
  `src/models/models.js`.
- Split test imports from `test-support/plugin-harness.js` without removing
  the built-bundle smoke-test capability.
- Import settings and model behavior from `src/settings/settings.js`,
  `src/models/http.js`, `src/models/limits.js`, and the owning model modules.
- Import chat behavior from `src/chat/session/`, `src/chat/loop/`, and
  `src/chat/ui/` instead of bundle or facade exports.
- Import retrieval and vault behavior from their owning modules.
- Remove `module.exports.test` and delete chat/model facade modules only after
  confirming there are no production or compatibility callers.
- Retain one focused bundle smoke test. Keep feature behavior in
  source-module tests.

