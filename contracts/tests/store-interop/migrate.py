#!/usr/bin/env python
"""migrate.py — Python-side migration ladder for the B5 store (issue #63).

Establishes the migration pattern B6 (#64) extends: migrate(conn) reads
meta.schema_version and advances the store through the version ladder. v1
was the initial schema. v2 (D4/#80) finalizes the links table (adds
pack_id/rank/computed_at); the v1 table was a write-free reserved shape, so
the 1->2 step drops and recreates it losslessly. v3 (C3/#70) makes the packs
table per-version — PK (id, version) with active/install_path — and drops the
inert docs.pack_id FK by re-creating docs with the v3 DDL. v4 (#278) adds
the doc_claims table, backfills one claim per docs row from docs.pack_id,
and reconciles additional pack claims from every ACTIVE pack's retained
manifest (pack.json at the stored absolute install_path), stamping
meta.doc_claims_reconciled 'pending' while any active manifest is unreadable
and re-attempting the pass on every migrate() entry. The DDL mirrors
contracts/store.schema.sql and the Node ladder in
desktop/main/backend/store/migrate.ts — the store-interop suite proves the
two runtimes agree.

Self-test CLI (consumed by the c3-schema-migration test): `python migrate.py
--selftest` builds a v2-shaped store in a temp dir, migrates it to v5, and
asserts the v3 packs shape/row mapping, the v4 claims backfill, and the v5
normalized FTS rebuild; exits 0
on agreement.
"""

import contextlib
import io
import json
import re
import sqlite3
import tempfile
import uuid
from pathlib import Path

from normalize_search import normalize_search

CURRENT_SCHEMA_VERSION = 7

# Shape mirror of contracts/store.schema.sql's links definition (v2).
_LINKS_V2_DDL = """
CREATE TABLE links (
    chunk_id    TEXT NOT NULL REFERENCES chunks(id),
    slide_id    TEXT NOT NULL,
    pack_id     TEXT,
    score       REAL NOT NULL,
    rank        INTEGER NOT NULL,
    computed_at TEXT NOT NULL,
    PRIMARY KEY (chunk_id, slide_id)
)
"""

# Shape mirror of contracts/store.schema.sql's packs definition (v3).
_PACKS_V3_DDL = """
CREATE TABLE packs_v3 (
    id           TEXT NOT NULL,
    version      TEXT NOT NULL,
    name         TEXT NOT NULL,
    published_at TEXT,
    source_class TEXT NOT NULL,
    active       INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
    install_path TEXT,
    supersedes   TEXT,
    PRIMARY KEY (id, version)
)
"""

# Shape mirror of contracts/store.schema.sql's docs definition (v3).
_DOCS_V3_DDL = """
CREATE TABLE docs_v3 (
    id           TEXT PRIMARY KEY,
    source_class TEXT NOT NULL,
    path         TEXT NOT NULL,
    sha256       TEXT NOT NULL,
    title        TEXT,
    published_at TEXT,
    pack_id      TEXT
)
"""

# Shape mirror of contracts/store.schema.sql's doc_claims definition (v4).
_DOC_CLAIMS_V4_DDL = """
CREATE TABLE doc_claims (
    doc_id     TEXT NOT NULL,
    claimant   TEXT NOT NULL,
    PRIMARY KEY (doc_id, claimant)
)
"""


def _read_schema_version(conn: sqlite3.Connection) -> int:
    row = conn.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
    if row is None:
        raise RuntimeError(
            "store is missing meta.schema_version; apply contracts/store.schema.sql first"
        )
    try:
        return int(row[0])
    except (TypeError, ValueError) as exc:
        raise RuntimeError(
            f"meta.schema_version is not an integer: {row[0]!r}"
        ) from exc


def _migrate_v2_to_v3(conn: sqlite3.Connection) -> None:
    """v2 -> v3 (C3/#70): per-version packs + lifecycle columns; docs loses its
    inert packs FK. Row mapping mirrors desktop/main/backend/store/migrate.ts:
    active=1 (a v2 packs row was a live install), install_path=NULL, supersedes
    normalized to a JSON array (scalar ids wrapped; NULL preserved).

    The FK pragma flip mirrors the Node ladder: sqlite3 leaves foreign_keys
    OFF by default (better-sqlite3 too — neither driver issues the pragma)
    and the restructure drops parent tables, so both runtimes ensure FK
    checks are OFF for the duration (official SQLite schema-change
    procedure). This mirror restores the pragma's prior value; the Node
    ladder leaves FKs ON for the connection that ran the migration
    (recorded divergence — see store/migrate.ts)."""
    was_on = conn.execute("PRAGMA foreign_keys").fetchone()[0]
    if was_on:
        conn.execute("PRAGMA foreign_keys = OFF")
    try:
        _migrate_v2_to_v3_inner(conn)
    finally:
        if was_on:
            conn.execute("PRAGMA foreign_keys = ON")


