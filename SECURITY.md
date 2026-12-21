# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/protoconal/llms-for-obsidian/security/advisories/new)
instead of opening a public issue. Include the plugin version, steps to reproduce and the impact you expect.

The plugin runs inside Obsidian with access to your vault, so issues involving path traversal, unintended
disclosure of note content to a model or MCP server, bypassed tool approvals or privacy rules, and unsafe handling of
imported archives or MCP schemas are treated as security issues. So are credential exposure and the integrity of the
binaries the plugin runs.

## Handling of secrets and binaries

- API keys and the ChromaDB token are kept in Obsidian's secret storage. The plugin requires Obsidian 1.11.4 or later, which
  provides it; if the API were ever unavailable the keys would remain in the plugin's `data.json` inside the vault, and
  the settings say so.
- Environment variables (`LLM_*_KEY`, `OPENROUTER_API_KEY`) are a testing convenience: they are never saved, and each is
  used only for the endpoint it names.
- Keys are sent only over HTTPS or to loopback hosts, and authenticated streaming requests refuse redirects.
- The plugin verifies `sqlite3` and the sqlite-vec extension from a release zip against a signed SHA-256 manifest
  (Ed25519; the public key is committed in the source) before running or loading them.
  Releases are created as drafts with `SHA256SUMS` and build provenance, and published only after verification.
  `main.js` contains no release-specific data, so it can be rebuilt from source and compared with the release asset.
  See [Storage](docs/storage.md#binary-verification) and [Development](docs/development.md#releasing-to-the-community-directory).
- Local and "private" mean the loopback hosts `localhost`, `127.0.0.1` and `[::1]` everywhere; LAN addresses are
  treated as remote.

## Automated checks

CI runs CodeQL, `npm audit`, dependency review and property-based fuzz tests (`test/fuzz/`). See
[docs/development.md](docs/development.md#fuzzing-and-security-scanning).
