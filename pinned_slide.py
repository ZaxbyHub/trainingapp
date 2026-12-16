"""Resolve a renderer pin to active, installed pack evidence only."""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from document_processor import DocumentChunk
from pack_manager import _registry_lock


_SLIDE_DOC = re.compile(r"(?:^|/)slide-[0-9]+-([A-Za-z0-9_.:-]+)\.json$")
_MAX_PACK_INDEX_BYTES = 512 * 1024 * 1024
_MAX_PACK_MANIFEST_BYTES = 1024 * 1024
_MAX_LEGACY_PACK_MANIFEST_BYTES = 64 * 1024 * 1024
_LEGACY_MANIFEST_READ_CHUNK_BYTES = 64 * 1024


class PinnedSlideUnavailable(Exception):
    """The requested pin could not be proven against active pack evidence."""


class _LegacyManifestLimitExceeded(PinnedSlideUnavailable):
    """The bounded reader refused an oversized pre-registry manifest."""


def _copy_with_pack_claim(
    chunk: DocumentChunk, row: Dict[str, Any], source: str
) -> DocumentChunk:
    attributed = replace(
        chunk,
        source=source,
        # The stored path describes whichever pack wrote this shared chunk
        # most recently. Learn attribution should use the active claimant's
        # display source when no authoritative filesystem path is available.
        source_path=None,
        pack_id=row.get("pack_id"),
        pack_version=row.get("version"),
        pack_published_at=row.get("published_at"),
    )
    # Some store adapters attach the stable chunk id as a runtime attribute.
    chunk_id = getattr(chunk, "chunk_id", None)
    if chunk_id is not None:
        attributed.chunk_id = chunk_id
    return attributed


def _read_legacy_manifest(manifest_path: Path) -> Any:
    """Read an older registry's manifest with bounded whitespace tolerance.

    Older installed rows do not cache the validated index path. Strip JSON
    whitespace as the file streams so padded manifests stay compatible without
    retaining the padding in memory. The compact JSON still uses the historical
    one-MiB parse ceiling, and the raw stream has its own finite ceiling.
    """
    compact = bytearray()
    raw_bytes = 0
    in_string = False
    escaped = False
    with manifest_path.open("rb") as stream:
        while True:
            block = stream.read(_LEGACY_MANIFEST_READ_CHUNK_BYTES)
            if not block:
                break
            raw_bytes += len(block)
            if raw_bytes > _MAX_LEGACY_PACK_MANIFEST_BYTES:
                raise _LegacyManifestLimitExceeded(
                    "raw manifest exceeds legacy read limit"
                )
            for byte in block:
                if in_string:
                    compact.append(byte)
                    if escaped:
                        escaped = False
                    elif byte == 0x5C:  # backslash
                        escaped = True
                    elif byte == 0x22:  # quote
                        in_string = False
                elif byte == 0x22:  # quote
                    compact.append(byte)
                    in_string = True
                elif byte not in (0x20, 0x09, 0x0A, 0x0D):
                    compact.append(byte)
                if len(compact) > _MAX_PACK_MANIFEST_BYTES:
                    raise _LegacyManifestLimitExceeded(
                        "compact manifest exceeds parse limit"
                    )
    return json.loads(compact)


def _declared_link_index_path(row: Dict[str, Any]) -> Optional[Path]:
    """Resolve a declared link index, or return None for legacy/no-index packs."""
    install_path = row.get("install_path")
    if not isinstance(install_path, str) or not install_path:
        raise PinnedSlideUnavailable("active document pack manifest is unavailable")
    root = Path(install_path)
    manifest_path = root / "pack.json"
    try:
        if "declared_index_path" in row:
            declared_index_path = row["declared_index_path"]
            if declared_index_path is None:
                return None
            if not isinstance(declared_index_path, str):
                raise PinnedSlideUnavailable(
                    "active document link metadata is unavailable"
                )
        else:
            if manifest_path.is_symlink() or not manifest_path.is_file():
                raise PinnedSlideUnavailable(
                    "active document pack manifest is unavailable"
                )
            manifest = _read_legacy_manifest(manifest_path)
            if not isinstance(manifest, dict):
                raise PinnedSlideUnavailable(
                    "active document pack manifest is unavailable"
                )
            if "index" not in manifest:
                return None
            index = manifest["index"]
            if not isinstance(index, dict) or not isinstance(index.get("path"), str):
                raise PinnedSlideUnavailable(
                    "active document link metadata is unavailable"
                )
            declared_index_path = index["path"]
    except _LegacyManifestLimitExceeded as error:
        raise _LegacyManifestLimitExceeded(
            "legacy pack manifest exceeds link lookup limits; reinstall the pack "
            "to refresh its registry metadata"
        ) from error
    except (OSError, UnicodeError, ValueError, RecursionError) as error:
        raise PinnedSlideUnavailable(
            "active document pack manifest is unavailable"
        ) from error
    from pack_extract import PackExtractError, safe_entry_name

    try:
        relative_path = safe_entry_name(declared_index_path)
        resolved_root = root.resolve()
        index_path = root.joinpath(*relative_path.split("/"))
        resolved_index_path = index_path.resolve()
        resolved_index_path.relative_to(resolved_root)
        current_path = root
        for part in relative_path.split("/"):
            current_path = current_path / part
            if current_path.is_symlink():
                raise PinnedSlideUnavailable(
                    "active document link metadata is unavailable"
                )
    except (PackExtractError, OSError, ValueError) as error:
        raise PinnedSlideUnavailable("active document link metadata is unavailable") from error
    return index_path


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
    # The active registry row proves this content-hash document is claimed by
    # the selected pack. The store's chunk metadata can name a different
    # claimant because the last installed shared copy wrote those fields.
    slide_chunks = [
        _copy_with_pack_claim(
            chunk, slide_row, f"{slide_row['pack_id']}/{slide_path}"
        )
        for chunk in slide_chunks
        if getattr(chunk, "doc_id", None) == slide_doc_id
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
        try:
            declared_index_path = _declared_link_index_path(row)
        except _LegacyManifestLimitExceeded:
            if pack_id is None:
                raise
            # The explicit training pack proves the slide, but this legacy
            # pack prevents a complete ranking of the linked SOP evidence.
            return slide_chunks
        index_path = declared_index_path or Path(row["install_path"]) / "index.sqlite"
        if index_path.is_symlink():
            raise PinnedSlideUnavailable("active document link metadata is unavailable")
        if not index_path.exists():
            if declared_index_path is not None:
                raise PinnedSlideUnavailable("active document link metadata is unavailable")
            continue
        if not index_path.is_file() or index_path.stat().st_size > _MAX_PACK_INDEX_BYTES:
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
        ):
            raise PinnedSlideUnavailable("linked SOP chunks are unavailable")
        linked_chunks.append(
            _copy_with_pack_claim(chunk, row, f"{row['pack_id']}/{doc_path}")
        )
    return slide_chunks + linked_chunks
