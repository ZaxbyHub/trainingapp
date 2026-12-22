"""Guard: a workflow must run each check in contracts/tests (issue #526).

pytest does not collect contracts/, and scripts/check_test_collection.py
ignores it, so a check there runs only when a workflow step names it. Two
checks failed unseen because no step did. Each file under contracts/tests, JSON
data excepted, must be an argument of a workflow `run` command, or be in
NOT_A_CHECK with a reason.
"""

from __future__ import annotations

import copy
import re
import shlex
from pathlib import Path

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
CHECKS_DIR = REPO_ROOT / "contracts" / "tests"
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"

MIGRATE = "contracts/tests/store-interop/migrate.py"
V6_TEST = "contracts/tests/test_store_v6_migration.py"

NOT_A_CHECK = {
    "contracts/tests/gen-diagnostics-redaction-vectors.mjs": "writes test vectors",
    "contracts/tests/gen-pack-signature-vectors.mjs": "writes test vectors",
    "contracts/tests/store-interop/interop_node.mjs": "started by run_interop.py",
    "contracts/tests/store-interop/normalize_search.py": "module that migrate.py imports",
}

# The only pytest options that a step here can use. Others, such as
# --collect-only, --setup-only and -k, can make pytest skip the check.
PYTEST_OPTIONS = {"-q", "-v", "-x"}


def _check_files() -> list[str]:
    return sorted(
        path.relative_to(REPO_ROOT).as_posix()
        for path in CHECKS_DIR.rglob("*")
        if path.is_file() and path.suffix != ".json" and "__pycache__" not in path.parts
    )


def _load_workflows() -> dict[str, dict]:
    paths = sorted([*WORKFLOWS_DIR.glob("*.yml"), *WORKFLOWS_DIR.glob("*.yaml")])
    return {p.name: yaml.safe_load(p.read_text(encoding="utf-8")) for p in paths}


def _blocking(node: dict) -> bool:
    """False for a job or step that never runs or whose failure is ignored."""
    condition = str(node.get("if", "")).lower().replace(" ", "")
    never_runs = condition in ("false", "${{false}}")
    return not never_runs and node.get("continue-on-error", False) is False


def _commands(workflows: dict[str, dict]) -> list[list[str]]:
    """Each command line of each blocking step, as tokens without comments."""
    commands = []
    for workflow in workflows.values():
        for job in workflow["jobs"].values():
            if not _blocking(job):
                continue
            for step in job.get("steps", []):
                if not _blocking(step):
                    continue
                run = re.sub(r"\\\n", " ", str(step.get("run", "")))
                for line in run.splitlines():
                    try:
                        tokens = shlex.split(line, comments=True)
                    except ValueError:  # one line of a multi-line string
                        continue
                    if tokens:
                        commands.append(tokens)
    return commands


def _starts(command: list[str], check: str) -> bool:
    """True for `python <check>`, `node <check>` and `[python -m] pytest <check>`.

    False for `echo <check>`, for a pytest option not in PYTEST_OPTIONS, and for a
    line with `|`, `;` or `&`, which can hide a failure (`<check> || true`). Also
    False for `python <check>` if the file has no __main__ block: no test runs.
    """
    if any(re.search(r"[|;&]", token) for token in command):
        return False
    if command[0] in ("python", "python3") and command[1:3] == ["-m", "pytest"]:
        command = command[2:]
    if command[0] == "pytest":
        options = {token for token in command[1:] if token.startswith("-")}
        return check in command[1:] and options <= PYTEST_OPTIONS
    if command[1:2] != [check]:
        return False
    if command[0] in ("python", "python3"):
        return "__main__" in (REPO_ROOT / check).read_text(encoding="utf-8")
    return command[0] == "node"


