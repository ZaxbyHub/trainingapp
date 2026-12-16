"""AC-447.2 (issue #447) — a failed full run and a passing subset retry with
different environment identities must not be pooled into a green verdict, and
the environment may only be marked passed by a separate complete supported run
whose commit, environment and dependency identity match.

RED at base, GREEN after the fix.

At base scripts/quality-harness.mjs emits {ranAt, gates[], stoppedAt,
allGreen}: a green report over a SUBSET of gates is indistinguishable from a
green full run, the report carries no environment identity at all, and
nothing refuses to pool two attempts that ran in different environments. There
is no scripts/record-validation-roster.mjs and no windows-roster.json.

This spec drives the real harness and the real roster producer over synthetic
ATTEMPT documents that are derived from a real harness report, so the shape of
the attempt records is the harness's own.

Contract this spec freezes for the fix (the implementer conforms to it):
  * scripts/record-validation-roster.mjs exists and exposes:
      --attempts <a.json,b.json> --out <roster.json>
          builds windows-roster.json from the given harness attempt reports,
          and exits non-zero (refusing to promote) when the attempts do not
          share one environment identity or when the roster is incomplete;
      --validate <roster.json>
          validates a roster document and exits non-zero when a suite binding
          is missing or a partial roster is presented as a full one.
  * The harness report records the environment identity of the attempt (the
    head, the guest image and the dependency fingerprints) so two attempts can
    be compared.
  * windows-roster.json binds every suite to the head, the guest image, the
    dependencies, the selected cases, the native exit, the verdict and the
    cleanup evidence.
"""

from __future__ import annotations

import copy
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
ROSTER_PRODUCER = REPO / "scripts" / "record-validation-roster.mjs"
TAG = "AC-447.2-suite-receipts"
NODE = shutil.which("node")

# The identity fields of an attempt. Mutating them produces a second,
# differently-configured environment for the same suites.
IDENTITY_KEY_RE = re.compile(
    r"head|commit|sha|digest|fingerprint|guest|image|environment|identity|depend|"
    r"toolchain|runtime|platform|profile|version|attempt|node|npm|python",
    re.I,
)
# Keys that are NOT identity even though they may sit next to identity fields.
NEVER_MUTATE = {
    "name",
    "suite",
    "gate",
    "cmd",
    "command",
    "status",
    "verdict",
    "note",
    "tail",
}

SUITE_BINDINGS = {
    "head": r"head|commit|sha",
    "guest image": r"guest|image",
    "dependencies": r"depend",
    "selected cases": r"case|selected",
    "native exit": r"exit",
    "verdict": r"verdict|status|result",
    "cleanup": r"cleanup|clean",
}

POSITIVE_VERDICTS = {"passed", "pass", "green", "ok", "success", "supported"}


def _require(condition: bool, detail: str) -> None:
    if not condition:
        raise AssertionError(f"{TAG}: {detail}")


