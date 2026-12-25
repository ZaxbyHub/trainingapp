"""
Document Q&A API Server
FastAPI-based REST API for the RAG system.
"""

import asyncio
import contextlib
import json
import logging
import os
import posixpath
import re
import shutil
import sys
import threading
import unicodedata
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Dict, List, Literal, Mapping, Optional, Tuple
from urllib.parse import unquote, unquote_to_bytes

import anyio
from fastapi import FastAPI, File, HTTPException, Request, Security, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field, root_validator, validator

from auth import get_auth_status, require_auth
from config import get_settings, settings
from learn_panel import build_learn_results
from llm_interface import QueryCancelled
from pack_extract import (
    MAX_PACK_ZIP_UPLOAD_BYTES,
    limits_from_settings,
    safe_extract_pack_zip,
)
from pack_manager import PackManager, PackManagerError
from safety_classifier import SAFETY_REFUSAL_TEXT, classify_topic
from rag_engine import GROUNDING_GENERAL, RAGConfig, RAGEngine, grounding_for_result

from security import validate_device as validate_device, validate_url as validate_url

# rag_engine converts a cancelled query into a normal QueryResult whose answer
# is this sentinel instead of re-raising QueryCancelled, so the stream handler
# detects cancellation from the result itself (app_gui.py matches the same
# literal for the same reason).
CANCELLED_ANSWER = "[Cancelled]"
PINNED_SLIDE_UNAVAILABLE = (
    "The selected training slide is unavailable. Reopen the slide and try again."
)

# SSE streaming support (pip install sse-starlette)
try:
    from sse_starlette.sse import EventSourceResponse

    HAS_SSE = True
except ImportError:
    HAS_SSE = False

# Set up logger
logger = logging.getLogger(__name__)


def _resolve_and_validate_path(path: str, base_dir: Path = Path(".")) -> Path:
    """Shared path resolution and validation for model and directory paths."""
    normalized_path = unquote(path)

    if not path:
        raise ValueError("Path cannot be empty")

    if ".." in normalized_path:
        raise ValueError("Path contains path traversal attempts")

    # Reject null bytes — can truncate paths on some systems
    if "\x00" in normalized_path:
        raise ValueError("Path contains null bytes")

    input_path = Path(normalized_path)

    if input_path.is_absolute():
        resolved_path = input_path.resolve(strict=False)
    else:
        resolved_path = (base_dir / input_path).resolve(strict=False)
        try:
            resolved_path.relative_to(base_dir.resolve())
        except ValueError:
            raise ValueError("Path is outside the allowed directory")

    return resolved_path


def validate_numeric(value: int, min_val: int, max_val: int, param_name: str) -> int:
    """Validate inclusive bounds. Kept for the API regression tests."""
    if not min_val <= value <= max_val:
        raise ValueError(f"{param_name} must be between {min_val} and {max_val}")
    return value


def validate_model_path(path: str, base_dir: Path = Path(".")) -> str:
    """Validate model path to prevent path traversal and ensure safety."""
    if not path:
        raise ValueError("Model path cannot be empty")
    resolved_path = _resolve_and_validate_path(path, base_dir)
    if not os.path.exists(resolved_path):
        raise ValueError("Model path does not exist")
    return str(resolved_path)


def validate_directory(path: str, base_dir: Path = Path(".")) -> str:
    """Validate directory path to prevent path traversal and ensure safety."""
    if not path:
        raise ValueError("Directory path cannot be empty")
    resolved_path = _resolve_and_validate_path(path, base_dir)
    if not os.path.isdir(resolved_path):
        raise ValueError("Directory does not exist")
    return str(resolved_path)


# Windows reserved names
WINDOWS_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    "COM1",
    "COM2",
    "COM3",
    "COM4",
    "COM5",
    "COM6",
    "COM7",
    "COM8",
    "COM9",
    "LPT1",
    "LPT2",
    "LPT3",
    "LPT4",
    "LPT5",
    "LPT6",
    "LPT7",
    "LPT8",
    "LPT9",
}


def sanitize_filename(filename: str) -> Tuple[str, str]:
    """
    Sanitize filename for safe filesystem storage while preserving display name.

    Args:
        filename: Original filename from upload

    Returns:
        Tuple of (sanitized_filename, display_name)
        - sanitized_filename: Safe filename for filesystem storage
        - display_name: Original (or cleaned) name for UI/metadata display

    Raises:
        ValueError: If filename is empty or invalid
    """
    if not filename:
        raise ValueError("Filename cannot be empty")

    # Step 1: Strip directory components
    basename = os.path.basename(filename)

    # Step 2: Normalize Unicode (NFKC to prevent homograph attacks)
    normalized = unicodedata.normalize("NFKC", basename)

    # Step 3: Remove null bytes and control characters
    cleaned = "".join(
        char for char in normalized if char.isprintable() and ord(char) > 31
    )

    # Step 4: Replace path separators and dangerous characters
    # Replace backslashes, forward slashes, colons with underscores
    cleaned = cleaned.replace("\\", "_").replace("/", "_").replace(":", "_")

    # Step 5: Check for Windows reserved names (case-insensitive)
    name_without_ext = Path(cleaned).stem.upper()
    if name_without_ext in WINDOWS_RESERVED_NAMES:
        # Prepend underscore to make it safe
        stem = Path(cleaned).stem
        suffix = Path(cleaned).suffix
        cleaned = f"_{stem}{suffix}"

    # Step 6: Limit length (255 chars is typical filesystem max)
    if len(cleaned) > 255:
        stem = Path(cleaned).stem[:250]
        suffix = Path(cleaned).suffix
        cleaned = f"{stem}{suffix}"

    # Step 7: Ensure we have something left
    if not cleaned or cleaned == "." or cleaned == ".." or cleaned.strip() == "":
        raise ValueError("Filename is invalid after sanitization")

    # Return sanitized name and display name (display uses sanitized for safety)
    return cleaned, cleaned


# Global engine instance
engine: Optional[RAGEngine] = None

# C7 (issue #74): shared PackManager over the engine's vector store. Constructed
# in the lifespan once the engine owns its store; when construction fails (or
# under conformance stubs, where the lifespan does not run) the /packs routes
# answer their documented unwired 503.
pack_manager: Optional[PackManager] = None


class PinnedSlideRequest(BaseModel):
    """Bounded renderer identity for trusted server-side slide resolution."""

    slide_id: str = Field(
        ..., min_length=1, max_length=128
    )
    pack_id: Optional[str] = Field(
        default=None, min_length=1, max_length=128
    )

    @validator("slide_id", "pack_id")
    def validate_pin_identifier(cls, value):
        if value is None:
            return value
        if re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value) is None:
            raise ValueError("pin identifiers must be 1..128 allowed characters")
        return value

    @root_validator(pre=True)
    def reject_explicit_null_pack_id(cls, values):
        if isinstance(values, dict) and "pack_id" in values and values["pack_id"] is None:
            raise ValueError("pack_id must be omitted when it is unused")
        return values

    class Config:
        extra = "forbid"


class QuestionRequest(BaseModel):
    """Request model for asking questions."""

    question: str = Field(..., min_length=1, max_length=2000)
    n_results: Optional[int] = Field(default=6, ge=1, le=10)
    # Issue #37 R6: prior conversation turns for contextualized retrieval +
    # multi-turn generation. Optional; absent preserves legacy single-turn behavior.
    # Bound at 20 turns / 4k chars per value to cap memory and prompt-injection surface.
    history: Optional[List[Dict[str, str]]] = Field(
        default=None,
        max_items=20,
        description="Prior conversation turns, each with `role` and `content`. "
        "At most 20 turns; each `content` value is truncated to 4000 chars.",
    )
    pinned_slide: Optional[PinnedSlideRequest] = None

    @root_validator(pre=True)
    def reject_explicit_null_pin(cls, values):
        if isinstance(values, dict) and "pinned_slide" in values and values["pinned_slide"] is None:
            raise ValueError("pinned_slide must be omitted when unused")
        return values

    @validator("question")
    def validate_question_not_whitespace(cls, v):
        if not v or not v.strip():
            raise ValueError("Question cannot be empty or whitespace-only")
        return v.strip()

    @validator("history")
    def validate_history(cls, v):
        if v is None:
            return v
        if len(v) > 20:
            raise ValueError("History exceeds maximum of 20 turns")
        for turn in v:
            if not isinstance(turn, dict):
                raise ValueError(
                    "Each history turn must be a dict with 'role' and 'content'"
                )
            content = turn.get("content", "")
            if isinstance(content, str) and len(content) > 4000:
                turn["content"] = content[:4000]
        return v


