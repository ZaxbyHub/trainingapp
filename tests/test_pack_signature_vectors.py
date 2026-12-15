"""Shared pack-signature vectors, Python leg (trace browser-training-parity AC2).

contracts/pack-signature-vectors.json is consumed identically by the desktop
(desktop/src/__tests__/pack-signature-vectors.test.ts, node:crypto) and the
browser (web_ui/src/lib/packs/__tests__/pack-signature-vectors.test.ts,
WebCrypto) suites: all three verifiers must reach the recorded verdict for
every vector and produce the recorded canonical bytes.
"""

import base64
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from pack_extract import (  # noqa: E402
    PackExtractError,
    TrustedKey,
    canonical_manifest_bytes,
    verify_pack_signature,
)

VECTORS = json.loads((ROOT / "contracts" / "pack-signature-vectors.json").read_text(encoding="utf-8"))


def _verdict(vector) -> bool:
    keys = tuple(TrustedKey(key_id=k["key_id"], public_key=k["public_key"]) for k in vector["trusted"])
    try:
        verify_pack_signature(base64.b64decode(vector["manifest_b64"]), vector["signature"], keys)
    except PackExtractError:
        return False
    return True


def test_vectors_are_not_vacuous():
    assert len(VECTORS["vectors"]) > 0
    assert len(VECTORS["canonical"]) > 0
    assert len(VECTORS["canonical_rejected"]) > 0
    for vector in VECTORS["vectors"]:
        assert {"id", "manifest_b64", "signature", "trusted", "ok"} <= vector.keys()
    for case in VECTORS["canonical"]:
        assert {"id", "manifest_b64", "canonical_hex"} <= case.keys()
    for case in VECTORS["canonical_rejected"]:
        assert {"id", "manifest_b64"} <= case.keys()
    oks = [v["ok"] for v in VECTORS["vectors"]]
    assert any(oks)
    assert oks.count(False) > 10


@pytest.mark.parametrize("vector", VECTORS["vectors"], ids=lambda v: v["id"])
def test_signature_verdict_matches_shared_vector(vector):
    assert _verdict(vector) is vector["ok"]


@pytest.mark.parametrize("case", VECTORS["canonical"], ids=lambda c: c["id"])
def test_canonical_bytes_match_shared_vector(case):
    assert canonical_manifest_bytes(base64.b64decode(case["manifest_b64"])).hex() == case["canonical_hex"]


@pytest.mark.parametrize(
    "case", VECTORS["canonical_rejected"], ids=lambda c: c["id"]
)
def test_canonicalization_rejects_malformed_unicode(case):
    with pytest.raises(PackExtractError, match="not encodable as UTF-8"):
        canonical_manifest_bytes(base64.b64decode(case["manifest_b64"]))


@pytest.mark.parametrize("number", [b"9007199254740992", b"9007199254740993"])
def test_canonicalization_rejects_unsafe_integers(number):
    with pytest.raises(PackExtractError, match="unsafe integer"):
        canonical_manifest_bytes(b'{"chunking":{"size":' + number + b"}}")


def test_canonicalization_refuses_oversized_integer_and_invalid_utf8():
    with pytest.raises(PackExtractError, match="not valid UTF-8 JSON"):
        canonical_manifest_bytes(b'{"n":' + b"9" * 5000 + b"}")
    with pytest.raises(PackExtractError, match="not valid UTF-8 JSON"):
        canonical_manifest_bytes(b'{"name":"\xff"}')
    with pytest.raises(PackExtractError, match="not valid UTF-8 JSON"):
        canonical_manifest_bytes(b"\xef\xbb\xbf{}")


def test_canonicalization_preserves_proto_key_and_refuses_fraction():
    assert canonical_manifest_bytes(b'{"__proto__":{"x":1},"chunking":{"size":-0}}') == (
        b'{"__proto__":{"x":1},"chunking":{"size":0}}'
    )
    with pytest.raises(PackExtractError, match="non-integer numbers"):
        canonical_manifest_bytes(b'{"chunking":{"size":256.00000000000001}}')


@pytest.mark.parametrize(
    "raw",
    [
        b'{"chunking":{"size":256.0,"size":256}}',
        b'{"signature":{"extension":1e0,"extension":1}}',
    ],
)
def test_canonicalization_rejects_fractional_duplicate_members(raw):
    with pytest.raises(PackExtractError, match="non-integer numbers"):
        canonical_manifest_bytes(raw)


def test_signature_value_accepts_the_88_character_boundary():
    vector = next(v for v in VECTORS["vectors"] if v["id"] == "valid-compact")
    assert len(vector["signature"]["value"]) == 88
    assert _verdict(vector) is True


def test_trusted_public_key_rejects_noncanonical_base64_whitespace():
    vector = next(v for v in VECTORS["vectors"] if v["id"] == "valid-compact")
    trusted = [
        {
            **key,
            "public_key": f"{key['public_key'][:8]} {key['public_key'][8:]}",
        }
        for key in vector["trusted"]
    ]
    assert _verdict({**vector, "trusted": trusted}) is False


def test_oversized_signature_value_is_refused_before_base64_decode():
    vector = next(v for v in VECTORS["vectors"] if v["id"] == "valid-compact")
    signature = {**vector["signature"], "value": "A" * 8_000_000}
    keys = tuple(
        TrustedKey(key_id=k["key_id"], public_key=k["public_key"])
        for k in vector["trusted"]
    )
    with pytest.raises(
        PackExtractError,
        match="pack signature value is not valid base64: value exceeds 88 characters",
    ):
        verify_pack_signature(base64.b64decode(vector["manifest_b64"]), signature, keys)
