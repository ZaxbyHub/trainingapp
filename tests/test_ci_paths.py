"""Guardrail tests for CI path scoping (issue #87, Phase 4.2).

Pins three things the frozen acceptance checks cannot see on their own
(plan-critic round-1 F7 / round-2 M1-M2):

1. Classifier decisions, including the three-way python semantics
   (positive / safe-false / unknown->true) and the mixed-set rule.
2. Workflow wiring: every non-``changes`` job in test.yml, web-ui.yml and
   conformance.yml carries the fail-safe condition
   ``if: ${{ !cancelled() && needs.changes.outputs.<exact bucket> != 'false' }}``
   with the bucket this map expects.
3. Required-context provenance: every context listed in the README's
   required-checks table equals a job name in one of the unfiltered
   workflows, and no job name carries the truncated ``(issue`` tail an
   unquoted ``#`` produces.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
CI_PATHS = REPO_ROOT / "scripts" / "ci_paths.py"
WORKFLOWS = REPO_ROOT / ".github" / "workflows"

sys.path.insert(0, str(REPO_ROOT / "scripts"))
import ci_paths  # noqa: E402


def _decide(bucket: str, files: list[str]) -> bool:
    return ci_paths.decide(bucket, files)


# ---------------------------------------------------------------------------
# 1. Classifier decision pins
# ---------------------------------------------------------------------------

PYTHON_TRUE = [
    # plan-critic round-1 F2: verified matrix inputs the original map missed
    "docs/training-player.md",
    "INSTALL.md",
    "desktop/e2e/fixtures/storyline-nav/FIXTURE_CONTRACT.md",
    "contracts/pack.schema.json",
    # implementation-review round-1 F2: desktop files the ADR-0002 guardrail
    # tests _load() directly
    "desktop/main/index.ts",
    "desktop/electron-builder.yml",
    # implementation-review round-1 F3: the required-checks table the
    # provenance pin reads
    ".github/workflows/README.md",
    # core surface
    "api_server.py",
    "rag_engine.py",
    "tests/test_a.py",
    "tests/integration/test_api_integration.py",
    "bench/RESULTS.md",
    "bench/floors.py",
    "eval/runner.py",
    "eval/bakeoff/results/bakeoff-results.json",
    "pytest.ini",
    "requirements.txt",
    "contracts/fixtures/packs/bundled-min/pack.json",
    "contracts/api.openapi.yaml",
    "docs/adr/0002-llm-profiles.md",
    "docs/licenses.md",
    "packtool/storyline/transcribe.py",
    # gating infrastructure: workflow-only diffs pay the matrix so this
    # guardrail always runs on the files it inspects (round-2 M2)
    ".github/workflows/test.yml",
    ".github/workflows/web-ui.yml",
    ".github/workflows/conformance.yml",
    # CI-only llama-cpp-python pin consumed by the python jobs' install steps
    ".github/ci/llama-cpp-constraints.txt",
    ".github/ci/llama-cpp-wheel.txt",
    "scripts/ci_paths.py",
    "tests/test_ci_paths.py",
    # unknown files fail open, alone or mixed with safe-false files (M1)
    "newpkg/mod.py",
    "brand-new-tree/anything.txt",
    # PRR-001: storyline fixture inputs the required pack-fixture-build job
    # assembles its publish dir from (also python-positive via tests/**)
    "tests/fixtures/storyline-mini/meta.xml",
    "tests/fixtures/storyline-mini-story-html-stub.html",
]

PYTHON_FALSE = [
    "web_ui/src/lib/x.ts",
    "web_ui/package.json",
    # PRR-013: case-insensitive matching — a case-variant of a safe-false
    # tree must stay python-false
    "Web_UI/src/lib/x.ts",
    "DOCS/foo.md",
    # desktop files verified UNREAD by any pytest (impl-review round-1 audit:
    # only main/index.ts + electron-builder.yml are _load()ed, both positive)
    "desktop/preload/index.ts",
    "desktop/scripts/run-conformance-host.mjs",
    "packtool/src/y.ts",
    "packtool/docs/build-docs.md",
    "docs/foo.md",
    "CHANGELOG.md",
    "README.md",
    "audit/report.txt",
    "models/bge-small-en-v1.5/model.safetensors",
    "specs/draft.md",
    "contracts/tests/run_conformance.py",
    "app_gui.spec",
    "build.bat",
    ".github/workflows/desktop-build.yml",
    ".github/workflows/security.yml",
    ".github/ISSUE_TEMPLATE/bug.md",
]

PYTHON_SETS_TRUE = [
    # (label, files)
    ("mixed safe-false + unknown", ["docs/foo.md", "newpkg/mod.py"]),
    (
        "mixed desktop-read + python",
        ["desktop/electron-builder.yml", "api_server.py"],
    ),
    (
        "C1 RUN set",
        ["api_server.py", "tests/test_a.py", "bench/RESULTS.md", "eval/runner.py"],
    ),
]

PYTHON_SETS_FALSE = [
    ("docs-only", ["docs/foo.md", "docs/guide.md"]),
    (
        "desktop-only",
        ["desktop/preload/index.ts", "desktop/scripts/run-conformance-host.mjs"],
    ),
    ("webui-only", ["web_ui/src/lib/x.ts", "web_ui/src/app.ts"]),
    (
        "C1 SKIP set",
        [
            "web_ui/src/lib/x.ts",
            "desktop/preload/index.ts",
            "packtool/src/y.ts",
            "docs/foo.md",
        ],
    ),
]


@pytest.mark.parametrize("path", PYTHON_TRUE)
def test_python_positive_or_unknown(path):
    assert _decide("python", [path]) is True


@pytest.mark.parametrize("path", PYTHON_FALSE)
def test_python_safe_false(path):
    assert _decide("python", [path]) is False


@pytest.mark.parametrize("label,files", PYTHON_SETS_TRUE)
def test_python_sets_true(label, files):
    assert _decide("python", files) is True, label


@pytest.mark.parametrize("label,files", PYTHON_SETS_FALSE)
def test_python_sets_false(label, files):
    assert _decide("python", files) is False, label


def test_python_empty_diff_fails_open():
    assert _decide("python", []) is True


@pytest.mark.parametrize(
    "bucket,files,expected",
    [
        ("webui", ["web_ui/src/lib/x.ts"], True),
        ("webui", ["contracts/api.openapi.yaml"], True),
        ("webui", [".github/workflows/web-ui.yml"], True),
        ("webui", ["api_server.py", "tests/test_a.py"], False),
        # FC9: the desktop twins desktop-twin-drift.test.ts pins (run by the
        # required web-ui job) must trigger it on a desktop-only diff
        ("webui", ["desktop/main/security/csp.ts"], True),
        ("webui", ["desktop/main/protocol.ts"], True),
        ("webui", ["desktop/main/backend/packs/pack-archive-rules.ts"], True),
        ("webui", ["desktop/main/index.ts", "desktop/main/backend/server.ts"], False),
        # PR 144 F9: the corpus-vs-generator test runs in the required web-ui
        # job, so a generator or corpus edit must trigger it
        ("webui", ["contracts/tests/gen-pack-signature-vectors.mjs"], True),
        ("webui", ["contracts/pack-signature-vectors.json"], True),
        # issue #276 AC8: a vendored SheetJS tarball change must run the jobs
        # that parse workbooks with it (web-ui extractor + packtool builds)
        ("webui", ["vendor/sheetjs/xlsx-0.20.3.tgz"], True),
        ("webui", ["vendor/README.md"], True),
        ("pack", ["vendor/sheetjs/xlsx-0.20.3.tgz"], True),
        ("pack", ["vendor/sheetjs/"], True),
        # a tarball-only diff still keeps the python bucket fail-open (unknown
        # path): tests/test_vendored_xlsx.py reads the tarball itself
        ("python", ["vendor/sheetjs/xlsx-0.20.3.tgz"], True),
        ("conformance", ["contracts/api.openapi.yaml", "api_server.py"], True),
        ("conformance", ["contracts/tests/run_conformance.py"], True),
        ("conformance", ["web_ui/src/lib/x.ts"], False),
        # lockstep fail-open with the python bucket (round-2 note 4)
        ("conformance", ["newpkg/mod.py"], True),
        # Review PRR-003: security.yml diffs must arm the REQUIRED
        # python-conformance job (the contract-family gate's external
        # defender runs there) without dragging the informational python
        # matrix along (security.yml stays python-safe-false).
        ("conformance", [".github/workflows/security.yml"], True),
        ("python", [".github/workflows/security.yml"], False),
        ("pack", ["packtool/src/x.ts", "contracts/pack.schema.json"], True),
        ("pack", ["contracts/fixtures/source-docs/a.md"], True),
        ("pack", ["web_ui/src/lib/x.ts"], False),
        ("pack", ["tests/test_a.py"], False),
        # PRR-001: the pack job's storyline fixture inputs must trigger it
        ("pack", ["tests/fixtures/storyline-mini/meta.xml"], True),
        ("pack", ["tests/fixtures/storyline-mini-story-html-stub.html"], True),
        # PRR-007: scoped buckets do NOT fail open on unknown paths —
        # unknown -> false is the pinned contract for webui/pack/eval
        ("webui", ["newpkg/mod.py"], False),
        ("pack", ["newpkg/mod.py"], False),
        ("eval", ["newpkg/mod.py"], False),
        # PRR-013: case variants must classify identically to their
        # lowercase forms (matching is case-insensitive)
        ("webui", ["Web_UI/src/lib/x.ts"], True),
        ("eval", ["EVAL/runner.py"], True),
        ("eval", ["eval/runner.py", "rag_engine.py"], True),
        ("eval", ["web_ui/src/lib/x.ts"], False),
        # CI llama-cpp pins feed the eval-report job's install step
        ("eval", [".github/ci/llama-cpp-constraints.txt"], True),
        ("eval", [".github/ci/llama-cpp-wheel.txt"], True),
        # Issue #526: the contract-check guard must run when a step is deleted.
        # Moved to the end with its original ID. That moved the positional IDs
        # of the 15 rows after its old place down by one; required.jsonl lists
        # the current IDs, so change it with any reorder here.
        pytest.param(
            "conformance",
            [".github/workflows/desktop-build.yml"],
            True,
            id="conformance-files21-True",
        ),
    ],
)
def test_scoped_buckets(bucket, files, expected):
    assert _decide(bucket, files) is expected


def test_cli_contract():
    """The frozen checks invoke the script as a CLI; keep that shape."""
    result = subprocess.run(
        [
            sys.executable,
            str(CI_PATHS),
            "--bucket",
            "python",
            "--files",
            "api_server.py",
        ],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert result.returncode == 0
    assert result.stdout.strip().splitlines()[-1] == "true"


def test_cli_stdin_contract():
    """The workflows invoke the classifier EXCLUSIVELY via --stdin (PRR-003):
    the stdin input mode is the production path and must stay covered."""
    for bucket, payload, expected in [
        ("python", "api_server.py\ntests/test_a.py\n", "true"),
        ("pack", "web_ui/src/lib/x.ts\n", "false"),
        ("pack", "tests/fixtures/storyline-mini/meta.xml\n", "true"),
    ]:
        result = subprocess.run(
            [sys.executable, str(CI_PATHS), "--bucket", bucket, "--stdin"],
            input=payload,
            capture_output=True,
            text=True,
            cwd=REPO_ROOT,
        )
        assert result.returncode == 0, (bucket, payload, result.stderr)
        assert result.stdout.strip().splitlines()[-1] == expected, (bucket, payload)


def test_case_insensitive_matching():
    """PRR-013: a case-only rename away from canonical casing must keep the
    scoped-bucket signal (webui true) and keep safe-false trees python-false."""
    assert _decide("webui", ["Web_UI/src/lib/x.ts"]) is True
    assert _decide("python", ["Web_UI/src/lib/x.ts"]) is False
    assert _decide("python", ["install.md"]) is True


def test_cli_rejects_unknown_bucket():
    result = subprocess.run(
        [sys.executable, str(CI_PATHS), "--bucket", "bogus", "--files", "x"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert result.returncode == 2


# ---------------------------------------------------------------------------
# 2. Workflow wiring pins
# ---------------------------------------------------------------------------

FAIL_SAFE = "!cancelled() && needs.changes.outputs."

# workflow file -> job id -> single bucket, or a tuple of buckets joined by
# an OR the wiring must carry verbatim.
EXPECTED_WIRING = {
    "test.yml": {
        "test": "python",
        "eval-report": "eval",
        "perf-thresholds": ("python", "pack"),
    },
    "web-ui.yml": {
        "web-ui": "webui",
        "web-ui-e2e": "webui",
        # issue #215 batch: pre-existing unmapped job, now classified (its
        # real wiring is needs: changes + the webui bucket) so the
        # completeness assertion below passes without pinning a falsehood.
        "web-ui-visual-baseline": "webui",
    },
    "conformance.yml": {
        "python-conformance": "conformance",
        "pack-fixture-build": "pack",
    },
}

# Issue #319 AC3: jobs whose condition runs them on EVERY push to master in
# addition to their bucket on pull requests. Deliberately a closed set: the
# polarity test pins each member to one exact condition string, and every
# other single-bucket job keeps the no-`||` pin.
PUSH_ALWAYS_JOBS = {("conformance.yml", "python-conformance")}

# Explicit unbucketed class (issue #215 batch): jobs in the bucketed workflows
# that deliberately carry NO bucket gate. Deliberately EMPTY today (review
# PRR-035: this is an escape hatch awaiting a genuinely-unbucketed job, not a
# live policy surface — the exhaustiveness direction of the completeness
# assertion is what protects the pin). Entries here lose the wiring-polarity
# assertions on purpose; keep the set disjoint from EXPECTED_WIRING.
UNBUCKETED_JOBS: dict[str, list[str]] = {
    "test.yml": [],
    "web-ui.yml": [],
    "conformance.yml": [],
}


import yaml  # noqa: E402


def _load_workflow(name: str) -> dict:
    with open(WORKFLOWS / name, encoding="utf-8") as fh:
        return yaml.safe_load(fh)


def _condition(job: dict) -> str:
    """The job ``if:`` with the ``${{ }}`` wrapper removed (a leading ``!``
    is a YAML tag indicator, so ``!cancelled()`` conditions must be wrapped)."""
    cond = str(job.get("if", "")).strip()
    if cond.startswith("${{") and cond.endswith("}}"):
        cond = cond[3:-2].strip()
    return cond


def test_perf_thresholds_stages_verified_embeddings_before_pytest():
    jobs = _load_workflow("test.yml")["jobs"]
    steps = jobs["perf-thresholds"]["steps"]
    (install,) = [
        i for i, step in enumerate(steps) if step.get("name") == "Install dependencies"
    ]
    stage = "python scripts/ci/windows-container/stage_bge.py"
    staged = [i for i, step in enumerate(steps) if step.get("run") == stage]
    assert len(staged) == 1, "stage the pinned BGE weights exactly once"
    index = staged[0]
    assert "if" not in steps[index] and not steps[index].get("continue-on-error")
    (suite,) = [
        i
        for i, step in enumerate(steps)
        if step.get("run", "").startswith("python -m pytest ")
    ]
    assert install < index < suite
    # Keep both hosted native invocations on the measured ingestion profile.
    (native,) = [s for s in jobs["test"]["steps"] if s.get("name") == "Run tests"]
    for settings in (native["env"], steps[suite]["env"]):
        assert settings["INGEST_BENCH_LANE"] == "native"
        assert settings["WINDOWS_BENCH_DIAG"] == "1"
        assert settings["OMP_NUM_THREADS"] == settings["MKL_NUM_THREADS"] == "4"


def test_changes_job_exists_and_invokes_classifier():
    for name in EXPECTED_WIRING:
        wf = _load_workflow(name)
        assert "changes" in wf["jobs"], f"{name}: no changes job"
        run_steps = "\n".join(
            str(step.get("run", "")) for step in wf["jobs"]["changes"].get("steps", [])
        )
        assert (
            "scripts/ci_paths.py" in run_steps
        ), f"{name}: changes job never calls the classifier"
        # The buckets are emitted through a loop variable ("--bucket \"$b\"");
        # pin that shape and that every bucket name appears in the loop list.
        assert '--bucket "$b"' in run_steps, f"{name}: no per-bucket classifier loop"
        for bucket in ci_paths.BUCKETS:
            assert re.search(
                rf"\b{bucket}\b", run_steps
            ), f"{name}: bucket {bucket} not in the bucket list"
        # Fail-open pins (impl-review rounds 1+2): a CRASHING classifier must
        # emit true, not false. Pin markers UNIQUE to the classifier-crash
        # branch — the generic phrase "failing open" also appears in the
        # pre-existing diff-unavailable branch and does not discriminate.
        assert (
            "ci_paths.py failed for bucket" in run_steps
        ), f"{name}: changes job lacks the classifier-failure fail-open branch"
        assert (
            'verdict="$(printf' in run_steps and "rc=$?" in run_steps
        ), f"{name}: changes job does not capture the classifier's exit status"


@pytest.mark.parametrize("name", sorted(EXPECTED_WIRING))
def test_changes_job_diffs_report_both_sides_of_a_rename(name):
    """PR #144 review F8: a renamed path-classified file must surface its OLD
    path too, or the classifier (exact-path lists) sees only the new name and
    can skip a required job. Every `git diff --name-only` in the changes job
    must therefore carry --no-renames."""
    wf = _load_workflow(name)
    run_steps = chr(10).join(
        str(step.get("run", "")) for step in wf["jobs"]["changes"].get("steps", [])
    )
    diffs = re.findall(r"git diff --name-only.*", run_steps)
    assert len(diffs) == 2, f"{name}: expected the PR and push diffs, got {diffs}"
    for line in diffs:
        assert "--no-renames" in line, f"{name}: rename-collapsing diff: {line}"


@pytest.mark.parametrize("name", sorted(EXPECTED_WIRING))
def test_workflow_triggers_are_unfiltered(name):
    """Required checks must live behind unfiltered triggers (localization
    Step 5: a workflow-level paths filter leaves required checks Pending)."""
    wf = _load_workflow(name)
    for event in ("push", "pull_request"):
        trigger = wf[True][event]
        # A bare `pull_request:` (or `push:`) parses to None — no filter at
        # all, which is what we want.
        if trigger is None:
            continue
        assert isinstance(trigger, dict), f"{name}: {event} trigger is not a mapping"
        assert (
            "paths" not in trigger and "paths-ignore" not in trigger
        ), f"{name}: {event} carries a path filter"


@pytest.mark.parametrize("name", sorted(EXPECTED_WIRING))
def test_job_wiring_and_polarity(name):
    wf = _load_workflow(name)
    for job_id, bucket in EXPECTED_WIRING[name].items():
        assert job_id in wf["jobs"], f"{name}: missing job {job_id}"
        job = wf["jobs"][job_id]
        needs = job.get("needs")
        needs_list = needs if isinstance(needs, list) else [needs]
        assert "changes" in needs_list, f"{name}/{job_id}: does not need changes"
        cond = _condition(job).replace(" ", "")
        assert cond.startswith(
            "!cancelled()&&"
        ), f"{name}/{job_id}: condition is not fail-safe (missing !cancelled())"
        if isinstance(bucket, tuple):
            ors = [f"needs.changes.outputs.{b}!='false'" for b in bucket]
            assert (
                all(part in cond for part in ors) and "||" in cond
            ), f"{name}/{job_id}: expected OR of {bucket}"
        elif (name, job_id) in PUSH_ALWAYS_JOBS:
            # Issue #319 AC3: the sanctioned push-always override. The
            # condition must equal EXACTLY this form, so the override cannot
            # drift or spread to a job outside PUSH_ALWAYS_JOBS.
            expected = (
                f"!cancelled()&&(github.event_name=='push'"
                f"||needs.changes.outputs.{bucket}!='false')"
            )
            assert cond == expected, f"{name}/{job_id}: expected exactly {expected}"
        else:
            expected = f"needs.changes.outputs.{bucket}!='false'"
            assert (
                expected in cond and "||" not in cond
            ), f"{name}/{job_id}: expected exactly {expected}"


def test_expected_wiring_is_complete():
    """Every non-changes job in the bucketed workflows is mapped or declared
    unbucketed (issue #215 batch: closes this pin's own fail-open hole — an
    unmapped job silently escapes the wiring assertions above). The workflow
    universe comes from DISK, not from the map itself (review PRR-026): a new
    bucketed workflow is not silently out of scope."""
    bucketed = []
    for wf_path in sorted(WORKFLOWS.glob("*.yml")):
        text = wf_path.read_text(encoding="utf-8")
        if re.search(r"needs\.changes\.outputs\.", text) or re.search(
            r"needs:\s*\[?\s*changes", text
        ):
            bucketed.append(wf_path.name)
    for name in bucketed:
        assert name in EXPECTED_WIRING, (
            f"{name} is bucketed (needs: changes) but missing from EXPECTED_WIRING "
            f"and UNBUCKETED_JOBS — classify it"
        )
    for name, mapped in EXPECTED_WIRING.items():
        wf = _load_workflow(name)
        unbucketed = set(UNBUCKETED_JOBS.get(name, []))
        assert unbucketed.isdisjoint(mapped), f"{name}: job both mapped and unbucketed"
        for job_id in wf["jobs"]:
            if job_id == "changes":
                continue
            assert job_id in mapped or job_id in unbucketed, (
                f"{name}: job {job_id} is neither in EXPECTED_WIRING nor "
                f"declared unbucketed - classify it"
            )


def test_conformance_runs_the_wiring_guardrail():
    """Review PRR-003: the guardrail's own runner must live in a REQUIRED
    context. `python-conformance` is a branch-protection context, and the
    conformance bucket arms it on security.yml diffs — so the guardrail
    (and the contract-gate defender below) actually executes when the
    contract step in security.yml is edited or deleted. Deleting this step
    reddens the informational Tests matrix at minimum; keeping it is the
    contract."""
    wf = _load_workflow("conformance.yml")
    job = wf["jobs"]["python-conformance"]
    guard_steps = [
        step
        for step in job.get("steps", [])
        if "pytest tests/test_ci_paths.py" in str(step.get("run", ""))
    ]
    assert (
        guard_steps
    ), "conformance.yml: python-conformance lost the wiring-guardrail run"
    assert (
        "if" not in guard_steps[0]
    ), "conformance.yml: the wiring-guardrail step must be unconditional"


def test_conformance_runs_the_contract_check_guard():
    """Issue #526: the Tests matrix skips contracts/tests/** and
    desktop-build.yml diffs, so the guard must run in python-conformance."""
    job = _load_workflow("conformance.yml")["jobs"]["python-conformance"]
    steps = [
        step
        for step in job["steps"]
        if "pytest tests/test_contract_checks_run_in_ci.py" in str(step.get("run", ""))
    ]
    assert steps, "conformance.yml: python-conformance lost the contract-check guard"
    assert "if" not in steps[0]


def test_security_workflow_carries_the_contract_gate():
    """Independent enforcement of the contract-family gate (PRR-003): the
    ci-gate-required-contract spec runs INSIDE the security.yml step it
    validates, so deleting that step would delete its own runner with zero
    red. This test defends the step from OUTSIDE it — it runs in the
    required python-conformance job (armed on security.yml diffs via the
    conformance bucket extras) and in the informational Tests matrix."""
    wf = _load_workflow("security.yml")
    job = wf["jobs"]["security"]
    # Assert on PARSED step run scalars, never raw text (critic round-1:
    # commenting the step out of YAML keeps every string in the file, so a
    # raw-text scan stays green while the gate is gone).
    run_scalars = "\n".join(str(step.get("run", "")) for step in job.get("steps", []))
    assert (
        "npm --prefix desktop test" in run_scalars
    ), "security.yml lost the contract-family run"
    assert (
        "embed-seam-contract.test.ts" in run_scalars
    ), "security.yml lost the contract roster"
    assert (
        "npm --prefix desktop ci" in run_scalars
    ), "security.yml lost the contract-family install step"
    # pr323 feedback r2 (fix-reviewer r1): the F1 skip opt-out must be a real
    # step-level env sibling, not text inside the run scalar — the shipped
    # defect glued `env:` INTO the folded `run: >` block (PyYAML: env None,
    # run begins 'env:\n' and bash exits 127 on 'env:'), while these substring
    # checks stayed green. Assert on the PARSED step env of the desktop-test
    # step; if the glue reappears, env is None / run starts with 'env:' and
    # this assertion (and the run-prefix shape) go RED.
    test_steps = [
        s
        for s in job.get("steps", [])
        if str(s.get("run", "")).startswith("npm --prefix desktop test")
    ]
    assert test_steps, "security.yml: no step whose run invokes the desktop tests"
    step_env = test_steps[0].get("env") or {}
    assert step_env.get("TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP") == "1", (
        "security.yml: the contract-family step lost its parsed "
        "TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP env (glued into the run "
        "scalar, or the opt-out was removed) — globalSetup would abort the "
        "required job (pr323 review PRR-001)"
    )
    assert (
        "env:" not in str(test_steps[0].get("run", ""))[:200]
    ), "security.yml: the desktop-test run scalar begins with glue text ('env:')"
    needs = job.get("needs")
    assert not needs, f"security job must not gate on needs: {needs}"
    assert "if" not in job, "security job must not carry a job-level if"


# ---------------------------------------------------------------------------
# 3. Required-context provenance
# ---------------------------------------------------------------------------

README = WORKFLOWS / "README.md"

UNFILTERED_WORKFLOWS = ("test.yml", "web-ui.yml", "conformance.yml", "security.yml")


def _job_display_names(workflow: dict) -> set[str]:
    names = set()
    for job_id, job in workflow["jobs"].items():
        if "name" in job:
            names.add(str(job["name"]))
        else:
            names.add(str(job_id))
    return names


def test_readme_required_contexts_resolve_to_unfiltered_jobs():
    text = README.read_text(encoding="utf-8")
    section = re.search(r"## Required checks.*?```text\n(.*?)```", text, re.DOTALL)
    assert section, "README.md: no '## Required checks' fenced list"
    contexts = [ln.strip() for ln in section.group(1).splitlines() if ln.strip()]
    assert contexts, "README.md: required-checks list is empty"
    # issue #277 AC8: the advisory gate landed as a sixth required context
    assert (
        "dependency-audit" in contexts
    ), "required-checks list lost dependency-audit (issue #277 AC1)"
    reporting = set()
    for name in UNFILTERED_WORKFLOWS:
        reporting |= _job_display_names(_load_workflow(name))
    for context in contexts:
        assert context in reporting, (
            f"required context {context!r} matches no job name in the "
            f"unfiltered workflows {UNFILTERED_WORKFLOWS}"
        )


# issue #276/#277 (epic #284 guard-binding rule): the new Python guards for
# the dependency-currency contract and the advisory-gate scripts must run in
# the UNBUCKETED required `security` job (a skipped required job counts as
# passing — the bucket-scoped python-conformance job is not enough). This
# pin is the roster: a guard deleted from the step silently unbinds it, and
# this test goes red.
_AUDIT_GUARD_ROSTER = [
    "tests/test_vendored_xlsx.py",
    "tests/test_dependency_currency.py",
    "tests/test_extractor_twins.py",
    "tests/test_electron_fuses.py",
    "tests/test_dependency_audit_gate.py",
    "tests/test_dependabot_config.py",
    "tests/test_runtime_pins.py",
    "tests/test_python_advisory_step.py",
    "tests/test_ci_paths.py",
    "tests/test_master_push_advisory_scan.py",
    "tests/test_319_guards.py",
    # issue #281/#282 (workstreams E/F): search-normalization twin parity +
    # fixture licensing truth + per-file fixture manifest
    "tests/test_text_normalization_vectors.py",
    "tests/test_fixture_licensing_docs.py",
    "tests/test_fixture_manifest.py",
    # issue #325 (PR #347 swarm-pr-review F4): the migration-notes guard
    # polices docs-only regressions, so it must bind on every PR via this
    # unbucketed roster (docs/** alone never trips the python bucket).
    "tests/test_docs_migration_notes.py",
    # PR #398: the offline-bundle contract guard polices the testers-release
    # recipe and asset set, so it must bind on every PR via this unbucketed
    # roster for the same reason.
    "tests/test_release_bundle_contract.py",
    # PR #457: the Windows qualification guards pin the guest driver, the
    # roster receipts and the preflight contracts — same unbucketed-required
    # rationale as the release-contract guard above.
    "tests/test_qualification_windows_preflight.py",
    "tests/test_qualification_suite_receipts.py",
]


def test_harness_contracts_runs_pack_feed_publisher_suites():
    """The desktop Vitest filters cannot discover the publisher's root Node suites."""
    wf = _load_workflow("harness-contracts.yml")
    triggers = wf[True]  # PyYAML parses the unquoted key "on" as True.
    inputs = {
        "scripts/**",
        ".github/workflows/**",
        ".nvmrc",
        "contracts/pack.schema.json",
        "contracts/pack-feed.schema.json",
        "contracts/store.schema.sql",
        "desktop/main/update-checker.ts",
        "desktop/main/backend/packs/pack-archive-rules.ts",
        "desktop/main/backend/packs/pack-size-limits.ts",
        "desktop/package.json",
        "desktop/package-lock.json",
    }
    assert "master" in triggers["push"]["branches"]
    for event in ("push", "pull_request"):
        paths = triggers[event]["paths"]
        missing = inputs - set(paths)
        assert not missing, f"{event} misses publisher inputs: {missing}"
        exclusions = [path for path in paths if path.startswith("!")]
        assert not exclusions, f"Check publisher coverage for exclusions: {exclusions}"

    job = wf["jobs"]["harness-contracts"]
    steps = job["steps"]
    runs = [step.get("run") for step in steps]
    # Match the whole parsed command. A comment or echo can name both files.
    command = (
        "node --test --test-concurrency=1 --test-reporter=tap "
        "scripts/assemble-pack-feed.test.mjs scripts/pack-feed-review.test.mjs"
    )
    assert runs.count(command) == 1, "Harness Contracts must run both pack feed suites"
    publisher = runs.index(command)
    install = runs.index("npm --prefix desktop ci --no-audit --no-fund")
    assert install < publisher
    for scope in (job, steps[install], steps[publisher]):
        assert "if" not in scope, "The publisher check must run on every change"
        assert not scope.get("continue-on-error"), "Publisher failures must fail CI"
    assert steps[publisher].get("working-directory", ".") == "."


