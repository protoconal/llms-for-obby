# Development

## Requirements

Run:

```bash
npm ci
npm test
```

Use Node.js 22.19 or newer (CI runs Node 24; `undici` and `fast-check` need at least 22), an extension-enabled `sqlite3` CLI, Poppler (`pdftotext` and `pdftoppm`) and Tesseract with English language data on `PATH`. The latter tools are required for PDF/image extraction tests.

The source modules are in `src/`. `npm run build` runs esbuild with Svelte for the chat and settings panels and generates the git-ignored `main.js`. The bundle is self-contained: the build embeds `re2.wasm` in `main.js` (the Community installer delivers only `main.js`, `manifest.json` and `styles.css`) and fails if the re2-wasm source it patches changes. `npm test` rebuilds the plugin before running the Node test suite.

## Releasing to the Community directory

The plugin `id` (`llms-for-vaults`) must not contain "obsidian", and `scripts/check-manifest.js` enforces the other manifest rules (description, `isDesktopOnly`, `versions.json`, `minAppVersion` of at least 1.11.4). Releases are tagged with the bare manifest version, for example `0.2.0`, with no `v` prefix: the installer downloads the release whose tag equals `manifest.json`'s `version`.

**To release the latest `main` commit, run the `release` workflow** (Actions tab → release → Run workflow, on `main`). Choose `bump` (`patch`, `minor`, `major`, or `none` to release the version already in `manifest.json`), or type an exact `version`, and leave `publish` ticked to publish automatically. It runs `scripts/bump-version.js` (manifest.json, package.json, package-lock.json and versions.json), commits `chore: release x.y.z` to `main`, tags it, makes sure the SQLite binaries exist (below), and then calls the two workflows below directly (pushes made with `GITHUB_TOKEN` do not trigger other workflows). If `main` is protected, allow GitHub Actions to push to it. If bundling or publishing fails, the draft and tag are removed, and the bump stays on `main` so you can run again with `bump` set to `none`. Untick `publish` to stop at the draft and publish later with `publish-release`.

The steps it runs can also be run by hand. Pushing a bare version tag runs the `bundle` workflow, which verifies the tag, prepares each platform's SQLite add-on payload from the attested SQLite binaries, signs each payload's `bin-checksums.json` with the release key, and creates a draft release using the `main.js` built and exercised by `npm test`. The draft holds `main.js`, `manifest.json`, `styles.css`, one complete zip per platform (`scripts/package-release.js`), `SHA256SUMS` and attestations. `publish-release` (given the tag) verifies and publishes it: it re-checks the versions and manifest, requires the release to still be a draft, verifies `SHA256SUMS` and every asset's attestation, and only then publishes. Give the `release` environment required reviewers in the repository settings to make publishing an approved step, and review the draft (try a zip in a vault) before approving. All workflow actions are pinned to full commit SHAs (a test enforces it); update the SHA and its version comment together.

**SQLite binaries.** The `sqlite-binaries` workflow builds the pinned `sqlite3` CLI and sqlite-vec extension for every platform (downloaded or compiled from hash-verified sources), checks on each platform's runner that the CLI loads the extension, and publishes them as one attested `sqlite-binaries.zip` (`<platform>/bin/...`) on a prerelease tagged `sqlite-binaries-<sqlite>-vec<sqlite-vec>-r<revision>`. Releases reuse that zip until a pin changes; the workflow does nothing when the release for its pins already exists. It runs on `main` when its file changes, by hand, and from `release`. To change a SQLite or sqlite-vec version or how the binaries are built, edit the pins in `sqlite-binaries.yml` (bump `BINARIES_REVISION` if the versions stay the same) and update `SQLITE_BINARIES_TAG` (and `SQLITE_VEC_VERSION`) in `bundle.yml` to match; a test checks they agree. `bundle` accepts the zip only after `gh attestation verify` shows it was built by `sqlite-binaries.yml` from `main` on a GitHub-hosted runner, and `scripts/split-sqlite-binaries.js` rejects a zip with a missing or extra platform or a missing binary.

