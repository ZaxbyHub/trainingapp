"""Focused regressions for PR 456 feedback on vector storage."""

from threading import RLock
from types import SimpleNamespace

import pytest

import vector_store
from document_processor import DocumentChunk
from vector_store import VectorStore


class _FakeBM25:
    def __init__(self):
        self.chunks = []
        self.bm25_index = None

    def build_index(self, chunks):
        self.chunks = list(chunks)

    def add_documents(self, chunks, rebuild_index=False):
        self.chunks.extend(chunks)


class _FakeEmbedder:
    def encode(self, texts, **kwargs):
        return [[0.1, 0.2] for _ in texts]


class _FakeCollection:
    def __init__(self, rows=None, fail_full_read=False):
        self.rows = dict(rows or {})
        self.fail_full_read = fail_full_read

    def get(self, ids=None, where=None, include=None):
        if ids is None and where is None and self.fail_full_read:
            raise RuntimeError("simulated collection read failure")

        selected = list(self.rows.items())
        if ids is not None:
            wanted = set(ids)
            selected = [
                (chunk_id, row)
                for chunk_id, row in selected
                if chunk_id in wanted
            ]
        if where:
            key, value = next(iter(where.items()))
            selected = [
                (chunk_id, row)
                for chunk_id, row in selected
                if row["metadata"].get(key) == value
            ]
        return {
            "ids": [chunk_id for chunk_id, _ in selected],
            "documents": [row["document"] for _, row in selected],
            "metadatas": [row["metadata"] for _, row in selected],
        }

    def add(self, ids, documents, embeddings, metadatas):
        for chunk_id, document, embedding, metadata in zip(
            ids, documents, embeddings, metadatas
        ):
            if chunk_id in self.rows:
                raise ValueError(f"duplicate chunk id: {chunk_id}")
            self.rows[chunk_id] = {
                "document": document,
                "embedding": embedding,
                "metadata": dict(metadata),
            }

    def delete(self, ids):
        for chunk_id in ids:
            self.rows.pop(chunk_id, None)

    def count(self):
        return len(self.rows)


def _chunk(doc_id, chunk_index, text, *, pack_id=None):
    source = "shared-source.txt"
    return SimpleNamespace(
        text=text,
        source=source,
        chunk_index=chunk_index,
        page=None,
        doc_id=doc_id,
        source_path=source,
        pack_id=pack_id,
        pack_version="1" if pack_id else None,
        pack_published_at="2026-12-15" if pack_id else None,
    )


def _pending_delete_store(*, pack_claim=False, fail_full_read=False):
    doc_id = "deleted-doc"
    old_chunk_id = f"{doc_id}_0"
    old_metadata = {
        "source": "shared-source.txt",
        "source_path": "shared-source.txt",
        "chunk_index": 0,
        "doc_id": doc_id,
    }
    if pack_claim:
        old_metadata.update(
            pack_id="existing-pack",
            pack_version="1",
            pack_published_at="2026-12-15",
        )
    marker = {
        "key": doc_id,
        "doc_id": doc_id,
        "identity": "doc_id",
        "source_display": "shared-source.txt",
        "source_path": "shared-source.txt",
        "chunk_ids": [old_chunk_id],
    }

    store = VectorStore.__new__(VectorStore)
    store._lock = RLock()
    store.collection = _FakeCollection(
        {
            old_chunk_id: {
                "document": "old document text",
                "embedding": [0.0, 0.0],
                "metadata": old_metadata,
            }
        },
        fail_full_read=fail_full_read,
    )
    store.embedder = _FakeEmbedder()
    store.bm25_index = _FakeBM25()
    store._bm25_needs_rebuild = False
    store.metadata = {
        "documents": {
            doc_id: {
                "doc_id": doc_id,
                "source_display": "shared-source.txt",
                "source_path": "shared-source.txt",
                "chunks": 1,
            }
        },
        "pending_user_deletes": {doc_id: marker},
        "document_count": 1,
        "chunk_count": 1,
    }
    store._save_metadata = lambda: None
    return store, marker


def _vector_payload(chunk):
    metadata = {
        "source": chunk.source,
        "source_path": chunk.source_path,
        "chunk_index": chunk.chunk_index,
        "doc_id": chunk.doc_id,
    }
    if chunk.pack_id:
        metadata.update(
            pack_id=chunk.pack_id,
            pack_version=chunk.pack_version,
            pack_published_at=chunk.pack_published_at,
        )
    return {
        "chunk_id": f"{chunk.doc_id}_{chunk.chunk_index}",
        "text": chunk.text,
        "embedding": [0.1, 0.2],
        "metadata": metadata,
    }


@pytest.mark.parametrize("fail_full_read", [False, True], ids=["empty", "read-fails"])
def test_cr0678_empty_and_failed_lazy_rebuild_clear_stale_index(
    monkeypatch, fail_full_read
):
    store, _ = _pending_delete_store(fail_full_read=fail_full_read)
    stale_index = SimpleNamespace(chunks=["deleted chunk"], bm25_index=object())
    store.bm25_index = stale_index
    published_while_rebuilding = []

    def make_index():
        published_while_rebuilding.append(store.bm25_index)
        return _FakeBM25()

    monkeypatch.setattr(vector_store, "BM25Index", make_index)

    assert store.delete_user_document("deleted-doc", set()) == "deleted"
    assert store._bm25_needs_rebuild is True

    # The next hybrid search lazily calls this rebuild; an empty collection or
    # failed collection read must not retain the pre-delete in-memory index.
    store._rebuild_bm25_if_needed()

    assert published_while_rebuilding
    assert all(index is stale_index for index in published_while_rebuilding)
    assert store.bm25_index is not stale_index
    assert store.bm25_index.chunks == []
    assert store._bm25_needs_rebuild is False


