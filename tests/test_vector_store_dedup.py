"""Cross-batch duplicate-ID dedup regression for VectorStore.add_chunks.

A repeated chunk ID split across chunk_batch_size batches must be counted and
added once, and the whole-workload existing-ID lookup must not fail on the
duplicate (chromadb 0.4.16 Collection.get rejects repeated ids).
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


def test_add_chunks_dedups_duplicate_id_across_batches(tmp_path, mock_embedder):
    from document_processor import DocumentChunk
    from vector_store import VectorStore

    db_path = tmp_path / "chroma_db"
    db_path.mkdir()

    with patch("vector_store.EmbeddingModel", return_value=mock_embedder):
        with patch("vector_store.chromadb"):
            store = VectorStore(db_path=str(db_path))
            chunks = [
                DocumentChunk(text=f"chunk {i}", source="test.txt", chunk_index=i)
                for i in range(2)
            ]
            # Same source + chunk_index => same chunk ID in two separate batches.
            chunks[1].chunk_index = chunks[0].chunk_index
            added = store.add_chunks(chunks, chunk_batch_size=1)
            assert added == 1, "duplicate ID across batches must be added once"
