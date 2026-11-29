# ADR-0003: desktop backend architecture — Node main-process server vs Electron-hosted Python sidecar

- **Status:** accepted (2026-09-21)
- **Issue:** [#57 — A7 spike: prove the packaged native stack and choose Node backend vs Electron-hosted Python sidecar](https://github.com/ZaxbyHub/trainingapp/issues/57)
- **Evidence:** `eval/adr0003-matrix.json` (machine-written comparison matrix, provenance-stamped), `eval/adr0003-e2e-evidence.json` (installed-app end-to-end records, installer sha256s, CI run URLs), `spike/measure/measure.mjs` + raw per-run JSON under `spike/measure/results/`, frozen pinning tests `tests/test_adr_0003_desktop_backend.py`; CI build evidence in `.github/workflows/spike-build.yml` runs linked from the evidence JSON. Note: the eval JSONs' `provenance.git_commit` (952ae14) is the spike/measurement commit; the JSONs themselves were committed afterwards in e8fecbb once measurement completed.

## Context

The v1 plan assumed a "Node backend, no compatibility constraint" without packaging proof; the independent review that produced this roadmap slot rejected that premise and demanded a measured comparison before WS-B commits to a shape. By the time this spike executed, WS-B had already landed on the provisional Node default: #59 (Electron scaffold), #61 (backend host with BOTH a Node mode and a sidecar mode — `desktop/main/backend/sidecar-manager.ts` explicitly anticipates "ADR-0003's Python-sidecar option"), #62 (native LLM inference), #63 (store schema), #65/#66/#67. This ADR supplies the missing decision record and tests the assumption against a packaged, installed, measured comparison.

Both slices load the A6-selected models (Quality `gemma-4-e2b-it` Q4_K_M, Fast `lfm2.5-vl-450m` Q4_K_M — ADR-0002) and the A5 embedding model (`bge-small-en-v1.5`, 384 dims) and answer the single frozen `POST /ask/stream` endpoint (contract v2.7.0, #51; #351) : SSE with CRLF separation, `{"token"}` frames, exactly one terminal event, `cancelled: true` on client disconnect, required `grounding`.

> **Supersession note (2026-10-11):** the model lineup quoted in this paragraph is
> historical. The ADR-0002 amendment by #156 replaced it — the desktop tiers are now
> Quality `lfm2.5-2.6b` / Fast `lfm2-1.2b-rag` (both LFM Open License v1.0, text-only,
> no mmproj). The backend-architecture decision itself (Node main-process server) is
> unaffected by that swap.

## Options considered

1. **Node main-process server** — in-process loopback HTTP server inside the Electron main process; `node-llama-cpp` for GGUF inference; `@huggingface/transformers` (onnxruntime-node) for embeddings; `better-sqlite3` + `sqlite-vec` for the store. Packaged as `spike/node-backend/` (NSIS, per-user).
2. **Electron-hosted Python sidecar** — the existing post-#51 FastAPI pipeline (`api_server.py`, `llama-cpp-python`, `sentence-transformers`, ChromaDB) frozen with PyInstaller (onedir) and spawned as a loopback child process by a minimal Electron shell that proxies the SSE stream byte-for-byte. Packaged as `spike/python-sidecar/` (NSIS, per-user) with a separate PyInstaller probe build for the reranker packaging-risk question.

## Comparison (measured, machine-tagged `devstation`)

Methodology: both slices installed from their NSIS installers on the same dev station with the same pre-staged model directory; cold start = spawn→`/health` 200 (median of 3); generation metrics from a ~2k-token prompt (8,272 chars, est. 2,068 tokens) against the warm app; peak RSS = Windows `Working Set - Peak` aggregated over the full process tree across the ready→terminal window; cancellation = client disconnect mid-generation → server-side stop confirmation with a CPU-plateau check; install size = installed directory size (models staged OUTSIDE the installer for both slices — #84 owns model packaging, so bundling them would add the same 6+ GB to both and say nothing about the backend decision). All values are written by `spike/measure/measure.mjs` into `eval/adr0003-matrix.json` and quoted here verbatim.

| Metric | Node backend | Python sidecar |
|---|---|---|
| Install size (MB, app+deps; models external) | 1373.7 MB | 2066.9 MB |
| Cold start to first-ready (s, median of 3) | 0.54 s | 5.247 s |
| First-token latency (s, 2k-token prompt) | 1.295 s | blocked: GGUF model load fails with Windows Error 0xc000001d (STATUS_ILLEGAL_INSTRUCTION) in the runtime-copied PyInstaller sidecar; retrieval and health serve normally |
| Decode tok/s (2k-token prompt) | 0.94 | blocked: GGUF model load fails with Windows Error 0xc000001d (STATUS_ILLEGAL_INSTRUCTION) in the runtime-copied PyInstaller sidecar; retrieval and health serve normally |
| Peak RSS during generation (MB, process tree) | 2145.1 MB | 459.5 MB (LLM load fails — see the packaging finding below; no generation resident) |
| CI build reliability (clean windows runner) | 1/1 runs green (run 35666173313) | build green 1/1 (plus one upload-403 retry on the earlier run); LLM runtime-blocked at measurement (run 35666173313) |
| Cancellation stop (client disconnect → server stop) | 110 ms (CPU idle confirmed within 5 s) | blocked: no generation to cancel (LLM unavailable in the frozen build) |

The python-sidecar install-size cell includes the llama_cpp runtime copy required by its packaging config (finding F1 below). The python-sidecar first-token/decode/cancellation rows are BLOCKED, not omitted: the packaged sidecar boots (uvicorn + ChromaDB + bge embedding + retrieval all serve `/health` with `engine_ready: true`), but its GGUF inference crashes.

## Decision

We chose the node backend: the Electron main-process Node server (option 1) is the desktop backend architecture, confirmed as the production default for #61/#62 and the WS-B baseline going forward. `desktop/main/backend/index.ts` keeps `mode: 'node'` as the default with the sidecar path remaining available for future need, now backed by measured evidence instead of an unproven assumption.

Why (from the matrix, all values above quoted from `eval/adr0003-matrix.json`):

1. The Node slice is fully proven packaged: it installs, boots in 0.540 s (median of 3), streams a real answer through the frozen contract (first token 1.295 s on the 2k prompt, 2145.1 MB peak RSS), cancels in 110 ms with CPU work confirmed stopped, and builds green in a clean CI runner.
2. The Python sidecar is decisively blocked on packaged GGUF inference: llama-cpp-python 0.3.35 access-violates inside `llama_model_load` in ANY PyInstaller-frozen process on this toolchain, reproduced in a minimal probe and unaffected by every documented mitigation (32 MB PE stack reserve, OpenMP preloads and `KMP_DUPLICATE_LIB_OK`, real-file package layout outside the PYZ, explicit DLL search paths). The identical venv layout works, isolating the failure to the frozen environment. A desktop backend whose packaged LLM cannot load is not shippable, regardless of the remaining metrics.
3. Supporting deltas favor Node: a 693.2 MB smaller installed footprint (1373.7 vs 2066.9 MB) and a 9.7× faster cold start (0.540 vs 5.247 s), both measured before any LLM load in either slice.
4. The Python pipeline's genuine advantage — its richer, already-tested RAG pipeline — is preserved by the decision: the Node host already implements the same frozen contract and store schema (#61, #63, #65), and sidecar-manager remains in tree should a future packaged-Python capability (e.g. a PyInstaller fix upstream or a non-llama Python service) justify revisiting.

### Packaging findings the decision rests on (all machine-recorded in `eval/` + `spike/measure/results/`)

- **F1 — frozen llama-cpp-python (BLOCKER for option 2):** the packaged sidecar's GGUF inference cannot load, reproducibly, across every packaging variant attempted: (a) the shipped CI-built artifact (run 35666173313, real-file llama_cpp layout + LFS-materialized weights) fails at model load with `Windows Error 0xc000001d` (STATUS_ILLEGAL_INSTRUCTION); (b) the locally-built variant access-violates reading `0x0` inside `llama_model_load`; (c) an intermediate variant failed at the import boundary ("llama-cpp-python not installed"). The identical venv layout loads the same GGUF and streams, isolating the failure to the PyInstaller-frozen environment; mitigations attempted and recorded include real-file (non-PYZ) package layout, PE stack reserve 32 MB, `KMP_DUPLICATE_LIB_OK=TRUE` + OpenMP preloads, torch/onnxruntime/numpy generation pins, and LFS-materialized weights. Fix direction for a future revisit: an upstream llama-cpp-python release that freezes cleanly, or PyInstaller loader changes — neither exists today on the pinned stack.
- **F2 — modern scientific-Wheel generation fails frozen:** torch 2.14+cpu fails DLL init (WinError 1114, `c10.dll`), onnxruntime 1.30 segfaults at import under PyInstaller onedir; the working sidecar pin set is torch==2.2.2 / onnxruntime==1.17.3 / numpy<2 plus chromadb walk-based module collection (`collect_submodules` misses chromadb's executor/segment plugin trees), `collect_data_files('chromadb')` for importlib.resources migrations, and explicit `chromadb.migrations`/`chromadb.telemetry.product.posthog` hiddenimports.
  > **Amendment note (2026-11-29):** the torch pin in `requirements.txt` has moved from the
  > 2.2.2 this finding recorded to **2.13.0**, and the ADR's pin set is no longer what the
  > frozen build installs. Two reasons, both measured:
  >
  > - **The pin did not exist.** `requirements.txt` carried no torch line at all - the
  >   `sentence-transformers` range required `torch>=1.11.0` unbounded - so the shipped
  >   Windows build resolved torch 2.15.0, the generation this finding says cannot
  >   initialise. The unpinned float was the defect.
  > - **2.2.2 is no longer affordable.** Queried against OSV *with* the version, torch
  >   2.2.2 carries **24** open advisories, and `torch` was not among the packages in
  >   `.github/pip-audit-ignore.json`, so pinning it would have turned the required
  >   `python-conformance` job red. **2.13.0 is the newest release below this finding's
  >   2.14 threshold and carries zero advisories**, so it satisfies the frozen constraint
  >   *and* the advisory gate with no new accepted-risk entry. The threshold itself is
  >   confirmed by an executed frozen probe: torch 2.13.0 imports and runs a tensor op and
  >   a BLAS matmul inside a PyInstaller onedir bundle built with this repo's own
  >   `collect_dynamic_libs('torch')` plus the `hook_torch_dll.py` runtime hook.
  >
  > The `onnxruntime==1.17.3` and `numpy<2` pins this finding names are also not in
  > `requirements.txt`: `onnxruntime` is not in the shipped Python graph at all (only the
  > `bench/` and `eval/` development scripts import it), and `numpy` arrives transitively
  > through `chromadb` and floats to the 2.x line.
  >
  > One caveat this finding does not cover: `vector_store.py` wraps its
  > `sentence_transformers` import in `try/except ImportError`, so a frozen DLL-init
  > failure surfaces as a **silently disabled** embedding stack rather than a crash. A
  > successful `build.yml` run therefore does not prove that torch initialises frozen -
  > the startup path imports the ML stack lazily.
- **F3 — the reranker packaging risk (the issue's named defect) is confirmed and is TWO defects:** (a) with the repo-pinned sentence-transformers (<3.0.0; 2.7.0 in the sidecar venv), `reranking.py:62`'s `CrossEncoder(..., local_files_only=True)` raises TypeError — the packaged 2.7 CrossEncoder does not accept the kwarg at all, so the packaged reranker cannot even construct; (b) the cache-only lookup mechanism itself reproduces: with the kwarg path exercised on a sentence-transformers that accepts it, an isolated empty HF cache yields the deterministic `OSError: We couldn't connect to 'https://huggingface.co' ... couldn't find them in the cached files`. The staged-model leg proves the packaged build CAN carry the reranker when the model files ship beside it (loaded by local path, offline). Both legs are recorded verbatim in `eval/adr0003-e2e-evidence.json` (`reranker_probe`) and `spike/measure/results/probe.txt`. Fix direction: pin/upgrade sentence-transformers consistently, stage the reranker model files into the bundle, and load by local path (or invoke `scripts/precache_models.py` at install time) — recorded as a follow-up, not fixed here (out of spike scope).

## WS-B issue list adjustment

- **#61 (Backend host in Electron, PR merged):** no update needed — the shipped dual-mode host (`NodeBackendHost` default + `SidecarManager`/sidecar selector) is exactly the shape this ADR confirms; the Node default now rests on measured evidence instead of an assumption. The sidecar path stays available (the ADR keeps it as a revisit option), and `sidecar-manager.ts`'s forward reference to "ADR-0003's Python-sidecar option" is now resolved by this document.
- **#62 (Native LLM inference, PR #98 merged):** no update needed — the Quality/Fast profile loading, resident model, streaming and cancellation behavior (#53/ADR-0002 informed) carried into the spike's Node slice unchanged and passed the same frozen-contract checks; measured cancellation (110 ms to server-side stop, CPU idle confirmed) validates the production cancellation design.
- Follow-ups recorded (not WS-B scope changes): the F1–F3 packaging findings are handed to #84 (packaging) and #86 (offline/low-RAM validation) as inputs; the `reranking.py:62` fix (stage + local path + sentence-transformers pin alignment) is a focused production issue to be filed at closeout.

## Consequences

- The default backend mode is Node, now evidence-backed; `desktop/` production trees were not touched by the spike (the slices are standalone by construction).
- **reference-i5 rows are PENDING**: all measurements are machine-tagged `devstation` (AMD Ryzen 9 5950X / 128 GB / Windows 11 build 26200 / Arc Pro B50). Per the A2 machine-tagging rules and ADR-0002's precedent, no dev-station number is presented as a reference-laptop figure; the operator runbook is `bench/RESULTS.md` ("Reproducing on the reference laptop") extended by `spike/measure/measure.mjs`. A materially different reference-i5 result reopens this decision.
- **The spike slices are throwaway**: `spike/` and `.github/workflows/spike-build.yml` are deleted in a fast-follow commit immediately after this ADR merges. Promotion map: the measurement harness patterns (installed-exe driving, `Working Set - Peak` aggregation, server-metrics-line parsing) are the reusable part and are preserved verbatim in this ADR's git history and the evidence JSONs; the sidecar lifecycle logic already lives in `desktop/main/backend/sidecar-manager.ts` (production); nothing in `spike/` is referenced by any permanent artifact (enforced by the frozen checks, which validate only `docs/adr/` + `eval/` + `tests/`).
- The CI-build-reliability evidence (run URLs in the evidence JSON) covers the windows-latest runner; the node job built green first try; the python job's build succeeded with one transient artifact-upload 403 that passed on retry.
- **Frozen-check limitations (disclosed):** the pinning suite's C3 polarity filter matches `rerank|pyinstaller` sentences, so its guarantee is "no PyInstaller/reranker `reproduced` sentence disagrees with the JSON verdict" rather than "the reranker sentence alone matches"; the defect-identification clause still pins `reranking.py:62`/`local_files_only` scope. The matrix field `reranker_local_files_only_reproduced: true` records leg B (the cache-only offline-lookup mechanism, `HF_HUB_OFFLINE=1` + empty cache → OSError); leg A — the exact `reranking.py:62` call shape with the kwarg — cannot execute under the packaged sentence-transformers 2.7 (TypeError, recorded as `INCOMPATIBLE_KWARG` in the same JSON), which is why the ADR prose splits the two defects.
