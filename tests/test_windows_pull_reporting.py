"""Offline acceptance checks for Windows cold-pull reporting (#460)."""

import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/windows-container-tests.yml"
SCRIPT = "Initialize-ColdDocker.ps1"
BASE_IMAGE = (
    "python:3.11-windowsservercore-ltsc2022@sha256:"
    "41bf6a86f0d715874bf32fa4aa1bebac02f49c999d29f6d74741a90c041ebb4f"
)
SECOND_IMAGE = (
    "python:3.12-windowsservercore-ltsc2022@sha256:"
    "035418c04b5e8fcb13c6b23f6c801a52c510c43e8bf27e2379d26ad8c40c87a7"
)
FIRST_POST_459_RUN = 50234892697
LIMIT = 16_384
SENTINEL = "RAW_REGISTRY_CREDENTIAL_SENTINEL"


@dataclass(frozen=True)
class Push:
    run: int
    sha: str
    jobs: tuple[tuple[str, int, str], ...]
    event: str = "push"
    branch: str = "master"
    attempt: int = 1
    conclusion: str = "success"


# Three consecutive master pushes from the Windows container tests workflow.
# Recheck the live run and job links separately before claiming recovery.
PUSHES = (
    Push(
        51677316091,
        "6f44d56971e76e0d0c2d755ca6ff22178349d991",
        (("3.11", 159744402169, "success"), ("3.12", 159744402110, "success")),
    ),
    Push(
        51729567909,
        "311550a2888562bd9392bbdacb6789f9987e83fd",
        (("3.11", 159917646163, "success"), ("3.12", 159917646141, "success")),
    ),
    Push(
        51863256487,
        "5b546368a8b5c637247d20598b2c761bc0b5e376",
        (("3.11", 160343304212, "success"), ("3.12", 160343304246, "success")),
    ),
)


def _qualifies(pushes):
    run_ids = [push.run for push in pushes]
    return (
        len(pushes) == len({push.sha for push in pushes}) == 3
        and run_ids == sorted(set(run_ids))
        and all(
            push.run >= FIRST_POST_459_RUN
            and (push.event, push.branch, push.attempt) == ("push", "master", 1)
            and push.conclusion == "success"
            and len(push.jobs) == 2
            and {version for version, _, status in push.jobs if status == "success"}
            == {"3.11", "3.12"}
            for push in pushes
        )
    )


@pytest.fixture(scope="module")
def workflow():
    source = WORKFLOW.read_text(encoding="utf-8")
    return source, yaml.load(source, Loader=yaml.BaseLoader)


def test_master_pushes(workflow):
    _, specification = workflow
    assert "master" in specification["on"]["push"]["branches"]
    assert _qualifies(PUSHES)

    first, middle, last = PUSHES
    version, job_id, _ = middle.jobs[1]
    invalid_middle = (
        replace(middle, event="workflow_dispatch"),
        replace(middle, branch="main"),
        replace(middle, attempt=2),
        replace(middle, conclusion="failure"),
        replace(middle, sha=first.sha),
        replace(middle, jobs=middle.jobs[:1]),
        replace(middle, jobs=(middle.jobs[0], (version, job_id, "failure"))),
    )
    for record in invalid_middle:
        assert not _qualifies((first, record, last))
    assert not _qualifies((first, last))
    assert not _qualifies((replace(first, run=FIRST_POST_459_RUN - 1), middle, last))


def _literal_expression(value):
    return value.strip().removeprefix("${{").removesuffix("}}").strip().casefold()


