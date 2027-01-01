import hashlib
import importlib.util
import io
import re
import sys
import traceback
import urllib.request
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit

import pytest

PYAV = Path(__file__).resolve().parents[1] / "scripts/ci/windows-container/pyav"
ARCHIVE = "https://archive.ubuntu.com"
MIRROR = "https://mirrors.kernel.org"
PRIVATE = "https://user:pass@private.invalid/x?temporary_key=synthetic"
CORRUPT = b"not the locked bytes\n"


def _urls():
    rows = (PYAV / "sources.lock").read_text(encoding="ascii").splitlines()
    urls = []
    for row in rows:
        digest, url = row.split(maxsplit=1)
        assert re.fullmatch(r"[0-9a-f]{64}", digest)
        urls.append(url)
    assert len(urls) == 10
    return urls


def _name(url):
    return Path(urlsplit(url).path).name


def _deb(url):
    return url.startswith(ARCHIVE + "/ubuntu/pool/") and url.endswith(".deb")


def _alt(url):
    return MIRROR + url[len(ARCHIVE) :]


def _bytes(url):
    return (_name(url) + "\n").encode("ascii")


def _setup(monkeypatch, tmp_path, urls, opener):
    root = tmp_path / "pyav"
    root.mkdir()
    downloads = root / "downloads"
    downloads.mkdir()

    def row(url):
        digest = hashlib.sha256(_bytes(url)).hexdigest()
        return f"{digest}  {url}\n"

    lock = "".join(row(url) for url in urls)
    (root / "sources.lock").write_text(lock, encoding="ascii")
    spec = importlib.util.spec_from_file_location(
        "lavfi_download_test_build", PYAV / "build.py"
    )
    assert spec is not None and spec.loader is not None
    build = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(build)
    # A verified pefile adds its archive to the import path.
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(build, "HERE", root)
    monkeypatch.setattr(urllib.request, "urlopen", opener)
    monkeypatch.chdir(downloads)
    return build, downloads


def _url(request):
    return getattr(request, "full_url", request)


def _http(status, errors):
    body = io.BytesIO(b"private body")
    error = HTTPError(PRIVATE, status, "private reason", None, body)
    errors.append(error)
    return error


def _safe(error, name, route, status, capsys):
    assert name in str(error) and route in str(error)
    assert re.search(rf"\b{status}\b", str(error))
    assert error.__cause__ is None and error.__suppress_context__
    out, err = capsys.readouterr()
    assert "verified alternate" not in out + err
    report = "".join(traceback.format_exception(error)) + out + err
    for secret in (
        ARCHIVE,
        MIRROR,
        "private.invalid",
        "temporary_key",
        "private reason",
        "private body",
        "HTTPError",
    ):
        assert secret not in report


def _closed(errors):
    assert all(error.fp is not None and error.fp.closed for error in errors)


def test_verified_primary_has_no_alternate_notice(monkeypatch, tmp_path, capsys):
    urls = _urls()
    calls = []

    def open_url(request, timeout):
        url = _url(request)
        calls.append((url, timeout))
        return io.BytesIO(_bytes(url))

    build, downloads = _setup(monkeypatch, tmp_path, urls, open_url)
    build.inputs(None)
    assert calls == [(url, 90) for url in urls]
    for url in urls:
        assert (downloads / _name(url)).read_bytes() == _bytes(url)
    out, err = capsys.readouterr()
    assert "alternate" not in (out + err).lower(), "primary reported as alternate"


def test_locked_row_order_and_verified_alternates(monkeypatch, tmp_path, capsys):
    urls = _urls()
    calls, errors, responses = [], [], []

    def open_url(request, timeout):
        url = _url(request)
        calls.append((url, timeout))
        if _deb(url):
            raise _http(403, errors)
        response = io.BytesIO(_bytes(url))
        responses.append(response)
        return response

    build, downloads = _setup(monkeypatch, tmp_path, urls, open_url)
    build.inputs(None)
    expected = []
    for url in urls:
        expected.append(url)
        if _deb(url):
            expected.append(_alt(url))
    assert [url for url, _ in calls] == expected
    assert all(timeout == 90 for _, timeout in calls)
    assert all(response.closed for response in responses)
    _closed(errors)
    for url in urls:
        assert (downloads / _name(url)).read_bytes() == _bytes(url)
    lines = capsys.readouterr().out.splitlines()
    for url in filter(_deb, urls):
        assert any(
            _name(url) in line and "alternate" in line and "403" in line
            for line in lines
        )


