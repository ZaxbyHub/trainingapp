"""Focused regressions for PR 456 feedback on pins and policy parity."""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

import api_server
from document_processor import DocumentChunk
import pinned_slide
from pinned_slide import PinnedSlideUnavailable, resolve_pinned_slide
from safety_classifier import classify_topic


class _Store:
    def __init__(self, by_doc_id=None, by_chunk_id=None):
        self.by_doc_id = by_doc_id or {}
        self.by_chunk_id = by_chunk_id or {}

    def get_chunks_by_doc_id(self, doc_id):
        return list(self.by_doc_id.get(doc_id, []))

    def get_chunks_by_chunk_ids(self, chunk_ids):
        return [self.by_chunk_id[chunk_id] for chunk_id in chunk_ids if chunk_id in self.by_chunk_id]


class _PackManager:
    def __init__(self, rows, store):
        self.rows = rows
        self.store = store

    def _rows(self):
        return self.rows


def _chunk(
    *,
    doc_id,
    source,
    pack_id,
    version,
    chunk_id=None,
    text="training content",
    source_path=None,
):
    chunk = DocumentChunk(
        text=text,
        source=source,
        chunk_index=0,
        doc_id=doc_id,
        pack_id=pack_id,
        pack_version=version,
        pack_published_at="2026-01-01T00:00:00Z",
        source_path=source_path,
    )
    if chunk_id is not None:
        chunk.chunk_id = chunk_id
    return chunk


def _pack_row(pack_id, version, source_class, docs, *, install_path=None):
    return {
        "pack_id": pack_id,
        "version": version,
        "published_at": f"{version}-01-01T00:00:00Z",
        "active": True,
        "source_class": source_class,
        "docs": docs,
        "install_path": str(install_path) if install_path is not None else None,
    }


def _write_manifest(
    install_path: Path, *, pack_id="sop-pack", index_path=None, name="SOP pack"
):
    install_path.mkdir(parents=True, exist_ok=True)
    manifest = {
        "id": pack_id,
        "name": name,
        "version": "1.0.0",
        "published_at": "2026-01-01T00:00:00Z",
        "source_class": "user",
        "embedding": {"model_id": "example", "dims": 1, "normalize": True},
        "chunking": {"strategy": "default", "size": 1, "overlap": 0},
        "docs": [],
    }
    if index_path is not None:
        manifest["index"] = {
            "path": index_path,
            "schema_version": 3,
            "sqlite_vec_version": "0.1.9",
        }
    (install_path / "pack.json").write_text(json.dumps(manifest), encoding="utf-8")


