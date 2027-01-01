"""
RAG Engine Module
Combines document processing, vector store, and LLM for question answering.
"""

import json
import logging
import os
import re
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import app_paths
from config import default_gguf_threads
from document_processor import DocumentChunk, DocumentProcessor
from learn_panel import build_learn_results
from llm_interface import InferenceConfig, QueryCancelled, SmartLLM
from vector_store import PendingDocumentDeleteError, VectorStore

logger = logging.getLogger(__name__)

# Maximum characters of context to pass to LLM (~1 500 tokens within GGUF n_ctx budget)
# Configurable via RAG_CONTEXT_TRUNCATION environment variable, defaults to 6000


def _truncate_at_sentence(text: str, max_chars: int) -> str:
    """Truncate text at the last complete sentence before max_chars."""
    if len(text) <= max_chars:
        return text
    # Scan backwards from cutoff for sentence boundary
    for i in range(max_chars - 1, max(0, max_chars - 300), -1):
        if text[i] in {".", "!", "?"}:
            if i + 1 >= len(text) or text[i + 1] in {" ", "\n", "\t"}:
                return text[: i + 1].strip()
    # Fallback: word boundary
    for i in range(max_chars - 1, max(0, max_chars - 100), -1):
        if text[i] == " ":
            return text[:i].strip()
    return text[:max_chars].strip()


@dataclass
class QueryResult:
    """Result of a RAG query."""

    question: str
    answer: str
    sources: List[str]
    context_length: int
    inference_time: float
    chunks_retrieved: int
    retrieved_chunks: Optional[List[Dict[str, Any]]] = None
    # Learn-panel results (issue #82): union of direct training-slide hits
    # and #80-linked slides for the cited chunks, ranked/deduped/capped by
    # learn_panel.build_learn_results. Empty until the Python stack gains a
    # links source (documented divergence); grounding=general keeps it [].
    learn: Optional[List[Dict[str, Any]]] = None
    # C5 (issue #72): grounded/general provenance, stamped by query() from
    # the final evidence set. Optional so engine doubles that bypass query()
    # (tests, sidecar-style adapters) can omit it; api_server then derives it
    # from evidence emptiness via grounding_for_result.
    grounding: Optional[str] = None


# C5 (issue #72): grounded/general provenance. "grounded" iff at least one
# chunk of the final post-C4 evidence set cleared the active relevance floor
# (min_similarity, enforced inside vector_store retrieval on every path);
# "general" otherwise — the LLM answered without qualifying evidence or with
# nothing retrieved. The floor VALUE stays owned by the B7/A5 retrieval
# config; this field only surfaces the decision retrieval already made.
GROUNDING_GROUNDED = "grounded"
GROUNDING_GENERAL = "general"


def grounding_for_result(result) -> str:
    """Resolve the C5 provenance value for one query result.

    Prefers an explicit engine stamp (query() sets it from the final
    evidence set); falls back to evidence emptiness so stub engines that
    never pass through query() still emit a faithful value.
    """
    stamped = getattr(result, "grounding", None)
    if stamped in (GROUNDING_GROUNDED, GROUNDING_GENERAL):
        return stamped
    has_evidence = bool(
        getattr(result, "sources", None) or getattr(result, "retrieved_chunks", None)
    )
    return GROUNDING_GROUNDED if has_evidence else GROUNDING_GENERAL