@pytest.mark.parametrize("version", ["311", "312"])
def test_stage_filter(version, monkeypatch, tmp_path):
    urls = _urls()
    selected = [
        url
        for url in urls
        if _name(url).startswith("pefile-")
        or _name(url).startswith(f"av-16.0.1-cp{version}-")
    ]
    assert len(selected) == 2
    calls = []

    def open_url(request, timeout):
        calls.append((_url(request), timeout))
        return io.BytesIO(_bytes(_url(request)))

    build, _ = _setup(monkeypatch, tmp_path, urls, open_url)
    build.inputs(version)
    assert calls == [(url, 90) for url in selected]


def test_corrupt_pefile_does_not_change_sys_path(monkeypatch, tmp_path):
    url = next(row for row in _urls() if _name(row).startswith("pefile-"))
    calls = []

    def open_url(request, timeout):
        calls.append((_url(request), timeout))
        return io.BytesIO(CORRUPT)

    build, _ = _setup(monkeypatch, tmp_path, [url], open_url)
    before = list(sys.path)
    with pytest.raises(ValueError):
        build.inputs("311")
    assert sys.path == before
    assert calls == [(url, 90)]


@pytest.mark.parametrize("kind", ["corrupt", "read"])
def test_corrupt_or_unreadable_primary_is_not_retried(kind, monkeypatch, tmp_path):
    url = next(row for row in _urls() if _deb(row))
    calls = []
    failure = OSError("synthetic read failure")

    class Broken(io.BytesIO):
        def read(self, *_args):
            raise failure

    response = Broken()

    def open_url(request, timeout):
        calls.append((_url(request), timeout))
        return io.BytesIO(CORRUPT) if kind == "corrupt" else response

    build, _ = _setup(monkeypatch, tmp_path, [url], open_url)
    expected = ValueError if kind == "corrupt" else OSError
    with pytest.raises(expected) as caught:
        build.inputs(None)
    if kind == "read":
        assert caught.value is failure and response.closed
    assert calls == [(url, 90)]


def test_corrupt_alternate_has_no_success_notice(monkeypatch, tmp_path, capsys):
    url = next(row for row in _urls() if _deb(row))
    calls, errors = [], []

    def open_url(request, timeout):
        requested = _url(request)
        calls.append((requested, timeout))
        if requested == url:
            raise _http(403, errors)
        return io.BytesIO(CORRUPT)

    build, _ = _setup(monkeypatch, tmp_path, [url], open_url)
    with pytest.raises(ValueError):
        build.inputs(None)
    assert calls == [(url, 90), (_alt(url), 90)]
    assert "alternate" not in capsys.readouterr().out
    _closed(errors)


@pytest.mark.parametrize(
    "kind,primary,alternate,route,last",
    [
        ("wheel", 403, None, "primary", 403),
        ("scheme", 403, None, "primary", 403),
        ("host", 403, None, "primary", 403),
        ("path", 403, None, "primary", 403),
        ("suffix", 403, None, "primary", 403),
        ("query", 403, None, "primary", 403),
        ("fragment", 403, None, "primary", 403),
        ("deb", 429, None, "primary", 429),
        ("deb", 403, 404, "alternate", 404),
    ],
)
def test_terminal_http_errors(
    kind, primary, alternate, route, last, monkeypatch, tmp_path, capsys
):
    urls = _urls()
    package = next(row for row in urls if _deb(row))
    url = {
        "deb": package,
        "wheel": next(row for row in urls if row.endswith(".whl")),
        "scheme": package.replace("https:", "http:"),
        "host": package.replace(ARCHIVE, ARCHIVE + ".invalid"),
        "path": package.replace("/pool/", "/pool-other/"),
        "suffix": package + ".txt",
        # Keep the raw suffix eligible so only the delimiter excludes each URL.
        "query": package + "?temporary_key=copy.deb",
        "fragment": package + "#temporary_key.deb",
    }[kind]
    errors, calls = [], []

    def open_url(request, timeout):
        requested = _url(request)
        calls.append((requested, timeout))
        code = alternate if requested == _alt(url) else primary
        if code is None:
            pytest.fail("unexpected alternate request")
        raise _http(code, errors)

    build, downloads = _setup(monkeypatch, tmp_path, [url], open_url)
    with pytest.raises(RuntimeError) as caught:
        build.inputs(None)
    _safe(caught.value, _name(url), route, last, capsys)
    expected = [(url, 90)]
    if alternate is not None:
        expected.append((_alt(url), 90))
    assert calls == expected
    assert list(downloads.iterdir()) == []
    _closed(errors)