def _cold_step_index(specification):
    job = specification["jobs"]["pytest"]
    matrix = job["strategy"]["matrix"]["include"]
    assert {entry["python"]: entry["image"] for entry in matrix} == {
        "3.11": BASE_IMAGE,
        "3.12": SECOND_IMAGE,
    }
    steps = job["steps"]
    invocation = re.compile(
        r"^[ \t]*(?:&[ \t]+)?['\"]?\./scripts/ci/windows-container/"
        rf"{re.escape(SCRIPT)}['\"]?[ \t]+-BaseImage[ \t]+"
        r"(?P<quote>['\"]?)\$\{\{[ \t]*matrix\.image[ \t]*\}\}(?P=quote)"
        r"[ \t]*(?:#.*)?$",
        re.MULTILINE | re.IGNORECASE,
    )
    (cold,) = [
        index
        for index, step in enumerate(steps)
        if invocation.search(step.get("run", ""))
    ]
    for run_scope in (job, steps[cold]):
        condition = run_scope.get("if", "success()")
        ignored = run_scope.get("continue-on-error", "false")
        assert _literal_expression(condition) in {"true", "success()"}
        assert _literal_expression(ignored) == "false"
    (build,) = [
        index
        for index, step in enumerate(steps)
        if step.get("run", "").lstrip().startswith("docker build ")
    ]
    assert cold < build
    assert steps[cold]["shell"] == "pwsh"
    return cold


def _step_documentation(source, index, name):
    node = yaml.compose(source)
    for field in ("jobs", "pytest", "steps"):
        node = next(value for key, value in node.value if key.value == field)
    step = node.value[index]
    start = step.start_mark.line
    lines = source.splitlines()
    comments = [name]
    for line in reversed(lines[:start]):
        if not line.lstrip().startswith("#"):
            break
        comments.append(line)
    for line in lines[start : step.end_mark.line]:
        if "#" in line:
            comments.append(line.split("#", 1)[1])
    return " ".join(comments)


def _bounded_output(child):
    output = child.stdout.read(LIMIT + 1)
    if len(output) > LIMIT:
        child.kill()
    return output


def _read_bounded(path):
    with path.open("rb") as stream:
        content = stream.read(LIMIT + 1)
    assert len(content) <= LIMIT, f"{path.name} exceeded the fixture limit"
    has_bom = content.startswith((b"\xff\xfe", b"\xfe\xff"))
    encoding = "utf-16" if has_bom else "utf-8-sig"
    return content.decode(encoding)


def _exercise(tmp_path, scenario, destination="file"):
    shell = shutil.which("pwsh") or shutil.which("powershell.exe")
    if shell is None:
        pytest.skip("requires PowerShell Core or Windows PowerShell")

    trace = tmp_path / "trace.txt"
    summary = tmp_path / "summary.md"
    summary.touch()
    command = [shell, "-NoProfile", "-NonInteractive"]
    if os.name == "nt":
        command += ["-ExecutionPolicy", "RemoteSigned"]
    command += [
        "-File",
        str(Path(__file__).with_name("cold_pull_reporting.ps1")),
        "-Scenario",
        scenario,
        "-BaseImage",
        BASE_IMAGE,
        "-TracePath",
        str(trace),
        "-SummaryPath",
        str(summary),
        "-Destination",
        destination,
    ]
    with ThreadPoolExecutor(max_workers=1) as reader, subprocess.Popen(
        command,
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    ) as child:
        output = reader.submit(_bounded_output, child)
        try:
            status = child.wait(timeout=30)
        finally:
            if child.poll() is None:
                child.kill()
        log = output.result()
    assert len(log) <= LIMIT, "PowerShell output exceeded the fixture limit"
    log = log.decode("utf-8", errors="replace")
    assert trace.is_file(), log
    report = _read_bounded(summary) if summary.is_file() else ""
    return status, _read_bounded(trace).splitlines(), log, report


def _expected_trace(attempts):
    trace = []
    for attempt in range(1, attempts + 1):
        trace.extend(("containers", "builder-prune", "image-prune", "images", "cache"))
        if attempt == 1:
            trace.append("logout")
        trace.append("pull")
        if attempt < attempts:
            trace.append(f"sleep:{30 * attempt}")
    return trace