class LoginRequest(BaseModel):
    """Request model for authentication."""

    api_key: str = Field(..., description="API key for authentication")


class DocumentInfo(BaseModel):
    """Document with metadata."""

    id: str = Field(..., description="Document source path")
    chunk_count: int = Field(..., description="Number of chunks for this document")
    doc_id: Optional[str] = None
    can_delete: Optional[bool] = None
    generation: Optional[str] = None


class DocumentsResponse(BaseModel):
    """Response model for listing documents."""

    documents: List[DocumentInfo]
    total: int


class LearnResult(BaseModel):
    """One Learn-panel entry (issue #82 / D6).

    Union of direct training-slide hits and #80-linked slides for the cited
    chunks, ranked and deduped by slide, capped at learn_panel's
    MAX_LEARN_RESULTS. Suppressed to [] when grounding is "general".
    """

    slide_id: str
    title: str
    section: str
    score: float
    reason: str
    snippet: Optional[str] = None
    pack_id: Optional[str] = None


class Citation(BaseModel):
    """One cited chunk in an /ask response (C4, issue #71).

    Pack fields are None for unpackaged documents; `source` carries the same
    display value as the entries of `sources` (kept for existing clients).
    """

    source: str
    page: Optional[int] = Field(default=None, ge=1)
    excerpt: Optional[str] = Field(default=None, max_length=600)
    pack_id: Optional[str] = None
    pack_version: Optional[str] = None
    pack_published_at: Optional[str] = None


class SafetyMetadata(BaseModel):
    category: Literal["clinical"]
    matchedRules: List[str]


def _citations_for(result) -> List[Citation]:
    """Pack-attributed citations for one query result (issue #71).

    Built from retrieved_chunks so the /ask contract never depends on which
    layer assembled them (same pattern as _learn_for).
    """
    citations: List[Citation] = []
    for chunk in getattr(result, "retrieved_chunks", None) or []:
        excerpt = (chunk.get("snippet") or "")[:600]
        citation_fields = {
            "source": chunk.get("source_display") or "",
            "page": chunk.get("page"),
            "pack_id": chunk.get("pack_id"),
            "pack_version": chunk.get("pack_version"),
            "pack_published_at": chunk.get("pack_published_at"),
        }
        if excerpt:
            citation_fields["excerpt"] = excerpt
        # Historical non-PDF chunks use nonpositive sentinels instead of page numbers.
        page = citation_fields["page"]
        if isinstance(page, int) and page <= 0:
            del citation_fields["page"]
        citations.append(Citation(**citation_fields))
    return citations


class QuestionResponse(BaseModel):
    """Response model for question answers."""

    question: str
    answer: str
    sources: List[str]
    context_length: int
    inference_time: float
    # C5 (issue #72): grounded/general provenance for the answer's evidence
    # set ("grounded" = at least one final evidence chunk cleared the active
    # relevance floor). Resolved by grounding_for_result, so engines that
    # bypass rag_engine.query still emit a faithful value.
    grounding: Literal["grounded", "general"]
    learn: Optional[List[LearnResult]] = None
    citations: Optional[List[Citation]] = None
    safety: Optional[SafetyMetadata] = None


def _clinical_refusal(question: str) -> Optional[QuestionResponse]:
    """Return the normal answer envelope without loading or querying a model."""
    classification = classify_topic(question)
    if not classification.out_of_scope:
        return None
    safety = {
        "category": "clinical",
        "matchedRules": list(classification.matched_rules),
    }
    logger.info(
        "[trainingapp-audit] %s",
        json.dumps({"event": "clinical_refusal", **safety}, separators=(",", ":")),
    )
    return QuestionResponse(
        question=question,
        answer=SAFETY_REFUSAL_TEXT,
        sources=[],
        context_length=0,
        inference_time=0.0,
        grounding=GROUNDING_GENERAL,
        learn=[],
        citations=[],
        safety=SafetyMetadata(**safety),
    )


def _strip_refused_history(history):
    """Issue 519: wire history carries no safety flag, so re-classify user
    turns server-side. A refused question must not reach the model with the
    next question, and the assistant answer that followed it is dropped too,
    whatever its text: a stored answer to a refused question may predate the
    safety rails. Orphaned refusal text is dropped as well. Dict turns
    missing role or content pass through unchanged; non-dict or non-string
    turns are rejected by request validation before this runs."""
    if history is None:
        return None
    kept = []
    i = 0
    while i < len(history):
        turn = history[i]
        if (
            not isinstance(turn, dict)
            or not isinstance(turn.get("role"), str)
            or not isinstance(turn.get("content"), str)
        ):
            kept.append(turn)
            i += 1
            continue
        if turn["role"] == "assistant" and turn["content"] == SAFETY_REFUSAL_TEXT:
            i += 1
            continue
        if turn["role"] == "user" and classify_topic(turn["content"]).out_of_scope:
            nxt = history[i + 1] if i + 1 < len(history) else None
            if isinstance(nxt, dict) and nxt.get("role") == "assistant":
                i += 2
            else:
                i += 1
            continue
        kept.append(turn)
        i += 1
    return kept


def _learn_for(result) -> List[dict]:
    """Learn-panel entries for one query result (issue #82).

    Returns plain dicts (SSE payloads json.dumps them directly; pydantic
    coerces them into LearnResult for QuestionResponse). Engines that
    already ran the kernel (rag_engine.query) carry result.learn; engine
    doubles that bypass it (tests, sidecar-style adapters) still get learn
    assembled here from retrieved_chunks so the /ask contract never depends
    on which layer computed it.
    """
    learn = getattr(result, "learn", None)
    if learn is None:
        # C5 (issue #72): the kernel suppresses learn to [] when grounding is
        # "general" (contract: "empty when grounding is general"); resolve
        # grounding the same way the response field does so engines that
        # bypass rag_engine.query get the identical suppression.
        learn = build_learn_results(
            getattr(result, "retrieved_chunks", None) or [],
            grounding=grounding_for_result(result),
        )
    return [dict(entry) for entry in learn]


class SearchRequest(BaseModel):
    """Request model for document search."""

    query: str = Field(..., min_length=1, max_length=500)
    n_results: int = Field(default=5, ge=1, le=20)

    @validator("query")
    def validate_query_not_whitespace(cls, v):
        if not v or not v.strip():
            raise ValueError("Query cannot be empty or whitespace-only")
        return v.strip()


class SearchResult(BaseModel):
    """Single search result."""

    text: str
    source: str
    similarity: float


class IngestRequest(BaseModel):
    """Request model for document ingestion."""

    directory: str


class IngestResponse(BaseModel):
    """Response model for ingestion."""

    success: bool
    documents: int = 0
    chunks_added: int = 0
    message: Optional[str] = None


class BatchFileResult(BaseModel):
    """Result for a single file in batch ingestion."""

    filename: str
    success: bool
    chunks_added: int = 0
    error: Optional[str] = None


class BatchIngestResponse(BaseModel):
    """Response model for batch ingestion."""

    total_files: int
    successful: int
    failed: int
    results: List[BatchFileResult]