@pytest.mark.parametrize("error_type", [URLError, TimeoutError, ValueError])
def test_alternate_failure_is_hidden(monkeypatch, tmp_path, error_type, capsys):
    url = next(row for row in _urls() if _deb(row))
    errors, calls = [], []

    def open_url(request, timeout):
        requested = _url(request)
        calls.append((requested, timeout))
        if requested == url:
            raise _http(403, errors)
        reason = PRIVATE + " private reason"
        raise error_type(reason)

    build, downloads = _setup(monkeypatch, tmp_path, [url], open_url)
    with pytest.raises(RuntimeError) as caught:
        build.inputs(None)
    _safe(caught.value, _name(url), "alternate", 403, capsys)
    assert calls == [(url, 90), (_alt(url), 90)]
    assert list(downloads.iterdir()) == []
    _closed(errors)


def _alternate_download(monkeypatch, tmp_path, response):
    url = next(row for row in _urls() if _deb(row))
    calls, errors = [], []

    def open_url(request, timeout):
        requested = _url(request)
        calls.append((requested, timeout))
        if requested == url:
            raise _http(403, errors)
        return response

    build, _ = _setup(monkeypatch, tmp_path, [url], open_url)
    return build, url, calls, errors


def test_interrupted_alternate_read_stops_build(monkeypatch, tmp_path, capsys):
    class Interrupted(io.BytesIO):
        def read(self, size=-1):
            if self.tell():
                raise OSError(PRIVATE)
            return super().read(size)

    def unexpected(*args, **kwargs):
        pytest.fail("incomplete download reached verification or extraction")

    response = Interrupted(b"partial")
    build, url, calls, errors = _alternate_download(monkeypatch, tmp_path, response)
    monkeypatch.setattr(sys, "argv", ["build.py", "build"])
    monkeypatch.setattr(build, "verify", unexpected)
    monkeypatch.setattr(build, "compile_device", unexpected)
    with pytest.raises(RuntimeError) as caught:
        build.main()
    _safe(caught.value, _name(url), "alternate", 403, capsys)
    assert calls == [(url, 90), (_alt(url), 90)]
    assert response.closed
    _closed(errors)


@pytest.mark.parametrize("operation", ["open", "write"])
def test_alternate_destination_error_is_unchanged(operation, monkeypatch, tmp_path):
    failure = OSError("synthetic disk error")
    response = io.BytesIO(b"partial")
    build, url, calls, errors = _alternate_download(monkeypatch, tmp_path, response)
    original = Path.open

    class BrokenDestination(io.BytesIO):
        def write(self, data):
            raise failure

    def open_path(path, mode="r", *args, **kwargs):
        if mode != "xb":
            return original(path, mode, *args, **kwargs)
        if operation == "open":
            raise failure
        return BrokenDestination()

    monkeypatch.setattr(Path, "open", open_path)
    with pytest.raises(OSError) as caught:
        build.inputs(None)
    assert caught.value is failure and response.closed
    assert calls == [(url, 90), (_alt(url), 90)]
    _closed(errors)


def test_primary_non_http_exception_is_unchanged(monkeypatch, tmp_path):
    url = next(row for row in _urls() if _deb(row))
    original = URLError("synthetic opener failure")
    calls = []

    def open_url(request, timeout):
        calls.append((_url(request), timeout))
        raise original

    build, downloads = _setup(monkeypatch, tmp_path, [url], open_url)
    with pytest.raises(URLError) as caught:
        build.inputs(None)
    assert caught.value is original
    assert calls == [(url, 90)]
    assert list(downloads.iterdir()) == []


def test_main_build_fails_before_extraction(monkeypatch, tmp_path, capsys):
    urls = _urls()
    url = next(row for row in urls if _deb(row))
    calls, errors, subprocess_calls = [], [], []

    def open_url(request, timeout):
        requested = _url(request)
        calls.append((requested, timeout))
        if requested == url:
            raise _http(403, errors)
        if requested == _alt(url):
            raise _http(404, errors)
        return io.BytesIO(_bytes(requested))

    build, _ = _setup(monkeypatch, tmp_path, urls, open_url)
    monkeypatch.setattr(sys, "argv", ["build.py", "build"])
    monkeypatch.setattr(
        build.subprocess, "run", lambda *args, **kwargs: subprocess_calls.append(args)
    )
    with pytest.raises(RuntimeError) as caught:
        build.main()
    _safe(caught.value, _name(url), "alternate", 404, capsys)
    assert [item[0] for item in calls] == urls[: urls.index(url)] + [url, _alt(url)]
    assert all(timeout == 90 for _, timeout in calls)
    assert subprocess_calls == []
    _closed(errors)