class RAGConfig:
    """Configuration for RAG engine."""

    def __init__(
        self,
        db_path: Optional[str] = None,
        chunk_size: int = 512,
        chunk_overlap: int = 100,
        n_results: int = 4,
        min_similarity: float = 0.3,
        max_tokens: int = 512,
        temperature: float = 0.3,
        embedding_model: str = "BAAI/bge-small-en-v1.5",
        retrieval_window: int = 1,
        hybrid_search: bool = True,
        reranking_enabled: bool = False,
        reranker_model: str = "cross-encoder/ms-marco-MiniLM-L6-v2",
        query_transformation_enabled: bool = False,
        initial_retrieval_top_k: int = 12,
        rerank_top_k: int = 4,
        context_truncation: int = 20000,
        gguf_n_ctx: int = 4096,
        gguf_n_threads: Optional[int] = None,
        fast_profile_path: Optional[str] = None,
        packs_recency_half_life_months: int = 9,
        packs_recency_floor_months: int = 18,
        packs_recency_floor: float = 0.85,
    ):
        self.db_path = (
            db_path if db_path is not None else str(app_paths.get_vector_db_path())
        )
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap
        self.n_results = n_results
        self.min_similarity = min_similarity
        self.max_tokens = max_tokens
        self.temperature = temperature
        self.embedding_model = embedding_model
        self.retrieval_window = retrieval_window
        self.hybrid_search = hybrid_search
        self.reranking_enabled = reranking_enabled
        self.reranker_model = reranker_model
        self.query_transformation_enabled = query_transformation_enabled
        self.initial_retrieval_top_k = initial_retrieval_top_k
        self.rerank_top_k = rerank_top_k
        self.context_truncation = context_truncation
        self.gguf_n_ctx = gguf_n_ctx
        self.gguf_n_threads = (
            gguf_n_threads if gguf_n_threads is not None else default_gguf_threads()
        )
        self.fast_profile_path = fast_profile_path
        # C4 (issue #71): packs.recency.* — halfLifeMonths is reserved for
        # the optional exponential variant (unwired); the shipped prior is
        # the linear form with floorMonths/floor.
        self.packs_recency_half_life_months = packs_recency_half_life_months
        self.packs_recency_floor_months = packs_recency_floor_months
        self.packs_recency_floor = packs_recency_floor

    def to_dict(self) -> Dict[str, Any]:
        return {
            "db_path": self.db_path,
            "chunk_size": self.chunk_size,
            "chunk_overlap": self.chunk_overlap,
            "n_results": self.n_results,
            "min_similarity": self.min_similarity,
            "max_tokens": self.max_tokens,
            "temperature": self.temperature,
            "embedding_model": self.embedding_model,
            "retrieval_window": self.retrieval_window,
            "hybrid_search": self.hybrid_search,
            "reranking_enabled": self.reranking_enabled,
            "reranker_model": self.reranker_model,
            "query_transformation_enabled": self.query_transformation_enabled,
            "initial_retrieval_top_k": self.initial_retrieval_top_k,
            "rerank_top_k": self.rerank_top_k,
            "context_truncation": self.context_truncation,
            "gguf_n_ctx": self.gguf_n_ctx,
            "gguf_n_threads": self.gguf_n_threads,
            "fast_profile_path": self.fast_profile_path,
            "packs_recency_half_life_months": self.packs_recency_half_life_months,
            "packs_recency_floor_months": self.packs_recency_floor_months,
            "packs_recency_floor": self.packs_recency_floor,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "RAGConfig":
        # Handle backward compatibility - provide defaults for new fields
        return cls(
            db_path=data.get("db_path"),  # None resolves lazily in __init__
            chunk_size=data.get("chunk_size", 512),
            chunk_overlap=data.get("chunk_overlap", 100),
            n_results=data.get("n_results", 4),
            min_similarity=data.get("min_similarity", 0.3),
            max_tokens=data.get("max_tokens", 512),
            temperature=data.get("temperature", 0.3),
            embedding_model=data.get("embedding_model", "BAAI/bge-small-en-v1.5"),
            retrieval_window=data.get("retrieval_window", 1),
            hybrid_search=data.get("hybrid_search", True),
            reranking_enabled=data.get("reranking_enabled", False),
            reranker_model=data.get(
                "reranker_model", "cross-encoder/ms-marco-MiniLM-L6-v2"
            ),
            query_transformation_enabled=data.get(
                "query_transformation_enabled", False
            ),
            initial_retrieval_top_k=data.get("initial_retrieval_top_k", 12),
            rerank_top_k=data.get("rerank_top_k", 4),
            context_truncation=data.get("context_truncation", 20000),
            gguf_n_ctx=data.get("gguf_n_ctx", 4096),
            gguf_n_threads=data.get("gguf_n_threads", default_gguf_threads()),
            fast_profile_path=data.get("fast_profile_path"),
            packs_recency_half_life_months=data.get(
                "packs_recency_half_life_months", 9
            ),
            packs_recency_floor_months=data.get("packs_recency_floor_months", 18),
            packs_recency_floor=data.get("packs_recency_floor", 0.85),
        )


class RAGEngine:
    """
    Main RAG engine for document Q&A.
    Handles document ingestion, embedding, and question answering.
    """

    CONFIG_FILE = "rag_config.json"

    @staticmethod
    def _log_init_banner(message: str):
        """Log a section banner during initialization."""
        logger.info("=" * 50)
        logger.info(message)
        logger.info("=" * 50)

    def __init__(
        self,
        config: Optional[RAGConfig] = None,
        gguf_path: Optional[str] = None,
    ):
        self.config = config or RAGConfig()
        self.gguf_path = gguf_path

        self._log_init_banner("Initializing RAG Engine")

        self.doc_processor = DocumentProcessor(
            chunk_size=self.config.chunk_size, chunk_overlap=self.config.chunk_overlap
        )
        logger.info("[OK] Document processor ready")

        self.vector_store = VectorStore(
            db_path=self.config.db_path,
            embedding_model=self.config.embedding_model,
            pack_status_provider=self._pack_status_provider,
            recency_floor=self.config.packs_recency_floor,
            recency_floor_months=self.config.packs_recency_floor_months,
        )

        self.llm: Optional[SmartLLM] = None
        # Diagnostic from the most recent failed lazy LLM init; surfaced to the
        # GUI and the API 503 detail instead of a generic "not initialized".
        self.llm_init_error: Optional[str] = None
        # LLM will be lazily initialized on first query() call

        # Lazy-init reranker only when reranking is enabled
        self.reranker = None

        # Lazy-init QueryTransformer for query transformation
        self._query_transformer: Optional[Any] = None
        self._query_transformer_failed = False
        self._init_lock = threading.Lock()

        self._save_config()
        self._log_init_banner("RAG Engine Ready")

    def set_pack_manager(self, pack_manager) -> None:
        """C7 (issue #74): share ONE PackManager between the API /packs routes
        and the engine's recency-prior provider (the module-level registry
        lock already spans instances; the shared handle gives the routes and
        the provider the same view)."""
        self._shared_pack_manager = pack_manager

    def _pack_status_provider(self):
        """Active pack claims for the C4 recency/precedence prior (issue #71).

        Lazy import keeps pack tooling (jsonschema, contracts validation)
        out of engine init; failures degrade to a neutral prior inside the
        vector store's provider guard.
        """
        from pack_manager import PackManager

        shared = getattr(self, "_shared_pack_manager", None)
        if shared is not None:
            return shared.active_pack_claims()
        return PackManager(self.vector_store).active_pack_claims()

    def _init_llm(self, gguf_path: Optional[str]):
        """Initialize LLM with GGUF model only."""
        try:
            # Use root SmartLLM which auto-detects GGUF model
            self.llm = SmartLLM(
                gguf_path=gguf_path,
                gguf_n_ctx=self.config.gguf_n_ctx,
                gguf_n_threads=self.config.gguf_n_threads,
                fast_profile_path=getattr(self.config, "fast_profile_path", None),
            )
            self.llm_init_error = None
            logger.info("[OK] LLM initialized: %s", self.llm.get_info()["backend"])
        except Exception as e:
            # Retain the real failure (RAM numbers, model name) for the GUI
            # error message and the API 503 detail instead of discarding it.
            self.llm_init_error = str(e)
            logger.warning("[WARN] LLM not available: %s", e)
            logger.info("  RAG engine will work for document ingestion only.")
            self.llm = None

    def _ensure_llm(self):
        """Lazily initialize LLM on first use.

        Double-checked under the init lock so concurrent first queries (two
        /ask requests racing a cold engine) load the model exactly once.
        Engines assembled without __init__ (test doubles) may lack the lock;
        they fall back to lock-free init, which is safe for single-threaded
        test use."""
        if self.llm is None:
            lock = getattr(self, "_init_lock", None)
            if lock is None:
                self._init_llm(self.gguf_path)
                return
            with lock:
                if self.llm is None:
                    self._init_llm(self.gguf_path)

    def _ensure_query_transformer(self):
        """Lazily initialize QueryTransformer once."""
        if (
            self._query_transformer is None
            and not self._query_transformer_failed
            and self.config.query_transformation_enabled
            and self.llm
        ):
            with self._init_lock:
                if (
                    self._query_transformer is None
                    and not self._query_transformer_failed
                ):  # Double-check
                    try:
                        from query_transformer import QueryTransformer

                        self._query_transformer = QueryTransformer(self.llm)
                    except Exception as e:
                        logger.warning("QueryTransformer init failed: %s", e)
                        self._query_transformer_failed = (
                            True  # Mark as failed to avoid retry
                        )

    def _save_config(self):
        """Save configuration to database directory."""
        try:
            config_path = Path(self.config.db_path) / self.CONFIG_FILE
            with open(config_path, "w") as f:
                json.dump(self.config.to_dict(), f, indent=2)
        except Exception as e:
            logger.error(
                "Failed to save configuration to %s: %s", self.config.db_path, e
            )

    def ingest_directory(self, directory: str, callback=None) -> Dict[str, Any]:
        """
        Ingest all documents from a directory.

        Args:
            directory: Path to directory containing documents
            callback: Optional callback(message, progress) for UI updates

        Returns:
            Statistics about the ingestion
        """
        start_time = time.time()
        directory_path = Path(directory)

        if not directory_path.exists():
            raise FileNotFoundError(f"Directory not found: {directory_path}")

        if callback:
            callback("Scanning directory...", 0)

        chunks = self.doc_processor.process_directory(str(directory_path))

        if not chunks:
            return {
                "success": False,
                "message": "No documents found or processed",
                "documents": 0,
                "chunks_total": 0,
                "chunks_added": 0,
                "time_seconds": time.time() - start_time,
            }

        if callback:
            callback(f"Embedding {len(chunks)} chunks...", 50)

        blocked_doc_ids = set()
        try:
            added = self.vector_store.add_chunks(
                chunks, blocked_doc_ids=blocked_doc_ids
            )
        except PendingDocumentDeleteError:
            # add_chunks keeps its existing fail-fast behavior for a batch
            # blocked in full. Surface that as an ingestion result; unrelated
            # ValueErrors still propagate as real ingest failures.
            all_chunks_blocked = bool(chunks) and all(
                (getattr(chunk, "doc_id", None) or chunk.source) in blocked_doc_ids
                for chunk in chunks
            )
            if not all_chunks_blocked:
                raise
            added = 0

        elapsed = time.time() - start_time
        successful_sources = {
            chunk.source
            for chunk in chunks
            if (getattr(chunk, "doc_id", None) or chunk.source) not in blocked_doc_ids
        }

        stats = {
            "success": not blocked_doc_ids,
            "documents": len(successful_sources),
            "chunks_total": len(chunks),
            "chunks_added": added,
            "time_seconds": elapsed,
        }
        if blocked_doc_ids:
            stats["partial"] = bool(successful_sources)
            stats["blocked_doc_ids"] = sorted(blocked_doc_ids)
            outcome = (
                "Partially ingested" if successful_sources else "No documents ingested"
            )
            stats["message"] = (
                f"{outcome}; pending deletion blocked document identities: "
                f"{', '.join(stats['blocked_doc_ids'])}"
            )

        if callback:
            if blocked_doc_ids:
                status = "[Partial]" if successful_sources else "[Blocked]"
                callback(
                    f"{status} Ingested {stats['documents']} documents; "
                    f"{len(blocked_doc_ids)} blocked by pending deletes",
                    100,
                )
            else:
                callback(f"[OK] Ingested {stats['documents']} documents", 100)

        return stats

    def ingest_file(
        self, filepath: str, source_name: Optional[str] = None
    ) -> Dict[str, Any]:
        """Ingest a single file."""
        start_time = time.time()

        # Use provided source_name or fall back to filename from path
        display_name = source_name if source_name else Path(filepath).name

        chunks = self.doc_processor.process_file(filepath, source_name=display_name)

        if not chunks:
            return {"success": False, "message": "Failed to process file", "chunks": 0}

        added = self.vector_store.add_chunks(chunks)

        return {
            "success": True,
            "file": display_name,
            "chunks_added": added,
            "time_seconds": time.time() - start_time,
        }

    def query(
        self,
        question: str,
        n_results: Optional[int] = None,
        conversation_history: Optional[list] = None,
        cancellation_event: Optional[threading.Event] = None,
        stream_callback: Optional[Callable[[str], None]] = None,
        pinned_evidence: Optional[List[DocumentChunk]] = None,
    ) -> QueryResult:
        """
        Answer a question using RAG.

        Args:
            question: The question to answer
            n_results: Number of context chunks to retrieve (overrides config)
            conversation_history: Optional list of prior turns as
                [{"role": "user"/"assistant", "content": "..."}].
                Used for follow-up query detection and passed to the LLM.
            cancellation_event: Optional threading.Event that signals cancellation.
                If set, the query will stop at the next checkpoint and return
                a cancelled result.
            pinned_evidence: Up to five trusted active-pack chunks resolved by
                the API from a slide identity; renderer text is never accepted.

        Returns:
            QueryResult with answer and metadata
        """
        # Lazily initialize LLM on first query
        self._ensure_llm()

        if not self.llm:
            # Surface the real load diagnostic (RAM numbers, model name) that
            # _init_llm recorded instead of a bare "not initialized" message.
            if self.llm_init_error:
                raise RuntimeError(f"LLM not initialized: {self.llm_init_error}")
            raise RuntimeError("LLM not initialized. Cannot answer questions.")

        start_time = time.time()

        # Check for greetings - handle directly without RAG
        greeting_keywords = {
            "hello",
            "hi",
            "hey",
            "greetings",
            "good morning",
            "good afternoon",
            "good evening",
            "howdy",
            "what's up",
            "sup",
            "yo",
        }
        words = question.lower().split()
        # Determine number of chunks to retrieve (always at least 1)

        # Apply query transformation if enabled
        self._ensure_query_transformer()
        if self._query_transformer is not None:
            try:
                retrieval_query = self._query_transformer.transform_step_back(question)
            except Exception as e:
                logger.warning(
                    "Query transformation failed, using original query: %s", e
                )
                retrieval_query = question
        else:
            retrieval_query = question

        # Checkpoint (a): After query transformation
        if cancellation_event is not None and cancellation_event.is_set():
            logger.info("Query cancelled by user")
            return QueryResult(
                question=question,
                answer="[Cancelled]",
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )

        # A pin is an explicit evidence request, including short slide prompts.
        if (
            not pinned_evidence
            and len(words) <= 3
            and any(keyword in question.lower() for keyword in greeting_keywords)
        ):
            try:
                answer = self.llm.answer_question(
                    question,
                    "",
                    [],
                    config=InferenceConfig(
                        max_tokens=self.config.max_tokens,
                        temperature=self.config.temperature,
                    ),
                    conversation_history=conversation_history,
                    stream_callback=stream_callback,
                    cancellation_event=cancellation_event,
                )
            except Exception as e:
                if isinstance(e, QueryCancelled):
                    logger.info("Query cancelled during greeting LLM generation")
                    return QueryResult(
                        question=question,
                        answer="[Cancelled]",
                        sources=[],
                        context_length=0,
                        inference_time=time.time() - start_time,
                        chunks_retrieved=0,
                    )
                raise
            return QueryResult(
                question=question,
                answer=answer,
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )

        # Follow-up query detection
        if conversation_history is not None and conversation_history:
            last_user_msg = next(
                (
                    m.get("content", "")
                    for m in reversed(conversation_history)
                    if isinstance(m, dict)
                    and m.get("role") == "user"
                    and m.get("content", "").strip()
                ),
                None,
            )
            if last_user_msg:
                question_lower = question.lower().strip()
                should_combine = False

                # Pattern 1: Pronoun/anaphora references
                anaphora_pattern = (
                    r"\b(it|this|that|these|those|the above|the previous)\b"
                )
                if re.search(anaphora_pattern, question_lower):
                    should_combine = True

                # Pattern 2: Very short non-wh questions
                if len(question.split()) <= 4:
                    wh_words = {"what", "who", "when", "where", "which", "how", "why"}
                    if not any(question_lower.startswith(w) for w in wh_words):
                        should_combine = True

                # Pattern 3: Continuation keywords
                followup_words = {
                    "more",
                    "elaborate",
                    "detail",
                    "explain",
                    "expand",
                    "further",
                    "also",
                    "another",
                    "compare",
                    "difference",
                    "versus",
                    "vs",
                    "similar",
                    "unlike",
                    "elaborate",
                    "deeper",
                }
                if any(w in question_lower.split() for w in followup_words):
                    should_combine = True

                if should_combine:
                    retrieval_query = f"{last_user_msg} {question}"
                    logger.info(
                        "Follow-up detected — retrieval query: '%s'",
                        retrieval_query[:80],
                    )

        # Will be populated by whichever retrieval path runs
        final_chunks_with_scores: List[Tuple[Any, Optional[float]]] = []

        # Retrieve context — hybrid (BM25+vector+RRF) if enabled, else vector-only
        context, sources, retrieved_chunks = self.vector_store.get_context(
            retrieval_query,
            n_results=self.config.initial_retrieval_top_k,
            min_similarity=self.config.min_similarity,
            hybrid_search=self.config.hybrid_search,
            retrieval_window=self.config.retrieval_window,
        )

        # Checkpoint (b): After vector store retrieval
        if cancellation_event is not None and cancellation_event.is_set():
            logger.info("Query cancelled by user")
            return QueryResult(
                question=question,
                answer="[Cancelled]",
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )
        effective_top_k = (
            n_results if n_results is not None else self.config.rerank_top_k
        )

        # Guard against effective_top_k <= 0
        if effective_top_k <= 0:
            effective_top_k = 1

        # Guard against None from get_context() returning (None, None, None)
        if retrieved_chunks is None:
            retrieved_chunks = []

        # Initialize chunks_retrieved for later use
        chunks_retrieved = len(retrieved_chunks)

        # Apply cross-encoder reranking if enabled
        if self.config.reranking_enabled and context:
            if self.reranker is None:
                try:
                    from reranking import CrossEncoderReranker

                    self.reranker = CrossEncoderReranker(self.config.reranker_model)
                except Exception as e:
                    logger.warning("Reranker initialization failed: %s", e)
                    self.reranker = None

            rerank_chunks = retrieved_chunks

            reranked = None
            if rerank_chunks and self.reranker is not None:
                try:
                    reranked = self.reranker.rerank(
                        question, rerank_chunks, top_k=effective_top_k
                    )
                except Exception as rerank_err:
                    logger.warning(
                        "Reranking failed, falling back to top-k: %s", rerank_err
                    )
                    reranked = None

            if reranked is not None:
                # Reranker ran — if it returned nothing, build scored fallback with 0.0
                if not reranked:
                    reranked = [
                        (chunk, 0.0) for chunk in rerank_chunks[:effective_top_k]
                    ]
                context = "\n\n---\n\n".join(chunk.text for chunk, _ in reranked)
                sources = list(dict.fromkeys(chunk.source for chunk, _ in reranked))
                chunks_retrieved = len(reranked)
                final_chunks_with_scores = [(chunk, score) for chunk, score in reranked]
            else:
                # Reranker unavailable (init/rerank failed) or no chunks — top-k fallback
                fallback_top_k = (
                    n_results if n_results is not None else self.config.n_results
                )
                if fallback_top_k <= 0:
                    fallback_top_k = 1
                fallback = rerank_chunks[:fallback_top_k]
                if fallback:
                    context = "\n\n---\n\n".join(chunk.text for chunk in fallback)
                    sources = list(dict.fromkeys(chunk.source for chunk in fallback))
                chunks_retrieved = len(fallback)
                final_chunks_with_scores = [(chunk, None) for chunk in fallback]

        else:
            # Non-reranking path: truncate to n_results or config.n_results
            final_top_k = n_results if n_results is not None else self.config.n_results
            if final_top_k <= 0:
                final_top_k = 1
            final_chunks = retrieved_chunks[:final_top_k]
            context = "\n\n---\n\n".join(chunk.text for chunk in final_chunks)
            sources = list(dict.fromkeys(chunk.source for chunk in final_chunks))
            chunks_retrieved = len(final_chunks)
            final_chunks_with_scores = [(chunk, None) for chunk in final_chunks]

        # A trusted active-pack pin is first in the context budget and citation
        # list. It is bounded by the resolver and does not consume regular
        # retrieval top-k. Deduplicate chunks already found by ordinary RAG.
        if pinned_evidence:

            def _evidence_key(chunk):
                doc_id = getattr(chunk, "doc_id", None)
                chunk_index = getattr(chunk, "chunk_index", None)
                if doc_id and chunk_index is not None:
                    return ("document_chunk", doc_id, chunk_index)
                chunk_id = getattr(chunk, "chunk_id", None)
                if chunk_id:
                    return ("chunk", chunk_id)
                return (doc_id or chunk.source, chunk_index)

            pinned = list(pinned_evidence[:5])
            pinned_keys = {_evidence_key(chunk) for chunk in pinned}
            ordinary = [
                pair
                for pair in final_chunks_with_scores
                if _evidence_key(pair[0]) not in pinned_keys
            ]
            final_chunks_with_scores = [(chunk, None) for chunk in pinned] + ordinary
            context = "\n\n---\n\n".join(
                chunk.text for chunk, _score in final_chunks_with_scores
            )
            sources = list(
                dict.fromkeys(
                    chunk.source for chunk, _score in final_chunks_with_scores
                )
            )
            chunks_retrieved = len(final_chunks_with_scores)

        # Checkpoint (c): After reranking (or non-reranking path)
        if cancellation_event is not None and cancellation_event.is_set():
            logger.info("Query cancelled by user")
            return QueryResult(
                question=question,
                answer="[Cancelled]",
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )

        # Diagnostic logging
        logger.debug(
            "Context type: %s, len: %s",
            type(context),
            len(context) if context else "None",
        )
        if not pinned_evidence:
            logger.debug("Sources: %s", sources)
            logger.debug("Context preview: %s", context[:200] if context else "None")

        if not context:
            # Check cancellation before returning empty-context fallback
            if cancellation_event is not None and cancellation_event.is_set():
                logger.info("Query cancelled by user (empty context)")
                return QueryResult(
                    question=question,
                    answer="[Cancelled]",
                    sources=[],
                    context_length=0,
                    inference_time=time.time() - start_time,
                    chunks_retrieved=chunks_retrieved,
                )
            return QueryResult(
                question=question,
                answer=(
                    "I couldn't find any relevant information in the "
                    "documents to answer your question."
                ),
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )

        # Pre-truncate context to stay within LLM context budget
        safe_context = _truncate_at_sentence(context, self.config.context_truncation)

        # Checkpoint (d): Before calling LLM - the main generation boundary
        if cancellation_event is not None and cancellation_event.is_set():
            logger.info("Query cancelled by user")
            return QueryResult(
                question=question,
                answer="[Cancelled]",
                sources=[],
                context_length=0,
                inference_time=time.time() - start_time,
                chunks_retrieved=0,
            )

        # Use answer_question instead of generate for proper RAG handling
        try:
            answer = self.llm.answer_question(
                question=question,
                context=safe_context,
                sources=sources,
                config=InferenceConfig(
                    max_tokens=self.config.max_tokens,
                    temperature=self.config.temperature,
                ),
                conversation_history=conversation_history,
                stream_callback=stream_callback,
                cancellation_event=cancellation_event,
            )
        except Exception as e:
            if isinstance(e, QueryCancelled):
                logger.info("Query cancelled during LLM generation")
                return QueryResult(
                    question=question,
                    answer="[Cancelled]",
                    sources=[],
                    context_length=0,
                    inference_time=time.time() - start_time,
                    chunks_retrieved=chunks_retrieved,
                )
            raise

        # Post-process: if the LLM says it can't find information but chunks
        # were retrieved, provide a helpful fallback

        fallback_phrases = [
            "i could not find this information",
            "i couldn't find any relevant information",
            "the documents do not contain information",
            "i don't have information",
        ]

        if any(phrase in answer.lower() for phrase in fallback_phrases) and sources:
            # LLM couldn't match question to retrieved context
            # Provide a more helpful response
            stats = self.vector_store.get_stats()
            doc_count = stats.get("document_count", 0)
            chunk_count = stats.get("chunk_count", 0)

            answer = (
                f"I retrieved {len(sources)} relevant document(s) but couldn't "
                f"find specific information to answer '{question}'. "
                f"The database contains {doc_count} documents with "
                f"{chunk_count} chunks total. "
                f"Try asking a more specific question about the content "
                f"of these documents: {', '.join(sources[:3])}"
            )

        chunk_details = [
            {
                "source_display": chunk.source,
                "doc_id": getattr(chunk, "doc_id", None),
                "source_path": getattr(chunk, "source_path", None),
                "page": chunk.page,
                "chunk_index": chunk.chunk_index,
                "snippet": chunk.text[:600] if chunk.text else "",
                # C4 (issue #71): pack attribution for citations; None for
                # unpackaged chunks.
                "pack_id": getattr(chunk, "pack_id", None),
                "pack_version": getattr(chunk, "pack_version", None),
                "pack_published_at": getattr(chunk, "pack_published_at", None),
                **({"score": float(score)} if score is not None else {}),
            }
            for chunk, score in final_chunks_with_scores
        ]

        # C5 (issue #72): the final post-C4 evidence set IS
        # final_chunks_with_scores — every member already cleared the active
        # relevance floor (min_similarity) inside vector_store retrieval, so
        # non-empty means "grounded". The greeting/no-context/cancelled
        # early returns above all carry an empty evidence set and resolve to
        # "general" via grounding_for_result.
        grounding = (
            GROUNDING_GROUNDED if final_chunks_with_scores else GROUNDING_GENERAL
        )

        return QueryResult(
            question=question,
            answer=answer,
            sources=sources,
            context_length=len(safe_context),
            inference_time=time.time() - start_time,
            chunks_retrieved=chunks_retrieved,
            retrieved_chunks=chunk_details,
            grounding=grounding,
            # Contract (api.openapi.yaml): learn is [] when grounding is
            # "general" (unreachable here — general implies no chunks — but
            # kept explicit so the kernel suppression is uniform).
            learn=build_learn_results(chunk_details, grounding=grounding),
        )

    def search_documents(
        self, query: str, n_results: int = 5
    ) -> List[Tuple[str, Dict, float]]:
        """Search documents without generating an answer."""
        return self.vector_store.search(query, n_results)

    def get_stats(self) -> Dict[str, Any]:
        """Get engine statistics."""
        stats = self.vector_store.get_stats()
        stats["config"] = self.config.to_dict()
        if self.llm:
            stats["llm"] = self.llm.get_info()
        else:
            stats["llm"] = None
        return stats

    def clear_documents(self):
        """Clear all ingested documents."""
        self.vector_store.clear()

    def list_documents(self) -> List[str]:
        """List all ingested documents."""
        return self.vector_store.get_stats()["documents"]

    def get_all_documents(self) -> List[Dict[str, Any]]:
        """Get all ingested documents with metadata.

        Returns a list of dicts with keys:
            id (str): document doc_id (stable hash-based identifier)
            chunk_count (int): number of chunks for this document
            source_display (str): display name for the document
            source_path (str): original file path
        """
        pack_manager = getattr(self, "_shared_pack_manager", None)
        if pack_manager is not None:
            docs = pack_manager.list_user_documents()
        else:
            docs = self.vector_store.get_all_documents()
        for doc in docs:
            if "chunk_count" not in doc:
                doc["chunk_count"] = doc.get("chunks", 0)
        return docs

    def delete_document(self, doc_id: str) -> bool:
        """Delete a document and all its chunks from the vector store.

        Args:
            doc_id: The document source path / ID to delete.

        Returns:
            True if document existed and was removed, False otherwise.
        """
        return self.vector_store.delete_document(doc_id)


if __name__ == "__main__":
    from cli_safety import should_refuse
    from safety_classifier import SAFETY_REFUSAL_TEXT

    engine = RAGEngine()

    if len(sys.argv) > 1:
        path = sys.argv[1]
        if os.path.isdir(path):
            stats = engine.ingest_directory(path)
            print(f"\nIngestion stats: {stats}")
        elif os.path.isfile(path):
            stats = engine.ingest_file(path)
            print(f"\nIngestion stats: {stats}")

    print("\nEngine stats:")
    print(json.dumps(engine.get_stats(), indent=2))

    while True:
        try:
            question = input("\nAsk a question (or 'quit'): ").strip()
        except (EOFError, KeyboardInterrupt):
            break

        if question.lower() in ["quit", "exit", "q"]:
            break
        if not question:
            continue

        if should_refuse(question):
            print(f"\nAnswer: {SAFETY_REFUSAL_TEXT}")
            continue

        try:
            result = engine.query(question)
        except KeyboardInterrupt:
            break
        except RuntimeError as error:
            if engine.llm is not None or engine.llm_init_error is None:
                raise
            print(error, file=sys.stderr)
            raise SystemExit(1) from None

        print(f"\nAnswer: {result.answer}")
        print(f"Sources: {result.sources}")
        print(f"Time: {result.inference_time:.2f}s")