def _migrate_v2_to_v3_inner(conn: sqlite3.Connection) -> None:
    with conn:
        conn.execute(_PACKS_V3_DDL)
        rows = conn.execute(
            "SELECT id, version, name, published_at, source_class, supersedes FROM packs"
        ).fetchall()
        for pack_id, version, name, published_at, source_class, supersedes in rows:
            if supersedes is None or (
                isinstance(supersedes, str) and supersedes.startswith("[")
            ):
                normalized = supersedes
            else:
                normalized = json.dumps([str(supersedes)])
            conn.execute(
                "INSERT INTO packs_v3 (id, version, name, published_at, source_class,"
                " active, install_path, supersedes) VALUES (?, ?, ?, ?, ?, 1, NULL, ?)",
                (pack_id, version, name, published_at, source_class, normalized),
            )
        conn.execute("DROP TABLE packs")
        conn.execute("ALTER TABLE packs_v3 RENAME TO packs")

        conn.execute(_DOCS_V3_DDL)
        conn.execute(
            "INSERT INTO docs_v3 (id, source_class, path, sha256, title, published_at,"
            " pack_id) SELECT id, source_class, path, sha256, title, published_at,"
            " pack_id FROM docs"
        )
        conn.execute("DROP INDEX IF EXISTS docs_sha256_uq")
        conn.execute("DROP TABLE docs")
        conn.execute("ALTER TABLE docs_v3 RENAME TO docs")
        conn.execute("CREATE UNIQUE INDEX docs_sha256_uq ON docs(sha256)")
        conn.execute("UPDATE meta SET value = '3' WHERE key = 'schema_version'")


def _read_pack_manifest_or_none(install_path: str):
    """Read an installed pack's retained pack.json from its stored absolute
    install_path (the Node twin never recomputes the path either). Returns
    None when the manifest is missing, unparseable, or malformed."""
    try:
        raw = (Path(install_path) / "pack.json").read_text(encoding="utf-8")
        parsed = json.loads(raw)
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get("docs"), list):
        return None
    return parsed


def _reconcile_doc_claims_locked(conn: sqlite3.Connection) -> bool:
    """Reconcile pack claims from every ACTIVE pack's retained manifest: for
    each listed doc sha, resolve docs.id by content hash and INSERT OR IGNORE
    the (doc_id, 'pack:<id>') claim. Inactive versions and NULL-install_path
    rows (packtool wholesale rows with no managed folder) contribute nothing.
    Returns True when any active manifest was unreadable (pending marker)."""
    pending = False
    rows = conn.execute(
        "SELECT id, version, install_path FROM packs WHERE active = 1"
    ).fetchall()
    for pack_id, _version, install_path in rows:
        if not isinstance(install_path, str) or not install_path:
            continue
        manifest = _read_pack_manifest_or_none(install_path)
        if manifest is None:
            pending = True
            continue
        claimant = f"pack:{pack_id}"
        for entry in manifest["docs"]:
            if not isinstance(entry, dict):
                continue
            sha = entry.get("sha256")
            if not isinstance(sha, str):
                continue
            doc = conn.execute(
                "SELECT id FROM docs WHERE sha256 = ?", (sha,)
            ).fetchone()
            if doc is None:
                doc = conn.execute(
                    "SELECT id FROM docs WHERE sha256 = ?", (sha.lower(),)
                ).fetchone()
            if doc is not None:
                conn.execute(
                    "INSERT OR IGNORE INTO doc_claims (doc_id, claimant)"
                    " VALUES (?, ?)",
                    (doc[0], claimant),
                )
    return pending


def _stamp_reconciled(conn: sqlite3.Connection, pending: bool) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES"
        " ('doc_claims_reconciled', ?)",
        ("pending" if pending else "done",),
    )


def _reconcile_doc_claims(conn: sqlite3.Connection) -> None:
    """Reconciliation re-attempt for stores already at v4: runs on EVERY
    migrate() entry so a store that migrated while an active manifest was
    unreadable heals on the next open. Idempotent."""
    with conn:
        _stamp_reconciled(conn, _reconcile_doc_claims_locked(conn))


def _migrate_v3_to_v4(conn: sqlite3.Connection) -> None:
    """v3 -> v4 (#278): create doc_claims, backfill one claim per docs row
    from its recorded owner, then reconcile pack claims from every ACTIVE
    pack's retained manifest inside the same transaction and stamp the
    marker. Row mapping mirrors desktop/main/backend/store/migrate.ts."""
    with conn:
        conn.execute(_DOC_CLAIMS_V4_DDL)
        conn.execute(
            "INSERT OR IGNORE INTO doc_claims (doc_id, claimant)"
            " SELECT id, 'pack:' || pack_id FROM docs WHERE pack_id IS NOT NULL"
        )
        conn.execute(
            "INSERT OR IGNORE INTO doc_claims (doc_id, claimant)"
            " SELECT id, 'user' FROM docs WHERE pack_id IS NULL"
        )
        _stamp_reconciled(conn, _reconcile_doc_claims_locked(conn))
        conn.execute("UPDATE meta SET value = '4' WHERE key = 'schema_version'")


