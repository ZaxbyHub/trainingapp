import hashlib
import subprocess
from pathlib import Path

import pefile

base = Path("w311/av.libs")
cc = "x86_64-w64-mingw32-"


def pe(path, dirs):
    p = pefile.PE(str(path), fast_load=True)
    p.parse_data_directories(directories=dirs)
    return p


def exports(path):
    return {
        s.name.decode() for s in pe(path, [0]).DIRECTORY_ENTRY_EXPORT.symbols if s.name
    }


libs = []
for lib in ["avutil", "avfilter", "avcodec", "avformat", "avdevice"]:
    (dll,) = base.glob(lib + "-*.dll")
    assert dll.read_bytes() == (Path("w312/av.libs") / dll.name).read_bytes()
    f = Path(lib + ".def")
    f.write_text("EXPORTS\n" + "\n".join(sorted(exports(dll))) + "\n")
    if lib != "avdevice":
        libs.append(lib + ".dll.a")
        subprocess.run(
            [cc + "dlltool", "-D", dll.name, "-d", str(f), "-l", libs[-1]], check=True
        )
out = Path("built") / dll.name
out.parent.mkdir(exist_ok=True)
subprocess.run(
    [
        cc + "gcc",
        "-shared",
        "-static-libgcc",
        "-s",
        "-Wl,--no-insert-timestamp",
        "avdevice.def",
        "-Wl,--whole-archive",
        "ffmpeg-8.0.1/libavdevice/libavdevice.a",
        "-Wl,--no-whole-archive",
        *libs,
        "-o",
        str(out),
    ],
    check=True,
)
assert exports(out) == exports(dll) and exports(out)
print(
    out,
    hashlib.sha256(out.read_bytes()).hexdigest(),
    len(exports(out)),
    "matching exports",
)
for i in pe(out, [1]).DIRECTORY_ENTRY_IMPORT:
    lib = i.dll.decode()
    print(lib)
    if lib.lower() not in ("kernel32.dll", "msvcrt.dll"):
        assert lib in [x.name for x in base.glob("*.dll")]
        assert {s.name.decode() for s in i.imports} <= exports(base / lib)
