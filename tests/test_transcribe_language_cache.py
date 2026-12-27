"""Verify that transcript cache hits preserve the requested spoken language."""

import json
import sys
from contextlib import nullcontext
from types import SimpleNamespace

import pytest

from packtool.storyline import transcribe


@pytest.fixture
def transcription_cli(tmp_path, monkeypatch):
    publish = tmp_path / "publish"
    js_dir = publish / "html5" / "data" / "js"
    js_dir.mkdir(parents=True)
    media = publish / "story_content" / "narration.mp3"
    media.parent.mkdir()
    media.write_bytes(b"synthetic narration")

    payloads = {
        "data": {"assetLib": [{"id": 1, "url": "story_content/narration.mp3"}]},
        "slide": {
            "slideLayers": [
                {"audiolib": [{"kind": "audio", "id": "narration", "assetId": 1}]}
            ]
        },
    }
    for name, payload in payloads.items():
        (js_dir / f"{name}.js").write_text(
            f"window.globalProvideData('{name}', '{json.dumps(payload)}');",
            encoding="utf-8",
        )

    calls = []

    def fake_transcribe(media_path, *, language):
        calls.append(language)
        return [SimpleNamespace(start=0, text=f"text in {language}")], SimpleNamespace(
            duration=1
        )

    container = SimpleNamespace(streams=SimpleNamespace(audio=[object()]))
    model = SimpleNamespace(transcribe=fake_transcribe)
    monkeypatch.setitem(
        sys.modules, "av", SimpleNamespace(open=lambda _: nullcontext(container))
    )
    monkeypatch.setitem(
        sys.modules,
        "faster_whisper",
        SimpleNamespace(WhisperModel=lambda *args, **kwargs: model),
    )
    monkeypatch.setattr(transcribe, "_MODEL_CACHE", {})

    cache = tmp_path / "cache"
    out = tmp_path / "out"
    report_path = tmp_path / "report.json"
    argv = [
        "--publish",
        str(publish),
        "--out",
        str(out),
        "--cache-dir",
        str(cache),
        "--report",
        str(report_path),
        "--model",
        "small",
    ]

    def run(language=None):
        args = argv if language is None else [*argv, "--language", language]
        status = transcribe.main(args)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        assert status == 0, report
        sidecar = (out / "narration_transcripts.js").read_text(encoding="utf-8")
        return sidecar, report

    return run, cache, calls


def test_language_switch_retranscribes_media(transcription_cli):
    run, cache, calls = transcription_cli

    sidecar, report = run("en")
    assert "text in en" in sidecar
    assert report["transcribed_fresh"] == 1

    sidecar, report = run("es")
    assert "text in es" in sidecar
    assert report["transcribed_fresh"] == 1
    assert report["cache_hits"] == 0

    sidecar, report = run("es")
    assert "text in es" in sidecar
    assert report["cache_hits"] == 1

    sidecar, report = run()
    assert "text in en" in sidecar
    assert report["cache_hits"] == 1
    assert calls == ["en", "es"]

    stored_languages = {
        json.loads(path.read_text(encoding="utf-8"))["key"]["language"]
        for path in cache.rglob("*.json")
    }
    assert stored_languages == {"en", "es"}


def test_mismatched_cached_language_metadata_retranscribes_media(transcription_cli):
    run, cache, calls = transcription_cli
    run("es")

    (path,) = cache.rglob("*.json")
    entry = json.loads(path.read_text(encoding="utf-8"))
    entry["key"]["language"] = "en"
    entry["cues"][0]["text"] = "stale cue"
    path.write_text(json.dumps(entry), encoding="utf-8")

    sidecar, report = run("es")
    assert "text in es" in sidecar
    assert report["transcribed_fresh"] == 1
    assert report["cache_hits"] == 0
    assert calls == ["es", "es"]