def _migrate_v4_to_v5(conn: sqlite3.Connection) -> None:
    """v4 -> v5 (#281): rebuild the derived lexical mirror chunks_fts from
    chunks.text through normalize_search so variant text (Word optional
    hyphens, zero-width characters, ligatures, fullwidth forms) is found by
    plain typed queries. Identity is untouched: chunks.text, chunk ids and
    content_hash are byte-identical (ADR-0004); only mirror rows change.
    Row mapping mirrors desktop/main/backend/store/migrate.ts, including its
    pr323-review recovery: a corrupt FTS vtab (DELETE raises) is recovered by
    drop + recreate + repopulate, never propagated to store deletion."""
    try:
        _rebuild_chunks_fts_normalized(conn)
    except sqlite3.DatabaseError:
        _recover_chunks_fts(conn)
        return
    with conn:
        # Heal a pending manifest reconciliation in the same open (mirrors the
        # v3->v4 step; without this a v4 store with doc_claims_reconciled
        # 'pending' healed one open later than before - impl-review r1).
        _stamp_reconciled(conn, _reconcile_doc_claims_locked(conn))


_CHUNKS_FTS_DDL = (
    "CREATE VIRTUAL TABLE chunks_fts USING fts5 (chunk_id UNINDEXED, text)"
)


def _rebuild_chunks_fts_normalized(conn: sqlite3.Connection) -> None:
    with conn:
        conn.execute("DELETE FROM chunks_fts")
        cursor = conn.execute("SELECT id, text FROM chunks ORDER BY rowid")
        while True:
            batch = cursor.fetchmany(1000)
            if not batch:
                break
            for row_id, text in batch:
                conn.execute(
                    "INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)",
                    (row_id, normalize_search(text)),
                )
        conn.execute("UPDATE meta SET value = '5' WHERE key = 'schema_version'")


def _recover_chunks_fts(conn: sqlite3.Connection) -> None:
    """Drop + recreate + repopulate the damaged mirror; worst case a degraded
    lexical mirror, never the corpus (mirrors migrate.ts recoverChunksFts).
    Raises only if the database file itself is unusable (even the v5 stamp
    fails) — plain mirror damage never does. The repopulation is paged like
    the in-place rebuild, and the fatal fallback stamps v5 from a clean
    transaction state."""
    try:
        with conn:
            conn.execute("DROP TABLE IF EXISTS chunks_fts")
            conn.execute(_CHUNKS_FTS_DDL)
            try:
                # Paged like the in-place rebuild: a large corpus must not
                # materialize every chunk row inside the write transaction.
                cursor = conn.execute("SELECT id, text FROM chunks ORDER BY rowid")
                while True:
                    batch = cursor.fetchmany(1000)
                    if not batch:
                        break
                    for row_id, text in batch:
                        conn.execute(
                            "INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)",
                            (row_id, normalize_search(text)),
                        )
            except sqlite3.DatabaseError as repopulate_error:
                print(
                    f"[trainingapp] chunks_fts repopulation incomplete after FTS "
                    f"corruption ({repopulate_error}); lexical recall is degraded "
                    "until the affected documents are re-ingested"
                )
            conn.execute("UPDATE meta SET value = '5' WHERE key = 'schema_version'")
        print(
            "[trainingapp] chunks_fts was corrupt and could not be rebuilt in place; "
            "the mirror was dropped and recreated from chunks.text. Identity tables "
            "are untouched."
        )
    except sqlite3.DatabaseError as fatal_error:
        print(
            f"[trainingapp] chunks_fts recovery failed ({fatal_error}); stamping "
            "schema v5 with a degraded lexical mirror - the corpus is preserved"
        )
        with conn:
            conn.execute("UPDATE meta SET value = '5' WHERE key = 'schema_version'")