def test_retry_policy(workflow, tmp_path):
    source, specification = workflow
    index = _cold_step_index(specification)
    status, trace, log, _ = _exercise(tmp_path, "exhaust")
    assert status != 0, log
    assert trace == _expected_trace(4)
    step = specification["jobs"]["pytest"]["steps"][index]
    documentation = _step_documentation(source, index, step.get("name", ""))
    terms = (r"\bpull(?:ing|s)?\b", r"\bretr(?:y|ies|ying)\b", r"\bback[ -]?off\b")
    assert all(re.search(term, documentation, re.I) for term in terms), (
        "undocumented Docker Hub pull retries"
    )
    assert re.search(
        r"\b(?:(?:4|four)\s+(?:pull\s+)?attempts|(?:3|three)\s+retries)\b",
        documentation,
        re.I,
    ), "document four pull attempts or three retries"
    assert re.search(
        r"\b30\D{0,24}\b60\D{0,24}\b90\s*(?:s|secs?|seconds?)\b",
        documentation,
        re.I,
    ), "document the 30, 60, 90 second backoff"


def _reports_pull_failure(text):
    terms = (r"\bDocker Hub\b", r"\bpull\b", r"\b(?:fail(?:ed|ure)?|exhausted)\b")
    return any(
        all(re.search(term, line, re.I) for term in terms) for line in text.splitlines()
    )


def _plain_error(text):
    # PowerShell Core may color diagnostics and wrap them in a gutter.
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    return " ".join(re.sub(r"\r?\n\s*\|\s*", " ", text).split())


@pytest.mark.parametrize(
    ("scenario", "expected", "message", "proofs"),
    [
        (
            "busy",
            [*_expected_trace(1), "sleep:30", "containers"],
            "Refusing to clear a Docker graph with existing containers",
            1,
        ),
        (
            "cached",
            _expected_trace(1),
            "Expected fresh base layers, found cached content",
            1,
        ),
        (
            "readiness",
            ["wrong-driver"],
            "Expected Windows local layer store (probe 1, exit 0): windows/overlay2",
            0,
        ),
    ],
)
def test_pull_summary_non_pull_failure(tmp_path, scenario, expected, message, proofs):
    status, trace, log, summary = _exercise(tmp_path, scenario)
    assert status != 0
    assert trace == expected
    assert message in _plain_error(log)
    assert log.count("cold_before_pull: containers=0 images=0 build_cache=0") == proofs
    for channel in (log, summary):
        assert not _reports_pull_failure(channel)
        assert SENTINEL not in channel
        assert not re.search(r"docker\s*hub|unauthorized", _plain_error(channel), re.I)


@pytest.mark.parametrize(
    "scenario,attempts",
    [
        ("first", 1),
        ("retry", 2),
        ("third", 3),
        ("late", 4),
        ("build", 1),
        ("exhaust", 4),
    ],
)
def test_pull_summary(workflow, tmp_path, scenario, attempts):
    _cold_step_index(workflow[1])
    status, trace, log, summary = _exercise(tmp_path, scenario)
    expected = _expected_trace(attempts)
    if scenario == "build":
        expected.append("build")
        assert status == 37, log
        assert "simulated post-pull build failure" in log
    elif scenario in ("first", "retry", "third", "late"):
        assert status == 0, log
    else:
        assert status != 0, log
    assert trace == expected
    marker = "cold_before_pull: containers=0 images=0 build_cache=0"
    assert log.count(marker) == attempts

    if scenario == "exhaust":
        assert _reports_pull_failure(summary), "missing Docker Hub failure summary"
        assert "Pinned base pull did not complete" in _plain_error(log)
        for destination in ("missing", "directory"):
            case = tmp_path / destination
            case.mkdir()
            code, calls, output, report = _exercise(case, "exhaust", destination)
            assert code != 0
            assert calls == _expected_trace(4)
            assert output.count(marker) == 4
            assert "Pinned base pull did not complete" in _plain_error(output)
            assert report == ""
            assert SENTINEL not in output
            assert "unauthorized" not in output.lower()
            assert str(case).lower() not in _plain_error(output).lower()
    else:
        assert "fresh: Pull complete" in log
        assert not _reports_pull_failure(summary + "\n" + log)
        assert summary == ""
    assert SENTINEL not in summary + "\n" + log
    assert "unauthorized" not in (summary + "\n" + log).lower()
