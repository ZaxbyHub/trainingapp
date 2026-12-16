"""Release contract guardrail: testers releases must carry the full offline bundle.

The executable gate is scripts/check-portable-bundle.mjs; this test proves the
gate rejects an incomplete tree and accepts a complete one, that it REJECTS the
recorded fixture-stub failure mode, that it refuses a manifest whose entries
escape the bundle or omit the fields the gate compares, that it verifies the
packaged bytes against the manifest digests, and that the canonical recipe still
wires the gate into the build before it archives anything.
(User rule 2026-11-27: a notes-only or ZIP-only release is not a usable
testers release.)

The builder is never executed here: it would run npm builds, electron-builder
and a multi-GB 7z archive. Its fail-closed chain is pinned against the source
instead - each pin names the exact statement it requires, so a mutation that
disables the behaviour cannot leave the pin satisfied.
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CHECKER = REPO_ROOT / "scripts" / "check-portable-bundle.mjs"
BUILDER = REPO_ROOT / "scripts" / "build-portable-release.mjs"
CONTRACT = REPO_ROOT / "docs" / "releases" / "offline-bundle-contract.md"
SECURITY_WORKFLOW = REPO_ROOT / ".github" / "workflows" / "security.yml"

# A real weight file is far above this; the fixture must clear the gate's
# stub floor (1 MiB) so the "complete bundle" fixture is actually complete.
WEIGHT_BYTES = 1024 * 1024
# The browser offline runtime assets are named by the renderer's own model
# manifest, so the gate must follow THAT manifest. The fixture declares the
# production asset AND a second, non-default one: a check that hard-codes the
# production name would still accept the bundle, so only the non-default
# asset's removal discriminates it.
RENDERER_ASSET = "ort/ort-wasm-simd-threaded.wasm"
RENDERER_ASSET_CUSTOM = "runtime/custom-wasm-runtime.wasm"


def _write(root: Path, rel: str, data: bytes | str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, str):
        data = data.encode("utf-8")
    target.write_bytes(data)


def _code(source: str) -> str:
    """The source with comment-only lines removed, so a pin cannot be
    satisfied by a prose mention of a file name."""
    return "\n".join(
        ln for ln in source.splitlines() if not ln.strip().startswith("//")
    )


def _asar(files: dict[str, bytes], unpacked: set[str] | None = None) -> bytes:
    unpacked = unpacked or set()
    tree: dict = {"files": {}}
    payload = []
    offset = 0
    for rel, content in sorted(files.items()):
        node = tree
        parts = rel.split("/")
        for part in parts[:-1]:
            node = node["files"].setdefault(part, {"files": {}})
        node["files"][parts[-1]] = {
            "size": len(content),
            **({"unpacked": True} if rel in unpacked else {"offset": str(offset)}),
        }
        if rel not in unpacked:
            payload.append(content)
            offset += len(content)
    raw = json.dumps(tree, separators=(",", ":")).encode("utf-8")
    raw += b" " * ((4 - ((16 + len(raw)) % 4)) % 4)
    header = bytearray(16)
    header[0:4] = (4).to_bytes(4, "little")
    header[4:8] = (8 + len(raw)).to_bytes(4, "little")
    header[8:12] = (4 + len(raw)).to_bytes(4, "little")
    header[12:16] = len(raw).to_bytes(4, "little")
    return bytes(header) + raw + b"".join(payload)


def _write_asar(
    root: Path, files: dict[str, bytes], unpacked: set[str] | None = None
) -> None:
    _write(root, "resources/app.asar", _asar(files, unpacked))
    for rel in unpacked or set():
        _write(root, f"resources/app.asar.unpacked/{rel}", files[rel])


def _synthetic_bundle(tmp_path: Path) -> Path:
    """A bundle that satisfies every check the gate makes."""
    root = tmp_path / "win-unpacked"
    (root / "resources").mkdir(parents=True)
    (root / "TrainingApp.exe").write_bytes(b"exe")
    _write_asar(
        root,
        {
            "package.json": json.dumps(
                {"name": "fixture", "main": "dist/main.js", "dependencies": {}}
            ).encode(),
            "dist/main.js": b"module.exports = true;",
        },
    )
    (root / "resources" / "web_ui").mkdir()
    (root / "resources" / "web_ui" / "index.html").write_text("<html></html>")
    (root / "README-portable.txt").write_text("portable build\n")

    groups = ["embedding", "reranker", "llm-quality", "llm-fast"]
    model_files = [
        {
            "path": f"models/{group}/m{i}/model.onnx",
            "required": True,
        }
        for i, group in enumerate(groups)
    ]
    pack_files = [
        {
            "path": "packs/bundled-docs/opmed-initial-1.0.0/pack.json",
        },
        {
            "path": "packs/training/opmed-cdp-mlc-1.0.1/pack.json",
        },
    ]
    docs_files = [{"path": "docs/licenses.md"}]

    # Write the payload FIRST, then record its real size and digest, so the
    # fixture is a self-consistent manifest exactly like a real one.
    for entry in model_files:
        _write(root, f"resources/{entry['path']}", b"x" * WEIGHT_BYTES)
    for entry in pack_files + docs_files:
        _write(root, f"resources/{entry['path']}", b"x" * 16)

    def sized(entry: dict) -> dict:
        blob = (root / "resources" / entry["path"]).read_bytes()
        return {
            "path": entry["path"],
            "required": True,
            "sizeBytes": len(blob),
            "sha256": hashlib.sha256(blob).hexdigest(),
        }

    manifest = {
        "version": "1",
        "airgap": False,
        "models": [
            {
                "id": f"m{i}",
                "kind": group,
                "group": group,
                "files": [sized(entry)],
            }
            for i, (group, entry) in enumerate(zip(groups, model_files))
        ]
        + [
            {
                "id": "installer-docs",
                "kind": "docs",
                "group": "docs",
                "files": [sized(entry) for entry in docs_files],
            }
        ],
        "packs": [
            {
                "id": "docs",
                "dir": "bundled-docs/opmed-initial-1.0.0",
                "files": [sized(pack_files[0])],
            },
            {
                "id": "course",
                "dir": "training/opmed-cdp-mlc-1.0.1",
                "files": [sized(pack_files[1])],
            },
        ],
    }
    (root / "resources" / "manifest.json").write_text(json.dumps(manifest))

    # The browser offline runtime assets are declared by the renderer's own
    # model manifest (the stager reconciles it against the excluded native
    # ids), so the fixture carries the three components the contract names
    # plus a non-default asset name.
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
                            {"path": RENDERER_ASSET, "required": True},
                            {"path": RENDERER_ASSET_CUSTOM, "required": True},
                        ],
                    },
                    {
                        "id": "wllama-runtime",
                        "group": "llm",
                        "files": [
                            {"path": "wllama/wasm/llama.wasm", "required": True},
                        ],
                    },
                    {
                        "id": "snowflake-arctic-embed-m-v1.5",
                        "group": "embedding",
                        "files": [
                            {
                                "path": (
                                    "embeddings/snowflake-arctic-embed-m-v1.5/"
                                    "onnx/model_quantized.onnx"
                                ),
                                "required": True,
                            }
                        ],
                    },
                ],
            }
        ),
    )
    _write(root, f"resources/web_ui/models/{RENDERER_ASSET}", b"wasm")
    _write(root, f"resources/web_ui/models/{RENDERER_ASSET_CUSTOM}", b"wasm")
    _write(root, "resources/web_ui/models/wllama/wasm/llama.wasm", b"wasm")
    # A real weight: the 1 MiB stub floor applies to renderer weights too.
    _write(
        root,
        "resources/web_ui/models/embeddings/snowflake-arctic-embed-m-v1.5/onnx/"
        "model_quantized.onnx",
        b"w" * WEIGHT_BYTES,
    )
    return root


def _check(root: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", str(CHECKER), str(root), *extra],
        capture_output=True,
        text=True,
        timeout=120,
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


def test_checker_runtime_resolution_and_guardrail_pins(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    files = {
        "package.json": json.dumps(
            {
                "main": "dist/main.js",
                "dependencies": {"typed-leaf": "1", "unpacked-leaf": "1"},
                "optionalDependencies": {"optional-leaf": "1"},
            }
        ).encode(),
        "dist/main.js": b"module.exports = true;",
        "node_modules/typed-leaf/package.json": json.dumps(
            {"name": "typed-leaf", "types": "index.d.ts", "main": ""}
        ).encode(),
        "node_modules/node-leaf/package.json": json.dumps(
            {
                "name": "node-leaf",
                "exports": {".": {"node": "./runtime.js"}},
                "dependencies": {"fast-deep-equal": "1"},
            }
        ).encode(),
        "node_modules/node-leaf/runtime.js": b"module.exports = true;",
        "node_modules/fast-deep-equal/package.json": json.dumps(
            {"name": "fast-deep-equal", "main": "index.js"}
        ).encode(),
        "node_modules/fast-deep-equal/index.js": b"module.exports = true;",
        "node_modules/unpacked-leaf/package.json": json.dumps(
            {"name": "unpacked-leaf", "main": "index.js"}
        ).encode(),
        "node_modules/unpacked-leaf/index.js": b"module.exports = true;",
    }
    files["package.json"] = json.dumps(
        {
            "main": "dist/main.js",
            "dependencies": {"typed-leaf": "1", "node-leaf": "1", "unpacked-leaf": "1"},
            "optionalDependencies": {"optional-leaf": "1"},
        }
    ).encode()
    files["node_modules/node-leaf/package.json"] = json.dumps(
        {
            "name": "node-leaf",
            "exports": {".": {"node": "./runtime.js"}},
            "dependencies": {"fast-deep-equal": "1"},
        }
    ).encode()
    unpacked = {
        "node_modules/unpacked-leaf/package.json",
        "node_modules/unpacked-leaf/index.js",
    }
    _write_asar(root, files, unpacked)
    result = _check(root)
    assert result.returncode == 0, result.stderr
    assert "optional-not-shipped optional-leaf" in result.stdout
    assert "entryless-type-only typed-leaf" in result.stdout
    assert "fast-deep-equal" not in result.stderr

    files["package.json"] = json.dumps(
        {
            "main": "dist/main.js",
            "dependencies": {"typed-leaf": "1", "unpacked-leaf": "1"},
            "optionalDependencies": {"optional-leaf": "1"},
        }
    ).encode()
    files["node_modules/unpacked-leaf/package.json"] = json.dumps(
        {"name": "unpacked-leaf", "main": "index.js"}
    ).encode()
    del files["node_modules/unpacked-leaf/index.js"]
    unpacked = {"node_modules/unpacked-leaf/package.json"}
    _write_asar(root, files, unpacked)
    result = _check(root)
    assert result.returncode == 1
    assert "package unpacked-leaf" in result.stderr


def test_checker_rejects_nonempty_unresolved_main(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    files = {
        "package.json": json.dumps(
            {"main": "dist/main.js", "dependencies": {"bad-main": "1"}}
        ).encode(),
        "dist/main.js": b"module.exports = true;",
        "node_modules/bad-main/package.json": json.dumps(
            {"name": "bad-main", "main": "missing.js"}
        ).encode(),
    }
    _write_asar(root, files)
    result = _check(root)
    assert result.returncode == 1
    assert "package bad-main" in result.stderr and "missing.js" in result.stderr


def test_checker_rejects_malformed_asar(tmp_path: Path):
    root = _synthetic_bundle(tmp_path)
    _write(root, "resources/app.asar", b"not an asar")
    result = _check(root)
    assert result.returncode == 1 and "invalid asar archive" in result.stderr


def test_checker_rejects_invalid_node_modules_lookup_candidate(tmp_path: Path):
    """Node never searches node_modules/node_modules/<dep>; a dependency that
    exists ONLY at that invalid location must be rejected, and a dependency
    nested at node_modules/a/node_modules/b must be accepted."""
    root = _synthetic_bundle(tmp_path)
    files = {
        "package.json": json.dumps(
            {"main": "dist/main.js", "dependencies": {"b": "1"}}
        ).encode(),
        "dist/main.js": b"module.exports = true;",
        # The ONLY 'b' copy sits at the invalid node_modules/node_modules/b
        # location: Node cannot resolve it from the application root, so the
        # gate must reject instead of accepting the stray nested copy.
        "node_modules/node_modules/b/package.json": json.dumps(
            {"name": "b", "main": "index.js"}
        ).encode(),
        "node_modules/node_modules/b/index.js": b"module.exports = true;",
    }
    _write_asar(root, files)
    result = _check(root)
    assert result.returncode == 1, result.stderr
    assert "module b" in result.stderr

    # Positive control: the same package nested under a real requiring package
    # resolves (nested instance accepted), while the invalid copy stays absent.
    files["package.json"] = json.dumps(
        {"main": "dist/main.js", "dependencies": {"a": "1"}}
    ).encode()
    files["node_modules/a/package.json"] = json.dumps(
        {"name": "a", "main": "index.js", "dependencies": {"b": "1"}}
    ).encode()
    files["node_modules/a/index.js"] = b"module.exports = true;"
    files["node_modules/a/node_modules/b/package.json"] = json.dumps(
        {"name": "b", "main": "index.js"}
    ).encode()
    files["node_modules/a/node_modules/b/index.js"] = b"module.exports = true;"
    _write_asar(root, files)
    result = _check(root)
    assert result.returncode == 0, result.stderr

    # Negative scoped-root control: a scoped requiring package must NOT pull
    # its dependency from node_modules/@scope/node_modules/b (Node never
    # searches that location), but must still resolve it hoisted.
    files["package.json"] = json.dumps(
        {"main": "dist/main.js", "dependencies": {"@scope/pkg": "1"}}
    ).encode()
    for key in [k for k in files if k.startswith("node_modules/a/")]:
        del files[key]
    files["node_modules/@scope/pkg/package.json"] = json.dumps(
        {"name": "@scope/pkg", "main": "index.js", "dependencies": {"b": "1"}}
    ).encode()
    files["node_modules/@scope/pkg/index.js"] = b"module.exports = true;"
    files["node_modules/@scope/node_modules/b/package.json"] = json.dumps(
        {"name": "b", "main": "index.js"}
    ).encode()
    files["node_modules/@scope/node_modules/b/index.js"] = b"module.exports = true;"
    _write_asar(root, files)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "module b" in result.stderr

    # Positive scoped control: hoisted resolution from the scoped package.
    files["node_modules/b/package.json"] = json.dumps(
        {"name": "b", "main": "index.js"}
    ).encode()
    files["node_modules/b/index.js"] = b"module.exports = true;"
    _write_asar(root, files)
    result = _check(root)
    assert result.returncode == 0, result.stderr


def test_checker_source_pins_runtime_resolution_legs():
    source = _code(CHECKER.read_text(encoding="utf-8"))
    for pin in [
        "const readAsar = () => {",
        "const packageEntry = (moduleName, pkg, packageDir) => {",
        "const resolvePackageDir = (depName, fromDir) => {",
        "moduleFailures.push(`module ${name}: required production dependency is absent`)",
        "const optionalNotShipped = []",
        "const entrylessTypeOnly = []",
        "`package ${moduleName}: unresolved main entry ${main}`",
        "`package ${moduleName}: no runtime entry`",
        "verifyRuntimeDependencies();",
    ]:
        assert pin in source, f"runtime-resolution statement pin is missing: {pin}"


def test_builder_source_pins_candidate_and_promotion_gates():
    source = _code(BUILDER.read_text(encoding="utf-8"))
    for pin in [
        "const emitDistribution = args.includes('--emit-distribution');",
        "const allowUnqualified = args.includes('--allow-unqualified');",
        "const STAGING = path.join(ROOT, 'desktop/desktop-release/staging');",
        "if (emitDistribution && allowUnqualified) fail('--allow-unqualified cannot be "
        "combined with --emit-distribution');",
        "validator.validatePortableAttempt(attempt, { expectedDigest: sidecarMatch[1]"
        ".toLowerCase(), expectedHead: head.stdout.trim() });",
        "if (joinedPartsHash.digest('hex') !== sidecarMatch[1].toLowerCase()) "
        "failPromotion('verified parts do not join to the archive digest');",
        "if (!fs.existsSync(partPath) || (await digestStream(partPath)) !== match[1]"
        ".toLowerCase()) failPromotion(`part checksum mismatch: ${match[2]}`);",
        "if (allowUnqualified) fs.writeFileSync(path.join(OUT, 'UNQUALIFIED-CANDIDATE.txt'",
        "fs.renameSync(candidatePath, promoted);",
    ]:
        assert pin in source, f"candidate/promotion statement pin is missing: {pin}"


def test_checker_accepts_complete_bundle(tmp_path: Path):
    """The complete bundle must pass WITH hash verification on: the recipe
    ships the gate with --verify-hashes."""
    result = _check(_synthetic_bundle(tmp_path), "--verify-hashes")
    assert result.returncode == 0, result.stderr
    assert "OK" in result.stdout
    # The gate must report how many hashes it actually verified.
    match = re.search(r"\((\d+)/(\d+) hashes verified\)", result.stdout)
    assert match, f"the gate did not report the hash count: {result.stdout!r}"
    verified, total = int(match.group(1)), int(match.group(2))
    assert (
        total > 0 and verified == total
    ), f"the gate verified {verified}/{total} hashes, not every manifest entry"


def test_checker_rejects_a_tampered_file_of_the_same_size(tmp_path: Path):
    """A same-size corruption must be caught by the digest comparison."""
    root = _synthetic_bundle(tmp_path)
    target = root / "resources" / "models" / "embedding" / "m0" / "model.onnx"
    blob = bytearray(target.read_bytes())
    blob[0] ^= 0xFF
    target.write_bytes(bytes(blob))
    result = _check(root, "--verify-hashes")
    assert result.returncode == 1, result.stdout
    assert "sha256 mismatch" in result.stderr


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


def test_checker_rejects_a_weight_one_byte_below_the_floor(tmp_path: Path):
    """Pin the floor EXACTLY: a weight of 1 MiB - 1 byte is still a stub and
    must be rejected, while a weight of exactly 1 MiB passes."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    embedding = next(m for m in manifest["models"] if m["group"] == "embedding")
    embedding["files"][0]["sizeBytes"] = WEIGHT_BYTES - 1
    _write_manifest(root, manifest)
    _write(
        root,
        "resources/models/embedding/m0/model.onnx",
        b"x" * (WEIGHT_BYTES - 1),
    )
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
    manifest["models"][0]["files"][0]["path"] = "../../outside.txt"
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "escapes the bundle resources root" in result.stderr