# v6 is the shared bootstrap for live stores and pack indexes. Mirror the
# Node live migration without introducing this table into pack artifacts.
_V7_UUID4_SQL = """
lower(hex(randomblob(4))) || '-' ||
    lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
    substr('89ab', (random() & 3) + 1, 1) ||
    substr(lower(hex(randomblob(2))), 2, 3) || '-' ||
    lower(hex(randomblob(6)))
"""
_V7_DOCUMENT_GENERATIONS_DDL = """
CREATE TABLE document_generations (
    doc_id TEXT PRIMARY KEY NOT NULL,
    generation TEXT NOT NULL UNIQUE DEFAULT (__UUID4__),
    CHECK (
        length(generation) = 36
        AND substr(generation, 9, 1) = '-'
        AND substr(generation, 14, 1) = '-'
        AND substr(generation, 19, 1) = '-'
        AND substr(generation, 24, 1) = '-'
        AND substr(generation, 15, 1) = '4'
        AND substr(generation, 20, 1) IN ('8', '9', 'a', 'b')
        AND length(replace(generation, '-', '')) = 32
        AND replace(generation, '-', '') NOT GLOB '*[^0-9a-f]*'
    )
);

INSERT INTO document_generations (doc_id) SELECT id FROM docs;

CREATE TRIGGER document_generations_add
AFTER INSERT ON docs
BEGIN
    INSERT INTO document_generations (doc_id) VALUES (NEW.id);
END;

CREATE TRIGGER document_generations_remove
AFTER DELETE ON docs
BEGIN
    DELETE FROM document_generations WHERE doc_id = OLD.id;
END;

CREATE TRIGGER document_generations_acquire_user
AFTER INSERT ON doc_claims
WHEN NEW.claimant = 'user'
BEGIN
    UPDATE document_generations SET generation = __UUID4__ WHERE doc_id = NEW.doc_id;
END;

CREATE TRIGGER document_generations_release_user
AFTER DELETE ON doc_claims
WHEN OLD.claimant = 'user'
BEGIN
    UPDATE document_generations SET generation = __UUID4__ WHERE doc_id = OLD.doc_id;
END;
"""


def _migrate_v6_to_v7(conn: sqlite3.Connection) -> None:
    with conn:
        if not conn.in_transaction:
            conn.execute("BEGIN IMMEDIATE")
        ddl = _V7_DOCUMENT_GENERATIONS_DDL.replace("__UUID4__", _V7_UUID4_SQL.strip())
        statement = ""
        # sqlite3.execute preserves this transaction, unlike executescript.
        # Complete statements include their full trigger bodies.
        for line in ddl.splitlines(keepends=True):
            statement += line
            if sqlite3.complete_statement(statement):
                conn.execute(statement)
                statement = ""
        if statement.strip():
            raise RuntimeError("Incomplete live document-generation migration")
        conn.execute("UPDATE meta SET value = '7' WHERE key = 'schema_version'")


def migrate(conn: sqlite3.Connection) -> int:
    """Bring the store to CURRENT_SCHEMA_VERSION. Returns the final version.

    Future versions extend this ladder; a store from the future (version >
    CURRENT) fails loud instead of guessing.
    """
    version = _read_schema_version(conn)
    if version > CURRENT_SCHEMA_VERSION:
        raise RuntimeError(
            f"store schema_version {version} is newer than "
            f"this code understands ({CURRENT_SCHEMA_VERSION})"
        )
    if version < 2:
        # v1 -> v2: finalize the links table (was a write-free reserved shape).
        with conn:
            conn.execute("DROP INDEX IF EXISTS links_slide_id_idx")
            conn.execute("DROP TABLE IF EXISTS links")
            conn.execute(_LINKS_V2_DDL)
            conn.execute("CREATE INDEX links_slide_id_idx ON links(slide_id)")
            conn.execute("UPDATE meta SET value = '2' WHERE key = 'schema_version'")
    if version < 3:
        _migrate_v2_to_v3(conn)
    if version < 4:
        _migrate_v3_to_v4(conn)
    if version < 5:
        _migrate_v4_to_v5(conn)
    else:
        # Stores already at v5 re-attempt the manifest reconciliation on
        # every migrate() entry (heals a pending store).
        _reconcile_doc_claims(conn)
    if version < 6:
        with conn:
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            conn.execute('ALTER TABLE chunks ADD COLUMN page_number INTEGER')
            conn.execute("UPDATE meta SET value = '6' WHERE key = 'schema_version'")
    if version < 7:
        _migrate_v6_to_v7(conn)
    return _read_schema_version(conn)


