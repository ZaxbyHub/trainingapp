"""Resolve a renderer pin to active, installed pack evidence only."""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from document_processor import DocumentChunk
from pack_manager import _registry_lock


_SLIDE_DOC = re.compile(r"(?:^|/)slide-[0-9]+-([A-Za-z0-9_.:-]+)\.json$")
_MAX_PACK_INDEX_BYTES = 512 * 1024 * 1024


class PinnedSlideUnavailable(Exception):
    """The requested pin could not be proven against active pack evidence."""


def resolve_pinned_slide(
    pack_manager: Any, slide_id: str, pack_id: Optional[str] = None
) -> List[DocumentChunk]:
    """Return bounded slide plus linked SOP chunks under registry→store locks."""
    with _registry_lock:
        rows = pack_manager._rows()
        return _resolve_pinned_slide_locked(pack_manager, rows, slide_id, pack_id)


def _resolve_pinned_slide_locked(
    pack_manager: Any,
    rows: Sequence[Dict[str, Any]],
    slide_id: str,
    pack_id: Optional[str],
) -> List[DocumentChunk]:
    matches: List[Tuple[Dict[str, Any], str, Dict[str, Any]]] = []
    for row in rows:
        if not row.get("active") or row.get("source_class") != "training":
            continue
        for rel_path, info in (row.get("docs") or {}).items():
            if not isinstance(info, dict):
                continue
            path_match = _SLIDE_DOC.search(rel_path)
            if path_match is not None and path_match.group(1) == slide_id:
                matches.append((row, rel_path, info))

    candidates = [
        candidate
        for candidate in matches
        if pack_id is None or candidate[0].get("pack_id") == pack_id
    ]
    if len(candidates) != 1:
        raise PinnedSlideUnavailable("pin does not identify one active slide")

    slide_row, slide_path, slide_info = candidates[0]
    slide_doc_id = slide_info.get("doc_id")
    if not isinstance(slide_doc_id, str) or not slide_doc_id:
        raise PinnedSlideUnavailable("slide document identity is unavailable")
    slide_chunks = pack_manager.store.get_chunks_by_doc_id(slide_doc_id)
    slide_chunks = [
        chunk
        for chunk in slide_chunks
        if chunk.pack_id == slide_row.get("pack_id")
        and chunk.pack_version == slide_row.get("version")
        and chunk.source == f"{slide_row['pack_id']}/{slide_path}"
    ][:2]
    if not slide_chunks:
        raise PinnedSlideUnavailable("active slide chunks are unavailable")

    # The link table has only slide_id, not the owning training pack version.
    # Like the desktop resolver, do not attribute SOP rows when the slide id
    # is duplicated across active packs, even if pack_id disambiguated the pin.
    if len(matches) != 1:
        return slide_chunks

    active_doc_rows = [
        row
        for row in rows
        if row.get("active") and row.get("source_class") != "training"
    ]
    if not active_doc_rows:
        return slide_chunks

    link_rows: List[Tuple[float, int, str, Dict[str, Any]]] = []
    for row in active_doc_rows:
        index_path = Path(row.get("install_path", "")) / "index.sqlite"
        if (
            not index_path.is_file()
            or index_path.is_symlink()
            or index_path.stat().st_size > _MAX_PACK_INDEX_BYTES
        ):
            raise PinnedSlideUnavailable("active document link metadata is unavailable")
        uri = index_path.resolve().as_uri() + "?mode=ro"
        try:
            with sqlite3.connect(uri, uri=True, timeout=1.0) as connection:
                connection.execute("PRAGMA query_only = ON")
                has_links = connection.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'links'"
                ).fetchone()
                if has_links is None:
                    raise PinnedSlideUnavailable("active document link table is unavailable")
                found = connection.execute(
                    "SELECT chunk_id, score, rank FROM links "
                    "WHERE slide_id = ? AND pack_id = ? "
                    "ORDER BY score DESC, rank ASC, chunk_id ASC LIMIT 4",
                    (slide_id, row.get("pack_id")),
                ).fetchall()
        except (sqlite3.Error, OSError, ValueError) as error:
            raise PinnedSlideUnavailable("active document link metadata is unavailable") from error

        doc_ids_by_chunk = {
            info.get("doc_id"): rel_path
            for rel_path, info in (row.get("docs") or {}).items()
            if isinstance(info, dict) and isinstance(info.get("doc_id"), str)
        }
        for chunk_id, score, rank in found:
            if not isinstance(chunk_id, str) or not chunk_id:
                raise PinnedSlideUnavailable("linked chunk identity is unavailable")
            link_rows.append(
                (
                    float(score),
                    int(rank),
                    chunk_id,
                    {"row": row, "doc_ids_by_chunk": doc_ids_by_chunk},
                )
            )

    link_rows.sort(key=lambda item: (-item[0], item[1], item[2]))
    selected = link_rows[:3]
    if not selected:
        return slide_chunks
    stored_by_id = {
        chunk.chunk_id: chunk
        for chunk in pack_manager.store.get_chunks_by_chunk_ids(
            [item[2] for item in selected]
        )
    }
    linked_chunks: List[DocumentChunk] = []
    for _score, _rank, chunk_id, owner in selected:
        chunk = stored_by_id.get(chunk_id)
        row = owner["row"]
        doc_path = owner["doc_ids_by_chunk"].get(getattr(chunk, "doc_id", None))
        if (
            chunk is None
            or doc_path is None
            or chunk.pack_id != row.get("pack_id")
            or chunk.pack_version != row.get("version")
            or chunk.source != f"{row['pack_id']}/{doc_path}"
        ):
            raise PinnedSlideUnavailable("linked SOP chunks are unavailable")
        linked_chunks.append(chunk)
    return slide_chunks + linked_chunks