class SettingsResponse(BaseModel):
    """Response model for settings."""

    chunk_size: int
    chunk_overlap: int
    n_results: int
    min_similarity: float
    temperature: float
    max_tokens: int
    hybrid_search: bool
    reranking_enabled: bool
    context_truncation: int
    retrieval_window: int
    initial_retrieval_top_k: int
    rerank_top_k: int
    # C4 (issue #71): packs.recency.* (halfLifeMonths reserved/unwired).
    packs_recency_half_life_months: int
    packs_recency_floor_months: int
    packs_recency_floor: float


class SettingsUpdateRequest(BaseModel):
    """Request model for updating settings."""

    rag_chunk_size: Optional[int] = Field(default=None, ge=128, le=8192)
    rag_chunk_overlap: Optional[int] = Field(default=None, ge=0)
    rag_n_results: Optional[int] = Field(default=None, ge=1, le=10)
    rag_min_similarity: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    rag_temperature: Optional[float] = Field(default=None, ge=0.0, le=2.0)
    rag_max_tokens: Optional[int] = Field(default=None, ge=256, le=4096)
    rag_hybrid_search: Optional[bool] = None
    rag_reranking_enabled: Optional[bool] = None
    rag_context_truncation: Optional[int] = Field(default=None, ge=1)
    rag_retrieval_window: Optional[int] = Field(default=None, ge=0)
    rag_initial_retrieval_top_k: Optional[int] = Field(default=None, ge=1, le=50)
    rag_rerank_top_k: Optional[int] = Field(default=None, ge=1, le=20)
    rag_packs_recency_half_life_months: Optional[int] = Field(default=None, ge=1)
    rag_packs_recency_floor_months: Optional[int] = Field(default=None, ge=1)
    rag_packs_recency_floor: Optional[float] = Field(default=None, ge=0.0, le=1.0)


