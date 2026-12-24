# Benchmark Results (issue #52, WS-A PR 2/8)

One place for **measured** performance numbers: decode tok/s, first-token
latency, and embed/rerank cost for the candidate models, per machine.

**Provenance rules**

1. Every number in the tables below comes from a recorded run merged via one
   of the registered channels: the model-bench drivers
   (`bench/llama_bench_driver.py`, `bench/wllama_bench_driver.mjs`,
   `bench/onnx_bench_driver.py`) merged via `bench/append_results.py`, OR —
   for desktop-host telemetry (issue #61) —
   `desktop/scripts/run-conformance-host.mjs`, which prints its own
   machine-tagged measurement line on every run (CI and local) and whose
   cold-start section below quotes those lines, OR — for retrieval-quality
   floors (issue #103) — a weighted `eval/runner.py` run recorded under
   `eval/samples/` (see eval/README.md; the `desktop-retrieval-eval` floor
   rows name their source run in `provenance`), OR — for the E3/#86 offline
   validation matrix — the two-step capture channel of
   `bench/run_offline_matrix.mjs`: the harness produces PENDING environment
   rows (one JSON capture per scenario prep/run under
   `bench/offline-matrix-results/`, committable evidence), and the operator
   hand-authors the final verdict row (outcome `pass`/`fail`, the measured
   numbers in `measured`) citing the capture JSON path it derives from,
   merged through the same `bench/append_results.py` (the PENDING
   placeholder fills in place; the harness itself never records a verdict).
   "No number is hand-patched" is scoped to verdict rows: every measured cell
   in a verdict row must cite its evidence run — the capture JSON path or one
   of the channels above; environment PENDING rows carry no numbers to patch,
   and a value without a corresponding run is PENDING.
2. Rows are **machine-tagged**. A row's `machine` cell names the hardware the
   measurement came from. Dev-station numbers must never be read as
   reference-laptop numbers (or vice versa); evidence is invalidated when the
   machine changes — re-run, do not hand-patch.
3. A GPU fault during a Vulkan attempt is recorded as an outcome row, never hidden (fault rows carry the upstream issue link).
4. E1 installer-size rows (issue #84) come from
   `desktop/scripts/build-installer-manifest.mjs` (its stdout component
   summary) over the real staged tree, plus the packaged-output inspection
   recorded in the issue #84 trace; hand-measured `du` figures carry the
   command in the notes.
5. Tests read machine-tagged thresholds from the `bench-floors` block at the
   bottom of this file (`bench/floors.py`); a machine with no floors rows
   simply falls back to legacy bounds rather than inventing thresholds.

**Version pins used by the drivers:** `@wllama/wllama` 3.5.1 (the web_ui
package.json pin), llama.cpp external binary b10825 (llama-bench, CPU and
Vulkan builds), onnxruntime 1.27.0.

## Machine registry

### devstation

| field | value |
|---|---|
| CPU model | AMD Ryzen 9 5950X 16-Core Processor (16C/32T) |
| RAM | 128 GB (137328820224 bytes) |
| OS build | Microsoft Windows 10.0.26200 |
| GPU + driver | Intel(R) Arc(TM) Pro B50 Graphics, driver 32.0.101.8805 |
| llama.cpp | llama-cpp-python 0.3.35; external llama-bench b10825 (cpu-x64 + vulkan-x64) |
| wllama | @wllama/wllama 3.5.1 (node v24.16.0, headless Edge CDP) |
| onnxruntime | 1.27.0 (CPU EP, intra_op=4) |

### reference-i5

The reference laptop (Intel i5 mobile, 16 GB RAM, Iris Xe iGPU). **All
reference-i5 rows are PENDING until the operator runs the commands in
"Reproducing on the reference laptop" below.** Never fill these rows from a
different machine.

| field | value |
|---|---|
| CPU model | PENDING |
| RAM | PENDING |
| OS build | PENDING |
| GPU + driver | PENDING (integrated GPU; record the driver version exactly) |
| llama.cpp | PENDING |
| wllama | PENDING |
| onnxruntime | PENDING |

### reference-amd-igpu

Registered by PR #159 review PRR-038 so the GPU device matrix can name a machine that
does not exist yet. `bench/append_results.py` refuses any row whose `machine` tag is
absent from this registry. No AMD host has been measured; every field stays PENDING.
Fill these in only on that hardware, using the same commands as `devstation` above.

NOTE: each tag needs its OWN `### ` heading. `append_results.py` takes the whole
heading line as one literal tag, so a combined "a / b / c" heading would register as
the single string `a / b / c` and leave all three individual tags unregistered.

| field | value |
|---|---|
| CPU model | PENDING |
| RAM | PENDING |
| OS build | PENDING |
| GPU + driver | PENDING |
| node-llama-cpp (the engine issue #155 probes) | PENDING |
| Backend the probe selects | PENDING |

### reference-amd-dgpu

As `reference-amd-igpu` above, for a discrete AMD GPU.

| field | value |
|---|---|
| CPU model | PENDING |
| RAM | PENDING |
| OS build | PENDING |
| GPU + driver | PENDING |
| node-llama-cpp (the engine issue #155 probes) | PENDING |
| Backend the probe selects | PENDING |

### reference-nvidia

As `reference-amd-igpu` above, for an NVIDIA GPU. Note the CUDA backend is
deliberately not shipped, so this host is expected to resolve to Vulkan-or-CPU.

| field | value |
|---|---|
| CPU model | PENDING |
| RAM | PENDING |
| OS build | PENDING |
| GPU + driver | PENDING |
| node-llama-cpp (the engine issue #155 probes) | PENDING |
| Backend the probe selects | PENDING |

## Native llama.cpp CPU results

One row per (model x quant x threads x prompt length); decode tok/s over the
generated tokens after the first, `first_token_ms` measured from generation
start to the first streamed token (llama-bench engine reports a value derived
from prompt-processing throughput and marks it `derived`). All 36
reference-i5 matrix cells are PENDING until the laptop run; dev-station
cells are appended per recorded run.

Schema note (issue #223): rows appended from the `node-llama-cpp` driver carry a
trailing `max_tokens` cell (the recorded decode budget), and from the same issue
the wllama table gained the same trailing column (the budget is real there too:
n_ctx sizing and the generation cap). Historical rows in BOTH tables were
recorded under their pre-#223 schemas and keep their original meaning; the
native row identity is engine-aware (`prompt_tokens` counts toward the identity
only for the legacy engines whose prompt it actually sizes), while the wllama
identity counts both prompt length and budget.

| machine | model | quant | threads | prompt_tokens | decode_tok_s | first_token_ms | peak_rss_mb | engine | outcome | max_tokens |
|---|---|---|---|---|---|---|---|---|---|---|
| devstation | lfm2.5-vl-450m | Q4_K_M | 4 | 1024 | 95.97 | 1200.1 | 496.7 | llama-cpp-python | pass |
| devstation | lfm2.5-vl-450m | Q4_K_M | 8 | 1024 | 80.15 | 1311.9 | 497.3 | llama-cpp-python | pass |
| devstation | gemma-4-e2b-it | Q4_K_M | 4 | 1024 | 3.65 | 36813 | 2761.2 | llama-cpp-python | pass |
| devstation | gemma-4-e2b-it | Q4_K_M | 8 | 1024 | 2.12 | 17575.1 | 2761.4 | llama-cpp-python | pass |
| devstation | gemma-4-e2b-it | Q4_K_M | 8 | 64 | 0.91 | 6558.9 | 2819 | node-llama-cpp | pass |
| devstation | gemma-4-e2b-it | Q4_K_M | 4 | 64 | 0.61 | 9860.1 | 2818 | node-llama-cpp | pass |
| devstation | lfm2.5-vl-450m | Q4_K_M | 8 | 64 | 37.12 | 969.2 | 619 | node-llama-cpp | pass |
| devstation | lfm2.5-vl-450m | Q4_K_M | 4 | 64 | 22.72 | 1343.1 | 617 | node-llama-cpp | pass |
| devstation | lfm2-1.2b-rag | Q4_K_M | 4 | 64 | 8.26 | 4044.7 | 1413 | node-llama-cpp | pass |
| devstation | lfm2-1.2b-rag | Q4_K_M | 8 | 64 | 14.16 | 2630.5 | 1412 | node-llama-cpp | pass |
| devstation | lfm2.5-2.6b | Q4_K_M | 4 | 64 | 3.87 | 9587.4 | 3069 | node-llama-cpp | pass |
| devstation | lfm2.5-2.6b | Q4_K_M | 8 | 64 | 6.17 | 6353.7 | 3070 | node-llama-cpp | pass |

## Vulkan attempt

Recorded pass/fail/crash per machine. A crash row references
llama.cpp issue #17389 (Gemma-3n family crash on Intel integrated GPUs),
the known failure mode motivating the crash-as-data rule.

| machine | model | bin | decode_tok_s | outcome | crash |
|---|---|---|---|---|---|
| reference-i5 | gemma-4-e2b-it Q4_K_M | llama-bench (vulkan build) | PENDING | PENDING | PENDING |
| devstation | gemma-4-e2b-it Q4_K_M | llama-bench (vulkan build) | 402.57 | pass | - |

## wllama (browser WASM) results

`threaded` = served with COOP/COEP (crossOriginIsolated, SharedArrayBuffer
available, n_threads = min(hardwareConcurrency, 4)); `single` = headers
stripped (corporate-proxy simulation), crossOriginIsolated false, n_threads 1.

| machine | model | mode | threads | prompt_tokens | decode_tok_s | first_token_ms | outcome | max_tokens |
|---|---|---|---|---|---|---|---|---|
| reference-i5 | lfm2.5-vl-450m | threaded | 4 | 256 | PENDING | PENDING | PENDING |
| reference-i5 | lfm2.5-vl-450m | single | 1 | 256 | PENDING | PENDING | PENDING |
| devstation | lfm2.5-vl-450m | threaded | 4 | 256 | 51.83 | 658.1 | pass |
| devstation | lfm2.5-vl-450m | single | 1 | 256 | 52.34 | 662.9 | pass |

## ONNX embed/rerank cost

CPU encoder cost (latency, not quality): `encode_ms` = median single-query
encode; `embeddings_per_second` = 16-doc batch throughput; `top15_ms` /
`top30_ms` = mean per-query cross-encoder scoring at 15/30 candidates.
Thread count: 4 (mirrors the desktop `n_threads` default, config.py:57).

| machine | model | encode_ms | embeddings_per_second | outcome |
|---|---|---|---|---|
| reference-i5 | bge-small-en-v1.5 | PENDING | PENDING | PENDING |
| reference-i5 | snowflake-arctic-embed-m-v1.5 | PENDING | PENDING | PENDING |
| devstation | bge-small-en-v1.5 | 3.317 | 526.2 | pass |
| devstation | snowflake-arctic-embed-m-v1.5 | 4.954 | 288.6 | pass |

| machine | model | top15_ms | top30_ms | outcome |
|---|---|---|---|---|
| reference-i5 | ettin-reranker-32m-v1 | PENDING | PENDING | PENDING |
| devstation | ettin-reranker-32m-v1 | 2.66 | 2.67 | pass |

## Desktop installer size (Electron shell, issue #59)

| date | artifact | size | notes |
|---|---|---|---|
| 2026-09-07 | TrainingApp-Setup-0.1.0.exe | 112.7 MB | unsigned NSIS x64, empty Electron shell (renderer only, no models/packs - #84 packages those); electron-builder 26, measured on the dev workstation from the C4 acceptance-check build |


### E1 component size budget (issue #84)

Measured by `desktop/scripts/build-installer-manifest.mjs` (the E1 generator;
see the provenance rule 4 above) on the real staged tree, machine-tagged:

| machine | component | bytes | notes |
|---|---|---|---|
| devstation | models/embedding (bge-small-en-v1.5 fp32) | 134,098,874 | desktop embedder contract (embedder.ts); ADR-0001 q8 re-pin out of scope |
| devstation | models/reranker (ettin-reranker-32m-v1 q8 + root tokenizers) | 39,611,408 | rerank-worker dtype q8; AutoTokenizer loads from the model ROOT |
| devstation | models/llm-quality (lfm2.5-2.6b Q4_K_M, single GGUF) | 1,674,455,040 | ADR-0002 as amended by #156; computed from the staged GGUF's on-disk size (operator-acquired weights, git-excluded), real-weights staging re-measure PENDING |
| devstation | models/llm-fast (lfm2-1.2b-rag Q4_K_M, single GGUF) | 730,894,048 | ADR-0002 as amended by #156; computed from the staged GGUF's on-disk size, re-measure PENDING (mmproj retired — no projector is staged at all) |
| devstation | backend packages EXCLUDED from the installer: @node-llama-cpp/win-x64-cuda (170,658,131) + win-x64-cuda-ext (362,957,501) | 533,615,632 | issue #155: unreachable - the probe passes `exclude: ['cuda']`. Measured `du -sb desktop/node_modules/@node-llama-cpp/win-x64-cuda{,-ext}`, i.e. 508.90 MiB / 533.6 MB decimal. The "~510 MB" quoted in `desktop/electron-builder.yml` is the MiB figure. PR #159 review PRR-037 |
| devstation | packs (bundled-docs + training fixtures) | 1,695 | contracts/fixtures/packs layout fixtures |
| devstation | docs (licenses.md + licenses/LFM-OPEN-LICENSE-v1.0.txt) | 16,814 | the first-run licensing seam; the staged LFM full-text file is #156 |
| devstation | staged resources total | 2,579,077,879 | 2.40 GiB (#156 computed: pre-#156 measured 4,111,872,009 − retired LLM dirs 3,938,153,792 + new LLM dirs 2,405,349,088 + staged license file 10,574; re-measure PENDING) |
| devstation | **TOTAL (measured installed footprint win-unpacked, the README figure)** | **≈ 6.4 GB (6,378,451,601 B)** | held: 6.38 GB <= 7 GiB (7,516,192,768 B) budget; measured by python os.walk byte-sum over win-unpacked (cross-checked `du -sb`) |
| devstation | packaged resources dir (win-unpacked/resources incl. app+renderer+natives) | 5,993,150,933 | post-exclusion double-ship guard clean; still <= 7 GiB; measured by python os.walk byte-sum (cross-checked `du -sb`) |
| devstation | startup integrity gate latency (streaming sha256 of the full staged tree) | 2,377 ms | packaged-mode pass, 0 failures, 2026-09-23 |
| reference-i5 | all E1 size/latency rows | PENDING | operator runs the same commands (E3/#86 owns the matrix) |

### GPU device matrix (issue #155)

Which compute backend the desktop backend actually selects on each machine. Issue #155 turned
GPU acceleration from a hard-disabled constant into an out-of-process probe plus a CPU
fallback, so a row here is a statement about what the probe concludes there.

Recording discipline for this table (the same one the `reference-i5` E1 rows above already
follow): every row is either a figure measured on the machine it names, or an explicit `PENDING`
naming what is unmeasured. No tok/s number appears here unless it was measured on the machine
named. The issue #155 comments carry prefill/decode tok/s figures from an external benchmark
harness; this table does not restate them as its own evidence, because this revision did not
re-measure them.

| machine | device | backend selected | GPU offload | notes |
|---|---|---|---|---|
| devstation | Intel Arc Pro B50 (discrete), driver 32.0.101.8805 | vulkan | supportsGpuOffloading=true | measured: node-llama-cpp 3.20.0, same process reported gpu=false for the shipped CPU-only option and gpu=vulkan for `{gpu:{type:auto,exclude:[cuda]}}`. Reproduce: `node -e "import('node-llama-cpp').then(n=>n.getLlama({gpu:{type:'auto',exclude:['cuda']},build:'never'}).then(l=>console.log(l.gpu,l.supportsGpuOffloading)))"` |
| devstation | Intel Arc Pro B50 (discrete), driver 32.0.101.8805 | cpu | gpu=false, supportsGpuOffloading=false | measured: the same host and the same node-llama-cpp 3.20.0 process under the shipped `{gpu:false}` option - the comparison the GPU row above is measured against. Reproduce: `node -e "import('node-llama-cpp').then(n=>n.getLlama({gpu:false,build:'never'}).then(l=>console.log(l.gpu,l.supportsGpuOffloading)))"` |
| reference-i5 | 12th-gen Core i5 mobile, Intel Iris Xe integrated | PENDING | PENDING | no integrated-GPU host was available; prefill and decode tok/s and the probe's own verdict are unmeasured, and this is the floor-spec machine the speed bar for the quality tier depends on |
| reference-amd-igpu | AMD integrated, RDNA | PENDING | PENDING | no AMD host was available; backend selection, probe verdict and throughput are unmeasured |
| reference-amd-dgpu | AMD discrete, RDNA | PENDING | PENDING | no AMD host was available; backend selection, probe verdict and throughput are unmeasured |
| reference-nvidia | NVIDIA discrete | PENDING | PENDING | no NVIDIA host was available; note the CUDA backend is deliberately not shipped, so this host is expected to resolve to Vulkan-or-CPU rather than CUDA |

PR #159 review PRR-038: the three `reference-amd-*` / `reference-nvidia` tags above are
not in this file's machine registry, and `bench/append_results.py` raises `SystemExit`
on any unregistered tag - so a future measured row for them would be rejected. They
are registered here with the all-PENDING shape the registry already uses for
`reference-i5` (which likewise has `PENDING` cells), so the tag is usable the day
that hardware appears.

One upstream llama.cpp defect has no runtime mitigation in the pinned library and is covered
only by the probe plus its CPU fallback, not fixed here: **#27638** (device loss at
`ubatch >= 2048`; `ubatch` does not appear anywhere in the installed node-llama-cpp 3.20.0
`dist/` except one code comment). Verified by searching the installed package, not assumed.

**#29054** (deterministic hang on a q8_0 KV cache) is a different case and is **not** claimed as
unmitigated: node-llama-cpp 3.20.0 does expose `experimentalKvCacheKeyType` /
`experimentalKvCacheValueType` on `LlamaContextOptions`, and **both already default to F16**, so
the f16 mitigation the upstream report asks for is in force by default. The application does not
surface that experimental override to users, deliberately.

**Known limit (recorded, never hidden): the single-file NSIS target cannot
embed the real-weights payload.** `makensis.exe` aborts with `File: failed
creating mmap of …-x64.nsis.7z` because the app archive is 4,177,827,908
bytes and NSIS's 32-bit installer format caps embedded files (and single
files generally) at 2 GB. #156 update: the quality GGUF alone is now
1,674,455,040 bytes (lfm2.5-2.6b) — under the 2 GB cap, so the retired
gemma model-alone claim no longer holds — but the full real-weights payload
(~2.4 GB of LLM GGUFs alone, before packs and runtime) still exceeds it, so
no single-file NSIS exe can contain the ADR-0002 lineup either.
The verified real-weights artifact form is the `win-unpacked` directory
target (full layout inspected: resources-root `manifest.json`, four model
groups, packs, docs, renderer weights excluded, double-ship guard clean);
the CI fixture-mode NSIS (~350 MB payload) builds normally. Resolution
options (custom multi-volume NSIS machinery vs two-artifact bundle vs
budget/ADR revisit) were a product-level fork surfaced in issue #84's PR;
DECIDED 2026-10-13 by the owner during the issue #131 closure work — the
two-artifact bundle (Setup.exe + models sidecar) is recorded in
`docs/adr/0013-real-weights-distribution.md`, with the build-out tracked as
issue #171.

## Desktop backend host cold start (issue #61)

`GET /health` -> 200 from process spawn, headless node-mode host. Provenance
channel: `desktop/scripts/run-conformance-host.mjs` stdout (it prints
`run-conformance-host: OK — ... cold start <N>ms (machine tag for
bench/RESULTS.md: devstation)` on every run, CI included). N bound per issue
#61 acceptance: 15000 ms.

| date | machine | mode | cold_start_ms | bound_ms | notes |
|---|---|---|---|---|---|
| 2026-09-08 | devstation | node (stub engine) | 135 | 15000 | run-conformance-host.mjs stdout; conformance PASS 10/10 same run |
| 2026-09-08 | devstation | node (stub engine) | 132 | 15000 | earlier harness run (same channel); CI windows-latest prints its own row |

## Reproducing on the reference laptop

Before the measured runs below, the offline/low-RAM scenario matrix owned by
E3/#86 is defined — execution pending the laptop run — with
`bench/offline-validation-matrix.md` (the
ten-scenario table with pass/fail criteria and exact repro steps, the
hardware/software tuple template every row references, the egress observation
procedure, and the per-scenario operator steps) and its harness
`bench/run_offline_matrix.mjs` (thin Windows launcher:
`bench/run_offline_matrix.ps1`) automating the environment legs —
header-strip proxy, RAM-pressure filler, and the fail-closed
network-disconnect toggle. Its rows land in the
`## Offline validation matrix (E3/#86)` section below through the same
`bench/append_results.py` merge; they stay PENDING until the laptop run.

```
# 1. stage assets (embed weights, ONNX models, the candidate GGUFs)
python bench/fetch_models.py --embed-weights --onnx
python bench/fetch_models.py --gguf LiquidAI/LFM2.5-1.2B-Instruct-GGUF:model-Q4_K_M.gguf:models/lfm2.5-1.2b-instruct/model-Q4_K_M.gguf
python bench/fetch_models.py --gguf LiquidAI/LFM2.5-1.2B-Instruct-GGUF:model-Q5_K_M.gguf:models/lfm2.5-1.2b-instruct/model-Q5_K_M.gguf
python bench/fetch_models.py --gguf google/gemma-3-1b-it-GGUF:model-Q4_K_M.gguf:models/gemma-3-1b-it/model-Q4_K_M.gguf  # gated repo: accept the license on HF first
python bench/fetch_models.py --gguf google/gemma-3-1b-it-GGUF:model-Q5_K_M.gguf:models/gemma-3-1b-it/model-Q5_K_M.gguf
python bench/fetch_models.py --gguf unsloth/gemma-4-E2B-it-GGUF:model-Q5_K_M.gguf:models/gemma-4-e2b-it/model-Q5_K_M.gguf

# 2. tag the machine and run the matrix (CPU), then the Vulkan attempt
set BENCH_MACHINE_TAG=reference-i5
set LLAMA_BENCH_BIN=<path to llama-bench.exe>
python bench/llama_bench_driver.py --print-machine

:: --- Git Bash / WSL (recommended): full 36-cell matrix ---
export BENCH_MACHINE_TAG=reference-i5
for model in gemma-4-e2b-it lfm2.5-1.2b-instruct gemma-3-1b-it; do
  for quant in Q4_K_M Q5_K_M; do
    for threads in 4 8; do
      for prompt in 1024 2048 3072; do
        python bench/llama_bench_driver.py --run-one --model "$model" --quant "$quant" --threads "$threads" --prompt-tokens "$prompt" --max-tokens 128 --json
      done
    done
  done
done
python bench/llama_bench_driver.py --vulkan-attempt --json

:: --- cmd.exe interactive equivalent (type %Q with single percent signs) ---
:: for %Q in (Q4_K_M Q5_K_M) do for %T in (4 8) do for %P in (1024 2048 3072) do python bench/llama_bench_driver.py --run-one --model gemma-4-e2b-it --quant %Q --threads %T --prompt-tokens %P --max-tokens 128 --json
:: (repeat per model, or save as a .bat file doubling the percent signs)

# 3. wllama browser matrix
node bench/wllama_bench_driver.mjs --run --model models/lfm2.5-vl-450m/model.gguf

# 4. ONNX embed/rerank cost
python bench/onnx_bench_driver.py --assets-dir models

# 5. merge rows (append_results refuses duplicates within a schema; pre-#223
#    historical rows carry the old cell count and are never duplicate-matched
#    against new rows - never hand-edit numbers)
python bench/append_results.py --row-file <row.json>   # per emitted row

# 6. fill the reference-i5 floors block below from the recorded rows, then
#    run the perf suites for real PASS/FAIL evidence:
set BENCH_FLOORS_MACHINE=reference-i5
python -m pytest tests/test_rag_performance.py tests/test_low_end_hardware.py -v

# 7. enforce the recorded floors LIVE (onnx-embed / onnx-rerank / native,
#    issue #168: tests/test_bench_floor_enforcement.py) on a machine whose
#    tag has rows below; unset/rowless machines skip by design. Groups are
#    selectable with -k embed / -k rerank / -k native.
#    POSIX/Git Bash: BENCH_FLOORS_MACHINE=devstation python -m pytest tests/test_bench_floor_enforcement.py -q
#    cmd.exe:        set BENCH_FLOORS_MACHINE=devstation && python -m pytest tests/test_bench_floor_enforcement.py -q
```

## Offline validation matrix (E3/#86)

The ten-scenario offline/low-RAM proving matrix of issue #86 (workstream E,
slot E3). Definition, per-scenario operator steps, and the tuple template:
`bench/offline-validation-matrix.md`; environment legs (strip proxy, RAM
filler, network toggle): `bench/run_offline_matrix.mjs` (launcher
`bench/run_offline_matrix.ps1`). Rows arrive as JSON captures from the
harness merged through `bench/append_results.py` (surface `offline-matrix`;
identity = machine + scenario_id). Every scenario's Required proof needs the
reference laptop — all ten rows are seeded PENDING with the matrix's blocked
marker and are filled only by the operator's measured run there.

| machine | scenario_id | scenario | outcome | tuple_ref | automated_legs | blocked_marker | measured | notes |
|---|---|---|---|---|---|---|---|---|
| reference-i5 | S1 | Cold install, full network disconnect | PENDING | {{TUPLE}} | network-toggle | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S2 | 16 GB, ~9 GB free | PENDING | {{TUPLE}} | ram-filler | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S3 | 16 GB, <6 GB free | PENDING | {{TUPLE}} | ram-filler | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S4 | Cold-start timing | PENDING | {{TUPLE}} | none | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S5 | Thread utilization | PENDING | {{TUPLE}} | none | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S6 | Reranker on clean install | PENDING | {{TUPLE}} | none | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S7 | Cross-origin isolation stripped | PENDING | {{TUPLE}} | header-strip-proxy | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S8 | GPU acceleration default | PENDING | {{TUPLE}} | none | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S9 | Ingestion under low RAM | PENDING | {{TUPLE}} | ram-filler | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |
| reference-i5 | S10 | Full offline restart persistence | PENDING | {{TUPLE}} | network-toggle | BLOCKED: reference laptop | PENDING | E3/#86 matrix row; filled by the laptop run |

## bench-floors (machine-tagged thresholds consumed by tests)

```bench-floors
{
  "floors": [
    {"surface": "rag", "model": "bge-small-en-v1.5", "machine": "native-3.11", "metric": "add_500_seconds", "value": 50.0023322, "direction": "ceiling", "provenance": "fbeb460 job 159530681965 BENCH_DIAG add_seconds 25.0011661s x2 slack"},
    {"surface": "rag", "model": "bge-small-en-v1.5", "machine": "native-3.12", "metric": "add_500_seconds", "value": 47.8434232, "direction": "ceiling", "provenance": "fbeb460 job 159530681559 BENCH_DIAG add_seconds 23.9217116s x2 slack"},
    {"surface": "rag", "model": "bge-small-en-v1.5", "machine": "servercore-3.11", "metric": "add_500_seconds", "value": 52.7908624, "direction": "ceiling", "provenance": "fbeb460 job 159531085822 BENCH_DIAG add_seconds 26.3954312s x2 slack"},
    {"surface": "rag", "model": "bge-small-en-v1.5", "machine": "servercore-3.12", "metric": "add_500_seconds", "value": 70.4011272, "direction": "ceiling", "provenance": "fbeb460 job 159531085971 BENCH_DIAG add_seconds 35.2005636s x2 slack"},
    {"surface": "onnx-embed", "model": "bge-small-en-v1.5", "machine": "devstation", "metric": "encode_ceiling_ms", "value": 6.6, "direction": "ceiling", "provenance": "devstation onnx row 3.317ms x2 slack"},
    {"surface": "onnx-embed", "model": "bge-small-en-v1.5", "machine": "devstation", "metric": "embeddings_per_second_floor", "value": 263, "direction": "floor", "provenance": "devstation onnx row 526.2/s /2 slack; enforced cell protocol: warm-2 + median-of-5 (tests/test_bench_floor_enforcement.py BATCH_WARMUP/BATCH_RUNS; issue #206: the driver recorded a cold single-pass batch while the enforced cell warms 2 and medians 5 — the row names the cell it is enforced under)"},
    {"surface": "onnx-embed", "model": "snowflake-arctic-embed-m-v1.5", "machine": "devstation", "metric": "encode_ceiling_ms", "value": 9.9, "direction": "ceiling", "provenance": "devstation onnx row 4.954ms x2 slack"},
    {"surface": "onnx-embed", "model": "snowflake-arctic-embed-m-v1.5", "machine": "devstation", "metric": "embeddings_per_second_floor", "value": 144, "direction": "floor", "provenance": "devstation onnx row 288.6/s /2 slack; enforced cell protocol: warm-2 + median-of-5 (tests/test_bench_floor_enforcement.py BATCH_WARMUP/BATCH_RUNS; issue #206: the driver recorded a cold single-pass batch while the enforced cell warms 2 and medians 5 — the row names the cell it is enforced under)"},
    {"surface": "onnx-rerank", "model": "ettin-reranker-32m-v1", "machine": "devstation", "metric": "top15_ceiling_ms", "value": 5.32, "direction": "ceiling", "provenance": "devstation onnx row 2.66ms x2 slack; enforced cell protocol: warm-all-feeds + median-of-3-rep-means (tests/test_bench_floor_enforcement.py RERANK_WARM_FEEDS/RERANK_REPS; issue #206: the cell deliberately differs from the provenance driver's warm-2 single-pass mean — the row names the cell it is enforced under)"},
    {"surface": "onnx-rerank", "model": "ettin-reranker-32m-v1", "machine": "devstation", "metric": "top30_ceiling_ms", "value": 5.34, "direction": "ceiling", "provenance": "devstation onnx row 2.67ms x2 slack; enforced cell protocol: warm-all-feeds + median-of-3-rep-means (tests/test_bench_floor_enforcement.py RERANK_WARM_FEEDS/RERANK_REPS; issue #206: the cell deliberately differs from the provenance driver's warm-2 single-pass mean — the row names the cell it is enforced under)"},
    {"surface": "native", "model": "lfm2.5-vl-450m", "machine": "devstation", "metric": "decode_floor_tps", "value": 40.0, "direction": "floor", "provenance": "devstation native row 95.97 tok/s (t=4); floor 40.0 sits 2.4x below the recorded row (95.97/40.0 = 2.40), NOT the /2 slack this string previously claimed (issue #206 sweep correction — text only, value unchanged)"},
    {"surface": "native", "model": "gemma-4-e2b-it", "machine": "devstation", "metric": "decode_floor_tps", "value": 1.0, "direction": "floor", "provenance": "devstation native row 3.65 tok/s (t=4); floor 1.0 DEVIATES from this block's 2x slack convention (1.0 is 3.65x below the recorded row, not 2x — kept deliberately low against CPU-state flakiness, value out of scope per #170); named replacement row: the reference-i5 native decode row; this pending note is VOID once that row is recorded (tests/test_bench_floors.py tripwire)"},
    {"surface": "desktop-retrieval-eval", "model": "bge-small-en-v1.5", "machine": "devstation", "metric": "recall@5", "value": 0.64, "direction": "floor", "provenance": "#413 hybrid default reverified 0.6667 in eval/samples/report-413-hybrid.json (60 questions, 9 documents). Original floor from eval/samples/report-devstation-weighted.json weighted run 2026-09-07 recall@5=0.640 (56q/8doc set); desktop host re-verified 0.648 on the current 60q/9doc set at c7e2e956 - recorded in eval/samples/report-issue103-c7-reverify.log; issue #205 re-verified recall@5=0.6481 under TRAININGAPP_DESKTOP_EMBED_THREADS=1 - recorded at commit b3c1a83758b13de2217a1d7643d709c7a8236e1d (the pr242 review-fix head; runner.py sha256 61091614f096db98b39f9a34d8316ec2b9db90ba037d5123d1482f46e9d28a9e) in eval/samples/report-i205-thread-provenance.json (and .log; the report's provenance.env carries the same pin - the parity driver passes the same sanitized env dict to the host and the runner; provenance.env attests the runner process)"},
    {"surface": "desktop-retrieval-eval", "model": "bge-small-en-v1.5", "machine": "devstation", "metric": "mrr", "value": 0.3236, "direction": "floor", "provenance": "#413 hybrid default reverified 0.6204 in eval/samples/report-413-hybrid.json (60 questions, 9 documents). Original floor from eval/samples/report-devstation-weighted.json weighted run 2026-09-07 mrr=0.32366666666666666, floor truncated down to 4dp; desktop host re-verified 0.369 at c7e2e956 - recorded in eval/samples/report-issue103-c7-reverify.log; issue #205 re-verified mrr=0.3692 under TRAININGAPP_DESKTOP_EMBED_THREADS=1 - recorded at commit b3c1a83758b13de2217a1d7643d709c7a8236e1d (the pr242 review-fix head; runner.py sha256 61091614f096db98b39f9a34d8316ec2b9db90ba037d5123d1482f46e9d28a9e) in eval/samples/report-i205-thread-provenance.json (and .log; the report's provenance.env carries the same pin - the parity driver passes the same sanitized env dict to the host and the runner; provenance.env attests the runner process)"}
  ]
}
```

Floors for the `rag` suite thresholds (query p95, ingestion ceilings) are
deliberately NOT recorded for devstation: the bench drivers measure encoder
and LLM cost, not the full ChromaDB query path, so no honest derivation
exists yet — those thresholds stay on legacy bounds until the reference-laptop
run records them (per the runbook step 6).

Floor rows are added per machine after that machine's runs are recorded
(`direction`: `floor` = metric must be >= value, `ceiling` = metric must be
<= value; `provenance` names the recorded row a threshold derives from).
`BENCH_FLOORS_MACHINE` selects the machine; a machine with no rows falls back
to the suites' legacy generous bounds. This block is parsed by
`bench/floors.py` — do not change its fence marker or JSON shape.

### Python ChromaDB 500-chunk add (#537)

`python -m pytest -q tests/test_low_end_hardware.py::TestSlowDisk::test_large_vector_db_operations_slow_io`
always measures add and search, checks 500 additions and stored records, and
requires chunk 100 with matching metadata in the top ten. `INGEST_500` logs
are visible even on success. Unlike the legacy fallback above:

- `BENCH_FLOORS_MACHINE=reference-i5` enforces **<30 s** for add. This is the
  reference target, not evidence that the pending laptop run passed.
- Hosted Windows uses `INGEST_BENCH_LANE` plus Python major.minor. Each
  ceiling uses this block's 2x slack on one same-lane `BENCH_DIAG` add at
  fbeb460 (pinned BGE, four Torch threads, full suite). These are coarse
  regression guards, not hardware equivalence or a distribution estimate.
  [Native jobs](https://github.com/ZaxbyHub/trainingapp/actions/runs/51613248791)
  and [Server Core jobs](https://github.com/ZaxbyHub/trainingapp/actions/runs/51613248793)
  are identified per row; the latter's 3.12 sample failed the old 30 s test.
  Missing configured lane evidence fails. Recalibrate separately after
  runner or workload changes; never derive a gate from the run being judged.
- Other machines can add a measured ceiling with provenance under their own
  machine tag. Without one, `UNCALIBRATED` means correctness only, not a
  performance pass. No ONNX or desktop timing substitutes for this workload.

The `desktop-retrieval-eval` rows are retrieval-QUALITY floors (issue
#103), enforced by `tests/test_retrieval_eval_parity.py`: the test boots
the compiled desktop host (`npm --prefix desktop run compile`) with the
real bge-small embedder and the staged optional Ettin reranker. The
original floors predate the hybrid default. The test runs
`eval/runner.py` over the tier-0 question set, and asserts recall@5 and
MRR at-or-above these floors. Reproduce: `python bench/fetch_models.py
--onnx`, `npm --prefix desktop run compile`, then
`BENCH_FLOORS_MACHINE=devstation python -m pytest
tests/test_retrieval_eval_parity.py` (POSIX/Git-Bash inline form; cmd.exe:
`set BENCH_FLOORS_MACHINE=devstation` first, then `python -m pytest
tests/test_retrieval_eval_parity.py`). The parity test pins the eval-set
identity (60 questions / 9 documents); when the corpus or question set
changes, re-derive: record a fresh weighted run per eval/README.md,
refresh `eval/samples/report-devstation-weighted.json` alongside the floor
rows and the test's pins (floor values must stay <= that recorded run's
metrics), and re-run the parity test.

## Desktop ingest (B6)

End-to-end desktop ingest pipeline (issue #64): pdf extract -> chunk -> embed
(`bge-small-en-v1.5` via transformers.js + onnxruntime-node) -> sqlite-vec
store write, measured by `bench/ingest_bench_driver.mjs` over a deterministic
synthetic N-page PDF generated in-process. Budget: 200 pages in < 60 s
(issue #64 acceptance).

| machine | model | pages | chunks | total_s | embeddings_per_second | outcome |
|---|---|---|---|---|---|---|
| devstation | bge-small-en-v1.5 | 200 | 200 | 7.7 | 26 | pass |

## Desktop retrieval (B7)

Hybrid desktop retrieval (issue #65): sqlite-vec KNN leg + FTS5 BM25 leg ->
reciprocal-rank fusion (k=60) -> ettin-reranker-32m-v1 cross-encoder over the
fused top-30 in the rerank worker thread, measured by
`bench/retrieval_bench_driver.mjs`: boot the compiled desktop host with real
weights, ingest the 8-doc eval corpus over /ingest, then 20 sequential timed
POST /search round trips over the in-corpus eval questions (loopback HTTP, so
each sample is the full stack: query embed -> vec0 + FTS5 legs -> RRF fuse ->
rerank -> floor/slice; the cold first query — reranker worker spawn + model
load — is part of the measured distribution). Budget: p95 <= 1500 ms
(issue #65 acceptance).

| machine | embedder | reranker | topk | multiplier | p50_ms | p95_ms | max_ms | outcome |
|---|---|---|---|---|---|---|---|---|
| devstation | bge-small-en-v1.5 | ettin-reranker-32m-v1 | 10 | 3 | 364 | 426 | 691 | pass |

## Desktop runtime memory (B8, issue #66)

Provisional component accounting from the B8 in-process telemetry
(`GET /telemetry/memory`) during a sustained ingest+query soak
(`desktop/test/soak/memory-soak.mjs`, 2026-09-11, real staged weights:
`lfm2.5-vl-450m` resident via the Fast profile, `bge-small-en-v1.5` +
`ettin-reranker-32m-v1` ONNX in the retrieval worker). Attribution semantics
per ADR-0008: main-process RSS is the WHOLE process (incl. native heaps);
`llmRssMb` is baseline-relative; sessions are worker thread counters.

| machine | component | measured | source |
|---|---|---|---|
| devstation | main process RSS, no-model sustained ingest (75 s, 7667 cycles) | ~1108 MB | soak telemetry `chromiumRssMb` (soak-devstation.log) |
| devstation | main process RSS with resident llama.cpp + sustained ingest+query | 9.2-9.8 GB | soak telemetry `chromiumRssMb` (soak-devstation-fast.log) — see anomaly note |
| devstation | `llmRssMb` (baseline-relative delta — SUBSUMED in the main-RSS row above; DO NOT SUM the two) | ~9.7 GB | soak telemetry (same run) |
| devstation | embedding session (worker external+arrayBuffers) | ~8-20 MB | soak telemetry |
| devstation | reranker session (same single ORT worker) | ~8-20 MB | soak telemetry |
| devstation | sqlite driver heap | ~0 MB (small store) | soak telemetry |
| devstation | llama.cpp lfm2.5-vl-450m peak RSS, spawn-isolated | 617-619 MB | native llama.cpp table above (node-llama-cpp rows) |
| devstation | llama.cpp gemma-4-e2b-it peak RSS, spawn-isolated | 2761-2819 MB | native llama.cpp table above |
| reference-i5 | full sum under 16 GB with headroom | **PENDING** — physical soak (AC1) | desktop/test/soak/README.md procedure |

**Anomaly note (honest measurement):** the in-process main-RSS under a
resident node-llama-cpp context measured ~8.6 GB above the no-model baseline
on this 128 GB host, versus 617-619 MB peak-RSS for the same model in the
spawn-isolated bench rows above. The in-process figure plausibly includes
mmap-prefault + context/compute arena accounting that the spawn-isolated
sampler excludes; either way it is the dominant budget line and it is
precisely why the issue demands the physical 16 GB reference-laptop soak
(CI/in-process numbers do not substitute — the reference run and its
sum-vs-ceiling verdict are PENDING that hardware). The downgrade latch and
recovery hysteresis are exercised at unit level by the frozen C2/C9 specs,
and the REAL host loop (downgrade -> recovery -> upgrade -> quiet
post-upgrade ticks, the oscillation regression) by
`desktop/src/__tests__/b8-host-loop.test.ts` (added after PR-review finding
PRR-F1/PRR-F6; the frozen specs alone do not drive the host loop).

Reproduce: `node desktop/test/soak/memory-soak.mjs --duration-s 60 --docs 6 --model-dir models --report soak.log`
(add `TRAININGAPP_DESKTOP_INFERENCE_PROFILE=fast` for the bounded-decode run
above; the reference-laptop procedure is in `desktop/test/soak/README.md`).