def test_checker_rejects_a_manifest_group_with_no_files(tmp_path: Path):
    """A group that counts toward the pack/model count but carries no file
    must not pass as a verified payload."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    manifest["packs"][1]["files"] = []
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "declares no files" in result.stderr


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
    """The assets are named by the renderer's own manifest, so the gate must
    follow THAT manifest rather than a hard-coded asset name: removing the
    non-default required asset must be caught."""
    root = _synthetic_bundle(tmp_path)
    (root / "resources" / "web_ui" / "models" / RENDERER_ASSET_CUSTOM).unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert RENDERER_ASSET_CUSTOM in result.stderr
    # The production-named asset is still present, so the failure above cannot
    # be explained by the hard-coded name being absent.
    assert (root / "resources" / "web_ui" / "models" / RENDERER_ASSET).exists()


def test_checker_requires_the_renderer_model_manifest(tmp_path: Path):
    """Without the renderer's own model manifest the browser offline runtime
    assets cannot be verified at all, so the gate must refuse the tree."""
    root = _synthetic_bundle(tmp_path)
    (root / "resources" / "web_ui" / "models" / "manifest.json").unlink()
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "renderer model manifest missing" in result.stderr


def test_checker_rejects_a_required_renderer_entry_without_a_path(tmp_path: Path):
    """A required renderer entry with no usable path is a FAILURE, not an
    optional entry that happens to be skipped."""
    root = _synthetic_bundle(tmp_path)
    manifest = json.loads(
        (root / "resources" / "web_ui" / "models" / "manifest.json").read_text(
            encoding="utf-8"
        )
    )
    manifest["models"][0]["files"].append({"required": True})
    _write(
        root,
        "resources/web_ui/models/manifest.json",
        json.dumps(manifest),
    )
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "no usable path" in result.stderr


def test_checker_rejects_a_renderer_path_escaping_the_models_root(tmp_path: Path):
    """CS-1 mirror of the main-manifest escape control: a required renderer
    entry whose path escapes the renderer models root must FAIL the gate, not
    be satisfied by a same-named file OUTSIDE the bundle copy."""
    root = _synthetic_bundle(tmp_path)
    outside = tmp_path / "outside-ort.bin"
    outside.write_bytes(b"x" * (16 * 1024 * 1024))
    manifest = json.loads(
        (root / "resources" / "web_ui" / "models" / "manifest.json").read_text(
            encoding="utf-8"
        )
    )
    entry = manifest["models"][0]["files"][0]
    # models/ -> web_ui/ -> resources/ -> win-unpacked/ -> tmp_path: four
    # traversals land EXACTLY on the created outside file, so the control
    # proves an existing outside asset cannot satisfy the check (not merely
    # a missing file).
    entry["path"] = "../../../../outside-ort.bin"
    entry["sizeBytes"] = 16 * 1024 * 1024
    _write(root, "resources/web_ui/models/manifest.json", json.dumps(manifest))
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "resolves outside the renderer models root" in result.stderr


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


def test_checker_streams_the_hash():
    """The hash must be STREAMED: fs.readFileSync cannot read a file of 2 GiB
    or more (ERR_FS_FILE_TOO_LARGE) and the real payload's model binaries are
    close to that ceiling."""
    source = _code(CHECKER.read_text(encoding="utf-8"))
    assert "createReadStream" in source, "the gate no longer streams the hash"
    assert (
        "readFileSync(file)" not in source
    ), "the gate buffers the whole payload file in memory to hash it"


def test_builder_runs_the_gate_before_it_archives():
    """The canonical recipe must gate the tree BEFORE the archive is built, in
    a real call that also verifies the hashes."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    gate_call = re.search(
        r"run\(\s*process\.execPath,\s*\[([^\]]*check-portable-bundle\.mjs[^\]]*)\]",
        source,
    )
    assert gate_call, "the builder no longer invokes the bundle gate"
    assert "'--verify-hashes'" in gate_call.group(
        1
    ), "the gate call must verify hashes, not only sizes"
    archive = source.find("run(sevenZip, ['a'")
    assert archive != -1, "the builder no longer creates the 7z archive"
    assert (
        gate_call.start() < archive
    ), "the bundle gate must run BEFORE the archive is created"