class StatsResponse(BaseModel):
    """Response model for engine statistics.

    ``embedding_model`` is the model that actually BUILT THE STORED VECTORS;
    ``configured_embedding_model`` is what this process is configured to embed
    with (issue #198). The desktop surface can install a prebuilt-index pack
    into an empty store, and there the pack's model built the vectors while the
    configured embedder never ran -- reporting only the configured id would
    attribute an eval result to an embedding space that did not produce the
    vectors. Both fields are published so the mismatch is visible in the
    response rather than silent.

    On THIS surface the two never diverge: the vector store's embedder is both
    the configured one and the one that produced every stored vector (there is
    no prebuilt-index import path here), so they carry the same value. That is
    a truthful answer, not a stub -- the field exists precisely so that a future
    divergent path cannot hide.
    """

    document_count: int
    chunk_count: int
    embedding_model: str
    configured_embedding_model: str
    llm_backend: Optional[str]
    documents: List[str] = []


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Lifespan handler for startup/shutdown."""
    global engine, pack_manager

    print("Starting Document Q&A API Server...")

    try:
        # Use centralized settings with Pydantic validation
        db_path = settings.rag_db_path
        chunk_size = settings.rag_chunk_size
        n_results = settings.rag_n_results
        max_tokens = settings.rag_max_tokens
        temperature = settings.rag_temperature

        # Validate GGUF path if provided
        gguf_path = os.environ.get("RAG_GGUF_PATH")

        if gguf_path is not None:
            try:
                gguf_path = validate_model_path(gguf_path, Path("."))
            except ValueError as e:
                logger.error("Invalid GGUF path configuration: %s", e)
                raise RuntimeError("Startup failed: Invalid configuration")

        config = RAGConfig(
            db_path=db_path,
            chunk_size=chunk_size,
            n_results=n_results,
            max_tokens=max_tokens,
            temperature=temperature,
            embedding_model=settings.rag_embedding_model,
            chunk_overlap=settings.rag_chunk_overlap,
            min_similarity=settings.rag_min_similarity,
            retrieval_window=settings.rag_retrieval_window,
            hybrid_search=settings.rag_hybrid_search,
            reranking_enabled=settings.rag_reranking_enabled,
            reranker_model=settings.rag_reranker_model,
            query_transformation_enabled=False,
            initial_retrieval_top_k=settings.rag_initial_retrieval_top_k,
            rerank_top_k=settings.rag_rerank_top_k,
            context_truncation=settings.rag_context_truncation,
            gguf_n_ctx=settings.rag_gguf_n_ctx,
            gguf_n_threads=settings.rag_gguf_n_threads,
            fast_profile_path=settings.rag_fast_profile_path,
            packs_recency_half_life_months=settings.rag_packs_recency_half_life_months,
            packs_recency_floor_months=settings.rag_packs_recency_floor_months,
            packs_recency_floor=settings.rag_packs_recency_floor,
        )

        engine = RAGEngine(
            config=config,
            gguf_path=gguf_path,
        )

        # C7 (issue #74): one shared PackManager for the /packs routes and the
        # engine's recency-prior provider. Non-fatal: a failed construction
        # leaves the routes at their documented unwired 503.
        try:
            pack_manager = PackManager(engine.vector_store)
            engine.set_pack_manager(pack_manager)
        except Exception as e:  # pragma: no cover - degraded packs surface
            logger.warning("Pack management unavailable: %s", e)
            pack_manager = None

        yield

    except Exception as e:
        logger.error("Startup configuration error: %s", e)
        raise RuntimeError(f"Startup failed: {e}")

    print("Shutting down...")


app = FastAPI(
    title="Document Q&A API",
    description="RAG-based document question answering API",
    version="2.2.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.get_cors_origins_list(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["*"],
)


# This server is NOT a course-player host (browser-training-parity, ADR-0012,
# final-critic FC1). The browser app's course player runs on a dedicated player
# origin, and every same-origin endpoint of the server answering that origin is
# reachable by untrusted course JS through uncontrolled same-origin documents
# (e.g. the boot page). This server carries the unauthenticated document/ask/
# settings/packs API, so it must never answer as a player origin: the player
# boot files, the course worker and every /training/* path are a plain 404, and
# the browser app served from here reports course playback as unavailable on
# this host. Static player hosts: web_ui/scripts/serve-offline.mjs, start.ps1
# and vite preview (vite dev also answers the player origin, with a dev-only
# /@fs and /api proxy residual).
#
# The refusal keys on `_route_path(request.scope)` — the same string the static
# mount resolves — and NEVER on `request.url.path`. Starlette >= 1.9
# percent-encodes backslashes when rebuilding the URL from the ASGI scope, so a
# `request.url.path` key silently stops matching the spellings the mount really
# serves (issue #228).
TRAINING_PLAYER_PATHS = frozenset({"/training-boot.html", "/training-boot.js"})


def _route_path(scope: Mapping[str, Any]) -> str:
    """The exact path string the static archive mount resolves this request
    against, i.e. `scope["path"]` minus any `root_path` prefix.

    The player-origin refusal below and `StaticFiles` MUST read the same string.
    Starlette >= 1.9 rebuilds `request.url.path` by percent-encoding `?`, `#` and
    backslashes out of `scope["path"]` (see `starlette.datastructures.URL`), so a
    gate keyed on `request.url.path` sees `/training%5Csw.js` while the mount still
    resolves `/training\\sw.js` to the course worker — a fail-open player origin.
    This mirrors `starlette._utils.get_route_path` in a few lines rather than
    importing a private starlette symbol into a security gate, so a dependency
    upgrade cannot turn the refusal into an ImportError at startup."""
    path = scope.get("path", "")
    root_path = scope.get("root_path", "")
    if not root_path or not path.startswith(root_path):
        return path
    remainder = path[len(root_path) :]
    if remainder == "" or remainder.startswith("/"):
        return remainder
    return path


def _player_path_key(path: str) -> str:
    """Reduce a request path to the archive file a Windows (NTFS) host would
    serve for it, so the player-path 404 cannot be sidestepped by a spelling
    variant (final-critic FC8). The PyInstaller bundle ships on Windows, where
    the static mount resolves `/Training-Boot.html`, `/training-boot.html/`,
    `/training-boot.html.`, `/training-boot.html::$DATA`, `/training%5Csw.js`
    and `/TRAINING/sw.js` to the player files. The key folds case, treats a
    backslash as a separator, drops an NTFS stream suffix and trailing dots or
    spaces per segment, resolves `.`/`..`, and drops empty segments (so a
    trailing slash never matters; the root stays `/`)."""
    segments = []
    for segment in path.replace("\\", "/").split("/"):
        segment = segment.split(":", 1)[0]
        stripped = segment.rstrip(" ")
        segment = stripped if stripped in (".", "..") else segment.rstrip(" .")
        segments.append(segment)
    normalized = posixpath.normpath("/" + "/".join(s for s in segments if s))
    parts = [s.casefold() for s in normalized.split("/") if s]
    return "/" + "/".join(parts)


def _is_player_path(path: str) -> bool:
    key = _player_path_key(path)
    return (
        key in TRAINING_PLAYER_PATHS
        or key == "/training"
        or key.startswith("/training/")
    )


def _resolves_to_player_file(archive_dir: Optional[Path], path: str) -> bool:
    """Filesystem identity check behind the spelling key (final-critic FC8):
    an NTFS 8.3 short name (`/TRAINI~1.HTM`) or any other alias the key cannot
    enumerate still resolves to the boot files or the `training` directory.
    `os.path.realpath` canonicalizes the requested file the way the OS opens
    it (long name, on-disk case), so the request is refused when it lands on
    a player file whatever its spelling. Any error answers False (the key
    check still applies)."""
    if archive_dir is None:
        return False
    try:
        root = os.path.realpath(archive_dir)
        candidate = os.path.normcase(
            os.path.realpath(os.path.join(root, path.lstrip("/\\")))
        )
        player_files = {
            os.path.normcase(os.path.realpath(os.path.join(root, name.lstrip("/"))))
            for name in TRAINING_PLAYER_PATHS
        }
        training_dir = os.path.normcase(
            os.path.realpath(os.path.join(root, "training"))
        )
    except (OSError, ValueError):
        return False
    return (
        candidate in player_files
        or candidate == training_dir
        or candidate.startswith(training_dir + os.sep)
    )


@app.middleware("http")
async def cross_origin_isolation(request: Request, call_next):
    """Send COOP/COEP so the served HTML5 archive can use SharedArrayBuffer
    (required for wllama's multi-threaded WASM inference).

    Only emitted when this server is actually serving the offline web archive
    (`_web_archive_dir` resolved at startup). Pure API-only deployments don't
    need cross-origin isolation, and emitting COOP/COEP there would needlessly
    affect external API consumers and iframe embedders."""
    path = _route_path(request.scope)
    if _web_archive_dir is not None and (
        _is_player_path(path) or _resolves_to_player_file(_web_archive_dir, path)
    ):
        return PlainTextResponse(
            "Not Found",
            status_code=404,
            headers={
                "Cross-Origin-Opener-Policy": "same-origin",
                "Cross-Origin-Embedder-Policy": "require-corp",
                "Cross-Origin-Resource-Policy": "same-origin",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "frame-ancestors 'none'",
                "X-Frame-Options": "DENY",
            },
        )
    response = await call_next(request)
    if _web_archive_dir is not None:
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        response.headers["Cross-Origin-Embedder-Policy"] = "require-corp"
        # App shell (and everything else): never frameable.
        response.headers["Content-Security-Policy"] = "frame-ancestors 'none'"
        response.headers["X-Frame-Options"] = "DENY"
    return response


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    """Return user-friendly validation error messages."""
    errors = exc.errors()
    detail_lines = []
    for err in errors:
        loc = ".".join(str(part) for part in err["loc"])
        detail_lines.append(f"{loc}: {err['msg']}")
    return JSONResponse(
        status_code=422,
        content={
            "detail": "Request validation failed",
            "errors": detail_lines,
        },
    )


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    """Catch-all handler — logs the error and returns a safe 500 response."""
    corr_id = str(uuid.uuid4())[:8]
    logger.error("Unhandled exception [%s] %s: %s", corr_id, type(exc).__name__, exc)
    return JSONResponse(
        status_code=500,
        content={
            "detail": "An internal error occurred. If the problem persists, contact support with "
            f"correlation ID {corr_id}.",
            "correlation_id": corr_id,
        },
    )


@app.get("/")
async def root():
    """Serve the web archive's index at the root when bundled; otherwise return
    a JSON health payload. (`_web_archive_dir` is assigned at module load, below.)"""
    if _web_archive_dir is not None:
        from fastapi.responses import FileResponse

        return FileResponse(str(_web_archive_dir / "index.html"))
    return {
        "service": "Document Q&A API",
        "version": "1.1.2",
        "docs": "/docs",
        "auth_status": "/auth/status",
    }


@app.get("/auth/status")
async def auth_status():
    """Get authentication status and configuration."""
    return get_auth_status()


@app.get("/health")
async def health():
    """Unauthenticated liveness probe for renderer/Electron hosts."""
    return {"status": "ok", "engine_ready": engine is not None}


@app.post("/auth/token")
async def login(request: LoginRequest):
    """
    Login endpoint to obtain JWT token.

    Returns:
        - access_token: JWT token
        - token_type: "bearer"
    """
    from auth import API_KEY, ENABLE_AUTH, create_access_token

    if not ENABLE_AUTH:
        raise HTTPException(
            status_code=503,
            detail="Authentication is not enabled on this server. "
            "Check /auth/status for current configuration.",
        )

    if request.api_key != API_KEY:
        raise HTTPException(status_code=401, detail="Invalid API key")

    access_token = create_access_token(data={"sub": "api_user"})
    return {"access_token": access_token, "token_type": "bearer"}


@app.get("/stats", response_model=StatsResponse)
async def get_stats(auth: dict = Security(require_auth())):
    """Get engine statistics."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    stats = engine.get_stats()
    return StatsResponse(
        document_count=stats["document_count"],
        chunk_count=stats["chunk_count"],
        embedding_model=stats["embedding_model"],
        # issue #198: the store's embedder is both the configured one and the
        # one that produced every stored vector on this surface, so both fields
        # carry the same value. Prefer an explicit configured key from the engine
        # if one is ever added, so a future divergent path needs no change here.
        configured_embedding_model=stats.get(
            "configured_embedding_model", stats["embedding_model"]
        ),
        llm_backend=stats["llm"]["backend"] if stats["llm"] else None,
        documents=stats.get("documents", []),
    )


@app.get("/telemetry/memory")
async def get_memory_telemetry(auth: dict = Security(require_auth())):
    """
    Memory telemetry snapshot + downgrade state (issue #66, B8).

    The B8 telemetry subsystem lives on the Electron/Node desktop surface
    (desktop/main/backend/memory/); this Python host never wires it, so the
    route exists to keep the shared contract (contracts/api.openapi.yaml
    v2.4.0) consistent across backends and always answers the documented
    unwired 503 — the path is known, never 404-absent.
    """
    raise HTTPException(
        status_code=503, detail="Memory telemetry is not wired on this host"
    )


@app.get("/status/models")
async def get_status_models(auth: dict = Security(require_auth())):
    """
    Per-profile inference model presence (issue #67, B9).

    Model presence is a desktop-only concept (the Electron/Node backend
    resolves GGUF paths at desktop/main/backend/inference/llama-engine.ts);
    this Python host never wires the status provider, so the route exists to
    keep the shared contract (contracts/api.openapi.yaml) consistent across
    backends and always answers the documented unwired 503 — the path is
    known, never 404-absent.
    """
    raise HTTPException(
        status_code=503, detail="Model status is not wired on this host"
    )


@app.post("/settings/inference/gpu-test")
async def test_gpu_inference(auth: dict = Security(require_auth())):
    """
    GPU capability re-probe (issue #155).

    The probe runs as a child process against node-llama-cpp's Vulkan backend
    on the Electron/Node desktop surface only
    (desktop/main/backend/inference/gpu-probe.ts); this Python host has no
    llama.cpp GPU backend and never wires a probe, so the route exists to keep
    the shared contract (contracts/api.openapi.yaml) consistent across backends
    and always answers the documented unwired 503 - the path is known, never
    404-absent.
    """
    raise HTTPException(status_code=503, detail="GPU probing is not wired on this host")


# --- C7 (issue #74): knowledge pack lifecycle -------------------------------
# Same wire shapes as the Node backend (desktop/main/backend/server.ts).
# C8 (issue #75): zip extraction is delegated to the shared pack_extract
# library (guard matrix G1-G6), whose limits are config-driven via
# RAG_PACKS_SECURITY_*; deep hardening is no longer deferred.

PACK_ZIP_MAX_UPLOAD_BYTES = MAX_PACK_ZIP_UPLOAD_BYTES


class PackRollbackRequest(BaseModel):
    """POST /packs/rollback body."""

    pack_id: str = Field(..., min_length=1, max_length=200)
    to_version: str = Field(..., min_length=1, max_length=50)


class PackRemoveRequest(BaseModel):
    """POST /packs/remove body."""

    pack_id: str = Field(..., min_length=1, max_length=200)
    version: Optional[str] = Field(default=None, min_length=1, max_length=50)


def _require_pack_manager() -> PackManager:
    if pack_manager is None:
        raise HTTPException(
            status_code=503, detail="Pack management is not wired on this host"
        )
    return pack_manager


def _resolve_pinned_evidence(request: QuestionRequest):
    pin = request.pinned_slide
    if pin is None:
        return None
    manager = pack_manager or getattr(engine, "_shared_pack_manager", None)
    if manager is None:
        raise HTTPException(status_code=409, detail=PINNED_SLIDE_UNAVAILABLE)
    try:
        return manager.resolve_pinned_slide(pin.slide_id, pin.pack_id)
    except Exception:
        # Do not expose pack paths, manifest details, or resolver internals.
        logger.info("Pinned slide resolution refused")
        raise HTTPException(status_code=409, detail=PINNED_SLIDE_UNAVAILABLE) from None


def _upload_size(file: UploadFile) -> int:
    """Measure the framework-spooled upload without reading it into memory."""
    try:
        file.file.seek(0, os.SEEK_END)
        size = file.file.tell()
        file.file.seek(0)
    except (AttributeError, OSError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Uploaded file is unreadable") from error
    return size


def _extract_pack_zip(content: Any, filename: str) -> str:
    """Extract an uploaded pack zip via the shared C8 hardening library
    (pack_extract.safe_extract_pack_zip, guard matrix G1-G6: manifest
    presence, per-entry path safety + resolved containment before any write,
    symlink refusal, declared size/ratio pre-filters, streaming written-bytes
    cap). Returns the temp dir; the caller removes it. Refusals raise
    PackExtractError (a PackManagerError) so the route maps them to the
    contract's 409."""
    return safe_extract_pack_zip(content, filename, limits_from_settings())


@app.get("/packs")
async def list_packs(auth: dict = Security(require_auth())):
    """List installed knowledge pack versions (issue #74, C7)."""
    pm = _require_pack_manager()
    try:
        records = pm.list_installed()
    except PackManagerError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {
        "packs": [
            {
                "pack_id": r.pack_id,
                "version": r.version,
                "name": r.name,
                "source_class": r.source_class,
                "published_at": r.published_at,
                "active": r.active,
                "supersedes": list(r.supersedes),
            }
            for r in records
        ]
    }


@app.post("/packs/install")
async def install_pack(
    file: UploadFile = File(...), auth: dict = Security(require_auth())
):
    """Install a knowledge pack from an uploaded .zip (issue #74, C7)."""
    pm = _require_pack_manager()
    if not file.filename:
        raise HTTPException(status_code=400, detail="Filename is required")
    if not file.filename.lower().endswith(".zip"):
        raise HTTPException(
            status_code=400, detail="pack install accepts .zip archives only"
        )
    wire_size = _upload_size(file)
    if wire_size > PACK_ZIP_MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail="File too large. Maximum size is 512 MiB. Uploaded file is "
            f"{wire_size / (1024 * 1024):.1f} MiB",
        )
    await file.seek(0)
    install_cancelled = threading.Event()

    def _extract_install_and_cleanup():
        tmp_dir = None
        try:
            tmp_dir = _extract_pack_zip(file.file, file.filename)
            if install_cancelled.is_set():
                return None
            # Extraction, install, and cleanup share one worker lifetime. The
            # request handler waits for this worker on cancellation so FastAPI
            # cannot close the upload while extraction is still reading it.
            return pm.install(tmp_dir)
        finally:
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)

    worker = asyncio.create_task(asyncio.to_thread(_extract_install_and_cleanup))
    try:
        result = await asyncio.shield(worker)
    except asyncio.CancelledError:
        install_cancelled.set()
        # AnyIO cancellation scopes are level-triggered. Shield this cleanup
        # wait so cancellation cannot make the request return while its worker
        # still owns the upload file or staging directory.
        with anyio.CancelScope(shield=True):
            while not worker.done():
                try:
                    await asyncio.shield(worker)
                except asyncio.CancelledError:
                    # A direct task.cancel() is edge-triggered. Ignore repeats
                    # here; the AnyIO shield prevents level-triggered repeats.
                    if worker.done():
                        break
                except Exception:
                    # The original cancellation takes precedence, but consume
                    # the worker's exception below to avoid an orphan warning.
                    break
            if not worker.cancelled():
                worker.exception()
        raise
    except PackManagerError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {
        "pack_id": result.pack_id,
        "version": result.version,
        "docs_installed": result.docs_installed,
        "chunks_added": result.chunks_added,
        "superseded": result.superseded,
        "warnings": result.warnings,
    }


