"""
Vector Store Module
Manages document embeddings and similarity search using ChromaDB.
"""

import json
import os
import re
import sys
import tempfile
import threading
import uuid
from inspect import getattr_static
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Set, Tuple

try:
    import chromadb
    from chromadb.config import Settings

    CHROMADB_AVAILABLE = True
except ImportError:
    CHROMADB_AVAILABLE = False

try:
    from sentence_transformers import SentenceTransformer

    SENTENCE_TRANSFORMERS_AVAILABLE = True
except ImportError:
    SENTENCE_TRANSFORMERS_AVAILABLE = False

# Check if sentence-transformers version supports local_files_only kwarg
# (added in sentence-transformers >= 2.2.0)
try:
    import sentence_transformers as _st

    _st_version = tuple(int(x) for x in _st.__version__.split(".")[:2])
    _ST_SUPPORTS_LOCAL_FILES_ONLY = _st_version >= (2, 2)
except Exception:
    _ST_SUPPORTS_LOCAL_FILES_ONLY = False

try:
    from rank_bm25 import BM25Okapi

    BM25_AVAILABLE = True
except ImportError:
    BM25_AVAILABLE = False

import logging

from document_processor import DocumentChunk
from query_transformer import STOP_WORDS
from recency import (
    DEFAULT_FLOOR,
    DEFAULT_FLOOR_MONTHS,
    apply_recency_prior,
    winning_claim,
)
from utils import rrf_fuse

logger = logging.getLogger(__name__)

# Max ids per collection.get() dedup read; keeps well under the SQLite
# bound-variable limit that chromadb 0.4.16 hits with one placeholder per id.
_DEDUP_QUERY_SLICE = 5000

# Module-level lock for ChromaDB operations to prevent concurrent read-write race conditions
_chroma_lock = threading.RLock()


def _is_canonical_uuid4(value: Any) -> bool:
    """Return whether value is a canonical lowercase RFC 4122 UUID v4."""
    if not isinstance(value, str):
        return False
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        return False
    return (
        str(parsed) == value and parsed.version == 4 and parsed.variant == uuid.RFC_4122
    )


class PendingDocumentDeleteError(ValueError):
    """Raised when ingest targets an identity whose user delete is pending."""


class EmbeddingModel:
    """Wrapper for sentence transformer embedding model."""

    DEFAULT_MODEL = "BAAI/bge-small-en-v1.5"

    def __init__(self, model_name: Optional[str] = None):
        if not SENTENCE_TRANSFORMERS_AVAILABLE:
            raise ImportError(
                "sentence-transformers not installed. Run: pip install sentence-transformers"
            )

        self.model_name = model_name or self.DEFAULT_MODEL
        # local_files_only kwarg was added in sentence-transformers >= 2.2.0
        if _ST_SUPPORTS_LOCAL_FILES_ONLY:
            self._model_args = {"local_files_only": True}
        else:
            self._model_args = {}
        self.model = None

        local_model_path = Path("./models/bge-small-en-v1.5/")

        if getattr(sys, "frozen", False):
            # Running in PyInstaller bundle
            bundle_path = Path(sys._MEIPASS) / "bundled_models" / "bge-small-en-v1.5"
            if bundle_path.exists() and any(bundle_path.iterdir()):
                # Bundle has model files - use them
                self.model_name = str(bundle_path)
                logger.info("Loading embedding model from bundle: %s", self.model_name)
            else:
                # No bundled model - try local fallback
                logger.warning(
                    "Bundled embedding model not found, checking local fallback..."
                )
                if local_model_path.exists() and any(local_model_path.iterdir()):
                    # Use local fallback with local_files_only to prevent download
                    self.model_name = str(local_model_path)
                    logger.info(
                        "Loading embedding model from local fallback: %s",
                        self.model_name,
                    )
                else:
                    # Model not found anywhere - raise clear error
                    expected_path = local_model_path.resolve()
                    raise FileNotFoundError(
                        f"Embedding model not found.\n"
                        f"  Expected path: {expected_path}\n"
                        f"  Install instructions: Download BAAI/bge-small-en-v1.5 "
                        f"to {expected_path}"
                    )
        else:
            # Running in development mode
            if local_model_path.exists() and any(local_model_path.iterdir()):
                # Use local model with local_files_only to prevent download
                self.model_name = str(local_model_path)
                logger.info(
                    "Loading embedding model from local path: %s", self.model_name
                )
            else:
                # Try HuggingFace cache with local_files_only=True to prevent download
                logger.info("Loading embedding model: %s (cache-only)", self.model_name)

    def _ensure_model_loaded(self):
        """Lazy-load the SentenceTransformer model if not already loaded."""
        if self.model is not None:
            return

        # Helper: try loading with _model_args; if TypeError (e.g. older
        # sentence-transformers doesn't support local_files_only), retry without kwargs
        def _try_load(name: str) -> None:
            try:
                self.model = SentenceTransformer(name, **self._model_args)
            except TypeError as e:
                if self._model_args and "local_files_only" in str(e):
                    logger.warning(
                        "sentence-transformers does not support local_files_only; "
                        "loading without it (may attempt network download)"
                    )
                    self.model = SentenceTransformer(name)
                else:
                    raise

        if self.model is None:
            local_model_path = Path("./models/bge-small-en-v1.5/")

            if getattr(sys, "frozen", False):
                # Running in PyInstaller bundle
                bundle_path = (
                    Path(sys._MEIPASS) / "bundled_models" / "bge-small-en-v1.5"
                )
                if bundle_path.exists() and any(bundle_path.iterdir()):
                    # Bundle has model files - use them
                    self.model_name = str(bundle_path)
                    logger.info(
                        "Loading embedding model from bundle: %s", self.model_name
                    )
                    _try_load(self.model_name)
                    logger.info("[OK] Embedding model loaded")
                else:
                    # No bundled model - try local fallback
                    logger.warning(
                        "Bundled embedding model not found, checking local fallback..."
                    )
                    if local_model_path.exists() and any(local_model_path.iterdir()):
                        # Use local fallback with local_files_only to prevent download
                        self.model_name = str(local_model_path)
                        logger.info(
                            "Loading embedding model from local fallback: %s",
                            self.model_name,
                        )
                        _try_load(self.model_name)
                        logger.info("[OK] Embedding model loaded")
                    else:
                        # Model not found anywhere - raise clear error
                        expected_path = local_model_path.resolve()
                        raise FileNotFoundError(
                            f"Embedding model not found.\n"
                            f"  Expected path: {expected_path}\n"
                            f"  Install instructions: Download BAAI/bge-small-en-v1.5 "
                            f"to {expected_path}"
                        )
            else:
                # Running in development mode
                if local_model_path.exists() and any(local_model_path.iterdir()):
                    # Use local model with local_files_only to prevent download
                    logger.info(
                        "Loading embedding model from local path: %s", self.model_name
                    )
                    _try_load(self.model_name)
                    logger.info("[OK] Embedding model loaded")
                else:
                    # Try HuggingFace cache with local_files_only=True to prevent download
                    logger.info(
                        "Loading embedding model: %s (cache-only)", self.model_name
                    )
                    try:
                        _try_load(self.model_name)
                        logger.info("[OK] Embedding model loaded")
                    except OSError as e:
                        # Model not in cache - raise helpful error
                        expected_path = local_model_path.resolve()
                        raise FileNotFoundError(
                            f"Embedding model not found in HuggingFace cache.\n"
                            f"  Model name: {self.model_name}\n"
                            f"  Expected local path: {expected_path}\n"
                            f"  Install instructions: Download BAAI/bge-small-en-v1.5 "
                            f"to {expected_path}"
                        ) from e

    def encode(
        self, texts: List[str], batch_size: Optional[int] = None
    ) -> List[List[float]]:
        """Encode texts to embeddings."""
        if batch_size is not None and batch_size <= 0:
            raise ValueError(f"batch_size must be positive, got {batch_size}")
        if not texts:
            return []
        self._ensure_model_loaded()
        encode_kwargs = {"show_progress_bar": len(texts) > 10}
        if batch_size is not None:
            encode_kwargs["batch_size"] = batch_size
        embeddings = self.model.encode(texts, **encode_kwargs)
        return embeddings.tolist()

    def encode_single(self, text: str) -> List[float]:
        """Encode a single text to embedding."""
        self._ensure_model_loaded()
        embedding = self.model.encode([text])
        return embedding[0].tolist()


