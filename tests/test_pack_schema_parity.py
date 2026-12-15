"""Shared manifest and signature edge vectors for the runtime validators."""

import base64
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]

from pack_extract import PackExtractError, TrustedKey, model_id_matches, verify_pack_signature  # noqa: E402
from pack_manager import PackManager  # noqa: E402

PARITY = json.loads((ROOT / "contracts" / "pack-schema-parity-vectors.json").read_text(encoding="utf-8"))
SIGNATURES = json.loads((ROOT / "contracts" / "pack-signature-vectors.json").read_text(encoding="utf-8"))


def _set_path(value, path, replacement):
    target = value
    for key in path[:-1]:
        target = target[int(key)] if isinstance(target, list) else target[key]
    last = int(path[-1]) if isinstance(target, list) else path[-1]
    target[last] = replacement


def _signature_value(value, operation, replacement=None):
    if operation == "insert-space":
        return value[:8] + " " + value[8:]
    if operation == "remove-padding":
        return value.rstrip("=")
    return replacement


@pytest.mark.parametrize("case", PARITY["cases"], ids=lambda case: case["id"])
def test_pack_manager_validator_matches_shared_schema_vectors(case):
    manifest = json.loads(json.dumps(PARITY["baseline"]))
    if case["op"] == "set":
        _set_path(manifest, case["path"], case["value"])
    manager = object.__new__(PackManager)
    manager._validator = None
    validator = manager._validator_for()
    assert validator.is_valid(manifest) is case["expected"]


@pytest.mark.parametrize("case", PARITY["modelIdCases"], ids=lambda case: case["id"])
def test_python_model_id_matches_shared_vectors(case):
    assert model_id_matches(case["declared"], case["current"]) is case["matches"]


@pytest.mark.parametrize("case", PARITY["signatureValueCases"], ids=lambda case: case["id"])
def test_signature_verifier_rejects_shared_malformed_base64(case):
    vector = next(v for v in SIGNATURES["vectors"] if v["id"] == PARITY["signatureVectorId"])
    signature = dict(vector["signature"])
    original = signature["value"]
    signature["value"] = _signature_value(original, case["op"], case.get("value"))
    trusted = tuple(TrustedKey(key_id=k["key_id"], public_key=k["public_key"]) for k in vector["trusted"])
    if case["id"] == "url-safe-alphabet":
        malformed = signature["value"]
        assert len(malformed) == len(original)
        assert sum(left != right for left, right in zip(malformed, original)) == 1
        assert "-" in malformed or "_" in malformed
        normalized = malformed.replace("-", "+").replace("_", "/")
        assert base64.b64decode(normalized, validate=True) == base64.b64decode(original, validate=True)
        refusal = pytest.raises(PackExtractError, match="pack signature value is not valid base64")
    else:
        refusal = pytest.raises(PackExtractError)
    with refusal:
        verify_pack_signature(base64.b64decode(vector["manifest_b64"]), signature, trusted)