@app.post("/packs/rollback")
async def rollback_pack(
    request: PackRollbackRequest, auth: dict = Security(require_auth())
):
    """Roll a pack back to an installed older version (issue #74, C7)."""
    pm = _require_pack_manager()
    try:
        pm.rollback(request.pack_id, request.to_version)
    except PackManagerError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"ok": True}


@app.post("/packs/remove")
async def remove_pack(
    request: PackRemoveRequest, auth: dict = Security(require_auth())
):
    """Remove an installed pack version, or every version of a pack (C7)."""
    pm = _require_pack_manager()
    try:
        removed = pm.remove(request.pack_id, request.version)
    except PackManagerError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"removed": removed}


@app.post(
    "/ask",
    response_model=QuestionResponse,
    response_model_exclude_unset=True,
)
async def ask_question(request: QuestionRequest, auth: dict = Security(require_auth())):
    """Ask a question about the ingested documents."""
    refusal = _clinical_refusal(request.question)
    if refusal is not None:
        return refusal
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    pinned_evidence = (
        await asyncio.to_thread(_resolve_pinned_evidence, request)
        if request.pinned_slide is not None
        else None
    )

    if not engine.llm and hasattr(engine, "_ensure_llm"):
        # The engine defers LLM loading to first use; without this attempt the
        # lazy init inside engine.query() is unreachable (this handler 503s
        # first), so a configured GGUF model could never load via the API.
        # A failed load records engine.llm_init_error, which the 503 below
        # then surfaces as the real diagnostic (issue #53 behavior). Any
        # unexpected error here falls through to the same 503 path instead of
        # a generic 500.
        try:
            await asyncio.to_thread(engine._ensure_llm)
        except Exception:
            logger.exception("Lazy LLM load failed inside /ask")

    if not engine.llm:
        # Surface the recorded load diagnostic (RAM numbers, model name) so
        # clients see WHY no LLM is available instead of a bare generic string.
        raise HTTPException(
            status_code=503,
            detail=getattr(engine, "llm_init_error", None)
            or "No LLM backend available",
        )

    try:
        # Issue #37 R6: thread conversation_history through to the engine.
        query_options = {
            "n_results": request.n_results,
            "conversation_history": _strip_refused_history(request.history),
        }
        if pinned_evidence is not None:
            query_options["pinned_evidence"] = pinned_evidence
        result = await asyncio.to_thread(
            engine.query, request.question, **query_options
        )
        return QuestionResponse(
            question=result.question,
            answer=result.answer,
            sources=result.sources,
            context_length=result.context_length,
            inference_time=result.inference_time,
            grounding=grounding_for_result(result),
            learn=_learn_for(result),
            citations=_citations_for(result),
        )
    except Exception as e:
        logger.error("Error in ask_question: %s", e)
        raise HTTPException(
            status_code=500, detail="An error occurred processing your question"
        )


