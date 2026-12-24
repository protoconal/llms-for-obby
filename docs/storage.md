# Storage

The plugin supports three vector-store backends:

- **Built-in**: stores an exact cosine index in `vectors.json`.
- **ChromaDB server**: uses the ChromaDB v2 HTTP API.
- **SQLite + sqlite-vec**: ranks a compact binary copy of each embedding, then rescores the best candidates with exact cosine distance in `vectors.sqlite3`.

Use a dedicated collection per vault and embedding model. Switching stores or collection settings does not migrate existing data. Create a new collection or reset the collection and reindex.

## Built-in storage

The built-in store needs no external service or dependencies. It keeps note text, chunks and vectors in the plugin folder. The plugin is desktop-only. If `vectors.json` is damaged (not valid JSON, or chunks that do not match their collection), the plugin reports it instead of quietly starting an empty index; use **Reset collection** on the Storage tab and index again. During long runs, it writes the file at checkpoints at least a minute apart, with longer intervals when writes are slow. It also writes at the end of the run.

## ChromaDB

ChromaDB storage uses the configured URL, tenant and database. Indexing sends non-archive Markdown chunks to the configured embedding endpoint and, when selected, the ChromaDB endpoint.

Reindexing removes stale chunks logically but is not a database vacuum. Back up the database before maintenance and consult the documentation for the installed ChromaDB version.

## SQLite + sqlite-vec desktop setup

SQLite needs the SQLite command-line executable and the pinned sqlite-vec 0.1.9 extension. The plugin never downloads them (Community plugins may not install their own dependencies); if the extension is missing, the SQLite error names the zip in this version's [release](https://github.com/protoconal/llms-for-vaults/releases) to unzip.

1. Install a trusted `sqlite3` CLI with JSON output and loadable extension support (SQLite 3.33 or later), available on the PATH inherited by Obsidian.
2. On macOS, use an extension-enabled SQLite build if the system build disables extension loading.
3. On Windows, install a matching-architecture SQLite CLI and ensure it is on Obsidian's PATH. Restart Obsidian after changing PATH.
4. Copy `package.json` and `package-lock.json` into `<vault>/.obsidian/plugins/llms-for-vaults/` alongside `main.js` and `manifest.json`, then run `npm ci --omit=dev` from that directory.

Alternatively, download the platform zip (`llms-for-vaults-<platform>.zip`) from the release and unzip it into `<vault>/.obsidian/plugins/`. It contains the pinned `sqlite3` CLI and sqlite-vec 0.1.9 under `bin/`, with a signed `bin-checksums.json`. The add-on is independent of the plugin's own files, so a newer plugin accepts an older add-on as long as it carries a valid signature.

SQLite stores note text and embeddings unencrypted in `vectors.sqlite3`. New embeddings are stored as float32 BLOBs; rows written by earlier versions as JSON text remain searchable and are converted when their note is re-indexed. Each row stores its embedding before its text, which roughly halves search time on large indexes; the first time this version opens a database from an earlier one, it moves the rows into that layout in a single transaction (a one-time pause proportional to the index size). An earlier plugin version cannot read the moved index, so downgrading requires a full reindex. Back it up while Obsidian is closed; deleting the plugin folder removes the index. SQLite rejects reuse of a collection with a different embedding provider, URL, model or vector dimension. Create a new collection and reindex instead.