The release workflows (`sqlite-binaries`, `bundle`, `verify-release`, `publish-release`) restore no GitHub Actions caches, neither npm nor native binaries: default-branch caches can be written by any job that runs on `main`, so a poisoned entry could otherwise be signed and attested as part of a release. The binaries are reused only through the attested zip, and each release regenerates the signed checksums, packages the new version and attests the assets.

**Install verification.** Between bundling and publishing, the `release` workflow calls `verify-release` on the draft. On every platform runner it runs `scripts/verify-release.js`, which downloads the assets, checks `SHA256SUMS` and the build attestations, installs `main.js`, `manifest.json` and `styles.css` into a scratch vault as the Community installer would, loads the released plugin, unzips that platform's add-on zip over it and runs the add-on's real `sqlite3` and sqlite-vec through the plugin (a signed manifest is required). The Linux x64 job also rebuilds `main.js` from the tag and requires it to match the release byte for byte. A failure there stops the release before it is published. Run it by hand against any tag, from a checkout of that tag, with `node scripts/verify-release.js --tag 0.2.8 --attestations --rebuild --require-addon` (or run the `verify-release` workflow). `node scripts/obsidian-e2e.mjs --smoke --install-from <dir>` runs the Obsidian GUI smoke test against downloaded assets instead of the local build; it needs the devcontainer's Obsidian and no other running instance, and is not part of CI yet.

The Linux ARM64 add-on builds its `sqlite3` CLI from the hash-verified, pinned SQLite amalgamation and checks that it loads sqlite-vec. Release packaging rejects an add-on missing its platform's `sqlite3` executable.

**One-time signing setup.** Releases need the add-on signing key. Run `node scripts/generate-addon-key.js` (or, where Python 3 is available such as an isolated container, `python3 scripts/generate-addon-key.py`, which needs the `cryptography` package: `pip install cryptography`): it writes the public key into `src/retrieval/addon-public-key.js` (commit it) and prints the private key once. If you ran it somewhere without the repository, the Python version also prints the public key to put in that file. Store the private key as the `ADDON_SIGNING_KEY` secret of the `release` environment (Settings → Environments → release → Environment secrets), not as a repository secret, and give that environment required reviewers. Only the bundle workflow's `sign` job uses it: that job runs for tagged releases only, installs no dependencies, regenerates each platform's checksum manifest from the built add-on and signs it, so build jobs (which run `npm ci` and compile native code) never see the key. A release run therefore waits for an environment approval before signing as well as before publishing. A release fails with a clear message if the secret is missing or does not match the committed public key. Rotating the key needs `--force` and means existing installs stop trusting add-ons signed with the old key, so do it only if the key leaks.

Community plugins may not install or update their own dependencies, so the plugin never downloads the SQLite add-on. `src/retrieval/addon-release.js` detects when the sqlite-vec extension is missing and the SQLite error then names the platform zip in this version's release for the user to unzip.

`npm run lint` runs ESLint over the sources, tests and scripts. Empty `catch` blocks must carry a comment explaining why the error is safe to ignore.

## Source layout

- `src/main.js` wires the Obsidian plugin.
- `src/chat/` is split by layer, and each layer may import only from the ones below it: `ui/` holds the chat views and Svelte panels, `session/` holds session state, the queue, archives, attachments and summaries, and `loop/` holds the chat loop, compaction, the privacy gate and the `answer()` hook contract (`chat-hooks.js`).
- `src/tools/` contains the tool catalog (`tool-catalog.js`), registry, definitions and vault tool handlers; `src/policy/pii-rules.js` owns rule schemas and imports/exports, `src/policy/pii-scan.js` owns privacy matching and redaction, and `src/policy/tool-policy.js` owns tool permissions.
- `src/retrieval/` contains indexing, jobs and vector-store adapters. The SQLite store's schema is versioned; see [SQLite schema migrations](database-migrations.md) before changing it. `src/models/` contains provider requests, limits and embeddings; the plugin shares one `CatalogCache` so the OpenRouter model catalog is fetched at most once an hour.
- `src/settings/` owns the settings UI (including the MCP, privacy, provider and local-server panels) and defaults; `src/vault/` contains shared note search, archive-path filtering and skills.
- Root utility modules such as `src/constants.js`, `src/diagnostics.js`, `src/json.js`, `src/plugin-paths.js`, `src/snapshot-file.js` and `src/types.js` hold shared limits, diagnostics, JSON helpers, plugin paths, snapshot storage and JSDoc types.