def _write_link_index(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as connection:
        connection.execute(
            "CREATE TABLE links (chunk_id TEXT, slide_id TEXT, pack_id TEXT, score REAL, rank INTEGER)"
        )
        connection.executemany("INSERT INTO links VALUES (?, ?, ?, ?, ?)", rows)


def _slide_row():
    return _pack_row(
        "training-a",
        "1.0.0",
        "training",
        {"slides/slide-1-step.json": {"doc_id": "shared-slide-doc"}},
    )


def test_ask_and_stream_offload_pin_resolution_from_event_loop(monkeypatch):
    question = api_server.QuestionRequest(
        question="Summarize the pinned lesson",
        pinned_slide={"slide_id": "step", "pack_id": "training-a"},
    )
    resolver_threads = []

    def resolve(_request):
        resolver_threads.append(threading.get_ident())
        return []

    class Engine:
        llm = object()

        def query(self, question_text, **_options):
            return SimpleNamespace(
                question=question_text,
                answer="A lesson summary.",
                sources=[],
                context_length=0,
                inference_time=0.0,
                grounding="general",
                learn=[],
                citations=[],
                safety=None,
            )

    monkeypatch.setattr(api_server, "engine", Engine())
    monkeypatch.setattr(api_server, "_resolve_pinned_evidence", resolve)

    async def invoke_routes():
        loop_thread = threading.get_ident()
        await api_server.ask_question(question, auth={})
        stream_endpoint = next(
            route.endpoint
            for route in api_server.app.routes
            if getattr(route, "path", None) == "/ask/stream"
        )
        await stream_endpoint(question, auth={})
        return loop_thread

    loop_thread = asyncio.run(invoke_routes())
    assert len(resolver_threads) == 2
    assert all(thread_id != loop_thread for thread_id in resolver_threads)


def test_document_listing_offloads_claim_lock_from_event_loop(monkeypatch):
    loop_threads = []

    class Engine:
        def get_all_documents(self):
            loop_threads.append(threading.get_ident())
            return []

    monkeypatch.setattr(api_server, "engine", Engine())

    async def invoke_route():
        loop_thread = threading.get_ident()
        response = await api_server.list_documents(auth={})
        return loop_thread, response

    loop_thread, response = asyncio.run(invoke_route())
    assert response.total == 0
    assert loop_threads and loop_threads[0] != loop_thread


def test_pin_uses_active_shared_claim_for_slide_and_linked_sop(tmp_path):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="last-writer/slides/slide-1-step.json",
        pack_id="last-writer",
        version="9.9.0",
        source_path="/packs/last-writer/slides/slide-1-step.json",
    )
    sop = _chunk(
        doc_id="shared-sop-doc",
        source="last-sop/sops/policy.pdf",
        pack_id="last-sop",
        version="8.0.0",
        chunk_id="linked-chunk",
        text="A linked procedure.",
        source_path="/packs/last-sop/sops/policy.pdf",
    )
    install_path = tmp_path / "sop-pack"
    # A new registry row carries the validated path; its retained manifest
    # cannot redirect link lookup if it is later changed.
    _write_manifest(install_path, index_path="stale/links.sqlite")
    _write_link_index(
        install_path / "indexes" / "links.sqlite",
        [("linked-chunk", "step", "sop-pack", 0.90, 1)],
    )
    sop_row = _pack_row(
        "sop-pack",
        "2.0.0",
        "user",
        {"sops/policy.pdf": {"doc_id": "shared-sop-doc"}},
        install_path=install_path,
    )
    sop_row["declared_index_path"] = "indexes/links.sqlite"
    manager = _PackManager(
        [_slide_row(), sop_row],
        _Store(
            by_doc_id={"shared-slide-doc": [slide]},
            by_chunk_id={"linked-chunk": sop},
        ),
    )

    evidence = resolve_pinned_slide(manager, "step", "training-a")

    assert [chunk.source for chunk in evidence] == [
        "training-a/slides/slide-1-step.json",
        "sop-pack/sops/policy.pdf",
    ]
    assert evidence[0].pack_id == "training-a"
    assert evidence[0].pack_version == "1.0.0"
    assert evidence[1].pack_id == "sop-pack"
    assert evidence[1].pack_version == "2.0.0"
    assert evidence[1].doc_id == "shared-sop-doc"
    assert evidence[0].source_path is None
    assert evidence[1].source_path is None
    assert evidence[0] is not slide
    assert evidence[1] is not sop
    assert slide.pack_id == "last-writer"
    assert slide.source == "last-writer/slides/slide-1-step.json"
    assert slide.source_path == "/packs/last-writer/slides/slide-1-step.json"
    assert sop.pack_id == "last-sop"
    assert sop.source == "last-sop/sops/policy.pdf"
    assert sop.source_path == "/packs/last-sop/sops/policy.pdf"


def test_missing_optional_link_index_does_not_block_slide_pin(tmp_path):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    install_path = tmp_path / "optional-sop"
    _write_manifest(install_path, pack_id="optional-sop")
    row = _pack_row(
        "optional-sop",
        "1.0.0",
        "user",
        {"sops/policy.pdf": {"doc_id": "sop-doc"}},
        install_path=install_path,
    )
    manager = _PackManager(
        [_slide_row(), row],
        _Store(by_doc_id={"shared-slide-doc": [slide]}),
    )

    evidence = resolve_pinned_slide(manager, "step", "training-a")
    assert len(evidence) == 1
    assert evidence[0].source == "training-a/slides/slide-1-step.json"


def test_oversized_unrelated_legacy_manifest_keeps_explicit_slide(tmp_path, monkeypatch):
    monkeypatch.setattr("pinned_slide._MAX_LEGACY_PACK_MANIFEST_BYTES", 256)
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    install_path = tmp_path / "legacy-sop"
    _write_manifest(install_path, pack_id="legacy-sop")
    manifest = install_path / "pack.json"
    manifest.write_bytes(manifest.read_bytes() + b" " * 256)
    row = _pack_row("legacy-sop", "1.0.0", "user", {}, install_path=install_path)
    manager = _PackManager(
        [_slide_row(), row],
        _Store(by_doc_id={"shared-slide-doc": [slide]}),
    )

    evidence = resolve_pinned_slide(manager, "step", "training-a")
    assert [chunk.source for chunk in evidence] == [
        "training-a/slides/slide-1-step.json"
    ]
    with pytest.raises(PinnedSlideUnavailable, match="legacy pack manifest exceeds"):
        resolve_pinned_slide(manager, "step")