def _run(argv: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    return subprocess.run(
        [NODE or "node", *argv],
        cwd=REPO,
        capture_output=True,
        text=True,
        timeout=timeout,
        env=env,
    )


def _roster() -> list[tuple[str, str]]:
    proc = _run([str(HARNESS), "--list"], timeout=120)
    _require(proc.returncode == 0, f"the harness --list failed: {proc.stderr}")
    entries = []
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


def _real_attempt(tmp_path: Path) -> dict[str, Any]:
    """A real harness report, used as the shape template for the attempts."""
    report_path = tmp_path / "real-attempt.json"
    proc = _run(
        [
            str(HARNESS),
            "--only",
            "contract-battery",
            "--report",
            str(report_path),
        ]
    )
    _require(
        report_path.is_file(),
        f"the harness did not write an attempt report: {proc.stdout}\n{proc.stderr}",
    )
    report = json.loads(report_path.read_text(encoding="utf-8"))
    _require(
        isinstance(report.get("gates"), list) and report["gates"],
        f"the harness report carries no gate results: {json.dumps(report)}",
    )
    return report


HEAD_KEY_RE = re.compile(r"head|commit|sha", re.I)


def _mutate_identity(
    node: Any, marker: str, counter: list[int], markers: dict[str, str] | None = None
) -> Any:
    if isinstance(node, dict):
        out: dict[str, Any] = {}
        for key, value in node.items():
            if key in NEVER_MUTATE:
                out[key] = value
            elif isinstance(value, str) and IDENTITY_KEY_RE.search(key):
                counter[0] += 1
                out[key] = f"{marker}-{counter[0]:04d}"
                if markers is not None and HEAD_KEY_RE.search(key):
                    markers["head"] = out[key]
            elif isinstance(value, (dict, list)) and IDENTITY_KEY_RE.search(key):
                out[key] = _mutate_identity(value, marker, counter, markers)
            else:
                out[key] = value
        return out
    if isinstance(node, list):
        return [_mutate_identity(item, marker, counter, markers) for item in node]
    if isinstance(node, str):
        counter[0] += 1
        return f"{marker}-{counter[0]:04d}"
    return node


def _gates_for(
    names: list[str], template: dict[str, Any], status: str, exit_code: int
) -> list[dict[str, Any]]:
    gates = []
    for name in names:
        gate = copy.deepcopy(template)
        gate["name"] = name
        gate["status"] = status
        if "exitCode" in gate:
            gate["exitCode"] = exit_code
        if "verdict" in gate:
            gate["verdict"] = status
        gates.append(gate)
    return gates


def _failed_full_attempt(
    base: dict[str, Any], markers: dict[str, str] | None = None
) -> dict[str, Any]:
    attempt = copy.deepcopy(base)
    template = attempt["gates"][0]
    attempt["gates"] = _gates_for(ROSTER_NAMES, template, "failed", 1)
    attempt["allGreen"] = False
    attempt["stoppedAt"] = ROSTER_NAMES[0]
    return _mutate_identity(attempt, "ENV-ALPHA", [0], markers)


def _passing_subset_attempt(base: dict[str, Any]) -> dict[str, Any]:
    attempt = copy.deepcopy(base)
    template = copy.deepcopy(attempt["gates"][0])
    template["status"] = "pass"
    if "exitCode" in template:
        template["exitCode"] = 0
    if "verdict" in template:
        template["verdict"] = "pass"
    attempt["gates"] = [template]
    attempt["allGreen"] = True
    attempt["stoppedAt"] = None
    return _mutate_identity(attempt, "ENV-BRAVO", [0])


def _complete_matching_attempt(failed: dict[str, Any]) -> dict[str, Any]:
    """A separate complete supported run with the SAME environment identity."""
    attempt = copy.deepcopy(failed)
    template = copy.deepcopy(attempt["gates"][0])
    attempt["gates"] = _gates_for(ROSTER_NAMES, template, "pass", 0)
    attempt["allGreen"] = True
    attempt["stoppedAt"] = None
    return attempt


def _complete_mismatched_attempt(failed: dict[str, Any]) -> dict[str, Any]:
    """A complete supported run that ran in a DIFFERENT environment."""
    attempt = _complete_matching_attempt(failed)
    return _mutate_identity(attempt, "ENV-CHARLIE", [0])


def _write(path: Path, payload: Any) -> Path:
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


def _produce_roster(attempts: list[Path], out: Path) -> subprocess.CompletedProcess:
    _require(
        ROSTER_PRODUCER.is_file(),
        "scripts/record-validation-roster.mjs does not exist",
    )
    return _run(
        [
            str(ROSTER_PRODUCER),
            "--attempts",
            ",".join(str(path) for path in attempts),
            "--out",
            str(out),
        ]
    )


def _walk(node: Any) -> list[Any]:
    found = [node]
    if isinstance(node, dict):
        for value in node.values():
            found.extend(_walk(value))
    elif isinstance(node, list):
        for value in node:
            found.extend(_walk(value))
    return found


def _candidate_suite_lists(roster: Any) -> list[list[dict[str, Any]]]:
    """Every list whose items each name a rostered suite."""
    candidates: list[list[dict[str, Any]]] = []
    for node in _walk(roster):
        if not isinstance(node, list) or not node:
            continue
        if not all(isinstance(item, dict) for item in node):
            continue
        if all(
            any(
                isinstance(value, str) and value in ROSTER_NAMES
                for value in item.values()
            )
            for item in node
        ):
            candidates.append(node)
    return candidates


def _suite_entries(roster: Any) -> list[dict[str, Any]]:
    """The roster's suite list: the candidate list whose items carry the
    bindings. A retained attempt's own gate list is not the roster."""
    candidates = _candidate_suite_lists(roster)
    if not candidates:
        return []
    scored = []
    for candidate in candidates:
        bound = sum(
            1
            for item in candidate
            if all(
                any(re.search(pattern, key, re.I) for key in item)
                for pattern in SUITE_BINDINGS.values()
            )
        )
        scored.append((bound, len(candidate), candidate))
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return scored[0][2]


def _verdict_values(roster: Any) -> list[str]:
    """Verdict-like values, ignoring the retained attempt receipts."""
    values: list[str] = []

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if re.search(r"attempt|receipt|history|evidence|retention", key, re.I):
                    continue
                if isinstance(value, str) and re.search(
                    r"verdict|status|result", key, re.I
                ):
                    values.append(value.strip().lower())
                else:
                    walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(roster)
    return values


@pytest.fixture(scope="module")
def attempts(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    base_dir = tmp_path_factory.mktemp("attempts")
    base = _real_attempt(base_dir)
    markers: dict[str, str] = {}
    failed = _failed_full_attempt(base, markers)
    subset = _passing_subset_attempt(base)
    complete = _complete_matching_attempt(failed)
    mismatched = _complete_mismatched_attempt(failed)
    return {
        "base": base,
        "head_marker": markers.get("head"),
        "failed": _write(base_dir / "failed-full.json", failed),
        "subset": _write(base_dir / "passing-subset.json", subset),
        "complete": _write(base_dir / "complete-matching.json", complete),
        "mismatched": _write(base_dir / "complete-mismatched.json", mismatched),
        "failed_doc": failed,
    }


def test_a_failed_full_run_and_a_differently_configured_subset_retry_are_not_pooled(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["subset"]], roster_path)
    output = f"{proc.stdout}\n{proc.stderr}"
    _require(
        proc.returncode != 0,
        f"pooling a failed full run with a differently configured subset retry must be refused "
        f"(exit {proc.returncode}):\n{output}",
    )
    retained = output
    if roster_path.is_file():
        retained += roster_path.read_text(encoding="utf-8")
    _require(
        "ENV-ALPHA" in retained and "ENV-BRAVO" in retained,
        "both native results must be retained; the refusal output did not mention both attempts:\n"
        f"{retained}",
    )
    if roster_path.is_file():
        roster = json.loads(roster_path.read_text(encoding="utf-8"))
        positives = [
            value for value in _verdict_values(roster) if value in POSITIVE_VERDICTS
        ]
        _require(
            not positives,
            f"a refused pooling must not record a passed verdict, found {positives}",
        )


def test_a_complete_run_in_a_different_environment_does_not_pass_the_environment(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    """The only reason to refuse here is the environment identity: both
    attempts are complete and green, but they ran in different environments."""
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["mismatched"]], roster_path)
    output = f"{proc.stdout}\n{proc.stderr}"
    _require(
        proc.returncode != 0,
        f"a complete run in a different environment must not pass the environment under test "
        f"(exit {proc.returncode}):\n{output}",
    )
    retained = output
    if roster_path.is_file():
        retained += roster_path.read_text(encoding="utf-8")
    _require(
        "ENV-ALPHA" in retained and "ENV-CHARLIE" in retained,
        "both native results must be retained; the refusal did not mention both attempts:\n"
        f"{retained}",
    )
    if roster_path.is_file():
        roster = json.loads(roster_path.read_text(encoding="utf-8"))
        positives = [
            value for value in _verdict_values(roster) if value in POSITIVE_VERDICTS
        ]
        _require(
            not positives,
            f"a refused pooling must not record a passed verdict, found {positives}",
        )