def _missing(checks: list[str], workflows: dict[str, dict]) -> list[str]:
    commands = _commands(workflows)
    missing = []
    for check in checks:
        if check in NOT_A_CHECK:
            continue
        own = [command for command in commands if _starts(command, check)]
        if not own:
            missing.append(check)
            continue
        # A self-test behind a flag runs only when a step passes that flag.
        source = (REPO_ROOT / check).read_text(encoding="utf-8")
        for flag in sorted(
            set(re.findall(r'"(--selftest[a-z-]*)" in sys\.argv', source))
        ):
            if not any(flag in command for command in own):
                missing.append(f"{check} {flag}")
    return missing


def _without_step(workflows: dict[str, dict], text: str) -> dict[str, dict]:
    edited = copy.deepcopy(workflows)
    removed = 0
    for workflow in edited.values():
        for job in workflow["jobs"].values():
            steps = job.get("steps", [])
            kept = [
                s for s in steps if not str(s.get("run", "")).strip().endswith(text)
            ]
            removed += len(steps) - len(kept)
            if steps:
                job["steps"] = kept
    assert removed, f"no workflow step ends with {text!r}"
    return edited


def test_each_contract_check_runs_in_a_workflow():
    missing = _missing(_check_files(), _load_workflows())
    assert not missing, (
        "no workflow step runs these files. Add a step (the store-interop job in "
        "desktop-build.yml has the tools), or add the file to NOT_A_CHECK with a "
        f"reason. _starts gives the accepted commands: {missing}"
    )


def test_exemptions_name_existing_files():
    assert set(NOT_A_CHECK) <= set(_check_files())


@pytest.mark.parametrize(
    "step_end,expected",
    [
        (f"{V6_TEST} -q", V6_TEST),
        (f"{MIGRATE} --selftest", f"{MIGRATE} --selftest"),
        (f"{MIGRATE} --selftest-corrupt", f"{MIGRATE} --selftest-corrupt"),
    ],
)
def test_guard_names_a_check_whose_step_is_removed(step_end, expected):
    workflows = _without_step(_load_workflows(), step_end)
    assert _missing(_check_files(), workflows) == [expected]


@pytest.mark.parametrize(
    "step",
    [
        {"run": f"# python {V6_TEST}"},
        {"run": f"echo {V6_TEST}"},
        {"run": f"python -m pytest {V6_TEST} || true"},
        {"run": f"python -m pytest {V6_TEST} -q; true"},
        {"run": f"python -m pytest {V6_TEST} | tee log.txt"},
        {"run": f"python -m pytest {V6_TEST} &"},
        {"run": f"python -m pytest {V6_TEST} -q&"},
        {"run": f"python -m pytest --collect-only {V6_TEST} -q"},
        {"run": f"pytest {V6_TEST} --co"},
        {"run": f"pytest --setup-only {V6_TEST}"},
        {"run": f"pytest {V6_TEST} -k nothing"},
        {"run": f"pytest {V6_TEST} --help"},
        {"run": f"python -m py_compile {V6_TEST}"},
        {"run": f"python {V6_TEST}"},
        {"name": V6_TEST, "run": "python other.py"},
        {"with": {"key": f"hashFiles('{V6_TEST}')"}},
        {"run": f"python -m pytest {V6_TEST}", "continue-on-error": True},
        {"run": f"python -m pytest {V6_TEST}", "if": "${{ false }}"},
    ],
)
def test_guard_does_not_accept_a_mention_or_a_disabled_step(step):
    workflows = {"example.yml": {"jobs": {"example": {"steps": [step]}}}}
    assert _missing([V6_TEST], workflows) == [V6_TEST]


@pytest.mark.parametrize("run", [f"python -m pytest {V6_TEST} -q", f"pytest {V6_TEST}"])
def test_guard_accepts_a_step_that_runs_the_check(run):
    workflows = {"example.yml": {"jobs": {"example": {"steps": [{"run": run}]}}}}
    assert _missing([V6_TEST], workflows) == []


def test_guard_names_a_new_file():
    new = "contracts/tests/test_new_contract.py"
    assert _missing([new], _load_workflows()) == [new]