def test_cr0678_hybrid_hits_keep_their_chunk_after_corpus_mutation(monkeypatch):
    store, _ = _pending_delete_store()
    store.embedder.encode_single = lambda _query: [0.1, 0.2]
    store.search = lambda *_args, **_kwargs: []
    store._pack_claims_snapshot = lambda: None
    store.recency_floor = 0.5
    store.recency_floor_months = 12
    index = SimpleNamespace(
        chunks=[
            DocumentChunk(text="Removed first", source="removed.txt"),
            DocumentChunk(text="Original hit", source="match.txt"),
            DocumentChunk(text="Unrelated successor", source="unrelated.txt"),
        ],
        search=lambda _query, top_k: [(1, 0.8)],
    )
    store.bm25_index = index
    fuse = vector_store.rrf_fuse

    def remove_first_chunk_after_ranking(ranked_lists):
        with vector_store._chroma_lock:
            index.chunks.pop(0)
        return fuse(ranked_lists)

    monkeypatch.setattr(vector_store, "rrf_fuse", remove_first_chunk_after_ranking)

    text, sources, chunks = store.get_context("original", hybrid_search=True)

    assert text == "Original hit"
    assert sources == ["match.txt"]
    assert [chunk.source for chunk in chunks] == ["match.txt"]


@pytest.mark.parametrize("writer", ["add_chunks", "add_chunks_with_embeddings"])
def test_cr0690_pending_delete_blocks_exact_doc_across_writers(writer):
    store, _ = _pending_delete_store()
    chunks = [
        _chunk("deleted-doc", 1, "must not be reingested"),
        _chunk("other-doc", 0, "unrelated user document"),
        _chunk(
            "second-doc", 0, "another unrelated document",
            pack_id="pack-a" if writer == "add_chunks_with_embeddings" else None,
        ),
    ]

    if writer == "add_chunks":
        added = store.add_chunks(chunks)
        assert added == 2
    else:
        store.add_chunks_with_embeddings([_vector_payload(chunk) for chunk in chunks])

    assert "deleted-doc_0" not in store.collection.rows
    assert "deleted-doc_1" not in store.collection.rows
    assert store.collection.rows["other-doc_0"]["metadata"]["doc_id"] == "other-doc"
    second_metadata = store.collection.rows["second-doc_0"]["metadata"]
    assert second_metadata["doc_id"] == "second-doc"
    if writer == "add_chunks_with_embeddings":
        assert second_metadata["pack_id"] == "pack-a"
    assert "deleted-doc" not in store.metadata["documents"]
    assert "deleted-doc" not in store.metadata["pending_user_deletes"]


@pytest.mark.parametrize("writer", ["add_chunks", "add_chunks_with_embeddings"])
def test_cr0690_all_blocked_ingest_is_reported_as_failure(writer):
    store, _ = _pending_delete_store()
    chunk = _chunk("deleted-doc", 1, "must not be reported as ingested")

    with pytest.raises(ValueError, match="pending"):
        if writer == "add_chunks":
            store.add_chunks([chunk])
        else:
            store.add_chunks_with_embeddings([_vector_payload(chunk)])

    assert "deleted-doc_0" not in store.collection.rows
    assert "deleted-doc_1" not in store.collection.rows
    assert "deleted-doc" not in store.metadata["pending_user_deletes"]


@pytest.mark.parametrize("writer", ["add_chunks", "add_chunks_with_embeddings"])
def test_cr0690_pending_delete_rejects_same_id_pack_write(writer):
    store, _ = _pending_delete_store()
    pack_chunk = _chunk("deleted-doc", 1, "pack install must retry", pack_id="pack-b")

    with pytest.raises(ValueError, match="pending"):
        if writer == "add_chunks":
            store.add_chunks([pack_chunk])
        else:
            store.add_chunks_with_embeddings([_vector_payload(pack_chunk)])

    assert "deleted-doc_1" not in store.collection.rows
    assert "deleted-doc" not in store.metadata["documents"]


def test_cr0690_pending_delete_preserves_a_new_pack_claim_on_target_rows():
    store, _ = _pending_delete_store(pack_claim=True)

    added = store.add_chunks(
        [
            _chunk("deleted-doc", 1, "must not replace pack-owned rows"),
            _chunk("other-doc", 0, "unrelated user document"),
        ]
    )

    assert added == 1
    assert "deleted-doc_0" in store.collection.rows
    assert (
        store.collection.rows["deleted-doc_0"]["metadata"]["pack_id"]
        == "existing-pack"
    )
    assert "deleted-doc_1" not in store.collection.rows
    assert "deleted-doc" in store.metadata["pending_user_deletes"]
    assert "other-doc_0" in store.collection.rows
