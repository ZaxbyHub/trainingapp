import hashlib
import importlib.util
import io
import re
import traceback
import urllib.request
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

import pytest

PYAV = Path(__file__).resolve().parents[1] / "scripts/ci/windows-container/pyav"
ARCHIVE = "https://archive.ubuntu.com"
MIRROR = "https://mirrors.kernel.org"
PACKAGE = "/ubuntu/pool/universe/m/mingw-w64/" "mingw-w64-common_11.0.1-3build1_all.deb"
FFMPEG = "/releases/ffmpeg-8.0.1.tar.xz"
CORRUPT = b"these bytes do not match the lock\n"


@pytest.fixture
def locked_sources():
    rows = {}
    for line in (PYAV / "sources.lock").read_text(encoding="ascii").splitlines():
        _, sources = line.split(maxsplit=1)
        path = urlsplit(sources.split()[0]).path
        if not Path(path).name.startswith("pefile-"):
            rows[path] = sources
    return rows


def _payload(path):
    return f"offline fixture for {path}\n".encode("ascii")


def _configure_inputs(monkeypatch, root, rows, open_url):
    downloads = root / "downloads"
    downloads.mkdir(parents=True)
    (root / "sources.lock").write_text(
        "".join(
            f"{hashlib.sha256(_payload(path)).hexdigest()}  {sources}\n"
            for path, sources in rows.items()
        ),
        encoding="ascii",
    )
    monkeypatch.setattr(urllib.request, "urlopen", open_url)
    spec = importlib.util.spec_from_file_location("lavfi_ci_build", PYAV / "build.py")
    assert spec is not None and spec.loader is not None
    build = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build)
    monkeypatch.setattr(build, "HERE", root)
    monkeypatch.chdir(downloads)
    return build.inputs, downloads


def _url(request):
    return getattr(request, "full_url", request)


def _http_files(available, refused=()):
    def open_url(request, *args, **kwargs):
        url = _url(request)
        if url in refused:
            raise HTTPError(url, 403, "Forbidden", None, io.BytesIO())
        assert url in available, f"unexpected download URL {url}"
        return io.BytesIO(available[url])

    return open_url


def _assert_digest_mismatch(inputs):
    with pytest.raises(ValueError) as failure:
        inputs(None)
    assert hashlib.sha256(_payload(PACKAGE)).hexdigest() in str(failure.value)
    assert hashlib.sha256(CORRUPT).hexdigest() in str(failure.value)


def test_source_route(locked_sources, monkeypatch, tmp_path):
    ubuntu = {
        path
        for path in locked_sources
        if path.startswith("/ubuntu/pool/") and path.endswith(".deb")
    }
    assert PACKAGE in ubuntu
    refused = {f"{ARCHIVE}{path}" for path in ubuntu}
    available = {
        (f"{MIRROR}{path}" if path in ubuntu else sources.split()[0]): _payload(path)
        for path, sources in locked_sources.items()
    }
    inputs, downloads = _configure_inputs(
        monkeypatch,
        tmp_path / "available",
        locked_sources,
        _http_files(available, refused),
    )

    try:
        inputs(None)
    except HTTPError as error:
        if error.code != 403 or error.url not in refused:
            raise
        pytest.fail(
            "locked input provisioning depends on the unavailable route",
            pytrace=False,
        )
    for path in locked_sources:
        assert (downloads / Path(path).name).read_bytes() == _payload(path)

    inputs, _ = _configure_inputs(
        monkeypatch,
        tmp_path / "corrupt-alternate",
        {PACKAGE: locked_sources[PACKAGE]},
        _http_files({f"{MIRROR}{PACKAGE}": CORRUPT}, {f"{ARCHIVE}{PACKAGE}"}),
    )
    _assert_digest_mismatch(inputs)


def test_refused_input(locked_sources, monkeypatch, tmp_path, capsys, caplog):
    redirected_url = (
        "https://redirect-user:redirect-password@redirect.example.invalid/"
        "restricted?temporary_key=redirect-token"
    )
    reason_text = "private-status-text"
    body_text = "private-response-body"

    def check_refusal(path, routes):
        attempts = []

        def refuse(request, *args, **kwargs):
            url = _url(request)
            if len(attempts) >= len(routes) or url != routes[len(attempts)]:
                pytest.fail(f"unexpected download URL {url}")
            attempts.append(url)
            raise HTTPError(
                redirected_url,
                403,
                f"Forbidden at {redirected_url}: {reason_text}",
                None,
                io.BytesIO(body_text.encode("ascii")),
            )

        name = Path(path).name
        inputs, downloads = _configure_inputs(
            monkeypatch, tmp_path / name, {path: locked_sources[path]}, refuse
        )
        caplog.clear()

        with pytest.raises((RuntimeError, HTTPError)) as failure:
            inputs(None)

        captured = capsys.readouterr()
        message = "\n".join(
            (captured.out, captured.err, caplog.text, str(failure.value))
        )
        assert name in message, "failed download does not identify the locked input"
        assert re.search(r"\b403\b", message)
        assert attempts == routes
        assert not (downloads / name).exists()

        report = message + "".join(traceback.format_exception(failure.value))
        for private in (
            "redirect-user",
            "redirect-password",
            "temporary_key",
            "redirect-token",
            reason_text,
            body_text,
        ):
            assert private not in report

    check_refusal(PACKAGE, [f"{ARCHIVE}{PACKAGE}", f"{MIRROR}{PACKAGE}"])
    check_refusal(FFMPEG, [locked_sources[FFMPEG].split()[0]])


def test_digest_mismatch(locked_sources, monkeypatch, tmp_path):
    inputs, _ = _configure_inputs(
        monkeypatch,
        tmp_path,
        {PACKAGE: locked_sources[PACKAGE]},
        _http_files({f"{ARCHIVE}{PACKAGE}": CORRUPT, f"{MIRROR}{PACKAGE}": CORRUPT}),
    )
    _assert_digest_mismatch(inputs)