def test_builder_writes_the_readme_before_the_gate():
    """The README is a required gate item, so it must exist before the gate
    runs. Pin the WRITE statement, not a prose mention of the file name."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    readme = source.find("writeFileSync(path.join(unpacked, 'README-portable.txt')")
    gate = source.find("scripts/check-portable-bundle.mjs")
    assert (
        readme != -1
    ), "the builder no longer writes README-portable.txt into the bundle"
    assert gate != -1, "the builder no longer invokes the bundle gate"
    assert readme < gate, "README-portable.txt must be written before the gate runs"


def test_builder_clears_stale_output_before_archiving():
    """`7z a` updates an existing archive and keeps entries that are no longer
    in the source, so the previous run's archive AND its parts must be removed
    before the new archive is created."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    archive = source.find("run(sevenZip, ['a'")
    assert archive != -1, "the builder no longer creates the 7z archive"
    # The cleanup LIST itself must name every stale output, and it must come
    # before the archive is created. A region-wide substring check would
    # survive a cleanup that targets the wrong files.
    stale_list = re.search(r"for \(const stale of \[(.*?)\]\)", source, flags=re.S)
    assert stale_list, "the builder no longer clears stale output"
    listed = stale_list.group(1)
    for required in [
        "archive",
        "${archiveName}.sha256",
        "SHA256SUMS-parts.txt",
        ".part-",
    ]:
        assert (
            required in listed
        ), f"the stale-output cleanup list must include {required!r}"
    assert (
        stale_list.start() < archive
    ), "stale output must be cleared before the archive is created"
    # The list must actually be REMOVED, not merely computed.
    removal = source[stale_list.end() : archive]
    assert "fs.rmSync" in removal, "the stale outputs are listed but never removed"


def test_builder_enforces_the_real_weight_floor():
    """The floor must FAIL the build, not warn about it."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    floor = re.search(r"([^\n]*size < 1024 \* 1024[^\n]*)", source)
    assert floor, "the builder's real-weight size floor is gone"
    assert "fail(" in floor.group(
        1
    ), "the builder must FAIL on a fixture weight, not warn about it"


def test_builder_honours_write_backpressure():
    """The split writer must await the stream's drain when write() reports
    backpressure, or the queued buffer grows without bound."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    assert (
        "await once(partStream, 'drain')" in source
    ), "the split writer ignores the write stream's backpressure"


def _ci_paths_module():
    """Import the sibling CI-path guard module (the roster pin lives there)."""
    import sys

    tests_dir = str(Path(__file__).resolve().parent)
    if tests_dir not in sys.path:
        sys.path.insert(0, tests_dir)
    import test_ci_paths

    return test_ci_paths


def test_the_roster_pin_catches_de_rostering_the_guard(tmp_path, monkeypatch):
    """Removing the guard from the security job's Audit-guards step must turn
    the roster guard RED - that is what _AUDIT_GUARD_ROSTER is for."""
    cip = _ci_paths_module()

    original = SECURITY_WORKFLOW.read_text(encoding="utf-8")
    # The guard line moved when the PR #457 qualification guards joined the
    # invocation; de-rostering it now means dropping its own line (the guard
    # is no longer the -q-terminated last entry).
    mutated = original.replace(
        "            tests/test_release_bundle_contract.py \\\n",
        "",
    )
    assert mutated != original, "the guard is not rostered in security.yml"
    workflow = tmp_path / "security.yml"
    workflow.write_text(mutated, encoding="utf-8")
    monkeypatch.setattr(cip, "WORKFLOWS", tmp_path)
    try:
        cip.test_security_job_audit_guards_step_rolls_the_guard_roster()
    except AssertionError:
        return
    raise AssertionError(
        "removing the guard from security.yml did not turn the roster guard red"
    )


def test_the_roster_pin_does_not_fail_when_the_workflow_still_lists_the_guard(
    tmp_path, monkeypatch
):
    """Masking control: with the workflow untouched, dropping the roster entry
    must NOT turn the guard red - the roster pin must not fire spuriously."""
    cip = _ci_paths_module()

    workflow = tmp_path / "security.yml"
    workflow.write_text(SECURITY_WORKFLOW.read_text(encoding="utf-8"), encoding="utf-8")
    monkeypatch.setattr(cip, "WORKFLOWS", tmp_path)
    roster = [
        g
        for g in cip._AUDIT_GUARD_ROSTER
        if g != "tests/test_release_bundle_contract.py"
    ]
    monkeypatch.setattr(cip, "_AUDIT_GUARD_ROSTER", roster)
    cip.test_security_job_audit_guards_step_rolls_the_guard_roster()


def test_checker_requires_the_named_browser_runtime_components(tmp_path: Path):
    """The renderer's own manifest must still declare the browser offline
    runtime components the contract names - a manifest edited to drop one
    must not pass."""
    root = _synthetic_bundle(tmp_path)
    path = root / "resources" / "web_ui" / "models" / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["models"] = [m for m in manifest["models"] if m["id"] != "wllama-runtime"]
    _write(root, "resources/web_ui/models/manifest.json", json.dumps(manifest))
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "browser offline runtime component absent" in result.stderr


def test_builder_bounds_a_hung_step():
    """A build step that hangs forever must fail loudly instead of wedging
    the release with no diagnosis."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    assert "timeout:" in source, "the builder sets no timeout on its child processes"
    assert "ETIMEDOUT" in source, "a timed-out step must be reported by name"


def test_generated_readme_verifies_without_overwriting_the_published_hashes():
    """The Windows verify commands must COMPARE against the published
    checksum files. Overwriting them would replace the evidence with a hash
    of the (possibly corrupt) local bytes."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    readme = source[source.find("Rejoining the split parts") :]
    assert (
        "Set-Content SHA256SUMS-parts.txt" not in readme
    ), "the generated README overwrites the published per-part checksums"
    assert (
        "Set-Content" not in readme
    ), "the generated README overwrites the published checksum evidence"
    assert "throw" in readme, "the generated README must fail on a mismatch"


def test_checker_requires_the_named_knowledge_packs(tmp_path: Path):
    """Two packs of the SAME class must not satisfy the pack check: the
    contract names the bundled-docs and the training knowledge packs."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    manifest["packs"][0]["dir"] = "bundled-docs/some-other-pack-9.9.9"
    manifest["packs"][1]["dir"] = "bundled-docs/another-pack-9.9.9"
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "required knowledge pack absent" in result.stderr


def test_checker_requires_the_named_pack_id(tmp_path: Path):
    """The right class with the WRONG pack id must not satisfy the check."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    manifest["packs"][1]["dir"] = "training/some-other-course-9.9.9"
    manifest["packs"][1]["files"][0][
        "path"
    ] = "packs/training/some-other-course-9.9.9/pack.json"
    _write_manifest(root, manifest)
    (root / "resources" / "packs" / "training" / "some-other-course-9.9.9").mkdir(
        parents=True, exist_ok=True
    )
    (
        root
        / "resources"
        / "packs"
        / "training"
        / "some-other-course-9.9.9"
        / "pack.json"
    ).write_bytes(b"x" * 16)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "required knowledge pack absent" in result.stderr


def test_checker_rejects_pack_files_outside_the_pack_directory(tmp_path: Path):
    """A pack's files must live under the pack's own directory, so two entries
    cannot declare the two contracted classes while both listing the files of
    one actual pack."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    training = next(p for p in manifest["packs"] if p["id"] == "course")
    # The training entry claims its class but lists the DOCS pack's files.
    training["files"][0]["path"] = "packs/bundled-docs/opmed-initial-1.0.0/pack.json"
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "resolves outside packs/" in result.stderr


def test_checker_requires_a_named_browser_component_to_carry_required_assets(
    tmp_path: Path,
):
    """A named browser runtime component must carry at least one REQUIRED
    asset; keeping the id while marking every file optional must not pass."""
    root = _synthetic_bundle(tmp_path)
    path = root / "resources" / "web_ui" / "models" / "manifest.json"
    manifest = json.loads(path.read_text(encoding="utf-8"))
    for model in manifest["models"]:
        if model["id"] == "wllama-runtime":
            for file in model["files"]:
                file["required"] = False
    _write(root, "resources/web_ui/models/manifest.json", json.dumps(manifest))
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "declares no required asset" in result.stderr


def test_builder_bounds_every_external_command():
    """Every spawn the recipe makes - the build steps AND the git/7-Zip
    probes - must be bounded."""
    source = _code(BUILDER.read_text(encoding="utf-8"))
    spawns = re.findall(r"spawnSync\(", source)
    bounded = source.count("timeout: STEP_TIMEOUT_MS")
    assert spawns, "the builder spawns nothing"
    assert bounded >= len(
        spawns
    ), f"only {bounded} of {len(spawns)} spawnSync calls carry the step timeout"


def test_checker_rejects_a_malformed_manifest(tmp_path: Path):
    """A manifest that is not readable JSON must fail closed with a NAMED
    message, not an unhandled parser stack trace."""
    root = _synthetic_bundle(tmp_path)
    (root / "resources" / "manifest.json").write_text("{ not json")
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "not readable JSON" in result.stderr


def test_checker_rejects_pack_files_traversing_into_a_sibling_pack(tmp_path: Path):
    """A pack file path that TRAVERSES into a sibling pack must not satisfy
    the pack binding: the check is on the RESOLVED path, not the string."""
    root = _synthetic_bundle(tmp_path)
    manifest = _read_manifest(root)
    training = next(p for p in manifest["packs"] if p["id"] == "course")
    # The training entry claims its class but reaches into the DOCS pack.
    training["files"][0][
        "path"
    ] = "packs/training/opmed-cdp-mlc-1.0.1/../../bundled-docs/opmed-initial-1.0.0/pack.json"
    _write_manifest(root, manifest)
    result = _check(root)
    assert result.returncode == 1, result.stdout
    assert "resolves outside packs/" in result.stderr