class BM25Index:
    """BM25 indexing and search functionality with incremental updates.

    This implementation supports O(k) updates for k new chunks, avoiding full
    corpus rebuilds on each addition. Maintains:
    - self.chunks: list of all chunks
    - self._tokenized: list of tokenized chunks (aligned with self.chunks)
    - self._doc_freqs: dict {term: number of docs containing term}
    - self._avgdl: average document length
    - self._idf_cache: cached IDF values (invalidated when new docs added)
    """

    def __init__(self):
        """Initialize empty index."""
        self.chunks: List[DocumentChunk] = []
        self._tokenized: List[List[str]] = []
        self._doc_freqs: Dict[str, int] = {}
        self._avgdl: float = 0.0
        self._total_token_count: int = 0  # Running total for incremental avgdl
        self._idf_cache: Optional[Dict[str, float]] = None
        self._lock = threading.RLock()
        self.bm25_index = None  # Kept for backward compatibility

    def _tokenize(self, text: str) -> List[str]:
        """Tokenize text for BM25: lowercase, strip punctuation via regex,
        remove stop words, filter short tokens."""
        tokens = re.findall(r"[a-zA-Z0-9]+", text.lower())
        return [t for t in tokens if t not in STOP_WORDS and len(t) > 2]

    def _update_doc_frequencies(self, new_tokenized: List[List[str]]):
        """Incrementally update document frequencies with new chunks.

        Args:
            new_tokenized: List of tokenized new chunks.
        """
        for tokens in new_tokenized:
            # Count unique terms in this document
            unique_terms = set(tokens)
            for term in unique_terms:
                self._doc_freqs[term] = self._doc_freqs.get(term, 0) + 1

    def _compute_idf(self) -> Dict[str, float]:
        """Compute IDF values from document frequencies.

        Returns:
            Dict mapping terms to their IDF values.
        """
        N = len(self.chunks)
        if N == 0:
            return {}

        idf_cache = {}
        for term, df in self._doc_freqs.items():
            # Standard BM25 IDF formula
            idf_cache[term] = (N - df + 0.5) / (df + 0.5)

        return idf_cache

    def rebuild(self):
        """Explicit full rebuild of the index from all chunks.

        Use this when you need to rebuild from scratch (e.g., after deletions).
        """
        if not self.chunks:
            self._tokenized = []
            self._doc_freqs = {}
            self._avgdl = 0.0
            self._idf_cache = None
            return

        # Rebuild everything from scratch
        # Handle both DocumentChunk objects and raw strings (for backward compat)
        self._tokenized = [
            self._tokenize(chunk.text if hasattr(chunk, "text") else str(chunk))
            for chunk in self.chunks
        ]
        self._doc_freqs = {}

        # Compute document frequencies
        for tokens in self._tokenized:
            unique_terms = set(tokens)
            for term in unique_terms:
                self._doc_freqs[term] = self._doc_freqs.get(term, 0) + 1

        # Compute average document length
        total_len = sum(len(tokens) for tokens in self._tokenized)
        self._avgdl = total_len / len(self.chunks)

        # Invalidate IDF cache (will be computed lazily on first search)
        self._idf_cache = None

        # Also rebuild the legacy BM25Okapi index for backward compatibility
        if BM25_AVAILABLE and self._tokenized:
            self.bm25_index = BM25Okapi(self._tokenized)
            if len(self.chunks) > 10000:
                logger.warning(
                    "Large BM25 corpus: %d chunks. Search performance may degrade.",
                    len(self.chunks),
                )
        else:
            self.bm25_index = None

    def build_index(self, chunks: List[DocumentChunk]):
        """Build BM25 index from chunks (full rebuild).

        Args:
            chunks: List of DocumentChunk objects to index.
        """
        self.chunks = chunks
        self.rebuild()

    def add_documents(self, chunks: List[DocumentChunk], rebuild_index: bool = False):
        """Add multiple documents to the BM25 index incrementally.

        This method performs O(k) updates where k is the number of new chunks,
        avoiding the O(N) cost of rebuilding the entire index.

        Args:
            chunks: List of DocumentChunk objects to add.
            rebuild_index: If True, update the legacy BM25Okapi index immediately.
                          If False (default), only update incremental structures.
                          The incremental score computation doesn't need the legacy index.
        """
        if rebuild_index:
            # Full rebuild path: extend chunks, then rebuild via build_index()
            if chunks:
                self.chunks.extend(chunks)
                new_tokenized = [self._tokenize(chunk.text) for chunk in chunks]
                self._tokenized.extend(new_tokenized)
                self._update_doc_frequencies(new_tokenized)
                self._total_token_count += sum(len(t) for t in new_tokenized)
                self._avgdl = self._total_token_count / len(self.chunks)
                self._idf_cache = None
            self.build_index(self.chunks)
            return

        if not chunks:
            return

        # Step 1: Extend chunks
        self.chunks.extend(chunks)

        # Step 2: Tokenize only the NEW chunks
        new_tokenized = [self._tokenize(chunk.text) for chunk in chunks]
        self._tokenized.extend(new_tokenized)

        # Step 3: Update doc frequencies incrementally
        self._update_doc_frequencies(new_tokenized)

        # Step 4: Update average document length incrementally (O(k) not O(N))
        # Add only the new token counts to the running total
        self._total_token_count += sum(len(t) for t in new_tokenized)
        self._avgdl = self._total_token_count / len(self.chunks)

        # Step 5: Invalidate IDF cache
        self._idf_cache = None

        # Step 6: Rebuild legacy BM25Okapi index if needed
        if rebuild_index:
            if BM25_AVAILABLE and self._tokenized:
                self.bm25_index = BM25Okapi(self._tokenized)
                if len(self.chunks) > 10000:
                    logger.warning(
                        "Large BM25 corpus: %d chunks. Search performance may degrade.",
                        len(self.chunks),
                    )
            else:
                self.bm25_index = None

    def add_document(self, chunk_id: str, text: str, rebuild_index: bool = True):
        """Add a single document to the BM25 index.

        Args:
            chunk_id: Unique identifier for the document.
            text: Document text content.
            rebuild_index: If True (default), update the index immediately.
                          If False, caller must manually call rebuild() later.
        """
        self.add_documents(
            [
                DocumentChunk(
                    text=text, source=chunk_id, chunk_index=len(self.chunks), page=None
                )
            ],
            rebuild_index=rebuild_index,
        )

    def search(self, query: str, top_k: int = 10) -> List[Tuple[int, float]]:
        """Search for top_k results based on BM25 scores.

        Uses incremental score computation with cached IDF values.
        Thread-safe: acquires self._lock to prevent race conditions with add_chunks.

        Args:
            query: Search query string.
            top_k: Maximum number of results to return.

        Returns:
            List of (chunk_index, score) tuples sorted by score descending.
        """
        with self._lock:
            if not self._doc_freqs:
                return []

            tokenized_query = self._tokenize(query)
            if not tokenized_query:
                return []

            # Compute IDF lazily if needed
            if self._idf_cache is None:
                self._idf_cache = self._compute_idf()

            avgdl = self._avgdl
            k1 = 1.5
            b = 0.75

            # Pre-compute doc lengths
            doc_lens = [len(t) for t in self._tokenized]

            scores = []
            for i, tokens in enumerate(self._tokenized):
                score = 0.0
                doc_len = doc_lens[i]
                for term in tokenized_query:
                    if term in self._doc_freqs:
                        idf = self._idf_cache.get(term, 0)
                        tf = tokens.count(term)
                        numerator = idf * tf * (k1 + 1)
                        denominator = tf + k1 * (1 - b + b * doc_len / avgdl)
                        score += numerator / denominator if denominator > 0 else 0
                if score > 0:
                    scores.append((i, score))

            scores.sort(key=lambda x: x[1], reverse=True)
            return scores[:top_k]

    def save(self, path: str):
        """Save chunks to JSON (BM25 index is rebuilt on load)."""
        import dataclasses

        data = {"chunks": [dataclasses.asdict(chunk) for chunk in self.chunks]}
        json_path = path.replace(".pkl", ".json") if path.endswith(".pkl") else path
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(data, f)

    def load(self, path: str):
        """Load chunks from JSON and rebuild BM25 index."""
        from document_processor import DocumentChunk

        json_path = path.replace(".pkl", ".json") if path.endswith(".pkl") else path
        if not os.path.exists(json_path):
            # No saved index — start fresh
            self.chunks = []
            self._tokenized = []
            self._doc_freqs = {}
            self._avgdl = 0.0
            self._idf_cache = None
            self.bm25_index = None
            return
        with open(json_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        self.chunks = [
            DocumentChunk(**chunk_dict) for chunk_dict in data.get("chunks", [])
        ]
        # Rebuild BM25 from scratch
        self.rebuild()


class VectorStore:
    """Manages document chunks and embeddings using ChromaDB."""

    COLLECTION_NAME = "documents"
    METADATA_FILE = "store_metadata.json"

    def __init__(
        self,
        db_path: str = "./chroma_db",
        embedding_model: Optional[str] = None,
        pack_status_provider: Optional[Any] = None,
        recency_floor: float = DEFAULT_FLOOR,
        recency_floor_months: float = DEFAULT_FLOOR_MONTHS,
    ):
        if not CHROMADB_AVAILABLE:
            raise ImportError("chromadb not installed. Run: pip install chromadb")

        self.db_path = Path(db_path)
        self.db_path.mkdir(parents=True, exist_ok=True)
        # C4 (issue #71): returns the active pack claims
        # (PackManager.active_pack_claims shape) for version precedence and
        # recency. None/absent/failed -> the prior is fully neutral.
        self.pack_status_provider = pack_status_provider
        self.recency_floor = recency_floor
        self.recency_floor_months = recency_floor_months
        self._pack_provider_warned = False

        self.embedder = EmbeddingModel(embedding_model)

        self.client = chromadb.PersistentClient(
            path=str(self.db_path), settings=Settings(anonymized_telemetry=False)
        )

        self.collection = self.client.get_or_create_collection(
            name=self.COLLECTION_NAME, metadata={"hnsw:space": "cosine"}
        )

        self.bm25_index: Optional[BM25Index] = None

        self._load_metadata()
        self._lock = threading.RLock()
        if self._metadata_needs_save:
            self._save_metadata()
            self._metadata_needs_save = False
        self._bm25_needs_rebuild = self.metadata.get("chunk_count", 0) > 0

        self.metadata["chunk_count"] = self._safe_collection_count()
        logger.info("[OK] Vector store initialized at %s", self.db_path)
        logger.info("  Documents: %d", self.metadata.get("document_count", 0))
        logger.info("  Chunks: %d", self.metadata["chunk_count"])

    def _reset_corrupt_collection(self, exc: Exception) -> None:
        """Recreate a stale or incompatible Chroma collection so startup keeps working."""
        logger.warning(
            "Chroma collection appears incompatible or stale; recreating it: %s",
            exc,
        )
        try:
            self.client.delete_collection(self.COLLECTION_NAME)
        except Exception as delete_exc:
            logger.warning(
                "Could not delete stale Chroma collection %s: %s",
                self.COLLECTION_NAME,
                delete_exc,
            )
        self.collection = self.client.create_collection(
            name=self.COLLECTION_NAME, metadata={"hnsw:space": "cosine"}
        )
        self.metadata = {"document_count": 0, "chunk_count": 0, "documents": {}}
        self._save_metadata()

    def _safe_collection_count(self) -> int:
        """Count collection items while tolerating stale or incompatible Chroma state."""
        try:
            count = self.collection.count()
            if not isinstance(count, int):
                raise ValueError(f"count() returned non-int value: {count!r}")
            return count
        except Exception as exc:
            fallback = (
                self.metadata.get("chunk_count", 0) if hasattr(self, "metadata") else 0
            )
            try:
                fallback = int(fallback)
            except (TypeError, ValueError):
                fallback = 0
            if isinstance(
                exc,
                (KeyError, ValueError, RuntimeError, TypeError, AttributeError),
            ):
                try:
                    self._reset_corrupt_collection(exc)
                    return 0
                except Exception as reset_exc:
                    logger.warning(
                        "Stale Chroma collection recovery failed; metadata fallback %s: %s",
                        fallback,
                        reset_exc,
                    )
            logger.warning(
                "Chroma collection.count() failed; using metadata fallback %s: %s",
                fallback,
                exc,
            )
            return max(0, fallback)

    def _rebuild_bm25_if_needed(self):
        """Rebuild BM25 index lazily on first search if needed."""
        with _chroma_lock:
            with self._lock:
                if not self._bm25_needs_rebuild:
                    return

                try:
                    replacement = BM25Index()
                    all_data = self.collection.get(include=["documents", "metadatas"])
                    docs = all_data.get("documents") or []
                    metas = all_data.get("metadatas") or []
                    # C4 (issue #71): ids ride along so BM25 chunks keep the
                    # content-hash chunk identity (the vector leg resolves it
                    # from metadata; BM25 has no other source for it).
                    all_ids = all_data.get("ids") or []
                    if docs and metas:
                        all_chunks = []
                        for idx_i, (doc, meta) in enumerate(zip(docs, metas)):
                            if (
                                not meta
                                or "source" not in meta
                                or "chunk_index" not in meta
                            ):
                                continue
                            chunk = DocumentChunk(
                                text=doc,
                                source=meta["source"],
                                chunk_index=meta["chunk_index"],
                                page=meta.get("page"),
                                doc_id=meta.get("doc_id"),
                                source_path=meta.get("source_path"),
                                chunk_id=(
                                    all_ids[idx_i]
                                    if idx_i < len(all_ids)
                                    else meta.get("chunk_id")
                                ),
                                pack_id=meta.get("pack_id"),
                                pack_version=meta.get("pack_version"),
                                pack_published_at=meta.get("pack_published_at"),
                            )
                            all_chunks.append(chunk)
                        if all_chunks:
                            replacement.build_index(all_chunks)
                            logger.info(
                                "[OK] BM25 index rebuilt on first search: %d chunks",
                                len(all_chunks),
                            )
                except Exception as e:
                    logger.warning("BM25 index rebuild failed on first search: %s", e)
                    # build_index may have partially mutated its target before
                    # raising; leave a known-empty index for vector-only
                    # fallback rather than exposing stale keyword results.
                    try:
                        replacement = BM25Index()
                    except Exception as reset_error:
                        replacement = None
                        logger.warning(
                            "Could not reset BM25 index after rebuild failure: %s",
                            reset_error,
                        )

                self.bm25_index = replacement
                # Always reset flag, even on failure - don't keep retrying
                self._bm25_needs_rebuild = False

    def _load_metadata(self):
        """Load and durably backfill generation metadata for stored rows."""
        metadata_path = self.db_path / self.METADATA_FILE
        if metadata_path.exists():
            with open(metadata_path, "r", encoding="utf-8") as f:
                self.metadata = json.load(f)
        else:
            self.metadata = {"document_count": 0, "chunk_count": 0, "documents": {}}

        self._metadata_needs_save = False
        documents = self.metadata.get("documents", {})
        if not isinstance(documents, dict):
            return

        for key, entry in list(documents.items()):
            if not isinstance(entry, dict):
                # Unknown legacy values cannot safely be mapped to a document
                # incarnation. They remain unavailable for token-bound deletion.
                continue
            if "source_display" not in entry:
                # Old-style entry — the key IS the source/basename. Preserve an
                # already stored generation if a partial migration left one.
                migrated = {
                    "doc_id": key,
                    "source_display": key,
                    "source_path": key,
                    "chunks": entry.get("chunks", 0),
                    "added_at": entry.get("added_at", ""),
                }
                if "generation" in entry:
                    migrated["generation"] = entry["generation"]
                documents[key] = migrated
                entry = migrated
                self._metadata_needs_save = True
            if not _is_canonical_uuid4(entry.get("generation")):
                entry["generation"] = str(uuid.uuid4())
                self._metadata_needs_save = True

    def _save_metadata(self):
        """Atomically replace the on-disk store metadata document."""
        # Serialize snapshots and replacements with in-process metadata changes.
        with self._lock:
            metadata_path = self.db_path / self.METADATA_FILE
            temporary_path = None
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    dir=str(metadata_path.parent),
                    prefix=f".{metadata_path.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as temporary_file:
                    temporary_path = temporary_file.name
                    json.dump(self.metadata, temporary_file, indent=2)
                    temporary_file.flush()
                    os.fsync(temporary_file.fileno())
                os.replace(temporary_path, metadata_path)
                temporary_path = None
            finally:
                if temporary_path is not None:
                    try:
                        os.unlink(temporary_path)
                    except OSError:
                        logger.warning("Could not remove temporary metadata file")

    @staticmethod
    def _ingest_doc_key(metadata: Dict[str, Any]) -> Optional[str]:
        """Return the same stable key used by document metadata entries."""
        key = metadata.get("doc_id") or metadata.get("source")
        return key if isinstance(key, str) else None

    def _block_pending_user_deletes_for_ingest_locked(
        self, doc_keys: Set[str]
    ) -> Set[str]:
        """Block identities with pending exact user deletions.

        Callers hold ``_chroma_lock`` followed by ``self._lock``. A pending
        delete is durable state owned by the delete path; ingest must not
        resume it or clear its marker as a side effect.
        """
        pending_deletes = self.metadata.get("pending_user_deletes", {})
        if not isinstance(pending_deletes, dict):
            return set()

        return {key for key in doc_keys if key in pending_deletes}

    def add_chunks(
        self,
        chunks: List[DocumentChunk],
        chunk_batch_size: int = 100,
        embed_batch_size: Optional[int] = None,
        rebuild_index: bool = False,
        blocked_doc_ids: Optional[Set[str]] = None,
    ) -> int:
        """Add document chunks to the vector store.

        Args:
            chunks: List of DocumentChunk objects to add.
            chunk_batch_size: Number of chunks to process per iteration (controls loop step).
            embed_batch_size: Batch size for embedder.encode() calls (for GPU/CPU batching).
                              If None, embedder uses its default batching.
            rebuild_index: If True, rebuild the legacy BM25Okapi index after adding.
                          If False (default), only update incremental BM25 structures.
            blocked_doc_ids: Optional set populated with stable document identities
                             blocked by pending user deletes. The integer return
                             value is unchanged.
        """
        if chunk_batch_size <= 0:
            raise ValueError(
                f"chunk_batch_size must be positive, got {chunk_batch_size}"
            )
        if not chunks:
            return 0

        # Phase 1: Prepare batch data INSIDE lock (fast, no CPU work)
        batch_data: List[Tuple[List[str], List[str], List[Dict]]] = []
        with self._lock:
            for i in range(0, len(chunks), chunk_batch_size):
                batch = chunks[i : i + chunk_batch_size]
                texts = [chunk.text for chunk in batch]
                ids = [
                    f"{getattr(chunk, 'doc_id', None) or chunk.source}_{chunk.chunk_index}"
                    for chunk in batch
                ]
                metadatas = [
                    {
                        "source": chunk.source,
                        "chunk_index": chunk.chunk_index,
                        "page": chunk.page if chunk.page is not None else -1,
                        "doc_id": getattr(chunk, "doc_id", None) or chunk.source,
                        "source_path": getattr(chunk, "source_path", None)
                        or chunk.source,
                    }
                    for chunk in batch
                ]
                batch_data.append((texts, ids, metadatas))

        # Phase 2: Compute embeddings OUTSIDE _chroma_lock (CPU-intensive, no ChromaDB access).
        # With no explicit embed batch size, encode the whole workload in a single call so
        # the embedder runs at its maximum internal batching and pays per-call overhead once.
        # The workload is unchanged: same texts, same order, same embeddings.
        def _as_embedding_list(raw, n_texts):
            if not isinstance(raw, list):
                try:
                    raw = raw.tolist()
                except Exception:
                    raw = list(raw)
            if len(raw) == 1 and n_texts > 1:
                raw = [raw[0] for _ in range(n_texts)]
            return raw

        all_embeddings: List[List[float]] = []
        if embed_batch_size is None:
            all_texts = [text for texts, _, _ in batch_data for text in texts]
            all_embeddings = _as_embedding_list(
                self.embedder.encode(all_texts), len(all_texts)
            )
        else:
            for texts, _, _ in batch_data:
                embeddings = self.embedder.encode(texts, batch_size=embed_batch_size)
                all_embeddings.extend(_as_embedding_list(embeddings, len(texts)))

        # Phase 3: Write to ChromaDB + BM25 INSIDE _chroma_lock (atomic)
        added = 0
        added_chunks: List[DocumentChunk] = []
        added_chunk_ids: List[str] = []
        bm25_error: Optional[Exception] = None
        embedding_idx = 0

        with _chroma_lock:
            # All ChromaDB and BM25 operations inside _chroma_lock
            with self._lock:
                doc_keys = {
                    key
                    for key in (
                        getattr(chunk, "doc_id", None) or chunk.source
                        for chunk in chunks
                    )
                    if isinstance(key, str)
                }
                blocked_doc_keys = self._block_pending_user_deletes_for_ingest_locked(
                    doc_keys
                )
                if blocked_doc_ids is not None:
                    blocked_doc_ids.update(blocked_doc_keys)
                blocked_pack_keys = set()
                for chunk in chunks:
                    meta_key = getattr(chunk, "doc_id", None) or chunk.source
                    if (
                        isinstance(meta_key, str)
                        and meta_key in blocked_doc_keys
                        and any(
                            getattr(chunk, field, None)
                            for field in (
                                "pack_id",
                                "pack_version",
                                "pack_published_at",
                            )
                        )
                    ):
                        blocked_pack_keys.add(meta_key)
                if blocked_pack_keys:
                    raise PendingDocumentDeleteError(
                        "Cannot ingest pack chunks while an exact user deletion "
                        f"is pending: {sorted(blocked_pack_keys)}"
                    )
                documents_metadata = self.metadata["documents"]
                previous_document_entries = {
                    key: (
                        key in documents_metadata,
                        dict(documents_metadata[key])
                        if isinstance(documents_metadata.get(key), dict)
                        else documents_metadata.get(key),
                    )
                    for key in doc_keys
                }
                previous_metadata_counts = {
                    key: (key in self.metadata, self.metadata.get(key))
                    for key in ("document_count", "chunk_count")
                }
                pre_rotated_generations = {}

                def rollback_after_metadata_persistence_failure():
                    for key, (
                        was_present,
                        old_entry,
                    ) in previous_document_entries.items():
                        if was_present:
                            documents_metadata[key] = old_entry
                        else:
                            documents_metadata.pop(key, None)
                    for key, generation in pre_rotated_generations.items():
                        entry = documents_metadata.get(key)
                        if isinstance(entry, dict):
                            # Keep the already durable token; restoring the old
                            # token would make changed content deletable by stale UI.
                            entry["generation"] = generation
                    for key, (
                        was_present,
                        old_value,
                    ) in previous_metadata_counts.items():
                        if was_present:
                            self.metadata[key] = old_value
                        else:
                            self.metadata.pop(key, None)
                    try:
                        if added_chunk_ids:
                            self.collection.delete(ids=added_chunk_ids)
                            remaining_ids = (
                                self.collection.get(ids=added_chunk_ids).get("ids")
                                or []
                            )
                            if remaining_ids:
                                raise RuntimeError(
                                    "new chunks remained after exact rollback"
                                )
                            self._bm25_needs_rebuild = True
                    except Exception as rollback_error:
                        self._bm25_needs_rebuild = True
                        added_doc_keys = {
                            key
                            for key in (
                                getattr(chunk, "doc_id", None) or chunk.source
                                for chunk in added_chunks
                            )
                            if isinstance(key, str)
                        }
                        for key in added_doc_keys:
                            entry = documents_metadata.get(key)
                            if isinstance(entry, dict):
                                entry.pop("generation", None)
                        try:
                            self._save_metadata()
                        except Exception as unavailable_error:
                            logger.error(
                                "add_chunks: could not persist fail-closed generation state: %s",
                                unavailable_error,
                            )
                        logger.error(
                            "add_chunks: exact Chroma rollback failed after metadata save: %s",
                            rollback_error,
                        )

                if chunks and all(
                    isinstance(meta_key, str) and meta_key in blocked_doc_keys
                    for meta_key in (
                        getattr(chunk, "doc_id", None) or chunk.source
                        for chunk in chunks
                    )
                ):
                    raise PendingDocumentDeleteError(
                        "Cannot ingest a document while its exact user deletion "
                        "is pending"
                    )
                # Dedup read for the whole workload instead of one per batch, but
                # sliced: chromadb 0.4.16 expands ids into one SQL placeholder each,
                # so a single read above the backend bound-variable limit (~32.7k)
                # would fail and silently disable dedup. Query uniques in slices.
                existing_id_set = set()
                all_ids = list(
                    dict.fromkeys(id_ for _, ids, _ in batch_data for id_ in ids)
                )
                for slice_start in range(0, len(all_ids), _DEDUP_QUERY_SLICE):
                    slice_ids = all_ids[slice_start : slice_start + _DEDUP_QUERY_SLICE]
                    try:
                        existing = self.collection.get(ids=slice_ids)
                        if existing["ids"]:
                            existing_id_set.update(existing["ids"])
                    except Exception as e:
                        logger.warning(
                            "Could not check for existing IDs in slice, "
                            "proceeding without dedup for that slice: %s",
                            e,
                        )
                # IDs accepted by an earlier batch of this same call are no longer
                # new; the pre-read snapshot cannot see those writes.
                seen_ids = set()

                for batch_idx, (texts, ids, metadatas) in enumerate(batch_data):
                    batch_embeddings = all_embeddings[
                        embedding_idx : embedding_idx + len(texts)
                    ]
                    embedding_idx += len(texts)

                    existing_ids = existing_id_set

                    new_indices = [
                        j
                        for j, id_ in enumerate(ids)
                        if id_ not in existing_ids
                        and id_ not in seen_ids
                        and self._ingest_doc_key(metadatas[j]) not in blocked_doc_keys
                    ]
                    seen_ids.update(ids[j] for j in new_indices)

                    if new_indices:
                        batch_chunks = chunks[
                            batch_idx * chunk_batch_size : batch_idx * chunk_batch_size
                            + len(texts)
                        ]
                        keys_to_rotate = {
                            key
                            for key in (
                                self._ingest_doc_key(metadatas[j]) for j in new_indices
                            )
                            if isinstance(key, str)
                        }
                        rotation_snapshots = {}
                        for key in keys_to_rotate:
                            entry = documents_metadata.get(key)
                            if (
                                key not in pre_rotated_generations
                                and isinstance(entry, dict)
                                and _is_canonical_uuid4(entry.get("generation"))
                            ):
                                rotation_snapshots[key] = dict(entry)
                                generation = str(uuid.uuid4())
                                entry["generation"] = generation
                                pre_rotated_generations[key] = generation
                        if rotation_snapshots:
                            try:
                                # Invalidate the selected generation before any
                                # new chunk for that existing row can be committed.
                                self._save_metadata()
                            except Exception as error:
                                for key in rotation_snapshots:
                                    pre_rotated_generations.pop(key, None)
                                rollback_after_metadata_persistence_failure()
                                logger.warning(
                                    "add_chunks: could not persist pre-write generations: %s",
                                    error,
                                )
                                raise
                        self.collection.add(
                            embeddings=[batch_embeddings[j] for j in new_indices],
                            documents=[texts[j] for j in new_indices],
                            ids=[ids[j] for j in new_indices],
                            metadatas=[metadatas[j] for j in new_indices],
                        )
                        added_chunk_ids.extend(ids[j] for j in new_indices)
                        added += len(new_indices)
                        # Map back to original DocumentChunk objects
                        added_chunks.extend([batch_chunks[j] for j in new_indices])

                    logger.info(
                        "  Processed %d/%d chunks",
                        min((batch_idx + 1) * chunk_batch_size, len(chunks)),
                        len(chunks),
                    )

                added_doc_keys = {
                    key
                    for key in (
                        getattr(chunk, "doc_id", None) or chunk.source
                        for chunk in added_chunks
                    )
                    if isinstance(key, str)
                }

                # Chroma is the content source of truth. Preserve a committed
                # generation even if the in-memory keyword index needs rebuild.
                if added > 0:
                    try:
                        if not self.bm25_index:
                            self.bm25_index = BM25Index()
                        self.bm25_index.add_documents(
                            added_chunks, rebuild_index=rebuild_index
                        )
                    except Exception as error:
                        self._bm25_needs_rebuild = True
                        bm25_error = error
                        logger.warning(
                            "BM25 update after chunk addition failed; flagging rebuild: %s",
                            error,
                        )

                # A row with any newly committed chunks is a new selected
                # incarnation. A content-dedupe no-op keeps its generation.
                generation_updated_keys = set()

                # Update metadata with doc_id-aware entries
                for chunk in chunks:
                    meta_key = getattr(chunk, "doc_id", None) or chunk.source
                    if isinstance(meta_key, str) and meta_key in blocked_doc_keys:
                        continue
                    entry = self.metadata["documents"].get(meta_key)
                    if not isinstance(entry, dict):
                        entry = {
                            "doc_id": getattr(chunk, "doc_id", None) or chunk.source,
                            "source_display": chunk.source,
                            "source_path": getattr(chunk, "source_path", None)
                            or chunk.source,
                            "chunks": 0,
                            "added_at": str(
                                Path(chunk.source).stat().st_mtime
                                if Path(chunk.source).exists()
                                else ""
                            ),
                            "generation": str(uuid.uuid4()),
                        }
                        self.metadata["documents"][meta_key] = entry
                        generation_updated_keys.add(meta_key)
                    elif not _is_canonical_uuid4(entry.get("generation")):
                        # Repair an unprovable legacy value at the point this
                        # stored row is first admitted to the document surface.
                        entry["generation"] = str(uuid.uuid4())
                        generation_updated_keys.add(meta_key)
                    elif (
                        meta_key in added_doc_keys
                        and meta_key not in pre_rotated_generations
                        and meta_key not in generation_updated_keys
                    ):
                        entry["generation"] = str(uuid.uuid4())
                        generation_updated_keys.add(meta_key)
                    entry["chunks"] = max(entry.get("chunks", 0), chunk.chunk_index + 1)

                self.metadata["document_count"] = len(self.metadata["documents"])
                self.metadata["chunk_count"] = self.collection.count()
                try:
                    # Publish the new incarnation only after its generation is
                    # durable, while both writer locks still exclude readers.
                    self._save_metadata()
                except Exception as error:
                    rollback_after_metadata_persistence_failure()
                    logger.warning(
                        "add_chunks: could not persist document generations: %s",
                        error,
                    )
                    raise

        if bm25_error is not None:
            raise bm25_error
        return added

    def add_chunks_with_embeddings(
        self,
        chunks_with_vectors: List[Dict[str, Any]],
        rebuild_index: bool = False,
        on_conflict: Literal["error", "replace"] = "error",
    ) -> None:
        """Add document chunks with pre-computed embeddings to the vector store.

        Args:
            chunks_with_vectors: List of dicts, each with keys:
                - chunk_id (str): Unique identifier for the chunk
                - text (str): The chunk text content
                - embedding (list[float]): Pre-computed embedding vector
                - metadata (dict): Metadata dict with keys like source, doc_id, chunk_index, etc.
            rebuild_index: If True, rebuild the legacy BM25Okapi index after adding.
                          If False (default), only update incremental BM25 structures.
            on_conflict: What to do when a chunk_id already exists (issue #69):
                "error" (default) raises ValueError, preserving the fail-fast
                contract for existing callers; "replace" deletes the colliding
                chunks first (Chroma plus matching BM25 doc_ids) and inserts
                the new ones — the sanctioned path for pack supersede. Neither
                mode reconciles metadata["documents"]: this method performs no
                document bookkeeping (pack chunks carry doc_id metadata and no
                registry entry here).

        Raises:
            ValueError: For invalid chunk data, a stored ID conflict in "error"
                mode, or an unknown mode with a conflict. Replacement also
                rejects duplicate IDs or a batch above the client limit before
                deleting existing chunks.
            PendingDocumentDeleteError: If a pending deletion blocks a pack
                chunk or leaves no chunks eligible for ingestion.
        """
        if not chunks_with_vectors:
            return

        ids = []
        documents = []
        embeddings = []
        metadatas = []

        # Collect all chunk data first
        for chunk_data in chunks_with_vectors:
            chunk_id = chunk_data.get("chunk_id")
            text = chunk_data.get("text")
            embedding = chunk_data.get("embedding")
            metadata = chunk_data.get("metadata", {})

            if embedding is None:
                raise ValueError(f"Chunk {chunk_id} missing 'embedding' field")

            if not isinstance(embedding, list):
                raise ValueError(
                    f"Chunk {chunk_id}: 'embedding' must be a list, got {type(embedding).__name__}"
                )
            if not all(isinstance(x, (int, float)) for x in embedding):
                raise ValueError(
                    f"Chunk {chunk_id}: 'embedding' must contain only numbers"
                )

            if not chunk_id or not text or not embedding:
                raise ValueError(f"Invalid chunk data: {chunk_data}")

            ids.append(chunk_id)
            documents.append(text)
            embeddings.append(embedding)
            metadatas.append(metadata)

        # ChromaDB operations inside _chroma_lock
        with _chroma_lock:
            # Pending user deletes are durable across failed delete attempts.
            # Resolve them under the same Chroma -> instance lock order as the
            # delete path, then keep the exact document out of this write.
            with self._lock:
                doc_keys = set()
                for meta in metadatas:
                    key = self._ingest_doc_key(meta)
                    if key is not None:
                        doc_keys.add(key)
                blocked_doc_keys = self._block_pending_user_deletes_for_ingest_locked(
                    doc_keys
                )
                blocked_pack_keys = set()
                for meta in metadatas:
                    key = self._ingest_doc_key(meta)
                    if (
                        key is not None
                        and key in blocked_doc_keys
                        and (
                            meta.get("pack_id")
                            or meta.get("pack_version")
                            or meta.get("pack_published_at")
                        )
                    ):
                        blocked_pack_keys.add(key)
                if blocked_pack_keys:
                    raise PendingDocumentDeleteError(
                        "Cannot ingest pack chunks while an exact user deletion "
                        f"is pending: {sorted(blocked_pack_keys)}"
                    )

                allowed_indices = []
                for index, meta in enumerate(metadatas):
                    meta_key = self._ingest_doc_key(meta)
                    if meta_key is None or meta_key not in blocked_doc_keys:
                        allowed_indices.append(index)
                ids = [ids[index] for index in allowed_indices]
                documents = [documents[index] for index in allowed_indices]
                embeddings = [embeddings[index] for index in allowed_indices]
                metadatas = [metadatas[index] for index in allowed_indices]
            if blocked_doc_keys and not ids:
                raise PendingDocumentDeleteError(
                    "Cannot ingest a document while its exact user deletion is pending"
                )
            if not ids:
                return

            # Bound the lookup as in add_chunks, keeping the write columns aligned.
            unique_ids = list(dict.fromkeys(ids))
            all_existing_ids = set()
            for slice_start in range(0, len(unique_ids), _DEDUP_QUERY_SLICE):
                slice_ids = unique_ids[slice_start : slice_start + _DEDUP_QUERY_SLICE]
                try:
                    existing = self.collection.get(ids=slice_ids)
                    all_existing_ids.update(existing["ids"] or [])
                except Exception as e:
                    logger.warning(
                        "Could not check for existing IDs in slice, "
                        "proceeding without dedup for that slice: %s",
                        e,
                    )

            if all_existing_ids and on_conflict == "replace":
                # A sliced lookup can succeed for a batch Chroma would reject
                # on add. Check the complete incoming payload before deleting.
                if len(unique_ids) != len(ids):
                    raise ValueError("Duplicate chunk IDs in replacement batch")

                client = getattr(self, "client", None)
                # Distinguish an absent limit from an error reading the property.
                if getattr_static(client, "max_batch_size", None) is not None:
                    max_batch_size = client.max_batch_size
                    if (
                        isinstance(max_batch_size, int)
                        and not isinstance(max_batch_size, bool)
                        and 0 < max_batch_size < len(ids)
                    ):
                        raise ValueError(
                            f"Batch size {len(ids)} exceeds maximum batch size "
                            f"{max_batch_size}"
                        )

                # Fetch old document IDs for the BM25 purge before deleting.
                colliding_ids = sorted(all_existing_ids)
                removed_metadatas: List[Any] = []
                metadata_read_failed = False
                for slice_start in range(0, len(colliding_ids), _DEDUP_QUERY_SLICE):
                    slice_ids = colliding_ids[
                        slice_start : slice_start + _DEDUP_QUERY_SLICE
                    ]
                    try:
                        removed = self.collection.get(
                            ids=slice_ids, include=["metadatas"]
                        )
                        removed_metadatas.extend(removed.get("metadatas") or [])
                    except Exception as e:
                        metadata_read_failed = True
                        logger.warning(
                            "Could not fetch metadata for replaced chunk ids: %s", e
                        )
                purged_doc_ids = {
                    meta.get("doc_id")
                    for meta in removed_metadatas
                    if isinstance(meta, dict) and meta.get("doc_id")
                }
                self.collection.delete(ids=colliding_ids)
                if purged_doc_ids and self.bm25_index and self.bm25_index.chunks:
                    try:
                        remaining = [
                            c
                            for c in self.bm25_index.chunks
                            if getattr(c, "doc_id", None) not in purged_doc_ids
                        ]
                        if remaining:
                            self.bm25_index.build_index(remaining)
                            self.bm25_index.chunks = remaining
                        else:
                            self.bm25_index.bm25_index = None
                            self.bm25_index.chunks = []
                        self._bm25_needs_rebuild = len(remaining) == 0
                    except Exception as e:
                        # Chroma (source of truth) is already updated; flag the
                        # BM25 index for the lazy full rebuild rather than
                        # failing the insert with a stale-keyword index.
                        logger.warning(
                            "BM25 purge after replace failed; flagging rebuild: %s",
                            e,
                        )
                        self._bm25_needs_rebuild = True
                if metadata_read_failed:
                    # The purge cannot account for the unknown old document IDs.
                    self._bm25_needs_rebuild = True
                all_existing_ids = set()
            if all_existing_ids:
                if on_conflict != "error":
                    raise ValueError(
                        f"Unknown on_conflict mode: {on_conflict!r} "
                        '(expected "error" or "replace")'
                    )
                raise ValueError(f"Chunk IDs already exist: {all_existing_ids}")

            # Add to ChromaDB collection
            with self._lock:
                self.collection.add(
                    ids=ids,
                    documents=documents,
                    embeddings=embeddings,
                    metadatas=metadatas,
                )

                # Update BM25 index with new chunks (single rebuild)
                if not self.bm25_index:
                    self.bm25_index = BM25Index()
                new_chunks = [
                    DocumentChunk(
                        text=text,
                        source=meta.get("source", chunk_id),
                        chunk_index=meta.get("chunk_index", i),
                        page=meta.get("page"),
                        doc_id=meta.get("doc_id"),
                        source_path=meta.get("source_path"),
                        # C4 (issue #71): the BM25 leg must carry the same
                        # pack attribution as the vector leg or fused ranking
                        # would treat BM25-sourced hits as unpackaged.
                        chunk_id=chunk_id,
                        pack_id=meta.get("pack_id"),
                        pack_version=meta.get("pack_version"),
                        pack_published_at=meta.get("pack_published_at"),
                    )
                    for i, (chunk_id, text, meta) in enumerate(
                        zip(ids, documents, metadatas)
                    )
                    if chunk_id and text
                ]
                if new_chunks:
                    self.bm25_index.add_documents(
                        new_chunks, rebuild_index=rebuild_index
                    )

    def search(
        self,
        query: str,
        n_results: int = 5,
        query_embedding: Optional[List[float]] = None,
    ) -> List[Tuple[str, Dict[str, Any], float]]:
        """Search for similar documents.

        Args:
            query: Search query text.
            n_results: Maximum number of results to return.
            query_embedding: Pre-computed query embedding. If None, will be computed inside.
                            Providing this allows encoding to happen outside the lock.

        Returns:
            List of (document, metadata, similarity) tuples.
        """
        # Encode OUTSIDE lock if not provided
        if query_embedding is None:
            query_embedding = self.embedder.encode_single(query)

        with _chroma_lock:
            with self._lock:
                if self.collection.count() == 0:
                    return []

                results = self.collection.query(
                    query_embeddings=[query_embedding],
                    n_results=min(n_results, self.collection.count()),
                    include=["documents", "metadatas", "distances"],
                )

                matches = []
                if results["documents"] and results["documents"][0]:
                    for doc, meta, dist in zip(
                        results["documents"][0],
                        results["metadatas"][0],
                        results["distances"][0],
                    ):
                        similarity = 1 - dist
                        matches.append((doc, meta, similarity))

                return matches

    def get_chunks(
        self, query: str, n_results: int = 3, min_similarity: float = 0.3
    ) -> List[DocumentChunk]:
        """Get document chunks for RAG without combining context.

        Note: This method does NOT acquire the lock. It calls search() which
        handles its own locking. Encoding happens outside any lock.

        Args:
            query: Search query text.
            n_results: Maximum number of results to return.
            min_similarity: Minimum similarity threshold (default 0.3).

        Returns:
            List of DocumentChunk objects matching the query.
        """
        # Handle empty query — return empty list without loading the model
        if not query or not query.strip():
            return []

        # Encode OUTSIDE any lock
        query_embedding = self.embedder.encode_single(query)

        # Call search with pre-computed embedding (no encoding inside)
        matches = self.search(
            query, n_results=n_results, query_embedding=query_embedding
        )

        # Filter by similarity (pure Python, no lock needed)
        filtered = [
            (doc, meta, sim) for doc, meta, sim in matches if sim >= min_similarity
        ]

        if not filtered:
            return []

        chunks = []
        for doc, meta, sim in filtered:
            source = meta.get("source", "Unknown")
            chunk_index = meta.get("chunk_index", -1)
            page = meta.get("page", None)

            chunk = DocumentChunk(
                text=doc,
                source=source,
                chunk_index=chunk_index,
                page=page,
                doc_id=meta.get("doc_id"),
                source_path=meta.get("source_path"),
            )
            chunks.append(chunk)

        return chunks

    def get_chunks_by_source(
        self, source: str, indices: List[int] = None
    ) -> List[DocumentChunk]:
        """Get all chunks from a specific source document, optionally filtered by indices."""
        with _chroma_lock:
            try:
                with self._lock:
                    all_data = self.collection.get(
                        where={"source": source}, include=["documents", "metadatas"]
                    )
                    chunks = []

                    if all_data.get("documents"):
                        for doc, meta in zip(
                            all_data["documents"], all_data["metadatas"]
                        ):
                            chunk_index = meta.get("chunk_index", -1)
                            # Filter by indices if provided
                            if indices is not None and chunk_index not in indices:
                                continue
                            chunk = DocumentChunk(
                                text=doc,
                                source=meta["source"],
                                chunk_index=chunk_index,
                                page=meta["page"] if "page" in meta else None,
                                doc_id=meta.get("doc_id"),
                                source_path=meta.get("source_path"),
                            )
                            chunks.append(chunk)

                    # Sort by chunk_index
                    chunks.sort(key=lambda c: c.chunk_index)
                    return chunks
            except Exception:
                return []

    def get_chunks_by_doc_id(self, doc_id: str) -> List[DocumentChunk]:
        """Get all chunks for a document by doc_id
        (collision-safe alternative to get_chunks_by_source)."""
        with _chroma_lock:
            with self._lock:
                try:
                    all_data = self.collection.get(
                        where={"doc_id": doc_id}, include=["documents", "metadatas"]
                    )
                    chunks = []
                    docs = all_data.get("documents") or []
                    metas = all_data.get("metadatas") or []
                    ids = all_data.get("ids") or []
                    for index, (doc, meta) in enumerate(zip(docs, metas)):
                        chunk = DocumentChunk(
                            text=doc,
                            source=meta["source"],
                            chunk_index=meta["chunk_index"],
                            page=meta.get("page"),
                            doc_id=meta.get("doc_id"),
                            source_path=meta.get("source_path"),
                            chunk_id=ids[index]
                            if index < len(ids)
                            else meta.get("chunk_id"),
                            pack_id=meta.get("pack_id"),
                            pack_version=meta.get("pack_version"),
                            pack_published_at=meta.get("pack_published_at"),
                        )
                        chunks.append(chunk)

                    chunks.sort(key=lambda c: c.chunk_index)
                    return chunks
                except Exception:
                    return []

    def get_chunks_by_chunk_ids(self, chunk_ids: List[str]) -> List[DocumentChunk]:
        """Fetch bounded, exact chunk identities for trusted pack link rows."""
        ids = list(dict.fromkeys(i for i in chunk_ids if isinstance(i, str) and i))[:8]
        if not ids:
            return []
        with _chroma_lock:
            with self._lock:
                try:
                    data = self.collection.get(
                        ids=ids, include=["documents", "metadatas"]
                    )
                except Exception:
                    return []
                docs = data.get("documents") or []
                metas = data.get("metadatas") or []
                stored_ids = data.get("ids") or []
                chunks: List[DocumentChunk] = []
                for chunk_id, text, meta in zip(stored_ids, docs, metas):
                    if not isinstance(meta, dict) or "source" not in meta:
                        continue
                    chunks.append(
                        DocumentChunk(
                            text=text,
                            source=meta["source"],
                            chunk_index=meta.get("chunk_index", -1),
                            page=meta.get("page"),
                            doc_id=meta.get("doc_id"),
                            source_path=meta.get("source_path"),
                            chunk_id=chunk_id,
                            pack_id=meta.get("pack_id"),
                            pack_version=meta.get("pack_version"),
                            pack_published_at=meta.get("pack_published_at"),
                        )
                    )
                return chunks

    def _delete_doc_id_keyed_chunks(self, doc_id: str) -> bool:
        """Delete chunks that carry doc_id metadata but no
        metadata['documents'] entry (pack chunks, issue #69). Returns True
        if any chunk was deleted. Safe to call while holding the locks (RLocks)."""
        with _chroma_lock:
            try:
                fetched = self.collection.get(where={"doc_id": doc_id})
            except Exception as e:
                logger.warning(
                    "delete_document: doc_id lookup failed for %r: %s", doc_id, e
                )
                return False
            found_ids = fetched.get("ids") or []
            if not found_ids:
                return False
            try:
                self.collection.delete(where={"doc_id": doc_id})
            except Exception as e:
                logger.warning(
                    "delete_document: chroma delete failed for doc %r: %s", doc_id, e
                )
                return False
            removed_n = len(found_ids)

            if self.bm25_index and self.bm25_index.chunks:
                try:
                    remaining = [
                        c
                        for c in self.bm25_index.chunks
                        if getattr(c, "doc_id", None) != doc_id
                    ]
                    if remaining:
                        self.bm25_index.build_index(remaining)
                        self.bm25_index.chunks = remaining
                    else:
                        self.bm25_index.bm25_index = None
                        self.bm25_index.chunks = []
                    self._bm25_needs_rebuild = len(remaining) == 0
                except Exception as e:
                    logger.warning(
                        "BM25 purge after doc delete failed; flagging rebuild: %s", e
                    )
                    self._bm25_needs_rebuild = True

            try:
                new_chunk_count = self.collection.count()
                if not isinstance(new_chunk_count, int):
                    raise ValueError("count() did not return an integer")
            except Exception:
                new_chunk_count = max(
                    0, self.metadata.get("chunk_count", 0) - removed_n
                )
            self.metadata["chunk_count"] = new_chunk_count
            self._save_metadata()
        return True

    def delete_document(self, doc_id: str) -> bool:
        """Delete a document and all its chunks by doc_id.

        Accepts doc_id (new-style hash) or source/basename (legacy). Doc ids
        with no metadata["documents"] entry (pack chunks inserted via
        add_chunks_with_embeddings) are deleted by their doc_id metadata
        field through _delete_doc_id_keyed_chunks (issue #69).

        Returns:
            True if the document existed and was removed, False otherwise.
        """
        if not doc_id or not isinstance(doc_id, str):
            return False

        # ChromaDB operations inside _chroma_lock
        with _chroma_lock:
            with self._lock:
                doc_id = doc_id.strip()

                # Find the metadata entry: try exact match first (new-style doc_id key)
                entry = self.metadata.get("documents", {}).get(doc_id)

                # Backward compat: if not found by doc_id, try as source/basename
                if entry is None:
                    basename = os.path.basename(doc_id)
                    entry = self.metadata.get("documents", {}).get(basename)
                    if entry is not None:
                        doc_id = basename  # use the key we found

                if entry is None:
                    # Pack-manager fallback (issue #69): chunks inserted via
                    # add_chunks_with_embeddings carry doc_id metadata but no
                    # metadata["documents"] bookkeeping, so the entry-keyed
                    # path below can never see them. Delete by the doc_id
                    # metadata field so lifecycle verbs can remove them.
                    if self._delete_doc_id_keyed_chunks(doc_id):
                        return True
                    logger.warning("delete_document: no entry found for %r", doc_id)
                    return False

                # Capture removed_chunks for fallback chunk count calculation
                removed_chunks = (
                    entry.get("chunks", 0) if isinstance(entry, dict) else 0
                )

                # Delete from Chroma: use doc_id metadata field if available, else source
            try:
                if (
                    isinstance(entry, dict)
                    and entry.get("doc_id")
                    and entry["doc_id"] != entry.get("source_display")
                ):
                    # New-style: delete by doc_id metadata field
                    self.collection.delete(where={"doc_id": entry["doc_id"]})
                else:
                    # Legacy or simple source-keyed entry
                    source_display = (
                        entry.get("source_display", doc_id)
                        if isinstance(entry, dict)
                        else doc_id
                    )
                    self.collection.delete(where={"source": source_display})
            except Exception as e:
                logger.warning(
                    "delete_document: Chroma deletion failed for %r: %s", doc_id, e
                )
                return False

            # Remove from BM25 index if present (doc_id-aware, inside double-lock)
            if self.bm25_index and self.bm25_index.chunks:
                source_display = (
                    entry.get("source_display", doc_id)
                    if isinstance(entry, dict)
                    else doc_id
                )
                remaining = [
                    c
                    for c in self.bm25_index.chunks
                    if not (
                        getattr(c, "doc_id", None) == doc_id  # primary: match by doc_id
                        or (
                            not getattr(c, "doc_id", None)
                            and c.source == source_display
                        )  # fallback: no doc_id, match by source
                    )
                ]
                if remaining:
                    self.bm25_index.build_index(remaining)
                    self.bm25_index.chunks = remaining
                else:
                    self.bm25_index.bm25_index = None
                    self.bm25_index.chunks = []
                self._bm25_needs_rebuild = len(remaining) == 0

            # Remove from metadata
            del self.metadata["documents"][doc_id]

            # Update document count
            self.metadata["document_count"] = len(self.metadata["documents"])

            # Update chunk count
            try:
                new_chunk_count = self.collection.count()
                if not isinstance(new_chunk_count, int):
                    raise ValueError("count() did not return an integer")
            except Exception:
                previous_chunk_count = self.metadata.get("chunk_count", 0)
                new_chunk_count = max(0, previous_chunk_count - removed_chunks)

            self.metadata["chunk_count"] = new_chunk_count

            # Save updated metadata
            self._save_metadata()

        return True

    def _expand_chunks_with_neighbors(
        self, chunks: List[DocumentChunk], window: int
    ) -> List[DocumentChunk]:
        """Expand each chunk with its ±window neighbors from the same source.

        Optimized: groups chunks by source/doc_id, fetches each source's chunks once,
        then filters to ±window range. Uses doc_id for dedup and neighbor lookup when
        available (collision-safe for same-basename files). Falls back to source for
        legacy chunks without doc_id.
        """
        if window <= 0:
            return chunks

        # Group chunks by source to minimize ChromaDB calls
        from collections import defaultdict

        chunks_by_source: Dict[str, List[DocumentChunk]] = defaultdict(list)
        for chunk in chunks:
            chunks_by_source[chunk.source].append(chunk)

        # Compute needed index ranges per source. The window is clamped so an
        # absurd value (e.g. 999999) cannot turn expansion into a
        # millions-of-iterations index-gathering loop — no real source has
        # that many neighbors and user-facing windows are single digits. Set
        # membership replaces the former O(n) list scan.
        window = min(window, 1000)
        indices_by_source: Dict[str, Set[int]] = defaultdict(set)
        for source, source_chunks in chunks_by_source.items():
            for chunk in source_chunks:
                start_idx = max(0, chunk.chunk_index - window)
                end_idx = chunk.chunk_index + window
                indices_by_source[source].update(range(start_idx, end_idx + 1))

        # Fetch each source's chunks once, filter to needed indices
        expanded: List[DocumentChunk] = []
        seen: Set[Tuple[str, int]] = set()

        for source, needed_indices in indices_by_source.items():
            # Fetch all chunks from this source once, filtered by needed indices
            source_chunks = self.get_chunks_by_source(
                source, indices=sorted(needed_indices)
            )
            if not source_chunks:
                continue

            def _dedup_key(c):
                did = getattr(c, "doc_id", None)
                return (did, c.chunk_index) if did else (c.source, c.chunk_index)

            # Filter to only needed indices
            for chunk in source_chunks:
                if chunk.chunk_index in needed_indices:
                    key = _dedup_key(chunk)
                    if key not in seen:
                        seen.add(key)
                        expanded.append(chunk)

        expanded.sort(key=lambda c: (c.source, c.chunk_index))
        return expanded

    def _pack_claims_snapshot(self) -> Optional[List[Dict[str, Any]]]:
        """Active pack claims for one query (C4, issue #71).

        Calls the injected pack_status_provider once per query. Returns:

        * ``None`` when no provider is configured OR the provider failed —
          the prior is fully neutral for that query (pack screening must
          never exclude chunks based on an UNKNOWN active-set);
        * a list (possibly empty) from a successful call — an empty list
          means the healthy registry genuinely has no active packs, so the
          orphan-exclusion defense-in-depth applies.

        Provider failures log a warning latched to once per store lifetime,
        reset after a successful call.
        """
        if self.pack_status_provider is None:
            return None
        try:
            claims = self.pack_status_provider() or []
            self._pack_provider_warned = False
            return claims
        except Exception as e:
            if not self._pack_provider_warned:
                self._pack_provider_warned = True
                logger.warning(
                    "pack_status_provider raised, degrading to neutral "
                    "(pack screening disabled for this query): %s",
                    e,
                )
            return None

    @staticmethod
    def _derived_chunk_id(
        doc_id: Optional[str], chunk_index: int, text: str
    ) -> Optional[str]:
        """Content-hash chunk identity for a resolved candidate.

        Pack chunks were inserted with exactly this id, so the derivation
        reproduces the store PK; unpackaged (legacy) candidates get a stable
        derived key but stay neutral in the prior (no pack metadata).
        """
        if not doc_id:
            return None
        try:
            from pack_manager import chunk_id_of, normalize_text

            return chunk_id_of(doc_id, chunk_index, normalize_text(text or ""))
        except Exception:
            return None

    def get_context(
        self,
        query: str,
        n_results: int = 3,
        min_similarity: float = 0.3,
        hybrid_search: bool = False,
        retrieval_window: int = 0,
    ) -> Tuple[str, List[str], List["DocumentChunk"]]:
        """Get context for RAG from similar documents.

        Note: Encoding happens OUTSIDE the lock. The lock is only held during
        ChromaDB and BM25 operations, not during the CPU-intensive embedding computation.

        Args:
            query: Search query text.
            n_results: Maximum number of results to return.
            min_similarity: Minimum similarity threshold for filtering.
            hybrid_search: If True, combine vector and BM25 results using RRF.
            retrieval_window: Number of neighboring chunks to include (±window).

        Returns:
            Tuple of (context_string, list_of_sources, list_of_document_chunks).
        """
        # Handle empty query - no lock needed
        if not query or not query.strip():
            return "", [], []

        # Encode OUTSIDE lock
        query_embedding = self.embedder.encode_single(query)

        if hybrid_search:
            # Legacy pack deletes mutate the corpus under the Chroma lock.
            with _chroma_lock:
                self._rebuild_bm25_if_needed()
                bm25_index = self.bm25_index
                bm25_hits = (
                    [
                        (index, score, bm25_index.chunks[index])
                        for index, score in bm25_index.search(
                            query, top_k=n_results * 2
                        )
                        if 0 <= index < len(bm25_index.chunks)
                    ]
                    if bm25_index is not None
                    else None
                )
            if bm25_hits is None:
                # BM25 rebuild failed or not available — fall back to vector-only
                hybrid_search = False
            else:
                vector_results = self.search(
                    query, n_results=n_results * 2, query_embedding=query_embedding
                )

                # --- Namespace-safe RRF ---
                OFFSET = (
                    1_000_000  # large enough to avoid any collision with vector indices
                )

                vector_ranked = [
                    (i, score) for i, (_, _, score) in enumerate(vector_results)
                ]
                bm25_ranked = [(index + OFFSET, score) for index, score, _ in bm25_hits]
                bm25_chunks = {index: chunk for index, _, chunk in bm25_hits}

                fused = rrf_fuse([vector_ranked, bm25_ranked])

                # C4 (issue #71): resolve EVERY fused candidate before
                # slicing, screen it through pack version precedence
                # (inactive-pack exclusion + cross-pack dedup), apply the
                # recency multiplier to the fused RRF score, re-sort, and
                # only then take the top n_results.
                snapshot = self._pack_claims_snapshot()
                claims_by_chunk: Dict[str, list] = {}
                resolved: List[Dict[str, Any]] = []
                resolved_by_key: Dict[str, Dict[str, Any]] = {}
                seen_keys = set()

                def _resolve(
                    key_chunk_id: Optional[str],
                    score: float,
                    text: str,
                    source: str,
                    chunk_idx: int,
                    page: Any,
                    doc_id: Optional[str],
                    pack_id: Optional[str],
                    pack_version: Optional[str],
                    pack_published_at: Optional[str],
                ) -> None:
                    key = (source, chunk_idx)
                    if key in seen_keys:
                        return
                    seen_keys.add(key)
                    chunk_id = key_chunk_id or self._derived_chunk_id(
                        doc_id, chunk_idx, text
                    )
                    if chunk_id is None:
                        # No identity derivable: rank key unique, neutral.
                        chunk_id = f"__res{id(resolved)}__"
                    rank_key = chunk_id
                    if pack_id and snapshot is not None:
                        # Orphan/exclusion semantics require pack status to be
                        # AVAILABLE (provider configured AND healthy): with no
                        # provider or a failed provider the whole prior is
                        # neutral (legacy behavior, issue #71).
                        claims = [
                            c
                            for c in snapshot
                            if doc_id and doc_id in c.get("doc_shas", [])
                        ]
                        if claims:
                            claims_by_chunk[rank_key] = claims
                        else:
                            # Pack-attributed but no active version claims
                            # this doc: orphan of a superseded/removed
                            # version -> excluded from the candidate set
                            # (never merely down-weighted).
                            claims_by_chunk[rank_key] = []
                    entry = {
                        "rank_key": rank_key,
                        "score": score,
                        "text": text,
                        "source": source,
                        "chunk_index": chunk_idx,
                        "page": page,
                        "doc_id": doc_id,
                        "pack_id": pack_id,
                        "pack_version": pack_version,
                        "pack_published_at": pack_published_at,
                    }
                    resolved.append(entry)
                    resolved_by_key.setdefault(rank_key, entry)

                for fused_id, fused_score in fused:
                    if fused_id >= OFFSET:
                        # Resolve the hit captured with its score under the store lock.
                        chunk = bm25_chunks.get(fused_id - OFFSET)
                        if chunk is not None:
                            _resolve(
                                getattr(chunk, "chunk_id", None),
                                fused_score,
                                chunk.text,
                                chunk.source,
                                chunk.chunk_index,
                                chunk.page,
                                getattr(chunk, "doc_id", None),
                                getattr(chunk, "pack_id", None),
                                getattr(chunk, "pack_version", None),
                                getattr(chunk, "pack_published_at", None),
                            )
                    else:
                        # Vector result — resolve against vector_results list
                        vec_idx = fused_id
                        if vec_idx < len(vector_results):
                            doc, meta, score = vector_results[vec_idx]
                            # Apply min_similarity (currently bypassed in hybrid — fixed here)
                            if score < min_similarity:
                                continue
                            _resolve(
                                None,
                                fused_score,
                                doc,
                                meta.get("source", "Unknown"),
                                meta.get("chunk_index", vec_idx),
                                meta.get("page"),
                                meta.get("doc_id"),
                                meta.get("pack_id"),
                                meta.get("pack_version"),
                                meta.get("pack_published_at"),
                            )

                ranked = apply_recency_prior(
                    [(entry["rank_key"], entry["score"]) for entry in resolved],
                    claims_by_chunk,
                    floor=self.recency_floor,
                    floor_months=self.recency_floor_months,
                )

                context_parts = []
                per_chunk_sources = []  # one source per chunk, NOT deduplicated
                per_chunk_pages = []
                per_chunk_indices = []
                per_chunk_doc_ids = []
                per_chunk_source_paths = []
                per_chunk_pack: List[Dict[str, Optional[str]]] = []
                sources = []  # deduplicated for display

                for rank_key, _adjusted in ranked[:n_results]:
                    entry = resolved_by_key[rank_key]
                    context_parts.append(entry["text"])
                    per_chunk_sources.append(entry["source"])
                    per_chunk_pages.append(entry["page"])
                    per_chunk_indices.append(entry["chunk_index"])
                    per_chunk_doc_ids.append(entry["doc_id"])
                    per_chunk_source_paths.append(None)
                    # Citation attribution: the precedence WINNER among the
                    # active claims, not the physical row's (possibly stale)
                    # chunk metadata -- install-order independence (issue #71
                    # AC1: both-versions-active engineered state).
                    claims = claims_by_chunk.get(rank_key)
                    winner = winning_claim(claims) if claims else None
                    per_chunk_pack.append(
                        {
                            "pack_id": (
                                winner["pack_id"]
                                if winner is not None
                                else entry["pack_id"]
                            ),
                            "pack_version": (
                                winner.get("version")
                                if winner is not None
                                else entry["pack_version"]
                            ),
                            "pack_published_at": (
                                winner.get("published_at")
                                if winner is not None
                                else entry["pack_published_at"]
                            ),
                        }
                    )
                    if entry["source"] not in sources:
                        sources.append(entry["source"])

                # Expand with neighbors if window > 0
                if retrieval_window > 0 and context_parts:
                    hybrid_chunks = [
                        DocumentChunk(
                            text=text,
                            source=per_chunk_sources[i],
                            chunk_index=per_chunk_indices[i],
                            page=per_chunk_pages[i],
                            doc_id=per_chunk_doc_ids[i],
                            pack_id=per_chunk_pack[i]["pack_id"],
                            pack_version=per_chunk_pack[i]["pack_version"],
                            pack_published_at=per_chunk_pack[i]["pack_published_at"],
                        )
                        for i, text in enumerate(context_parts)
                    ]
                    expanded = self._expand_chunks_with_neighbors(
                        hybrid_chunks, retrieval_window
                    )
                    if not expanded:
                        expanded = hybrid_chunks
                    context_parts = [c.text for c in expanded]
                    per_chunk_sources = [c.source for c in expanded]
                    per_chunk_pages = [c.page for c in expanded]
                    per_chunk_indices = [c.chunk_index for c in expanded]
                    # Neighbor chunks fetched by (source, index) lack pack
                    # attribution; neighbors of a cited chunk share its doc,
                    # so inherit the cited entry's pack fields by source.
                    pack_by_source = {
                        entry["source"]: {
                            "pack_id": entry["pack_id"],
                            "pack_version": entry["pack_version"],
                            "pack_published_at": entry["pack_published_at"],
                        }
                        for entry in resolved
                    }
                    per_chunk_doc_ids = [getattr(c, "doc_id", None) for c in expanded]
                    per_chunk_source_paths = [
                        getattr(c, "source_path", None) for c in expanded
                    ]
                    per_chunk_pack = []
                    for c in expanded:
                        attrs = {
                            "pack_id": getattr(c, "pack_id", None),
                            "pack_version": getattr(c, "pack_version", None),
                            "pack_published_at": getattr(c, "pack_published_at", None),
                        }
                        if attrs["pack_id"] is None:
                            attrs = pack_by_source.get(
                                c.source,
                                {
                                    "pack_id": None,
                                    "pack_version": None,
                                    "pack_published_at": None,
                                },
                            )
                        per_chunk_pack.append(attrs)
                    sources = list(dict.fromkeys(c.source for c in expanded))

                # Claim-true display re-attribution (issue #287 review): the
                # physical chunk rows keep the install-time LAST WRITER's
                # source and pack fields; when a claimant set survives that
                # writer, the display surface must name the surviving
                # claimant. Keyed on doc_id so neighbors fetched by the raw
                # (store) source string are corrected too, while the raw
                # source stays the fetch key for neighbor expansion above.
                winner_by_doc: Dict[str, Dict[str, Any]] = {}
                for rank_key, claims in claims_by_chunk.items():
                    if not claims:
                        continue
                    entry = resolved_by_key.get(rank_key)
                    did = entry.get("doc_id") if entry else None
                    winner = winning_claim(claims)
                    if did and winner is not None:
                        winner_by_doc.setdefault(did, winner)
                for i, did in enumerate(per_chunk_doc_ids):
                    if not did:
                        continue
                    winner = winner_by_doc.get(did)
                    if winner is None:
                        continue
                    claimed_path = (winner.get("doc_paths") or {}).get(did)
                    if claimed_path:
                        per_chunk_sources[i] = f"{winner['pack_id']}/{claimed_path}"
                    per_chunk_pack[i] = {
                        "pack_id": winner["pack_id"],
                        "pack_version": winner.get("version"),
                        "pack_published_at": winner.get("published_at"),
                    }
                # The deduped display list must carry the corrected sources
                # too (retrieval consumers rebuild from it or from chunks).
                sources = list(dict.fromkeys(per_chunk_sources))

                # Build result chunks for structured return
                while len(per_chunk_doc_ids) < len(context_parts):
                    per_chunk_doc_ids.append(None)
                while len(per_chunk_source_paths) < len(context_parts):
                    per_chunk_source_paths.append(None)
                while len(per_chunk_pack) < len(context_parts):
                    per_chunk_pack.append(
                        {
                            "pack_id": None,
                            "pack_version": None,
                            "pack_published_at": None,
                        }
                    )
                result_chunks = [
                    DocumentChunk(
                        text=text,
                        source=src,
                        chunk_index=idx,
                        page=pg,
                        doc_id=did,
                        source_path=sp,
                        pack_id=pk["pack_id"],
                        pack_version=pk["pack_version"],
                        pack_published_at=pk["pack_published_at"],
                    )
                    for text, src, idx, pg, did, sp, pk in zip(
                        context_parts,
                        per_chunk_sources,
                        per_chunk_indices,
                        per_chunk_pages,
                        per_chunk_doc_ids,
                        per_chunk_source_paths,
                        per_chunk_pack,
                    )
                ]

                context = "\n\n---\n\n".join(context_parts)
                return context, sources, result_chunks

        if not hybrid_search:
            # Original vector-only search logic
            matches = self.search(query, n_results=n_results)

            filtered = [
                (doc, meta, sim) for doc, meta, sim in matches if sim >= min_similarity
            ]

            # C4 (issue #71): the same version-precedence screen as the
            # hybrid path — inactive-pack orphans are excluded from the
            # candidate set and duplicate content-hash identities collapse
            # to the first hit — but NO recency multiplier here: the prior
            # is defined on fused RRF scores and this branch ranks by raw
            # similarity (ADR-0004 amendment). A None snapshot (no provider
            # or provider failure) leaves the results fully untouched.
            vo_snapshot = self._pack_claims_snapshot()
            vo_pack_fields: List[Dict[str, Optional[str]]] = [
                {
                    "pack_id": meta.get("pack_id"),
                    "pack_version": meta.get("pack_version"),
                    "pack_published_at": meta.get("pack_published_at"),
                }
                for _doc, meta, _sim in filtered
            ]
            # Claim-true display sources (issue #287 review): None keeps the
            # row's own source; a surviving claimant with a doc-path mapping
            # re-attributes the display source away from a removed writer.
            vo_claim_sources: List[Optional[str]] = [None] * len(filtered)
            if vo_snapshot is not None:
                screened = []
                seen_ids = set()
                for entry_index, (doc, meta, sim) in enumerate(filtered):
                    pack_id = meta.get("pack_id")
                    entry_pack = vo_pack_fields[entry_index]
                    if pack_id:
                        doc_id = meta.get("doc_id")
                        claims = [
                            c
                            for c in vo_snapshot
                            if doc_id and doc_id in c.get("doc_shas", [])
                        ]
                        if not claims:
                            continue  # inactive-pack orphan: excluded
                        winner = winning_claim(claims)
                        if winner is not None:
                            # Attribution from the precedence winner, matching
                            # the hybrid path (never the possibly-stale row
                            # metadata).
                            entry_pack = {
                                "pack_id": winner.get("pack_id"),
                                "pack_version": winner.get("version"),
                                "pack_published_at": winner.get("published_at"),
                            }
                            claimed_path = (winner.get("doc_paths") or {}).get(doc_id)
                            if claimed_path:
                                vo_claim_sources[
                                    entry_index
                                ] = f"{winner['pack_id']}/{claimed_path}"
                        chunk_id = self._derived_chunk_id(
                            doc_id, meta.get("chunk_index", 0), doc
                        )
                        if chunk_id is not None:
                            if chunk_id in seen_ids:
                                continue  # cross-pack duplicate: keep first
                            seen_ids.add(chunk_id)
                    screened.append(
                        (doc, meta, sim, entry_pack, vo_claim_sources[entry_index])
                    )
                filtered = [t[0:3] for t in screened]
                vo_pack_fields = [t[3] for t in screened]
                vo_claim_sources = [t[4] for t in screened]

            if not filtered:
                return "", [], []

            context_parts = []
            per_chunk_sources = []
            per_chunk_pages = []
            per_chunk_indices = []
            per_chunk_doc_ids = []
            per_chunk_source_paths = []
            sources = []

            for i, (doc, meta, sim) in enumerate(filtered):
                source = meta.get("source", "Unknown")
                chunk_idx = meta.get("chunk_index", i)
                page = meta.get("page")
                display_source = vo_claim_sources[i] or source
                context_parts.append(doc)
                per_chunk_sources.append(display_source)
                per_chunk_pages.append(page)
                per_chunk_indices.append(chunk_idx)
                per_chunk_doc_ids.append(meta.get("doc_id"))
                per_chunk_source_paths.append(meta.get("source_path"))
                if display_source not in sources:
                    sources.append(display_source)

            # Expand with neighbors if window > 0
            if retrieval_window > 0:
                filtered_chunks = [
                    DocumentChunk(
                        text=doc,
                        source=meta.get("source", "Unknown"),
                        chunk_index=meta.get("chunk_index", i),
                        page=meta.get("page"),
                        doc_id=meta.get("doc_id"),
                        source_path=meta.get("source_path"),
                    )
                    for i, (doc, meta, sim) in enumerate(filtered)
                ]
                expanded = self._expand_chunks_with_neighbors(
                    filtered_chunks, retrieval_window
                )
                if not expanded:
                    expanded = filtered_chunks
                context_parts = [c.text for c in expanded]
                per_chunk_sources = [c.source for c in expanded]
                per_chunk_pages = [c.page for c in expanded]
                per_chunk_indices = [c.chunk_index for c in expanded]
                per_chunk_doc_ids = [getattr(c, "doc_id", None) for c in expanded]
                per_chunk_source_paths = [
                    getattr(c, "source_path", None) for c in expanded
                ]
                # Re-apply claim-true display sources after neighbor fetch:
                # expansion restores each chunk's raw store source (the fetch
                # key), so the doc-keyed correction must land afterwards.
                corrected_by_doc = {
                    meta.get("doc_id"): vo_claim_sources[i]
                    for i, (_doc, meta, _sim) in enumerate(filtered)
                    if vo_claim_sources[i]
                }
                for i, did in enumerate(per_chunk_doc_ids):
                    corrected = corrected_by_doc.get(did)
                    if corrected:
                        per_chunk_sources[i] = corrected
                sources = list(dict.fromkeys(per_chunk_sources))
                # Neighbors inherit the cited entry's pack attribution by
                # source (same doc => same owning pack), mirroring hybrid.
                vo_pack_by_source = {
                    meta.get("source", "Unknown"): entry
                    for (_doc, meta, _sim), entry in zip(filtered, vo_pack_fields)
                }
                vo_pack_fields = []
                for c in expanded:
                    attrs = {
                        "pack_id": getattr(c, "pack_id", None),
                        "pack_version": getattr(c, "pack_version", None),
                        "pack_published_at": getattr(c, "pack_published_at", None),
                    }
                    if attrs["pack_id"] is None:
                        attrs = vo_pack_by_source.get(
                            c.source,
                            {
                                "pack_id": None,
                                "pack_version": None,
                                "pack_published_at": None,
                            },
                        )
                    vo_pack_fields.append(attrs)

            # Build result chunks
            while len(vo_pack_fields) < len(context_parts):
                vo_pack_fields.append(
                    {
                        "pack_id": None,
                        "pack_version": None,
                        "pack_published_at": None,
                    }
                )
            result_chunks = [
                DocumentChunk(
                    text=text,
                    source=src,
                    chunk_index=idx,
                    page=pg,
                    doc_id=did,
                    source_path=sp,
                    pack_id=pk["pack_id"],
                    pack_version=pk["pack_version"],
                    pack_published_at=pk["pack_published_at"],
                )
                for text, src, idx, pg, did, sp, pk in zip(
                    context_parts,
                    per_chunk_sources,
                    per_chunk_indices,
                    per_chunk_pages,
                    per_chunk_doc_ids,
                    per_chunk_source_paths,
                    vo_pack_fields,
                )
            ]

            context = "\n\n---\n\n".join(context_parts)
            return context, sources, result_chunks

    def clear(self):
        """Clear all documents from the store."""
        with _chroma_lock:
            with self._lock:
                self.client.delete_collection(self.COLLECTION_NAME)
                self.collection = self.client.create_collection(
                    name=self.COLLECTION_NAME, metadata={"hnsw:space": "cosine"}
                )
                self.metadata = {"document_count": 0, "chunk_count": 0, "documents": {}}
                self._save_metadata()
                logger.info("[OK] Vector store cleared")

    def get_stats(self) -> Dict[str, Any]:
        """Get statistics about the vector store."""
        with _chroma_lock:
            with self._lock:
                return {
                    "db_path": str(self.db_path),
                    "document_count": self.metadata.get("document_count", 0),
                    "chunk_count": self.collection.count(),
                    "embedding_model": self.embedder.model_name,
                    "documents": [
                        entry.get("source_display", key)
                        if isinstance(entry, dict)
                        else key
                        for key, entry in self.metadata.get("documents", {}).items()
                    ],
                }

    def get_all_documents(
        self, pack_claimed_doc_ids: Optional[Set[str]] = None
    ) -> List[Dict[str, Any]]:
        """Return document metadata and any durably stored generation token."""
        claimed = pack_claimed_doc_ids or set()
        with _chroma_lock:
            with self._lock:
                result = []
                for key, entry in self.metadata.get("documents", {}).items():
                    if isinstance(entry, dict):
                        doc_id = entry.get("doc_id")
                        generation = entry.get("generation")
                        valid_generation = _is_canonical_uuid4(generation)
                        result.append(
                            {
                                "id": doc_id or key,
                                "doc_id": doc_id,
                                "source_display": entry.get("source_display", key),
                                "source_path": entry.get("source_path", key),
                                "chunks": entry.get("chunks", 0),
                                "added_at": entry.get("added_at", ""),
                                **(
                                    {"generation": generation}
                                    if valid_generation
                                    else {}
                                ),
                                "can_delete": bool(
                                    valid_generation
                                    and doc_id not in claimed
                                    and not entry.get("pack_id")
                                    and not entry.get("pack_version")
                                ),
                            }
                        )
                    else:
                        # An unknown legacy value has no safely recoverable generation.
                        result.append(
                            {
                                "id": key,
                                "source_display": key,
                                "source_path": key,
                                "chunks": 0,
                                "added_at": "",
                                "doc_id": None,
                                "can_delete": False,
                            }
                        )
                return result

    def _legacy_pending_marker_status_locked(
        self, key: str, entry: Any, doc_id: str, marker: Dict[str, Any]
    ) -> str:
        """Prove an old marker still describes the current row before adoption."""
        if not isinstance(entry, dict) or entry.get("doc_id") not in (None, doc_id):
            return "ambiguous"
        if (
            marker.get("key") != key
            or marker.get("doc_id") != doc_id
            or marker.get("identity") not in ("doc_id", "legacy_source")
        ):
            return "ambiguous"
        expected_display = entry.get("source_display", key)
        expected_path = entry.get("source_path", expected_display)
        if (
            not isinstance(expected_display, str)
            or marker.get("source_display") != expected_display
            or marker.get("source_path") != expected_path
        ):
            return "ambiguous"
        chunk_ids = marker.get("chunk_ids")
        if (
            not isinstance(chunk_ids, list)
            or not chunk_ids
            or any(
                not isinstance(chunk_id, str) or not chunk_id for chunk_id in chunk_ids
            )
            or len(set(chunk_ids)) != len(chunk_ids)
        ):
            return "ambiguous"
        try:
            fetched = self.collection.get(ids=chunk_ids, include=["metadatas"])
        except Exception as error:
            logger.warning(
                "delete_user_document: legacy marker lookup failed: %s", error
            )
            return "failed"
        existing_ids = list(fetched.get("ids") or [])
        metadatas = list(fetched.get("metadatas") or [])
        chunk_id_set = set(chunk_ids)
        if (
            not existing_ids
            or len(existing_ids) != len(metadatas)
            or any(chunk_id not in chunk_id_set for chunk_id in existing_ids)
        ):
            return "ambiguous"
        where = (
            {"doc_id": doc_id}
            if marker["identity"] == "doc_id"
            else {"source": expected_display}
        )
        try:
            current = self.collection.get(where=where, include=["metadatas"])
        except Exception as error:
            logger.warning(
                "delete_user_document: current legacy row lookup failed: %s", error
            )
            return "failed"
        current_ids = set(current.get("ids") or [])
        current_metas = list(current.get("metadatas") or [])
        if (
            not current_ids
            or len(current_ids) != len(current_metas)
            or not current_ids.issubset(chunk_id_set)
        ):
            return "ambiguous"
        for metadata in current_metas:
            if not isinstance(metadata, dict):
                return "ambiguous"
            if marker["identity"] == "doc_id":
                if metadata.get("doc_id") != doc_id:
                    return "ambiguous"
            elif metadata.get("doc_id"):
                return "ambiguous"
        for metadata in metadatas:
            if not isinstance(metadata, dict):
                return "ambiguous"
            if (
                metadata.get("pack_id")
                or metadata.get("pack_version")
                or metadata.get("pack_published_at")
                or metadata.get("source") != expected_display
                or metadata.get("source_path") not in (None, expected_path)
            ):
                return "ambiguous"
            if marker["identity"] == "doc_id":
                if metadata.get("doc_id") != doc_id:
                    return "ambiguous"
            elif metadata.get("doc_id"):
                return "ambiguous"
        return "matched"

    def _resume_pending_user_delete_locked(
        self, key: str, doc_id: str, marker: Dict[str, Any]
    ) -> str:
        """Finish one marker-backed deletion. Caller holds both store locks."""
        documents = self.metadata.get("documents")
        if not isinstance(documents, dict) or key not in documents:
            return "ambiguous"
        entry = documents[key]
        if (
            not isinstance(entry, dict)
            or entry.get("doc_id") not in (None, doc_id)
            or not _is_canonical_uuid4(marker.get("generation"))
            or entry.get("generation") != marker.get("generation")
        ):
            return "ambiguous"

        if (
            marker.get("key") != key
            or marker.get("doc_id") != doc_id
            or marker.get("identity") not in ("doc_id", "legacy_source")
            or not isinstance(marker.get("source_display"), str)
            or not isinstance(marker.get("chunk_ids"), list)
        ):
            return "ambiguous"
        chunk_ids = marker["chunk_ids"]
        if not chunk_ids or any(
            not isinstance(chunk_id, str) or not chunk_id for chunk_id in chunk_ids
        ):
            return "ambiguous"
        chunk_id_set = set(chunk_ids)
        if len(chunk_id_set) != len(chunk_ids):
            return "ambiguous"

        try:
            fetched = self.collection.get(ids=chunk_ids, include=["metadatas"])
        except Exception as error:
            logger.warning("delete_user_document: pending lookup failed: %s", error)
            return "failed"
        existing_ids = list(fetched.get("ids") or [])
        metadatas = list(fetched.get("metadatas") or [])
        if len(existing_ids) != len(metadatas) or any(
            chunk_id not in chunk_id_set for chunk_id in existing_ids
        ):
            return "ambiguous"
        if any(not isinstance(meta, dict) for meta in metadatas):
            return "ambiguous"

        source_display = marker["source_display"]
        source_path = marker.get("source_path")
        for metadata in metadatas:
            if (
                metadata.get("pack_id")
                or metadata.get("pack_version")
                or metadata.get("pack_published_at")
            ):
                return "protected"
            if metadata.get("source") != source_display:
                return "ambiguous"
            if metadata.get("source_path") not in (None, source_path):
                return "ambiguous"
            if marker["identity"] == "doc_id":
                if metadata.get("doc_id") != doc_id:
                    return "ambiguous"
            elif metadata.get("doc_id"):
                return "ambiguous"

        if existing_ids:
            try:
                self.collection.delete(ids=existing_ids)
            except Exception as error:
                # A Chroma delete can be partially applied. The durable marker
                # makes a retry repeat only these same row IDs.
                self._bm25_needs_rebuild = True
                logger.warning(
                    "delete_user_document: exact Chroma deletion failed for %r: %s",
                    doc_id,
                    error,
                )
                return "failed"

        self._bm25_needs_rebuild = True
        pending_deletes = self.metadata.get("pending_user_deletes")
        if not isinstance(pending_deletes, dict) or pending_deletes.get(key) != marker:
            return "ambiguous"

        previous_entry = entry
        previous_documents_count = self.metadata.get("document_count")
        had_documents_count = "document_count" in self.metadata
        previous_chunk_count = self.metadata.get("chunk_count")
        had_chunk_count = "chunk_count" in self.metadata
        previous_pending = pending_deletes.copy()

        del documents[key]
        pending_deletes.pop(key)
        self.metadata["document_count"] = len(documents)
        try:
            new_chunk_count = self.collection.count()
            if not isinstance(new_chunk_count, int):
                raise ValueError("count() did not return an integer")
        except Exception:
            new_chunk_count = max(
                0,
                (previous_chunk_count or 0) - len(chunk_ids),
            )
        self.metadata["chunk_count"] = new_chunk_count

        try:
            self._save_metadata()
        except Exception as error:
            # Atomic metadata replacement leaves the durable pending marker in
            # place. Restore the same state in memory so an in-process retry
            # can finish without broadening its Chroma selection.
            documents[key] = previous_entry
            if had_documents_count:
                self.metadata["document_count"] = previous_documents_count
            else:
                self.metadata.pop("document_count", None)
            if had_chunk_count:
                self.metadata["chunk_count"] = previous_chunk_count
            else:
                self.metadata.pop("chunk_count", None)
            self.metadata["pending_user_deletes"] = previous_pending
            logger.warning(
                "delete_user_document: metadata save failed for %r: %s",
                doc_id,
                error,
            )
            return "failed"
        return "deleted"

    def _delete_user_document_entry_locked(
        self, key: str, entry: Any, doc_id: str, generation: str
    ) -> str:
        """Delete a selected user entry by exact identity with durable recovery.

        The caller holds ``_chroma_lock`` and ``self._lock``. Lifecycle callers
        retain ``delete_document`` and its legacy basename/source fallback.
        """
        if (
            not isinstance(doc_id, str)
            or not doc_id
            or not isinstance(entry, dict)
            or not _is_canonical_uuid4(generation)
        ):
            return "ambiguous"
        current_generation = entry.get("generation")
        if not _is_canonical_uuid4(current_generation):
            return "ambiguous"
        if generation != current_generation:
            return "stale"

        pending_deletes = self.metadata.get("pending_user_deletes", {})
        if not isinstance(pending_deletes, dict):
            return "ambiguous"
        if key in pending_deletes:
            marker = pending_deletes[key]
            if not isinstance(marker, dict):
                return "ambiguous"
            if marker.get("key") != key or marker.get("doc_id") != doc_id:
                return "ambiguous"
            marker_generation = marker.get("generation")
            if marker_generation is None:
                status = self._legacy_pending_marker_status_locked(
                    key, entry, doc_id, marker
                )
                if status != "matched":
                    return status
                adopted_marker = dict(marker)
                adopted_marker["generation"] = current_generation
                pending_deletes[key] = adopted_marker
                self.metadata["pending_user_deletes"] = pending_deletes
                try:
                    self._save_metadata()
                except Exception as error:
                    pending_deletes[key] = marker
                    logger.warning(
                        "delete_user_document: legacy marker adoption failed for %r: %s",
                        doc_id,
                        error,
                    )
                    return "failed"
                marker = adopted_marker
            elif (
                not _is_canonical_uuid4(marker_generation)
                or marker_generation != current_generation
            ):
                return "ambiguous"
            return self._resume_pending_user_delete_locked(key, doc_id, marker)

        try:
            exact = self.collection.get(where={"doc_id": doc_id}, include=["metadatas"])
        except Exception as error:
            logger.warning("delete_user_document: exact lookup failed: %s", error)
            return "failed"

        chunk_ids = list(exact.get("ids") or [])
        metadatas = list(exact.get("metadatas") or [])
        identity = "doc_id"
        if chunk_ids:
            if len(chunk_ids) != len(metadatas):
                return "ambiguous"
            if any(not isinstance(meta, dict) for meta in metadatas):
                return "ambiguous"
            if any(meta.get("doc_id") != doc_id for meta in metadatas):
                return "ambiguous"
            if any(
                meta.get("pack_id")
                or meta.get("pack_version")
                or meta.get("pack_published_at")
                for meta in metadatas
            ):
                return "protected"
        else:
            # The legacy metadata migration synthesizes doc_id from the source
            # key. Permit its source-only rows through the exact legacy checks
            # below; for other stable IDs, do not infer ownership from source.
            migrated_source_only_entry = (
                isinstance(entry, dict)
                and entry.get("doc_id") == key
                and entry.get("source_display") == key
                and entry.get("source_path") == key
            )
            if (
                isinstance(entry, dict)
                and entry.get("doc_id")
                and not migrated_source_only_entry
            ):
                return "missing"
            identity = "legacy_source"
            source_display = (
                entry.get("source_display", key) if isinstance(entry, dict) else key
            )
            try:
                legacy = self.collection.get(
                    where={"source": source_display}, include=["metadatas"]
                )
            except Exception as error:
                logger.warning("delete_user_document: legacy lookup failed: %s", error)
                return "failed"
            chunk_ids = list(legacy.get("ids") or [])
            metadatas = list(legacy.get("metadatas") or [])
            if not chunk_ids:
                return "missing"
            if len(chunk_ids) != len(metadatas):
                return "ambiguous"
            if any(not isinstance(meta, dict) for meta in metadatas):
                return "ambiguous"
            if migrated_source_only_entry and any(
                meta.get("doc_id") for meta in metadatas
            ):
                # Stable rows at the same source cannot establish ownership
                # for a migrated source key when its exact stable ID is absent.
                return "missing"
            if any(
                meta.get("pack_id")
                or meta.get("pack_version")
                or meta.get("pack_published_at")
                for meta in metadatas
            ):
                return "protected"
            if any(meta.get("doc_id") for meta in metadatas):
                return "ambiguous"
            expected_chunks = entry.get("chunks") if isinstance(entry, dict) else None
            if (
                isinstance(expected_chunks, bool)
                or not isinstance(expected_chunks, int)
                or expected_chunks <= 0
                or len(chunk_ids) != expected_chunks
            ):
                return "ambiguous"
            expected_path = (
                entry.get("source_path", source_display)
                if isinstance(entry, dict)
                else source_display
            )
            if any(
                meta.get("source_path") not in (None, expected_path)
                for meta in metadatas
            ):
                return "ambiguous"

        source_display = (
            entry.get("source_display", key) if isinstance(entry, dict) else key
        )
        source_path = (
            entry.get("source_path", source_display)
            if isinstance(entry, dict)
            else source_display
        )
        marker = {
            "key": key,
            "doc_id": doc_id,
            "generation": current_generation,
            "identity": identity,
            "source_display": source_display,
            "source_path": source_path,
            "chunk_ids": chunk_ids,
        }

        had_pending_map = "pending_user_deletes" in self.metadata
        previous_pending = pending_deletes.copy()
        pending_deletes[key] = marker
        self.metadata["pending_user_deletes"] = pending_deletes
        try:
            self._save_metadata()
        except Exception as error:
            if had_pending_map:
                self.metadata["pending_user_deletes"] = previous_pending
            else:
                self.metadata.pop("pending_user_deletes", None)
            logger.warning(
                "delete_user_document: could not persist pending delete for %r: %s",
                doc_id,
                error,
            )
            return "failed"
        return self._resume_pending_user_delete_locked(key, doc_id, marker)

    def delete_user_document(
        self, reference: str, generation: str, pack_claimed_doc_ids: Set[str]
    ) -> str:
        """Delete one exact user document reference under the store write lock.

        Returns ``deleted``, ``missing``, ``stale``, ``ambiguous``, ``protected``, or
        ``failed``. Unlike the lifecycle delete_document method, this boundary
        never falls back to basename matching or pack-keyed chunk deletion.
        """
        if not isinstance(reference, str) or not reference:
            return "missing"
        with _chroma_lock:
            with self._lock:
                if reference in pack_claimed_doc_ids:
                    return "protected"
                documents = self.metadata.get("documents", {})
                stable_matches = []
                path_matches = []
                for key, entry in documents.items():
                    if isinstance(entry, dict):
                        doc_id = entry.get("doc_id")
                        if doc_id and doc_id == reference:
                            stable_matches.append((key, entry, doc_id or key))
                        if (
                            entry.get("source_display") == reference
                            or entry.get("source_path") == reference
                            or key == reference
                        ):
                            path_matches.append((key, entry, doc_id or key))
                    elif key == reference:
                        path_matches.append((key, entry, key))

                matches = stable_matches if stable_matches else path_matches
                if not matches:
                    return "missing"
                if len(matches) != 1:
                    return "ambiguous"
                key, entry, doc_id = matches[0]
                if doc_id in pack_claimed_doc_ids:
                    return "protected"
                if isinstance(entry, dict) and (
                    entry.get("pack_id") or entry.get("pack_version")
                ):
                    return "protected"
                # Resolve and remove the same row without the lifecycle API's
                # source/basename expansion semantics.
                return self._delete_user_document_entry_locked(
                    key, entry, doc_id, generation
                )


if __name__ == "__main__":
    store = VectorStore(db_path="./test_db")

    test_chunks = [
        DocumentChunk(
            text="Python is a programming language.", source="test.txt", chunk_index=0
        ),
        DocumentChunk(
            text="Machine learning uses algorithms.", source="test.txt", chunk_index=1
        ),
        DocumentChunk(
            text="Natural language processing is a field of AI.",
            source="test.txt",
            chunk_index=2,
        ),
    ]

    store.add_chunks(test_chunks)

    results = store.search("What is Python?", n_results=2)
    print("\nSearch results:")
    for doc, meta, score in results:
        print(f"  [{score:.3f}] {meta['source']}: {doc[:50]}...")

    context, sources, chunks = store.get_context("Tell me about programming")
    print(f"\nContext from: {sources}")
    print(f"Context length: {len(context)} chars")
