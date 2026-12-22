"""The Python v6 migration must retry cleanly after a failed version write."""

import importlib.util
import sqlite3
from pathlib import Path

import pytest


def test_v6_column_is_rolled_back_when_version_update_fails(monkeypatch):
    path = Path(__file__).with_name("store-interop") / "migrate.py"
    monkeypatch.syspath_prepend(str(path.parent))
    spec = importlib.util.spec_from_file_location("store_interop_migrate", path)
    assert spec is not None and spec.loader is not None
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    monkeypatch.setattr(migration, "_reconcile_doc_claims", lambda _conn: None)

    with sqlite3.connect(":memory:") as conn:
        conn.executescript("""
            CREATE TABLE chunks (id TEXT PRIMARY KEY);
            CREATE TABLE docs (id TEXT PRIMARY KEY);
            CREATE TABLE doc_claims (doc_id TEXT NOT NULL, claimant TEXT NOT NULL);
            INSERT INTO docs VALUES ('doc-1');
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
            INSERT INTO meta VALUES ('schema_version', '5');
            CREATE TRIGGER reject_version BEFORE UPDATE ON meta
            BEGIN SELECT RAISE(ABORT, 'forced version write failure'); END;
        """)

        with pytest.raises(sqlite3.IntegrityError, match="forced version write failure"):
            migration.migrate(conn)

        assert [column[1] for column in conn.execute("PRAGMA table_info(chunks)")] == ["id"]
        conn.execute("DROP TRIGGER reject_version")
        assert migration.migrate(conn) == migration.CURRENT_SCHEMA_VERSION
        assert [column[1] for column in conn.execute("PRAGMA table_info(chunks)")] == ["id", "page_number"]
        assert conn.execute("SELECT doc_id FROM document_generations").fetchall() == [("doc-1",)]
