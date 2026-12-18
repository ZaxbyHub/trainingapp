"""Shared extraction-safety and install-gate core for Knowledge Packs (C8, #75).

Every Python pack-install path funnels through this module: the zip-upload
extractor in api_server.py, the install-time compatibility/signature gates in
pack_manager.py, and (via contracts/validate_pack.py) the C1 validator blocks
it reuses. The Node twin lives at desktop/main/backend/packs/pack-extract.ts
and packtool/build/pack-json.ts; behavior parity is pinned by the trace checks
and contracts/tests/test_pack_parity.py.

Guard matrix for zip extraction (G1-G6, mirrored by the Node twin):
  G1 manifest presence at the archive root,
  G2 per-entry path safety + resolved containment BEFORE any byte is written,
  G3 symlink-attribute entries refused,
  G4 declared uncompressed-size pre-filter,
  G5 declared compression-ratio pre-filter,
  G6 streaming copy with a running written-bytes cap (unspoofable backstop).

Import note: this module imports PackManagerError from pack_manager so that
extraction refusals share the route's 409 error mapping; pack_manager imports
this module lazily inside install() to keep the import graph acyclic.
"""

from __future__ import annotations

import base64
import binascii
import io
import json
import os
import re
import shutil
import tempfile
import zipfile
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from pack_manager import PackManagerError

SQLITE_VEC_PIN = "0.1.9"
STORE_SCHEMA_VERSION = 3
DEFAULT_MAX_UNCOMPRESSED_BYTES = 2147483648
DEFAULT_MAX_ENTRIES = 5000
DEFAULT_MAX_COMPRESSION_RATIO = 100.0
MAX_PACK_ZIP_UPLOAD_BYTES = 512 * 1024 * 1024
_RATIO_FLOOR_BYTES = 16 * 1024 * 1024

#: Deepest manifest container nesting this module will process. Every consumer
#: of a parsed manifest recurses — the float guard here, the canonical dump, the
#: schema validator and the semantic checks in `pack_manager` — so the bound has
#: to sit BELOW the recursion limit with room for the call stack above it.
#:
#: It cannot be left to CPython's own limit, because that is not portable: on
#: 3.11 `json.loads` itself raises `RecursionError` past roughly 1000 levels,
#: while on 3.12 its C scanner parses far deeper and the overflow lands in the
#: first pure-python traversal instead (measured: 3.12 parses 1400 levels fine
#: and then dies in `_refuse_non_integer_numbers`). An explicit bound makes the
#: refusal land in the same place on every supported interpreter.
MAX_MANIFEST_NESTING = 200


def manifest_nesting_depth(node: Any) -> int:
    """Deepest container nesting level in `node`, measured ITERATIVELY.

    Iterative on purpose: a recursive walker here would be the very thing that
    overflows the stack on the input we are trying to reject.
    """
    deepest = 0
    stack = [(node, 1)]
    while stack:
        current, depth = stack.pop()
        if isinstance(current, dict):
            if depth > deepest:
                deepest = depth
            for value in current.values():
                stack.append((value, depth + 1))
        elif isinstance(current, list):
            if depth > deepest:
                deepest = depth
            for value in current:
                stack.append((value, depth + 1))
    return deepest


_DRIVE_PREFIX = re.compile(r"^[A-Za-z]:")


class PackExtractError(PackManagerError):
    """A pack archive or manifest failed a C8 hardening gate."""


@dataclass(frozen=True)
class TrustedKey:
    key_id: str
    public_key: str  # base64 DER SubjectPublicKeyInfo


@dataclass(frozen=True)
class PackSecurityLimits:
    max_uncompressed_bytes: int = DEFAULT_MAX_UNCOMPRESSED_BYTES
    max_entries: int = DEFAULT_MAX_ENTRIES
    max_compression_ratio: float = DEFAULT_MAX_COMPRESSION_RATIO
    require_signature: bool = False
    trusted_keys: Tuple[TrustedKey, ...] = field(default_factory=tuple)


