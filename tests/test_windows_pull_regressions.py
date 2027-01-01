"""Regression checks for Windows pull diagnostics and workflow triggers."""

from pathlib import Path
from shutil import copyfile

import pytest
import yaml

from tests import test_windows_pull_reporting as reporting

FAILURE = (
    "Pull of the pinned Docker Hub Python image failed after 4 attempts "
    "(registry-auth)."
)


def test_master_pull_requests_trigger_workflow():
    source = reporting.WORKFLOW.read_text(encoding="utf-8")
    workflow = yaml.load(source, Loader=yaml.BaseLoader)
    branches = workflow["on"]["pull_request"]["branches"]
    assert isinstance(branches, list)
    assert "master" in branches


@pytest.mark.parametrize(
    "scenario,attempts", [("retry", 2), ("late", 4), ("exhaust", 4)]
)
def test_prior_summary_survives_pull(tmp_path, scenario, attempts):
    previous = b"Earlier job results\r\nBuild checks passed.\r\n"
    summary = tmp_path / "summary.md"
    summary.write_bytes(previous)

    status, calls, log, report = reporting._exercise(tmp_path, scenario)

    assert calls == reporting._expected_trace(attempts)
    with summary.open("rb") as stream:
        contents = stream.read(reporting.LIMIT + 1)
    if scenario == "exhaust":
        assert status != 0
        assert contents.startswith(previous)
        assert report.splitlines() == [*previous.decode().splitlines(), FAILURE]
    else:
        assert status == 0, log
        assert contents == previous
        assert "Pinned base pull attempt 4 failed" not in log
        assert "Pull failure category:" not in log


def _vary_pull_exits(tmp_path, monkeypatch, last_exit, final_message=None):
    # Keep the frozen fixture intact. Run a private copy beside the real helper.
    module = Path(reporting.__file__)
    source = module.with_name("cold_pull_reporting.ps1")
    stub = reporting._read_bounded(source)
    assignment = "$global:LASTEXITCODE = 23"
    assert stub.count(assignment) == 1
    exits = f"$global:LASTEXITCODE = @(11, 17, 23, {last_exit})[$state.pulls - 1]"
    fixture = tmp_path / "tests" / source.name
    fixture.parent.mkdir()
    stub = stub.replace(assignment, exits)
    if final_message is not None:
        original = f"'unauthorized: {reporting.SENTINEL}'"
        assert stub.count(original) == 1
        quoted = final_message.replace("'", "''")
        response = (
            f"if ($state.pulls -eq 4) {{ '{quoted}: {reporting.SENTINEL}' }} "
            f"else {{ {original} }}"
        )
        stub = stub.replace(original, response)
    fixture.write_bytes(stub.encode("utf-8"))

    helper = Path("scripts/ci/windows-container") / reporting.SCRIPT
    (tmp_path / helper).parent.mkdir(parents=True)
    copyfile(module.parents[1] / helper, tmp_path / helper)
    monkeypatch.setattr(reporting, "__file__", str(fixture.with_name(module.name)))


@pytest.mark.parametrize(
    "destination,last_exit", [("file", 51), ("missing", 92), ("directory", 67)]
)
def test_last_pull_exit_is_visible_without_registry_output(
    tmp_path, monkeypatch, destination, last_exit
):
    _vary_pull_exits(tmp_path, monkeypatch, last_exit)
    status, calls, log, report = reporting._exercise(tmp_path, "exhaust", destination)

    assert status != 0
    assert calls == reporting._expected_trace(4)
    prefix = "Pinned base pull attempt 4 failed"
    terminal = [line for line in log.splitlines() if line.startswith(prefix)]
    assert terminal == [f"{prefix} (exit {last_exit})"]
    assert "Pull failure category: registry-auth" in log
    assert report.splitlines() == ([FAILURE] if destination == "file" else [])
    assert "Pinned base pull did not complete" in reporting._plain_error(log)
    assert reporting.SENTINEL not in log + report
    assert "unauthorized" not in (log + report).lower()


@pytest.mark.parametrize(
    "message,category",
    [
        ("TOOMANYREQUESTS", "rate-limit"),
        ("no space left on device", "disk-full"),
        ("There is not enough space on the disk", "disk-full"),
        ("TLS handshake timeout", "network"),
        ("connection reset by peer", "network"),
        ("unrecognized response", "unknown"),
    ],
)
def test_pull_category_uses_last_response_only(
    tmp_path, monkeypatch, message, category
):
    # Attempts one through three are registry refusals.
    _vary_pull_exits(tmp_path, monkeypatch, 74, final_message=message)
    status, calls, log, report = reporting._exercise(tmp_path, "exhaust")

    assert status != 0
    assert calls == reporting._expected_trace(4)
    assert "Pinned base pull attempt 4 failed (exit 74)" in log
    labels = [line for line in log.splitlines() if line.startswith("Pull failure ")]
    assert labels == [f"Pull failure category: {category}"]
    assert report.splitlines() == [FAILURE.replace("registry-auth", category)]
    assert message not in log + report
    assert "unauthorized" not in (log + report).lower()
    assert reporting.SENTINEL not in log + report


@pytest.mark.parametrize("scenario", ["busy", "cached", "readiness", "build"])
def test_other_failures_have_no_pull_category(tmp_path, scenario):
    status, _, log, report = reporting._exercise(tmp_path, scenario)

    assert status != 0
    assert "Pull failure category:" not in log + report
    assert report == ""
