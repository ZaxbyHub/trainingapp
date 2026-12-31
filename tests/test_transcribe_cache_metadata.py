"""Check each cache key component independently at the current cache path."""

import json
from pathlib import Path

import pytest

from packtool.storyline import transcribe


@pytest.mark.parametrize("field", ["format_version", "language"])
@pytest.mark.parametrize("missing", [True, False], ids=["missing", "changed"])
def test_cache_rejects_incomplete_or_stale_key(tmp_path, field, missing):
    model = transcribe.resolve_model_id("distil-large-v3")
    args = (str(tmp_path), "a" * 64, model, "int8")
    cues = [{"start_ms": 0, "text": "example"}]
    path = transcribe.store_cues(*args, cues, 500, language="es")
    entry = json.loads(Path(path).read_text(encoding="utf-8"))
    assert transcribe.load_cues(*args, language="es") == entry

    key = entry["key"]
    if missing:
        del key[field]
    elif field == "format_version":
        key[field] += 1
    else:
        key[field] = "en"
    transcribe.atomic_write_json(path, entry)

    assert transcribe.load_cues(*args, language="es") is None


def test_cache_path_changes_with_format_version(tmp_path, monkeypatch):
    args = (str(tmp_path), "a" * 64, "model", "int8", "es")
    current = transcribe.cache_entry_path(*args)
    monkeypatch.setattr(
        transcribe, "CACHE_FORMAT_VERSION", transcribe.CACHE_FORMAT_VERSION + 1
    )

    assert transcribe.cache_entry_path(*args) != current
