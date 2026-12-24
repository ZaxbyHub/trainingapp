"""Windows CI only. Observe the benchmark's own model, never load one."""

import ctypes
import json
import os
import re
import sys
from contextlib import nullcontext

import psutil


def _python_allocator():
    # Optional private CPython export. Do not infer the active allocator from env.
    name = ctypes.pythonapi._PyMem_GetCurrentAllocatorName
    name.argtypes = []
    name.restype = ctypes.c_char_p
    return name().decode("ascii")


def _allocator_dlls():
    # Query only already mapped modules. Presence does not imply active use.
    if sys.platform != "win32":
        return None
    handle = ctypes.WinDLL("kernel32").GetModuleHandleW
    handle.argtypes = [ctypes.c_wchar_p]
    handle.restype = ctypes.c_void_p
    names = ("mimalloc.dll", "mimalloc-redirect.dll", "tbbmalloc.dll", "jemalloc.dll")
    return [name for name in names if handle(name)]


def _attention(store):
    encoder = store.embedder.model
    if encoder is None:
        return "not_loaded"
    transformer = encoder[0]
    backbone = getattr(transformer, "auto_model", None)
    if backbone is None:
        backbone = transformer.model
    return backbone.config._attn_implementation


def snapshot(request, phase, store, **measured):
    """Emit outside timers and samplers, including on passing tests under -q."""
    row = dict(node=request.node.nodeid, phase=phase, pid=os.getpid(), **measured)
    process = psutil.Process()
    try:
        memory = process.memory_info()
        row["rss_bytes"] = memory.rss
        if sys.platform == "win32":
            row["private_bytes"] = memory.private
            row["process_peak_rss_bytes"] = memory.peak_wset
    except (
        AttributeError,
        LookupError,
        OSError,
        RuntimeError,
        TypeError,
        ValueError,
        psutil.Error,
    ) as exc:
        row["memory_error"] = type(exc).__name__
    probes = {
        "loaded_allocator_dlls": _allocator_dlls,
        "process_threads": process.num_threads,
        "python_allocator": _python_allocator,
        "torch_threads": lambda: sys.modules["torch"].get_num_threads(),
        "torch_interop_threads": lambda: sys.modules["torch"].get_num_interop_threads(),
        "attention": lambda: _attention(store),
        # Build flags are not proof of which allocator served a given tensor.
        "torch_allocator_flags": lambda: re.findall(
            r"USE_(?:MIMALLOC|JEMALLOC|TBBMALLOC)=\w+",
            sys.modules["torch"]._C._show_config(),
        ),
    }
    for key, probe in probes.items():
        try:
            row[key] = probe()
        except (
            AttributeError,
            LookupError,
            OSError,
            RuntimeError,
            TypeError,
            ValueError,
            psutil.Error,
        ) as exc:
            row[key] = None
            row[key + "_error"] = type(exc).__name__
    capture = request.config.pluginmanager.getplugin("capturemanager")
    with capture.global_and_fixture_disabled() if capture else nullcontext():
        print("\nBENCH_DIAG " + json.dumps(row, sort_keys=True), flush=True)