@app.post("/search", response_model=List[SearchResult])
async def search_documents(
    request: SearchRequest, auth: dict = Security(require_auth())
):
    """Search documents without generating an answer."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    try:
        results = await asyncio.to_thread(
            engine.search_documents, request.query, n_results=request.n_results
        )
        return [
            SearchResult(text=doc, source=meta.get("source", "Unknown"), similarity=sim)
            for doc, meta, sim in results
        ]
    except Exception as e:
        logger.error("Error in search_documents: %s", e)
        raise HTTPException(status_code=500, detail="An error occurred during search")


@app.post("/ingest", response_model=IngestResponse)
async def ingest_directory(
    request: IngestRequest, auth: dict = Security(require_auth())
):
    """Ingest documents from a directory."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    try:
        validated_dir = validate_directory(request.directory)
    except ValueError as e:
        logger.error("Invalid directory path: %s", e)
        raise HTTPException(status_code=400, detail="Invalid directory path")

    try:
        stats = await asyncio.to_thread(engine.ingest_directory, validated_dir)
        return IngestResponse(
            success=stats["success"],
            documents=stats.get("documents", 0),
            chunks_added=stats.get("chunks_added", 0),
            message=stats.get("message"),
        )
    except Exception as e:
        logger.error("Error in ingest_directory: %s", e)
        raise HTTPException(
            status_code=500, detail="Error processing directory ingestion"
        )


@app.post("/ingest/file")
async def ingest_file(
    file: UploadFile = File(...), auth: dict = Security(require_auth())
):
    """Ingest a single uploaded file."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    if not file.filename:
        raise HTTPException(status_code=400, detail="Filename is required")

    # Check file size (50MB limit)
    MAX_FILE_SIZE = 50 * 1024 * 1024  # 50MB in bytes
    file_size = 0
    file_content = await file.read()
    file_size = len(file_content)

    if file_size > MAX_FILE_SIZE:
        raise HTTPException(
            status_code=413,
            detail="File too large. Maximum size is 50MB. Uploaded file is "
            f"{file_size / (1024 * 1024):.1f}MB",
        )

    # Sanitize filename
    try:
        safe_filename, display_name = sanitize_filename(file.filename)
    except ValueError as e:
        logger.error("Invalid filename: %s", e)
        raise HTTPException(status_code=400, detail="Invalid filename")

    ext = Path(safe_filename).suffix.lower()
    if ext not in {".pdf", ".docx", ".doc", ".pptx", ".ppt", ".txt", ".md", ".xlsx"}:
        raise HTTPException(status_code=400, detail=f"Unsupported file type: {ext}")

    import tempfile

    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
            tmp.write(file_content)
            tmp_path = tmp.name

        # Use sanitized display name as source
        stats = engine.ingest_file(tmp_path, source_name=display_name)

        return IngestResponse(
            success=stats["success"],
            documents=1 if stats["success"] else 0,
            chunks_added=stats.get("chunks_added", 0),
            message=stats.get("message"),
        )
    except Exception as exc:
        logger.error("Error in ingest_file: %s", exc)
        raise HTTPException(
            status_code=500, detail="An error occurred ingesting the file"
        )
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.unlink(tmp_path)


@app.delete("/documents")
async def clear_documents(auth: dict = Security(require_auth())):
    """Clear all ingested documents."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    try:
        engine.clear_documents()
        return {"status": "cleared"}
    except Exception as e:
        logger.error("Error in clear_documents: %s", e)
        raise HTTPException(
            status_code=500, detail="An error occurred clearing documents"
        )


