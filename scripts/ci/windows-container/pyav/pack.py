import base64
import csv
import hashlib
import io
import zipfile
from pathlib import Path

import pefile

(replacement,) = Path("built").glob("avdevice*.dll")


def pack(v):
    src = Path(f"av-16.0.1-cp{v}-cp{v}-win_amd64.whl")
    dest = Path("built") / src.name.replace("16.0.1-", "16.0.1-1servercore-")
    rows = io.StringIO()
    writer = csv.writer(rows)
    count = 0
    with zipfile.ZipFile(src) as z, zipfile.ZipFile(dest, "w") as out:
        for n in z.namelist():
            if n.endswith(".dist-info/RECORD"):
                record = n
                continue
            b = z.read(n)
            if n == "av.libs/" + replacement.name:
                b = replacement.read_bytes()
            if n.endswith(".dist-info/WHEEL"):
                b = b.rstrip() + b"\nBuild: 1servercore\n"
            if n.lower().endswith((".pyd", ".dll")):
                p = pefile.PE(data=b, fast_load=True)
                p.parse_data_directories(directories=[1, 13])
                count += 1
                assert p.DIRECTORY_ENTRY_IMPORT and p.FILE_HEADER.Machine == 0x8664
                assert not any(
                    i.dll.lower() in [b"avicap32.dll", b"msvfw32.dll"]
                    for a in ["DIRECTORY_ENTRY_IMPORT", "DIRECTORY_ENTRY_DELAY_IMPORT"]
                    for i in getattr(p, a, [])
                )
            writer.writerow(
                [
                    n,
                    "sha256="
                    + base64.urlsafe_b64encode(hashlib.sha256(b).digest())
                    .decode()
                    .rstrip("="),
                    len(b),
                ]
            )
            out.writestr(z.getinfo(n), b, compress_type=zipfile.ZIP_STORED)
        assert count == 80
        writer.writerow([record, "", ""])
        out.writestr(
            z.getinfo(record), rows.getvalue(), compress_type=zipfile.ZIP_STORED
        )
    return dest