def test_desktop_build_store_interop_parity_step_skips_packtool_setup():
    """pr323 review PRR-001 class, third surface: the store-interop job runs
    the C1 parity leg through desktop vitest with only desktop deps
    installed — no packtool/node_modules. The packtool-building globalSetup
    must be told to skip or the leg dies on PRECONDITION_MISSING before any
    test runs. Assert on the PARSED step env (the security.yml guard's
    rationale applies verbatim: a glued `env:` inside the run scalar parses
    as None and bash exits 127 on 'env:')."""
    wf = _load_workflow("desktop-build.yml")
    steps = wf["jobs"]["store-interop"].get("steps", [])
    parity_steps = [s for s in steps if "test_pack_parity.py" in str(s.get("run", ""))]
    assert parity_steps, "desktop-build.yml: store-interop lost the pack-parity step"
    env = parity_steps[0].get("env") or {}
    assert env.get("TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP") == "1", (
        "desktop-build.yml store-interop: the pack-parity step lost its parsed "
        "TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP env (glued into the run "
        "scalar, or the opt-out was removed) — the vitest leg would die on "
        "PRECONDITION_MISSING packtool/node_modules (pr323 review PRR-001)"
    )
    run_scalar = str(parity_steps[0].get("run", ""))
    assert (
        "env:" not in run_scalar[:200]
    ), "desktop-build.yml store-interop: the parity run scalar begins with glue text ('env:')"


