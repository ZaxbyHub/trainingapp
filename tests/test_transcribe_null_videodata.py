"""AC5 acceptance check (issue #411): nested null video metadata must not abort
the storyline inventory.

A published slide carries its video object as::

    {"kind": "video", "id": "vidA", "data": {"videodata": {"assetId": 100}}}

The nested ``data.videodata`` block is publisher data and may be null (or any
non-dictionary) in the wild. The inventory builder validated only the OUTER
``data`` dictionary, so a null ``videodata`` reached ``.get('assetId')`` and
raised ``AttributeError`` — the whole inventory (and therefore the whole
transcription run) aborted on one unresolved video.

The frozen contract:
  - the inventory survives an unresolved video: the object is still listed,
    with no asset id and no url;
  - the transcription runner is NOT called for an asset that cannot be
    resolved — the entry is reported as a per-entry error, exactly like every
    other unresolvable media asset;
  - a well-formed ``videodata`` block still resolves (intact control).

RED AT BASE, GREEN AFTER THE FIX (frozen acceptance contract).
"""

import importlib.util
import json
import os
import sys

import pytest

_HERE = os.path.dirname(os.path.abspath(__file__))
_MODULE_PATH = os.path.join(_HERE, "..", "packtool", "storyline", "transcribe.py")


class _ImportBlocker:
    """sys.meta_path finder that makes ``import faster_whisper`` impossible."""

    def __init__(self, name_prefix):
        self.name_prefix = name_prefix

    def find_spec(self, fullname, path=None, target=None):
        if fullname == self.name_prefix or fullname.startswith(self.name_prefix + "."):
            raise ImportError(f"{self.name_prefix} is blocked (hermetic test)")
        return None


def _load_transcribe_module():
    blocker = _ImportBlocker("faster_whisper")
    sys.meta_path.insert(0, blocker)
    try:
        spec = importlib.util.spec_from_file_location("storyline_transcribe_ac5", _MODULE_PATH)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        # Register before exec: dataclass field introspection resolves
        # cls.__module__ through sys.modules.
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    finally:
        sys.meta_path.remove(blocker)
    return module


transcribe = _load_transcribe_module()


def _write_slide_js(path, payload):
    text = (
        json.dumps(payload, ensure_ascii=False)
        .replace("\\", "\\\\")
        .replace("'", "\\'")
    )
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write("window.globalProvideData('slide', '" + text + "');")


def _make_publish(tmp_path, video_data, asset_lib=None):
    """A minimal publish carrying ONE video object with the given ``data``."""
    publish = tmp_path / "publish"
    js_dir = publish / "html5" / "data" / "js"
    js_dir.mkdir(parents=True)
    data_payload = {
        "courseId": "syntheticCourse",
        "assetLib": asset_lib if asset_lib is not None else [],
        "scenes": [],
    }
    text = json.dumps(data_payload).replace("\\", "\\\\").replace("'", "\\'")
    with open(js_dir / "data.js", "w", encoding="utf-8", newline="") as fh:
        fh.write("window.globalProvideData('data', '" + text + "');")
    objects = [{"kind": "video", "id": "vidA", "data": video_data}]
    slide_payload = {
        "id": "slideA",
        "slideLayers": [{"kind": "layer", "objects": objects, "audiolib": []}],
    }
    _write_slide_js(js_dir / "slideA.js", slide_payload)
    return publish


class _SpyRunner:
    """ASR seam spy: records every call, never transcribes anything."""

    def __init__(self):
        self.calls = {"count": 0}

    def __call__(self, media_path, spec):
        self.calls["count"] += 1
        return {"cues": [{"start_ms": 0, "text": "unused"}], "duration_ms": 1}


