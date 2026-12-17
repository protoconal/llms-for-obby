# LLMs for Obsidian

A local-first Obsidian plugin for chat, retrieval-augmented search and wiki page generation. It does not download or run models inside Obsidian.

The plugin includes a built-in local vector index. ChromaDB and SQLite are optional advanced backends. The plugin is desktop-only.

## Documentation

- [Documentation index](docs/README.md)
- [Setup](docs/setup.md)
- [Features](docs/features.md)
- [Storage](docs/storage.md)
- [Development](docs/development.md)
- [Privacy and limitations](docs/privacy.md)

## Architecture

The plugin reads Markdown notes from the vault, splits them into chunks, embeds them and stores vectors, text and paths in a vector store. Queries are embedded with the same model, and the nearest chunks are supplied to the chat model as reference material.

`KnowledgeBase` uses `list()`, `upsert(chunks, vectors)`, `delete(ids)` and `search(vector, limit)`. `ChromaStore` implements it through the ChromaDB v2 HTTP API. `SQLiteStore` uses SQLite and sqlite-vec. `ModelClient` supports Ollama and OpenAI-compatible chat and embedding APIs independently.

Use a dedicated collection per vault and embedding model. Switching embedding models or stores requires a new collection and reindexing. See [Storage](docs/storage.md) for backend details.