def test_a_complete_run_with_matching_identity_marks_the_environment_passed(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["complete"]], roster_path)
    output = f"{proc.stdout}\n{proc.stderr}"
    _require(
        proc.returncode == 0,
        f"a complete supported run with matching identity must be accepted (exit {proc.returncode}):\n{output}",
    )
    _require(
        roster_path.is_file(),
        f"the roster producer wrote no windows-roster.json:\n{output}",
    )
    roster = json.loads(roster_path.read_text(encoding="utf-8"))
    positives = [
        value for value in _verdict_values(roster) if value in POSITIVE_VERDICTS
    ]
    _require(
        bool(positives),
        f"the roster does not mark the environment passed: {json.dumps(roster)}",
    )


def test_the_roster_binds_every_suite_to_its_evidence(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["complete"]], roster_path)
    _require(
        proc.returncode == 0,
        f"the roster producer refused the complete run:\n{proc.stderr}",
    )
    roster = json.loads(roster_path.read_text(encoding="utf-8"))
    entries = _suite_entries(roster)
    _require(
        bool(entries), f"the roster records no suite entries: {json.dumps(roster)}"
    )
    bound = set()
    for entry in entries:
        names = [
            value
            for value in entry.values()
            if isinstance(value, str) and value in ROSTER_NAMES
        ]
        suite = names[0]
        bound.add(suite)
        for binding, pattern in SUITE_BINDINGS.items():
            _require(
                any(re.search(pattern, key, re.I) for key in entry),
                f"the roster entry for {suite} does not bind the {binding}: {sorted(entry)}",
            )
    missing = [name for name in ROSTER_NAMES if name not in bound]
    _require(
        not missing,
        f"the roster does not bind every suite; missing {missing} (bound: {sorted(bound)})",
    )
    heads = [
        value
        for entry in entries
        for key, value in entry.items()
        if isinstance(value, str) and re.search(r"head|commit|sha", key, re.I)
    ]
    _require(
        not any("ENV-CHARLIE" in value for value in heads),
        f"the roster must not bind the head of the differently configured environment: {heads}",
    )
    head_marker = attempts.get("head_marker")
    if head_marker:
        _require(
            any(head_marker in value for value in heads),
            f"the roster must bind the head of the environment under test, found {heads}",
        )