def duplicate_trusted_key_id(trusted_keys: Iterable[TrustedKey]) -> Optional[str]:
    """The first key_id that appears more than once, or None when all are unique.

    A duplicated key_id makes the trusted keyset ambiguous: the config says the
    key_id selects the signing key, and two entries answering to one id cannot
    both be intended. It is a CONFIGURATION error, refused wherever it is
    detected, rather than something a gate resolves by picking a winner.

    This is what removes the long-standing TS-vs-python disagreement at the
    signature gate (issue #225). The TS twins took first-match and python looped
    every matching key, so a retired key reusing a key_id was a false-accept on
    one side and a false-reject on the other. Refusing the duplicate at load and
    again at the gate makes the ambiguous case unreachable, so the two directions
    never have to agree about it.

    Mirrored verbatim by `duplicateTrustedKeyId` in
    `packtool/build/pack-json.ts`, `desktop/main/backend/packs/pack-extract.ts`
    and `web_ui/src/lib/packs/pack-verify.ts`.
    """
    seen: Set[str] = set()
    for key in trusted_keys:
        if key.key_id in seen:
            return key.key_id
        seen.add(key.key_id)
    return None


def limits_from_settings() -> PackSecurityLimits:
    """Build the active limits from the RAG_PACKS_SECURITY_* settings."""
    from config import get_settings

    settings = get_settings()
    raw_keys = getattr(settings, "rag_packs_security_trusted_keys", "[]") or "[]"
    try:
        parsed = json.loads(raw_keys)
    except json.JSONDecodeError as error:
        raise PackExtractError(
            f"RAG_PACKS_SECURITY_TRUSTED_KEYS is not valid JSON: {error}"
        ) from error
    if not isinstance(parsed, list):
        raise PackExtractError("RAG_PACKS_SECURITY_TRUSTED_KEYS must be a JSON array")
    keys: List[TrustedKey] = []
    for entry in parsed:
        if (
            not isinstance(entry, dict)
            or not entry.get("key_id")
            or not entry.get("public_key")
        ):
            raise PackExtractError(
                "RAG_PACKS_SECURITY_TRUSTED_KEYS entries need key_id and public_key"
            )
        keys.append(
            TrustedKey(key_id=str(entry["key_id"]), public_key=str(entry["public_key"]))
        )
    duplicate = duplicate_trusted_key_id(keys)
    if duplicate is not None:
        # Refused at CONFIG LOAD, before any pack is offered, so a bad keyset
        # cannot sit latent until the first signed pack arrives (issue #225).
        raise PackExtractError(
            "RAG_PACKS_SECURITY_TRUSTED_KEYS has more than one entry with "
            f"key_id {duplicate!r}; a duplicated key_id is ambiguous and is refused"
        )
    return PackSecurityLimits(
        max_uncompressed_bytes=int(
            getattr(
                settings,
                "rag_packs_security_max_uncompressed_bytes",
                DEFAULT_MAX_UNCOMPRESSED_BYTES,
            )
        ),
        max_entries=int(
            getattr(settings, "rag_packs_security_max_entries", DEFAULT_MAX_ENTRIES)
        ),
        max_compression_ratio=float(
            getattr(
                settings,
                "rag_packs_security_max_compression_ratio",
                DEFAULT_MAX_COMPRESSION_RATIO,
            )
        ),
        require_signature=bool(
            getattr(settings, "rag_packs_security_require_signature", False)
        ),
        trusted_keys=tuple(keys),
    )


