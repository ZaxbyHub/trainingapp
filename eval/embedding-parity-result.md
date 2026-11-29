# Embedding-parity transcript (issue #400)

Committed record of the run that motivated the `VECTOR_INDEX_VERSION` bump in this PR.
Producer: `eval/embedding-parity-probe.mjs` (run from the repository root).

| field | value |
|---|---|
| generated | 2026-11-29T00:12:54.043Z |
| base leg | `C:\Users\Brett\AppData\Local\Temp\base399` (transformers 3.8.1) |
| head leg | `C:\Users\Brett\AppData\Local\Temp\followup400` (transformers 4.3.2) |
| vectors per leg | 8 x 768 |
| staged weights identical across the legs | **yes** |

## Staged weights (SHA-256, per leg)

| file | base leg | head leg |
|---|---|---|
| `onnx/model_quantized.onnx` | `f2f8632efb361707…` | `f2f8632efb361707…` |
| `tokenizer.json` | `91f1def9b9391fda…` | `91f1def9b9391fda…` |
| `config.json` | `e78cf55830961650…` | `e78cf55830961650…` |
| `tokenizer_config.json` | `37f8ba1b5adc2913…` | `37f8ba1b5adc2913…` |

Both legs embedded the SAME weights (the digests match file for file), so a difference
between the legs cannot come from the model files.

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
stale corpus and asks the user to re-add their documents. (This is numerical drift inside the same model's
space, not a different model; the size of the shift is comparable to the fp32 -> q8 change that already set
the precedent for a version bump.)

## Reproduce

```
node eval/embedding-parity-probe.mjs \
  --base <worktree with @huggingface/transformers 3.x> \
  --head <worktree with @huggingface/transformers 4.x> \
  --models <a web_ui/public/models dir holding embeddings/snowflake-arctic-embed-m-v1.5>
```

Each leg runs its own worktree `vite` dev server (so its own bundled `onnxruntime-web` WASM) in Chromium with
the app's configuration (`dtype: 'q8'`, `device: 'wasm'`, `pooling: 'cls'`, `normalize: true`,
`env.allowRemoteModels=false`, `env.localModelPath='/models'`, and the app's own thread rule: one thread unless
the page is cross-origin isolated, in which case up to four). The probe copies the staged weights into each
worktree, records their SHA-256 digests in the report, and removes the copy it made afterwards - a leftover
staged model would leak into a later build (the Settings pixel baselines encode whether the embedding weights
are present).