Tests in `test/` follow the same responsibility folders, with `test/integration/` for release integration. They share an `obsidian` mock and an in-memory vault through `test-support/` (kept outside `test/` so the test runner does not execute it).

CI runs `npm run obsidian:e2e -- --media-smoke` against Obsidian under Xvfb. The smoke test intercepts image requests and needs no provider credentials. Run the same command locally in the devcontainer.

Pull requests also run the SQLite retrieval and signed-add-on tests against the Linux x64 binaries pinned in `bundle.yml`. CI verifies the binary archive's attestation before use and does not fall back to system SQLite if the archive is missing. When updating pins, the matching binaries release must exist for that check to pass. To reproduce locally with an extracted, verified add-on, prepend its `bin/` directory to `PATH` and set `SQLITE_TEST_BIN_DIR` to that same absolute directory, then run `npm test -- test/retrieval/sqlite.test.js test/integration/verify-release.test.js`.

Run `node --expose-gc scripts/benchmark-indexing.js` to measure indexing with synthetic notes and mock embedding providers. It compares the current indexer with a three-worker prototype for short notes and keeps existing batching for large notes. It checks indexed output and prints median time, request count, peak requests in flight, and sampled heap growth. The mock simulates serialized local inference and overlapping remote latency; it does not call real providers or measure their rate limits.

To opt into the live indexing benchmark, set `LLM_EMBEDDING_URL` to your OpenAI-compatible provider's HTTPS base URL (for example `https://openrouter.ai/api/v1`), set `LLM_EMBEDDING_MODEL` to an embedding model supported by that provider, and supply `LLM_EMBEDDING_KEY` through your shell or secret manager. Then run `npm run test:benchmark:indexing:live`. This is not part of `npm test` and can incur provider charges. It sends only synthetic notes, never reads a vault, and uses smaller fixtures (78 requests for three comparisons if no batches need splitting). It checks that both paths index the same chunks with matching vector dimensions, not necessarily byte-identical vectors. Redirects are refused and the benchmark does not print the key.

## Trusted Obsidian subplugin tools

The host plugin instance exposes a versioned in-process API named
`registerToolProvider`. A subplugin can find it through
`app.plugins.plugins["llms-for-vaults"]` and register stable provider/tool
identities, JSON Schema input definitions and handlers:

```js
const host = this.app.plugins.plugins["llms-for-vaults"];
if (!host || typeof host.registerToolProvider !== "function") {
  throw new Error("LLMs for Vaults tool API is unavailable");
}

const unregister = host.registerToolProvider({
  apiVersion: 1,
  id: "example-notes",
  name: "Example notes",
  tools: [{
    name: "describe_note",
    description: "Return a short description of a note path.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false
    },
    handler: async ({ path }) => `Requested note: ${path}`
  }]
});
this.register(unregister);
```

A complete loadable example is in
[examples/subplugin-example](../examples/subplugin-example/README.md). It
registers a read-only `describe_note` tool and unregisters it with the plugin
lifecycle.

Provider IDs and tool names should remain stable across releases. Model-facing
tool names are generated in a separate namespace; do not depend on those
generated names. The API accepts 1–100 tools per provider and the supported
bounded JSON Schema subset documented under MCP features. Handlers receive
validated arguments and must return a string. The API returns an unregister
function; register it with the subplugin's Obsidian lifecycle so tools disappear
when that subplugin unloads. The host also unregisters all providers when it
unloads. A chat fails clearly if an in-flight call's provider disappears.

Each registered tool remains unavailable until the user enables it in Policy
settings. Its independent Ask policy prompts for every invocation and cannot
be bypassed by the chat-session Ask bypass. Availability, registration
identity, schema snapshot and policy are rechecked before a call. Existing
settings and privacy targets are retained while a provider is temporarily
unavailable.

