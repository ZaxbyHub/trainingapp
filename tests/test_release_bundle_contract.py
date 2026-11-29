"""Release contract guardrail: testers releases must carry the full offline bundle.

The executable gate is scripts/check-portable-bundle.mjs; this test proves the
gate rejects an incomplete tree and accepts a complete one, that it REJECTS the
recorded fixture-stub failure mode, that it refuses a manifest whose entries
escape the bundle or omit the fields the gate compares, and that the canonical
recipe still wires the gate into the build before it archives anything.
(User rule 2026-11-27: a notes-only or ZIP-only release is not a usable
testers release.)

The builder is never executed here: it would run npm builds, electron-builder
and a multi-GB 7z archive. Its fail-closed chain is pinned statically instead.
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CHECKER = REPO_ROOT / "scripts" / "check-portable-bundle.mjs"
BUILDER = REPO_ROOT / "scripts" / "build-portable-release.mjs"
CONTRACT = REPO_ROOT / "docs" / "releases" / "offline-bundle-contract.md"

# A real weight file is far above this; the fixture must clear the gate's
# stub floor (1 MiB) so the "complete bundle" fixture is actually complete.
WEIGHT_BYTES = 1024 * 1024


def _write(root: Path, rel: str, data: bytes | str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    target.write_bytes(data)


def _synthetic_bundle(tmp_path: Path) -> Path:
    """A bundle that satisfies every check the gate makes."""
    root = tmp_path / "win-unpacked"
    (root / "resources").mkdir(parents=True)
    (root / "TrainingApp.exe").write_bytes(b"exe")
    (root / "resources" / "app.asar").write_bytes(b"asar")
    (root / "resources" / "web_ui").mkdir()
    (root / "resources" / "web_ui" / "index.html").write_text("<html></html>")
    (root / "README-portable.txt").write_text("portable build\n")

    groups = ["embedding", "reranker", "llm-quality", "llm-fast"]
    manifest = {
        "version": "1",
        "airgap": False,
        "models": [
            {
                "id": f"m{i}",
                "kind": group,
                "group": group,
                "files": [
                    {
                        "path": f"models/{group}/m{i}/model.onnx",
                        "required": True,
                        "sizeBytes": WEIGHT_BYTES,
                        "sha256": "0" * 64,
                    }
                ],
            }
            for i, group in enumerate(groups)
        ]
        + [
            {
                "id": "installer-docs",
                "kind": "docs",
                "group": "docs",
                "files": [
                    {
                        "path": "docs/licenses.md",
                        "required": True,
                        "sizeBytes": 16,
                        "sha256": "1" * 64,
                    }
                ],
            }
        ],
        "packs": [
            {
                "id": "docs",
                "dir": "bundled-docs/opmed-initial-1.0.0",
                "files": [
                    {
                        "path": "packs/bundled-docs/opmed-initial-1.0.0/pack.json",
                        "sizeBytes": 16,
                        "sha256": "2" * 64,
                    }
                ],
            },
            {
                "id": "course",
                "dir": "training/opmed-cdp-mlc-1.0.1",
                "files": [
                    {
                        "path": "packs/training/opmed-cdp-mlc-1.0.1/pack.json",
                        "sizeBytes": 16,
                        "sha256": "3" * 64,
                    }
                ],
            },
        ],
    }
    (root / "resources" / "manifest.json").write_text(json.dumps(manifest))
    for entry in [f["files"][0]["path"] for f in manifest["models"]] + [
        f["files"][0]["path"] for f in manifest["packs"]
    ]:
        size = WEIGHT_BYTES if entry.endswith(".onnx") else 16
        # Manifest paths are relative to the packaged resources root.
        _write(root, f"resources/{entry}", b"x" * size)

    # The browser offline runtime assets are declared by the renderer's own
    # model manifest (the stager reconciles it against the excluded native
    # ids), so the fixture carries one.
    _write(
        root,
        "resources/web_ui/models/manifest.json",
        json.dumps(
            {
                "version": "1",
                "models": [
                    {
                        "id": "onnxruntime-web",
                        "group": "core",
                        "files": [
                            {
                                "path": "ort/ort-wasm-simd-threaded.wasm",
                                "required": True,
                            }
                        ],
                    }
                ],
            }
        ),
    )
    _write(root, "resources/web_ui/models/ort/ort-wasm-simd-threaded.wasm", b"wasm")
    return root


def _check(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", str(CHECKER), str(root)], capture_output=True, text=True
    )


def _read_manifest(root: Path) -> dict:
    return json.loads(
        (root / "resources" / "manifest.json").read_text(encoding="utf-8")
    )


def _write_manifest(root: Path, manifest: dict) -> None:
    (root / "resources" / "manifest.json").write_text(json.dumps(manifest))


def test_release_contract_files_exist():
    assert CONTRACT.is_file(), "offline release contract is missing"
    assert BUILDER.is_file(), "canonical portable build recipe is missing"
    assert CHECKER.is_file(), "bundle completeness gate is missing"
    text = CONTRACT.read_text(encoding="utf-8")
    for marker in [
        "build-portable-release.mjs",
        "check-portable-bundle.mjs",
        "SHA256SUMS-parts.txt",
        "README-portable.txt",
    ]:
        assert marker in text, f"contract omits required asset/tool: {marker}"


def test_checker_accepts_complete_bundle(tmp_path: Path):
    result = _check(_synthetic_bundle(tmp_path))
    assert result.returncode == 0, result.stderr
    assert "OK" in result.stdout


def test_checker_rejects_missing_payload(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    (root / "resources" / "models" / "llm-quality" / "m2" / "model.onnx").unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "models/llm-quality/m2/model.onnx" in result.stderr


def test_checker_rejects_stub_weight(tmp_path: Path):
    """The recorded release failure: a self-consistent manifest that records a
    1024-byte fixture in place of a real weight. The gate must reject it."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    quality = next(m for m in manifest["models"] if m["group"] == "llm-quality")
    quality["files"][0]["path"] = "models/llm-quality/lfm2.5-2.6b/model.gguf"
    quality["files"][0]["sizeBytes"] = 1024
    _write_manifest(root, manifest)
    _write(root, "resources/models/llm-quality/lfm2.5-2.6b/model.gguf", b"x" * 1024)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "stub/fixture" in result.stderr


