# Development

## Requirements

Run:

```bash
npm ci
npm test
```

Use Node.js 18 or newer and an extension-enabled `sqlite3` CLI on `PATH`.

The source modules are in `src/`. `npm run build` runs esbuild with Svelte for the chat and settings panels and generates the git-ignored `main.js` and `re2.wasm` runtime files. `npm test` rebuilds the plugin before running the Node test suite.

SQLite integration tests use the real database and sqlite-vec binary. Obsidian and HTTP services are mocked. Run a manual smoke test in Obsidian with the selected storage backend and model services.

## Manual smoke test

1. Index a small vault.
2. Search and open a note.
3. Try both chat context modes.
4. Restore an archived chat.
5. Generate a wiki page.
6. Rename or delete a note, reindex and verify old results are gone.

## Live OpenRouter tests

`test/openrouter.live.js` calls OpenRouter chat and embeddings with tiny token caps. It is skipped without `OPENROUTER_API_KEY`.

CI passes the `openrouter_sk` repository secret in `.github/workflows/test.yml` for pushes, pull requests and a weekly run. Override models with:

- `OPENROUTER_CHAT_MODEL`
- `OPENROUTER_EMBEDDING_MODEL`

## Obsidian in the devcontainer

Rebuild and reopen the devcontainer after changing its configuration. The setup installs the pinned Linux x64 Obsidian release, a virtual display and browser desktop tools. `npm ci` runs on creation. This setup requires an amd64 container.

The default devcontainer starts without ChromaDB. To use ChromaDB, reopen in the **Obsidian with ChromaDB** devcontainer or Codespace configuration.

```bash
wget -qO- http://chromadb:8000/api/v2/heartbeat
```

In Obsidian Storage settings, select **ChromaDB server**, set the URL to `http://chromadb:8000`, and index the vault.

Run `npm run test:e2e` to build the plugin, launch Obsidian in a virtual display and verify that its chat panel opens.

Run `npm run obsidian:e2e` to keep it open for agent-driven testing, or `npm run obsidian:e2e -- --visible` to show the forwarded noVNC desktop at `http://localhost:6080/vnc.html`. Stop it with Ctrl+C.

The test launch copies the build, RE2 WebAssembly runtime, manifest and styles into `.e2e/vault` and uses a separate profile in `.e2e/config`. Both locations are git-ignored.
