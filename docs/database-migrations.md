# SQLite schema migrations

The SQLite vector store ([`src/retrieval/sqlitestore.js`](../src/retrieval/sqlitestore.js)) versions its database schema. This page explains how the versioning works and how to change the schema safely. Only the SQLite store is covered. The local JSON store and ChromaDB have no schema of their own.

## How it works

- The schema version is stored in the database file itself, in `PRAGMA user_version`. A database created before versioning existed reports `0`.
- `MIGRATIONS` is an ordered array of SQL scripts. Entry `i` moves the schema from version `i` to version `i + 1`, and `SCHEMA_VERSION` is `MIGRATIONS.length`.
- The first query sent to a SQLite background process runs `SQLiteStore.migrate()`:
  1. It reads `PRAGMA user_version`.
  2. If the version is higher than `SCHEMA_VERSION`, it throws and leaves the database untouched. The database was written by a newer plugin release.
  3. If the version equals `SCHEMA_VERSION`, it returns.
  4. Otherwise it logs a `SQLite schema migration` diagnostic and runs `BEGIN IMMEDIATE`, every pending migration, `PRAGMA user_version=<SCHEMA_VERSION>` and `COMMIT` as one script.
- The result is cached as a promise on the server (`server.schema`) and cleared when the process exits or is stopped, or when the migration fails. Each new process therefore checks again, and an up-to-date database costs one `PRAGMA` read per process.
- The `sqlite3` CLI runs with `-bail`, so a failing statement ends the process and SQLite rolls back the open transaction. A failed migration leaves the database at its previous version, and the next request retries it.

## Current versions

| Version | Change |
| --- | --- |
| 1 | `collections` and `chunk_vectors`, with the embedding stored before the text. Moves the legacy `chunks` table over. |
| 2 | Per-note index `chunk_vectors_path`. The `chunk_bits` table (1-bit signatures for the binary prefilter), filled from existing embeddings, and the triggers that keep it in step. |

## Adding a migration

1. **Append** a new script to `MIGRATIONS` with a comment saying what it changes and why. `SCHEMA_VERSION` follows automatically.
2. **Never edit or reorder a migration that has been released.** Databases that already recorded that version will not run it again. To fix a released step, add a new one.
3. **Make every step safe to run more than once.** Databases from before versioning start at `0` and run every step, even if an earlier release already created some objects. Two processes can also both read the old version, and the second then repeats the work after the first commits. Use `IF NOT EXISTS` / `IF EXISTS`, `INSERT OR IGNORE`, or clear and rebuild derived data (as version 2 does with `DELETE FROM chunk_bits`).
4. **Keep everything transactional.** Do not use statements that cannot run inside a transaction or that commit it, such as `VACUUM`, `PRAGMA journal_mode` or `BEGIN`/`COMMIT`. `migrate()` already wraps the scripts.
5. **Derive data in SQL, not by reindexing.** sqlite-vec functions such as `vec_quantize_binary` and `vec_length` are available because the server loads `vec0`. Rebuild derived tables from stored embeddings so users never need to re-embed their vault.
6. **Keep older releases working where you can.** Releases from before versioning ignore `user_version` and run their own `CREATE … IF NOT EXISTS` statements against the new schema. Prefer adding tables, indexes and triggers over renaming or dropping columns those releases still read or write. When a breaking change is unavoidable, it is acceptable that older versioned releases refuse the database.
7. **Update the docs.** Add a row to the table above, and describe user-visible effects in [Storage](storage.md).

Triggers that call sqlite-vec functions need `vec0` loaded. If you inspect or edit a database from a `sqlite3` shell, load it first with `.load <path-to-vec0>`, or writes to `chunk_vectors` will fail.

## Testing

Migration tests live in [`test/retrieval/sqlite.test.js`](../test/retrieval/sqlite.test.js). They build a database at an older version with the `sqlite3` CLI and then open it through `SQLiteStore`. For a new migration, cover:

- a database at the previous version, checking the new objects or data and that `PRAGMA user_version` equals `SCHEMA_VERSION`;
- a pre-versioning (version `0`) database, if the step touches tables that older releases created;
- that existing chunks remain searchable after the upgrade.

The existing test `SQLite schema migrations are versioned, applied from the recorded version and refuse newer databases` checks that a newer database is refused and left unchanged. Run `node --test test/retrieval/sqlite.test.js` for a quick check, then `npm test` and `npm run lint`.