The plugin keeps one sqlite3 background process per database. It stops when the plugin unloads or Obsidian exits. You can stop it immediately in Settings -> Storage -> SQLite background server -> **Kill server**. Search ranks chunk IDs before fetching the matching note text, so large text values stay out of the ranking sort. Each embedding also has a binary signature (one sign bit per dimension) in `chunk_bits`. Search ranks these signatures by Hamming distance, keeps 20 candidates per requested result (at least 100), and rescores only those with exact cosine distance. This is much faster on large indexes, but a relevant chunk with a very different sign pattern can be missed. Turn off Settings -> Storage -> **Binary prefilter** to score every stored embedding with exact cosine distance instead; this takes effect immediately and needs no reindex. Embeddings whose dimension count is not a multiple of 8 cannot be quantized and use the exact scan. Triggers keep `chunk_bits` up to date. The database schema is versioned in `PRAGMA user_version` (currently 2: version 1 is the embedding-first `chunk_vectors` table, version 2 adds `chunk_bits`, its triggers and a per-note index). On first use the plugin applies any pending migrations in a single transaction and records the new version, so an existing index gains its binary signatures automatically and no reindex is needed. A database with a newer schema version than the installed plugin supports is refused rather than modified. Developers changing the schema should read [SQLite schema migrations](database-migrations.md). Because the triggers call sqlite-vec functions, changing `chunk_vectors` from a `sqlite3` shell requires loading the sqlite-vec extension first. Indexing writes float32 embeddings directly without a JSON conversion.

Official sqlite-vec npm packages support Linux and macOS x64/arm64 and Windows x64. Windows arm64 is supported via the `windows-arm64` platform release zip, which bundles `bin/sqlite3.exe` and a compiled `bin/vec0.dll` (manual `npm ci --omit=dev` installs on Windows arm64 do not include a prebuilt sqlite-vec binary). Keep `node_modules/sqlite-vec` and any bundled `bin/` binaries together with the plugin.

If an older plugin build reports a bit/float32 vector type mismatch during search, update the plugin or turn off **Binary prefilter** in **Settings -> Storage**. This error does not require a database reset or reindex.

### Binary verification

Release zips contain `bin-checksums.json`, which lists the SHA-256 of `bin/sqlite3` (or `.exe`) and `bin/vec0.*`, and `bin-checksums.sig`, an Ed25519 signature of that manifest made in the release workflow by a dedicated signing job with a private key kept as a secret of the protected `release` environment. The matching public key is committed in `src/retrieval/addon-public-key.js`, so `main.js` contains no release-specific data and rebuilds identically from source. Before the plugin runs or loads one of these files it checks the signature and the hash, and refuses to continue on an unsigned or wrongly signed manifest, a mismatch or an unlisted file. A `bin/` binary with no manifest at all (a build from source or a manual install) is not trusted: the `sqlite3` on `PATH` and the npm-installed sqlite-vec are used instead. Searching uses a binary Hamming-distance prefilter followed by exact `vec_distance_cosine` rescoring (or, with the prefilter turned off, an exact scan), without a `vec0` index; moving to an indexed `vec0` table would need a schema migration and is not done yet.

To verify a download yourself, run `sha256sum -c SHA256SUMS` next to the release assets and `gh attestation verify <file> --repo protoconal/llms-for-vaults`. See [Development](development.md#releasing-to-the-community-directory) for how releases are built and published. An extension from your own `npm ci` is not covered by the release checksums (it is only checked if the manifest lists it), so treat the plugin folder's `node_modules` as trusted code.

## Incremental and scheduled indexing

**Index vault for retrieval** is incremental. It stores each note's `mtime` and `size` in `index-state.json` and re-embeds only changed notes. Removed or renamed paths have their chunks deleted. **Full re-index of vault** ignores fingerprints.

Changing the store, collection, embedding settings or chunking forces a full run. A timer checks every five minutes:

- **Auto-index interval (hours)**: default 1.
- **Full re-index interval (days)**: default 7.
- Set either interval to `0` to disable it.

Scheduling starts only after one successful manual index. A failed run waits for the next interval.

Use **Open LLM indexing jobs** to inspect changed-note jobs, errors and the storage destination for the latest run. The list and destination are kept in memory only and are replaced on the next run.

A note is **Saving** after embedding while the built-in store waits for or performs its next disk write. It becomes **Completed** after a checkpoint or the final write succeeds. SQLite and ChromaDB complete each note as soon as the store finishes writing it. A run is done when no notes are queued, running or saving and the final index cleanup has finished. The progress bar counts failed, skipped and not-started notes as processed too; check the status counts for how many succeeded.