def _selftest() -> int:
    """Migrate a v2 store and verify row mapping and durable generations."""
    # The shared schema still seeds v6. Live stores apply v7 in both
    # ladders, while pack indexes use only the common bootstrap DDL.
    schema_path = Path(__file__).resolve().parents[2] / "store.schema.sql"
    seed_match = re.search(
        r"\('schema_version',\s*'(\d+)'\)", schema_path.read_text(encoding="utf-8")
    )
    if seed_match is None:
        raise RuntimeError(f"meta.schema_version seed not found in {schema_path}")
    seed = int(seed_match.group(1))
    if seed != 6:
        raise RuntimeError(
            f"SCHEMA-BUMP-CONTRACT: expected the shared v6 bootstrap, found {seed}"
        )
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "selftest.sqlite"
        conn = sqlite3.connect(str(db_path))
        # issue #100 item 2: explicit pragmas on this runtime's open path
        # (mirrors sqlite-store.ts / run_interop.connect_with_vec), with
        # read-back verification of the best-effort WAL conversion.
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA journal_mode = WAL")
        mode = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower()
        if mode != "wal":
            conn.close()
            raise RuntimeError(
                f"PRAGMA journal_mode could not be set to wal (got {mode!r})"
            )
        try:
            # Minimal v2 store: meta (version 2), packs (v2 shape), docs (v2
            # shape with the FK that v3 drops), plus the tables the v3 step
            # does not touch (empty links suffices for the ladder).
            conn.executescript(
                """
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT INTO meta (key, value) VALUES ('schema_version', '2');
                CREATE TABLE packs (
                    id           TEXT PRIMARY KEY,
                    name         TEXT NOT NULL,
                    version      TEXT NOT NULL,
                    published_at TEXT,
                    source_class TEXT NOT NULL,
                    supersedes   TEXT REFERENCES packs(id)
                );
                CREATE TABLE docs (
                    id           TEXT PRIMARY KEY,
                    source_class TEXT NOT NULL,
                    path         TEXT NOT NULL,
                    sha256       TEXT NOT NULL,
                    title        TEXT,
                    published_at TEXT,
                    pack_id      TEXT REFERENCES packs(id)
                );
                CREATE TABLE chunks (
                    id           TEXT PRIMARY KEY,
                    doc_id       TEXT NOT NULL REFERENCES docs(id),
                    chunk_index  INTEGER NOT NULL,
                    text         TEXT NOT NULL,
                    content_hash TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE chunks_fts USING fts5 (chunk_id UNINDEXED, text);
                INSERT INTO packs (id, name, version, published_at, source_class, supersedes)
                VALUES ('p1', 'Pack One', '1.0.0', NULL, 'bundled', NULL),
                       ('p2', 'Pack Two', '2.0.0', NULL, 'training', 'p1');
                INSERT INTO docs (id, source_class, path, sha256, title, published_at, pack_id)
                VALUES ('packaged-doc', 'bundled', 'docs/p.json', 'aaa111', 'P', NULL, 'p1'),
                       ('user-doc', 'general', 'notes.txt', 'bbb222', 'U', NULL, NULL);
                INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash)
                VALUES ('variant-chunk', 'user-doc', 0, 'ef­ficacy he​moglobin', 'v1'),
                       ('plain-chunk', 'user-doc', 1, 'plain protocol text', 'v2');
                INSERT INTO chunks_fts (chunk_id, text)
                SELECT id, text FROM chunks;
                """
            )
            conn.commit()
            final = migrate(conn)
            assert final == 7, f"expected final version 7, got {final}"
            cols = [
                row[1] for row in conn.execute("PRAGMA table_info(packs)").fetchall()
            ]
            assert cols == [
                "id",
                "version",
                "name",
                "published_at",
                "source_class",
                "active",
                "install_path",
                "supersedes",
            ], f"unexpected packs columns: {cols}"
            pk = [
                row[1]
                for row in conn.execute("PRAGMA table_info(packs)").fetchall()
                if row[5]
            ]
            assert pk == ["id", "version"], f"unexpected packs PK: {pk}"
            rows = conn.execute(
                "SELECT id, version, active, install_path, supersedes FROM packs ORDER BY id"
            ).fetchall()
            assert rows[0] == ("p1", "1.0.0", 1, None, None), rows[0]
            # Legacy scalar supersedes 'p1' wraps into a JSON array.
            assert rows[1][4] == '["p1"]', rows[1]
            doc_cols = [
                row[1] for row in conn.execute("PRAGMA table_info(docs)").fetchall()
            ]
            assert doc_cols == [
                "id",
                "source_class",
                "path",
                "sha256",
                "title",
                "published_at",
                "pack_id",
            ], f"unexpected docs columns: {doc_cols}"
            version = _read_schema_version(conn)
            assert version == 7, version
            generations = conn.execute(
                "SELECT doc_id, generation FROM document_generations ORDER BY doc_id"
            ).fetchall()
            assert [row[0] for row in generations] == [
                row[0] for row in conn.execute("SELECT id FROM docs ORDER BY id")
            ]
            assert generations
            for doc_id, token in generations:
                parsed = uuid.UUID(token)
                assert parsed.version == 4 and str(parsed) == token, doc_id
            assert migrate(conn) == 7
            assert conn.execute(
                "SELECT doc_id, generation FROM document_generations ORDER BY doc_id"
            ).fetchall() == generations
            # v4 claims backfill: every docs row carries exactly the claim its
            # recorded owner implies ('pack:<id>' / 'user'); doc_claims keys on
            # docs.id (PC-3), not the sha. The active packs have NULL
            # install_path (v2 rows map to install_path=NULL), so the manifest
            # reconciliation pass is vacuously complete -> 'done'.
            claim_cols = [
                row[1]
                for row in conn.execute("PRAGMA table_info(doc_claims)").fetchall()
            ]
            assert claim_cols == ["doc_id", "claimant"], claim_cols
            claims = conn.execute(
                "SELECT doc_id, claimant FROM doc_claims ORDER BY claimant"
            ).fetchall()
            assert claims == [("packaged-doc", "pack:p1"), ("user-doc", "user")], claims
            reconciled = conn.execute(
                "SELECT value FROM meta WHERE key = 'doc_claims_reconciled'"
            ).fetchone()
            assert reconciled == ("done",), reconciled
            # v5 (#281): the mirror rebuilds normalized from the raw variant
            # rows seeded above; identity (chunks.text / content_hash) is
            # byte-identical.
            fts_rows = conn.execute(
                "SELECT chunk_id, text FROM chunks_fts ORDER BY rowid"
            ).fetchall()
            assert fts_rows == [
                ("variant-chunk", "efficacy hemoglobin"),
                ("plain-chunk", "plain protocol text"),
            ], fts_rows
            print("selftest OK: v2 -> v5 ladder agrees with the Node mirror")
            return 0
        finally:
            conn.close()