def safe_entry_name(name: str) -> str:
    """Validate a zip entry name's shape and return it unchanged.

    Refuses empty names, backslashes, leading slashes, drive-relative and
    drive-absolute forms (the `E:..` class that bypasses element checks and
    resets ntpath.join anchors), `..`/`.` elements, and NUL/control bytes.
    """
    if not name:
        raise PackExtractError("unsafe archive entry path (empty)")
    if "\\" in name:
        raise PackExtractError(f"unsafe archive entry path {name}")
    if name.startswith("/"):
        raise PackExtractError(f"unsafe archive entry path {name}")
    if _DRIVE_PREFIX.match(name):
        raise PackExtractError(f"unsafe archive entry path {name}")
    for segment in name.split("/"):
        if segment in ("..", "."):
            raise PackExtractError(f"unsafe archive entry path {name}")
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in name):
        raise PackExtractError(f"unsafe archive entry path {name}")
    return name


def ensure_contained(root: str, *parts: str) -> str:
    """Resolve root + parts and prove containment BEFORE anything is written.

    Trailing-separator-safe, case-normalized prefix comparison of the fully
    resolved target against the resolved extraction root — the invariant the
    token-shape checks alone cannot give (root cause RC1/RC2).
    """
    target = os.path.normpath(os.path.join(root, *parts))
    root_norm = os.path.normpath(root)
    target_case = os.path.normcase(target)
    root_case = os.path.normcase(root_norm)
    if target_case != root_case and not target_case.startswith(root_case + os.sep):
        raise PackExtractError(
            f"archive entry resolves outside the extraction root (refused): {parts!r}"
        )
    return target


def _is_symlink_entry(info: zipfile.ZipInfo) -> bool:
    return ((info.external_attr >> 16) & 0o170000) == 0o120000


def safe_extract_pack_zip(
    content: Any, filename: str, limits: PackSecurityLimits
) -> str:
    """Extract a bytes payload or seekable upload spool under the G1-G6 gates.

    File objects are passed directly to ZipFile so a multipart upload stays
    spooled instead of being copied into one large in-memory bytes object.
    Returns the temp dir; the caller removes it.
    """
    if not filename.lower().endswith(".zip"):
        raise PackExtractError(f"{filename}: pack install accepts .zip archives only")
    archive_source = content
    if isinstance(content, bytes):
        wire_size = len(content)
        archive_source = io.BytesIO(content)
    else:
        try:
            if not content.seekable():
                raise PackExtractError(f"{filename}: uploaded archive is not seekable")
            content.seek(0, os.SEEK_END)
            wire_size = content.tell()
            content.seek(0)
        except (AttributeError, OSError, ValueError) as error:
            raise PackExtractError(f"{filename}: uploaded archive is unreadable") from error
    if wire_size > MAX_PACK_ZIP_UPLOAD_BYTES:
        raise PackExtractError(
            f"{filename}: archive exceeds the {MAX_PACK_ZIP_UPLOAD_BYTES} byte upload cap"
        )
    try:
        archive = zipfile.ZipFile(archive_source)
    except zipfile.BadZipFile as error:
        raise PackExtractError(
            f"{filename}: not a readable zip archive: {error}"
        ) from error

    names = archive.namelist()
    if len(names) > limits.max_entries:
        raise PackExtractError(
            f"{filename}: archive has {len(names)} entries, over the "
            f"{limits.max_entries} entry cap"
        )

    # Safest-first ordering: validate every entry path (G2/G3) before the
    # manifest-presence check (G1), so a hostile archive is refused on its
    # path shape regardless of what else it carries. Duplicate entry names
    # are refused: extraction is last-write-wins, so a benign first entry
    # must not be allowed to mask a hostile duplicate.
    seen_names = set()
    for info in archive.infolist():
        try:
            safe_entry_name(info.filename)
        except PackExtractError as error:
            raise PackExtractError(f"{filename}: {error}") from error
        if info.filename in seen_names:
            raise PackExtractError(
                f"{filename}: duplicate archive entry {info.filename} is not allowed"
            )
        seen_names.add(info.filename)
        if _is_symlink_entry(info):
            raise PackExtractError(
                f"{filename}: symlink archive entry {info.filename} is not allowed"
            )

    if "pack.json" not in names and "./pack.json" not in names:
        raise PackExtractError(f"{filename}: no pack.json manifest at the archive root")

    # Cheap pre-filters on declared central-directory metadata (G4/G5) —
    # spoofable, so G6's written-bytes cap below stays the real backstop.
    regular = [i for i in archive.infolist() if not i.is_dir()]
    declared_total = sum(i.file_size for i in regular)
    if declared_total > limits.max_uncompressed_bytes:
        raise PackExtractError(
            f"{filename}: archive expands beyond the "
            f"{limits.max_uncompressed_bytes} byte cap"
        )
    declared_compressed = sum(i.compress_size for i in regular)
    if declared_compressed <= 0:
        if declared_total > 0:
            raise PackExtractError(
                f"{filename}: archive declares compressed sizes of zero"
            )
    elif (
        declared_total >= _RATIO_FLOOR_BYTES
        and declared_total / declared_compressed > limits.max_compression_ratio
    ):
        # Ratio is enforced only above an absolute floor: the byte cap bounds
        # small archives absolutely, and legitimate sqlite vector pages
        # compress far beyond 100:1 on tiny indexes.
        raise PackExtractError(
            f"{filename}: archive compression ratio exceeds the "
            f"{limits.max_compression_ratio:g}:1 cap"
        )

    total = 0
    tmp_root = tempfile.mkdtemp(prefix="pack-install-")
    try:
        for info in archive.infolist():
            if info.is_dir():
                continue
            try:
                target = ensure_contained(tmp_root, *info.filename.split("/"))
            except PackExtractError as error:
                raise PackExtractError(f"{filename}: {error}") from error
            parent = os.path.dirname(target)
            if parent:
                ensure_contained(tmp_root, os.path.relpath(parent, tmp_root) or ".")
                os.makedirs(parent, exist_ok=True)
            with archive.open(info) as src, open(target, "wb") as dst:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > limits.max_uncompressed_bytes:
                        raise PackExtractError(
                            f"{filename}: archive expands beyond the "
                            f"{limits.max_uncompressed_bytes} byte cap"
                        )
                    dst.write(chunk)
    except Exception:
        shutil.rmtree(tmp_root, ignore_errors=True)
        archive.close()
        raise
    archive.close()
    return tmp_root


