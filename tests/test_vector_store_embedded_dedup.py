"""Exercise precomputed chunk conflict detection against a strict read limit."""

from collections import Counter
from threading import RLock
from unittest.mock import Mock

import pytest

import vector_store
from document_processor import DocumentChunk

SLICE_SIZE = 2
READ_FAILURE = "simulated embedded lookup I/O failure"


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr(vector_store, "_DEDUP_QUERY_SLICE", SLICE_SIZE)
    store = vector_store.VectorStore.__new__(vector_store.VectorStore)
    store._lock = RLock()
    store.metadata = {}
    store.collection = Mock()
    store.bm25_index = Mock(chunks=[])
    return store


def _payload():
    return [
        {
            "chunk_id": f"chunk-{i}",
            "text": f"document text {i}",
            "embedding": [i + 0.25, -i - 0.5],
            "metadata": {"source": f"source-{i}.txt", "chunk_index": i},
        }
        for i in range(5)
    ]


def _watch_reads(collection, stored_ids, *, fail_on_read=None):
    reads = []

    def get(*, ids, include=None):
        requested = list(ids)
        reads.append(requested)
        if len(requested) != len(set(requested)):
            raise ValueError("simulated backend duplicate lookup IDs")
        if len(requested) > SLICE_SIZE:
            raise RuntimeError("simulated backend lookup size limit")
        if len(reads) == fail_on_read:
            raise OSError(READ_FAILURE)
        found = [chunk_id for chunk_id in requested if chunk_id in stored_ids]
        return {
            "ids": found,
            "metadatas": [{"doc_id": f"old-{chunk_id}"} for chunk_id in found],
        }

    collection.get.side_effect = get
    return reads


def test_embedded_lookup_bounds_reads_and_unions_conflicts(store):
    payload = _payload()
    stored_ids = {"chunk-0", "chunk-2", "chunk-4"}
    reads = _watch_reads(store.collection, stored_ids)
    store.collection.add.side_effect = AssertionError(
        "bounded lookup lost a stored conflict"
    )

    with pytest.raises(ValueError, match="Chunk IDs already exist") as error:
        store.add_chunks_with_embeddings(payload)

    assert [len(ids) for ids in reads] == [2, 2, 1]
    assert all(chunk_id in str(error.value) for chunk_id in stored_ids)
    store.collection.delete.assert_not_called()


def test_embedded_lookup_queries_each_id_once(store):
    payload = _payload()
    requested = payload[:2] + payload[:1] + payload[2:] + payload[2:3]
    reads = _watch_reads(store.collection, {"chunk-4"})
    store.collection.add.side_effect = AssertionError(
        "unique lookup lost a stored conflict"
    )

    with pytest.raises(ValueError, match="Chunk IDs already exist.*chunk-4"):
        store.add_chunks_with_embeddings(requested)

    assert Counter(chunk_id for ids in reads for chunk_id in ids) == Counter(
        row["chunk_id"] for row in payload
    )


def test_embedded_replace_keeps_record_fields_aligned(store):
    payload = _payload()
    _watch_reads(store.collection, {"chunk-4"})

    store.add_chunks_with_embeddings(payload, on_conflict="replace")

    store.collection.delete.assert_called_once_with(ids=["chunk-4"])
    store.collection.add.assert_called_once_with(
        ids=[row["chunk_id"] for row in payload],
        documents=[row["text"] for row in payload],
        embeddings=[row["embedding"] for row in payload],
        metadatas=[row["metadata"] for row in payload],
    )


def test_embedded_lookup_retains_conflicts_around_read_failure(store, caplog):
    payload = _payload()
    stored_ids = {row["chunk_id"] for row in payload}
    reads = _watch_reads(store.collection, stored_ids, fail_on_read=2)
    store.collection.add.side_effect = AssertionError(
        "read failure discarded successful lookups"
    )

    with pytest.raises(ValueError, match="Chunk IDs already exist") as error:
        store.add_chunks_with_embeddings(payload)

    assert READ_FAILURE in caplog.text
    before, failed, after = reads
    assert all(chunk_id in str(error.value) for chunk_id in before + after)
    assert all(chunk_id not in str(error.value) for chunk_id in failed)


@pytest.mark.parametrize(
    ("payload_size", "collision_indices", "read_sizes"),
    [
        pytest.param(5, (0, 2, 4), [2, 2, 1, 2, 1], id="over-limit"),
        pytest.param(2, (0, 1), [2, 2], id="at-limit"),
    ],
)
def test_embedded_replace_reads_collision_metadata_and_purges_bm25(
    store, payload_size, collision_indices, read_sizes
):
    payload = _payload()[:payload_size]
    colliding_ids = [payload[index]["chunk_id"] for index in collision_indices]
    reads = _watch_reads(store.collection, set(colliding_ids))
    store.bm25_index = vector_store.BM25Index()
    store.bm25_index.build_index(
        [
            DocumentChunk(
                text="staleanchor", source="old.txt", doc_id=f"old-{chunk_id}"
            )
            for chunk_id in colliding_ids
        ]
        + [DocumentChunk(text="retainedanchor", source="retained.txt")]
    )
    assert len(store.bm25_index.search("staleanchor")) == len(colliding_ids)
    for row in payload:
        row["text"] = f"replacementanchor {row['chunk_id']}"
        row["metadata"]["doc_id"] = f"new-{row['chunk_id']}"

    store.add_chunks_with_embeddings(payload, on_conflict="replace")

    assert [len(ids) for ids in reads] == read_sizes
    metadata_ids = [
        chunk_id
        for call in store.collection.get.call_args_list
        if call.kwargs.get("include") == ["metadatas"]
        for chunk_id in call.kwargs["ids"]
    ]
    assert Counter(metadata_ids) == Counter(colliding_ids)
    assert store.bm25_index.search("staleanchor") == []
    assert len(store.bm25_index.search("retainedanchor")) == 1
    assert len(store.bm25_index.search("replacementanchor")) == payload_size
