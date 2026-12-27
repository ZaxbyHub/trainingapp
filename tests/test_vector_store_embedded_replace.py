"""Replacement must validate writes before deleting any stored chunks."""

from types import SimpleNamespace

import pytest

from document_processor import DocumentChunk
from tests import test_vector_store_embedded_dedup as dedup
from vector_store import BM25Index

store = dedup.store


class _ClientWithBrokenLimit:
    @property
    def max_batch_size(self):
        raise AttributeError("max_batch_size unavailable")


def _seed_bm25(store, doc_ids):
    store.bm25_index = BM25Index()
    store.bm25_index.build_index(
        [
            DocumentChunk(text="existing text", source=doc_id, doc_id=doc_id)
            for doc_id in doc_ids
        ]
    )
    store._bm25_needs_rebuild = False


def test_replace_metadata_failure_purges_both_neighbors_and_flags_rebuild(
    store, caplog
):
    payload = dedup._payload()
    stored_ids = [row["chunk_id"] for row in payload]
    # Three existence reads, then the second metadata read fails.
    reads = dedup._watch_reads(store.collection, stored_ids, fail_on_read=5)
    _seed_bm25(store, [f"old-{key}" for key in stored_ids] + ["unrelated-doc"])

    store.add_chunks_with_embeddings(payload, on_conflict="replace")

    remaining = {chunk.doc_id for chunk in store.bm25_index.chunks}
    assert not {"old-chunk-0", "old-chunk-1", "old-chunk-4"} & remaining
    assert "unrelated-doc" in remaining
    assert store._bm25_needs_rebuild is True
    assert dedup.READ_FAILURE in caplog.text
    assert reads == [stored_ids[:2], stored_ids[2:4], stored_ids[4:]] * 2


def test_replace_failed_only_metadata_read_still_flags_rebuild(store, caplog):
    payload = dedup._payload()
    reads = dedup._watch_reads(store.collection, ["chunk-0"], fail_on_read=4)
    _seed_bm25(store, ["old-chunk-0", "unrelated-doc"])

    store.add_chunks_with_embeddings(payload, on_conflict="replace")

    assert len(reads) == 4 and reads[-1] == ["chunk-0"]
    assert "unrelated-doc" in {chunk.doc_id for chunk in store.bm25_index.chunks}
    assert store._bm25_needs_rebuild is True
    assert dedup.READ_FAILURE in caplog.text


@pytest.mark.parametrize(
    ("case", "error_type", "match"),
    [
        ("duplicate", ValueError, None),
        ("over_cap", ValueError, None),
        ("unreadable_limit", AttributeError, "max_batch_size unavailable"),
    ],
)
def test_replace_rejections_precede_mutation(store, case, error_type, match):
    payload = dedup._payload()
    if case == "duplicate":
        payload[2]["chunk_id"] = payload[0]["chunk_id"]
        store.client = SimpleNamespace(max_batch_size=len(payload))
    elif case == "over_cap":
        store.client = SimpleNamespace(max_batch_size=len(payload) - 1)
    else:
        store.client = _ClientWithBrokenLimit()

    # A single collision would allow the delete even when the add is too large.
    dedup._watch_reads(store.collection, ["chunk-4"])
    _seed_bm25(store, ["old-chunk-4", "unrelated-doc"])
    original_chunks = list(store.bm25_index.chunks)

    with pytest.raises(error_type, match=match):
        store.add_chunks_with_embeddings(payload, on_conflict="replace")

    store.collection.delete.assert_not_called()
    store.collection.add.assert_not_called()
    assert store.bm25_index.chunks == original_chunks
    assert store._bm25_needs_rebuild is False


def test_replace_at_client_batch_limit_succeeds(store):
    payload = dedup._payload()
    dedup._watch_reads(store.collection, ["chunk-1"])
    store.client = SimpleNamespace(max_batch_size=len(payload))

    store.add_chunks_with_embeddings(payload, on_conflict="replace")

    store.collection.delete.assert_called_once_with(ids=["chunk-1"])
    store.collection.add.assert_called_once()