def test_security_job_audit_guards_step_rolls_the_guard_roster():
    wf = _load_workflow("security.yml")
    steps = wf["jobs"]["security"].get("steps", [])
    guard_steps = [s for s in steps if "Audit guards" in str(s.get("name", ""))]
    assert guard_steps, "security job lost its Audit guards step (epic #284)"
    step = guard_steps[0]
    assert not step.get("continue-on-error"), "Audit guards must be merge-blocking"
    run = str(step.get("run", ""))
    executable = "\n".join(
        ln for ln in run.splitlines() if not ln.strip().startswith("#")
    )
    for guard in _AUDIT_GUARD_ROSTER:
        assert guard in executable, f"Audit guards roster missing {guard}"
    # impl-review r1+r2 (batch-281-282): substring presence is not wiring.
    # The shipped defect was a literal two-char "\\n" sequence BETWEEN tokens
    # inside this YAML block scalar: PyYAML returns backslash+n verbatim, bash
    # spawns a phantom "n" argument, pytest exits 4 — while every guard path
    # stayed its own well-formed token and this file's earlier checks stayed
    # green. Three independent bites:
    # (1) the run text must contain NO literal two-char backslash-n sequence;
    assert "\\n" not in run, (
        "Audit guards run text carries a literal two-char backslash-n sequence "
        "(a glued continuation) — bash would spawn a phantom 'n' argument"
    )
    # (2) tokenize as bash would (continuations join lines) and require every
    # non-flag token to be a real file — a phantom 'n' or any glued path fails.
    # Only the pytest invocation (from its first line through the final roster
    # line) is tokenized; the pip install line has its own pinned word set
    # checked by the regex below.
    lines = executable.splitlines()
    start = next(
        (i for i, ln in enumerate(lines) if ln.strip().startswith("python -m pytest")),
        None,
    )
    assert start is not None, "Audit guards pytest invocation line not found"
    end = next(
        (i for i in range(start, len(lines)) if lines[i].rstrip().endswith("-q")),
        len(lines) - 1,
    )
    command = " ".join(ln.strip().rstrip("\\") for ln in lines[start : end + 1])
    import os

    allowed_words = {"python", "-m", "pytest", "-q"}
    tokens = command.split()
    for token in tokens:
        if token in allowed_words:
            continue
        assert token.startswith("tests/") and os.path.isfile(
            REPO_ROOT / token
        ), f"Audit guards run line has a non-file argument token: {token!r}"
    # (3) every rostered path is a standalone token that resolves on disk.
    file_tokens = [t for t in tokens if t.startswith("tests/")]
    for guard in _AUDIT_GUARD_ROSTER:
        assert (
            guard in file_tokens
        ), f"Audit guards roster token is not standalone: {guard}"
    # the pins must be exact (==), the epic rule: no floating guard deps.
    # pr323 feedback r2 (PRR-019): the guard is LINE-EXACT — a regex over the
    # executable tolerates extra packages, --index-url or a swapped pin on the
    # same line; the shipped defect (fix-reviewer r1: the F14 edit was absent
    # from the pushed commit) left the substring shape in place.
    pip_lines = [
        ln.strip()
        for ln in executable.splitlines()
        if ln.strip().startswith("pip install ")
    ]
    assert pip_lines == ["pip install pytest==9.1.1 pyyaml==6.0.2 packaging==26.2"], (
        "Audit guards pip line must stay exact (== pins, no extra packages, "
        f"no extra flags): {pip_lines}"
    )


