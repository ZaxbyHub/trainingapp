"""Cross-batch duplicate-ID dedup regression for VectorStore.add_chunks.

Guards two protections at once:
- the whole-workload existing-ID lookup queries unique ids (chromadb 0.4.16
  Collection.get raises DuplicateIDError on repeated ids), and
- ids accepted by an earlier batch of the same call are not re-added.

Removing the unique-id conversion makes the fake lookup raise, which disables
existing-ID detection, so a pre-existing id is re-counted and the count grows.
"""
from unittest.mock import MagicMock, patch

import numpy as np
import pytest


@pytest.fixture
def mock_embedder():
    mock = MagicMock()

    def encode_with_matching_size(texts, **kwargs):
        return np.array([[0.1, 0.2, 0.3] for _ in range(len(texts))])

    mock.encode.side_effect = encode_with_matching_size
    return mock


def _fake_collection(existing_ids):
    coll = MagicMock()

    def get(ids=None, **kwargs):
        ids = list(ids or [])
        if len(ids) != len(set(ids)):
            raise ValueError("DuplicateIDError: repeated ids")
        return {"ids": [i for i in ids if i in existing_ids]}

    coll.get.side_effect = get
    coll.add = MagicMock()
    coll.count = MagicMock(return_value=len(existing_ids))
    return coll


def test_dedup_lookup_slices_below_backend_limit(tmp_path, mock_embedder, monkeypatch):
    """A workload larger than the query slice still dedups against storage."""
    import vector_store
    from document_processor import DocumentChunk
    from vector_store import VectorStore

    db_path = tmp_path / "chroma_db"
    db_path.mkdir()
    monkeypatch.setattr(vector_store, "_DEDUP_QUERY_SLICE", 2)
    pre_existing = "test.txt_0"

    seen_calls = []

    coll = MagicMock()

    def get(ids=None, **kwargs):
        ids = list(ids or [])
        seen_calls.append(len(ids))
        if len(ids) != len(set(ids)):
            raise ValueError("DuplicateIDError: repeated ids")
        return {"ids": [i for i in ids if i in pre_existing_set]}

    pre_existing_set = {pre_existing}
    coll.get.side_effect = get
    coll.add = MagicMock()
    coll.count = MagicMock(return_value=1)

    with patch("vector_store.EmbeddingModel", return_value=mock_embedder):
        with patch("vector_store.chromadb"):
            store = VectorStore(db_path=str(db_path))
            store.collection = coll
            chunks = [
                DocumentChunk(text=f"chunk {i}", source="test.txt", chunk_index=i)
                for i in range(5)
            ]
            added = store.add_chunks(chunks, chunk_batch_size=2)
            # 5 unique ids, slice=2 => reads of 2,2,1; pre-existing excluded.
            assert seen_calls == [2, 2, 1]
            assert added == 4


def test_add_chunks_dedups_duplicate_and_existing_across_batches(
    tmp_path, mock_embedder
):
    from document_processor import DocumentChunk
    from vector_store import VectorStore

    db_path = tmp_path / "chroma_db"
    db_path.mkdir()
    pre_existing = "test.txt_0"

    with patch("vector_store.EmbeddingModel", return_value=mock_embedder):
        with patch("vector_store.chromadb"):
            store = VectorStore(db_path=str(db_path))
            store.collection = _fake_collection({pre_existing})
            chunks = [
                DocumentChunk(text="chunk a", source="test.txt", chunk_index=0),
                DocumentChunk(text="chunk b", source="test.txt", chunk_index=1),
                DocumentChunk(text="chunk b dup", source="test.txt", chunk_index=1),
            ]
            # chunk_batch_size=1 => three batches; the duplicate spans batches 2-3
            # and the pre-existing id is in batch 1.
            added = store.add_chunks(chunks, chunk_batch_size=1)
            assert added == 1, "only the genuinely new id is added"
