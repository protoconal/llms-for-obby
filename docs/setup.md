# Setup

For local development, copy `.env.example` to `.env` and set `OPENROUTER_API_KEY`. The recommended cheap chat model is `google/gemma-3-4b-it`. `.env` is git-ignored; do not commit API keys. OpenRouter chat and embedding requests add `provider.zdr: true`.

1. Install and start [Ollama](https://ollama.com/) and pull a chat model and an embedding model, for example `ollama pull llama3.2` and `ollama pull nomic-embed-text`.
2. Run `npm ci && npm run build`, or download a release zip. Copy `manifest.json`, `main.js`, `re2.wasm`, and the four generated `7z-*` runtime and license files into `<vault>/.obsidian/plugins/llms-for-obsidian/`, then enable **LLMs for Obsidian** in Obsidian's Community plugins settings.
3. The default **Built-in** vector store needs no setup. It keeps an exact cosine index in `vectors.json` in the plugin folder. Choose another store under Settings -> Storage if needed.
4. Verify model names, endpoints and the collection name. Run **Index vault for retrieval** from the command palette. Switching stores does not migrate data; index again.
5. Open **LLM Chat** from the ribbon or command palette. Use **Generate wiki page from active note** to create a wiki page next to the active note.

Defaults connect to Ollama at `http://127.0.0.1:11434` and ChromaDB at `http://127.0.0.1:8000`. Both services must be reachable from the device running Obsidian. Existing chat and embedding settings are migrated to provider entries.

Under **Providers**, add connections with an API type, base URL, optional bearer token, and model IDs (one per line) for chat and/or embeddings. OpenAI-compatible URLs include `/v1`; for OpenRouter use `https://openrouter.ai/api/v1`. Each connection can reuse its key across multiple models. Select the active models independently in **Chat** and **Embeddings**; per-chat model selection is not yet available. Select another model before removing an active model or provider. Changing embedding models or endpoints requires a separate collection and reindex. Turn off **Vault embeddings** in chat to avoid retrieval.

Development environment variables initialize the legacy connection when provider entries are first created; once saved, edit the provider entry to change its key or endpoint.

## PDF and image extraction

To index and search PDFs and PNG/JPEG images, install `pdftotext` and `pdftoppm` from Poppler plus Tesseract with English language data, and enable **OCR → Include PDFs and images**. On Debian/Ubuntu the packages are `poppler-utils` and `tesseract-ocr`.

By default, the plugin finds each executable on Obsidian's `PATH`. If Obsidian cannot find one, set its individual absolute executable path under **OCR** (for example `/opt/homebrew/bin/tesseract` on macOS, `/usr/bin/pdftotext` on Linux, or `C:\Program Files\Tesseract-OCR\tesseract.exe` on Windows). Enter paths without quotes or arguments; spaces are supported. Windows batch files are not supported. Leave a field blank to use `PATH`. **Test OCR executables** runs their version commands and reports failures; it does not test language data or OCR accuracy. Only configure trusted executables.

Extraction runs locally; indexing sends extracted text to the configured embedding service. Files and extraction output are limited to 64 MiB, and each utility has a two-minute timeout. Reindex after changing the opt-in or executable paths to update existing indexed text; disabling the opt-in prevents binary retrieval immediately and removes old binary chunks on the next index.

## ChromaDB with Docker Compose

With Docker and Docker Compose installed, run:

```bash
docker compose up -d chromadb
```

This starts ChromaDB 1.3.5 on `127.0.0.1:8000`. Check it with:

```bash
curl http://127.0.0.1:8000/api/v2/heartbeat
```

In Obsidian on the same host, select **ChromaDB server** under Settings -> Storage and use the default URL, tenant and database. Index the vault after switching stores.

The server stores data in the `chroma-data` Docker volume:

- `docker compose down` stops it without deleting data.
- `docker compose down -v` stops it and deletes the volume and index.

The endpoint is unauthenticated and bound to host loopback. For Obsidian inside the devcontainer, use the devcontainer configuration described in [Development](development.md).

Use **Test connection** in the Chat or Embeddings tab before indexing. Chat sends a short prompt with a 16-token reply cap; embeddings test document and query requests and report vector dimensions.