@pytest.mark.parametrize(
    "name", sorted(set(UNFILTERED_WORKFLOWS) | {"desktop-build.yml"})
)
def test_no_truncated_issue_job_names(name):
    """Unquoted '#' in a job name truncates the reported check-run name at
    '(issue' (plan-critic round-1 F1 evidence); every name must parse whole."""
    wf = _load_workflow(name)
    for job_id, job in wf["jobs"].items():
        display = str(job.get("name", job_id))
        assert not display.rstrip().endswith(
            "(issue"
        ), f"{name}/{job_id}: display name truncated at '(issue' — quote it"


# ---------------------------------------------------------------------------
# 4. llama-cpp CI pin files stay in lockstep
# ---------------------------------------------------------------------------

_PIN_DIR = REPO_ROOT / ".github" / "ci"


def _pinned_version(text: str) -> str:
    m = re.search(r"(?m)^llama-cpp-python==(\S+)", text)
    assert m, "no llama-cpp-python== pin line"
    return m.group(1)


def _pin_files_consistent(constraints: str, wheel: str) -> None:
    assert _pinned_version(constraints) == _pinned_version(
        wheel
    ), "constraints and wheel files pin different llama-cpp-python versions"
    assert re.search(
        r"(?m)^llama-cpp-python==\S+\s+--hash=sha256:[0-9a-f]{64}\s*$", wheel
    ), "wheel pin line must carry --hash=sha256:<64 hex>"


