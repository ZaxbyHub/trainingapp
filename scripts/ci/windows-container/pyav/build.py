"""CI-only: build lavfi on Noble, then stage one wheel on Windows."""

import base64
import hashlib
import lzma
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DLL = "avdevice-62-6a083fbc7c2774f0ed607443d44f35ba.dll"
DLL_HASH = "72d65dda7efd5b45e1c6a187ca1817700b9528a0b3f2916eaf47b56656c979b3"


WHEELS = {
    "311": "c8b14e684be2f5e47db89057f4e437906f0abeaf94ceac716ba52373784a44f0",
    "312": "b1458514f34cb3ba709ebc5fc5bf4d64104f8d8fc3e5a5407362d8408a07cc1f",
}


# Each half travels as one environment variable, which Windows limits to
# 32,767 characters. The current payload is 20,000 + 16,112.
FIRST = 20000
ENV_LIMIT = 32767


def split(data):
    first, second = data[:FIRST], data[FIRST:]
    if not second or len(second) > ENV_LIMIT:
        raise ValueError(f"device payload has {len(data)} characters; cannot split it")
    return first, second


def verify(path, expected):
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if actual != expected:
        raise ValueError(f"{path.name}: expected {expected}, got {actual}")


def _open_locked_input(url, basename):
    try:
        return urllib.request.urlopen(url, timeout=90), False
    except HTTPError as error:
        status = error.code
        error.close()
        if (
            status != 403
            or not url.startswith("https://archive.ubuntu.com/ubuntu/pool/")
            or not url.endswith(".deb")
            or "?" in url
            or "#" in url
        ):
            raise RuntimeError(f"{basename}: primary HTTP {status}") from None

    mirror = url.replace("https://archive.ubuntu.com", "https://mirrors.kernel.org", 1)
    try:
        return urllib.request.urlopen(mirror, timeout=90), True
    except HTTPError as error:
        status = error.code
        error.close()
        raise RuntimeError(f"{basename}: alternate HTTP {status}") from None
    except Exception:
        # The last HTTP status came from the primary. Omit transport details.
        raise RuntimeError(f"{basename}: alternate failed after HTTP 403") from None


def _read_alternate(response, basename):
    try:
        return response.read(64 * 1024)
    except Exception:
        raise RuntimeError(
            f"{basename}: alternate read failed after HTTP 403"
        ) from None


def inputs(version):
    for line in (HERE / "sources.lock").read_text().splitlines():
        digest, url = line.split()
        path = Path(urlsplit(url).path.rsplit("/", 1)[-1])
        if version and not path.name.startswith(("pefile-", f"av-16.0.1-cp{version}-")):
            continue
        response, used_alternate = _open_locked_input(url, path.name)
        with response, path.open("xb") as out:
            if used_alternate:
                while chunk := _read_alternate(response, path.name):
                    out.write(chunk)
            else:
                shutil.copyfileobj(response, out)
        verify(path, digest)
        if used_alternate:
            print(f"{path.name}: verified alternate after HTTP 403")
        if path.name.startswith("pefile-"):
            sys.path.insert(0, str(path.resolve()))


def compile_device():
    for deb in sorted(Path().glob("*.deb")):
        subprocess.run(["dpkg-deb", "-x", deb, "tool"], check=True)
    tools = Path("tool/usr/bin").resolve()
    (tools / "x86_64-w64-mingw32-gcc").symlink_to("x86_64-w64-mingw32-gcc-posix")
    os.environ.update(
        PATH=f"{tools}:/usr/bin:/bin", LC_ALL="C", SOURCE_DATE_EPOCH="1700000000"
    )
    for wheel in Path().glob("av-*.whl"):
        with zipfile.ZipFile(wheel) as src:
            src.extractall("w" + wheel.name.split("-")[2][2:])
    subprocess.run(["tar", "-xf", "ffmpeg-8.0.1.tar.xz"], check=True)
    subprocess.run(
        [
            "./configure",
            "--target-os=mingw32",
            "--arch=x86_64",
            "--cross-prefix=x86_64-w64-mingw32-",
            "--disable-autodetect",
            "--disable-programs",
            "--disable-doc",
            "--disable-debug",
            "--disable-everything",
            "--enable-indev=lavfi",
            "--disable-x86asm",
            "--disable-network",
        ],
        cwd="ffmpeg-8.0.1",
        check=True,
    )
    subprocess.run(
        ["make", "-j4", "libavdevice/libavdevice.a"], cwd="ffmpeg-8.0.1", check=True
    )
    import relink  # runs ABI and import checks on the new DLL

    return relink.out


def main():
    if not __debug__:
        raise RuntimeError("PE assertions must be enabled")
    if sys.argv[1:] != ["build"] and not (
        len(sys.argv) == 4 and sys.argv[1] == "stage"
    ):
        raise SystemExit("usage: build.py build | stage 3.11|3.12 NEW_DIRECTORY")
    stage = sys.argv[1] == "stage"
    version = {"3.11": "311", "3.12": "312"}[sys.argv[2]] if stage else None
    target = Path(sys.argv[3]).resolve() if stage else None
    previous = Path.cwd()
    with tempfile.TemporaryDirectory() as directory:
        os.chdir(directory)
        try:
            inputs(version)
            dll = Path("built") / DLL
            if stage:
                dll.parent.mkdir()
                encoded = os.environ["AV_FIRST"] + os.environ["AV_SECOND"]
                decoder = lzma.LZMADecompressor(memlimit=32 * 1024 * 1024)
                dll.write_bytes(
                    decoder.decompress(
                        base64.b64decode(encoded, validate=True), max_length=65536
                    )
                )
                if not decoder.eof or decoder.unused_data:
                    raise ValueError("invalid device payload")
            else:
                compile_device()
            verify(dll, DLL_HASH)
            from pack import pack

            for v in [version] if stage else ["311", "312"]:
                wheel = pack(v)
                digest = WHEELS[v]
                verify(wheel, digest)
                print(wheel.name, digest)
                if target is not None:
                    target.mkdir()
                    shutil.copyfile(wheel, target / wheel.name)
                    (target / "av.txt").write_text(
                        f"av==16.0.1 --hash=sha256:{digest}\n", encoding="ascii"
                    )
            if not stage:
                data = base64.b64encode(lzma.compress(dll.read_bytes())).decode("ascii")
                first, second = split(data)
                with open(os.environ["GITHUB_OUTPUT"], "a", encoding="ascii") as output:
                    print("first=" + first, file=output)
                    print("second=" + second, file=output)
        finally:
            os.chdir(previous)


if __name__ == "__main__":
    main()
