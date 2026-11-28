# Embedding-parity transcript (issue #400)

Committed record of the run that motivated the `VECTOR_INDEX_VERSION` bump in this PR.
Producer: `eval/embedding-parity-probe.mjs` (run from the repository root).

| field | value |
|---|---|
| generated | 2026-11-28T23:49:34.430Z |
| base leg | `C:\Users\Brett\AppData\Local\Temp\base399` (transformers 3.8.1) |
| head leg | `C:\Users\Brett\AppData\Local\Temp\followup400` (transformers 4.3.2) |
| vectors per leg | 8 x 768 |

## Control: the head leg twice, same version

identical vectors: **8/8**, max abs diff **0.000e+00** - the WASM backend is deterministic, so a difference between the two legs is caused by the version and not by run-to-run noise.

## Cross-version: the same text under each version

identical vectors: **0/8**; the cosine of the SAME text across the versions runs **0.98536** (worst chunk) to **0.99280** (best chunk).

| chunk | max abs diff | cosine across versions |
|---|---|---|
| 0 | 1.486e-02 | 0.992254512211 |
| 1 | 1.747e-02 | 0.990309876358 |
| 2 | 1.311e-02 | 0.991988099839 |
| 3 | 1.690e-02 | 0.991590716086 |
| 4 | 1.942e-02 | 0.985360063060 |
| 5 | 1.622e-02 | 0.992799351335 |
| 6 | 1.511e-02 | 0.991738142783 |
| 7 | 1.732e-02 | 0.989456657105 |

## Verdict

The embedding space **moved** with the runtime upgrade: no vector is bit-identical and the same text lands
at cosine 0.9854-0.9928 across the two versions, while each version is internally
bit-deterministic. A vector index persisted by the old runtime therefore stores vectors in a different space
than the queries the new runtime produces, so `VECTOR_INDEX_VERSION` moves 3 -> 4 and the app discards the
stale corpus and asks the user to re-add their documents.

## Reproduce

```
node eval/embedding-parity-probe.mjs \
  --base <worktree with @huggingface/transformers 3.x> \
  --head <worktree with @huggingface/transformers 4.x> \
  --models <a web_ui/public/models dir holding embeddings/snowflake-arctic-embed-m-v1.5>
```

Each leg runs its own worktree `vite` dev server (so its own bundled `onnxruntime-web` WASM) in Chromium with
the app's configuration (`dtype: 'q8'`, `device: 'wasm'`, `pooling: 'cls'`, `normalize: true`,
`env.allowRemoteModels=false`, `env.localModelPath='/models'`, `wasm.numThreads=1`). The staged weights are the
SAME files in both legs; the probe copies them into each worktree for the run and removes them afterwards.