def test_llama_cpp_pin_files_consistent():
    _pin_files_consistent(
        (_PIN_DIR / "llama-cpp-constraints.txt").read_text(encoding="utf-8"),
        (_PIN_DIR / "llama-cpp-wheel.txt").read_text(encoding="utf-8"),
    )


def test_llama_cpp_pin_check_detects_drift():
    constraints = (_PIN_DIR / "llama-cpp-constraints.txt").read_text(encoding="utf-8")
    wheel = (_PIN_DIR / "llama-cpp-wheel.txt").read_text(encoding="utf-8")
    with pytest.raises(AssertionError):
        _pin_files_consistent(constraints.replace("==", "==9."), wheel)
    with pytest.raises(AssertionError):
        _pin_files_consistent(constraints, re.sub(r"[0-9a-f]{64}", "abc", wheel))


# ---------------------------------------------------------------------------
# Desktop-runner env census (issue #326, AC1/AC2)
# ---------------------------------------------------------------------------

# Declared wrapper inventory: files whose execution reaches the desktop test
# runner without naming `npm --prefix desktop test` or `npx vitest` in the
# workflow step's own run text. A NEW wrapper joins this inventory in the
# same PR that adds it (the census keys on a DECLARED inventory, not an
# assumed call-graph solver).
DESKTOP_RUNNER_WRAPPER_INVENTORY = ("contracts/tests/test_pack_parity.py",)