def test_a_partial_roster_promoted_to_full_is_rejected(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["complete"]], roster_path)
    _require(
        proc.returncode == 0,
        f"the roster producer refused the complete run:\n{proc.stderr}",
    )
    roster = json.loads(roster_path.read_text(encoding="utf-8"))

    # Positive control: the complete roster validates.
    accepted = _run([str(ROSTER_PRODUCER), "--validate", str(roster_path)])
    _require(
        accepted.returncode == 0,
        f"a complete roster must validate (exit {accepted.returncode}):\n{accepted.stdout}{accepted.stderr}",
    )

    # Drop one suite from the roster and present the remainder as a full one.
    mutated = copy.deepcopy(roster)
    suite_list = _suite_entries(mutated)
    _require(
        len(suite_list) >= 2,
        f"could not find the suite list in the roster: {json.dumps(roster)}",
    )
    suite_list.pop()
    for node in _walk(mutated):
        if isinstance(node, dict):
            for key, value in list(node.items()):
                if re.search(r"complete|full|scope|coverage|level|kind", key, re.I):
                    if isinstance(value, bool):
                        node[key] = True
                    elif isinstance(value, str):
                        node[key] = "full"

    partial_path = _write(tmp_path / "partial-roster.json", mutated)
    proc = _run([str(ROSTER_PRODUCER), "--validate", str(partial_path)])
    _require(
        proc.returncode != 0,
        f"a partial roster presented as full must be rejected (exit {proc.returncode}):\n{proc.stdout}",
    )


def test_a_tampered_retained_attempt_binding_is_rejected(
    attempts: dict[str, Any], tmp_path: Path
) -> None:
    """R20-F1: the full-binding recompute must reject a roster whose suite
    entries no longer match ANY retained attempt — the earlier guards
    (pooling, identity, roster length) do not cover these fields, so only a
    direct tamper discriminates the recompute."""
    roster_path = tmp_path / "windows-roster.json"
    proc = _produce_roster([attempts["failed"], attempts["complete"]], roster_path)
    _require(
        proc.returncode == 0,
        f"the roster producer refused the complete run:\n{proc.stderr}",
    )
    roster = json.loads(roster_path.read_text(encoding="utf-8"))

    # Positive control: the untouched roster validates.
    accepted = _run([str(ROSTER_PRODUCER), "--validate", str(roster_path)])
    _require(
        accepted.returncode == 0,
        f"a complete roster must validate (exit {accepted.returncode}):\n{accepted.stdout}{accepted.stderr}",
    )

    # Tamper ONE attempt-derived binding (selectedCases) on every suite
    # entry, leaving roster length, completeness markers, attemptId, head,
    # verdicts and exit codes untouched — the tamper must be invisible to
    # every guard upstream of the full-binding recompute.
    mutated = copy.deepcopy(roster)
    entries = _suite_entries(mutated)
    _require(
        bool(entries),
        f"could not find the suite list in the roster: {json.dumps(roster)}",
    )
    for entry in entries:
        for key in list(entry):
            if key == "selectedCases":
                entry[key] = ["TAMPERED-CASE"]
    tampered_path = _write(tmp_path / "tampered-roster.json", mutated)
    proc = _run([str(ROSTER_PRODUCER), "--validate", str(tampered_path)])
    _require(
        proc.returncode != 0,
        f"a roster whose selectedCases no longer match any retained attempt must be rejected (exit {proc.returncode}):\n{proc.stdout}{proc.stderr}",
    )