def _selftest_v4_pending() -> int:
    """Issue #324 AC2 twin leg: a store BORN at v4 carrying
    doc_claims_reconciled='pending' is healed inside the v4->v5 step
    (_stamp_reconciled(_reconcile_doc_claims_locked(conn)) in
    _migrate_v4_to_v5) in the SAME open, mirroring the desktop leg in
    c3-schema-migration.test.ts. Two sub-legs: readable manifest -> 'done'
    inside the same open; unreadable manifest -> stays 'pending' through the
    v5 step, then heals on a reopen through the already-v5 reconcile."""
    import hashlib
    import tempfile

    sha = hashlib.sha256("v4-pending doc bytes".encode("utf-8")).hexdigest()
    with tempfile.TemporaryDirectory() as tmp:
        pack_dir = Path(tmp) / "managed" / "pack-a" / "1.0.0"
        pack_dir.mkdir(parents=True)
        db_path = Path(tmp) / "v4pending.sqlite"
        conn = sqlite3.connect(str(db_path))
        try:
            # Direct v4 construction: schema v5 DDL minus doc_claims (added
            # here with the v4 backfill rows), version dialled back to 4, and
            # the pending stamp written directly.
            conn.executescript(
                """
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE packs (
                    id           TEXT NOT NULL,
                    version      TEXT NOT NULL,
                    name         TEXT NOT NULL,
                    published_at TEXT,
                    source_class TEXT NOT NULL,
                    active       INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
                    install_path TEXT,
                    supersedes   TEXT,
                    PRIMARY KEY (id, version)
                );
                CREATE TABLE docs (
                    id           TEXT PRIMARY KEY,
                    source_class TEXT NOT NULL,
                    path         TEXT NOT NULL,
                    sha256       TEXT NOT NULL,
                    title        TEXT,
                    published_at TEXT,
                    pack_id      TEXT REFERENCES packs(id)
                );
                CREATE TABLE chunks (
                    id           TEXT PRIMARY KEY,
                    doc_id       TEXT NOT NULL REFERENCES docs(id),
                    chunk_index  INTEGER NOT NULL,
                    text         TEXT NOT NULL,
                    content_hash TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE chunks_fts USING fts5 (chunk_id UNINDEXED, text);
                """
            )
            conn.execute(_DOC_CLAIMS_V4_DDL)
            conn.execute(
                "INSERT INTO packs (id, version, name, published_at, source_class,"
                " active, install_path, supersedes) VALUES"
                " ('pack-a', '1.0.0', 'Pack A', '2026-01-01T00:00:00Z',"
                " 'bundled', 1, ?, NULL)",
                (str(pack_dir),),
            )
            conn.execute(
                "INSERT INTO docs (id, source_class, path, sha256, title,"
                " published_at, pack_id) VALUES"
                " ('doc-1', 'bundled', 'docs/shared-0.json', ?, 'Seed', NULL, 'pack-a')",
                (sha,),
            )
            conn.execute(
                "INSERT OR IGNORE INTO doc_claims (doc_id, claimant)"
                " VALUES ('doc-1', 'pack:pack-a')"
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES"
                " ('doc_claims_reconciled', 'pending')"
            )
            conn.execute("INSERT INTO meta (key, value) VALUES ('schema_version', '4')")
            conn.commit()

            # Sub-leg A: readable manifest -> healed inside the SAME open.
            (pack_dir / "pack.json").write_text(
                json.dumps(
                    {
                        "id": "pack-a",
                        "docs": [{"path": "docs/shared-0.json", "sha256": sha}],
                    }
                ),
                encoding="utf-8",
            )
            final = migrate(conn)
            assert final == 7, f"expected final version 7, got {final}"
            marker = conn.execute(
                "SELECT value FROM meta WHERE key = 'doc_claims_reconciled'"
            ).fetchone()
            assert marker == (
                "done",
            ), f"readable-manifest leg: expected healed 'done' in the same open, got {marker}"
            print(
                "selftest v4-pending leg A OK: readable manifest healed inside the v5 open"
            )
        finally:
            conn.close()

    with tempfile.TemporaryDirectory() as tmp:
        pack_dir = Path(tmp) / "managed" / "pack-a" / "1.0.0"
        pack_dir.mkdir(parents=True)  # NO pack.json: unreadable
        db_path = Path(tmp) / "v4pending-closed.sqlite"
        conn = sqlite3.connect(str(db_path))
        try:
            conn.executescript(
                """
                CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE packs (
                    id           TEXT NOT NULL,
                    version      TEXT NOT NULL,
                    name         TEXT NOT NULL,
                    published_at TEXT,
                    source_class TEXT NOT NULL,
                    active       INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
                    install_path TEXT,
                    supersedes   TEXT,
                    PRIMARY KEY (id, version)
                );
                CREATE TABLE docs (
                    id           TEXT PRIMARY KEY,
                    source_class TEXT NOT NULL,
                    path         TEXT NOT NULL,
                    sha256       TEXT NOT NULL,
                    title        TEXT,
                    published_at TEXT,
                    pack_id      TEXT REFERENCES packs(id)
                );
                CREATE TABLE chunks (
                    id           TEXT PRIMARY KEY,
                    doc_id       TEXT NOT NULL REFERENCES docs(id),
                    chunk_index  INTEGER NOT NULL,
                    text         TEXT NOT NULL,
                    content_hash TEXT NOT NULL
                );
                CREATE VIRTUAL TABLE chunks_fts USING fts5 (chunk_id UNINDEXED, text);
                """
            )
            conn.execute(_DOC_CLAIMS_V4_DDL)
            conn.execute(
                "INSERT INTO packs (id, version, name, published_at, source_class,"
                " active, install_path, supersedes) VALUES"
                " ('pack-a', '1.0.0', 'Pack A', '2026-01-01T00:00:00Z',"
                " 'bundled', 1, ?, NULL)",
                (str(pack_dir),),
            )
            conn.execute(
                "INSERT INTO docs (id, source_class, path, sha256, title,"
                " published_at, pack_id) VALUES"
                " ('doc-1', 'bundled', 'docs/shared-0.json', ?, 'Seed', NULL, 'pack-a')",
                (sha,),
            )
            conn.execute(
                "INSERT OR IGNORE INTO doc_claims (doc_id, claimant)"
                " VALUES ('doc-1', 'pack:pack-a')"
            )
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES"
                " ('doc_claims_reconciled', 'pending')"
            )
            conn.execute("INSERT INTO meta (key, value) VALUES ('schema_version', '4')")
            conn.commit()

            # Sub-leg B: unreadable manifest -> fail-closed 'pending' through
            # the v5 step.
            final = migrate(conn)
            assert final == 7, f"expected final version 7, got {final}"
            marker = conn.execute(
                "SELECT value FROM meta WHERE key = 'doc_claims_reconciled'"
            ).fetchone()
            assert marker == (
                "pending",
            ), f"unreadable-manifest leg: expected fail-closed 'pending', got {marker}"
            # Reopen-equivalent: manifest restored, the already-v5 reconcile heals.
            (pack_dir / "pack.json").write_text(
                json.dumps(
                    {
                        "id": "pack-a",
                        "docs": [{"path": "docs/shared-0.json", "sha256": sha}],
                    }
                ),
                encoding="utf-8",
            )
            final = migrate(conn)
            marker = conn.execute(
                "SELECT value FROM meta WHERE key = 'doc_claims_reconciled'"
            ).fetchone()
            assert marker == (
                "done",
            ), f"reopen heal leg: expected 'done', got {marker}"
            print(
                "selftest v4-pending leg B OK: unreadable manifest stays pending, heals on reopen"
            )
            print("selftest OK: v4-pending heal twin agrees with the Node mirror")
            return 0
        finally:
            conn.close()