def test_unclaimed_link_target_is_not_relabelled_as_sop_evidence(tmp_path):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    unrelated = _chunk(
        doc_id="unclaimed-doc",
        source="other-pack/sops/private.pdf",
        pack_id="other-pack",
        version="5.0.0",
        chunk_id="unclaimed-chunk",
    )
    install_path = tmp_path / "sop-pack"
    _write_manifest(install_path, index_path="index.sqlite")
    _write_link_index(
        install_path / "index.sqlite",
        [("unclaimed-chunk", "step", "sop-pack", 0.9, 1)],
    )
    row = _pack_row(
        "sop-pack",
        "1.0.0",
        "user",
        {"sops/policy.pdf": {"doc_id": "claimed-other-doc"}},
        install_path=install_path,
    )
    manager = _PackManager(
        [_slide_row(), row],
        _Store(
            by_doc_id={"shared-slide-doc": [slide]},
            by_chunk_id={"unclaimed-chunk": unrelated},
        ),
    )

    with pytest.raises(PinnedSlideUnavailable):
        resolve_pinned_slide(manager, "step", "training-a")
    assert unrelated.pack_id == "other-pack"


@pytest.mark.parametrize("index_state", ["missing", "corrupt"])
@pytest.mark.parametrize("use_registry_metadata", [False, True])
def test_declared_link_index_must_exist_and_be_valid(
    tmp_path, index_state, use_registry_metadata
):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    install_path = tmp_path / "declared-sop"
    _write_manifest(install_path, pack_id="declared-sop", index_path="index.sqlite")
    if index_state == "corrupt":
        (install_path / "index.sqlite").write_bytes(b"not a sqlite database")
    row = _pack_row(
        "declared-sop",
        "1.0.0",
        "user",
        {"sops/policy.pdf": {"doc_id": "sop-doc"}},
        install_path=install_path,
    )
    if use_registry_metadata:
        row["declared_index_path"] = "index.sqlite"
    manager = _PackManager(
        [_slide_row(), row],
        _Store(by_doc_id={"shared-slide-doc": [slide]}),
    )

    with pytest.raises(PinnedSlideUnavailable):
        resolve_pinned_slide(manager, "step", "training-a")


def test_legacy_padded_manifest_keeps_declared_link_index_compatible(tmp_path):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    sop = _chunk(
        doc_id="sop-doc",
        source="legacy-sop/sops/policy.pdf",
        pack_id="legacy-sop",
        version="1.0.0",
        chunk_id="legacy-link",
    )
    install_path = tmp_path / "legacy-sop"
    _write_manifest(install_path, pack_id="legacy-sop", index_path="index.sqlite")
    with (install_path / "pack.json").open("ab") as stream:
        stream.write(b" " * (1024 * 1024 + 1))
    _write_link_index(
        install_path / "index.sqlite",
        [("legacy-link", "step", "legacy-sop", 0.8, 1)],
    )
    row = _pack_row(
        "legacy-sop",
        "1.0.0",
        "document",
        {"sops/policy.pdf": {"doc_id": "sop-doc"}},
        install_path=install_path,
    )
    manager = _PackManager(
        [_slide_row(), row],
        _Store(
            by_doc_id={"shared-slide-doc": [slide]},
            by_chunk_id={"legacy-link": sop},
        ),
    )

    evidence = resolve_pinned_slide(manager, "step", "training-a")

    assert len(evidence) == 2
    assert evidence[1].source == "legacy-sop/sops/policy.pdf"


def test_legacy_manifest_reader_preserves_escapes_across_chunk_boundary(tmp_path):
    prefix = b'{"value":"'
    escaped_quote_and_backslash = bytes((0x5C, 0x5C, 0x5C, 0x22))
    padding_length = pinned_slide._LEGACY_MANIFEST_READ_CHUNK_BYTES - 1 - len(prefix)
    raw = (
        prefix
        + b"x" * padding_length
        + escaped_quote_and_backslash
        + b'"}'
        + b" " * (1024 * 1024 + 1)
    )
    manifest_path = tmp_path / "pack.json"
    manifest_path.write_bytes(raw)

    manifest = pinned_slide._read_legacy_manifest(manifest_path)

    assert manifest["value"] == "x" * padding_length + bytes((0x5C, 0x22)).decode(
        "ascii"
    )


