# Server Core PyAV (CI only)

PyAV 16.0.1 links to Windows capture APIs absent from Server Core. Build
only FFmpeg 8.0.1 libavdevice with lavfi input, not hardware capture.
Keep the bundled DLL name, check exports against both original wheels,
verify imports, and scan all 80 native members per wheel. No Windows OS
files are supplied. This is not a production or distribution build.

`build.py build` extracts the hash-locked Noble MinGW packages without
installation, checks the locked device and both wheel digests, and emits
only the compressed replacement as two base64 step outputs (below the
Windows per-variable limit). Nothing goes to a package or artifact store.
`stage` treats the outputs as data, checks the DLL against the committed
hash, and repacks one verified upstream wheel. ZIP_STORED avoids host zlib
variation. The new wheelhouse is a sibling of the checkout, never in it.
Only the wheel and a single-hash pip requirement go there. Docker uses
`context/` as the build context and copies `src/` separately.

Local cold check on Ubuntu 24.04 x64 with Python 3.13.13, from this folder:

```sh
set -eu
work=$(mktemp -d)
GITHUB_OUTPUT="$work/output" python -B build.py build
export AV_FIRST="$(sed -n 's/^first=//p' "$work/output")"
export AV_SECOND="$(sed -n 's/^second=//p' "$work/output")"
for v in 3.11 3.12; do
    python -B build.py stage "$v" "$work/$v"
    python -m pip install --no-cache-dir --no-compile --no-deps --no-index \
        --target "$work/install-$v" --platform win_amd64 --python-version "$v" \
        --find-links "$work/$v" --only-binary=:all: --require-hashes -r "$work/$v/av.txt"
done
```

This verifies packaging, not native loading. The Windows matrix still
requires cold Docker, pip check, ContainerUser import and the full suite.
Do not publish these outputs; review licensing and source obligations
before any proposed redistribution.
