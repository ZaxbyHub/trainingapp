"""AC-447.1 (issue #447) — the Windows profile preflight must identify a
missing prerequisite and the suites it affects BEFORE any gate runs, and must
withhold a successful full-run verdict.

RED at base, GREEN after the fix.

The harness under test is scripts/quality-harness.mjs. At base it runs the
ordered roster and reports a verdict built from gate exit codes only: there is
no environment preflight, no blocked state, and nothing that says WHICH
prerequisite is missing or WHICH suite it affects. A missing npm, WASM,
Vulkan, Git metadata, Python import, native ONNX library or staged model is
discovered late, as an opaque gate failure.

This spec drives the harness over a CONTROLLED missing-capability matrix, so
the result does not depend on what happens to be installed on the machine that
runs it.

Contract this spec freezes for the fix (the implementer conforms to it):
  * scripts/quality-harness.mjs accepts a preflight mode (``--preflight``)
    and a controlled capability matrix, either as ``--capabilities <json>``
    or as the environment variable ``QUALITY_HARNESS_CAPABILITIES=<json>``.
    The matrix is a JSON object whose keys are the capability names
    ``npm``, ``wasm``, ``vulkan``, ``git``, ``python-import``,
    ``native-onnx`` and ``staged-model``; ``true`` means the prerequisite is
    present, ``false`` means it is missing.
  * The preflight report exposes, for every missing prerequisite, the
    prerequisite itself and the suite(s) it affects, plus a blocked state.
  * A run whose preflight is blocked executes NO gate and reports no
    successful verdict (non-zero exit, no ``allGreen``).
  * A run whose capability matrix is complete is NOT blocked.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[1]
HARNESS = REPO / "scripts" / "quality-harness.mjs"
TAG = "AC-447.1-windows-preflight"

CAPABILITIES = [
    "npm",
    "wasm",
    "vulkan",
    "git",
    "python-import",
    "native-onnx",
    "staged-model",
]

CAPABILITY_TOKENS = {
    "npm": ["npm"],
    "wasm": ["wasm"],
    "vulkan": ["vulkan"],
    "git": ["git"],
    "python-import": ["python", "normalize_search"],
    "native-onnx": ["onnx", "native"],
    "staged-model": ["model", "staged"],
}

MISSING_KEY_RE = re.compile(
    r"missing|absent|unavail|lacking|problem|fail|blocked", re.I
)
NODE = shutil.which("node")


def _require(condition: bool, detail: str) -> None:
    if not condition:
        raise AssertionError(f"{TAG}: {detail}")


def _harness_source() -> str:
    _require(HARNESS.is_file(), "scripts/quality-harness.mjs is missing")
    return HARNESS.read_text(encoding="utf-8")


def _roster() -> list[tuple[str, str]]:
    """The harness roster, read from the harness itself (name, command)."""
    proc = subprocess.run(
        [NODE or "node", str(HARNESS), "--list"],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=120,
    )
    _require(proc.returncode == 0, f"the harness --list failed: {proc.stderr}")
    entries: list[tuple[str, str]] = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        if len(parts) >= 2:
            entries.append((parts[0].strip(), parts[1].strip()))
    _require(bool(entries), "the harness roster is empty")
    return entries


ROSTER = _roster()
ROSTER_NAMES = [name for name, _ in ROSTER]
NPM_SUITES = [name for name, cmd in ROSTER if cmd.startswith("npm")]
PYTHON_SUITES = [name for name, cmd in ROSTER if "python" in cmd]


def _run(
    args: list[str], env: dict[str, str] | None = None, timeout: int = 90
) -> subprocess.CompletedProcess:
    child_env = dict(os.environ)
    if env:
        child_env.update(env)
    return subprocess.run(
        [NODE or "node", str(HARNESS), *args],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=child_env,
    )


def _matrix(missing: str | None) -> str:
    matrix = {name: True for name in CAPABILITIES}
    if missing is not None:
        matrix[missing] = False
    return json.dumps(matrix)


def _parse_report(
    proc: subprocess.CompletedProcess, report_path: Path
) -> dict[str, Any]:
    if report_path.is_file():
        try:
            return json.loads(report_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass
    text = f"{proc.stdout}\n{proc.stderr}"
    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(text[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {}


def _preflight(missing: str | None, tmp_path: Path) -> tuple[dict[str, Any], str]:
    """Run the harness preflight over a controlled matrix."""
    _require(
        "preflight" in _harness_source().lower(),
        "scripts/quality-harness.mjs exposes no preflight surface (the frozen spec requires a "
        "--preflight mode)",
    )
    matrix = _matrix(missing)
    timeouts: list[str] = []
    last: tuple[dict[str, Any], str] = ({}, "")
    for form in ("cli", "env"):
        report_path = tmp_path / f"preflight-{missing}-{form}.json"
        args = ["--preflight", "--report", str(report_path)]
        env: dict[str, str] = {}
        if form == "cli":
            args += ["--capabilities", matrix]
        else:
            env["QUALITY_HARNESS_CAPABILITIES"] = matrix
        try:
            proc = _run(args, env=env, timeout=90)
        except subprocess.TimeoutExpired as timeout:
            # TF-7: a hang is a blocking defect, not a missing preflight
            # surface — record it and fail loudly if no form completes.
            timeouts.append(f"{form}: killed after {timeout.timeout}s")
            continue
        report = _parse_report(proc, report_path)
        output = f"{proc.stdout}\n{proc.stderr}"
        last = (report, output)
        if _find_preflight(report):
            return report, output
    if timeouts and not last[1]:
        _require(
            False,
            f"the harness preflight HUNG instead of reporting: {'; '.join(timeouts)}",
        )
    return last


def _walk(node: Any, path: tuple[str, ...] = ()) -> list[tuple[tuple[str, ...], Any]]:
    found: list[tuple[tuple[str, ...], Any]] = []
    # TF-4/FBR-7 root cause: container nodes (dicts/lists) were never
    # yielded themselves, only their leaves — so _missing_entry could never
    # find the per-capability entry DICT and every run silently fell into
    # the weak whole-report fallback. Containers are yielded too (non-root).
    if isinstance(node, dict):
        if path:
            found.append((path, node))
        for key, value in node.items():
            found.append((path + (str(key),), value))
            found.extend(_walk(value, path + (str(key),)))
    elif isinstance(node, list):
        if path:
            found.append((path, node))
        for index, value in enumerate(node):
            found.extend(_walk(value, path + (str(index),)))
    return found


def _find_preflight(report: dict[str, Any]) -> dict[str, Any]:
    for path, value in _walk(report):
        if path and re.search(r"preflight", path[-1], re.I) and isinstance(value, dict):
            return value
    return {}


def _strings(node: Any) -> list[str]:
    out: list[str] = []
    if isinstance(node, str):
        out.append(node)
    elif isinstance(node, dict):
        for key, value in node.items():
            out.extend(_strings(value))
    elif isinstance(node, list):
        for value in node:
            out.extend(_strings(value))
    return out


def _mentions(node: Any, tokens: list[str]) -> bool:
    haystack = " ".join(_strings(node)).lower()
    return any(token.lower() in haystack for token in tokens)


def _suites(node: Any) -> set[str]:
    return {text for text in _strings(node) if text in ROSTER_NAMES}


def _is_missing_marker(node: Any) -> bool:
    if isinstance(node, bool):
        return node is False
    if isinstance(node, str):
        return bool(
            re.search(
                r"missing|absent|unavail|lacking|not\s+installed|not\s+found",
                node,
                re.I,
            )
        )
    return False


def _missing_entry(preflight: dict[str, Any], capability: str) -> dict[str, Any] | None:
    """The preflight entry that reports `capability` as missing."""
    tokens = CAPABILITY_TOKENS[capability]
    candidates: list[tuple[tuple[str, ...], dict[str, Any]]] = []
    for path, value in _walk(preflight):
        if not isinstance(value, dict):
            continue
        path_text = " ".join(path).lower()
        subtree_text = " ".join(_strings(value)).lower()
        key_text = f"{path_text} {subtree_text}"
        if not any(token.lower() in key_text for token in tokens):
            continue
        marked = any(
            MISSING_KEY_RE.search(segment) for segment in path
        ) or _is_missing_marker(value)
        if not marked:
            continue
        candidates.append((path, value))
    if not candidates:
        return None
    # The most specific entry wins: an ancestor that merely mentions the
    # capability must not stand in for the entry that reports it missing.
    candidates.sort(key=lambda item: len(item[0]), reverse=True)
    return candidates[0][1]


def _is_blocked(report: dict[str, Any]) -> bool:
    for path, value in _walk(report):
        if not path:
            continue
        if re.search(r"blocked", path[-1], re.I) and value not in (
            False,
            None,
            0,
            "",
            [],
        ):
            return True
        if isinstance(value, str) and re.fullmatch(r"blocked", value.strip(), re.I):
            return True
    return False


def _executed_gates(report: dict[str, Any]) -> list[str]:
    executed: list[str] = []
    gates = report.get("gates")
    if isinstance(gates, list):
        for gate in gates:
            if not isinstance(gate, dict):
                continue
            status = str(gate.get("status", "")).lower()
            if status in {"pass", "passed", "failed", "fail"}:
                executed.append(str(gate.get("name", "(unnamed)")))
            elif isinstance(gate.get("exitCode"), int):
                executed.append(str(gate.get("name", "(unnamed)")))
    return executed


@pytest.fixture(scope="module")
def complete_preflight(
    tmp_path_factory: pytest.TempPathFactory,
) -> tuple[dict[str, Any], str]:
    return _preflight(None, tmp_path_factory.mktemp("preflight-complete"))


def test_the_harness_exposes_a_windows_preflight(
    complete_preflight: tuple[dict[str, Any], str]
) -> None:
    report, output = complete_preflight
    preflight = _find_preflight(report)
    _require(
        bool(preflight),
        "the harness report does not expose the preflight results "
        f"(report keys: {sorted(report)}); output was:\n{output}",
    )


def test_a_complete_capability_matrix_is_not_blocked(
    complete_preflight: tuple[dict[str, Any], str]
) -> None:
    report, output = complete_preflight
    _require(
        not _is_blocked(report),
        f"a complete capability matrix must not be blocked; report was:\n{json.dumps(report)}",
    )


@pytest.mark.parametrize("capability", CAPABILITIES)
def test_a_missing_prerequisite_is_named_with_the_suites_it_affects(
    capability: str, tmp_path: Path
) -> None:
    case_dir = tmp_path / f"preflight-{capability}"
    case_dir.mkdir(parents=True, exist_ok=True)
    report, output = _preflight(capability, case_dir)
    preflight = _find_preflight(report)
    _require(
        bool(preflight), f"the harness report exposes no preflight results:\n{output}"
    )
    _require(
        _is_blocked(report),
        f"a missing {capability} must block the verdict; report was:\n{json.dumps(report)}",
    )
    entry = _missing_entry(preflight, capability)
    if entry is not None:
        suites = _suites(entry)
        _require(
            bool(suites),
            f"the preflight must name the suite(s) the missing {capability} affects; "
            f"entry was:\n{json.dumps(entry)}",
        )
        if capability == "npm":
            _require(
                bool(suites & set(NPM_SUITES)),
                f"the missing npm must affect an npm-run suite; affected: {sorted(suites)}",
            )
        if capability == "python-import":
            _require(
                bool(suites & set(PYTHON_SUITES)),
                f"the missing python import must affect a python-run suite; affected: {sorted(suites)}",
            )
        return
    # Fallback: the preflight names the capability only in the difference
    # between the complete matrix and the matrix with the capability missing.
    baseline_dir = tmp_path / f"preflight-{capability}-baseline"
    baseline_dir.mkdir(parents=True, exist_ok=True)
    complete, _ = _preflight(None, baseline_dir)
    complete_preflight = _find_preflight(complete)
    _require(
        _mentions(preflight, CAPABILITY_TOKENS[capability]),
        f"the preflight does not name the missing {capability}:\n{json.dumps(preflight)}",
    )
    _require(
        not _mentions(complete_preflight, CAPABILITY_TOKENS[capability]),
        f"the preflight names {capability} even when the capability matrix is complete, "
        "so the report cannot distinguish a missing prerequisite",
    )
    # TF-4/FBR-7: an unrelated roster-name echo (e.g. a plannedGates list)
    # is PRESENT IN BOTH REPORTS — the complete-matrix baseline echoes the
    # same constant roster — while a real affected-suite listing appears
    # only in the missing-capability run. Bind the affected set to that
    # diff instead of the whole document.
    affected = _suites(report) - _suites(complete)
    _require(
        bool(affected),
        f"the preflight must name the suite(s) the missing {capability} affects "
        f"(suites present in the missing run but absent from the complete-matrix "
        f"baseline — a constant roster echo does not count)",
    )


def test_a_blocked_full_run_executes_no_gate_and_withholds_the_verdict(
    tmp_path: Path,
) -> None:
    report_path = tmp_path / "blocked-run.json"
    proc = _run(
        [
            "--only",
            "contract-battery",
            "--capabilities",
            _matrix("npm"),
            "--report",
            str(report_path),
        ],
        timeout=180,
    )
    report = _parse_report(proc, report_path)
    output = f"{proc.stdout}\n{proc.stderr}"
    _require(
        proc.returncode != 0,
        f"a run with a missing prerequisite must not report success (exit {proc.returncode}):\n{output}",
    )
    _require(
        _is_blocked(report),
        f"the report does not declare a blocked state:\n{json.dumps(report)}",
    )
    _require(
        report.get("allGreen") is not True,
        f"a blocked run reported allGreen:\n{json.dumps(report)}",
    )
    executed = _executed_gates(report)
    _require(
        not executed,
        f"the harness executed {executed} although the preflight was blocked; "
        "the prerequisite must be identified BEFORE execution",
    )
