# Store Migration Notes

Notes for downgrading the desktop app after a store schema migration. Companion to the
app-binary rollback runbook in [updates.md](updates.md) (the pointer target referenced as
"`docs/` migration notes").

## Current live schema: v7 (forward-only)

Desktop profile stores migrate to v7 on open. The migration adds and backfills durable
document generation tokens used for individual deletion. It preserves document and citation
IDs and their content. Older builds require a pre-upgrade store backup to open the profile.
Both the Node and Python migration ladders apply the live version. New live stores use the
shared v6 bootstrap in `contracts/store.schema.sql` before migrating. Shipped knowledge-pack
indexes continue to use their v3 artifact schema.

What v5 changed (PR #323, issue #281 Workstream E): the derived lexical mirror `chunks_fts`
is rebuilt from `chunks.text` through the shared `normalizeForSearch` contract, and a pending
manifest reconciliation is healed inside the same open. Identity is untouched — `chunks.text`,
chunk ids and `content_hash` stay byte-identical; only the derived mirror and the
reconciliation marker change.

## Downgrade recipe

1. **Reinstall the prior installer** (the one whose `sha256` you can verify against the old
   feed entry — feeds for old releases stay valid). Per-user install; the app code is
   replaced, data is not.
2. **Restore the pre-upgrade store** — this replaces your CURRENT store, so anything written
   since the backup (documents ingested after you upgraded) is NOT in the restored store and
   is gone from this profile once you continue. If that content matters, copy the whole
   current profile directory aside first (or use the app's backup feature) before touching
   anything.
3. With the app fully closed (no running process may hold the store), restore the pre-upgrade
   snapshot the backup holds. The app's own backup copies **only `store.sqlite`** (it
   checkpoints WAL first), so for an app-made backup restore exactly that one file. If your
   backup is a directory copy that also captured `-wal`/`-shm` side files, restore them
   together with the main file — never mix generations: a `-wal` from a DIFFERENT store
   generation replayed over the restored main file silently yields the wrong data (and can
   report a malformed database). When in doubt, restore the main file only and **delete any
   `store.sqlite-wal` / `store.sqlite-shm` left next to it in the profile** before starting
   the app — a leftover live log must never be allowed to replay over the restored database
   (the app's own restore path does exactly this; `desktop/main/backend/store/backup.ts`).
   Checkpointed correctly, the restored store opens unchanged in the prior build.
4. The restored store contains the corpus as of the backup and opens in the prior build.

If no pre-upgrade backup exists, keep the newer application installed. A build
that predates v7 cannot open a v7 store.
