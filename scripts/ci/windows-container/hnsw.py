"""Stage one HNSW wheel outside the checkout for this job's Docker context."""

import hashlib
import os
import shutil
import subprocess
import sys
import sysconfig
import tempfile
import urllib.request
import zipfile
from email import message_from_bytes
from pathlib import Path

PUBLISHED = "b7dca27b8896b494456db0fd705b689ac6b73af78e186eb6a42fea2de4f71c6f"
SOURCE = "b6137bedde49fffda6af93b0297fe00429fc61e5a072b1ed9377f909ed95a932"
PYPI = "https://files.pythonhosted.org/packages/"
BINARY_DIR = "d2/32/a91850c7aa8a34f61838913155103808fe90da6f1ea4302731b59e9ba6f2/"
SOURCE_DIR = "c0/59/1224cbae62c7b84c84088cdf6c106b9b2b893783c000d22c442a1672bc75/"


def verify(path, expected):
    if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
        raise ValueError(f"SHA256 mismatch: {path.name}")


def download(directory, path, digest):
    with urllib.request.urlopen(PYPI + directory + path.name, timeout=60) as response:
        path.write_bytes(response.read())
    verify(path, digest)


def inspect_wheel(path, abi):
    tag = f"cp{abi}-cp{abi}-win_amd64"
    if path.name != f"chroma_hnswlib-0.7.3-{tag}.whl":
        raise ValueError(f"Unexpected wheel: {path.name}")
    prefix = "chroma_hnswlib-0.7.3.dist-info/"
    with zipfile.ZipFile(path) as wheel:
        meta = message_from_bytes(wheel.read(prefix + "METADATA"))
        tags = message_from_bytes(wheel.read(prefix + "WHEEL")).get_all("Tag")
        extensions = [n for n in wheel.namelist() if n.endswith(".pyd")]
        if (
            meta["Name"] != "chroma-hnswlib"
            or meta["Version"] != "0.7.3"
            or tags != [tag]
            or extensions != [f"hnswlib.cp{abi}-win_amd64.pyd"]
            or wheel.testzip() is not None
        ):
            raise ValueError("Invalid HNSW wheel contents")


def check_toolchain():
    if (
        sys.platform != "win32"
        or sys.implementation.name != "cpython"
        or sys.version_info[:3] != (3, 12, 10)
        or sysconfig.get_platform() != "win-amd64"
    ):
        raise RuntimeError("Expected Windows CPython 3.12.10 x64")
    vc = Path(os.environ["VCToolsInstallDir"])
    sdk = Path(os.environ["WindowsSdkDir"])
    version = os.environ["WindowsSDKVersion"].rstrip("\\")
    if not vc.name.startswith("14.44.") or version != "10.0.26100.0":
        raise RuntimeError(f"Unexpected MSVC or SDK: {vc}, {version}")
    for tool in ("cl.exe", "link.exe"):
        expected = vc / "bin/Hostx64/x64" / tool
        if not expected.is_file() or Path(shutil.which(tool) or "") != expected:
            raise RuntimeError(f"Expected active tool: {expected}")
    for required in (
        sdk / "Include" / version / "um/Windows.h",
        sdk / "Lib" / version / "um/x64/kernel32.lib",
    ):
        if not required.is_file():
            raise RuntimeError(f"Missing SDK input: {required}")
    print(f"MSVC={vc.name} WindowsSDK={version} Python={sys.version}")


def build(target):
    check_toolchain()
    lock = Path(__file__).resolve().with_name("hnsw-build.txt")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        source = root / "chroma-hnswlib-0.7.3.tar.gz"
        download(SOURCE_DIR, source, SOURCE)
        subprocess.run([sys.executable, "-I", "-m", "venv", root / "env"], check=True)
        pip = [
            root / "env/Scripts/python.exe",
            "-I",
            "-m",
            "pip",
            "--isolated",
            "--disable-pip-version-check",
            "--no-cache-dir",
        ]
        subprocess.run(
            [
                *pip,
                "install",
                "--only-binary=:all:",
                "--require-hashes",
                "--force-reinstall",
                "-r",
                lock,
            ],
            cwd=root,
            check=True,
        )
        # Use exactly the validated vcvars environment, not setuptools discovery.
        subprocess.run(
            [
                *pip,
                "wheel",
                "--no-index",
                "--no-build-isolation",
                "--no-deps",
                "--wheel-dir",
                target,
                source,
            ],
            cwd=root,
            check=True,
            env={**os.environ, "DISTUTILS_USE_SDK": "1"},
        )
    print(f"source_sha256={SOURCE}")


def stage(version, target):
    abi = {"3.11": "311", "3.12": "312"}[version]
    target.mkdir()
    if abi == "311":
        wheel = target / "chroma_hnswlib-0.7.3-cp311-cp311-win_amd64.whl"
        download(BINARY_DIR, wheel, PUBLISHED)
    else:
        build(target)
    (wheel,) = target.iterdir()
    inspect_wheel(wheel, abi)
    digest = hashlib.sha256(wheel.read_bytes()).hexdigest()
    (target / "hnsw.txt").write_text(
        f"chroma-hnswlib==0.7.3 --hash=sha256:{digest}\n", encoding="ascii"
    )
    print(f"{wheel.name} sha256={digest}")


if __name__ == "__main__":
    stage(sys.argv[1], Path(sys.argv[2]).resolve())