def test_registry_declared_index_path_still_rejects_unsafe_path(tmp_path):
    install_path = tmp_path / "unsafe-index"
    _write_manifest(install_path, index_path="index.sqlite")
    row = _pack_row(
        "unsafe-index",
        "1.0.0",
        "user",
        {},
        install_path=install_path,
    )
    row["declared_index_path"] = "../outside.sqlite"

    with pytest.raises(PinnedSlideUnavailable):
        pinned_slide._declared_link_index_path(row)


def test_pack_install_persists_validated_declared_index_path(tmp_path, monkeypatch):
    import config
    import pack_extract
    from pack_manager import PackManager

    class InstallStore:
        db_path = tmp_path / "store"
        embedder = SimpleNamespace(encode=lambda texts: [[1.0] for _ in texts])

        def add_chunks_with_embeddings(self, _payload, on_conflict):
            assert on_conflict == "replace"

    store = InstallStore()
    store.db_path.mkdir()
    pack_path = tmp_path / "pack"
    pack_path.mkdir()
    notes = b"Sample training notes."
    (pack_path / "notes.txt").write_bytes(notes)
    _write_link_index(pack_path / "indexes" / "links.sqlite", [])
    manifest = {
        "id": "test-pack",
        "name": "Test pack",
        "version": "1.0.0",
        "published_at": "2026-01-01T00:00:00Z",
        "source_class": "user",
        "embedding": {"model_id": "example", "dims": 1, "normalize": True},
        "chunking": {"strategy": "fixed-words", "size": 256, "overlap": 0},
        "docs": [{
            "path": "notes.txt",
            "sha256": hashlib.sha256(notes).hexdigest(),
            "title": "Notes",
            "mime": "text/plain",
        }],
        "index": {
            "path": "indexes/links.sqlite",
            "schema_version": 3,
            "sqlite_vec_version": "0.1.9",
        },
    }
    (pack_path / "pack.json").write_text(json.dumps(manifest), encoding="utf-8")
    monkeypatch.setattr(
        config,
        "get_settings",
        lambda: SimpleNamespace(rag_embedding_model="example"),
    )
    monkeypatch.setattr(pack_extract, "limits_from_settings", lambda: object())
    monkeypatch.setattr(pack_extract, "check_signature_gate", lambda *_args: None)
    monkeypatch.setattr(pack_extract, "check_pack_compat", lambda *_args: None)

    manager = PackManager(store, packs_root=tmp_path / "managed-packs")
    manager.install(pack_path)

    saved = json.loads(manager.registry_path.read_text(encoding="utf-8"))
    assert saved["packs"][0]["declared_index_path"] == "indexes/links.sqlite"


def test_legacy_root_index_remains_supported_without_manifest_declaration(tmp_path):
    slide = _chunk(
        doc_id="shared-slide-doc",
        source="training-a/slides/slide-1-step.json",
        pack_id="training-a",
        version="1.0.0",
    )
    sop = _chunk(
        doc_id="sop-doc",
        source="legacy-sop/sops/policy.pdf",
        pack_id="legacy-sop",
        version="1.0.0",
        chunk_id="legacy-link",
    )
    install_path = tmp_path / "legacy-sop"
    _write_manifest(install_path, pack_id="legacy-sop")
    _write_link_index(
        install_path / "index.sqlite",
        [("legacy-link", "step", "legacy-sop", 0.8, 1)],
    )
    row = _pack_row(
        "legacy-sop",
        "1.0.0",
        "document",
        {"sops/policy.pdf": {"doc_id": "sop-doc"}},
        install_path=install_path,
    )
    manager = _PackManager(
        [_slide_row(), row],
        _Store(
            by_doc_id={"shared-slide-doc": [slide]},
            by_chunk_id={"legacy-link": sop},
        ),
    )

    evidence = resolve_pinned_slide(manager, "step", "training-a")

    assert len(evidence) == 2
    assert evidence[1].source == "legacy-sop/sops/policy.pdf"


def test_classifier_uses_javascript_whitespace_for_benign_fixture():
    fixture = (
        Path(__file__).resolve().parents[1]
        / "contracts" / "tests" / "clinical-classifier-whitespace.json"
    )
    cases = json.loads(fixture.read_text(encoding="utf-8"))
    for case in cases:
        assert classify_topic(case["question"]).out_of_scope == case["outOfScope"]