This is a trusted-code boundary, not a sandbox: registration runs in-process,
and a handler has the Obsidian and JavaScript privileges of its own plugin.
Schema checking limits arguments, not what the handler can do. Users should
only install/register subplugins they trust; approval is an additional
per-call guard, not a security boundary against malicious code.

The reusable [test vault](../test/fixtures/vault/) contains public-domain book imports and synthetic PII notes. Privacy tests scan these fixtures without network access. `npm run test:setup` copies the vault into `.e2e/vault` without overwriting existing fixture files; see [fixture sources](../test/fixtures/README.md) for attribution and licensing. If an optional `test-data/` directory is supplied, EPUBs in it are copied and converted separately.

SQLite integration tests use the real database and sqlite-vec binary. Obsidian and HTTP services are mocked. Run a manual smoke test in Obsidian with the selected storage backend and model services.

## Fuzzing and security scanning

`test/fuzz/` holds property-based tests ([fast-check](https://fast-check.dev/)) for code that handles untrusted input: vault and skill path validation, MCP schema compilation, privacy-rule patterns and scanning, note search, and full-context zip archive import. They run with `npm test`; `npm run test:fuzz` runs only them. Set `FUZZ_RUNS` to search more deeply (the weekly CI `fuzz` job uses 20000) and `FUZZ_SEED` to replay the seed reported by a failing run. Helpers are in `test-support/fuzz.js`. Add a deterministic regression test next to the module's existing tests when a fuzz run finds a bug.

CI also runs CodeQL through GitHub's default code-scanning setup (enabled in the repository settings, so there is no workflow file for it), `npm audit --omit=dev --audit-level=high` (`test.yml`) and dependency review on pull requests (`dependency-review.yml`). Dependabot updates npm packages, Docker and GitHub Actions. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Manual smoke test

1. Index a small vault.
2. Search and open a note.
3. Try both chat context modes.
4. Restore an archived chat.
5. Generate a wiki page.
6. Rename or delete a note, reindex and verify old results are gone.

## Live OpenRouter tests

`test/models/openrouter.live.js` calls OpenRouter chat and embeddings with tiny token caps. It is skipped without `OPENROUTER_API_KEY`.

CI passes the `openrouter_sk` repository secret to the live-test job in `.github/workflows/test.yml` for pushes and the weekly schedule. The live test is skipped for pull requests. Override models with:

- `OPENROUTER_CHAT_MODEL`
- `OPENROUTER_EMBEDDING_MODEL`

## Obsidian in the devcontainer

Rebuild and reopen the devcontainer after changing its configuration. The setup installs the pinned Linux x64 Obsidian release, a virtual display and browser desktop tools. `npm ci` runs on creation. This setup requires an amd64 container.

The shared devcontainer image includes Poppler and Tesseract for local extraction. The default devcontainer starts without ChromaDB. To use ChromaDB, reopen in the **Obsidian with ChromaDB** devcontainer or Codespace configuration.

```bash
wget -qO- http://chromadb:8000/api/v2/heartbeat
```

In Obsidian Storage settings, select **ChromaDB server**, set the URL to `http://chromadb:8000`, and index the vault.

Run `npm run test:e2e` to build the plugin, launch Obsidian in a virtual display and verify that its chat panel opens.

Run `npm run obsidian:e2e` to keep it open for agent-driven testing, or `npm run obsidian:e2e -- --visible` to show the forwarded noVNC desktop at `http://localhost:6080/vnc.html`. Stop it with Ctrl+C.

The devcontainer starts its desktop with `scripts/start-vnc.sh` (Xvfb, fluxbox, x11vnc, then noVNC, each step waiting for the previous one plus a short pause; set `VNC_STEP_DELAY` to change the pause, default 1 second). `scripts/keep-vnc-stack.sh` runs as a watchdog and restarts Xvfb, fluxbox or x11vnc if one exits. If the desktop looks wrong, run `bash scripts/start-vnc.sh` again; it only starts what is missing. Both devcontainer configurations run an init process (`init: true`) so exited processes are reaped rather than left as zombies.

The test launch copies the build, RE2 WebAssembly runtime, manifest and styles into `.e2e/vault` and uses a separate profile in `.e2e/config`. Both locations are git-ignored.
