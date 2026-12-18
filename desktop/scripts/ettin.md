# Build and check the desktop Ettin candidate

The [tester.2 release](https://github.com/ZaxbyHub/trainingapp/releases/tag/v0.1.0-testers.2) contains an internally consistent manifest but an ineffective scoring graph. Desktop staging, manifest generation and verification, and the scoring worker reject that SHA-256. The worker reports a scoring error so the host can fall back to fused retrieval without terminating embedding jobs. This guard detects one known failure. An unfamiliar digest still needs behavioral qualification.

## Offline build

Use an isolated Python 3.11 environment with onnx 1.23.2, numpy 2.4.6 and safetensors 0.7.0. Prepare a local [upstream snapshot](https://huggingface.co/cross-encoder/ettin-reranker-32m-v1/tree/b33e5ceb5110773ea9cf5e00c9bedc83a8c2afdd) with the seven entries in the exporter's SHA256 table. Use actual files in place of Git LFS pointers. No model code or downloads run during export.

Run from desktop/ with a fresh output directory outside the checkout. Supply the snapshot, output and BGE model root paths as arguments. The last argument is optional and points to the original, rejected model directory for a negative control.

    python scripts/export-ettin.py SNAPSHOT OUTPUT
    npm run compile
    node scripts/check-ettin.mjs OUTPUT BGE_ROOT [REJECTED_ROOT]

The exporter takes the CLS token from the upstream AVX2 INT8 encoder and applies the trained dense, exact GELU, normalization and final projection in float32. It emits one raw logit per pair. The desktop worker applies sigmoid once. Keep the generated tokenizer and configuration files together with the graph.

The recovery test pin for this build is 33,011,117 bytes, SHA-256
`b50a13a19904219c073831e5d252321471d5db7399a88bb0def846f75a75d815`.
If this changes, inspect the source revision, tool versions, graph and behavioral results before changing the pin. Keep weights out of Git.

## Calibration and remaining checks

Run `node scripts/calibrate-ettin.mjs BGE_ROOT OUTPUT` to reproduce the
[decision report](../../eval/ettin-calibration.json) with the pinned graphs.
[ADR-0007](../../docs/adr/0007-relevance-floor-calibration.md) records the
separate thresholds, held-out results and decision to default to hybrid.
Repeat calibration if the embedding model or the scorer changes. The worker
smoke test alone cannot establish a threshold. Claim-level support
([#441](https://github.com/ZaxbyHub/trainingapp/issues/441)) and independent
release qualification ([#446](https://github.com/ZaxbyHub/trainingapp/issues/446))
remain separate checks.
