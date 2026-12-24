# LLMs for Vaults

[![Tests](https://github.com/protoconal/llms-for-vaults/actions/workflows/test.yml/badge.svg)](https://github.com/protoconal/llms-for-vaults/actions/workflows/test.yml)
[![Latest release](https://img.shields.io/github/v/release/protoconal/llms-for-vaults)](https://github.com/protoconal/llms-for-vaults/releases/latest)
[![GitHub stars](https://img.shields.io/github/stars/protoconal/llms-for-vaults)](https://github.com/protoconal/llms-for-vaults/stargazers)
[![License](https://img.shields.io/github/license/protoconal/llms-for-vaults)](LICENSE)

A local-first Obsidian plugin for chat, retrieval-augmented search and wiki page generation. It does not download or run models inside Obsidian. The plugin includes a built-in local vector index; ChromaDB and SQLite are optional advanced backends. **Obsidian desktop 1.11.4 or later is required.**

![A sample note and an illustrative chat in LLMs for Vaults](docs/images/chat-example.png)

*Example using fictional note content and an illustrative response.*

## Features

- Chat with local Ollama models or remote OpenAI-compatible providers.
- Index vault notes for semantic retrieval and generate wiki pages.
- Use a built-in vector store or configure ChromaDB or SQLite.
- Search and read vault notes with model tools, with configurable approval policies.
- Optionally connect external MCP tools and trusted Obsidian subplugin tools.
- Keep processing local by default, with privacy checks and controls for remote endpoints.
- Optionally review outbound requests for sensitive information with a local Ollama DLP reader (`qwen3:4b`).

## Quick start

1. Install [Ollama](https://ollama.com/) and pull a chat model and an embedding model:

   ```bash
   ollama pull llama3.2
   ollama pull nomic-embed-text
   ```

   Ollama must be running on the same device as Obsidian, or use a compatible provider and configure its endpoint in the plugin settings.
2. Install **LLMs for Vaults** from **Settings → Community plugins → Browse**. To install manually instead, download the zip for your platform from [Releases](https://github.com/protoconal/llms-for-vaults/releases/latest) and extract it into `<vault>/.obsidian/plugins/`; confirm `<vault>/.obsidian/plugins/llms-for-vaults/manifest.json` exists. The platform zip also carries the optional SQLite add-on. A source build needs only `main.js`, `manifest.json` and `styles.css` in that folder: run `npm ci && npm run build`.
3. In Obsidian, enable **LLMs for Vaults** under **Settings → Community plugins**.
4. In plugin settings, set the chat and embedding models to `llama3.2` and `nomic-embed-text`. The built-in vector store needs no additional service.
5. Run **Index vault for retrieval** from the command palette, then open **LLM Chat** from the ribbon or command palette.

For provider setup, OCR, ChromaDB, and troubleshooting, see the [setup guide](docs/setup.md).

## Documentation

- [Setup and configuration](docs/setup.md)
- [Features and workflows](docs/features.md)
- [Storage and indexing](docs/storage.md)
- [Privacy and limitations](docs/privacy.md)
- [Development and testing](docs/development.md)
- [Documentation index](docs/README.md)

## How retrieval works

The plugin reads Markdown notes from the vault, splits them into chunks of up to 1,500 characters, embeds them and stores vectors, text and paths in a vector store. Queries are embedded with the same model, and the nearest chunks are supplied to the chat model as reference material.

Use a dedicated collection per vault and embedding model. Switching embedding models or stores requires a new collection and reindexing. See [Storage](docs/storage.md) for backend details.

## Development

Requires Node.js 22.19 or newer. Install dependencies, run the linter and execute the test suite:

```bash
npm ci
npm run lint
npm test
```

`npm test` builds the plugin before running tests. See [Development](docs/development.md) for platform dependencies, live tests and the Obsidian end-to-end test setup.

## Privacy

With the default local endpoints, note content stays on local services. Configuring a remote embedding or chat provider sends the corresponding note text, queries or chat context to that service. Review [Privacy and limitations](docs/privacy.md) before connecting remote providers or tools.

## Disclosures

- **Network use:** only to the chat, embedding, ChromaDB and MCP endpoints you configure (Ollama on this device by default). The plugin has no telemetry and never downloads or updates code or binaries itself.
- **Files outside the vault:** the optional SQLite backend runs a `sqlite3` executable and loads a `sqlite-vec` extension. Both come from your `PATH` or from files you unzip into the plugin folder, and the ones from a release zip are verified against a signed checksum manifest before they run. Optional local OCR and PDF tools run from your `PATH`.
- **Accounts and payment:** none required by the plugin; hosted providers you choose may require their own.

## License

The plugin code is licensed under [Apache 2.0](LICENSE). Project Gutenberg books in the test vault are separate third-party materials, not Apache-licensed; see their [source and licensing information](test/fixtures/README.md).