MALFORMED_VIDEO_DATA = [
    pytest.param({"videodata": None}, id="videodata-is-null"),
    pytest.param({"videodata": "not-a-dictionary"}, id="videodata-is-a-string"),
    pytest.param({"videodata": 42}, id="videodata-is-a-number"),
    pytest.param({"videodata": ["assetId"]}, id="videodata-is-a-list"),
    pytest.param({"videodata": {"assetId": None}}, id="videodata-asset-id-is-null"),
    pytest.param({"videodata": {"assetId": [100]}}, id="videodata-asset-id-is-a-list"),
    pytest.param({"videodata": {"assetId": {"id": 100}}}, id="videodata-asset-id-is-a-dict"),
]


@pytest.mark.parametrize("video_data", MALFORMED_VIDEO_DATA)
def test_inventory_survives_unresolved_video_metadata(tmp_path, video_data):
    publish = _make_publish(tmp_path, video_data)
    inventory = transcribe.build_inventory(str(publish))
    videos = [obj for obj in inventory.objects if obj.kind == "video"]
    assert len(videos) == 1, "the video object must still be listed"
    assert videos[0].object_id == "vidA"
    # Unresolved: no asset id, no url.
    assert videos[0].asset_id is None
    assert videos[0].url is None


@pytest.mark.parametrize("video_data", MALFORMED_VIDEO_DATA)
def test_unresolved_video_never_reaches_the_runner(tmp_path, video_data):
    publish = _make_publish(tmp_path, video_data)
    runner = _SpyRunner()
    report = transcribe.run_transcription(
        str(publish),
        str(tmp_path / "out"),
        str(tmp_path / "cache"),
        runner=runner,
    )
    # The unresolved asset is reported per entry; the ASR runner is not called.
    assert runner.calls["count"] == 0
    assert report["total"] == 1
    assert report["failures"] == 1
    assert report["media"][0]["status"] == "error"
    assert "vidA" in report["media"][0]["object_ids"]


def test_resolved_video_still_resolves_its_asset(tmp_path):
    """Intact control: a well-formed videodata block keeps working."""
    publish = _make_publish(
        tmp_path,
        {"videodata": {"assetId": 100}},
        asset_lib=[{"id": 100, "kind": "asset", "url": "story_content/vid.mp4"}],
    )
    inventory = transcribe.build_inventory(str(publish))
    videos = [obj for obj in inventory.objects if obj.kind == "video"]
    assert len(videos) == 1
    assert videos[0].asset_id == 100
    assert videos[0].url == "story_content/vid.mp4"


def test_null_data_block_is_still_tolerated(tmp_path):
    """Intact control: a null OUTER data block never raised either."""
    publish = _make_publish(tmp_path, None)
    inventory = transcribe.build_inventory(str(publish))
    videos = [obj for obj in inventory.objects if obj.kind == "video"]
    assert len(videos) == 1
    assert videos[0].asset_id is None
    assert videos[0].url is None


@pytest.mark.parametrize("asset_id", [[100], {"id": 100}])
def test_unhashable_audio_asset_id_is_unresolved(tmp_path, asset_id):
    publish = _make_publish(tmp_path, None)
    js_dir = publish / "html5" / "data" / "js"
    _write_slide_js(js_dir / "slideA.js", {
        "id": "slideA",
        "slideLayers": [{"kind": "layer", "objects": [{"kind": "audio", "id": "audioA", "assetId": asset_id}]}],
    })
    inventory = transcribe.build_inventory(str(publish))
    audio = [obj for obj in inventory.objects if obj.kind == "audio"]
    assert len(audio) == 1
    assert audio[0].asset_id is None
    assert audio[0].url is None


def test_unhashable_asset_library_key_does_not_abort_valid_lookup(tmp_path):
    publish = _make_publish(
        tmp_path,
        {"videodata": {"assetId": 100}},
        asset_lib=[
            {"id": ["bad"], "url": "story_content/wrong.mp4"},
            {"id": 100, "url": "story_content/vid.mp4"},
        ],
    )
    inventory = transcribe.build_inventory(str(publish))
    assert inventory.objects[0].url == "story_content/vid.mp4"