# Steps that legitimately reach the desktop test runner WITHOUT the skip env
# because they must BUILD packtool first (globalSetup would be a no-op skip
# for them; their specs shell out to packtool/dist/cli.js). Keyed by
# (workflow file, job key, step name) so a renamed step fails the census and
# the allowlist is refreshed consciously.
DESKTOP_RUNNER_ENV_ALLOWLIST = {
    # desktop-build.yml's acceptance-tests step runs in the job that builds
    # packtool at the "Build packtool (issue #73 dependency of the desktop
    # tests)" step; its specs shell out to packtool/dist/cli.js.
    ("desktop-build.yml", "*", "Acceptance tests (vitest, stubbed electron)"),
}


def _desktop_runner_reaches(run_text: str) -> bool:
    """True when a workflow step's run text invokes the desktop test runner
    directly or through a declared wrapper (issue #326 census predicate)."""
    if "npm --prefix desktop test" in run_text or "npx vitest" in run_text:
        return True
    return any(wrapper in run_text for wrapper in DESKTOP_RUNNER_WRAPPER_INVENTORY)


def _desktop_runner_census(wf_name: str, wf: dict) -> list[tuple[str, str, str, bool]]:
    """Walk every job/step of one workflow; return the enumerated inventory
    (workflow, job, step name, env-ok) for every runner-reaching step. The
    step's PARSED env must carry TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP == '1'
    unless (workflow, job, step name) sits on the declared allowlist."""
    inventory: list[tuple[str, str, str, bool]] = []
    for job_key, job in (wf.get("jobs") or {}).items():
        for step in job.get("steps", []) or []:
            run_text = str(step.get("run", ""))
            if not _desktop_runner_reaches(run_text):
                continue
            step_name = str(step.get("name", ""))
            env = step.get("env") or {}
            env_ok = env.get("TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP") == "1"
            allowed = any(
                (w == wf_name or w == "*")
                and (j == job_key or j == "*")
                and (s == step_name or s == "*")
                for w, j, s in DESKTOP_RUNNER_ENV_ALLOWLIST
            )
            inventory.append((wf_name, str(job_key), step_name, env_ok or allowed))
    return inventory


