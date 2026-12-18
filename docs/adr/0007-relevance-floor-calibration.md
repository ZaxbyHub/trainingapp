# ADR-0007: Independent desktop evidence thresholds

Updated 2026-12-17 for [#413](https://github.com/ZaxbyHub/trainingapp/issues/413).
This supersedes the 2026-09-09 calibration on the defective graph. Recheck
when embeddings, tokenization, quantization, batching or corpus change.

## Decision

Use hybrid retrieval by default. Keep corrected Ettin available by explicit
request. An explicit TRAININGAPP_RETRIEVAL_RERANK=false disables the scorer
even when requested. A stored choice overrides the initial preference within
that capability. A worker scoring failure latches hybrid retrieval without
disabling embedding. Hold the release for the separate #446 qualification.

floor: 0.999070998058581

hybrid-floor: 0.6431916803121567

The first line is the sigmoid threshold for the repaired classifier. The second
uses 1 minus sqlite-vec cosine distance within the indexed L2 candidate window.
This accommodates prebuilt packs without unit normalization. L2 can still
affect which vectors enter that window. Apply only the active threshold, with equality
included. Hybrid keeps the fused ordering and recency score. Never compare a
raw RRF score to either threshold. Without a distance in the top vector window
a lexical-only hit cannot establish eligibility. The per-request mode travels
with the internal results so a concurrent failure cannot change the decision.
A zero threshold disables that gate and cannot certify a result. Hash-based
test fixtures have no calibrated vector space.

## Procedure

From desktop/ compile the application and follow [the offline export guide](../../desktop/scripts/ettin.md).
Run the calibration with the BGE model root and the corrected output directory.

    node scripts/calibrate-ettin.mjs BGE_ROOT OUTPUT

The script uses the compiled chunker, production hybrid retrieval, in-memory
Node SQLite with normalized FTS5 text and sqlite-vec, and the shared
embedding/scoring worker. For held-out cases the script replays measured
worker scores through both production filters and checks ordered top-ten
chunk IDs against the independent calculation.
BGE-small-en-v1.5 FP32 uses normalized CLS with no query prefix. Each mode
gets the same ordered pool, capped at 30. The corrected Ettin INT8 encoder
uses CLS, the trained dense/GELU, LayerNorm and linear projection with one
worker sigmoid. An opt-in real-weight check compares public positives and
distractors against independently computed scores in batches of 1, 8 and 30.

Fit on q01–q50 from eval/questions.jsonl and the eight Markdown documents,
11 chunks. Label by expected document, not claim support. Select the midpoint
between consecutive distinct scores that maximizes pooled pair F1, choosing
the smaller cutoff on ties. Freeze both cutoffs before the other sets.
The [machine-readable report](../../eval/ettin-calibration.json) records
pair counts and document hits. No private manual text is required.

| Calibration, 550 pairs | TP | FP | FN | F1 | First before → after | Top three before → after |
|---|---:|---:|---:|---:|---:|---:|
| Hybrid | 44 | 13 | 27 | .688 | 40 → 31 | 49 → 36 |
| Trained Ettin | 48 | 10 | 23 | .744 | 46 → 42 | 48 → 43 |

Pair precision costs recall. The 13 lost hybrid top-three answers are a real
tradeoff. Do not interpret the high Ettin score as a probability of support.
The old 0.569387 cutoff had F1 .2281 on a different graph. The earlier audit
reported first hits 11/50 vs 40/50 and top-three 20/50 vs 49/50, three lost
winners, twelve zero-hit probes and negative N13. These are historical local
witnesses, not measurements of this export. See the [released worker replay](https://github.com/ZaxbyHub/trainingapp/issues/413#issuecomment-7816043347).

## Held-out checks and limits

Each set includes the eight original distractor documents and six repository
slides rendered from title, onscreen text and transcript. The first set adds
eight new topics from ettin-holdout.json and uses q51–q60 plus 24 new queries.
The second adds ettin-challenge.json instead, with four near-match topics and
four multilingual topics (Spanish, German, Chinese and Japanese). Each topic
has two answerable questions and one missing fact. Positive target families
are disjoint from fitting. These are small authored checks, not the independent
#446 release key.

| Set | Gold first / top three, hybrid | Gold first / top three, Ettin | Empty on missing facts, hybrid / Ettin |
|---|---|---|---|
| Initial holdout | 18 / 18 of 20 | 20 / 20 of 20 | 13 / 13 of 14 |
| Similar topics | 8 / 8 of 8 | 8 / 8 of 8 | 0 / 0 of 4 |
| Multilingual | 8 / 8 of 8 | 5 / 5 of 8 | 0 / 0 of 4 |

Hybrid recovered 34/36 versus 33/36 and avoids the scoring pass. A separate
local manual replay had full top-three evidence on 75/80 versus 74/80.
No universal improvement justified the extra cost or the multilingual loss.
Neither mode reliably rejected topically similar missing facts. A qualified
passage means retrieval evidence only. Claim support, scope checks and safe
refusals still require #441 and independent review. Do not label every answer
correct because it has a source.

## Private training manual replay

This separate sensitivity check reused 100 local training questions and
frozen candidate pools from eight manuals. No private text, model responses
or weights are part of the repository. Each mode selected up to three
passages. Both retrieved a gold passage first on 71/80 answerable questions.
All required passages appeared in the top three on 75/80 for hybrid and
74/80 for corrected Ettin. The change to direct cosine affected zero of
1,981 vector eligibility decisions on this normalized snapshot.

| Model and retrieval | Automated score / 100 | Correct with exact citations / 80 | Withheld recognized / 20 |
|---|---:|---:|---:|
| MedGemma 2 E4B, hybrid | 80 | 60 | 12 |
| MedGemma 2 E4B, Ettin | 80 | 58 | 13 |
| Voltron 1.4 Mini, hybrid | 57 | 40 | 7 |
| Voltron 1.4 Mini, Ettin | 52 | 40 | 5 |

This was a local llama.cpp replay with the same training prompt, seed 42,
a 64-token answer limit and thinking disabled. MedGemma ran on GPU at
temperature 1, top-k 64, top-p .95, min-p 0 and repetition penalty 1.
Voltron ran greedily on CPU. Identical ordered contexts for the same query
shared one response. The scorer credited one empty Ettin retrieval as a
withheld response without relying on generation. Removing that credit
reduces both Ettin totals by one. Exact citations require the entire gold
passage set and the exact set of numbered references. Automated matching
cannot detect every unsupported statement. These results compare retrieval
within each generator and do not qualify a new generator, measure installed
app performance or establish a statistically reliable winner.
