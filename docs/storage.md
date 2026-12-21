# Storage

The plugin supports three vector-store backends:

- **Built-in**: stores an exact cosine index in `vectors.json`.
- **ChromaDB server**: uses the ChromaDB v2 HTTP API.
- **SQLite + sqlite-vec**: performs an exact cosine linear scan in `vectors.sqlite3`.

Use a dedicated collection per vault and embedding model. Switching stores or collection settings does not migrate existing data. Create a new collection or reset the collection and reindex.

## Built-in storage

The built-in store needs no external service or dependencies. It keeps note text, chunks and vectors in the plugin folder. The plugin is desktop-only.

## ChromaDB

ChromaDB storage uses the configured URL, tenant and database. Indexing sends non-archive Markdown chunks to the configured embedding endpoint and, when selected, the ChromaDB endpoint.

Reindexing removes stale chunks logically but is not a database vacuum. Back up the database before maintenance and consult the documentation for the installed ChromaDB version.

## SQLite + sqlite-vec desktop setup

SQLite needs the SQLite command-line executable and the pinned sqlite-vec 0.1.9 npm distribution.

1. Install a trusted `sqlite3` CLI with JSON output and loadable extension support (SQLite 3.33 or later), available on the PATH inherited by Obsidian.
2. On macOS, use an extension-enabled SQLite build if the system build disables extension loading.
3. On Windows, install a matching-architecture SQLite CLI and ensure it is on Obsidian's PATH. Restart Obsidian after changing PATH.
4. Copy `package.json` and `package-lock.json` into `<vault>/.obsidian/plugins/llms-for-obsidian/` alongside `main.js`, `re2.wasm`, the generated `7z-*` files and `manifest.json`, then run `npm ci --omit=dev` from that directory.

Alternatively, download a platform release zip that includes the pinned sqlite-vec 0.1.9 packages and unzip it into `<vault>/.obsidian/plugins/`.

SQLite stores note text and embeddings unencrypted in `vectors.sqlite3`. New embeddings are stored as float32 BLOBs; rows written by earlier versions as JSON text remain searchable and are converted when their note is re-indexed. Back it up while Obsidian is closed; deleting the plugin folder removes the index. SQLite rejects reuse of a collection with a different embedding provider, URL, model or vector dimension. Create a new collection and reindex instead.

The plugin keeps one sqlite3 background process per database. It stops when the plugin unloads or Obsidian exits. You can stop it immediately in Settings -> Storage -> SQLite background server -> **Kill server**.

Official sqlite-vec npm packages support Linux and macOS x64/arm64 and Windows x64. Windows arm64 is supported via the `windows-arm64` platform release zip, which bundles `bin/sqlite3.exe` and a compiled `bin/vec0.dll` (manual `npm ci --omit=dev` installs on Windows arm64 do not include a prebuilt sqlite-vec binary). Keep `node_modules/sqlite-vec` and any bundled `bin/` binaries together with the plugin.

## Incremental and scheduled indexing

**Index vault for retrieval** is incremental. It stores each note's `mtime` and `size` in `index-state.json` and re-embeds only changed notes. Removed or renamed paths have their chunks deleted. **Full re-index of vault** ignores fingerprints.

Changing the store, collection, embedding settings or chunking forces a full run. A timer checks every five minutes:

- **Auto-index interval (hours)**: default 1.
- **Full re-index interval (days)**: default 7.
- Set either interval to `0` to disable it.

Scheduling starts only after one successful manual index. A failed run waits for the next interval.

Use **Open LLM indexing jobs** to inspect changed-note jobs, errors and the storage destination for the latest run. The list and destination are kept in memory only and are replaced on the next run.