def test_checker_rejects_stub_weight_at_a_non_canonical_path(tmp_path: Path):
    """The stub guard must not be keyed on two hardcoded ids: a fixture at any
    manifest path must be rejected."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    embedding = next(m for m in manifest["models"] if m["group"] == "embedding")
    embedding["files"][0]["sizeBytes"] = 1024
    _write_manifest(root, manifest)
    _write(root, "resources/models/embedding/m0/model.onnx", b"x" * 1024)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "stub/fixture" in result.stderr


def test_checker_rejects_missing_size_bytes(tmp_path: Path):
    """An absent sizeBytes must FAIL, not silently skip the size comparison."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    del manifest["models"][0]["files"][0]["sizeBytes"]
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "sizeBytes" in result.stderr


def test_checker_rejects_missing_sha256(tmp_path: Path):
    """An absent sha256 must FAIL, not silently skip the hash comparison."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    del manifest["models"][0]["files"][0]["sha256"]
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "sha256" in result.stderr


def test_checker_rejects_path_escaping_the_bundle(tmp_path: Path):
    """A manifest entry must be satisfied by a file INSIDE the bundle."""
    root = _synthetic_bundle(tmp_path)
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"x" * 16)
    manifest = _read_manifest(root)
    manifest["packs"][0]["files"][0]["path"] = "../../outside.txt"
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "escapes the bundle resources root" in result.stderr


def test_checker_requires_the_readme(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    (root / "README-portable.txt").unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "README-portable.txt" in result.stderr


def test_checker_requires_the_docs_licenses_entry(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    manifest["models"] = [m for m in manifest["models"] if m["group"] != "docs"]
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "docs/licenses.md" in result.stderr


def test_checker_requires_the_browser_offline_runtime_assets(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    (
        root / "resources" / "web_ui" / "models" / "ort" / "ort-wasm-simd-threaded.wasm"
    ).unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "ort-wasm-simd-threaded.wasm" in result.stderr


def test_checker_requires_the_renderer_model_manifest(tmp_path: Path):
    """Without the renderer's own model manifest the browser offline runtime
    assets cannot be verified at all, so the gate must refuse the tree."""
    root = _synthetic_bundle(tmp_path)
    (root / "resources" / "web_ui" / "models" / "manifest.json").unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "renderer model manifest missing" in result.stderr


def test_checker_rejects_a_group_without_a_weight_file(tmp_path: Path):
    """A renamed or dropped model must fail, not skip the stub check."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    manifest["models"][0]["files"][0]["path"] = "models/embedding/m0/config.json"
    manifest["models"][0]["files"][0]["sizeBytes"] = 16
    _write_manifest(root, manifest)
    (root / "resources" / "models" / "embedding" / "m0" / "config.json").write_bytes(
        b"x" * 16
    )
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "weight file" in result.stderr


def test_builder_runs_the_gate_before_it_archives():
    """The canonical recipe must gate the tree BEFORE the archive is built,
    and must verify hashes while it does."""
    source = BUILDER.read_text(encoding="utf-8")
    gate = source.find("scripts/check-portable-bundle.mjs")
    archive = source.find("run(sevenZip, ['a'")
    assert gate != -1, "the builder no longer invokes the bundle gate"
    assert archive != -1, "the builder no longer creates the 7z archive"
    assert gate < archive, "the bundle gate must run BEFORE the archive is created"
    # The quoted literal is the argv entry; a prose mention does not count.
    assert (
        "'--verify-hashes'" in source
    ), "the gate call must verify hashes, not only sizes"


def test_builder_writes_the_readme_before_the_gate():
    """The README is a required gate item, so it must exist before the gate
    runs. Pin the WRITE statement, not a prose mention of the file name."""
    source = BUILDER.read_text(encoding="utf-8")
    readme = source.find("writeFileSync(path.join(unpacked, 'README-portable.txt')")
    gate = source.find("scripts/check-portable-bundle.mjs")
    assert (
        readme != -1
    ), "the builder no longer writes README-portable.txt into the bundle"
    assert gate != -1, "the builder no longer invokes the bundle gate"
    assert readme < gate, "README-portable.txt must be written before the gate runs"


def test_builder_clears_stale_output_before_archiving():
    """`7z a` updates an existing archive and keeps entries that are no longer
    in the source, so the output set must be cleared first."""
    source = BUILDER.read_text(encoding="utf-8")
    cleanup = source.find("fs.rmSync")
    archive = source.find("run(sevenZip, ['a'")
    assert cleanup != -1, "the builder no longer clears stale output"
    assert (
        cleanup < archive
    ), "stale output must be cleared before the archive is created"


def test_builder_enforces_the_real_weight_floor():
    source = BUILDER.read_text(encoding="utf-8")
    # Pin the floor EXPRESSION, not the constant: PART_BYTES also contains
    # "1024 * 1024", so a bare substring check would not discriminate.
    assert re.search(
        r"size < 1024 \* 1024", source
    ), "the builder's real-weight size floor is gone"
    assert "fail(" in source, "the builder no longer fails on a fixture weight"