def _parse_manifest_integer(token: str) -> int:
    # Check every lexical token, including values hidden by duplicate keys.
    value = int(token)
    if abs(value) > 9007199254740991:
        raise ValueError(
            "pack signature verification refuses unsafe integer numbers in pack.json"
        )
    return value


def _refuse_manifest_non_integer(token: str) -> float:
    raise ValueError(
        "pack signature verification refuses non-integer numbers in pack.json"
    )


def canonical_manifest_bytes(manifest_bytes: bytes) -> bytes:
    """Canonical signature payload: pack.json with the signature block removed.

    Pinned cross-language contract (mirrored by the Node twin and the frozen
    C7 driver's accepted candidate): raw UTF-8 output (no \\uXXXX escapes),
    object keys recursively sorted at every depth, arrays preserving order,
    compact (",", ":") separators, and a FAIL-CLOSED refusal on any
    non-integer or unsafe integer number (the pack schema permits integers
    within JavaScript's safe range, so other values are not canonicalizable).

    `ensure_ascii=False` is what makes the trailing encode capable of failing on
    a lone surrogate, so the encode is inside the typed-refusal contract too
    (issue #226). `UnicodeEncodeError` is a `ValueError`, so wrapping it here is
    what turns an unhandled 500 on the install route into the documented 409.
    """
    try:
        manifest = json.loads(
            manifest_bytes.decode("utf-8"),
            parse_int=_parse_manifest_integer,
            parse_float=_refuse_manifest_non_integer,
            parse_constant=_refuse_manifest_non_integer,
        )
    except (UnicodeDecodeError, ValueError) as error:
        raise PackExtractError(f"pack.json is not valid UTF-8 JSON: {error}") from error
    except RecursionError as error:
        # A pathologically nested manifest exhausts CPython's json recursion
        # limit; that is a malformed pack, not a server fault, so it belongs in
        # the typed-refusal contract (issue #226).
        raise PackExtractError(
            f"pack.json is nested too deeply to parse: {error}"
        ) from error
    if not isinstance(manifest, dict):
        raise PackExtractError("pack.json must be a JSON object")
    if manifest_nesting_depth(manifest) > MAX_MANIFEST_NESTING:
        # The `except RecursionError` above is NOT sufficient on its own. The
        # recursion limit is not portable across CPython versions: 3.11's C
        # json scanner raises past ~1000 levels, but 3.12's parses far deeper,
        # so the overflow moves into the first pure-python traversal below
        # (observed live on 3.12: json.loads fine at 1400, `_refuse_non_integer
        # _numbers` and the unencodable-string walk both overflowed). An
        # explicit bound makes the refusal deterministic on every supported
        # interpreter instead of depending on where the stack happens to run out.
        raise PackExtractError(
            f"pack.json is nested deeper than the supported {MAX_MANIFEST_NESTING} levels"
        )
    _refuse_non_integer_numbers(manifest)
    if "signature" in manifest:
        manifest = {key: value for key, value in manifest.items() if key != "signature"}
    try:
        return json.dumps(
            manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode("utf-8")
    except UnicodeEncodeError as error:
        raise PackExtractError(
            f"pack.json carries a string that is not encodable as UTF-8: {error}"
        ) from error


def _refuse_non_integer_numbers(node: Any) -> None:
    if isinstance(node, bool):
        return
    if isinstance(node, int) and abs(node) > 9007199254740991:
        raise PackExtractError(
            "pack signature verification refuses unsafe integer numbers in pack.json"
        )
    if isinstance(node, float):
        raise PackExtractError(
            "pack signature verification refuses non-integer numbers in pack.json"
        )
    if isinstance(node, dict):
        for value in node.values():
            _refuse_non_integer_numbers(value)
    elif isinstance(node, list):
        for value in node:
            _refuse_non_integer_numbers(value)


def verify_pack_signature(
    manifest_bytes: bytes, signature: Any, trusted_keys: Tuple[TrustedKey, ...]
) -> None:
    """Verify an ed25519 detached signature over the canonical manifest bytes.

    Every refusal is a `PackExtractError`; nothing escapes as a bare builtin
    exception (issue #226). `signature["value"]` is type-checked before decoding
    for the same reason the Node twin does it
    (`desktop/main/backend/packs/pack-extract.ts:361-363`): `b64decode` raises
    `TypeError` for a non-string, which is outside `(binascii.Error, ValueError)`
    and would otherwise bypass the typed contract entirely.
    """
    duplicate = duplicate_trusted_key_id(trusted_keys)
    if duplicate is not None:
        # Re-checked at the GATE, not only at config load: `trusted_keys` is a
        # parameter, so a caller that built the tuple itself (packtool's twin
        # takes trustedKeys as an option and has no config-load site at all)
        # would otherwise bypass the load-time refusal (issue #225).
        #
        # Deliberately the FIRST check, ahead of the signature block itself and
        # every other gate input: an ambiguous keyset is a configuration fault,
        # not a property of this signature, and reporting it as though the pack
        # were at fault would send the operator hunting in the wrong place. The
        # three TS twins order it identically.
        raise PackExtractError(
            "packs.security.trustedKeys has more than one entry with "
            f"key_id {duplicate!r}; a duplicated key_id is ambiguous and is refused"
        )
    if not isinstance(signature, dict):
        raise PackExtractError("pack signature block is missing or malformed")
    if signature.get("algorithm") != "ed25519":
        raise PackExtractError(
            f"unsupported pack signature algorithm {signature.get('algorithm')!r}"
        )
    key_id = signature.get("key_id")
    matching = [key for key in trusted_keys if key.key_id == key_id]
    if not matching:
        raise PackExtractError(
            f"pack signature key_id {key_id!r} is not in packs.security.trustedKeys"
        )
    value = signature.get("value")
    if not isinstance(value, str) or not value:
        raise PackExtractError("pack signature value is missing or not a string")
    if len(value) > 88:
        raise PackExtractError(
            "pack signature value is not valid base64: value exceeds 88 characters"
        )
    try:
        signature_value = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as error:
        raise PackExtractError(
            f"pack signature value is not valid base64: {error}"
        ) from error
    payload = canonical_manifest_bytes(manifest_bytes)
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    last_error: Exception = InvalidSignature()
    for key in matching:
        try:
            public_key = serialization.load_der_public_key(
                base64.b64decode(key.public_key, validate=True)
            )
            if not isinstance(public_key, Ed25519PublicKey):
                raise PackExtractError(
                    f"trusted key {key.key_id!r} is not an ed25519 public key"
                )
            public_key.verify(signature_value, payload)
            return
        except (InvalidSignature, ValueError, binascii.Error) as error:
            last_error = error
    raise PackExtractError(f"pack signature verification failed: {last_error}")


def check_signature_gate(
    manifest: Dict[str, Any], manifest_bytes: bytes, limits: PackSecurityLimits
) -> None:
    """Opt-in signature enforcement (packs.security.requireSignature)."""
    if not limits.require_signature:
        return
    signature = manifest.get("signature")
    if signature is None:
        raise PackExtractError(
            "pack is unsigned and packs.security.requireSignature is enabled; refusing install"
        )
    verify_pack_signature(manifest_bytes, signature, limits.trusted_keys)


_MODEL_ID_TRIM_CHARS = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def canonical_model_id(model_id: str) -> str:
    """Canonical embedding-model identity: the basename after the last '/',
    case-folded. packtool stamps basenames; the Python default
    'BAAI/bge-small-en-v1.5' and manifests declaring 'bge-small-en-v1.5' then
    agree without weakening the gate."""
    # Match JavaScript trim(), including U+FEFF and excluding Python-only
    # whitespace such as U+0085, before comparing with the TypeScript twins.
    return model_id.rsplit("/", 1)[-1].strip(_MODEL_ID_TRIM_CHARS).lower()


def model_id_matches(declared: str, current: str) -> bool:
    declared_canonical = canonical_model_id(declared)
    current_canonical = canonical_model_id(current)
    return bool(declared_canonical) and declared_canonical == current_canonical


def check_pack_compat(
    manifest: Dict[str, Any],
    current_model_id: str,
    schema_version: int = STORE_SCHEMA_VERSION,
    vec_version: str = SQLITE_VEC_PIN,
) -> None:
    """Embedding/schema compatibility gates (fail-closed, before any insert)."""
    embedding = manifest.get("embedding") or {}
    declared = str(embedding.get("model_id", ""))
    if not model_id_matches(declared, current_model_id):
        raise PackManagerError(
            f"pack embedding model mismatch: pack built with '{declared}' but this "
            f"host runs '{current_model_id}'; refusing install — rebuild via "
            f"packtool build-docs --embedding-model <correct-id>"
        )
    index = manifest.get("index")
    if isinstance(index, dict):
        declared_schema = index.get("schema_version")
        if declared_schema != schema_version:
            raise PackManagerError(
                f"pack index schema_version {declared_schema} does not match the "
                f"pinned store schema_version {schema_version}; refusing install "
                "(rebuild via packtool build-docs rather than auto-migrating)"
            )
        declared_vec = index.get("sqlite_vec_version")
        if declared_vec != vec_version:
            raise PackManagerError(
                f"pack index sqlite_vec_version {declared_vec!r} does not match the "
                f"pinned {vec_version!r}; refusing install"
            )