# v2 store with two passages, for the damaged search table self-test.
_CORRUPT_SEED_SQL = """
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('schema_version', '2');
CREATE TABLE packs (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    version      TEXT NOT NULL,
    published_at TEXT,
    source_class TEXT NOT NULL,
    supersedes   TEXT REFERENCES packs(id)
);
CREATE TABLE docs (
    id           TEXT PRIMARY KEY,
    source_class TEXT NOT NULL,
    path         TEXT NOT NULL,
    sha256       TEXT NOT NULL,
    title        TEXT,
    published_at TEXT,
    pack_id      TEXT REFERENCES packs(id)
);
CREATE TABLE chunks (
    id           TEXT PRIMARY KEY,
    doc_id       TEXT NOT NULL REFERENCES docs(id),
    chunk_index  INTEGER NOT NULL,
    text         TEXT NOT NULL,
    content_hash TEXT NOT NULL
);
CREATE VIRTUAL TABLE chunks_fts USING fts5 (chunk_id UNINDEXED, text);
INSERT INTO docs (id, source_class, path, sha256)
VALUES ('user-doc', 'general', 'notes.txt', 'bbb222');
INSERT INTO chunks VALUES
    ('variant-chunk', 'user-doc', 0, 'ef­ficacy he​moglobin', 'v1'),
    ('plain-chunk', 'user-doc', 1, 'plain protocol text', 'v2');
INSERT INTO chunks_fts (chunk_id, text) SELECT id, text FROM chunks;
"""
_CORRUPT_CHUNKS_SQL = (
    "SELECT id, doc_id, chunk_index, text, content_hash FROM chunks ORDER BY rowid"
)