@app.get(
    "/documents",
    response_model=DocumentsResponse,
    response_model_exclude_unset=True,
)
async def list_documents(auth: dict = Security(require_auth())):
    """List all ingested documents."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    docs = await asyncio.to_thread(engine.get_all_documents)
    can_check_ownership = bool(
        pack_manager or getattr(engine, "_shared_pack_manager", None)
    )
    mapped = [
        DocumentInfo(
            id=(doc.get("source_display") or doc.get("source_path") or doc["id"]),
            chunk_count=doc.get("chunk_count", doc.get("chunks", 0)),
            **({"doc_id": doc["doc_id"]} if doc.get("doc_id") is not None else {}),
            can_delete=(bool(doc.get("can_delete")) if can_check_ownership else False),
            **({"generation": doc["generation"]} if doc.get("generation") else {}),
        )
        for doc in docs
    ]
    return DocumentsResponse(documents=mapped, total=len(mapped))


def _document_reference_from_request(request: Request, route_id: str) -> str:
    """Validate one raw encoded URI segment, allowing an encoded legacy slash."""
    raw_path = request.scope.get("raw_path")
    prefix = b"/documents/"
    if not isinstance(raw_path, bytes) or not raw_path.startswith(prefix):
        raise HTTPException(status_code=422, detail="Invalid document id")
    raw_segment = raw_path[len(prefix) :]
    if (
        not raw_segment
        or b"/" in raw_segment
        or re.search(br"%(?![0-9A-Fa-f]{2})", raw_segment)
    ):
        raise HTTPException(status_code=422, detail="Invalid document id")
    try:
        reference = unquote_to_bytes(raw_segment).decode("utf-8")
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=422, detail="Invalid document id") from None
    if (
        not reference
        or len(reference) > 2048
        or reference != route_id
        or any(ord(char) < 32 or ord(char) == 127 for char in reference)
    ):
        raise HTTPException(status_code=422, detail="Invalid document id")
    return reference


def _document_generation_from_request(request: Request) -> str:
    """Require exactly one canonical lowercase UUID v4 query token."""
    values = request.query_params.getlist("generation")
    if not values:
        raise HTTPException(status_code=428, detail="Document generation is required")
    if len(values) != 1:
        raise HTTPException(status_code=422, detail="Invalid document generation")
    value = values[0]
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        raise HTTPException(status_code=422, detail="Invalid document generation") from None
    if (
        str(parsed) != value
        or parsed.version != 4
        or parsed.variant != uuid.RFC_4122
    ):
        raise HTTPException(status_code=422, detail="Invalid document generation")
    return value


@app.delete("/documents/{doc_id:path}")
async def delete_document(
    doc_id: str, request: Request, auth: dict = Security(require_auth())
):
    """Delete one exact user document id or unique legacy path."""
    reference = _document_reference_from_request(request, doc_id)
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")
    manager = pack_manager or getattr(engine, "_shared_pack_manager", None)
    if manager is None:
        raise HTTPException(status_code=503, detail="Document ownership is unavailable")
    generation = _document_generation_from_request(request)
    result = await asyncio.to_thread(
        manager.delete_user_document, reference, generation
    )
    if result == "deleted":
        return {"status": "deleted"}
    if result == "missing":
        raise HTTPException(status_code=404, detail="Document not found")
    if result == "stale":
        return JSONResponse(
            status_code=409,
            content={
                "code": "stale_generation",
                "detail": "The selected document generation no longer matches",
            },
        )
    if result in {"protected", "ambiguous"}:
        raise HTTPException(status_code=409, detail="Document cannot be deleted")
    logger.error("Document delete failed at the store boundary")
    raise HTTPException(status_code=500, detail="An error occurred deleting the document")


if HAS_SSE:

    @app.post("/ask/stream")
    async def ask_question_stream(
        request: QuestionRequest, auth: dict = Security(require_auth())
    ):
        """Ask a question with SSE streaming response."""
        refusal = _clinical_refusal(request.question)
        if refusal is not None:
            safety = refusal.safety.model_dump() if refusal.safety else None

            async def refusal_generator():
                yield {
                    "event": "message",
                    "data": json.dumps({"token": SAFETY_REFUSAL_TEXT}),
                }
                yield {
                    "event": "message",
                    "data": json.dumps(
                        {
                            "done": True,
                            "sources": [],
                            "context_length": 0,
                            "inference_time": 0.0,
                            "grounding": GROUNDING_GENERAL,
                            "learn": [],
                            "citations": [],
                            "safety": safety,
                        }
                    ),
                }

            return EventSourceResponse(refusal_generator())

        if not engine:
            raise HTTPException(status_code=503, detail="Engine not initialized")

        pinned_evidence = (
            await asyncio.to_thread(_resolve_pinned_evidence, request)
            if request.pinned_slide is not None
            else None
        )

        if not engine.llm and hasattr(engine, "_ensure_llm"):
            # Same lazy-load attempt as /ask: without it the lazy init inside
            # engine.query() is unreachable and a configured GGUF model could
            # never load via the streaming route. Errors fall through to the
            # 503 below instead of a generic 500.
            try:
                await asyncio.to_thread(engine._ensure_llm)
            except Exception:
                logger.exception("Lazy LLM load failed inside /ask/stream")

        if not engine.llm:
            raise HTTPException(
                status_code=503,
                detail=getattr(engine, "llm_init_error", None)
                or "No LLM backend available",
            )

        async def event_generator():
            queue: asyncio.Queue = asyncio.Queue()
            cancellation_event = threading.Event()
            # True while the generator is still able to yield. Once the client
            # disconnects (GeneratorExit/CancelledError) no further yield is
            # attempted, including from the QueryCancelled arm below.
            stream_open = True
            sources: List[str] = []
            context_length = 0
            inference_time = 0.0
            loop = asyncio.get_running_loop()

            def stream_callback(token: str):
                # Called from the worker thread — bridge the token into the
                # loop's queue. A loop already closed during shutdown must not
                # raise inside the engine thread.
                try:
                    loop.call_soon_threadsafe(queue.put_nowait, {"token": token})
                except RuntimeError:
                    pass

            # Issue #51: schedule the blocking query as a real task (the old
            # code assigned the unawaited asyncio.to_thread coroutine and then
            # called .done()/.result() on it, so the query never ran) and pass
            # a cancellation_event so a client disconnect stops generation.
            query_options = {
                "n_results": request.n_results,
                "stream_callback": stream_callback,
                "conversation_history": _strip_refused_history(request.history),
                "cancellation_event": cancellation_event,
            }
            if pinned_evidence is not None:
                query_options["pinned_evidence"] = pinned_evidence
            query_task = asyncio.create_task(
                asyncio.to_thread(engine.query, request.question, **query_options)
            )

            try:
                while True:
                    queue_get_task = asyncio.create_task(queue.get())
                    done_set, _ = await asyncio.wait(
                        {queue_get_task, query_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if queue_get_task in done_set:
                        msg = queue_get_task.result()
                        yield {"event": "message", "data": json.dumps(msg)}
                        if query_task.done():
                            break  # last token raced the finish; terminal below
                        continue
                    # Query finished before the next token arrived.
                    queue_get_task.cancel()
                    break

                # Drain tokens queued before the finish (call_soon_threadsafe
                # callbacks scheduled before task completion run before this
                # coroutine resumes, so nothing is lost).
                while not queue.empty():
                    msg = queue.get_nowait()
                    yield {"event": "message", "data": json.dumps(msg)}

                result = query_task.result()  # Raises if query failed/cancelled
                sources = result.sources
                context_length = result.context_length
                inference_time = result.inference_time
                learn = _learn_for(result)
                # C5 (issue #72): every terminal done payload carries the
                # grounded/general provenance value (contract enum on
                # DoneEvent), resolved uniformly for real and stub engines.
                grounding = grounding_for_result(result)
                # C4 (issue #71): pack-attributed citations ride the terminal
                # event; additive key, existing consumers unaffected.
                citations = [c.model_dump() for c in _citations_for(result)]

                if cancellation_event.is_set() or result.answer == CANCELLED_ANSWER:
                    # rag_engine swallows QueryCancelled and returns a sentinel
                    # result (answer == CANCELLED_ANSWER) instead of re-raising,
                    # so detect a cancelled query from the result itself (the
                    # event check covers engines that only signal via
                    # cancellation_event) and surface it to the renderer via
                    # the cancelled-done payload (which still carries
                    # sources/context_length per the done-detection contract).
                    if stream_open:
                        yield {
                            "event": "message",
                            "data": json.dumps(
                                {
                                    "done": True,
                                    "cancelled": True,
                                    "sources": sources,
                                    "context_length": context_length,
                                    "inference_time": inference_time,
                                    "grounding": grounding,
                                    "learn": learn,
                                    "citations": citations,
                                }
                            ),
                        }
                else:
                    yield {
                        "event": "message",
                        "data": json.dumps(
                            {
                                "done": True,
                                "sources": sources,
                                "context_length": context_length,
                                "inference_time": inference_time,
                                "grounding": grounding,
                                "learn": learn,
                                "citations": citations,
                            }
                        ),
                    }
            except QueryCancelled:
                # Renderer done-detection (streaming.ts) requires sources AND
                # context_length in the terminal payload. No result survived
                # the cancellation, so the provenance value is "general"
                # (nothing qualified — C5, issue #72).
                if stream_open:
                    yield {
                        "event": "message",
                        "data": json.dumps(
                            {
                                "done": True,
                                "cancelled": True,
                                "sources": sources,
                                "context_length": 0,
                                "inference_time": 0.0,
                                "grounding": GROUNDING_GENERAL,
                            }
                        ),
                    }
            except Exception as e:
                logger.error("Error in ask_question_stream: %s", e)
                if stream_open:
                    yield {
                        "event": "error",
                        "data": json.dumps(
                            {"error": "An error occurred processing your question"}
                        ),
                    }
            finally:
                stream_open = False
                if not query_task.done():
                    # Client went away mid-generation: stop the engine and reap
                    # the abandoned task so its exception is always retrieved.
                    cancellation_event.set()
                    query_task.cancel()

                    def _reap_abandoned(task: "asyncio.Task"):
                        with contextlib.suppress(BaseException):
                            task.result()

                    query_task.add_done_callback(_reap_abandoned)
                else:
                    with contextlib.suppress(BaseException):
                        query_task.result()

        return EventSourceResponse(event_generator())


@app.post("/ingest/batch", response_model=BatchIngestResponse)
async def ingest_batch(
    files: List[UploadFile] = File(...), auth: dict = Security(require_auth())
):
    """Ingest multiple files in a single request (max 20 files)."""
    if not engine:
        raise HTTPException(status_code=503, detail="Engine not initialized")

    MAX_BATCH_FILES = 20
    MAX_FILE_SIZE = 50 * 1024 * 1024  # 50MB

    if len(files) > MAX_BATCH_FILES:
        raise HTTPException(
            status_code=400,
            detail=f"Too many files. Maximum is {MAX_BATCH_FILES} per request.",
        )

    results = []
    successful = 0
    failed = 0

    import tempfile

    for file in files:
        if not file.filename:
            results.append(
                BatchFileResult(
                    filename="unknown",
                    success=False,
                    error="Filename is required",
                )
            )
            failed += 1
            continue

        # Check file size
        file_content = await file.read()
        file_size = len(file_content)

        if file_size > MAX_FILE_SIZE:
            results.append(
                BatchFileResult(
                    filename=file.filename,
                    success=False,
                    error="File too large. Maximum size is 50MB.",
                )
            )
            failed += 1
            continue

        # Sanitize filename
        try:
            safe_filename, display_name = sanitize_filename(file.filename)
        except ValueError:
            results.append(
                BatchFileResult(
                    filename=file.filename,
                    success=False,
                    error="Invalid filename",
                )
            )
            failed += 1
            continue

        ext = Path(safe_filename).suffix.lower()
        if ext not in {
            ".pdf",
            ".docx",
            ".doc",
            ".pptx",
            ".ppt",
            ".txt",
            ".md",
            ".xlsx",
        }:
            results.append(
                BatchFileResult(
                    filename=file.filename,
                    success=False,
                    error=f"Unsupported file type: {ext}",
                )
            )
            failed += 1
            continue

        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tmp:
                tmp.write(file_content)
                tmp_path = tmp.name

            stats = engine.ingest_file(tmp_path, source_name=display_name)

            if stats["success"]:
                successful += 1
                results.append(
                    BatchFileResult(
                        filename=file.filename,
                        success=True,
                        chunks_added=stats.get("chunks_added", 0),
                    )
                )
            else:
                failed += 1
                results.append(
                    BatchFileResult(
                        filename=file.filename,
                        success=False,
                        error=stats.get("message", "Unknown error"),
                    )
                )
        except Exception as e:
            logger.error("Error in ingest_batch for file %s: %s", file.filename, e)
            failed += 1
            results.append(
                BatchFileResult(
                    filename=file.filename,
                    success=False,
                    error="An error occurred ingesting the file",
                )
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    return BatchIngestResponse(
        total_files=len(files),
        successful=successful,
        failed=failed,
        results=results,
    )


@app.get("/settings", response_model=SettingsResponse)
async def get_settings_endpoint(auth: dict = Security(require_auth())):
    """Get current RAG settings (excludes sensitive values)."""
    s = get_settings()
    return SettingsResponse(
        chunk_size=s.rag_chunk_size,
        chunk_overlap=s.rag_chunk_overlap,
        n_results=s.rag_n_results,
        min_similarity=s.rag_min_similarity,
        temperature=s.rag_temperature,
        max_tokens=s.rag_max_tokens,
        hybrid_search=s.rag_hybrid_search,
        reranking_enabled=s.rag_reranking_enabled,
        context_truncation=s.rag_context_truncation,
        retrieval_window=s.rag_retrieval_window,
        initial_retrieval_top_k=s.rag_initial_retrieval_top_k,
        rerank_top_k=s.rag_rerank_top_k,
        packs_recency_half_life_months=s.rag_packs_recency_half_life_months,
        packs_recency_floor_months=s.rag_packs_recency_floor_months,
        packs_recency_floor=s.rag_packs_recency_floor,
    )


@app.put("/settings", response_model=SettingsResponse)
async def update_settings(
    request: SettingsUpdateRequest, auth: dict = Security(require_auth())
):
    """Update RAG settings."""
    s = get_settings()

    # Update only provided fields
    if request.rag_chunk_size is not None:
        s.rag_chunk_size = request.rag_chunk_size
    if request.rag_chunk_overlap is not None:
        s.rag_chunk_overlap = request.rag_chunk_overlap
    if request.rag_n_results is not None:
        s.rag_n_results = request.rag_n_results
    if request.rag_min_similarity is not None:
        s.rag_min_similarity = request.rag_min_similarity
    if request.rag_temperature is not None:
        s.rag_temperature = request.rag_temperature
    if request.rag_max_tokens is not None:
        s.rag_max_tokens = request.rag_max_tokens
    if request.rag_hybrid_search is not None:
        s.rag_hybrid_search = request.rag_hybrid_search
    if request.rag_reranking_enabled is not None:
        s.rag_reranking_enabled = request.rag_reranking_enabled
    if request.rag_context_truncation is not None:
        s.rag_context_truncation = request.rag_context_truncation
    if request.rag_retrieval_window is not None:
        s.rag_retrieval_window = request.rag_retrieval_window
    if request.rag_initial_retrieval_top_k is not None:
        s.rag_initial_retrieval_top_k = request.rag_initial_retrieval_top_k
    if request.rag_rerank_top_k is not None:
        s.rag_rerank_top_k = request.rag_rerank_top_k
    if request.rag_packs_recency_half_life_months is not None:
        s.rag_packs_recency_half_life_months = (
            request.rag_packs_recency_half_life_months
        )
    if request.rag_packs_recency_floor_months is not None:
        s.rag_packs_recency_floor_months = request.rag_packs_recency_floor_months
    if request.rag_packs_recency_floor is not None:
        s.rag_packs_recency_floor = request.rag_packs_recency_floor

    # Cross-field validation
    if s.rag_chunk_overlap >= s.rag_chunk_size:
        raise HTTPException(
            status_code=400,
            detail="rag_chunk_overlap must be less than rag_chunk_size",
        )

    return SettingsResponse(
        chunk_size=s.rag_chunk_size,
        chunk_overlap=s.rag_chunk_overlap,
        n_results=s.rag_n_results,
        min_similarity=s.rag_min_similarity,
        temperature=s.rag_temperature,
        max_tokens=s.rag_max_tokens,
        hybrid_search=s.rag_hybrid_search,
        reranking_enabled=s.rag_reranking_enabled,
        context_truncation=s.rag_context_truncation,
        retrieval_window=s.rag_retrieval_window,
        initial_retrieval_top_k=s.rag_initial_retrieval_top_k,
        rerank_top_k=s.rag_rerank_top_k,
        packs_recency_half_life_months=s.rag_packs_recency_half_life_months,
        packs_recency_floor_months=s.rag_packs_recency_floor_months,
        packs_recency_floor=s.rag_packs_recency_floor,
    )


def _resolve_web_archive_dir() -> Optional[Path]:
    """Locate the packaged HTML5 web archive (web_ui/dist), if present.

    Resolution order: WEB_UI_DIST env var → PyInstaller bundle (sys._MEIPASS) →
    repo-local web_ui/dist. Returns None if no built archive is available.
    """
    candidates = []
    env_dir = os.environ.get("WEB_UI_DIST")
    if env_dir:
        candidates.append(Path(env_dir))
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "web_ui_dist")
    candidates.append(Path(__file__).resolve().parent / "web_ui" / "dist")

    for c in candidates:
        if c and (c / "index.html").is_file():
            return c
    return None


# Serve the self-contained HTML5 archive (with its packaged models) at the root,
# AFTER all API routes so /ask, /auth, etc. take precedence. The COOP/COEP
# middleware above applies to these responses too, enabling wllama's WASM threads.
_web_archive_dir = _resolve_web_archive_dir()
if _web_archive_dir is not None:
    from fastapi.staticfiles import StaticFiles

    app.mount("/", StaticFiles(directory=str(_web_archive_dir), html=True), name="web")
    logger.info("Serving HTML5 web archive from %s", _web_archive_dir)
else:
    logger.info("No web_ui/dist archive found; serving API only.")


def main():
    """Run the API server."""
    import uvicorn

    # Issue #51: default to loopback — with auth disabled by default (auth.py)
    # an all-interfaces bind would expose an unauthenticated document API to
    # the LAN. Binding out requires an explicit API_HOST=0.0.0.0 opt-in.
    host = os.environ.get("API_HOST", "127.0.0.1")
    port = int(os.environ.get("API_PORT", "8080"))

    print(f"Starting server on {host}:{port}")
    uvicorn.run(app, host=host, port=port)


if __name__ == "__main__":
    main()
