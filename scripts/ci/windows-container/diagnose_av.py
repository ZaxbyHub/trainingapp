"""Report loader errors in a fresh process after the required smoke import fails."""

import ctypes
import os
import sys
from importlib.metadata import distribution
from pathlib import Path


def external_dlls(minor):
    # Non-bundled PE imports reachable from _core in both av.txt wheels.
    # In particular, FFmpeg avdevice directly imports AVICAP32.
    return (
        "avicap32.dll",
        "api-ms-win-crt-runtime-l1-1-0.dll",
        "bcrypt.dll",
        "crypt32.dll",
        "gdi32.dll",
        "kernel32.dll",
        "msvcrt.dll",
        "ncrypt.dll",
        "ole32.dll",
        "oleaut32.dll",
        f"python3{minor}.dll",
        "secur32.dll",
        "shlwapi.dll",
        "user32.dll",
        "vcruntime140.dll",
        "ws2_32.dll",
    )


def wheel_files(root):
    yield from sorted((root / "av.libs").glob("*.dll"))
    yield from (root / "av").glob("_core*.pyd")


def probe(target):
    try:
        ctypes.CDLL(str(target))
    except OSError as exc:
        print(f"PyAV load FAILED: {target}: {exc}")
    else:
        print(f"PyAV load OK: {target}")


if __name__ == "__main__":
    av = distribution("av")
    root = Path(av.locate_file(""))
    print(f"PyAV {av.version} at {root}; interpreter={sys.executable}")
    for dll in external_dlls(sys.version_info.minor):
        probe(dll)
    # Mirror delvewheel's search path only in this diagnostic process.
    with os.add_dll_directory(str(root / "av.libs")):
        for binary in wheel_files(root):
            probe(binary)