def _wipe_fts_data(conn: sqlite3.Connection) -> None:
    """Real on-disk damage: delete the FTS5 %_data shadow rows."""
    conn.execute("DELETE FROM chunks_fts_data")
    conn.commit()


def _can_drop_damaged_fts(db_path: Path) -> bool:
    """Whether this SQLite can drop a damaged FTS5 table that it must open
    first. SQLite 3.46.1 cannot ("vtable constructor failed"). This does not
    use the ladder, so a defect in the recovery cannot change the answer."""
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute(_CHUNKS_FTS_DDL)
        conn.execute("INSERT INTO chunks_fts VALUES ('a', 'text')")
        conn.commit()
        _wipe_fts_data(conn)
    finally:
        conn.close()
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("DROP TABLE chunks_fts")
        return True
    except sqlite3.DatabaseError as error:
        if "vtable constructor failed" not in str(error):
            raise
        return False
    finally:
        conn.close()


def _migrate_keeps_corpus(conn: sqlite3.Connection, before: list) -> None:
    final = migrate(conn)
    assert final == 7, f"expected final version 7, got {final}"
    after = conn.execute(_CORRUPT_CHUNKS_SQL).fetchall()
    assert len(after) == 2 and after == before, after


def _assert_mirror_recovered(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        "SELECT chunk_id, text FROM chunks_fts ORDER BY rowid"
    ).fetchall()
    assert rows == [
        ("variant-chunk", "efficacy hemoglobin"),
        ("plain-chunk", "plain protocol text"),
    ], rows
    hits = conn.execute(
        "SELECT chunk_id FROM chunks_fts WHERE chunks_fts MATCH 'efficacy'"
    ).fetchall()
    assert hits == [("variant-chunk",)], hits


def _selftest_corrupt_mirror() -> int:
    """PRR-002 twin leg (pr323 fix-reviewer r1): the ladder keeps the corpus
    when the FTS5 mirror is damaged. Mirrors the desktop spec leg in
    c3-fts-reindex-migration.test.ts.

    Leg A damages a v4 store while the mirror is open. SQLite can then drop
    it, so recovery is always required. Leg B damages a v2 store and opens it
    again. Recovery is required only if this SQLite can drop such a table
    (issue #526)."""
    print(f"sqlite {sqlite3.sqlite_version}")
    with tempfile.TemporaryDirectory() as tmp:
        conn = sqlite3.connect(str(Path(tmp) / "corrupt-open.sqlite"))
        try:
            conn.executescript(_CORRUPT_SEED_SQL)
            _migrate_v2_to_v3(conn)
            _migrate_v3_to_v4(conn)
            before = conn.execute(_CORRUPT_CHUNKS_SQL).fetchall()
            conn.execute("SELECT count(*) FROM chunks_fts").fetchone()
            _wipe_fts_data(conn)
            log = io.StringIO()
            try:
                with contextlib.redirect_stdout(log):
                    _migrate_keeps_corpus(conn, before)
            except BaseException:
                # A failed diagnostic write must not replace the migration error.
                with contextlib.suppress(OSError, ValueError):
                    print(log.getvalue(), end="", flush=True)
                raise
            print(log.getvalue(), end="")
            assert "the mirror was dropped and recreated" in log.getvalue(), (
                "leg A did not recover the open mirror"
            )
            _assert_mirror_recovered(conn)
        finally:
            conn.close()
        print("selftest corrupt leg A OK: open mirror recovered, corpus kept")

        can_drop = _can_drop_damaged_fts(Path(tmp) / "capability.sqlite")
        db_path = Path(tmp) / "corrupt-reopened.sqlite"
        conn = sqlite3.connect(str(db_path))
        try:
            conn.executescript(_CORRUPT_SEED_SQL)
            before = conn.execute(_CORRUPT_CHUNKS_SQL).fetchall()
            _wipe_fts_data(conn)
        finally:
            conn.close()
        conn = sqlite3.connect(str(db_path))
        try:
            _migrate_keeps_corpus(conn, before)
            if can_drop:
                _assert_mirror_recovered(conn)
                print("selftest corrupt leg B OK: reopened mirror recovered")
            else:
                print(
                    "selftest corrupt leg B OK: corpus kept. NOT RECOVERED: SQLite "
                    f"{sqlite3.sqlite_version} cannot drop a damaged FTS5 table "
                    "after a reopen"
                )
        finally:
            conn.close()
    print("selftest OK: a damaged mirror never costs the corpus")
    return 0


if __name__ == "__main__":
    import sys

    if "--selftest-corrupt" in sys.argv[1:]:
        raise SystemExit(_selftest_corrupt_mirror())
    if "--selftest" in sys.argv[1:]:
        rc = _selftest()
        if rc != 0:
            raise SystemExit(rc)
        raise SystemExit(_selftest_v4_pending())