def _assert_census(inventory: list[tuple[str, str, str, bool]]) -> None:
    """Shared assertion: every runner-reaching step carries the parsed env or
    an allowlist entry; failures enumerate the inventory for auditability."""
    bad = [row for row in inventory if not row[3]]
    assert not bad, (
        "desktop-runner env census: runner-reaching workflow step(s) without "
        "TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP: '1' and not on the declared "
        "allowlist (pr323 review PRR-001 class; a future step without the env "
        "must fail here, not silently inherit the packtool-building "
        "globalSetup) — enumerated inventory (workflow, job, step, env-ok): "
        f"{inventory}"
    )


def test_desktop_runner_census_shipped_tree():
    """Issue #326 AC1: EVERY workflow step reachable from .github/workflows/
    that reaches the desktop test runner (directly or via the declared
    wrapper inventory) carries the parsed skip env or a declared allowlist
    entry. Negative control: test_desktop_runner_census_negative_control."""
    inventory: list[tuple[str, str, str, bool]] = []
    for wf_path in sorted(WORKFLOWS.glob("*.yml")):
        wf = _load_workflow(wf_path.name)
        inventory.extend(_desktop_runner_census(wf_path.name, wf))
    # The census must have matched the SHIPPED surfaces (a zero-match census
    # is vacuous: if the predicates stop matching, this pin goes RED).
    assert inventory, "desktop-runner env census matched NO steps (predicate drift)"
    shipped = {(w, j) for w, j, _s, _ok in inventory}
    assert (
        "security.yml",
        "security",
    ) in shipped, "census lost the security.yml contract-family surface"
    assert any(
        w == "harness-contracts.yml" for w, _j in shipped
    ), "census lost the harness-contracts surfaces"
    assert any(
        w == "desktop-build.yml" for w, _j in shipped
    ), "census lost the desktop-build surfaces (wrapper + acceptance)"
    _assert_census(inventory)


def test_desktop_runner_census_negative_control():
    """Issue #326 AC1 negative control: a fixture workflow carrying an
    unenv'd runner-reaching step turns the census RED (the census bites on
    OMISSION, not merely re-verification of env'd steps)."""
    fixture = {
        "jobs": {
            "future-job": {
                "steps": [
                    {
                        "name": "Unenv'd future runner step",
                        "run": "npm --prefix desktop test -- src/__tests__/future.test.ts",
                    },
                ]
            }
        }
    }
    inventory = _desktop_runner_census("fixture.yml", fixture)
    assert len(inventory) == 1, inventory
    assert inventory[0][3] is False, "fixture step should read env-not-ok"
    with pytest.raises(AssertionError) as excinfo:
        _assert_census(inventory)
    assert "future-job" in str(excinfo.value)
    # And the same fixture WITH the env passes the assertion.
    fixed = {
        "jobs": {
            "future-job": {
                "steps": [
                    {
                        "name": "Env'd future runner step",
                        "run": "npm --prefix desktop test -- src/__tests__/future.test.ts",
                        "env": {"TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP": "1"},
                    },
                ]
            }
        }
    }
    _assert_census(_desktop_runner_census("fixture.yml", fixed))
