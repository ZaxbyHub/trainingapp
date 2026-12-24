# Changelog

## [Unreleased]

- **Offline desktop, course sessions and refused questions (#506, #485, #519):** The desktop app can manage documents, packs and settings on a computer with no network connection. Chat history is no longer cleared while a course has focus, until at most 60 minutes after the last input outside the course. A question refused for clinical safety, and its refusal, are no longer sent with later questions.

- **Browser pack extraction and lifecycle fixes (#414):** Browser packs now extract PDF, DOCX, and XLSX text asynchronously and reject unsupported or corrupt binary documents with identifying errors. Pack install, rollback, removal, and clear operations surface indexing failures and restore retryable registry and index state. Windows offline builds use the required shell and quoting behavior, the Ettin manifest and desktop exclusion groups agree, and Electron settings skip browser-only model probes. Scoped EdgeVec cleanup, legacy adoption connection cleanup, service-worker paths, pack ordering, chat clearing, and readiness imports also follow their lifecycle contracts.

- **Desktop generator pilot (#462)** keeps both LFM tiers and adds a separate local MedGemma Medical Training tab with per-session agreement and document search off by default. Fresh DOCX imports preserve table rows and blank cells. Local document lookups check numbered references before displaying short answers. Existing release bundles, browser generation and external providers keep their current models.

- **Desktop retrieval (#413):** Hybrid search is the default. Corrected Ettin scoring is optional. Each path has a separately calibrated relevance threshold. Worker failure keeps embeddings and qualified hybrid results available. Desktop packaging rejects the defective tester.2 scoring artifact. Desktop and browser prompt budgets now account for dense CJK passages.

- **Desktop API parity (#412):** Desktop questions can use the active training slide and linked procedures. API requests receive the clinical refusal before inference when applicable. PDF citations show the source page and supporting excerpt, and Desktop can delete individual user documents while preserving pack-owned content. Pack uploads and signed updates stage archives to disk, including large Storyline packs. Electron uses the signed-in OS user's library and hides the browser profile controls.

- **Pack integrity and cross-runtime parity (#411):** Pack installation now bounds archive extraction, validates prebuilt index digests and embedding identity, and preserves retained documents and links through upgrade and removal. Python, Packtool, Desktop, and browser pack validation agree on manifest, signature, and archive rules. Packtool refreshes an unsigned pack's index digest after linking and refuses to mutate signed packs; directory link writers serialize updates. Versioned training assets resolve from the installed pack, and malformed video metadata is handled safely.

- Desktop search and Chat recover after clearing the library and importing replacement documents. A request interrupted by clear reports that the document store is temporarily unavailable (#437).
- Desktop batch uploads report an outcome for each selected file in order. The Documents page lets users retry selected failures without resubmitting successful files. If two uploads target the same document name with different content, the first successful upload is retained and the conflicting file can be renamed and added again (#438).

- **Desktop security and browser search-repair hardening (issues #410, #409 and #407)**:
  - The desktop dependency audit's `cross-spawn` finding is fixed by updating the lockfile from 7.0.6 to 7.1.2. The desktop backend no longer falls through from `PUT /settings` into the next route, and the update-download external-open guard checks and opens the same normalized URL. External requests retain the full DNS answer set only after every answer passes validation, allowing Node's connection-family selection to try validated addresses within one request; pack-media `206` responses read only the requested byte range.
  - Four desktop hotfixes close smaller safety and response-contract gaps: diagnostics export compares live destinations case-insensitively, GPU-probe device-only records sanitize and bound adapter names, the backend route-count comment reflects the implemented operations, and streamed answers include the cross-origin resource policy header.
  - Desktop diagnostics now recognizes curated Cyrillic, Greek and small-cap lookalikes in the identifying parts of bearer schemes, JWTs, secret keys and dotted namespaces, provider keys, hex runs, user-home paths and email addresses. A matched lookalike key is written with its canonical ASCII spelling while its value is redacted; that expanded match rewrites only the key span and leaves the rest of the line alone. ASCII lookarounds let keys beginning with lookalikes match, and the expanded hex matcher requires an ASCII hex character. The shipped whole-line fold fallback remains when the shipped ASCII pass finds no match, so lookalike-only secret lines are still redacted. The desktop and browser classifiers remain parity-pinned by `contracts/diagnostics-redaction-vectors.json`.
  - The desktop main frame refuses navigation into `app://training/`, where pack HTML is served, based on decoded route segments (including percent-encoded spellings). Course navigation inside its own frame continues to work.
  - The browser vector index subscribes to cross-tab changes before its boot load and keeps its mapping non-authoritative until a boot-window change is reconciled; the keyword index likewise catches changes during boot instead of serving stale search results. Pack-health repairs wait for authoritative vector mappings. When stored user-document vectors are missing, the browser app now re-embeds the retained documents at startup, reports progress, and surfaces failures with a retry path instead of leaving those documents without semantic search.

- **Semantic search restored at real corpus sizes (issues #407 and #409 follow-through)**:
  - The embedded vector engine's cosine similarity kernel is broken at real corpus sizes on the shipped wasm build: exact-match recall collapses beyond a handful of vectors, so document search quietly degraded as libraries grew. The index now stores squared-L2 distances on the engine's working L2 path - order-equivalent for the normalized embeddings this app produces - and converts them back to cosine similarity scores, so score semantics are unchanged while recall holds at scale.
  - Stored vector indexes built on the broken kernel are discarded and re-indexed on first launch (the index version moves 4 -> 5, the same discard-and-rebuild the 3 -> 4 embedding-space change used).
  - A fully emptied index no longer strands newly inserted vectors on a deleted entry point, and the id cursor now matches the real allocator (which numbers ids from 1), so a failed insert can no longer leave an invisible live vector behind.

- **A document can be re-added after the search index was invalidated (issue #402)**:
  - The embedding-space upgrade that moved `VECTOR_INDEX_VERSION` 3 -> 4 discards the stored vector corpus, so the documents' rows survive while their vectors do not. The app tells the user to re-add their documents, but the upload path skipped every re-add as a duplicate - the documented recovery did not work.
  - A re-add now REPLACES the surviving row instead of being skipped: the old row's index footprint (vector index, keyword index) and its persisted row are purged before the new chunk set is written, so the corpus cannot end up holding the old and the new chunk sets side by side for one file. The keyword index carries no version gate, so permitting the upload without replacing it would have done exactly that.
  - The replacement is keyed on the vector index's own view - it holds no mapping for that document id - and never on the document's chunk count, which cannot express "the vectors were wiped" (the surviving rows keep their original positive chunk count). A failed upload's row is replaceable too, so the "please try again" message the user is shown is no longer blocked by the duplicate check.
  - The replacement fails CLOSED. It only happens when the vector index's mapping was loaded authoritatively; an index whose mapping read failed reports "ready" with an empty mapping, and treating that emptiness as "the vectors were wiped" would have destroyed a healthy document.
  - The Electron path is unchanged: the desktop backend owns that corpus, so a desktop re-add is still deduped by name and size and never replaces.
  - A same-name upload is only a duplicate when the file's byte length matches too, which the surviving rows record. Two different files that share a name AND a byte length are therefore treated as the same document, and a re-add of such a file replaces the matching row - making the identity content-based is an open maintainer decision, tracked in the pull request.

- **Full offline testers-bundle contract, with a fail-closed completeness gate (PR #398)**:
  A testers release must carry the whole offline application. The normative
  contract is `docs/releases/offline-bundle-contract.md`; the canonical recipe
  is `node scripts/build-portable-release.mjs`, which stages the real weights
  and both knowledge packs, builds the `win-unpacked` tree, runs the
  fail-closed `scripts/check-portable-bundle.mjs` gate (including a SHA-256
  comparison of every manifest entry), creates and tests the 7z archive,
  splits it into sub-2-GiB parts, and writes the per-part and whole-archive
  checksums plus `README-portable.txt`. The gate rejects a stub/fixture
  weight in any required model group, a manifest entry that omits its size or
  digest, a manifest path that resolves outside the bundle, a missing browser
  offline runtime asset, and a missing README or docs/licenses entry.
  `tests/test_release_bundle_contract.py` pins that behaviour and is rostered
  into the merge-blocking `security` job's Audit guards step.

- **Portable-release qualification chain (PR #457)**: the canonical recipe's
  output directory is FIXED at `desktop/desktop-release/staging/` (`--out`
  may only repeat it — the previously documented `--out .release-portable`
  is no longer accepted), and the release workflow gains a qualification and
  promotion stage: `scripts/qualify-portable-guest.mjs --run --archive
  <candidate> --head <sha> --document <file> --out
  desktop/desktop-release/staging/portable-attempt.json` runs the packaged
  candidate on a disposable Windows guest (a document import is required for
  the offline-return steps) and writes the receipt to the staging directory,
  and
  `build-portable-release.mjs --emit-distribution --archive <candidate>`
  validates that receipt against the archive digest and current head before
  promoting the archive, its parts, checksums and README into
  `distribution/`. Promotion is failure-safe (pre-checked move plan, best-
  effort rollback with aggregate failure reporting) and requires the staged
  README. `scripts/check-portable-bundle.mjs` gains an asar runtime-
  resolution gate; `scripts/quality-harness.mjs` gains `--preflight`,
  `--capabilities` and a real WebAssembly preflight probe; both new guard
  specs are rostered into the required `security` job's Audit guards step.
  The guest-runtime receipt itself is produced at distribution time — see
  `docs/releases/portable-attempt-contract.md`.

- **The Python ML dependency range moves to the CVE-fixed line, and torch is pinned**:
  - `requirements.txt` moves `sentence-transformers` from `>=2.2.0,<3.0.0` to `>=5.6.0,<6.0.0`. CVE-2026-68770 (critical) is fixed in 5.6.0, so the previous range admitted only vulnerable versions (epic #284 ASK 5, issue #354 AC4). The range stops below 6.0.0 because 6.x forces `transformers` 5.x plus `huggingface-hub>=1.3.0`, which is incompatible with the transformers 4.x line the pip-audit ignore list names.
  - The move also repairs the packaged reranker. ADR 0003 F3(a) records that the shipped 2.7.0 `CrossEncoder` did not accept the `local_files_only` kwarg at all, so `reranking.py` could not construct it - the reranker was dead in the frozen app. 5.7.0's `CrossEncoder` and `SentenceTransformer` both accept the kwarg, and the executed probe confirmed a real encode and a real cross-encode on the new range.
  - `torch==2.13.0` is pinned where nothing pinned it before. The old range required `torch>=1.11.0` unbounded, so the shipped Windows build resolved torch 2.15.0 - the generation ADR 0003 F2 records as failing DLL init (WinError 1114, `c10.dll`) under PyInstaller onedir. 2.13.0 is the newest release below that threshold, and it is also the newest torch with zero open OSV advisories, so it needs no entry in `.github/pip-audit-ignore.json` (torch 2.2.2 carries 24 advisories, and an unignored package with findings fails the required `python-conformance` job). The threshold is confirmed by an executed frozen probe (torch 2.13.0 imports and runs a tensor op and a BLAS matmul inside a PyInstaller onedir bundle built with the repo's own torch collection rules and `hook_torch_dll.py` runtime hook), and ADR 0003's F2 finding carries an amendment note recording the new pin.
  - The `sentence-transformers` entry in `.github/pip-audit-ignore.json` is removed with this change - 5.7.0 audits clean. The `transformers` entry stays: 4.57.6 still carries advisories that only a 5.x bump fixes, which is a separate maintainer decision.
- **The Dependabot triage policy names the Python ML family as a T3 family**:
  - `CONTRIBUTING.md`'s T3 bullet listed only `@huggingface/transformers` and `vitest` and attributed both to epic #284's ASK 6, while the Python ML family (`sentence-transformers`) is owned by ASK 5. A `sentence-transformers` bump was therefore held under `epic-284-decision` without the policy text saying so. The T3 bullet now names the family and both ASK items, and T5's carve-out mentions ASK 5 as well. No disposition changes.
- **The web UI moves to React 19**:
  - `react` and `react-dom` move 18.3.1 -> 19.3.1 in `/web_ui`, with `@types/react` 18.3.12 -> 19.3.3 and `@types/react-dom` 18.3.1 -> 19.3.0. All four move together: `react-dom@19.3.1` declares `peerDependencies: { react: "^19.3.1" }`, so bumping `react-dom` alone leaves `npm ci` failing with `ERESOLVE`.
  - Four type breaks come with the major, all mechanical: `@types/react` 19 removed the global `JSX` namespace (`components/IsolationBanner.tsx`), `useRef<T>(null)` now yields `RefObject<T | null>` (`components/SourceCitation.tsx`), and `inert` is a boolean DOM prop rather than a string attribute (`pages/ChatPage.tsx`).
  - The `inert` change is the one with runtime consequences: React 18 treated `inert` as an unknown attribute, so `inert: ''` rendered `inert=""`; React 19 sets it as a boolean DOM property, where `inert: ''` coerces to false and DROPS the attribute, which would leave the model gate's covered content interactive and reachable by keyboard. The gates now pass `inert: true`, which renders the same `inert=""` attribute React 18 produced, and a new regression test pins that native form (the empty string - not `"true"`, not absent) so a future flip cannot pass silently.
  - Nothing else in the web UI's dependency set needed to move: `react-markdown` 10.1.0 peers `react >=18`, and `@testing-library/react` 16.3.2 peers `react ^18 || ^19`.

- **The packtool test suite gets an explicit suite-wide deadline ceiling**:
  - `packtool/vitest.config.ts` set no `testTimeout`, so every packtool spec without its own per-test budget ran at vitest's 5000 ms default - the only one of the three package test configs that did (`web_ui` uses 30000, `desktop` uses 30_000). The specs that do real store work exceed that default on a loaded Windows runner while passing in a few hundred milliseconds locally: `storyline/__tests__/links-verify-integrity.test.ts` and `docs/__tests__/index-writer-normalization.test.ts` timed out at 5000 ms in four separate CI runs, failing the required "Electron shell" check on three different pull-request heads and on a post-merge `master` push.
  - The ceiling is `60_000`, the budget this package's other store-heavy specs already use, and it is set from measured CI behaviour rather than guesswork: the same code and the same dependency versions ran the affected specs in 3044 ms / 2605 ms in one CI run and in 38580 ms / 38110 ms in another (the failing run), and a sibling spec carrying an explicit 60000 budget already absorbed 37293 ms and passed. The one spec that declares its own budget - `docs/__tests__/build-docs.test.ts`'s "diff of identical packs reports the zero summary", which builds the pack twice and then diffs the two archives - moves from 30000 to 60000 for the same reason. Per-test budgets already declared in the other specs (20000 / 30000 / 60000) are unaffected - they override this default and remain the tighter bound. No test assertion, fixture or product behaviour changes.
- **The document drop zone's accessible name now comes from its visible text (axe-core 4.14)**:
  - `@axe-core/playwright` moves 4.13.0 -> 4.14.1 in `/web_ui` and `/desktop`. axe-core 4.14.1 drops the `experimental` tag from `label-content-name-mismatch`, so the rule now runs under the `wcag21a` tag set this repo's axe gate scans. It flagged the Documents drop zone: its `aria-label="Drop files here or click to select"` restated the visible instruction "Drag and drop files here, or click to select" instead of containing it, which violates WCAG 2.5.3 Label in Name (serious impact).
  - The `aria-label` is therefore removed and the accessible name is derived from the zone's own visible text (the upload instruction and the accepted-formats hint), so the announced name contains what a sighted user reads. The zone keeps its `role="button"`, `tabIndex`, `aria-disabled` and keyboard handling; only the label source changed. The e2e drop seam moves from the removed `aria-label` to `data-testid="document-dropzone"`.
- **Vector index invalidated for the transformers 4 embedding space (issue #400)**:
  - The embedding runtime moved from `@huggingface/transformers` 3.8.1 to 4.3.2 (which also moves the bundled `onnxruntime-web` WASM build), and the executed probe in `eval/embedding-parity-result.md` measured that the two runtimes do not produce the same vector for the same text (no vector is bit-identical; the same text lands at cosine 0.9854-0.9928 across the versions, while each version is internally bit-deterministic). `VECTOR_INDEX_VERSION` therefore moves 3 -> 4, so a corpus persisted by the previous runtime is discarded and the UI asks the user to re-add their documents - the same contract the version gate has applied since the fp32 -> q8 change.
  - The sixteen Lumen Settings pixel baselines are unchanged: PR #399 restored the `.settings-page` rule that every pre-Vite-8 minifier silently dropped, but that rule is visually inert (its background is the shell's canvas colour and the Settings content is always taller than the viewport), so the stored baselines still match the merged build byte for byte - regenerating them on a clean tree reproduced the stored bytes exactly.
- **Dependency major migration + audit-exception remediation (issues #353/#354)**:
  - #353: web_ui moves to vitest 5.1.2, jsdom 31.0.1, @vitejs/plugin-react 6.3.0 and Vite 8.4.0; desktop moves to vitest 5 (packtool was already on 5.x). The vitest-5 config migration (top-level `maxWorkers`/`isolate` instead of `poolOptions.forks`, the resolved-config `.test` key, the mock-semantics defaults pinned back to vitest 3's behaviour) and the jsdom-31 test couplings (a scoped requestAnimationFrame spy instead of fake timers, a focusable select) land with it, and the lockfiles are regenerated with the drift confined to the migrated families.
  - #353 (runtime changes that come with the migration): PPTX slide text is extracted again - the escaped namespace selector (`a\:t`) resolves to nothing under the migrated jsdom (and matched nothing in a browser either), so the lookup moves to `getElementsByTagName('a:t')`; the `settings.css` header comment is fixed because Vite 8's LightningCSS rejects a literal comment terminator, which restores the `.settings-page` rule every CSS minifier had silently dropped.
  - #353 (edgevec family NOT landed): edgevec stays at 0.6.x. `edgevec@0.9.0`'s `EdgeVec.save()` persists bytes its own `EdgeVec.load()` rejects (`ERR_CORRUPTION`), so the vector-index save fails, document deletion fails closed ("Could not fully remove ... from the search index") and the persisted corpus cannot be reloaded after a restart. The upgrade stays open on this issue; the repo now pins the shipped version and the storage-stub contract in a spec, so a re-pin away from `^0.6.0` fails loudly.
  - #354: the five JavaScript audit allowlist entries (3 sharp, 2 tinypool) are removed — the live `npm audit` is clean of HIGH/CRITICAL in all three package graphs — and the pypdf pip-audit ignore is removed with the requirements floor raised to the audited `pypdf>=7.2.0` (owner decision, 2026-11-28).
  - Not claimed here: the edgevec 0.9 upgrade, the seven remaining owner-gated Python families (they keep their entries and their 2027-02-04 expiry until the maintainer rules), and the live `python-conformance` pip-audit gate (unowned advisories in the ambient dev environment) all stay open.

- **Crash-safe conversation deletes + durable desktop governance audit (issues #372/#373)**:
  - #372: conversation deletion advances the profile epoch in the same transaction, writes permanent legacy-adoption tombstones and pending-clear repair evidence, and rebinds stale tabs. Clear repair uses profile/goal-scoped insert signals and execution-time supersession checks so mixed old/new tabs cannot resurrect or incorrectly wipe post-skip rows.
  - #373: desktop pack commits and external API-key custody changes emit commit-faithful audit envelopes into a profile-bound SQLite outbox. The renderer deduplicates, adopts generations, compensates stale inserts, and acknowledges only after its IndexedDB commit. Clear/recovery/restore journal pending events before replacing store bytes; sender destruction invalidates empty bindings.
  - Browser audit behavior remains renderer-observed. Sidecar/Python audit parity, staged-weight AC1 evidence, and published-argv ratification remain open owner decisions; this entry does not claim those scope closures.
- **Citable chunk headers + real prompt-token diagnostics (issues #360/#364, frontier-audit ASK-9)**:
  The estimate covers the non-context channels reserved by the budget; the real count covers the evaluated prompt, including retrieved context and template tokens.
  - #360 (E5): every slide-document chunk produced by packtool now carries a
    deterministic first-line header `<section_title> > <slide_title>`
    (whitespace-collapsed; blank title falls back to the slide id; the
    `<unassigned>` sentinel passes through), added after chunking and before
    embedding/identity derivation so chunk ids, content hashes, and
    embeddings cover it — answers can cite `Treatment > Dosage` style paths
    instead of anonymous chunks. The shared chunker stays byte-identical to
    its desktop twin (the divergence is compose-layer only, pinned by
    `packtool/docs/__tests__/build-section-title.test.ts`; goldens and
    outline/plain-doc chunks untouched). Pre-existing packs keep their
    anonymous chunks until rebuilt (runbook rebuild note + Step 6 links
    recompute — header-bearing chunks re-score doc-to-slide links).
  - #364 (E10): desktop diagnostics now DUAL-REPORT prompt budgeting — the
    existing chars-class `estimateTokens` figure and the REAL evaluated
    prompt-token count from the inference sequence's tokenMeter (chat
    template control tokens included; null when the engine exposes no
    meter) ride a per-query `[RAG] token-budget` record, profile-scoped,
    numbers only. Recorded parity decision: MEASURE-ONLY — the estimate
    remains the sole retrieval-budget input; adopting real counts as the
    budget input is gated on issue #362's hardware A/B. The browser runtime
    (no LLM tokenizer in wllama/webllm) keeps its chars/4 estimate and now
    LABELS it: a drop-conditional `[RAG] budget-parity` record carries
    `estimated: true` plus the reserved-token and context-budget figures,
    mirroring the desktop drop-observability twin. Redaction corpus extended
    (numeric payloads pinned non-redacted).
- **Packaged GPU selection + configurable external-request timeouts (issues #350/#351, contract v2.7.0)**:
  - #350: the packaged app no longer silently falls back to CPU on Vulkan-capable
    Windows hosts. node-llama-cpp's pre-load binding test forks a test process,
    which the packaged runAsNode fuse (a deliberate security boundary, unchanged)
    refuses inside a utility process; the fix ships a drift-pinned vendor patch
    (`desktop/vendor/node-llama-cpp/`, `PRISTINE.sha256` + frozen spec) remapped
    into the package by electron-builder, so the binding test runs in-process
    (exact upstream child-leg body) when already inside a disposable utility
    process. The GPU probe now surfaces the underlying nlc rejection line (child
    report AND parent verdict) instead of the generic `selected "false"`, and
    `packaged-smoke` gains an opt-in `TRAININGAPP_REQUIRE_VULKAN=1` strict mode
    (child report + `/status/models` gpu.backend evidence) for the AC7 host leg.
  - #351: external-request transport timeouts become settings, not constants:
    `external.firstByteTimeoutMs` / `external.idleTimeoutMs` (integer ms,
    1000..2147483647; absent = the 600000/120000 defaults) flow `PUT /settings`
    -> `external.json` -> call time, are disclosed as EFFECTIVE numbers by
    `GET /settings`, persist across restarts (an out-of-range stored value is
    dropped — exactly that key — while its valid siblings still apply, re-applied
    as one batch; a failed save rolls back), and are configurable + disclosed in
    the Settings panel on both lanes (browser localStorage, desktop PUT). The
    desktop renderer's chat watchdog follows a raised first-byte limit
    (`desktopFirstByteBudgetMs`) instead of clipping it at 600 s — but only while
    the backend actually generates through the external endpoint; the browser
    lane keeps its 30 s default.
    Forward-only: the two new keys are written into the shared `external.json`
    sidecar. A build from before #351 refuses that file wholesale as an unknown
    setting and then disables the external endpoint (logged), so a downgrade
    recipe applies — remove `external.firstByteTimeoutMs` and
    `external.idleTimeoutMs` from `external.json` before running an older build.
- **Follow-up batch #324/#325/#326/#328 (test determinism, coverage honesty, CI census, init/dispose race)**:
  - #324: the i320 pack-extract success-move census is composition-robust
    (identity-keyed instead of a net-growth count over the shared tmpdir);
    the v4→v5 migration's pending-reconcile heal is pinned by desktop +
    python legs (born-v4 pending store: readable manifest heals inside the
    same open, unreadable stays fail-closed); the six-code-point
    Default_Ignorable enumeration is recorded as the normative normalization
    contract (decision requested on #281).
  - #325: `docs/migration-notes.md` gives the rollback runbook a real target
    (v4→v5 forward-only fact + downgrade recipe) with a
    `tests/test_docs_migration_notes.py` guard; the keyword index's
    production `load()` wiring is driven end-to-end by a new spec
    (deleting the `rebuildFromEntries` call in `load()` turns it RED); the
    store-interop drivers stamp `contract_stamp`/`driver_stamp` into their
    evidence and `run_interop.py` refuses a mismatched contract-stamp pair
    before comparing rows (mismatch oracle included).
  - #326: `tests/test_ci_paths.py` gains a desktop-runner env census — every
    workflow step reaching the desktop test runner (directly or via the
    declared wrapper inventory) must carry the parsed
    `TRAININGAPP_SKIP_PACKTOOL_GLOBAL_SETUP: '1'` or sit on a declared
    allowlist; a negative control proves the census bites on omission.
  - #328: `WllamaService.initialize()` re-validates the teardown boundary
    after its `teardownPromise` await (same synchronous block as the
    `initPromise` assignment) and refuses naming the disposed state —
    EARLY, before any engine build starts on the disposed or
    mid-teardown instance (pre-fix the attempt ran a wasted build before
    the inner check rejected late); the new
    `wllama-service.init-teardown.test.ts` pins the interleaving and
    single-flight legs, both mutation-proven.

- **Lexical retrieval sees the text users type (issue #281, frontier-audit Workstream E)**:
  - One search-normalization contract (`normalizeForSearch`: NFKC, Default_Ignorable
    strip, dash/quote/ellipsis folds, whitespace collapse) is twin-tested by
    `contracts/text-normalization-vectors.json` in all four runtimes (desktop,
    web_ui, packtool, python `normalize_search.py`) and applied at every
    `chunks_fts` write site (user ingest, pack install and update, packtool build
    and compose, the store-interop harness writers and oracle), in the desktop
    query (`sanitizeFtsQuery`), and in the browser keyword index (add + reload +
    search) — a document whose extracted text carries Word optional hyphens,
    zero-width characters, ligatures or fullwidth forms is found by the plain
    query a user types, and a plain document by a variant query.
  - Desktop store schema v5: existing stores rebuild `chunks_fts` from
    `chunks.text` through the new function on first open (rebuild-only;
    `chunks.text`, chunk ids and `content_hash` stay byte-identical per
    ADR-0004; pack artifact format stays v3).
  - The python twin vector guard is rostered in the required security job's
    Audit guards step.
- **Docs and test preconditions tell the truth (issue #282, frontier-audit
  Workstream F)**:
  - The licensing truth is recorded: `docs/licenses.md`, `docs/training-player.md`
    and the fixture contract carry an identical fixture-licensing block (rights
    holder; the Articulate "Not Licensed" runtime; GreenSock, Underscore, lodash,
    regenerator, Open Sans with tree-verified licenses; pending maintainer
    statements disclosed), `LICENSE` gains the carve-out, and
    `desktop/e2e/fixtures/storyline-nav/LICENSE-MANIFEST.json` classifies every
    tracked fixture file (guarded by `tests/test_fixture_manifest.py` and
    `tests/test_fixture_licensing_docs.py` in the Audit guards step).
  - The pack docs name the boot re-ensure behavior (a removed or rolled-back
    bundled pack is re-installed/re-upgraded at next launch) and
    `docs/security/packs.md` names all three install-time gates that rollback
    and supersede skip, plus the absent whole-manifest hash pin.
  - `npm test` in `desktop/` builds packtool itself via a vitest `globalSetup`
    (compile only, no network; fails loudly naming `packtool/node_modules` when
    absent), so a clean checkout passes without reading CI; packtool's
    zip-safety spec cleans up its `.agents-tmp` fixtures and the directory is
    now tracked-ignored.

- **Chat conversation integrity (issue #269)**:
  - **Mid-stream conversation switches no longer corrupt the switched-to
    conversation**: every ChatPage save (send, Regenerate, checkpoints,
    completion/error, Stop, switch, engine switch, unmount) flows through a
    module-scope per-conversation save sequencer
    (`web_ui/src/lib/chat/save-sequencer.ts`), and one terminalization
    protocol owns every stream-cancel path — Stop, New Chat, conversation
    switch, engine switch, unmount, session clear and clear-chat.
  - **Answers cut off by Stop or an interrupted checkpoint are marked**:
    persisted messages carry `stopped`/`interrupted` markers that render as
    "Response stopped" and "Response was interrupted. Use Regenerate to try
    again." notes; partial streamed content now renders above error banners
    instead of disappearing.
  - **Regenerate always re-runs the question on screen** (derived from the
    displayed thread, no cross-conversation leak), and a deleted conversation
    is no longer resurrected by a late save — the persistence error is
    surfaced instead.

- **Out-of-process document parsing (issue #320 AC1/AC2)**:
  - **mammoth, JSZip and pdfjs-dist leave the main process**: desktop `.docx`, `.pptx` and
    `.pdf` uploads are parsed in a dedicated child OS process — runner
    `desktop/main/backend/ingest/doc-worker.ts`, child `doc-worker-child.ts` — exactly like
    the #319 workbook parser: an Electron `utilityProcess` in the app (new service
    `TrainingApp document parser`, registered in `app.whenReady()` beside the workbook
    parser), a node fork outside Electron, and a refusal (never an in-process fallback)
    inside Electron with no launcher registered. The `.docx`/`.pptx` zip-bomb cap moved into
    the child too; `extractors.ts` now loads no parser library, runs no parent-side zip cap
    for any format, and forwards `maxZipBytes` (zip containers only — `.pdf` never gets a
    cap), `timeoutMs` and `childPath` to the runner. The runner validates the child report
    (string `text`; `pages` entries need a finite `pageNumber` and string `text`), settles
    on exit, kills at the deadline (+ escalation after 2 s), and `NodeBackendHost.stop()`
    calls `terminateDocWorkers()`.
  - **Byte-identical output**: the parse functions moved verbatim, so `{ text, pages }` is
    unchanged; `contracts/fixtures/pdf-parity/` (fixture + golden captured from the
    pre-migration extractor) pins the `.pdf` result (`i320-pdf-parity.test.ts`). In an
    Electron utility process `process.type` is `'utility'`, which pdfjs-dist classifies as a
    browser; the child presents the Node classification pdfjs saw in the main process for
    the duration of the parse, so the pre-migration code path (and output) is kept.
  - **Evidence**: frozen spec `i320-doc-parsers-out-of-main.test.ts` and the real-Electron
    harness `desktop/scripts/doc-electron-harness.mjs` (PDF/docx/pptx parity, crash and
    hang containment, child PIDs distinct from the main PID; dist child, outside app.asar —
    packaged-asar resolution is a disclosed residual, as for #319).
  - **i289 T10 superseded**: the #319 spec's T10 anti-vacuity pins (a parent `ZIP_EXTENSIONS`
    set covering `.docx`/`.pptx` and an `assertZipWithinCap` mention) described the pre-#320
    state; T10 now forbids every parent-side zip cap while keeping `.xlsx` routed through
    `extractDocumentFromFile` (T7/T10b child-cap coverage unchanged). Recorded on #320 before
    the edit.
- **Out-of-process pack extraction (issue #320 AC3)**: desktop pack-zip uploads
  (`POST /packs/install`) no longer decompress untrusted archive bytes in Electron's main
  process. The public `extractPackZip` (three parameters, unchanged export surface) now
  bridges to the new runner `backend/packs/pack-worker.ts`, which stages the bytes in a
  parent-owned `mkdtemp` workspace and launches `backend/packs/pack-extract-child.ts` as a
  `utilityProcess` child (`TrainingApp pack extractor`, registered at app ready; node fork
  outside Electron; refusal inside Electron with no launcher). The child receives
  `[absZipPath, absOutDir, filename, limitsJson]` and runs the moved pipeline: the ZIP32
  pre-filter, name/symlink refusal, JSZip, containment and the written-bytes backstop. It
  imports only Node built-ins, `jszip` and `./pack-archive-rules.ts`. The runner adopts the
  output into a fresh `pack-install-*` dir only when the report names exactly the out dir it
  passed. It removes the workspace on every path, settles on exit, and enforces a 120 s
  deadline with kill escalation and a 16 MiB report cap. `NodeBackendHost.stop()` calls
  `terminatePackWorkers()`. Refusals keep the same `PackManagerError` class, name and exact
  messages: `c8-pack-security` (13) and `browser-pack-extract-parity` (27) run unchanged.
  Report codes are diagnostic-only. `desktop/tsconfig.json` gains `allowImportingTsExtensions`
  and `rewriteRelativeImportExtensions` so the child's explicit `.ts` import loads in the
  `node <file.ts>` source fallback and compiles to `.js`. The frozen spec is
  `desktop/src/__tests__/i320-pack-extract-out-of-main.test.ts`, and the base-captured
  golden is `contracts/fixtures/pack-extract-parity/`. Extraction still precedes the opt-in
  Ed25519 check; that ordering is unchanged. Each in-flight upload now holds its compressed
  input and extracted output on disk, bounded by the unchanged 50 MB route cap and the
  configured byte cap. Packaged app.asar loading of the pack child is a disclosed residual
  (same class as #319's xlsx child): the real-Electron harness
  `desktop/scripts/pack-electron-harness.mjs` runs the compiled child outside app.asar, and
  the packaged smoke exercises pack directory installs, not the extract upload path.
  - **Frozen-spec retargets recorded**: `pack-twin-parity.test.ts` and
    `pack-archive-rules-drift.test.ts` now read the extraction flow from
    `pack-extract-child.ts` (the ordering pin is unchanged); `c8-pack-security`
    (13) and `browser-pack-extract-parity` (27) run unchanged.
- **Out-of-process workbook parsing (issue #319)**:
  - **SheetJS leaves the main process**: desktop `.xlsx` uploads no longer run `XLSX.read`
    inside Electron's privileged main process. The parse (and the zip-bomb cap) execute in a
    dedicated child OS process — an Electron `utilityProcess` in the packaged app (launcher
    registered beside the GPU probe's, `TrainingApp workbook parser`), a node fork outside it
    — so a poisoned workbook can crash or hang only the child. `extractors.ts` keeps the
    public `extractDocumentFromFile` surface (`maxZipBytes`, plus new `timeoutMs` and
    `childPath` forwarding); the frozen `i289-xlsx-parse-isolation.test.ts` (required `security` job)
    pins the directory-wide no-xlsx-load invariant, the launcher seam (Electron
    legs via the repo's electron stub), crash/kill containment, and host-shutdown
    reaping (`stop()` → `terminateXlsxWorkers()`); the real-Electron transport run
    is `desktop/scripts/xlsx-electron-harness.mjs` (dist child, outside app.asar —
    the packaged-asar resolution is a disclosed residual).
  - **Byte-identical extraction parity**: the committed fixture
    `contracts/fixtures/xlsx-parity/` (workbook + golden captured from the pre-migration
    extractor) pins the desktop child's output AND packtool's `extractSourceDocs` to the same
    bytes; the required `pack-fixture-build` job runs
    `packtool/scripts/verify-xlsx-parity.mjs` on every packtool/contracts diff.
  - **Dependabot triage policy**: CONTRIBUTING.md gains the standing six-class policy
    (T1 twin-break → close; T2 Node-runtime mismatch above the `@types/node` 26 baseline →
    close; T3 epic-#284 reserved majors {transformers, vitest} → `epic-284-decision`; PIN
    action bump without a `pins.json` entry in the same PR → close; T5 other majors →
    `deps:major-review`; T4 contract-compatible → stay open), pinned by
    `tests/test_319_guards.py` in the required `security` job.
  - **Advisory gate on every master push**: the `python-conformance` job (which carries the
    pip-audit scan) runs on every push to `master` regardless of the diff bucket
    (`github.event_name == 'push' ||` conformance bucket); pull requests keep bucket scoping.
    Pinned by `tests/test_master_push_advisory_scan.py` (GitHub-semantics expression
    evaluator, truth table, step-level `if` and master-trigger pins) and the sanctioned
    `PUSH_ALWAYS_JOBS` override in `tests/test_ci_paths.py`.
- **Dependency currency and Electron hardening (issue #276)**:
  - **Vendored SheetJS 0.20.3**: `xlsx` now resolves in web_ui, desktop and packtool to the
    committed official SheetJS CDN tarball `vendor/sheetjs/xlsx-0.20.3.tgz` (Apache-2.0;
    provenance and sha512 in `vendor/README.md` and `docs/licenses.md`) through
    `"xlsx": "file:../vendor/sheetjs/xlsx-0.20.3.tgz"`, clearing GHSA-4r6h-8v6p-xvw6 and
    GHSA-5pgg-2g8v-p4x9 (both HIGH, no npm-registry fix). The tarball is marked `binary` in
    `.gitattributes`, and `tests/test_vendored_xlsx.py` pins each lockfile's xlsx version,
    vendor `resolved` path and `integrity` to the tarball's own sha512.
  - **Extractor twins on one version**: `mammoth` resolves to 1.12.3 and `pdfjs-dist` to
    4.10.38 in web_ui, desktop and packtool (web_ui's specs move from `^1.8.0`/`^4.4.168`,
    desktop's mammoth from 1.12.2), so pack-build and runtime extraction of the same file
    cannot diverge; `tests/test_extractor_twins.py` fails on any cross-package drift.
  - **Electron floor and non-major advisory refresh**: desktop `electron` moves to `^44.9.1`
    (locked 44.10.2), clearing GHSA-jr5w-w6x2-84p9 (HIGH) and the four MEDIUM 44.x advisories;
    `tests/test_dependency_currency.py` pins the lockfile at or past 44.9.1. `npm audit fix`
    (no `--force`) in all three packages applies every non-major fix (tar, @xmldom/xmldom, vite,
    vitest 3.2.7, postcss, nanoid, form-data, browserslist, source-map-js, undici,
    brace-expansion, concurrently/shell-quote, electron-builder 26.18.1, and node-llama-cpp
    3.22.3, whose simple-git 4 dependency clears the simple-git/argv-parser advisories). The
    remaining HIGH/CRITICAL findings are the semver-major sharp (via @huggingface/transformers
    3.x) and vitest/tinypool families in each package.
  - **Renderer permission handlers and Electron fuses**: the desktop shell registers
    deny-by-default `setPermissionRequestHandler` / `setPermissionCheckHandler` on
    `session.defaultSession` before any window exists, allowing only
    `clipboard-sanitized-write` (copy actions) and `persistent-storage`
    (`navigator.storage.persist()`); `electron-builder.yml` declares `electronFuses` with
    `runAsNode`, `enableNodeCliInspectArguments` and `enableNodeOptionsEnvironmentVariable`
    off. Pinned by `b2-permission-handlers.test.ts` and `tests/test_electron_fuses.py`.

- **Claimant-aware pack document lifetime in the Python runtime (issue #287)**: the Python
  PackManager's lifecycle verbs (`remove`, public `supersede`, `rollback`, and install's
  delete-before-reingest) now consult the registry rows' per-pack docs maps before
  `store.delete_document` and skip the delete when another installed pack/version row
  still claims the same content-hash doc id — mirroring the Node twin's schema-v4
  `doc_claims` semantics from PR #286 — so a document byte-identical across two active
  packs outlives either one's lifecycle event while the sibling claim, active row, and
  search retrievability survive. Unshared documents still delete (every verb keeps its
  deletion semantics when no sibling claim exists), version-scoped removal keeps what an
  inactive sibling version row claims until whole-pack removal cleans up, and claim
  skips are logged at info naming the surviving claimant (`pack@version`); when the
  metadata's last writer is removed, hybrid retrieval re-attributes the retained
  chunk's citation source and pack provenance to the surviving claimant via the
  provider's per-claim doc-path map instead of surfacing the removed pack's stale
  metadata; the helper derives claims defensively (a malformed registry row cannot
  abort an unrelated pack's lifecycle verb); the frozen `/packs/remove` contract
  description and ADR-0004's C2 policy section now state the claim-conditional
  deletion; and every survival leg anchors its baseline non-empty. Pinned by
  the `shared_doc_survival` and
  `shared_doc_route` legs in `tests/test_pack_manager.py` (route legs drive
  `POST /packs/remove` and `POST /packs/rollback` through the TestClient no-lifespan
  harness).

- **Shared-workstation pack lifecycle, all-or-nothing conversation clear, and inference corrections (issues #278 #279 #280, collated)**:
  - **#278 — claimant-aware pack lifecycle over shared documents (store schema v4)**: the store gains a `doc_claims` table (one row per document claimant — `pack:<id>` rows stamped at pack install/import, `user` rows stamped by the ingest pipeline, both ladders `migrate.ts`/`migrate.py` moving to schema v4 with a backfill keyed on `docs.id` and a reconciliation pass that reads every ACTIVE pack's retained `pack.json` at its stored absolute `install_path` to recover SECOND-pack claims the v3 single-owner column could not record) — so content shipped by two packs, or by a pack and the user, outlives any one claimant's lifecycle event: `remove`/`supersede`/`rollback`/install's delete-before-reingest release only the acting claimant and keep the doc's rows while another claimant remains, the ingest path-replacement cascade is likewise user-claim-scoped (a pack-claimed stale doc survives the user's same-path re-upload), the dedupe no-op still stamps the user claim, and hybrid retrieval resolves pack attribution from the FULL active-claimant set (precedence/citation now name a pack that actually still claims the doc) with the legacy `docs.pack_id` join used only for docs carrying no claim row of any kind. Chunk/claim/link writes key on the SELECTED store doc id (content sha stays the chunk-id input), so a migrated `id != sha256` store round-trips install/dedupe/removal/retrieval correctly. Fail-closed pending state: a migration pass that finds any active manifest unreadable stamps `meta.doc_claims_reconciled = 'pending'` and the pack lifecycle verbs refuse - install included, since its delete-before-reingest touches claim state - with the unreadable manifest named; the pass re-runs at every store open and heals once the manifest is readable. `remove()` now deletes registry/doc rows FIRST and removes managed directories best-effort after — an rmSync failure surfaces one error listing the failed dirs and disclosing that a retry reports nothing installed (rows are already gone), never leaving rows whose manifests were just deleted. The pack ARTIFACT index format is UNCHANGED at v3 (`ARTIFACT_INDEX_SCHEMA_VERSION` gate — packtool's embedded index version — so existing v3 artifacts keep installing into the v4 store). The update flow verifies the INSTALLED identity after install (`loopbackPackInstaller` parses the route's required `pack_id`; `applyPackUpdate` returns `applied:false` with a reason naming both the requested and installed `id@version` when a substituted pack lands, removal left to the caller). Pinned by `c3-pack-shared-docs.test.ts`, `c3-pack-user-shared-docs.test.ts`, `c3-remove-ordering.test.ts`, `update-identity.test.ts`, the `c3-schema-migration.test.ts` v3→v4 legs, and the unedited `c3-pack-manager.test.ts` floor.
  - **#279 — all-or-nothing session clear + replay reset + resilient offline shell**: the inactivity session clear is now truly all-or-nothing — the in-tab handler resets (stream cancel + local message state) ride the persisted clear's OWN exclusive session-active arbitration as a `beforeClear` hook (`clearAllConversationsInDb` gains an options second parameter; the hook runs after the exclusive lock is acquired and before the pending-record write + persisted clear), so a DEFERRED clear (a colleague tab active or streaming holds the shared lock) resets NOTHING in any tab instead of emptying the idle tab's pane and letting its next send overwrite the intact store with `[user:NEW-QUESTION, assistant:]` — exactly the two-tab data loss the audit reproduced in Chromium. The inactivity replay branch (a crashed tab's pending record resolved at an idle fire) now runs the full post-clear path itself — handler resets plus `onSessionCleared` subscribers (the conversation-list reload), then the banner, then the threshold re-arm — without a second persisted clear (the replay's epoch transaction already was the clear; the previously-inverted `inactivity-clear.integration.test.ts` replay assertion is flipped with it, per the issue's Definition of done). The app-shell service worker's precache becomes atomic: a failed precache entry persists a sparse incomplete-only marker into a `docqa-meta-shell-v1` metadata cache outside the shell-cache namespace (written only on failure, never pruned, never serving as a shell), adoption of an existing unmarked cache is validated entry-by-entry before it is trusted (a legacy partial cache is repaired, and a failed repair re-marks rather than certifying), activation retains the previous complete shell generation while the current one is marked, every fetch arm resolves the newest COMPLETE shell through a deterministic `shellCache()` (lexicographically-greatest unmarked generation when the current one is incomplete), and the unmanifested-assets arm resolves `assets/` against the worker's scope base so sub-path deployments (`/training-app/`) fill and serve their late chunks instead of passing them through. Pinned by `session-clear.deferred.test.ts` (real-lock deferred-zero + success-order legs plus conv-protocol `beforeClear` seam spies), `inactivity-replay-reset.test.ts` (two-fire replay), `sw-precache-atomic.test.ts` (markers, retention, adoption validation, reboot persistence, later-success marker removal — copied harness, the unedited `sw-policy-exclusions.test.ts` floor stays green), `sw-subpath-assets.test.ts`, and the two-tab production-build Chromium e2e `inactivity-clear-two-tab-browser.spec.ts`.
  - **#280 — CJK-aware history cap, queued warmup, honest zero relevance floor, threshold follows settings, OpenAPI inference.* declarations**: five desktop-backend corrections. The conversation-history cap is now measured in ESTIMATED tokens instead of raw characters: `capHistoryByEstimatedTokens` (prompt-budget.ts) delegates CJK-free histories to the unchanged character cap byte-identically, and when any CJK character is present charges each CJK code point a full token (BPE encodes them at ~1.4-2 chars/token, so the old 8,192-CHAR budget silently admitted up to ~4x the reserved 2,048 tokens), dropping oldest whole turns until BOTH the per-turn estimate sum AND the joined-text estimate fit `MAX_HISTORY_BUDGET_TOKENS`, re-anchoring user-first, and tail-truncating a lone oversized survivor on a surrogate-safe boundary; `capContractHistory` (now exported) wires it into both the query-side context reservation and `historyToChatHistory`, so a legal six-turn CJK conversation no longer zeroes the grounded-context ceiling and drops every retrieved chunk. `warmup()` chains its load onto the engine's generation queue exactly as `query()` does, so a profile switch landing while a generation is parked on the resident backend no longer disposes it mid-generation (the single-flight load merge and admission-gate semantics are unchanged). The retrieval surface reports `floorActive: false` when the wired `relevanceFloor` is 0 or unset — every finite score passes `score >= 0` and the non-finite-to-0 mapping keeps even those rows, so no floor decision was actually made and grounding must not claim one. The pressure monitor gains `setThreshold(gb)` and the host wires it through a new optional `onSettingsApplied` observer on PUT /settings (patch and reset) plus the first-run wizard's `applyEngineSettings` seam: an accepted `inference.profileThresholdGb` moves the memory-pressure threshold live, with `TRAININGAPP_MEMORY_PRESSURE_THRESHOLD_GB` still authoritative (env precedence pins hold). `contracts/api.openapi.yaml` declares the desktop-only `inference.profile` (string enum auto/fast/quality), `inference.profileThresholdGb` (number > 0), `inference.threads` (integer 1-64), and `inference.vulkan` (boolean or the string `auto`) in BOTH the Settings response schema and `SettingsUpdateRequest` — additive optional properties whose domains mirror the engine's accept/commit switch. Pinned by `t157-cjk-history-cap.test.ts`, `b4-warmup-queue.test.ts`, `b7-relevance-floor-zero.test.ts`, `b8-threshold-follows-settings.test.ts`, and `settings-openapi-parity.test.ts`.

- **Cross-tab retrieval-store safety and ingest consistency (issues #270 + #273, collated)**: the
  browser document, keyword and vector stores coordinate across tabs instead of each tab writing
  its whole in-memory state over the persisted blobs — exclusive Web-Locks with a bounded
  acquisition timeout (and an in-tab promise-chain fallback) guard change-log merges that re-read
  the fresh persisted baseline under the lock (fail-closed on read errors), supersede chunks per
  (docId, chunkIndex) over retained vectors only, and post a change announcement their peers
  subscribe to for a pendingOps-guarded live refresh. The documents page keeps un-persisted
  in-flight rows across a remote reload and coalesces announcement bursts; pack-index health
  repairs run single-flight with per-pack failure isolation; deletes stay fail-closed (index
  purge before row removal, focus returned to the retained row, terminal purge for failed
  indexing, health-pass repairs passing a real targets bundle). The web-ui CI job pins Node 24
  (`lts/*` floated to 26 mid-run and broke diff-foreign specs). Pinned by the frozen C1-C16
  drivers plus the cross-tab, channel-seam and failure-injection specs.

- **Offline app shell + shared-workstation profiles and conversation clearing (issue #34 items 6p and 7 via #26)**: the
  browser app gains an app-shell service worker (`web_ui/public/sw.js`) — a strict-allowlist runtime policy
  (excluded paths pass through untouched; navigations and `index.html` are network-first with a cached-shell offline
  fallback refreshed by shell navigations; content-hashed `assets/**` manifest members are cache-first; late chunks
  network-first with fill; foreign caches never deleted) fed by a build-emitted precache manifest — plus a live
  `navigator.storage` pressure indicator in Settings (usage/quota meter, near-quota warning in an always-mounted live
  region, persisted() state and a Request-persist control). Conversations are now stored per profile
  (`{prefix}-doc-qa-conversations`) with a four-part cross-tab protocol: origin-wide Web Locks arbitration
  (`docqa-conv-write` serializes mutations, `docqa-session-active` shared/exclusive gates clears), a per-database
  monotonic epoch gate that aborts stale writes inside their own transaction, a pending-clear record replayed at boot,
  and an IndexedDB-atomic legacy-adoption claim so exactly one profile adopts the pre-profile shared history (offered
  manually in Settings otherwise). Settings gains a Profile data section: the registered-profile list with runtime
  Switch (two-click confirm), create-new, explicit Adopt/Delete for unregistered orphan namespaces, the fail-closed
  corrupt-registry reset, and the "Adopt legacy conversation history" action. A workstation-level inactivity auto-clear
  (default 15 minutes, 0 disables, Settings-adjustable) clears the workstation's conversations when no tab is
  active or streaming, deferring live turns. Automatic orphan-namespace merging at boot is retired — the Settings →
  Profile data surface is the only route to an unregistered namespace's data. The training service worker's unregister
  scope is fixed to its own registration so it can no longer tear down the app shell's registration. Hardened in PR
  review: the clear resolves its target database by the passed profile's name (a stale tab can never destroy another
  profile's history), genuine write failures surface their error banners instead of masquerading as gate no-ops, the
  completed clear marker names its profile, the legacy adoption's claim transaction spans both stores (it never
  succeeded in a real browser), its copy runs under the write lock with an emptiness re-check and page-bounded memory,
  leftover mixed-build legacy rows are re-adopted before the fast-path delete, the offline shell key is SW-relative so
  sub-path hosting works and only shell navigations refresh it, orphan Delete removes conversation history too, and
  ChatPage releases its busy-signal controller on turn completion so the inactivity auto-clear can re-arm.
- **In-chat pack-version provenance indicator (issue #34 item 3)**: assistant answers grounded in
  knowledge-pack chunks now carry an aggregate provenance line — "Grounded by knowledge pack(s):
  <id> v<version>, …" — rendered above the citation pills it summarizes (new `PackProvenance`
  component mounted in `ChatMessageBubble`). It derives purely from the persisted per-citation
  `packId`/`packVersion` — stamped by the `citationsToRefs` choke point on the desktop wire and
  carried through the browser RAG path end to end (browser pack ingestion stamps the version next
  to the id, the fused results forward both, and the chat citation mapping persists them — so the
  chip renders identically on history reload, in the desktop app and the browser app) — and
  reflects what grounded the answer rather than the live registry (post-rollback history keeps its
  answer-time attribution). Distinct (packId, version) pairs, first-appearance order; a citation
  carrying packId without a version (or with an empty one) renders the id alone (no fabricated
  version). The chip is suppressed when the engine labels the answer `grounding:'general'` (the
  degraded-floor path can emit pack-attributed citations beside a "General knowledge" badge; the
  repo treats general as no-provenance-surfaces). The chip is caption-styled with wrap-anywhere so
  schema-legal long pack ids/versions can never push the chat log into horizontal overflow.
  Messages without pack-attributed citations are unchanged. Pinned by `pack-provenance.test.tsx`
  (exact render/dedup/order, version-absent and empty-string tolerance, negative paths, JSON
  round-trip, general suppression, direct helper contract) with the existing citation suites as
  the preserving regression floor.
- **Offline validation matrix review hardening (issue #86 prep, PR #262 feedback round)**: the offline-matrix harness `bench/run_offline_matrix.mjs` is hardened across every verified review finding. Journal robustness (PRR-001/002): a corrupt or unreadable recovery journal is now a named refusal everywhere (toggle, `--recover`, watchdog — exit 2 with the corruption message) instead of reading as empty/"nothing to recover"; every journal write is merge-on-write (re-read immediately before publish, merge by row id), so a row appended by a concurrent writer is never dropped; the watchdog lease is bounded to [1, 10080] minutes and a malformed row timestamp/lease is treated as never-due with a named warning. Recovery exits (PRR-007/022): `--recover` exits 5 when any row ends restore-failed (legend updated — 5 = recovery failure, distinct from 3 = selftest), and the watchdog's max-loops/restore-failed verdicts map to 5. Fail-closed disable (PRR-008/009): the post-disable read-back is guarded (a netsh show failure enters the same restore + journal-restore-failed + manual-command path as a mismatched read-back), and a signalled child close maps to a synthetic nonzero 125 with `signalCode` so a killed elevation probe can never read "elevated" (netsh/net also resolve via absolute `%SystemRoot%\System32` paths, PRR-017). Proxy hardening (PRR-004/005/006/020/021): loopback-only `--proxy-host`, absolute-form/scheme-relative request targets refused with a named 400 (no open relay), http/https upstream allow-list, hop-by-hop headers stripped both directions, non-http(s) upstream Locations answered with a named 502, the proxy origin derived from the bound address (not the client Host header), a TOTAL upstream deadline on top of the inactivity timer, and `close()` destroying live connections before awaiting `server.close` so the documented Ctrl+C teardown completes; a second Ctrl+C now force-exits 130 when a teardown hangs. Runtime robustness (PRR-022): the RAM worker spawn attaches an error listener (named alloc-fail instead of a crash), command timeouts await the killed child's exit, stdout is flushed before every exit (the `capture row:` pointer is never truncated), and the detached watchdog spawns with `windowsHide`. Capture channel (PRR-019/010): capture writes are atomic (tmp + exclusive link) with a `-1` collision suffix, raw IO failures map to the documented exit 4 on both the main and teardown paths, the machine tag is pipe-sanitized in the row body, and `bench/offline-matrix-results/` is un-ignored (committable evidence cited by verdict rows) while the journal tmp files join the ignore. Seam wiring (PRR-011): `holdLegWithAutoClean` takes injectable writeCapture/exit deps and both held legs (RAM and proxy) go through the injected hold — with new tests for the real SIGINT teardown→capture→exit path (spawned driver), the S7 prep via injected hold, and the zero-leg success path. CI wiring (PRR-012): `harness-contracts.yml` names `run-offline-matrix-harness.test.ts` in its paths and vitest run line, so the spec runs on bench-only changes. Cross-language pin (PRR-023): `tests/test_bench_offline_matrix.py` now imports the harness's `CAPTURE_ROW_KEYS` via a live `node -e` probe, asserts the 1:1 mapping onto `HEADER_CELLS["offline-matrix"]`, and feeds a harness-built row through `append_row` end to end. Docs corrected: the doc/harness set-equality pin is now described as the git-excluded frozen C4 check plus the in-repo vitest literal test (PRR-014); the S1 egress procedure measures the SUM of SentBytes deltas across ALL Up adapters with `$null`/empty NOT-RUN guards and records the toggled adapter in the tuple separately (PRR-015); the merge path and provenance rule distinguish idempotent PENDING placeholders from duplicate-refused verdict rows (PRR-010); S9 names `bench/ingest_bench_driver.mjs --pages 200` as the PDF generator; and `run_offline_matrix.ps1` keeps the default `$ErrorActionPreference`, resolves node with `-CommandType Application`, exits 2 on a null `$LASTEXITCODE`, and states the real Node floor (18.2) (PRR-016/024).
- **Offline validation matrix prep (issue #86, E3 hardware-free scope)**: the ten-scenario offline/low-RAM proving matrix is now defined and executable — `bench/offline-validation-matrix.md` enumerates the issue's scenario titles verbatim with pass/fail criteria, exact repro steps, per-scenario blocked-on mapping (`BLOCKED: reference laptop` on every row — each Required proof needs the reference laptop), a hardware/software tuple template recorded once per machine run and referenced by every row through the `{{TUPLE}}` anchor, a literal adapter-wide egress observation procedure for scenario 1 (PowerShell `Get-NetAdapterStatistics` sequence with a disclosed 1 MiB control-plane tolerance, an inconclusive-verdict rule, a not-run error rule, and an app-closed control leg), and the results-capture runbook. The harness `bench/run_offline_matrix.mjs` (thin launcher `bench/run_offline_matrix.ps1`, stdlib-only and import-safe) automates the environment legs: a loopback header-strip proxy (COOP/COEP/CORP removed on 200/3xx/4xx/5xx and HEAD, redirect Locations re-anchored onto the proxy origin for absolute and scheme-relative upstream references, named 502/504 reasons, streaming preserved), a supervised-chunk RAM-pressure filler (desired system-free floor with a reserve floor that refuses near-zero targets before any allocation, release verified by free-memory re-read, workers self-exit when the parent dies), and a fail-closed network toggle (refuses without `--confirm-network-toggle` and an elevated shell and an explicit `--adapter`; journals before acting; verifies by read-back; leaves a detached recovery watchdog plus an idempotent `--recover` and the printed manual netsh command; the SIGKILL residual between disable and the watchdog's first check is disclosed, not claimed covered). `--selftest` exercises all three legs hardware-free (frozen markers `selftest:proxy-strip`, `selftest:ram-filler`, `selftest:network-refusal`), `--list` prints the S1..S10 registry, and prep capture rows land under `bench/offline-matrix-results/` in a new `offline-matrix` surface registered in `bench/append_results.py` (machine + scenario_id identity, fail-closed schema) with ten seeded PENDING reference-i5 rows plus a runbook pointer in `bench/RESULTS.md` (provenance rule 1 names the new channel). Pinned by `desktop/src/__tests__/run-offline-matrix-harness.test.ts` (proxy/RAM/network-gate/watchdog/spawn/lifecycle/registry/capture/wrapper legs) and `tests/test_bench_offline_matrix.py` (schema, duplicate refusal, PENDING fill). The measured laptop run itself stays open in issue #86.
- **Issue #260 follow-up: dead-doc class closure (Settings Updates copy reword, family-union scanner)**: the Settings Updates section no longer points users at `docs/updates.md`, a developer-facing runbook the installer does not ship — the sha256 sentence now stands alone and the Ed25519 sentence drops its runbook pointer (the same defect class as #35 C10, whose PR #259 sweep reworded the PACKAGING-family sites but left these two). The class guardrail is no longer family-blind: `dead-doc-references-35.test.tsx` (a PACKAGING-family-only ratchet that passed green while live class instances sat inside one of its own pinned files) is replaced by `dead-doc-scanner.test.ts`, which walks `web_ui/src`, `desktop/main`, `desktop/preload`, and `web_ui/public` with a family-union detector (PACKAGING family ∪ path-shaped repo-doc tokens, found by a linear scan), a comment classifier that blanks comment interiors while keeping string/template literals — user-visible copy — scannable, test-tree exclusions, and a shipped-docs allowlist (`docs/licenses.md`), pinning the legacy eight guarded sources against an independent path list and asserting every scan root yields files. The shipped `docs/licenses.md` no longer links three repo documents the installer does not stage (two ADRs and the packtool README are now named in plain text). A correction comment on PR #259 supersedes the merged body's "0 repo-doc references in UI copy" sweep claim, the guardrail docstring's "clean of the class" phrasing, and the guardrail re-evaluate trigger. The 16 settings/settings-external win32 pixel baselines are regenerated for the reworded Updates copy (before/after images in the PR description per the visual runbook). Review hardening (swarm-pr-review round on PR #261): the detector models string/template literals so a URL's `//` or a `'/*'` wildcard can no longer mask copy from the scan, and the path-token scan is linear so a long dotted/kebab run cannot stall the suite.
- **Issue #35 residuals: plain-text chat copy, honest gate copy, streaming
  remount fix, message-window pin (issues #35 A6/C4/C5/C10)**: the chat Copy
  button now writes a plain-text rendition of assistant answers, produced by
  walking the same markdown parse tree the renderer builds (CommonMark/GFM
  faithful: headings, emphasis, inline code, links, tables, fences and list
  markers are rendered away; the source's ordinary text — identifiers like
  `snake_case_name`, arithmetic like `2 * 3 * 1`, inline-code contents — is
  preserved verbatim). A distinct "Copy source" action (shown when the answer
  carries markdown shapes) keeps the raw markdown reachable, and user messages
  always copy byte-identical. User-visible gate copy across the app — the
  model-not-ready overlay, its readiness rows, Settings warnings, the
  isolation banner, and the shipped models README/manifest — now references
  only affordances that exist in the installed app (administrator, Settings,
  a local server or cloud model) instead of packaging documents the installer
  does not ship. Streaming no longer rebuilds the rendered markdown subtree
  on every throttled update (the renderer's component map is stable, so
  code-block copy feedback stops resetting mid-stream), and the 200-message
  render window plus its count indicator carry their first running test while
  a stale test asserting removed send-time pruning is deleted.
- **web_ui RAG quality: near-duplicate candidate suppression, embedder token guard, history budget cap (issues #153 #35 B2/B3)**: fused retrieval candidates that are adjacent overlap-generated near-duplicates now collapse before rerank/top-K selection (ordered seam-run + exact-duplicate arms), so one piece of evidence no longer occupies two result slots and double-spends the context budget. Document chunking and the pack slide path are bounded by the embedding model's real 512-token window (word-shape-aware estimator whose per-class bounds are true per-character upper bounds for non-vocabulary words; in-budget prose is byte-identical), ending silent tail truncation of over-budget chunks at index time. Conversation history threaded into browser RAG queries is capped to a token budget (default 2048, newest-user-turn-first), so a long chat can no longer zero out the retrieved-context budget and force abstentions despite live evidence. #153 items 1/2/4 are declined on the issue (model swapped to LFM2-1.2B-RAG by #156; sampling defaults remain A/B-gated).
- **Issue #256 follow-ups: settings.json `external.*` scrub, namespaced-key redaction,
  pixel-baseline regeneration**: a `settings.json` carrying `external.*` keys (older
  build, hand edit, backup restore) is rewritten without them at desktop startup — no
  plaintext external key stays on disk from a parseable file; an unparseable file is left
  untouched (external stays off), and a failed rewrite refuses to start with a visible
  error dialog (packaged builds). The diagnostics redaction gate now covers dotted
  namespace segments (`"external.apiKey"`, `"db.password"`) and hyphenated key forms
  (`api-key`, `session-id`, the SecretStore `external-api-key` entry names) on both the
  desktop and renderer twins, and the export belt keeps multi-line JSON parseable. The
  46 stale win32 pixel baselines (16 from PR #255's Settings Diagnostics block, 30
  environmental) are regenerated and pinned by a committed 88-PNG inventory spec.
- **Diagnostics logging for both apps + the #41 D3 copy fix (issues #248 #41)**: the desktop
  app now writes a default, size-rotated log (`<userData>/logs/main.log`, 3 files of 5 MiB,
  rotate-before-write) holding main-process console lines, renderer entries forwarded over a
  stop-and-wait exactly-once IPC, uncaught exceptions (via `uncaughtExceptionMonitor`, default
  termination unchanged), GPU/renderer-process crashes and preload errors — and the browser
  app keeps a volatile ring of the last 5,000 admitted entries. Settings → Storage & privacy
  gains an "Enhanced logging" toggle (live `info` → `debug` for BOTH processes, no restart;
  persisted by the Electron main process in `<profileDir>/diagnostics-settings.json` and by
  the registered localStorage key in the browser app) and an "Export diagnostics…" button
  (native save dialog + atomic bundle write on desktop; `showSaveFilePicker` with an
  automatic download fallback in the browser; live-destination rejection; every bundle field
  gated). Every persisted line passes a shared redaction gate (bearer/JWT/kv-secret/sk-/
  long-hex/user-home/email classes, structured-object denylist, redact-before-truncate at a
  2,000-char budget) implemented as semantic twins pinned byte-identical over
  `contracts/diagnostics-redaction-vectors.json`; the console keeps the frozen logline
  contracts raw through the finite `AC7_PINNED_LINE_TEMPLATES` exception (drift-pinned in
  both directions against the frozen sweep) while any other sensitive console line becomes
  the marked `[sanitized]` form. #41 D3: the Documents header badge reads "N document(s)"
  instead of "N supported file(s)", with the singular/zero/unsupported boundaries pinned;
  content-bearing console payloads in the text chunker and RAG orchestrator now log ids,
  lengths and counts only.
- **Bench identity + packaging + trace-hygiene hardening: per-call bench decode
  budget, engine-aware native results identity, an exclusive staging lock, a
  committed multi-chunk sha256 oracle, and the trace-wrapper hygiene guard
  (issues #223 #177 #174 #183)**: `--max-tokens` on `bench/node_bench_driver.mjs`
  now actually bounds the measured generation — it rides a new per-call
  `EngineQueryOptions.maxTokens` to the real sampler (settings override wins;
  the key stays absent when nothing sets it; the external path honors the same
  precedence) and is recorded in the row — while a bare `--profile` joins the
  exit-2 parse class (#223 AC1 residue). The native results identity is
  ENGINE-AWARE (`bench/append_results.py`): the `node-llama-cpp` producer drops
  the `prompt_tokens` label from its identity and gains a trailing `max_tokens`
  identity cell (required on PASS rows; historical 10-cell rows keep the old
  schema, never colliding with 11-cell rows), while the `llama-cpp-python` /
  `llama-bench` producers keep prompt length as a real identity cell alongside
  the budget (their prompts genuinely size from it). The wllama surface records and identity-binds its budget too (row field, trailing column, identity cell, REQUIRED on PASS rows), and the registry's empty-table append placement bug is fixed and pinned. #177's residuals: two
  stale wall-size comments now state the real values (job 45, step 32), the
  in-page `/packs` smoke fetch carries its own abort, and the bounds census +
  watchdog-disarm contract are pinned by
  `harness-packaged-smoke-bounds.test.ts`. #174: both staging writers hold an
  exclusive out-of-tree lock (`desktop/scripts/staging-lock.mjs`,
  `<stage-dir>.lock`, loud `STAGING_LOCK_HELD` refusal, release-on-throw with
  `process.exit` removed from the guarded regions; the packager read window is
  disclosed residual), a committed deterministic 8 MiB+4 KiB fixture pins the
  verifier and generator hash paths to one independently computed digest, the
  generator/stager negative paths and the five-entry extraResources mapping are
  pinned by committed specs, and the stale vacuous docs pin in
  `test_adr_0002_llm_profiles.py` is replaced with a correct-mapping assertion.
  #183: `scripts/trace-hygiene.mjs` commits the trace-wrapper guard (main-
  checkout stub-plant refusal, journaled junction create→remove→lstat-verify,
  `selfcheck` CLI) and CONTRIBUTING.md documents the conventions; the frozen
  historical wrappers stay untouched (census disclosed).
- **Desktop inference + test-infra: CI-stable streamed-cap harness, GPU-probe
  convergence, honest real-backend cancellation, and a scoped unit-spec
  typecheck (issues #243 #251 #249 #252)**: the F-003 8 MiB streamed-cap legs
  now batch SSE frames per socket write (#243), so their duration no longer
  scales with one event-loop turn per frame — the shape that raced every
  sentinel budget on the 20261015.610+ runner deploy — while per-delta cap
  granularity and the mid-stream trip are preserved, and a frozen turncount
  spec pins the collapse (measurement integrity via the recorded M-C1
  named mutation). GPU
  probe failures whose adapter identity is resolvable in-process (#251)
  persist a device-bearing CPU verdict — the probe child captures
  `getGpuDeviceNames()` once right after the backend loads and every
  post-load failure plus the parent's sample/backend rejections carry it —
  so an adapter-bearing machine converges after one probe instead of
  re-running the full model-loading probe every boot (pre-load and
  parent-side infra failures stay device-less by design). A real-backend
  cancel (#249) now resolves the cancelled contract instead of rejecting
  when the engine's own abort fires with no response segment yet (flag +
  `signal.aborted` + exact-reason identity), and the AC4 real-cancel row was
  re-authored so its trigger is genuinely mid-generation (the old prompt's
  zero-terminator output deferred the first emission to the post-prompt
  flush). The desktop unit-spec tree gets a scoped typecheck (#252):
  `tsconfig.test.json` covers the four #250-added GPU specs plus this batch's
  three new specs, `typecheck:test` runs in `desktop-build.yml`, and the
  widened intersections / `as` casts that silently absorbed production
  renames are replaced by typed call paths (rename mutants fail the gate).

- **GPU inference: admission by real allocation, lifecycle coordination, and
  native-resource teardown (issue #246)**: the desktop backend's GPU path now
  decides acceleration by real allocation outcomes instead of
  node-llama-cpp's free-VRAM estimate - an automatic Vulkan load rejected by
  the admission estimate (`InsufficientMemoryError`, classified by instanceof
  at the factory boundary) earns exactly one retry with
  `ignoreMemorySafetyChecks` so the real allocation decides, and an
  estimate-class rejection is session-only: the session downgrades to CPU and
  nothing is persisted for it. Incapacity-class failures still persist (PRR-003
  preserved) but only AFTER the same-profile CPU retry settles and carrying
  the adapter identity, so a later boot's device comparison can invalidate
  them: `readGpuProbeVerdict` treats a device-less record as stale (a
  device-mismatched record is invalidated by the boot flight's adapter
  comparison) and the new boot-admission flight (a bounded out-of-process
  `--device-only` adapter query) validates before anything is published,
  warmed, or constructed - unknown adapter fails open to the stored record, a
  host-killed query adopts nothing. The GPU test route is now a coordinated
  whole-operation flight: it drains in-flight generation, joins a load in
  flight, unloads the resident backend, runs a fresh probe, adopts, re-warms,
  and resumes - with concurrent requests coalesced and `/ask` + `/ask/stream`
  refusing with a retryable 503 before any SSE byte. Engine teardown is
  awaited end to end: backend disposals (context, model, and the
  previously-never-disposed llama instance) are awaited, the reusable
  `dispose()` defers behind in-flight generation without the external-switch
  self-deadlock, and host `stop()` drains and shuts the engine down so native
  resources cannot outlive the process (the field-observed stranded
  modified-pool VRAM). First-boot sequencing closes the early-ask race:
  on the automatic local path, warmup (and an early `/ask` or stream
  preflight) awaits the boot verdict before selecting profile, model, or
  backend, landing in the same single-flight load (forced and external-endpoint
  selections are exempt by design).
- **Desktop renderer: default fresh installs to the built-in backend and stop
  probing unshipped browser-LLM weights (issue #247)**: inside Electron a
  fresh install with no stored mode blob now starts in `api` mode - the
  desktop package deliberately ships no browser-LLM weights, so a
  `browser-local` selection's only LLM target 404s (the field failure was the
  Settings presence probe firing on every open); the browser app keeps
  `browser-local`. The wllama
  readiness branch answers "not available" under Electron without issuing any
  request (zero `models/llm/*` fetches from the desktop renderer), and the
  Settings browser-model cache row renders a not-applicable state instead of
  the broken-install copy. The chat chip's api-mode backend-profile naming is
  now pinned by spec.
- **Test-gate integrity: assertions that could not fail now can (issues #201,
  #207, #208, #209, #210)**: five collated follow-ups from the PR #202 review
  round closed under one defect class - gates whose observable can never
  diverge from the expectation. 13 frozen NEW-SURFACE acceptance checks
  (trace 201-207-208-209-210-test-gate-integrity; anchor receipts v1-v5
  published on the issues) each proven RED-at-base / GREEN-at-head:
  the new `logline-contract-sweep.test.ts` pins all 17 residual log-line /
  doc-comment contracts by exact interpolated text plus the paired state
  write; the whole-page axe gate now fails loud naming the surface when the
  viewport never converges, and re-measures through bounded stabilization
  rounds after the grow snapshot on every path (production surfaces
  included), so content that arrives after the snapshot is re-fitted instead
  of being left below the fold (the vacuous 900px pass #146
  removed can no longer silently return); the relay-injection CSP evidence
  moved from attacker-authorable document bytes to test-owned channels -
  a WebSocket sink that bypasses the service worker (zero upgrades under
  forced CSP, red on both engines under the CSP-regression mutant, an
  executed honest/passthrough/fabricate probe matrix) plus browser-generated
  chromium CDP security refusals (a forged console line records nothing),
  with the sink-counter liveness now demonstrably countable; the shared fake
  surface counts every mutating method and `withGatedList` replaces the
  spread wraps that froze the accessors to zero; the engine->HTTP
  rejection->500 contract (`server.ts` generic catch) got its first real-route
  tests; the /stats chunk oracle is frozen literals (1/2/3, total 6) instead
  of values re-derived from the chunker it certifies; /stats gained a
  negative-auth row, a falsy-embedder-id shape pin, bounded gate awaits, and
  six hygiene rows (afterAll wiring, named restore-source, capped+redacted
  diagnostics, nested-spawn tree-kill + per-test timeouts). One production
  delta: `openStore` loads the native addons before creating the store's
  parent directory, so a load failure no longer leaves a stray directory
  (PRR-043). Recurrence guardrail: `acceptance-battery-precision.test.ts`
  re-executes every batch (spec, -t token, expected-row-count) triple in CI -
  the vitest zero-match exit-0 trap class can no longer hide a renamed or
  silently-skipped row - and both it and the logline spec are rostered into
  the required `security` job (PRR-008 precedent; run-line/registry sync
  pinned by the contract gate).
- **CI signal honesty and comment/doc truthfulness (issues #243, #184, #187,
  #128)**: the two F-003 streamed-cap tests no longer lose their 8s harness
  race on loaded CI runners (sentinel 8s -> 18s with the runner-deploy
  evidence recorded inline; the 8 MiB cap itself was never wrong),
  the store's FK-pragma comments now tell one true story (foreign_keys are
  OFF by default; only the migration ladder flips them ON, leaving them on
  for that connection) — six false "ON by default" claims plus the ingest
  pipeline's blanket "(FKs unenforced)" claim corrected across the Node store,
  its python mirror, the ingest pipeline and two test premises, ADR-0013's
  article mismatch and the wizard-manifest cache bullet's missing inline
  loadError carve-out are fixed (the issue's already-shipped signal-reap and
  TDZ-safe behaviors keep their committed contract pins from PR #217 and are
  additionally floored by this batch's acceptance battery, which is
  trace-local by this repo's convention), and docs/training-transcription.md
  no longer cites git-excluded trace-local artifacts, guarded by a new
  doc-accuracy row with a liveness probe on the citation shapes.
- **The protection bites: the desktop lifecycle pins are merge-blocking, the
  bench identity and floor cells are honest, and the eval harness cannot
  silently re-execute or swallow a dead /stats (issues #233, #205, #206)**:
  three enforcement-honesty defects fixed under one class — a contract
  written down but not enforced where it bites.
  The five PR #230 lifecycle specs (including
  `backend-env-repo-root-contract`) and the separate `i230-resolver-env-parity`
  pin now run inside the required `security` job via a shared
  `contract-family-registry.ts` (16-name roster: those six, the original six,
  the two #232-residual frozen specs `i230-host-stop-profile-reset` and
  `i230-sampler-liveness` rostered by the pr242 review, and the two frozen
  acceptance surfaces); roster exclusions carry
  machine-verified `runs_in` evidence (workflow file + run-line scalar) enforced
  by both `ci-gate-required-contract` and the new frozen
  `roster-exclusion-evidence-contract` spec, and a second frozen spec
  (`frozen-recipe-replay-contract`) pins the closing issues’ replay recipes
  after #199’s `-t` filters were found to select zero tests and #229’s
  `-q` recipes to crash vitest 3.2.7 (both issues’ recipes amended).
  The eval-parity harness caches failures so its second consumer no longer
  re-runs the ~540 s flow, re-validates floors/dist freshness on cache hits,
  reports a `/stats` transport failure as a transport failure via a new
  `stats_fetch_error` sentinel, and records the measured thread configuration
  in `report.provenance.env` — with a recorded verification run under
  `TRAININGAPP_DESKTOP_EMBED_THREADS=1` (recall@5 0.648, MRR 0.369) cited in
  the `bench/RESULTS.md` floor rows.
  Four of the ten floor rows (both rerank and both eps rows) now name the
  enforced measurement cell (warm-all-feeds
  + median-of-3-rep-means, warm-2 + median-of-5) cross-pinned to the module’s
  constants; the gemma decode floor keeps its value but names its
  `reference-i5` replacement row with a void-once-recorded exit condition and
  a CI tripwire; the llama_cpp conftest stand-in survives the native section
  via a `_real_llama_cpp()` context manager, ending the collection-order
  dependence of five sibling suites.
- **State that outlives its condition: surrogate text refused at the ingest
  choke point, host teardown restores the latched profile, one env-precedence
  rule for both model resolvers, a wedged memory sampler is observable, and
  the wizard verify cache no longer serves repaired trees (issues #234, #232,
  #175, #176)**: four state-lifecycle defects fixed under one class — a value
  or latch produced by a condition surviving that condition's end, carried to
  a far detonation point.
  `DocumentProcessor.extract_json_document` now refuses text that cannot
  round-trip through UTF-8 with a typed `ValueError` at the extraction choke
  point (the same guard PR #231 gave the pack path for #226), so a `.json`
  document carrying a lone surrogate is refused per-file through
  `process_file`'s existing channel instead of detonating as
  `UnicodeEncodeError` at the sqlite bind and answering HTTP 500 from
  `POST /ingest`.
  `BackendHost.stop()` clears the engine profile override its memory-pressure
  downgrade latched, so a start→stop→start cycle no longer inherits a stale
  `fast` that masked even an explicit `inference.profile` change.
  `resolveRerankerModelDir` now merges an injected env record per key over
  ambient via `seamEnvRecord`, matching the embedder resolver's contract — a
  partial injected record can no longer drop the ambient
  `TRAININGAPP_RERANKER_MODEL_DIR` pin. The sibling whole-record substitution
  site at `desktop/main/backend/store/profiles.ts:49` is unchanged by design
  (dispositioned in the recurrence sweep).
  A sampler tick that never settles now surfaces: once the in-flight tick is
  older than one telemetry interval, the host emits a one-latched
  `sampler-stale` memory event (new `MemoryEvent` type, additive) and the
  `/telemetry/memory` snapshot carries `samplerStaleMs`, instead of freezing
  telemetry with no indication.
  The first-run wizard verify cache admits only clean results and EVICTS the
  cached entry when a verify pass fails, so a repaired tree (missing file
  staged, unreadable file restored) converges on the next status call instead
  of wedging the wizard's Complete button behind a cached failure; the
  completion-time TOCTOU re-verify, BLOCK-dialog failure listing, and driver
  selftest value assertions are pinned by committed specs (issue #176; C16's
  mutation driver proves both named mutations each fail a committed spec).
- **Desktop backend host lifecycle: generation-bound disposal, post-stop tick
  invalidation, effective-env model roots, live surface detach (issues #199,
  #229)**: five state-lifecycle defects in `desktop/main/backend/` are fixed
  under one defect class — a host function reading mutable lifecycle state
  where a concurrent transition can have replaced or nulled it, or from a
  source other than the effective configuration record.
  `ResumableReranker.runWithReloadTiming` now captures the runner a job
  actually runs on before its await and disposes exactly that generation, so an
  idle unload that published a replacement runner can no longer have the
  replacement torn down by the stale job's rejection.
  `NodeBackendHost.memoryTick` captures a generation counter at entry and
  re-validates it after its await, and overlapping ticks are excluded rather
  than interleaved, so a tick in flight across `stop()` writes no
  `workerMemory`, latches no downgrade, flips no engine profile and emits no
  event after teardown. Both model resolvers now read
  `TRAININGAPP_DESKTOP_REPO_ROOT` from the effective `config.env` record
  instead of the ambient `process.env`, so an injected value is honored; the
  sibling whole-record substitution sites are unchanged by design.
  `attachStoreSurface` returns the surface it attached so the host's mirror
  field is real and `stop()`'s document-surface detach guard actually fires.
  `StubEngine.retrieveContext` captures the retrieval surface once before its
  await, closing the last holdout of the issue #185 capture-once invariant.
  The in-flight exclusion is generation-bound, so a tick superseded by a
  `stop()` -> `start()` cycle cannot release the exclusion a new generation's
  tick holds. Contract pins:
  `desktop/src/__tests__/reranker-generation-lifecycle.test.ts`,
  `backend-memory-tick-lifecycle.test.ts`,
  `backend-env-repo-root-contract.test.ts`,
  `i199-backend-surface-lifecycle.test.ts`, and the class guardrail
  `backend-lifecycle-capture-once-census.test.ts`. These pins run in the
  desktop vitest suite; only the contract-family roster runs inside the
  required `security` job, and none of these five is a roster member.
- **Player-origin refusal and pack typed-refusal contract (issues #228, #226)**:
  the ADR-0012 player-origin 404 now keys on `_route_path(request.scope)` — the
  same string `StaticFiles` resolves — instead of `request.url.path`. Starlette
  >= 1.9 percent-encodes backslashes when it rebuilds the URL from the ASGI
  scope, so `/training%5Csw.js` reached the gate as a spelling its fold could
  not undo and fell through to the archive mount, which served the course
  worker with HTTP 200: a fail-open security boundary on a server that must
  never answer as a player origin. No dependency pin — hardening the gate closes
  the defect on every version the floating fastapi/starlette range can resolve
  to. Separately, `verify_pack_signature` decoded a non-string signature `value`
  (raising `TypeError` outside its `except`) and `canonical_manifest_bytes`
  encoded outside any guard (a lone surrogate raised `UnicodeEncodeError`);
  neither is a `PackExtractError`, so the install route answered 500 instead of
  the documented 409. Both are now typed refusals, as the Node twin already were.
  The same class is closed at its choke point for pack doc text, for the
  managed-registry write, and for manifest strings that a refusal message would
  interpolate — the last of those because `docs[].path` carrying the same escape
  made the typed `doc unreadable` refusal echo it, and the route renders refusal
  text with `ensure_ascii=False`, so the echo raised during serialisation and
  answered 500 on the default (signature-gate-off) configuration. Two further
  malformed shapes are now refused typed as well: a `pack.json` whose top level is
  not a JSON object, and one nested past CPython's json recursion limit. Both
  predate this work and both produced the same 500. Contract:
  `tests/test_pack_extract_error_contract.py`.

- **Packaged-boot smoke hardening and CI wiring (issues #177, #178, #179,
  #180, #182)**: `desktop/scripts/packaged-smoke.mjs` is now an import-safe,
  unit-tested driver — bounded evaluates on one helper line, a 30-minute run
  watchdog (failures out-rank infra on every exit path), a checked/logged
  taskkill wrapper under a liveness-predicated kill, OS-assigned CDP port
  with the attach bound to the child's own loopback-verified,
  identity-cross-checked DevTools endpoint, per-boot capped console captures
  with both-boots dumps, a derived driver selftest, per-boot attach-outcome
  counts printed on every exit, and real temp-workspace cleanup on every exit
  path. `desktop-build.yml` SHA-pins all actions, declares
  `permissions: contents: read`, publishes the fixture installer only after a
  green smoke, runs the driver selftest in CI, and sizes the job/step walls so
  a wedged smoke always yields a verdict. Contract pins:
  `desktop/src/__tests__/packaged-smoke-contract.test.ts`.
- **Opt-in embedding determinism seam (issue #170, D1)**:
  `TRAININGAPP_DESKTOP_EMBED_THREADS=<n>` pins ONNX session threading
  (intra-op `min(n, host cores)`, inter-op 1, sequential execution — the
  count is clamped to the host's available parallelism, issue #204 AC6) at all three
  retrieval-path transformer session sites — the ingest/query embedder and
  the rerank worker's rerank and query-embed sessions — so embeddings and
  rerank scores are run-to-run byte-deterministic (a prior incident broke
  byte-identical pack builds under the default multithreaded pool).
  DEFAULT OFF: unset/empty/invalid values keep the pre-seam call shape
  byte-identical (no `session_options` key at all), so production embed
  cost is unchanged unless the env var opts in; the eval-parity host pins
  it to 1 so recall@5/MRR parity runs are reproducible. Same batch
  (issues #145/#146/#167/#168/#186/#190/#193/#197/#200): the native-deps
  skip-vs-fail gate for real-store specs is now reachable on machines
  without staged native addons (lazy addon loading), and the Lumen axe
  gate scans the whole page instead of the first 900px.

- **Stub `/stats` reports the attached surface's real embedder id instead of the
  legacy marker (issue #185)**: `StubEngine.getStats()`'s surface-attached branch now
  returns the attached document surface's `embedderModelId` as `embedding_model`
  (matching what `LlamaEngine.getStats()`'s B6 override already does), so stub-hosted
  eval reports' `backend_stats.embedding_model` records the real embedder (e.g. a
  deterministic HashEmbedder's `modelId`) rather than the literal
  `'desktop-stub (B5 #63)'`. The surface reference is captured once before the
  `listDocuments()` await (the issue-#191 pattern), so a detach/attach landing in
  that window can neither null-deref nor pair one surface's counts with another's
  id; the no-surface branch keeps the frozen B3 marker verbatim and the payload
  schema is unchanged. Guardrail: `i185-stub-getstats-mixed-state` pins the
  detach- and swap-during-await invariants.

- **`GET /stats` reports real store counts instead of hardcoded zeros
  (issue #169, PR #188)**: `StubEngine.getStats()` and
  `LlamaEngine.getStats()` now derive `document_count`/`chunk_count` from
  the attached document surface (a single `listDocuments()` call per site,
  the same surface `listDocuments()` already delegates to) whenever a store
  is attached, so eval reports' `backend_stats` block records the truth
  about the host that produced it; with no surface attached the B3 no-store
  zero contract is preserved verbatim and the `/stats` payload schema is
  unchanged. One deviation from the issue's Scope note: the claim "fixing
  the stub fixes the LlamaEngine spread" was verified false
  (`LlamaEngine.attachDocumentSurface` does not forward to its internal
  stub), so the llama path reads counts from its own `this.documents`.

- **Packaged-boot smoke runs over a CDP driver on CI, and the wizard's
  integrity verify pass is cached (issue #131, PR #172)**: the desktop-build
  smoke step now spawns the packaged exe with `--remote-debugging-port` and
  drives the same first-run ladder over `connectOverCDP` (`--driver cdp`),
  closing the windows-runner Playwright-launch handshake flake (#135); the
  windowed driver remains the local default, with `--driver-selftest` and a
  `TRAININGAPP_SMOKE_EXE` seam. The first-run wizard's manifest verify pass
  (~2.4 s sha256 over the staged tree) is now cached per (manifest, mtime) in
  the main process; the completion-time TOCTOU re-verify stays a real fresh
  pass (PRR-123). ADR-0013 records the two-artifact real-weights
  distribution decision (build-out: #171).

- **Store hardening deferred from PR #99 lands (issue #100)**: concurrent backend
  `start()` calls are now single-flight on both hosts — the in-flight promise is
  memoized and `stop()` awaits a pending start before teardown, so two simultaneous
  starts can no longer leak a second listener and store (the sidecar host likewise
  can no longer double-spawn its child). All four hardened store open paths now
  set explicit `busy_timeout=5000` and `journal_mode=WAL`, with the journal mode
  read back and verified (Node `openStore`, both Python interop paths, and the
  interop harness — previously the hardened paths opened in rollback-journal
  mode with only implicit driver defaults, which corrects the issue's
  "immediate SQLITE_BUSY" rationale; packtool's own open sites — read-only and
  conditional-write alike — are unchanged). The store schema's
  SCHEMA-BUMP contract is now mechanically enforced: a new guard binds the schema
  seed to `CURRENT_SCHEMA_VERSION` in both runtimes and pins the DDL body hash per
  version, and the `migrate.py` selftest fails on seed drift from either cwd — a
  DDL edit without a version bump or a one-runtime-only ladder change can no longer
  sail through CI green. `openStore` fails loud on a relative `dbPath` instead of
  silently creating cwd-relative store directories, the headless dev-server's
  arg/env contract (exported `parseArgs`/`resolveStorePath`), `closeStore()`,
  and the schema substitution all have direct regression tests — the hardened
  ESM-entry guard is exercised end-to-end by the conformance harness's real
  spawn rather than a unit test — and four unreachable substitution guards
  were deleted (desktop,
  packtool, and both interop harnesses — the fourth was caught by the independent
  implementation review). A relative `--store-path`/`TRAININGAPP_DESKTOP_STORE_PATH`
  on the headless path now degrades loudly (console.error plus a
  `store-unavailable` pack-lifecycle status) instead of silently persisting a
  cwd-relative store. **User-visible:**
  the profile store now creates `-wal`/`-shm` sidecar files next to
  `store.sqlite` (clear-cache unlinks them along with `store.sqlite` before
  re-initializing an empty schema — the reopened store then recreates fresh,
  empty sidecars, which are pinned by test rather than by absence; backups and
  recovery already handled sidecars).

- **Desktop local RAG gets a token-based context and history budget (issue #157)**: the
  desktop inference path now bounds its prompt below the model's 8,192-token context
  window, adapting the browser's F11 reserved-token approach (prefix-drop of trailing
  whole retrieved chunks rather than F11's greedy skip; never truncates mid-chunk).
  Token estimation is chars-based — CJK code points are charged one token each and
  other text 4 chars/token — with a 512-token safety margin: deterministic in
  characters, an estimate in tokens, and deliberately over-reserved for the CJK
  corpora the ingest pipeline supports. The grounded context drops trailing whole
  retrieved chunks once the assembled prompt would exceed what remains after
  reserving the answer budget, the safety margin, and every other prompt channel
  (system prompt, grounded instruction, question, and the token-capped conversation
  history); a budget that empties the evidence set falls back to the bare question,
  and budget drops emit a `[RAG] budget` log so operators can tell budgeting from
  retrieval misses. Conversation history is now
  token-capped (2,048 estimated tokens / 8,192 chars) in addition to the 12-turn cap:
  oldest whole turns drop first, the surviving window re-anchors user-first, and a lone
  oversized turn is tail-truncated — previously twelve individually small turns could
  seed unbounded history and silently trigger the library's default context shift,
  erasing retrieved evidence mid-generation. `rag_context_truncation` is no longer a
  dead setting: the desktop local path's GET /settings now reports it applied (stub
  mode honestly keeps it not_applied — nothing reads it there; an active external
  provider also keeps it not_applied — that path retrieves without a ceiling), and its
  value acts as an additional CHARACTER ceiling on the assembled grounded context
  (it can only tighten the context-window-derived bound, never loosen it; desktop
  local path only). When the budget drops chunks, `sources`, `context_length`, and
  citations reflect only the surviving evidence. Within-budget prompts assemble
  byte-identically to before.

- **Desktop LLM tiers swap to the LFM lineup (issue #156)**: both desktop inference
  profiles change — Quality is now `lfm2.5-2.6b` (LFM2.5-2.6B, Q4_K_M,
  1,674,455,040 bytes) and Fast is now `lfm2-1.2b-rag` (LFM2-1.2B-RAG, Q4_K_M,
  730,894,048 bytes); the gemma-4-e2b-it and lfm2.5-vl-450m models are retired from
  every shipped surface (the legacy Python harness keeps its own Gemma 4 E2B
  artifact, out of #156's scope). **User-visible: image input is removed** — the
  multimodal projector (mmproj) artifacts no longer ship anywhere (node-llama-cpp has
  no image support), and chat is text-only on every surface. **User-visible: the
  browser LLM changes** — the web app (wllama) now runs the text-only `lfm2-1.2b-rag`
  instead of the desktop Quality model. Quality answers keep reasoning suppressed
  (responsePrefix + zero thought budget, with an echo-strip for think-tag remnants).
  A decline filter strips the trained-in "did you forget to include the document?"
  sentences the LFM 1.2B models append when declining (decline-shaped answers only;
  answerable answers pass through byte-identical). On the desktop, the repeat penalty is retired (desktop sampling no longer applies it; the browser preset system keeps its own repeat-penalty default, and the browser LLM is now the same lfm2-1.2b-rag model — parity is a tracked follow-up).
  On CPU-only machines the `auto` profile now selects the Fast tier (Quality CPU-only
  first answers run ~83 s at 5 chunks per the issue benchmark). The fast tier keeps
  5 retrieval chunks (deviation D1, recorded in ADR-0002's #156 amendment). License
  updates: both tiers ship under the LFM Open License v1.0 — the $10,000,000 revenue
  threshold binds both tiers — and the full license text now ships at
  `docs/licenses/LFM-OPEN-LICENSE-v1.0.txt`, staged into packaged builds alongside
  `docs/licenses.md`. ADR-0002 is amended by #156 (Decision, License review outcome,
  Consequences); ADR-0003's quoted lineup carries a supersession note.

- **Vendor-neutral GPU acceleration with a first-run probe and CPU fallback (issue #155)**: the
  desktop backend is no longer hard-disabled to the CPU. A new out-of-process probe
  (`desktop/main/backend/inference/gpu-probe.ts` + `gpu-probe-child.ts`) asks node-llama-cpp for
  `{gpu: {type: "auto", exclude: ["cuda"]}}`, loads the fast-profile GGUF with an **explicit**
  `gpuLayers` (llama.cpp #29277: a wrong free-memory report must not size the offload), and runs
  one short generation whose output the **parent re-judges** rather than trusting the child's own
  success flag (llama.cpp #28648: a device can load and then emit garbage). The probe runs in a
  separate OS process with `ELECTRON_RUN_AS_NODE=1`, because a Vulkan driver fault aborts rather
  than throws and a worker thread would die with the app; a killed, crashed, timed-out or
  unparseable probe resolves to a CPU verdict with a reason and never throws. The verdict and
  reason persist in `gpu-probe.json` beside `settings.json` / `external.json` / `first-run.json` /
  `updates.json`, survive a restart, and are reported on `GET /status/models`.
  `inference.vulkan` widens from a bare boolean to `'auto' | true | false`: auto follows the
  probe, and an explicit choice is honoured in both directions. The resident-model reuse key now
  includes the resolved compute backend, so changing the selection actually reloads the model
  instead of only moving the switch. On the automatic path a GPU load failure retries once on CPU
  and records why; an explicitly forced GPU surfaces the error rather than degrading silently.
  Settings shows the detected backend and device, offers the override, and can re-run the probe
  (new `POST /settings/inference/gpu-test`). Packaging pins the CPU and Vulkan backends in
  `asarUnpack` instead of relying on electron-builder's implicit native-module heuristic, and
  excludes the CUDA backend packages, which no code path can select and which measured ~510 MB
  unpacked. `bench/RESULTS.md` gains a GPU device matrix whose unmeasured rows say PENDING and
  name what is unmeasured. **Known limits, recorded not hidden**: the pinned
  node-llama-cpp 3.20.0 exposes no `ubatch` control, so the mitigation for
  llama.cpp #27638 is the probe plus its CPU fallback and nothing more (llama.cpp #29054's f16
  KV cache needs no mitigation here: the library's KV-cache type already defaults to F16). No
  integrated-GPU host was available, so the floor-spec Iris Xe row is PENDING.

- **Desktop local inference (trace #154)**: the engine pins `Gemma4ChatWrapper({reasoning: false})`
  for the gemma-4 quality model this trace shipped (that model was superseded by the #156 LFM
  swap above); the pin was gated on the GGUF's own architecture, not the profile name, so a
  non-gemma model at the quality path kept the library default wrapper resolution — which is
  how the LFM models load today. The wrapper pin addressed gemma-4's auto-resolved wrapper
  defaulting `reasoning=true`, which was spending answer-token budget on thought segments
  that never reach `responseText`. The desktop-local system prompt gained the same
  groundedness rule the external endpoint already used, and each request now emits one
  `console.info` line carrying profile, threads, elapsed ms, answer tokens and outcome.


### Added — Knowledge Packs and training courses in the browser app (trace browser-training-parity)

- **The browser app installs Knowledge Packs and plays training courses** with the same Packs
  panel, install refusals, rollback/remove and Training page as the desktop app (ADR-0012, which
  supersedes the ADR-0009 capability gate). The "Knowledge Packs require the desktop app" notice
  and the Training page's desktop-only notice are gone; a dropped or picked pack zip installs.
- **Same install guards and signature checks as desktop.** The archive rules module is shared
  byte-for-byte between desktop and browser (`pack-archive-rules.ts`); the browser extractor
  reads the central directory first and streams entries into the browser's private storage
  (OPFS). Manifest gates and Ed25519 signature checks mirror desktop and run the shared vectors
  in `contracts/pack-signature-vectors.json` (desktop, browser and Python tests). The signature
  policy and trusted keys are fixed at build time (`VITE_TRAININGAPP_PACKS_*`).
- **Courses run on an isolated player origin.** Course JavaScript never runs on the app's origin:
  it runs on a separate player origin (by default the loopback alias, `localhost` <->
  `127.0.0.1`) and is served by a player-origin service worker from bytes the app relays for the
  open pack only, with desktop path containment (`contracts/training-path-vectors.json`), MIME
  types and training CSP. The bundled static servers (vite, `serve-offline.mjs`, `start.ps1`)
  bind 127.0.0.1, serve the boot files with `Cross-Origin-Resource-Policy: cross-origin`, and
  answer other `/training/*` paths with 404. Every other player-origin response refuses framing,
  the boot page carries a restrictive header CSP that only the app origin may frame (scripts and
  workers pinned to its own two files), and the app sandboxes the boot frame, so a course cannot
  step outside its own CSP or sandbox through a same-origin page (final-critic FC6). Once the
  player origin resolves, the app page adds a runtime `frame-src <player origin>` policy, before
  either player frame loads, so a course cannot navigate its own frame or the boot frame to
  another origin with data in the URL (desktop parity with the renderer's `frame-src`). The player
  origin must be served by a static-only host (course JS can still send same-origin GET requests
  by navigation), so
  `api_server.py` is not a player host: it answers the boot files and every `/training/*` path
  with 404, and the browser app served from it says course playback is not available on this
  host. Other hosts can name a player origin with `player-origin.json` or
  `VITE_TRAININGAPP_PLAYER_ORIGIN` (CONFIGURATION.md).
- **The app is never shown inside a frame.** Every bundled host sends
  `frame-ancestors 'none'` and `X-Frame-Options: DENY` on app pages; a framed app refuses to
  play courses, and the course frame is sandboxed (no popups, no top navigation).
- **Slide bridge messages use exact origins.** The renderer bridge and the fixture's pack-side
  bridge post to exact origins with one-shot `MessagePort` replies; no first-party
  `postMessage` uses `'*'` (source guardrail test).
- **Pack updates in the browser app** (Settings → Updates): opt-in, same signed feed and
  verification as desktop; needs a CORS-enabled feed host; refused in air-gapped builds.
- **Retrieval:** pack slide documents are indexed in the browser with their pack id, so Learn
  rows carry `pack_id` and linked slides are computed at question time.
- **Clear Cache** in the browser app also removes installed packs and the pack update setting.
- **`start.command` works again:** `serve-offline.mjs` imported `dirname` from `node:url` and
  failed at startup; `vite preview` no longer inherits the dev server's `/api` and `/auth`
  proxy.
- Supported browsers: current Chrome and Edge, and Firefox 112 or newer (verified in CI by the
  browser e2e suite, which runs under both Chromium and Firefox). Safari and every other WebKit
  browser are not supported. Manual checks on the real 292 MB publish and under enterprise
  cookie policies and strict-tracking settings are still open (ADR-0012).

### Added — connect to any OpenAI- or Anthropic-compatible endpoint, grounded, opt-in (trace universal-provider-settings-overhaul)

- **One "External model" region in Settings**, identical in the browser app and the desktop
  app: "Use external model" switch, Protocol (OpenAI-compatible / Anthropic-compatible), Base
  URL, API key, Model (typed, or picked from the list that "Test connection" fills) and a
  "Direct chat (no document grounding)" toggle. Works with a server on this computer (LM Studio,
  Ollama, llama-server, vLLM), a server on the LAN, or a cloud provider (OpenAI, Anthropic,
  OpenRouter). **Off by default and opt-in**; this reverses the 2.0.0 "no network access"
  posture for this feature only (ADR-0011).
- **Grounded by default.** Retrieval stays local; only the question, the retrieved passages and
  a bounded window of recent conversation go to the endpoint, and answers keep their citations
  and sources. Direct chat (opt-in, off by default) sends the question and recent conversation
  with no retrieval and labels the answer "General knowledge".
- **One endpoint URL policy** for both apps (`web_ui/src/lib/llm/endpoint-policy.ts`,
  `desktop/main/security/endpoint-policy.ts`, shared vectors in
  `contracts/endpoint-policy-vectors.json` and
  `contracts/endpoint-policy-vectors.supplemental.json`): loopback and private-network hosts
  may use http or https; every other host requires https (including 100.64.0.0/10 addresses
  such as Tailscale, and single-label names such as `http://gpu-box`); cloud-metadata,
  link-local, unspecified, multicast/broadcast addresses, `user:password@` URLs and non-http(s)
  schemes are always refused. Numeric IPv4 spellings and IPv6 forms that embed an IPv4 address
  are classified by the embedded address.
- **Airgap builds refuse public hosts** (loopback and private network still work): the browser
  build from `npm run build:airgap`, and the desktop app when
  `installer-resources/manifest.json` says `"airgap": true` or `TRAININGAPP_AIRGAP=1` is set
  (the variable can only tighten). The desktop manifest flag is not signed; it is protected only
  by write access to the install directory.
- **Desktop: the backend makes every external call.** New outbound client
  `desktop/main/backend/net/guarded-request.ts` (`node:https` / `node:http`, no new
  dependency) resolves the host, refuses metadata/link-local/unspecified answers, requires
  answers consistent with the name's class, pins the connection to the validated address,
  follows no redirects, and trusts Node's bundled CAs plus the operating-system store (and
  `NODE_EXTRA_CA_CERTS`). Proxies are not used in this release. The renderer's content-security
  policy is unchanged. Timeouts: 10 minutes to the first byte, 2 minutes between streamed
  chunks; Stop cancels the request.
- **Desktop key handling.** The API key is encrypted with Electron `safeStorage` in the profile
  directory (`secrets.bin`), or kept for the session only when the OS offers no encryption, and
  is never written to `settings.json`/`external.json`, returned by any endpoint, or logged. A
  saved key is bound to the endpoint origin it was saved for and is not sent to a different
  origin. `PUT /settings` accepts `external.*` (key write-only), `GET /settings` reports
  `external.apiKeySet`, `apiKeyPersisted`, `apiKeyBoundOrigin` and `airgap`, and
  `POST /settings/external/test` tests a draft connection without saving. Non-secret settings
  live in `<profile dir>/external.json`, so older app versions still load `settings.json`.
- **Browser: direct `fetch` with guard rails.** The endpoint must allow CORS from the app's
  origin; requests use `redirect: 'error'` and omit credentials; Anthropic calls send
  `anthropic-dangerous-direct-browser-access: true`; the panel warns when a key would travel
  over plain http to a non-loopback host. The key is kept in `sessionStorage`, or in
  `localStorage` only while "Remember API key in this browser" is on; Clear Cache removes it.
  As in the desktop app, the key is bound to the origin it was entered for and is never sent
  to another origin (for answers or "Test connection"); the panel names the origin it belongs
  to and re-entering the key binds it to the new one. A browser cannot check what a name
  resolves to (the desktop app does).
- **Hardening.** A key with a character that cannot be sent in an HTTP header is refused when
  it is saved (both apps, the key is never echoed). The desktop client bounds DNS resolution
  (30 s) and stops a lookup on cancel. SIIT IPv6 addresses are classified by the IPv4 address
  they carry; Teredo addresses are refused when an IPv4 address they carry is refused and are
  otherwise public (https required, refused in air-gapped builds); local-use NAT64 addresses
  outside the `/96` layout are refused.
- **Review hardening.**
  - Every upstream response buffer is capped: 1 MiB per SSE line/frame, 8 MiB in total for a
    streamed answer, 8 MiB for a completion body, 4 MiB for a model listing and 64 KiB for an
    error body.
  - "Test connection" has an aggregate time budget, and the request is aborted when the caller
    disconnects.
  - A failed save now rolls back the external settings and keys as well as `settings.json`; if an
    undo step itself fails, the error names what could not be undone.
  - Secret scrubbing covers encoded, case-variant and partial echoes of the API key.
  - The system prompt and the grounded framing text are identical in the browser and desktop apps
    (the browser-only pinned-slide block, empty-retrieval handling and history depth still differ).
  - Direct chat no longer sends earlier answers that were built from your documents.
  - The outbound-guardrail scanner is widened from `fetch` to other egress paths.
- **PR #138 "Provider server" mode retired and migrated.** The inference-mode radio is gone. A
  stored provider configuration is migrated once: in the browser into the External model
  settings as Direct chat (as before); in the desktop app into the desktop backend's settings, also as Direct chat,
  with the legacy renderer copy, including its key, deleted.
- **Desktop runs without local GGUF files** when the external model is on: no missing-model
  overlay, no local model warm-up, and `GET /status/models` reports engine `external`.
- Errors are classified with messages that name the fix: authentication, unknown model,
  network/CORS, timeout.
- The Python `api_server.py` is unchanged and has no external backend. Decision record:
  `docs/adr/0011-external-model-endpoints.md`; setup and provider examples:
  `CONFIGURATION.md` ("External model").

### Fixed — Settings controls that did nothing now take effect or say so (trace settings-wiring-honesty)

- Desktop Response Quality presets now control the desktop backend's result count,
  reranking, answer length and temperature (user decision, reversing PR #138's
  `rag_n_results`-only mirror). A preset change PUTs the full patch in any mode; the selected
  preset is read back from the backend on load and when switching into API Server mode, so a
  fresh install no longer shows "Balanced" while the backend retrieves 4 chunks ("Using server
  defaults" / "Custom server settings" instead). An explicit preset value wins over the
  inference profile until "Reset to defaults" (new `PUT /settings {"reset": [...]}` directive).
  A preset matched on result count alone (settings saved before this change) is shown with
  "Re-select a preset to apply its reranking and answer settings"; selecting it again applies
  the full preset.
- The desktop backend now applies stored `rag_max_tokens` / `rag_temperature` at generation
  time and `rag_reranking_enabled` per query (rerank-off queries resolve grounding "general",
  the issue #72 contract). GET /settings reports effective flat values plus optional
  `explicit_keys`, `requested`, `effective`, `reranking_available` and `not_applied`.
- **Removed: the browser build's API-server mode** (user decision). The API Server option, its
  Server URL field and connection test now exist only in the desktop app; a stored browser
  `mode: "api"` migrates once to Browser-local (server URL dropped, other choices kept — not
  restored by a revert).
- Clear Cache now removes every saved browser setting it lists (inference mode, theme,
  provider connection and API key, sidebar, last-opened course) and reloads; its copy says
  exactly what is removed and what is kept in each app (chat history is kept in both; the
  desktop backend's documents and settings are kept), and the desktop copy no longer claims to
  delete documents.
- Browser Engine, browser memory use and Hardware Capability show only in Browser-local mode;
  the desktop inference profile only in API Server mode.
- About shows the real version from `web_ui/package.json` (kept in lockstep with the desktop
  package by test), the TrainingApp name and mode-accurate credits; the page title is
  "TrainingApp".
- One engine recommendation: the static "Recommended for most hardware" copy is gone.
- The missing-model overlay adds "Use a local server or cloud model", which opens Settings at
  the external-model controls.

### Added — recorded outcomes for workstreams whose entries predate the [Unreleased] consolidation (issues #53, #58, #59, #60, #63, #64, #65, #66, #67, #71, #77, #78, #79, #87)

- A3 (#53): desktop RAM gate fixed, inference thread defaults raised to `min(cores, 8)`, and the real LLM-load diagnostic surfaced instead of the synthetic one.
- A8 (#58): Storyline embedding, current-slide reads, and exact slide jumps proven on the embedded player (D5/D6/D7 build on this recipe).
- B1 (#59): Electron scaffold with secure defaults and a CI installer artifact.
- B2 (#60): Electron protocol hardened — per-launch token, loopback-only guard, CSP — for the renderer↔backend transport.
- B5 (#63): Node/Python sqlite-vec interoperability proven and the store schema frozen (ADR-0005).
- B6 (#64): profile-scoped ingestion, migrations, backup and recovery on the SQLite store (ADR-0006).
- B7 (#65): hybrid retrieval (sqlite-vec + FTS5 → RRF → reranker) with eval parity (ADR-0007 floor).
- B8 (#66): 16 GB runtime memory budget and concurrency governance (ADR-0008).
- B9 (#67): renderer moved onto the loopback API with Electron-aware mode and model/status UI.
- C4 (#71): version precedence, cross-pack chunk dedup, and recency-weighted ranking in retrieval.
- D1 (#77): Storyline extractor — publish folder to one document per slide plus course outline.
- D2 (#78): offline narration transcription with content-hash cache (build machine only).
- D3 (#79): installable Storyline training pack via `packtool build-storyline`.
- E4 (#87): path-scoped CI workflows, conformance on both backends, perf thresholds, pack fixtures, and eval reporting.

### Added — E6: v3 documentation refresh (issue #89)

- Rewrote ARCHITECTURE.md as the shipped v3 system (Electron desktop app, Node
  main-process backend per ADR-0003, SQLite+sqlite-vec+FTS5 store, knowledge-pack
  system, signed update channels).
- New docs/pack-authoring-guide.md (the packtool verbs and the Knowledge Pack format)
  and docs/training-pack-refresh-runbook.md (the operator refresh/publish flow).
- README corrected to the desktop-first reality: ADR-0002 Q4_K_M quantization, measured
  model sizes from bench/RESULTS.md, bundled-embedding offline facts (no runtime
  downloads), and the legacy Python harness labeled as the CI conformance surface.
- Retired 23 pre-v3 planning/audit/release docs to docs/archive/pre-v3/ with an index.
- Corrected the legacy-harness docs (CONFIGURATION/INSTALL/USAGE) and the
  AFOMIS.spec/export_seed_chunks.py banners.
- Added tests/test_doc_accuracy.py + an always-run doc-accuracy CI workflow guarding
  doc-vs-code drift.

### Added — external OpenAI-compatible chat provider + settings honesty/layout fixes (trace external-llm-provider-settings)

- New inference mode "Provider server (OpenAI-compatible)": point chat at a locally served
  OpenAI-shaped server (llama-server, LM Studio, Ollama compat; loopback-only in this release
  — the packaged app's CSP permits loopback connect-src and the app validates this up front,
  with LAN/remote widening flagged as a maintainer CSP decision) with Base URL + Model id +
  optional API key. Chat POSTs `{model, messages, stream}` to `{base}/v1/chat/completions`
  (base-URL normalization tolerates bare hosts, `/v1`, trailing slashes, and full-endpoint
  pastes) and streams the reply. Provider chat is direct and ungrounded (stated in the UI and
  CONFIGURATION.md); conversation context (bounded to the shared history snapshot) is sent to
  the configured server. The connectivity probe hits `{base}/v1/models` — never the
  project-only `/auth/status` — so standard servers test green, and failures surface an
  actionable message in the chat bubble. Provider generation is INCREMENTALLY streamed (SSE
  reader, first-byte watchdog) and Stop cancels the in-flight stream; provider chat bypasses
  the B9 staged-model gate (it never touches local models) and threads bounded history
  (shared turn cap + the api-parity 4000-char per-turn bound).
- Persistence: a saved provider selection survives desktop restarts (the B9 seeder no longer
  clobbers it; the loopback URL still rotates for API mode), and the InferenceModeToggle is
  hidden in provider mode instead of offering a one-click silent switch back.
- Provider robustness (PR #138 review round): server error frames (`data:{{"error":...}}`,
  llama-server `error:` events) and non-streamed JSON replies now surface as chat errors
  instead of silent empty answers, a stream that closes without content fails loudly, and
  history never sends two consecutive `user` messages (third-party jinja templates can reject
  that shape). The first-byte watchdog is 10 minutes (parity with the #133 desktop stream
  precedent) instead of a hard-coded 30 seconds, and provider-mode chat input is no longer
  disabled while the unrelated local model warms on desktop launches.

### Fixed — settings honesty and layout (same trace)

- Response Quality preset no longer 422s on Quality: the server mirror now PUTs distinct
  in-bounds values (fast 5 / balanced 8 / quality 10 against the shared `rag_n_results` max of
  10) instead of the out-of-range 16 that rendered "Settings error: Request validation failed";
  the mirror fires only where the preset can act (Electron API mode) and never claims to set
  `rag_reranking_enabled` (which no desktop code path reads — retrieval rerank tuning is
  env-configured). The preset group is disabled with an explanatory caption in modes where it
  cannot affect chat. Note this is a behavior change for the desktop default: the Balanced
  preset's mirrored retrieval count drops from 10 to 8 results (8 was chosen so the three
  presets stay distinct and in-bounds under the shared `rag_n_results` max of 10; the old
  Quality value of 16 exceeded that bound and 422'd its whole settings patch, which is the
  defect this fixes).
- The desktop "API Server" option now says it uses the built-in desktop backend instead of
  claiming "Connect to a remote inference server".
- Settings layout: removed the negative description margins that overprinted every radio-card
  title (Inference Mode / Browser Engine / Response Quality cards and the Theme caption), and
  collapsed the page's triple nested scroller to the single AppLayout scroller — one scrollbar,
  and the page header can no longer intersect section content. The radio selected-state style
  uses a single border shorthand (closes the issue #41 source defect).


### Added — E5: signed application and knowledge-pack update channels with rollback (issue #88)

- New opt-in update channel (ADR-0010): `desktop/main/update-checker.ts` fetches a signed feed
  (default `https://github.com/ZaxbyHub/trainingapp/releases/latest/download/pack-feed.json`,
  overridable per profile), validates it against the new `contracts/pack-feed.schema.json`, and
  refuses any entry whose Ed25519 signature over the artifact sha256 does not verify against the
  build-time-baked public key — no unsigned fallback on the feed path.
- Offline-first preserved: checks are disabled by default (`updates.json` sidecar, fail-closed on
  corruption); a fresh install makes zero update-related network calls until the Settings →
  Updates toggle is switched on.
- Pack updates surface as a badge + Update action on the Knowledge Packs panel and apply through
  the existing loopback C8 install pipeline, so supersede/rollback (inactive-but-retained)
  semantics apply unchanged; a refused update leaves the prior version active and rollback
  reactivates retained versions without re-fetching.
- App-binary updates are detect + notify (Settings → Updates, download link + digest); the
  operator runs the installer. Authenticode stays deferred with a named risk acceptance and owner
  (ADR-0010 §5); app-binary rollback is the prior-installer runbook (`docs/updates.md`).
- Docs: ADR-0010 (decision table, key ceremony/custody, rotation), `docs/updates.md`
  (publish-a-feed signing runbook + rollback), `docs/security/packs.md` known-limits update.

### Fixed — operator feedback rounds 4-9 on #133 (chat load gating, model residency, bundled Articulate course and its upgrade path)

- Chat is disabled ONLY while the model is actually loading: the engine exposes a resident load state (idle/loading/ready + start time) on `/status/models`, warms the model at app start (single-flight with the first query), and ChatPage gates input on that real state with a reason+ETA banner — the previous >8s elapsed-time heuristic (which misfired on any slow query) is removed. A transient `/status/models` poll failure no longer fails the gate open (it keeps the last-known state; the 2s poll corrects). The banner's elapsed counter sits OUTSIDE the live region so screen readers get one announcement, not one per second.
- The model stays resident between requests: the AUTO profile is sticky with 2 GiB hysteresis (the old single 6 GiB boundary flipped fast/quality per query on a loaded machine, reloading the 2.6 GB backend every time).
- Bundled Articulate course: `opmed-cdp-mlc` 1.0.1 ships beside the documents pack (built from the operator's Storyline publish by `desktop/scripts/build-training-pack.mjs`, including the publish's `mobile/` image variants the 1.0.0 build dropped — their absence 404'd slide artwork on touch-capable machines). EXISTING installs get it too: every boot re-ensures manifest-declared bundled packs that are missing or older (`ensureBundledPacksAtBoot`); note a bundled pack the user removed via the Documents page is re-installed on the next launch (bundled content ships with the app by requirement). The Training tab dedupes retired versions to the active row, auto-selects it, and bare-id deep links resolve to the active version.
- Wizard Complete gate: the backend now emits a per-pack `satisfied` verdict (installed+active at the manifest version OR NEWER — semver via pack-manager's comparator), so a newer zip installed from the Documents page satisfies the manifest instead of soft-locking the wizard; the wizard consumes that verdict (strict-equality fallback only for older payloads) and the boot-ensure skips packs a newer install already satisfies. Completing setup with a different profile than the boot warmup loaded re-warms the chosen model.
- Docs/CI hardening from the PR review: `desktop-build` gains a `timeout-minutes` bound; the `--version` arg of both pack build scripts is semver-validated before any `rmSync`; `packtool verify` anchors `html5/` and `story_content/` (not just `story.html`) and the build byte-checks a `mobile/` sample; SSE first-byte timeout is 10 min only for the desktop loopback (browser deployments keep 30 s); `ModelStatus.resident` is documented in `contracts/api.openapi.yaml` and `docs/electron-mode.md`.

### Fixed — packaged builds: the store failed to init under app.asar, so the first-run wizard could never complete and /packs 503'd; the initial knowledge pack is now wired in (issue #133)

- Root cause: `sqlite-vec`'s `load(db)` resolves `vec0.dll` via `require.resolve`, which inside a packaged app yields a path in the VIRTUAL `app.asar` archive; native `loadExtension` cannot open virtual files, `openStore` failed ("The specified module could not be found"), the store degraded to null — and because the embedder + `PackManager` construction are nested inside the store-success branch, the whole pack lifecycle vanished: the wizard's Knowledge-packs step reported `toolsAvailable:false`, `packsSatisfied` could never hold, so **Complete setup** stayed permanently disabled (the only exit was Skip) and every `/packs` call answered `503 Pack management is not wired on this host`. Fix: `unpackAsarPath` in `desktop/main/backend/store/sqlite-store.ts` rewrites an in-asar native path to its `app.asar.unpacked` twin (existence-checked; no-op in dev), wired at BOTH consumers (the live store and `pack-manager.ts`'s prebuilt-index reads), and `electron-builder.yml` `asarUnpack` pins `sqlite-vec*` + `better-sqlite3` explicitly so the twin is contractual rather than a smart-unpack heuristic.
- Second packaged blocker: `openStore`/`PackManager` locate `contracts/store.schema.sql` / `contracts/pack.schema.json` by walking up from the compiled module — not packaged, so a clean install failed even with the DLL fixed (the packaged store only booted when the app sat inside a repo checkout). The stager now byte-copies both contract files into `desktop/dist/contracts/`, which the `dist` files glob carries into `app.asar` where both walks find them.
- Wizard named gates: a disabled **Complete setup** now enumerates its unmet gates beside the button (`complete-blocked-reasons`, `WizardBlockerReason` vocabulary mirrored verbatim from `assertCanComplete`) — packs reasons ALWAYS list the unmet ids and append the lifecycle reason; the license gate names the checkbox. `FirstRunStatus.packs.unavailableReason` (optional) carries the backend's named cause (`no-store-path` / `store-unavailable` / `embedder-unavailable:…` / `pack-manager-error:…`), consumed by `buildFirstRunStatus` and surfaced on the activate-packs step.
- Initial knowledge pack wired in: `packtool build-docs` now ingests `.docx/.pdf/.xlsx` (mammoth / pdfjs-dist legacy build / SheetJS — the same libraries the desktop runtime uses (identical `^1.12.2`/exact ranges; packtool's lockfile resolves mammoth to patch 1.12.3 where the desktop lockfile holds 1.12.2 — same semver range, different lock resolution); original bytes staged unchanged, text extracted; dot-directories skipped) and `desktop/scripts/build-knowledge-pack.mjs` builds the `opmed-initial` pack from the operator-local `knowledgepack/` corpus (16 documents, ~65 MB → 1562 chunks, onnx bge-small embeddings, prebuilt index) into `desktop/knowledge-pack-src/` — outside the stager's wipe scope; the stager stages it INSTEAD of the fixtures when present (CI and weights-less checkouts keep the `bundled-min` fixture; `training-stub` dropped from staging as a content decision — it remains in `contracts/fixtures/packs/` for the C-suite tests).
- Packaged-mode CI gate (closes the #131 item-2 gap): `desktop/scripts/packaged-smoke.mjs` boots the fixture build's `win-unpacked` app under Playwright with the `TRAININGAPP_DESKTOP_EMBEDDER=hash` seam and an isolated store, asserting the full first-run ladder (manifest clean → toolsAvailable → required packs activated → wizard completes → `/packs` 200 → completion persists across relaunch); wired as a required `desktop-build` job step. This is the only committed gate that executes `app.isPackaged=true` paths — the store-init regression above was invisible to every dev-mode suite.
- Tests: `desktop/src/__tests__/e133-asar-sqlite-vec.test.ts` (resolver behavior + both-consumer wiring), `desktop/src/__tests__/e133-stager-contracts.test.ts` (byte-identical contracts staging + glob pin), `web_ui/src/components/FirstRunWizard.test.tsx` (three named-gate cases), `packtool/docs/__tests__/extract-office.test.ts` (docx/xlsx ingestion + dot-dir skip).

### Fixed — chat: the first message of a new conversation surfaces the done payload (issue #118)

- The terminal stream `onDone`/`onError` handlers in `web_ui/src/pages/ChatPage.tsx` gated the live-UI commit on a closure-captured `currentConversationId`, which is still `undefined` on the first turn of a brand-new conversation (the id is adopted mid-send) — so source pills, citations, learn rows, and the grounding badge only appeared from the second message on, while persistence carried them all along. The guards now read a live mirror ref (the file's existing D7 `pinnedSlideRef` pattern) that is also written synchronously at the id-adoption site, so first-turn correctness does not depend on render interleaving; late terminal events after a mid-stream switch still cannot clobber the switched-to view, and a first-turn stream error now renders the structured error card instead of leaving a stuck spinner.
- Guardrail: `web_ui/src/pages/ChatPage.first-turn-done.test.tsx` (new, runs in the normal vitest gate) pins the first-turn done payload, the first-turn error twin, the S1 mid-stream-switch non-clobber, and — via a microtask-tight case that fires done before any re-render — the synchronous adoption-site ref write itself.

### Added — E1: models + packs packaged into the installer with a sha256 integrity manifest and a size budget (issue #84)

- `desktop/scripts/stage-installer-resources.mjs`: assembles `desktop/installer-resources/` in the issue-#84 layout (`models/{embedding,reranker,llm-quality,llm-fast}/<id>/…`, `packs/{bundled-docs,training}/<packId>-<version>/`, `docs/licenses.md`) from explicit allow-lists — the staged models are the ones the packaged desktop runtime actually loads (bge-small-en-v1.5 fp32 embedder, ettin-reranker-32m-v1 q8, the ADR-0002 GGUF pairs), so unselected on-disk leftovers (`-qat/`, `-old.gguf`, safetensors, fp32 variants) cannot ship, and a missing required source fails the build BY NAME (electron-builder's extraResources silently skips a missing `from:`). `--fixture-models` substitutes tiny deterministic stand-ins for CI (loud `MODE: fixture-models`; the manifest description and the CI artifact name carry the mode so a synthetic-weights installer is never mistaken for a real one). The script also performs the `desktop:build` renderer copy with a scoped exclusion: weight files whose model-id directory is staged are dropped from `renderer/models/**` (keeping `models/ort/`, `models/manifest.json`, wllama, and the snowflake browser embedder), and a post-copy double-ship guard asserts the (model-id, filename) overlap between the renderer copy and the staged weights is EMPTY — closing the ~4 GB double-ship that would breach the 7 GiB budget on local builds.
- `desktop/scripts/build-installer-manifest.mjs`: the issue-named manifest generator (placed under `desktop/scripts/` where CI invokes its sibling `.mjs` guards; the issue's literal `scripts/` path is a recorded deviation). Zero-dependency, STREAMING sha256 (the 2.6 GB quality GGUF; `--stage-dir/--out`, read-only `--verify` completeness gate that fails naming each unlisted staged file and each listed-but-missing file — the manifest itself at `--out` is exempted, a manifest cannot hash itself). Emits the E2-pinned schema with whole-tree enumeration: `models[]` per-file `required/sha256/sizeBytes` (a `kind:'docs'` entry covers `docs/`), `packs[]` entries with `id/version/name/source_class/dir` — `dir` PACKS-ROOT-relative (`<classDir>/<packId>-<version>`), the exact value `packEntryDir` joins under `<resourcesPath>/packs/` — and enumerated pack `files` WITHOUT `required` (startup verifies `models[]` only; pack integrity is this build gate plus the #68 per-doc sha256 at install). Tree-driven emission with tolerant `pack.json` parsing (id+version required; no pack-schema validation — that is packtool's job).
- `desktop/main/integrity-check.ts` + bootstrap wiring: the startup gate runs BEFORE engine construction, verifies the shipped tree at the packaged resources root, and on any failure BLOCKS backend start (dialog + logs naming path/expected/actual; packaged-without-manifest fails closed; dev-without-manifest skips by design; dev-with-manifest verifies and reports, never fatal). On pass it derives the packaged→runtime bridge from the VERIFIED manifest: per-profile engine model overrides threaded through `resolveNodeEngine` (the pre-existing `LlamaEngineOptions.models` seam) and the embedder/reranker dirs set into their existing env seams (packaged manifest wins over a pre-set env value, logged). The E2 verifier's `sha256File` converted from whole-file `readFileSync` to fixed-chunk streaming reads (on Node 24 `buffer.constants.MAX_LENGTH` is effectively unbounded and whole-file reads SUCCEED — the conversion is memory hygiene plus older-runtime safety, probed and recorded) with per-file error naming (new `unreadable` failure reason carrying the specific file); the stale `dir` contract comment corrected to packs-root-relative.
- Packaging wiring: `electron-builder.yml` stages `installer-resources/{models,packs,docs}` → `<resourcesPath>/{models,packs,docs}` and the manifest at the resources root; `desktop:build` and `build` route through stage → generate → package (no script produces a manifest-less installer the gate would kill); the `desktop-build` CI job runs the completeness `--verify` gate and uploads the fixture installer under a `-fixture` artifact name.
- Size budget (measured, devstation, 2026-09-23): staged resources 4,111,872,009 bytes = 3.83 GiB (embedding 134,098,874 + reranker 39,611,408 + llm-quality 3,606,025,056 + llm-fast 332,128,736 + packs 1,695 + docs 6,240); measured installed footprint (win-unpacked) 6,378,451,601 bytes ≈ 6.4 GB — held against the ≤7 GiB budget with the component table recorded in `bench/RESULTS.md`; README storage figure updated to the measured installed footprint. Implementation-review round: the ettin allow-list gained the ROOT `tokenizer.json`/`tokenizer_config.json` (rerank-worker's `AutoTokenizer.from_pretrained` loads from the model root — without them the hash gate passes but every retrieval query 500s after first ingest; now pinned by a committed consumer-contract test), and the README figure was corrected from staged+empty-shell (~4.2 GB) to the measured installed footprint.
- Tests: `desktop/src/__tests__/e1-manifest-contract.test.ts` (11) and `desktop/src/__tests__/e1-integrity-gate.test.ts` (8) — the frozen C2/C3 subjects (verified-clean through the E2 verifier, schema shape, packEntryDir resolution, whole-tree enumeration, read-only verify; pass/block/skip/report decision rows, specific-file truncation failure, per-file unreadable naming, bridge derivation).

### Added — A7: Desktop backend architecture decision, ADR-0003 (issue #57)

- `docs/adr/0003-desktop-backend.md`: chooses the Node main-process backend as the production desktop architecture on measured evidence from two packaged vertical slices (the Node slice streamed a real answer end-to-end through the frozen contract from its installed NSIS build; the Python sidecar's frozen llama-cpp-python could not load a GGUF in any PyInstaller variant attempted, recorded as a blocking finding with the complete mitigation history and working wheel-generation pins for any future revisit).
- `eval/adr0003-matrix.json` + `eval/adr0003-e2e-evidence.json`: machine-written comparison matrices (7 metrics × 2 slices) measured from the CI-built installers on the dev station, provenance-stamped with per-slice timestamps and the measurement commit. Reference-i5 rows PENDING; a materially different laptop result reopens the decision.
- `tests/test_adr_0003_desktop_backend.py`: five frozen acceptance checks pinning the ADR decision, matrix completeness, reranker-defect verdict, WS-B adjustment, and e2e evidence integrity (issue-tracer red-checkpoint protocol; three sanctioned CHECK_WRONG amendments documented).

### Added — A6: Distributable LLM profiles decision, ADR-0002 + license review (issue #56)

- `docs/adr/0002-llm-profiles.md`: names the Quality profile (`gemma-4-e2b-it`, quant `Q4_K_M` — the only measured quant per `bench/RESULTS.md`; the unmeasured Q5_K_M incumbent artifact is superseded at packaging time by #84) and the Fast profile (`lfm2.5-vl-450m` Q4_K_M, confirming the wired Electron `FAST_MODEL_SUBPATH`), with a decision table citing only recorded machine-tagged bench rows and the explicit downstream gate (#62/#84/#85 blocked until this ADR merges).
- License review with a verified twist: the classic Gemma Terms of Use do NOT govern Gemma 4 — the terms page routes Gemma 4 to the stock Apache License 2.0 (`ai.google.dev/gemma/apache_2`), so no Apache-2.0 fallback was needed for the Quality profile. The Fast model carries the non-OSI LFM Open License v1.0 (Section 5(b) $10M-revenue Commercial-Use cap, license/NOTICE pass-through, automatic termination on breach) — obligations and the threshold-crossing operator contingency are recorded in the ADR and licenses.md.
- `docs/licenses.md`: per-model license sections (LLM Quality, LLM Fast, embedding per ADR-0001 including transitional wired defaults bge-small MIT / arctic Apache-2.0, reranker) consumed by the #85 first-run wizard's `licensesPath()` (`desktop/main/index.ts`); INSTALL.md license-fact fixes (bge-small-en-v1.5 is MIT, was mislabeled Apache 2.0; Gemma 4 license line added), README + PACKAGING license pointers.
- `tests/test_adr_0002_llm_profiles.py`: CI guardrail with a column-aware citation validator (stricter than the frozen trace checks — cited tok/s must equal the matched row's `decode_tok_s` column), fifteen mutation negatives, the wizard-wiring pin, and two tracked drift pins (Q5_K_M→Q4_K_M re-pin xfail; electron-builder packaged-docs gap) for #84.

### Added — A5: Embedding and reranker bake-off, ADR-0001 (issue #55)

- `eval/bakeoff/` bake-off package: candidate registry with per-model canonical prompting (`candidates.py`), quality driver measuring all 4 embedding and 3 reranker candidates on the A4 tier-0 eval set with `eval/runner.py`-identical metrics (`bakeoff_quality.py`), CPU-cost driver reusing the #52 ONNX microbenchmark at an 8-thread cap (`bakeoff_cost.py`), asset fetcher with license/revision provenance (`fetch_assets.py`), schema validator shared with CI (`schema.py`), and collector emitting the committed decision artifact `eval/bakeoff/results/bakeoff-results.json`.
- `docs/adr/0001-embedding-reranker.md`: names `Qwen/Qwen3-Embedding-0.6B` (dims 1024) and `cross-encoder/ettin-reranker-32m-v1` for all surfaces, with the full measured decision table, consequences (1024-dim store widening, query-instruction requirement, floor recalibration), and follow-ups — including the discovered defect that the shipped ettin ONNX artifacts (`models/ettin-reranker-32m-v1/onnx/*`, used by web and Electron) emit logits from an untrained head, and the correction that the configured `cross-encoder/ms-marco-MiniLM-L6-v2` id IS the canonical HF id (the audit report's hyphen claim was backwards).
- `bench/onnx_bench_driver.py` gained an additive `--threads` flag (default 4 unchanged).
- `tests/test_bakeoff_artifacts.py`: CI guardrail validating the committed results artifact and ADR Decision consistency.

### Added — C8: Knowledge Pack installation hardening (issue #75)

- Shared extraction-safety cores (`pack_extract.py`, `desktop/main/backend/packs/pack-extract.ts`) and a `packtool verify` archive gate (`packtool/build/zip-safety.ts`): resolved-path containment (incl. drive-relative `E:..` entries), symlink/junction refusal, duplicate-entry refusal, entry-count / declared-size / declared-ratio caps (ratio enforced above a 16 MiB uncompressed floor), ZIP64 refusal.
- `packs.security.*` configuration on both backends (defaults: 2 GiB, 5000 entries, 100:1, signatures off); embedding-model, `index.schema_version`, and `sqlite_vec_version` compatibility gates; opt-in ed25519 signature verification with `trustedKeys`.
- `packtool verify` now enforces the archive gates and fails embedding-model mismatches when `--embedding-model` is passed; new `--require-signature` / `--trusted-keys-file` flags.
- New threat model: `docs/security/packs.md` (cross-referenced from `docs/security/desktop.md`).

- **Documents page pack surface: packs list, zip drop-install, remove/rollback, pack-aware citations (Issue #74, WS-C PR 7/9)**: new `/packs` route family on both backends (`GET /packs` list with name/version/source_class/published_at/active status, `POST /packs/install` multipart zip with safe server-side extraction, `POST /packs/rollback`, `POST /packs/remove`; contract bumped to 2.6.0 with a `packs_list` conformance check); the Electron-mode Documents page gained a Knowledge Packs panel (list + two-step remove confirm + rollback on superseded versions) fed by new `ApiClient` pack methods, and dropped `.zip` files route to the pack install API while plain documents keep the existing pipeline untouched; chat citations now carry pack provenance end to end - the SSE done payload's `citations` (with pack fields) are forwarded through the TokenStreamManager bridge (previously dropped) and rendered as `<pack> v<version>` on the citation pills.
- **packtool build-docs / diff / prebuilt-index verify + PackManager consumption (Issue #73, WS-C PR 6/9)**: new `packtool build-docs` turns a folder of plain documents (.md/.txt/.json) into a fully conformant C1 Knowledge Pack with a prebuilt `index.sqlite` (embeddings + FTS5) and deterministic byte-identical output under fixed `--published-at`; new `packtool diff` reports added/removed/changed docs (path + sha256) and the chunk-count delta; `packtool verify` gained the pinned `sqlite_vec_version` check, a training-only player-assets anchor (bundled/user packs verify without player files), and an expected-model mismatch warning (`--embedding-model <model_id>`); `chunking.strategy` now follows the frozen C1 enum instead of the D3-era `slide-aware` literal; the Node PackManager installs packs that ship a prebuilt index by importing its rows wholesale (zero client-side re-embedding, shipped links preserved, dims/model-mixing refusals); a named CI job builds and uploads the C1 fixture pack from `contracts/fixtures/source-docs/` on every packtool-touching PR.

- **Grounded/general provenance field in both APIs + accessible chat badge (Issue #72, WS-C PR 5/9)**: every terminal answer now carries `grounding: "grounded" | "general"` — `"grounded"` iff at least one chunk of the final post-C4 evidence set scored at or above the active relevance floor (floor VALUES untouched; the field only surfaces the decision retrieval already made), `"general"` otherwise (zero retrieved chunks, the greeting short-circuit, cancelled answers). Emitted on the Python `/ask` JSON and BOTH `/ask/stream` done terminals (success + cancelled; stub engines resolve via the evidence-emptiness fallback `grounding_for_result`), on the desktop Node backend's `/ask` + both stream terminals (engines stamp from floor-qualified `cited` emptiness — `RetrievalSurface.floorActive` is false on the fused/rerank-less path, so raw-RRF results can never claim a relevance decision the pipeline did not make, and the reranker-failure latch flips it off at runtime; CI/dev seam `TRAININGAPP_DESKTOP_RERANKER_STUB=1` keeps hash-embedder hosts on the floor path), and on the browser orchestrator's `complete` events (stamped after the F11 token-budget trim so budget-induced emptiness classifies "general"). `learn[]` is suppressed to `[]` on `"general"` on all three surfaces, matching the D6-era contract wording. `contracts/api.openapi.yaml`: the `grounding` reservation ("Not emitted yet") is replaced by a REQUIRED string enum on `QuestionResponse` and `DoneEvent`, with the computation documented in the wire notes; `contracts/tests/run_conformance.py` now asserts the enum on both backends (cross-backend guardrail). UI: `ChatMessageBubble` renders a new `GroundingBadge` per answer — visible text ("Grounded in your documents" / "General knowledge") + distinct inline-SVG glyph + `aria-label` + `role="status"`, never color-only (grayscale-screenshot proven); the value threads through `AskResponse`/`StreamDoneEvent`/`TokenStreamManager` (SSE consumer forwarding included)/`ChatPage` for both server and browser modes, with older servers tolerated (optional client-side fields). Eval: `eval/runner.py` treats `grounding` as a required response key and reports a **badge-accuracy** metric (share of successful questions whose emitted grounding matches the corpus-coverage-derived expected label; report.json `metrics.badge_accuracy` + a REPORT.md row; deliberately report-only with a non-blocking >= 0.80 initial target), documented in `eval/README.md`. Acceptance: six frozen checks C1-C6 RED (C1/C2/C6) / ERROR-sentinel (C3/C4/C5) at c461336 then GREEN; Python 12 C5 tests + AC3 superseded-pack regression (a C4-excluded chunk cannot ground even when it clears the floor in isolation); desktop/web_ui vitest + typechecks green; conformance 12/12 asgi + 10/10 desktop base-url; mutation probes prove the conformance + schema-pin guardrails bite.
- **First-run validation wizard — RAM-to-profile gate, sha256 integrity manifest verification, pack activation, licensing acknowledgment (Issue #85, WS-E PR 2/6)**: a fresh desktop install now walks a deterministic six-state sequence (`detect-hardware -> select-profile -> verify-manifest -> activate-packs -> licensing-notices -> complete`) instead of failing late with a generic error. New Electron-free modules under `desktop/main/first-run/`: `ram-gate.ts` ports A3's `file_size + kv_estimate(n_ctx) + GGUF_LOAD_OVERHEAD_BYTES` (both 1 GiB, llm_interface.py parity) with a declared-manifest-size fallback so the gate is honest even before multi-GB models are staged (`TRAININGAPP_DESKTOP_FREE_RAM_BYTES` is the documented dev/test seam); `manifest-verifier.ts` consumes the #84-pinned `resources/manifest.json` contract (per-file `sha256`/`sizeBytes`, top-level `packs[]`), reports failures as a closed union (`missing | hash-mismatch | size-mismatch | sha256-required | manifest-unreadable`) carrying path + expected/actual — the generic "configure an LLM backend" defect class is unrepresentable — and fails CLOSED on a packaged install with no manifest while degrading explicitly in dev/CI; `first-run-store.ts` persists the issue's `firstRun.completed/selectedProfile/completedAt` keys (plus the license-acknowledgment bit and a per-file digest map) in an atomic `<profileDir>/first-run.json` sidecar (settings-store.ts durability discipline — the engine settings API validates a closed rag_* set and cannot carry these); `wizard.ts` is the pure state machine whose single completion guard makes the license acknowledgment unskippable and names every unmet gate. Drift re-run: completion stores every verified file's digest; a later mutation flips `needed=true, reason=drift` on the next launch (drift outranks the force seam so the diagnostic is never relabeled). Wired via host own-property `getFirstRunPackTools()` (b3 prototype-pin respected), four `desktop:first-run:*` IPC channels + a `first-run:required` boot push, and a `desktopApi` preload extension (types in `web_ui/src/types/desktop.d.ts`). Renderer: `FirstRunWizard.tsx` modal stepper (per-step failure table, profile warning with explicit Quality override, pack activation with installed/active results, license notice rendered from `docs/licenses.md` when present) mounts via `FirstRunGate` in `App.tsx` (stub-engine exempt unless `TRAININGAPP_FIRST_RUN_FORCE=1`, mirroring the B9 gate); Settings gains a "First-run setup" section with "Re-run setup". The Electron bootstrap now honors `TRAININGAPP_DESKTOP_STORE_PATH` (previously dev-server-only), giving the Playwright-under-Electron suite true per-test store isolation. `CONTEXT_SIZE` exported from the engine so the gate estimates with the context it will actually create. Acceptance: 7 frozen NEW-SURFACE checks (4 Playwright-under-Electron + 3 vitest) RED at 98d3cef then GREEN; desktop vitest 425 passed; desktop e2e 7 passed (incl. renderer-smoke + production-mode training-player); web_ui vitest 1278 passed + typecheck(app+test) clean.

- **Node PackManager lifecycle on the shared SQLite store with cross-backend parity (Issue #70, WS-C PR 3/9)**: the desktop backend can now install/supersede/rollback/remove/list Knowledge Packs exactly like the C2 Python reference - new `desktop/main/backend/store/pack-manager.ts` ports `pack_manager.py`'s semantics onto better-sqlite3 (ADR-0004 content-hash chunk ids, the fixed-words pack chunker - deliberately NOT the semantic TextChunker, which would break cross-backend id parity for multi-chunk docs - semver-2.0.0 install policy with downgrade/equal-version refusals, delete-before-reingest keyed on path drop OR sha change, deactivate/activate asymmetry, single `BEGIN IMMEDIATE` per operation, and an operation queue mirroring C2's registry lock). Store schema bumps to **v3** (`contracts/store.schema.sql` SCHEMA-BUMP-CONTRACT): `packs` becomes per-version - PK `(id, version)` + `active`/`install_path` - because supersede/rollback need multiple installed versions per pack id; both migrate ladders extended (Node `migrate.ts` v2-to-v3 with the official FK-off restructure + the mirror `contracts/tests/store-interop/migrate.py --selftest`); packtool reconciled (`STORE_SCHEMA_VERSION = 3`, prebuilt/wholesale installs write `active=1` explicitly). Manifests validate against the authoritative `contracts/pack.schema.json` via Ajv 2020-12 (loaded from disk, never copied; `ajv`/`ajv-formats` promoted to runtime deps) plus the C2 semantic checks (per-doc sha256 re-hash, path safety, duplicate-path refusal); a prebuilt `index.schema_version` that mismatches the store's is refused explicitly (AC4). Wired in the backend host start path and attached to the engine (`attachPackManager`, instance-field per the b3 prototype pin; rebinds across clear-cache store swaps, detaches on stop). Cross-backend parity is proven by `contracts/tests/test_pack_parity.py` running BOTH real PackManagers over `versioned-a-1.0.0` and asserting identical chunk-id sets - wired into CI's store-interop job. Acceptance: six frozen NEW-SURFACE checks RED at da5a9d4 then GREEN at head; desktop vitest 400 passed, packtool 95, C2 pytest 64; ADR-0004 schema-version note updated.
- **Python PackManager lifecycle with content-hash chunk ids and update-in-place (Issue #69, WS-C PR 2/9)**: new `pack_manager.py` — `PackManager` installs `pack.json`-conformant Knowledge Packs (C1 format) into the ChromaDB `VectorStore` with ADR-0004 content-hash identity (`doc_id = sha256(raw doc bytes)`; `chunk_id = sha256(doc_sha256 + ":" + chunk_index + ":" + normalized_text)`, byte-matching the C1 interop implementations) and manages `install`/`supersede`/`rollback`/`remove`/`list_installed` in `pack_registry.json` written atomically alongside the store metadata under a module-level registry lock. Install validates via the C1 validator building blocks (schema + semantics + per-doc sha256-vs-bytes), refuses duplicate `docs[].path` entries, missing/corrupt manifests, downgrade and equal-version installs (rollback/remove own those flows), and non-folder (zip) sources (zip + prebuilt-index ingestion are C6/C8); copies packs into managed per-version dirs (`<packs_root>/<pack_id>/<version>/`) whose files are retained on supersede (physical deletion only on `remove`); deletes-before-reingesting any outgoing version's changed/dropped docs (the update-in-place fix: re-installing changed content no longer silently keeps stale chunks or accumulates duplicates); retries are idempotent (deterministic ids + replace mode absorb partial-failure residue). Store changes are default-preserving: `add_chunks_with_embeddings` gains `on_conflict: Literal["error","replace"] = "error"` (default keeps the fail-fast contract; `replace` deletes-then-inserts with a BM25 purge that degrades to a flagged lazy rebuild instead of failing the insert), and `delete_document` falls back to doc_id-metadata-keyed deletion for pack chunks with no `metadata["documents"]` bookkeeping. Install policy (implicit upgrade, cross-id `supersedes` honored with files retained, warn-and-record absent targets) recorded in `docs/adr/0004-knowledge-packs.md`'s C2 section. 33 tests in `tests/test_pack_manager.py` cover every acceptance row plus refusals, registry persistence, idempotent retry, and semver pre-release ordering; wired consumer lands with C7/#74 (catch `PackManagerError`).
- **Knowledge Pack specification frozen — JSON Schema, validator, fixtures, and ADR-0004 (Issue #68, WS-C PR 1/9)**: the pack format that Workstream D already consumes in draft form (`packtool/build/pack-json.ts` implements the draft shape and defers to this issue by name) is now frozen at `contracts/pack.schema.json` (JSON Schema draft 2020-12, `additionalProperties: false`; top-level required `id`/`name`/`version`/`published_at`/`source_class`/`embedding`/`chunking`/`docs`, optional `supersedes`/`index`/`signature`), with the runtime-neutral validator `contracts/validate_pack.py` driven by the schema file itself (`jsonschema` Draft 2020-12 + format checker — the file is the single source of truth, no hand-re-encoded rules) plus the three semantic checks a schema cannot express: per-doc path safety (absolute/backslash/`..`/NUL rejected with the offending path echoed — defense-in-depth ahead of C8/#75), per-doc sha256 re-hash of raw bytes (tamper detection mirroring `packtool verify`), and missing-doc detection; folder AND zip input (exact-name entry reads, no extraction). Fixtures under `contracts/fixtures/packs/`: `bundled-min` (2 docs), `training-stub` (training), `user-sample` (user), `versioned-a-1.0.0`/`versioned-a-2.0.0` (shared-id implicit-upgrade pair), and the negative `invalid-traversal`. Rejection cases pinned by `contracts/tests/test_pack_schema.py` (31 tests: missing required field, bad semver, bad `source_class`, malformed `supersedes`, sha256-vs-bytes, traversal echo, control-character paths, drive-letter paths (`1:foo` accepted exactly like packtool), NUL paths, cross-id + same-id `supersedes` positive pins, non-string `supersedes`, wrong-typed `index` block, `rfc3339` `published_at` format enforcement, full-optional-blocks manifest per the `PackManifest` field set, unknown field, missing doc, missing/corrupt manifest in either input mode, non-UTF-8 `pack.json`, empty `docs[]`, uppercase sha256, zip mode, and the usage-error exits for missing pack path, unreadable/malformed schema, and corrupt zip). `docs/adr/0004-knowledge-packs.md` freezes the format decision and adjudicates the issue's two internal contradictions: the chunk-id formula is the shipped, interop-pinned `sha256(doc_sha256 + ":" + chunk_index + ":" + normalized_text)` (CRLF→LF + trailing-whitespace strip — the NFKC sketch is considered-not-chosen because pack rows must stay byte-indistinguishable from runtime-ingested rows), and `supersedes` is pattern-only at the format layer (cross-id entries schema-legal; own-id-vs-cross-id is PackManager install policy owned by C2/#69 + C3/#70) — plus the dedup tiebreak chain (published_at → semver → lexicographic id) and the recency formula C4 must ship first (linear `1.0 → 0.85` over 18 months, floor held; exponential half-life variant config-only). Suite runs in CI via the store-interop job (which triggers on `contracts/**` among other paths; `jsonschema` pin added to requirements.txt and the job's pip step); `packtool` itself is untouched (its schema-file re-plug is C6/#73) — pinned by the preserving acceptance check.
- **Ask-about-this-slide — pinned slide context from the player into chat (Issue #83, WS-D PR 7/7)**: the chat panel now pins the slide the user is viewing in the embedded Storyline player. App lifts `pinnedSlide` state from `TrainingPlayer`'s `onSlideChange` (first production consumer — wired through `TrainingPage` with the frozen `{slideId, slideTitle}` payload untouched), resolving section + on-screen text once per slidechange from the ingested slide docs (`web_ui/src/lib/training/slide-doc-resolver.ts` over a new additive `KeywordIndex.findChunks` accessor, reusing `learn-kernel`'s exported `parseMarker`; unresolvable → title-only, never guessed). `PinnedSlideContext.tsx` renders the "Currently viewing: Section > Slide title" banner with a dismiss control and an "Explain this step" canned-question button, in both inference modes. On the browser-local RAG path a LIVE pin attaches `options.pinnedContext` — rendered inside the user turn by `buildMessages` (never the system prompt, never a history turn) and charged against `reservedTokens` via the extracted, unit-tested `computeReservedTokens`, so pin + long history + long retrieved context stays within `DEFAULT_N_CTX` (C3 pins inject-without-charge AND truncate-to-fake-charge as failures). Lifecycle guards: every `slidechange` supersedes the pin, dismissal clears it, reload clears it (in-memory), and a pack-switch staleness producer marks a pin `stale` (visible `data-stale="true"`, Explain hidden, NEVER attached to later questions — the issue's stated worst failure mode). The `api`/server SSE path renders the banner but sends nothing pinned: `QuestionRequest` is contract-frozen and server-side prefill parity remains #83's explicitly named follow-up. Acceptance: frozen checks C1-C10 (`repro-check.sh` RED→GREEN at f5bc456; one CHECK_WRONG amendment on C8's own harness mock), preserving check C7 green, full web_ui vitest + typecheck(app+test) + vite build green; `docs/training-player.md` documents the lifecycle.
- **Learn panel — answer-time "where to learn this" deep links (Issue #82, WS-D PR 6/7)**: every `/ask` and `/ask/stream` response now carries an optional `learn[]` array (`LearnResult { slide_id, title, section, score, reason: "direct"|"linked", snippet?, pack_id? }`, capped at `MAX_LEARN_RESULTS = 5`, contract slot filled in `contracts/api.openapi.yaml` — `grounding` stays reserved for #72), populated by mirrored learn kernels (`learn_panel.py`, `desktop/main/backend/learn.ts`, `web_ui/src/lib/rag/learn-kernel.ts`): the union of (a) cited chunks that ARE Storyline training-slide documents (`reason: "direct"`, detected by `docs.source_class='training'` + the `docs/slide-<digits>-<id>.json` path convention on the Node store, and by the same filename convention on the Python/browser surfaces, whose slide-doc ingestion now exists on the Python stack via `.json` support in `document_processor.py` with a machine-parseable `[training-slide]` marker line) and (b) the cited doc chunks' top-3 linked slides from #80's `links` table (`reason: "linked"`, read via the new `queryLinksForChunks` store accessor — ask-time read side of D4). Node assembles through an injected `attachLearnAssembler` seam wired by the host (slide title/section/snippet enriched from the installed pack's slide docs on disk when `packsRoot` is configured); api_server computes learn from `retrieved_chunks` at the response boundary so engine doubles get identical parity; the browser kernel runs in `rag-orchestrator.ts` with an empty links source (documented divergence — browser pack support is #76). When `grounding: "general"` (#72, contract-reserved) arrives, `learn[]` is `[]` — pinned by kernel tests. Renderer: `LearnPanel.tsx` ("Section > Slide title", one-line `on_screen_text` snippet, "Open in training" button) mounts in the assistant bubble after the citations, and its `onOpenTraining` callback lifts a `trainingTarget` through `App.tsx` into `TrainingPage` → `TrainingPlayer initialSlideId`, reusing D5's readiness-deferred auto-jump (on surfaces without a pack id the TrainingPage no-pack prompt shows and the pending slide jumps once a pack is opened via `?pack=` — target never dropped). Eval: `eval/runner.py` reports **Learn hit@3** over the slide-target question rows (header/schema documented; `expected_training_slide_id` now populated for `training`-category rows) — `eval/ci_serve.py` ingests the six `eval/corpus/slides/*.json` fixtures through the real extraction path, and the first measured run reports **Learn hit@3 = 0.75** (3/4 within top-3; target ≥ 0.70) recorded in the generated `eval/REPORT.md`. `docs/training-player.md` documents the deep-link flow.
- **Embedded Storyline player service + slide-state events (Issue #81, WS-D PR 5/7)**: the app now serves installed training packs same-origin under the reserved `app://training/<packId>/` namespace — `desktop/main/protocol.ts` dispatches `app://training/<packId>/<rest>` to `<packsRoot>/<packId>/assets/player/<rest>` (pack layout from `packtool build-storyline`) BEFORE the generic renderer mapping, reusing the full B2 validation discipline (percent-decode/backslash/NUL/`..` refusal, containment, realpath re-check) plus a `PACK_ID_PATTERN` gate on the pack id, and `desktop/main/index.ts` resolves the packs root from `TRAININGAPP_DESKTOP_PACKS_DIR` (default `<userData>/packs`). Pack documents carry a new `buildTrainingCspPolicy()` (`desktop/main/security/csp.ts`) whose every delta from the strict renderer policy is proven necessary by a live player probe (inline script/style boot requirements, `data:` fonts/media, no loopback connect, `frame-ancestors` omitted for the embeddable pack document); renderer documents keep the byte-identical strict policy (pinned by the b2 suites). New renderer surface: `web_ui/src/components/TrainingPlayer.tsx` (iframe embed with 1000 ms state polling, `onSlideChange` fired only on slide change, `jumpToSlide(): Promise<boolean>` via ref + a `window.__trainingappTrainingPlayer` automation seam) talking to the pack through `web_ui/src/components/training-player-bridge.ts` (postMessage to the pack-local `story_content/trainingapp-bridge.js`, which implements the A8-proven jump recipe - `DS.presentation.getFlatSlides()` + `DS.windowManager.requestSlideForReview` - readiness-deferred, verified through the player's own state). Wired in production via a Training nav item (`Sidebar.tsx`) and `web_ui/src/pages/TrainingPage.tsx` (`?pack=<packId>`); the Learn panel that will drive it is D6/#82. The Electron e2e (production-mode launch) runs 10 exact jumps across 3 course sections against a committed runnable trimmed OpMed fixture (`desktop/e2e/fixtures/storyline-nav/`, contract in `FIXTURE_CONTRACT.md`). `docs/training-player.md` records the proven recipe, the `GetVar('projectSlideNumber'/'projectSlideTitle')` fallback (unregistered system playervars in this publish), the Resume/Restart re-open behavior, and the confirmed-disabled native menu finding. The e2e additionally exposed and fixed two Electron/protocol media defects (media elements need `stream: true` on the `app:` scheme privileges plus Range/206 and proper media MIME types over `protocol.handle`) and a Storyline-runtime navigation deadlock: under PlayerMemoryEnhancements the runtime cancels pending `htmlReady` requestAnimationFrames on unmount, which can swallow a scene-entry slide's readiness rAF and leave `slideReady` permanently false, deadlocking the serialized review-navigation queue; the pack bridge now gates jumps on `slideReady` and recovers landed-but-unready slides (see docs/training-player.md). Determinism: 10/10 sequential @ac2 runs, 5/5 @ac3. See the frozen acceptance checks (C1-C7) in the issue trace for the RED-to-GREEN evidence.
- **Native LLM inference with Quality/Fast profiles (Issue #62, WS-B PR 4/9)**: the Electron node backend now answers `/ask` and `/ask/stream` with REAL llama.cpp inference via `node-llama-cpp` (npm-shipped prebuilt binaries; the library choice is recorded as an assumption pending ADR-0003 #57 — distinct from the model-id assumption A2 pending ADR-0002 #56) — new `desktop/main/backend/inference/` module set (`profile-select.ts` for free-RAM Quality/Fast auto-selection with a 6 GiB inclusive threshold, `penalties.ts` porting `buildWllamaPenalties`' anti-repetition intent to the native sampler shape, `llama-engine.ts` implementing `EngineSurface` with a resident per-profile model, lazy load-once/reuse-always semantics, profile-switch reload deferred until in-flight generations end, and a 20 ms cancellation poll bridging the disconnect flag to the library abort so emission stops well inside 200 ms). Threads default to `min(cores, 8)` (explicitly not the browser WASM 4-cap); `inference.vulkan` defaulted to off in this release (llama.cpp #17389); issue #155 later made the choice probe-driven. A missing model makes both ask routes answer the contract's 503 with a load diagnostic — the stream route preflights through a new optional `EngineSurface.preflight()` BEFORE any SSE byte is written. New settings keys `inference.profile|profileThresholdGb|threads|vulkan` validate via PUT /settings while all rag_* keys still round-trip (owned by the composed stub until B5/B6); the `TRAININGAPP_DESKTOP_INFERENCE_PROFILE`/`_THREADS` env vars enforce the same gates headlessly, and contract history is capped to the last 12 turns before seeding the model. NOTE: as shipped in this release the packaged install relied on electron-builder's implicit native-module heuristic for node-llama-cpp (issue #155 pins it explicitly); dev runs and the headless dev-server are unaffected. The B3 stub survives only as the explicit `TRAININGAPP_DESKTOP_ENGINE=stub` dev/CI fixture; the conformance harness passes it for CI transport conformance, and `TRAININGAPP_CONFORMANCE_ENGINE=llama` runs the SAME suite against real inference. New `bench/node_bench_driver.mjs` measures the shipping engine and appends machine-tagged `engine=node-llama-cpp` rows to `bench/RESULTS.md` (devstation rows recorded; reference-i5 PENDING pending hardware).
- **Tier-0 eval set + backend-agnostic retrieval/answer harness (Issue #54, WS-A PR 4/8)**: new `eval/` instrument — `eval/questions.jsonl` (56 curated tier-0 questions over 8 checked-in synthetic corpus documents in `eval/corpus/`, schema `{id, question, expected_doc_id, expected_page, expected_training_slide_id, category}` with 6 deliberately out-of-corpus abstain rows), `eval/runner.py` (drives `/ask` on any frozen-contract backend and reports recall@{1,3,5}, MRR, abstain accuracy, and p50/p95 latency with a `--base-url`+timestamp+label provenance header; abstain is defined strictly as empty `sources`, fallback-phrase answers tracked separately), `eval/ci_serve.py` (deterministic no-weights backend: real engine/store/routing with a feature-hashing embedder and a scripted LLM, empirically calibrated similarity floor with the derivation recorded in `eval/README.md`), a non-blocking `eval-report` CI job (uploads the report artifact; never gates merge), committed sample reports in `eval/samples/` (deterministic-stub plus a real devstation weighted run), and `eval/README.md` documenting schema, taxonomy, authoring rules, metric definitions, and both run modes. **Fixed on the way**: `/ask` and `/ask/stream` now lazily load the configured GGUF model on the first question (`RAGEngine._ensure_llm` is reachable again — the 503 pre-check previously shadowed lazy init, so a valid `RAG_GGUF_PATH` could never load via the API; failed loads now surface their real diagnostic in the 503 detail), and `RAGEngine._ensure_llm` is double-checked under the init lock so concurrent first requests load the model exactly once. Unit + env-gated integration coverage in `tests/test_eval_harness.py` / `tests/test_eval_harness_integration.py`.
- **Benchmark harness + measured perf baseline (Issue #52, WS-A PR 2/8)**: new `bench/` harness — `llama_bench_driver.py` (native llama.cpp CPU matrix: Gemma 4 E2B-it / LFM2.5-1.2B-Instruct / Gemma 3 1B x Q4_K_M/Q5_K_M x 4/8 threads x 1k/2k/3k prompts, with a crash-as-data Vulkan attempt mode), `wllama_bench_driver.mjs` (real headless-browser wllama runs, COOP/COEP-present multi-threaded vs headers-stripped single-threaded), and an ONNX embed/rerank cost microbenchmark (`onnx_bench_driver.py`, with `append_results.py` merging recorded rows into `bench/RESULTS.md`). Measured, machine-tagged numbers are recorded in `bench/RESULTS.md` (dev-station rows recorded; reference-i5 rows PENDING until the physical reference laptop run — evidence is invalidated by any hardware change). `tests/test_rag_performance.py` and `tests/test_low_end_hardware.py` no longer blanket-skip: they gate on the exact missing artifact and read thresholds from `bench/RESULTS.md` floors (legacy generous bounds as CI-safe fallback). README performance claims now cite `bench/RESULTS.md` instead of restating unmeasured numbers. A new guardrail test (`tests/test_no_blanket_perf_skips.py`) bans unconditional skips in perf-evidence suites and freezes the remaining functional-suite skip debt in an audited, two-sided allowlist. Thresholds and results all flow from `bench/floors.py`-parsed, machine-tagged floors — nothing is hand-patched.

### Fixed

- **`/ask/stream` now actually runs the query and streams (Issue #51, WS-A PR 1/8)**: the handler assigned the unawaited `asyncio.to_thread(...)` coroutine to `query_future` and then called `.done()`/`.result()` on it, so the RAG query never executed and every client received a single `error` SSE event. The query is now scheduled via `asyncio.create_task`, tokens stream as they are generated, and every stream terminates with exactly one `done` payload (containing `sources` and `context_length`, the renderer's done-detection contract) or one `error` payload. Client disconnects now propagate to `engine.query` through a `cancellation_event` (stopping generation instead of burning CPU on an abandoned request), and the cancelled stream ends with a renderer-detectable `done` payload (`cancelled: true`). The API contract is frozen in the new `contracts/api.openapi.yaml` (with `learn[]` / `grounding` reserved for WS-C #72), enforced by the backend-agnostic conformance suite `contracts/tests/run_conformance.py` (run in CI against `api_server.py` via the new `conformance` job, plus a spec-vs-app route drift check), CORS now allows `PUT /settings` cross-origin, a new unauthenticated `GET /health` liveness probe was added, and the previously-never-collected root-level test files moved under `tests/` with a new `scripts/check_test_collection.py` guardrail so tests CI never runs cannot silently accumulate again.
- **API server now binds loopback by default (Issue #51)**: `API_HOST` defaults to `127.0.0.1` instead of `0.0.0.0`. With authentication disabled by default, the old default exposed an unauthenticated document API to the entire LAN. Deployments that need LAN exposure must set `API_HOST=0.0.0.0` explicitly (and are encouraged to enable `ENABLE_AUTH=true`).
- **Chat engine initialization & session lifecycle (Issue #21, CRITICAL)**: the browser-local chat path (`runGeneration`) now `await`s `llmService.initialize(...)` before querying the RAG orchestrator, fixing the default-config "chat sometimes doesn't work" defect where every send threw `"...not initialized. Call initialize() first."`. Also: `ChatPage`'s engine-switch effect now only aborts in-flight generation on an engine switch (no longer disposes anything itself); disposal of the old engine singleton lives in `InferenceModeContext.tsx`'s `setBrowserEngine` callback instead, since that context is mounted for the app's entire lifetime and survives ChatPage unmount/remount — it fires whenever the engine preference changes, regardless of whether the app is currently in browser-local or API mode; single source of truth for the WebLLM model id with a Cache Storage cross-session readiness probe; `getDeviceMemory()` no longer false-blocks wllama chat on Firefox/Safari; stream-setup wrapped in try/catch so a failed/unreachable server URL surfaces a visible error instead of permanently wedging send; SSE close-without-`done` now synthesizes an error completion; readiness-gate in-flight checks deduplicated per engine; streaming path passes the auth token when configured; the model-blocked overlay is now engine-aware with real failure reasons and Retry/Settings actions; WebGPU context-loss watchdog wired end-to-end; Ctrl/Cmd+Enter sends from the chat input.
- **Client-side server-URL validation loosened for self-hosted LAN deployments (Issue #21)**: `validateStreamUrl` now allows private/LAN/loopback/`.local` hostnames (previously blocked) so the app can be pointed at a self-hosted LAN server, its primary deployment model; the cloud-metadata address (including IPv6 forms) remains blocked. Note: there is currently no server-side compensating SSRF control for this client relaxation — see the corrected code comment in `streaming.ts`.
- **Global Ctrl/Cmd+, Settings shortcut (Issue #21, F-KEYBOARD-REGRESSION)**: `useKeyboardShortcuts({ onOpenSettings })` is now registered at the `App.tsx` root (`AppContent`), so Ctrl/Cmd+, opens Settings from every page (Chat, Documents, Settings) instead of only while `ChatPage` happened to be mounted; `ChatPage` keeps its own chat-scoped registration for send/clear-chat (and its model-blocked overlay's own Ctrl+, handling), so the two calls harmlessly double-fire the idempotent navigation while on the Chat page.
- **Settings "Clear Cache" now actually deletes cached model weights (Issue #21)**: `SettingsPage.tsx`'s Clear Cache handler now also deletes the WebLLM Cache Storage entries (`webllm/model`, `webllm/config`, `webllm/wasm`) in addition to the existing IndexedDB/OPFS cleanup; previously it only cleared OPFS and silently left the actual multi-GB model weights cached, so "Clear Cache" did not free the space or force a re-download as the UI implied.
- **WebLLM `modelReady` no longer trusts a stale cache when WebGPU has gone away (Issue #21)**: `readiness-gate.ts`'s `modelReady` computation for the `webllm` engine is now `ready && checks.modelCached` (matching the existing `wllama` branch), instead of `checks.modelCached` alone; a previously-cached webllm model whose WebGPU support has since become unavailable (or whose memory no longer suffices) no longer falsely reports as ready.

### Added

- **Desktop backend host (Issue #61, WS-B PR 3/9)**: guarded Electron-hosted backend answering the frozen API contract (`contracts/api.openapi.yaml`) behind the B2 loopback guard — node mode (in-memory stub engine; real inference lands with B4/B6/B7) and Electron-managed sidecar mode (spawn + health/backoff + bounded-retry restart + graceful shutdown + guarded loopback proxy) behind the ONE `backend.mode` selector (`desktop/main/backend/index.ts`) that B4-B9 import. Includes the headless dev-server entry, the `backend-conformance` CI job running `contracts/tests` against the Electron-hosted backend via a harness-only token-injecting proxy, the reserved `X-Profile-Id` header slot for B6, `desktop:get-backend` IPC + `desktopApi.getBackendInfo()` port discovery for B9, and a cold-start row in `bench/RESULTS.md` (135 ms vs the 15000 ms bound on devstation).
- **Web UI CI workflow (Issue #20)**: New `.github/workflows/web-ui.yml` runs typecheck (app + test configs), build, test, prepare-models, and validate-build on every push/PR — the vitest suite previously had no CI, which was the structural cause of its rot
- **Hardened model-presence probe (Issue #20)**: New `web_ui/src/lib/models/probe.ts` treats `HTTP 200 + Content-Type: text/html` as "not present" (the Vite SPA-fallback signature), wired into `checkPackagedModels()`, `WllamaService.isPresent()`, and `ModelReadinessGate.isModelAvailable()` so a build serving zero model files can no longer falsely report "Packaged Models: Ready"
- **Git-LFS pointer detection in prepare-models (Issue #20)**: `prepare-models.mjs` now detects the `version https://git-lfs.github.com/spec/v1` header (via shared `scripts/lib/lfs-detect.mjs`) and fails loudly, non-zero, on a pointer stub — including a padded stub that passes the size-only check
- **Centralized vitest setup (Issue #20)**: New `web_ui/src/test/setup.ts` registers `@testing-library/jest-dom/vitest` matchers and stubs jsdom gaps (matchMedia, IntersectionObserver) once for every test file
- **`validate-build --no-llm` opt-out (Issue #20)**: skips the browser-LLM runtime + LFM2-VL weights group for embeddings-only / server-mode builds where the multi-GB LLM weights are deliberately absent. `prepare-models --no-llm` writes `VITE_EXCLUDE_MODEL_GROUPS=llm` into `.env.production` so the runtime readiness gate (`checkPackagedModels`) reports the `llm` group as `excluded: true / ready: true` instead of falsely flagging it missing — a valid embeddings-only build no longer ships with a permanently-broken "models not ready" UI state
- **Web UI test/typecheck tsconfig split (Issue #20)**: `tsconfig.json` (app source, strict, tests excluded) + new `tsconfig.test.json` (tests + mocks, relaxed unused checks) so bare `tsc --noEmit` exits 0 while the full tree is still type-checked
- **Regression tests (Issue #20)**: SPA-fallback presence-probe tests (`probe.test.ts`), `checkPackagedModels()` SPA regression + `--no-llm` exclusion regression, PDF `destroy()` cleanup + pre-assignment-failure tests, and LFS-pointer detection tests

### Changed

- **Single-source-of-truth model manifest (Issue #20)**: `web_ui/public/models/manifest.json` is now the source of truth (declares embeddings, ORT runtime, wllama WASM/compat, and LFM2-VL GGUF/mmproj, each tagged with a packaging `group`); `web_ui/src/lib/models/model-manifest.ts` imports it at runtime so the TS readiness gate and the build validator cannot drift
- **Deploy-aware model base path (Issue #20)**: `MODELS_BASE` is now an absolute path derived from `import.meta.env.BASE_URL` against `document.baseURI` — `/models` at the origin root, `/training/models` under a subpath deployment, stable across client-side routing
- **Web UI tsconfig target/lib ES2020 → ES2022 (Issue #20)**: enables `Error` `cause` option and resolves 12 `Expected 0-1 arguments` errors with zero source edits
- **Web UI vitest pool tuning (Issue #20)**: switched to `forks` with bounded `maxForks: 2` and per-file `isolate: true` (each test file runs in a fresh fork, so leaky files are discarded and cross-file leaks can't compound) to eliminate the worker OOM that crashed the default `vitest run`. `memoryLimit: '3GB'` is set as a latent backstop (note: not actively reached for `pool: 'forks'` + `isolate: true`; the OOM protection comes from the fresh-fork-per-file isolation).

### Fixed

- **Web UI does not compile (Issue #20, CRITICAL)**: fixed the block-scope bug in `pdf-extractor.ts` (`let pdf` was invisible to the outer `finally`, causing TS2304 and a latent `undefined.destroy()` runtime crash) and the wrong SheetJS generic in `xlsx-extractor.ts` (`Record<string,unknown>` → `unknown[][]` for `header: 1`)
- **Web UI test suite OOM + rot (Issue #20, CRITICAL)**: the default `npx vitest run` crashed with a worker heap OOM; tuned the pool and quarantined pre-existing unrelated failures (each `test.exclude` entry annotated with its owning sibling PR), bringing the suite to 44 files / 785 passing / no OOM
- **Production build ships sourcemaps (Issue #20)**: `vite.config.ts` now uses `sourcemap: command === 'serve'` (dev only); the offline artifact no longer ships `.map` files
- **247 TypeScript errors → 0 (Issue #20)**: app source and the full test tree now type-check clean via the tsconfig split, `@webgpu/types`, ES2022 lib, and targeted type-only patches. A small amount of new runtime logic was added in `model-manifest.ts` (deploy-aware `MODELS_BASE`, manifest-driven model derivation, `--no-llm` exclusion signal) as part of the packaging-integrity fixes; no pre-existing application logic (chat, RAG, inference, search, settings) was changed.

### Added

- **Message-queue handler documentation (Issue #8, Phase 1)**: Added inline explanatory comments to 5 message-queue handler closures inside `DocumentQAApp._start_message_processor` (`progress_clear_delayed`, `cancel_button_show`, `cancel_button_hide`, `hide_typing`, `model_label`) clarifying their routing purpose and Tk main-thread safety; no behavior or API change
- **Cancel-button routing test (Issue #8, Phase 1)**: Added `tests/test_app_gui_message_queue.py` — 261 lines, 6 tests covering the `cancel_button` show/hide message-routing path through the real `_start_message_processor` dispatch
- **Chat Experience redesign (Phase 2)**: Complete overhaul of chat UI for improved usability:
  - `ChatMessageList.tsx`: Centered transcript layout (768px max-width) with rich empty state featuring hero heading "How can I help with your documents?" and 3 clickable suggested prompt cards
  - `ChatMessageBubble.tsx`: Assistant messages now render as full-width prose (no bubble background/radius); user messages remain 75% width bubbles; copy button moved to action row below content
  - `ChatInput.tsx`: Composer redesigned as raised card with 20px radius (`--radius-lg`), focus feedback (border color change + shadow intensification), elevation shadow, and 12px radius buttons (`--radius-md`)
  - `ChatPage.tsx`: `onSuggestedPrompt` handler wired to `handleSend` for immediate prompt card activation

### Changed

- **Design token foundation (Phase 1)**: Comprehensive design system overhaul establishing the UI/UX baseline:
  - **Color system**: Added 5 new semantic tokens (`--color-info`, `--color-warning`, `--color-success`, `--color-primary-rgb`, `--color-text-primary`) with dark mode overrides; fixed DD-C01 critical bug where LoadingOverlay used undefined tokens
  - **Typography**: Migrated to Inter font (self-hosted via @fontsource/inter, weights 400/500/600/700); updated type scale to 6-level hierarchy (display=32px, h1=24px, h2=20px, h3=17px, body=15px, caption=13px, small=11px); added line-height tokens (`--line-height-body: 1.6`, `--line-height-heading: 1.3`, `--line-height-tight: 1.2`)
  - **Spacing**: Migrated from 4px grid to 8px grid (4, 8, 16, 24, 32, 48, 64px); compound spacing presets re-aligned to 8px grid
  - **Radius**: New token system (`--radius-sm: 6px`, `--radius-md: 12px`, `--radius-lg: 20px`, `--radius-xs: 4px`)
  - Dependencies: Added `@fontsource/inter@^5.2.8`

### Added

- **End-to-end integration wiring (Phase 8)**: Connected `ChatPage.tsx` to `RAGOrchestrator` for browser-local mode and SSE streaming (`SSEStreamConsumer`) for API mode
- **DocumentsPage search wiring (Phase 8)**: Connected `DocumentsPage.tsx` to search indexes (vector-index, keyword-index) for document retrieval
- **Service initialization infrastructure (Phase 8)**: New `useServiceInitialization.ts` hook with sequential service init, cleanup on unmount, and loading overlay in `App.tsx`
- **edgevec WASM production fix (Phase 8)**: Added Vite plugin stub for edgevec WASM snippet in production builds

### Fixed

- **EdgeVec API contract (Phase 8)**: Fixed `search()` method signature in `vector-index.ts` to return `Promise<SearchResult[]>` instead of incorrect type
- **pdfjs import paths (Phase 8)**: Fixed `GlobalWorkerOptions.workerSrc` initialization in `pdf-extractor.ts` for production build compatibility
- **PasswordException handling (Phase 8)**: Added `PasswordException` catch in `pdf-extractor.ts` with user-friendly error and PDF password removal guidance
- **SSE abort controller (Phase 8)**: Fixed `AbortController` not being called on error in `SSEStreamConsumer` during API mode streaming
- **WebLLMService disposal (Phase 8)**: Added proper `_engine = null` disposal in `WebLLMService.terminate()` to prevent memory leaks
- **TokenStreamManager dead code (Phase 8)**: Removed unused stub code from `TokenStreamManager.ts`
- **Unused variable cleanup (Phase 8)**: Fixed unused `prefetchStatus` variable in `SettingsPage.tsx`

### Changed

- **Dual-mode streaming architecture (Phase 8)**: `ChatPage` now routes to `RAGOrchestrator` (browser-local) or `SSEStreamConsumer` (API) based on inference mode

### Added

- **Settings page (Phase 7)**: Full-featured settings UI with 6 sections:
  - `SettingsPage.tsx`: Inference mode toggle (browser-local/API), server configuration with connection test, model selection with cache status and download progress, appearance/theme selector (light/dark/system), storage management with memory budget/pressure display and two-click cache clear, and about section with version info
  - IndexedDB persistence via `openSettingsDatabase()` / `loadSettings()` / `saveSettings()` for theme, preferredModel, and serverUrl preferences
  - Connection test button with 5s timeout, success/error status badges, and real-time serverUrl sync

- **InferenceModeProvider at root (Phase 7)**: Moved `InferenceModeProvider` from `ChatPage.tsx` to `App.tsx` root level, enabling shared inference mode state across Chat, Documents, and Settings pages

- **Cross-browser compatibility detection (Phase 7)**: `browser-compat.ts` provides:
  - `detectBrowser()`: User-agent parsing for Chrome, Edge, Firefox, Safari
  - `checkFeatures()`: WebGPU, OPFS, IndexedDB, SharedArrayBuffer, WASM, Worker detection
  - `getCompatMessage()`: Compatibility guidance with level (full/degraded/unsupported) and upgrade recommendations
  - `detectBrowserInfo()`: Combined browser and feature detection with support determination
  - Chrome/Edge 113+ = full support; Firefox = degraded (experimental WebGPU); Safari = degraded (partial WebGPU)

- **Reusable UI components (Phase 7)**:
  - `ErrorBoundary.tsx`: Class-based error boundary with `getDerivedStateFromError`, componentDidCatch logging, retry functionality, and accessible fallback UI with danger icon
  - `LoadingSkeleton.tsx`: Shimmer-animated skeleton placeholders with variants (text, card, avatar, button), configurable width/height/count, ARIA status attributes
  - `EmptyState.tsx`: Contextual empty state display with 4 variants (no-documents, no-results, no-chat-history, generic), inline SVG icons, and optional action button

- **Browser-side LLM inference via WebLLM (Phase 6)**: Complete WebGPU-based LLM inference in the browser using `@mlc-ai/web-llm`:
  - `web-llm-service.ts`: Singleton service using CreateMLCEngine API for SmolLM3-3B-Q4_K_M (~1.9GB) with streaming support, progress callbacks, and OPFS caching; WebGPU-only backend with fast-fail to server API mode
  - `model-download.ts`: Model download manager with progress tracking, speed/ETA calculation, cancellation support, and storage quota error handling
  - `ModelDownloadProgress.tsx`: Accessible progress bar component with ARIA attributes, speed display, ETA countdown, error banner for quota exceeded, and cancel button
  - `model-readiness.ts`: Pre-flight readiness gate with WebGPU availability check, memory sufficiency check (2GB minimum for SmolLM3-3B-Q4_K_M), and OPFS cache status check; returns detailed failures and recommendations
  - `rag-orchestrator.ts`: Full RAG pipeline orchestrator connecting embedding→vector search→keyword search→RRF fusion→optional reranking→LLM generation; yields typed RAGEvent stream for UI progress tracking
  - `webgpu-watchdog.ts`: WebGPU context loss detection and recovery watchdog monitoring GPUDevice.lost promise and event; includes createRecoveryHandler for automatic service re-initialization after context loss
  - `llm.ts`: Simplified `LLMInferenceMode` type now exclusively `'webgpu'` (WASM backend removed — web-llm has no WASM support)
  - Dependencies: `@mlc-ai/web-llm` ^0.2.83

- **Web UI search infrastructure (Phase 5)**: Complete browser-side search pipeline with hybrid retrieval:
  - `embedding-service.ts`: Transformers.js embedding service using `bge-small-en-v1.5` ONNX model with OPFS caching
  - `memory-aware.ts`: Memory-aware model selection with device memory detection and tier-based configuration (low/medium/high memory tiers)
  - `vector-index.ts`: HNSW vector index using EdgeVec (Rust/WASM) with native IndexedDB persistence
  - `keyword-index.ts`: FlexSearch keyword index with resolution-based scoring for BM25-style matching
  - `rrf-fusion.ts`: Reciprocal Rank Fusion algorithm for hybrid semantic + keyword retrieval
  - `reranker.ts`: Cross-encoder reranker using `ms-marco-MiniLM-L-6-v2` with memory-aware conditional activation
  - `embedding.ts`: TypeScript types for `EmbeddingDocument`, `EmbeddingResult`
  - `search.ts`: TypeScript types for `SearchResult`, `HybridSearchResult`
  - Dependencies: `@huggingface/transformers` ^3.0.0, `edgevec` ^0.6.0, `flexsearch` ^0.8.0
  - Vite config: Added `optimizeDeps` for WASM modules, COOP/COEP headers for SharedArrayBuffer

- **Browser-side document extraction (Phase 4)**: Full document processing pipeline in the browser with no server uploads:
  - `pdf-extractor.ts`: PDF text extraction using pdfjs-dist ^4.4.168
  - `docx-extractor.ts`: DOCX text extraction using mammoth ^1.8.0
  - `xlsx-extractor.ts`: XLSX text extraction using xlsx ^0.18.5
  - `pptx-extractor.ts`: PPTX text extraction using jszip ^3.10.1 for ZIP/xml parsing
  - `txt-extractor.ts`: TXT/MD text extraction via native text processing
  - `extractor-factory.ts`: MIME-type based extractor selection
  - `text-chunker.ts`: Semantic chunking with paragraph/sentence boundary awareness, configurable overlap, page mapping, and SHA256 content IDs (faithful Python port)

- **IndexedDB document storage (Phase 4)**: Browser-local persistence via `document-store.ts`:
  - `loadDocuments()`: Retrieve all stored documents with metadata
  - `saveDocument()`: Store document with extracted chunks
  - `deleteDocument()`: Remove document by ID
  - `DocumentChunk` interface with SHA256 IDs for deduplication

- **Documents page (Phase 4)**: Full-featured `/documents` page in web UI:
  - `DocumentsPage.tsx`: Main documents management page
  - `DropZone.tsx`: Drag-and-drop file upload with visual feedback and progress indication
  - `DocumentList.tsx`: Paginated document list with name, type, size, status, and date display
  - Complete file processing pipeline from upload to IndexedDB storage

- **SSE streaming endpoint** (`POST /ask/stream`): Real-time token streaming using `sse-starlette` with `asyncio.Queue` for thread-safe token delivery; callback-based architecture feeds tokens from background thread to async queue

- **Batch file upload** (`POST /ingest/batch`): Upload up to 20 files per request with per-file error isolation; each file validated individually (size, extension, filename sanitization) and processed sequentially with detailed per-file results

- **Settings persistence endpoints** (`GET/PUT /settings`): Full CRUD for RAG configuration including chunk_size, chunk_overlap, n_results, min_similarity, temperature, max_tokens, hybrid_search, reranking_enabled, context_truncation, retrieval_window, initial_retrieval_top_k, rerank_top_k; cross-field validation ensures `chunk_overlap < chunk_size`

- **TypeScript API client** (`web_ui/src/lib/api/`): Typed interfaces matching FastAPI request/response shapes (snake_case), `ApiClient` class with methods for all endpoints, `SSEStreamConsumer` for POST-based SSE using fetch+ReadableStream, auth interceptor with localStorage token storage and Safari private mode fallback

- **Browser ML feasibility spike** (`/ml-spike`): Diagnostic page validating Transformers.js (feature-extraction pipeline), EdgeVec (HNSW vector search), and FlexSearch (full-text indexing) on target hardware; shows pass/fail/skip status, duration, and memory delta per library

- **21 backend tests** (now `tests/test_api_endpoints.py`; moved from root level so pytest collects them): Comprehensive unit tests for SSE streaming, batch upload, and settings endpoints with mock engine and auth bypass fixture

- **HTML5 Web UI (Phase 1)**: New `web_ui/` directory with Vite 6 + React 18 + TypeScript 5 project scaffold
  - Design token system translating Python theme.py (ColorTokens, TypeScale, Spacing) to CSS custom properties
  - React ThemeProvider with dark/light mode toggle, system preference detection, localStorage persistence
  - Application shell: navigation rail (Chat/Documents/Settings pages), responsive flexbox layout
  - Toast notification system with success/error/info variants and entrance/exit animations
  - Keyboard shortcuts hook (Ctrl+Enter, Ctrl+L, Ctrl+,) with input/textarea focus guard
  - vitest + @testing-library/react testing framework configured

- **Chat UI (Phase 3)**: Complete streaming chat interface with new components:
  - `ChatPage.tsx`: Primary chat page with `TokenStreamManager`-powered streaming, message state management, send/cancel/clear operations
  - `ChatMessageBubble.tsx`: Role-based bubbles (user/assistant/system) with relative timestamps, hover-to-copy, markdown rendering, source citations, and streaming cursor
  - `ChatMessageList.tsx`: Scrollable message container with auto-scroll on new messages
  - `ChatInput.tsx`: Multi-line input with Ctrl+Enter send, Escape cancel, disabled state during loading
  - `MarkdownRenderer.tsx`: Zero-dependency inline markdown parser (bold, italic, code, lists, links with URL validation); fenced code blocks rendered as `<pre>`
  - `SourceCitation.tsx`: Expandable citation pills with filename truncation, full-path reveal on click, copy-to-clipboard
  - `InferenceModeToggle.tsx`: Status dot (green/yellow/red) and mode button for browser-local vs API mode
  - `StreamingIndicator.tsx`: Bouncing dots animation (3 dots cycling at 200ms intervals)
  - `TokenStreamManager.ts`: RAF-batched token delivery with unified callbacks for SSE/WebLLM, cancellation support, memory-safe cleanup
  - `InferenceModeContext.tsx`: Dual-mode React context with localStorage persistence (`inference-mode` key) and server connectivity checking against `/auth/status`
  - `chat.ts`: Shared `ChatMessage`, `MessageRole`, `ChatState` TypeScript types
  - `@keyframes blink` in `tokens.css`: Streaming cursor animation (step-end, 1s period)
  - Model loading overlay: Blocking modal with progress bar when browser-local model is initializing

- **Thread-safe RAG engine**: Lazy LLM initialization with cancellation support, asyncio.to_thread wrapping for all LLM calls, and thread-safe query transformer singleton with retry suppression via _query_transformer_failed sentinel (Phase 5)

- **Streaming message persistence**: stream_end handler now calls `_add_message` before destroying frame; `_streaming_finalized` guard prevents double-finalization; `_finalize_streaming_message()` helper extracted (Task 1.1)
- **Chat history bounded to 50 messages**: Oldest messages pruned when limit exceeded; configurable via `CHAT_HISTORY_MAX_MESSAGES` and `CHAT_HISTORY_PRUNE_COUNT` constants (Task 3.1)
- **Message queue validation**: Malformed messages logged and skipped before processing; prevents crashes from invalid queue entries (Task 4.1)
- **Exception logging**: Previously silent except blocks now log via `logging.getLogger("app_gui")` for debugging (Task 4.2)
- **Shutdown flag**: `_message_processor_shutdown` flag stops message processor loop on window close for clean shutdown (Task 5.1)

### Changed
- **Clear chat resets streaming refs**: `_streaming_message_ref`, `_streaming_message_frame`, and `_streaming_finalized` all reset in `_do_clear_chat` and `_confirm_clear_chat` (Task 2.1)
- **BM25 incremental updates**: Batch-only incremental ChromaDB updates on document changes instead of full rebuilds
- **Hybrid search with RRF**: Combined BM25 and vector search using Reciprocal Rank Fusion for improved retrieval quality
- **BM25 tokenizer normalization**: Normalized tokenization for consistent BM25 scoring across document and query processing
- **Vector store neighbor expansion**: Configurable neighbor expansion (default k=5) to capture near-duplicate relevant chunks
- **Embedding normalization**: Unit-normalized embeddings for consistent cosine similarity scores
- **Gemma 4 support**: Added Gemma 4 E2B model detection for <|think|> stop token suppression

- **Dynamic text wrapping**: Chat messages automatically reflow based on window width — resize the window and text wraps accordingly (Task 3.1)
- **Empty state guide**: Friendly placeholder with document icon, heading, descriptive text, and sample question buttons shown when no documents are loaded (Task 3.2)
- **Operation cancellation**: Cancel button and Escape key support for interrupting long-running operations including engine initialization, document ingestion, and question querying (Task 3.3)
- **Sample question buttons**: Quick-start questions in empty state to help users get started immediately
- **Interactive source pills**: Document sources displayed as clickable badge frames with document icons and truncated filenames (Task 4.2)
- **Inline snippet cards**: Clicking a source pill expands an inline card showing the relevant text snippet from the document (Task 4.2)
- **CTkTooltip class**: Non-blocking hover tooltips using CTkToplevel with 500ms delay (Task 4.3)
- **Settings field hints**: Descriptive tooltip text for all RAG configuration fields including chunk_size, n_results, max_tokens, temperature, hybrid_search, reranking, retrieval_window, initial_top_k, rerank_top_k, context_truncation, chunk_overlap, min_similarity, and db_path (Task 4.3)
- **Database settings section**: New section in Settings dialog with database path entry and Browse button (Task 4.1)
- **Additional RAG configuration fields**:
  - `rag_embedding_model`: Read-only display of current embedding model
  - `rag_reranker_model`: Read-only display of current reranker model
  - `rag_chunk_overlap`: Configurable chunk overlap (0-512 words)
  - `rag_min_similarity`: Minimum similarity threshold (0.0-1.0)
  - `rag_context_truncation`: Maximum context length (256-32768 characters)
  - `rag_db_path`: Configurable vector database path (Task 4.1)
- **Settings placeholder hints**: Model path, chunk_size, n_results, max_tokens, temperature, retrieval_window, initial_top_k, and rerank_top_k entries now show placeholder text to guide users (Task 5.2)

### Changed
- **Cancel button behavior**: Now appears during all background operations (engine init, ingestion, querying) and disappears when operation completes or is cancelled
- **Escape key handler**: Delegates to `_cancel_operation()` when an operation is active, providing consistent cancellation behavior
- **Button border width**: All buttons created via `_make_button()` now consistently use `border_width=1` (standardized from Task 5.1)

### Fixed
- **Non-streaming chat_complete return**: Fixed missing `return cleaned` in GGUFBackend.chat_complete() non-streaming branch that caused LLM responses to be discarded
- **QueryTransformer race condition**: Added `_query_transformer_failed` check inside `_init_lock` double-check to prevent retry storms after failure
- **Duplicate reranking block**: Removed accidental duplicate `if reranked is not None` block from merge artifact in RAGEngine.query()
- **QueryCancelled exception**: Introduced dedicated `QueryCancelled` exception class replacing fragile `"cancelled" in str(e)` string matching
- **Security CI false positives**: Created `.safety-policy.yml` and tightened dependency minimum versions to resolve safety scan range-based false positives
- **Text overflow**: Long chat messages no longer overflow the chat area due to dynamic wraplength calculation
- **Empty chat confusion**: Users now see clear guidance and sample questions when no documents are loaded

## [2.0.0] - 2026-04-14

### Changed
- **Model upgrade**: Replaced phi3-mini-int4 with Gemma 4 E2B (Q5_K_M GGUF, 3.13 GB)
- **Single backend**: Removed OpenVINO, Ollama, and OpenAI-compatible API backends; GGUF (llama-cpp-python) is now the only backend
- **Offline hardened**: Eliminated all network access — no HuggingFace downloads, no API calls, no telemetry
- **Security**: Added non-HTTP scheme rejection, 0.0.0.0 binding rejection, null-byte injection prevention, path traversal protection
- **UI/UX**: Segoe UI font, 36px button height, accessibility labels, keyboard shortcuts (Ctrl+O, Ctrl+Enter, Escape), progress animation
- **Error handling**: Structured logging (replaced print()), TimeoutError classification, SettingsProxy AttributeError wrapping
- **Resilience**: Lazy loading for embedding model, BM25, and SentenceTransformer; try/except wrappers on all I/O
- **Build system**: Updated PyInstaller spec, removed Ollama env vars from build scripts
- **Dead code cleanup**: Removed unused validate_numeric(), validate_device(), legacy model fallbacks, deprecated import aliases

### Added
- **Keyboard shortcuts**: Enter to submit questions, Escape to clear input/cancel operations, Ctrl+L for clear chat, Ctrl+, for settings
- **Inline typing indicator**: "Thinking..." animation in chat area during processing (replaces status bar overwrite)
- **Clear chat confirmation**: Two-click confirm pattern with 3-second timeout to prevent accidental deletion
- **Settings switch labels**: CTkSwitch widgets with descriptive text ("Enable Hybrid Search", "Enable Reranking")

### Removed
- OpenVINOLLM backend and OpenVINO dependencies
- OllamaLLM backend and Ollama configuration
- OpenAICompatibleLLM backend and API configuration
- Dead CLI arguments (--model-path, --ollama-url, --api-url, etc.)
- Legacy model filename fallbacks (phi3-mini-int4.gguf, phi3.5-mini-instruct-int4-cw-ov)

## [1.2.1] - 2026-04-12

### Changes

#### SettingsDialog Simplification (Task 3.2)
- **app_gui.py**: Removed backend priority label showing "GGUF → Ollama → OpenAI-Compatible" order
- **app_gui.py**: Removed all Ollama-related widgets (URL entry, Model entry, Test button)
- **app_gui.py**: Removed all API-related widgets (URL entry, Model entry, Test button)
- **app_gui.py**: Removed `_test_ollama()` method
- **app_gui.py**: Removed `_test_api()` method
- **app_gui.py**: Updated `_populate_fields()` to remove ollama_url, ollama_model, api_url field insertions
- **app_gui.py**: Updated `_save()` to remove ollama_url, ollama_model, api_url from saved settings
- **app_gui.py**: Updated `_load_settings()` to remove ollama_url, ollama_model, api_url from default settings
- **app_gui.py**: Replaced bundled_models list (with 3 legacy models) with single Gemma 4 model

### Migration Notes
Settings dialog now only supports:
- GGUF Model Path (with Browse button)
- RAG Settings (chunk_size, n_results, max_tokens, temperature)
- Advanced RAG Settings (hybrid_search, retrieval_window, reranking)

Users who previously used Ollama or OpenAI-compatible API backends must:
1. Obtain a GGUF model file (.gguf format)
2. Configure the GGUF Model Path in Settings

For environment variable configuration (advanced users):
- Ollama: Set `RAG_OLLAMA_URL` and `RAG_OLLAMA_MODEL` in environment
- API: Set `RAG_API_URL` and `RAG_API_MODEL` in environment

## [1.2.0] - 2026-04-12

### Summary
UX Phase 1-5: Fixed critical backend fallback bug, improved API types, error messages, and Settings UI.

### Phase 1 — Chat Fallback Fix (D1)
- **llm_interface.py**: `answer_question()` now iterates all backends explicitly (GGUF tries chat_complete then generate; non-GGUF uses generate). Previously only tried backends[0].

### Phase 2 — API Typed Models (A1-A5)
- **api_server.py**: Added `LoginRequest` Pydantic model for `/auth/token`
- **api_server.py**: Added `DocumentsResponse`/`DocumentInfo` using `engine.get_all_documents()` for `/documents`
- **api_server.py**: Root `GET /` now returns `version`, `docs`, `auth_status`
- **api_server.py**: Auth-disabled at `/auth/token` now returns HTTP 503 (was 400)

### Phase 3 — API Exception Handlers (A6-A7)
- **api_server.py**: Added `RequestValidationError` custom handler returning structured `{"detail", "errors"}`
- **api_server.py**: Added global catch-all `Exception` handler with correlation ID

### Phase 4 — Error UX (B1-B2)
- **app_gui.py**: Added `_classify_error()` helper — connection/timeout/token-limit errors now show actionable messages instead of raw exceptions
- **llm_interface.py**: OpenAI-compatible URLError now appends "Is the server running?"

### Phase 5 — Settings UI (C1-C3)
- **app_gui.py**: Added backend priority hint label ("GGUF → Ollama → OpenAI-Compatible")
- **app_gui.py**: Added "Test" buttons for Ollama URL and API URL
- **app_gui.py**: Status bar now shows `Ready (Backend / model-name)` instead of just backend name

## [1.1.2] - 2026-04-12

### Summary
Fixed all failing regression and unit tests; improved RAG pipeline quality.

### Test Fixes
- **test_defect_001_gui_gguf_wiring**: Fixed sys.modules mock pollution — use rag_engine.RAGEngine direct replacement instead of patch() decorator
- **test_defect_002_api_gguf_env**: Fixed validate_model_path mock side_effect (was returning lambda instead of calling it)
- **test_defect_003_adversarial**: Added control char detection, fixed userinfo regex, updated error messages, added loopback keyword to match pattern
- **test_api.py**: Fixed StatsResponse documents field, mocked DNS resolution, fixed error messages
- **test_llm_interface.py**: Fixed OLLAMA connection error mock with side_effect
- **test_phase1_adversarial.py**: Updated error message matches for URL validation changes
- **test_phase1_fixes.py**: Added socket.getaddrinfo mock for DNS resolution

### RAG Pipeline Quality
- Added CrossEncoder reranking with TinyBERT (ms-marco-TinyBERT-L-2, ~85MB) — enabled by default
> Correction + history (2026-09, #89): this entry shipped as described — the April 2026 config defaulted reranking on with TinyBERT — and was later superseded: `config.py` moved to `cross-encoder/ms-marco-MiniLM-L6-v2` with reranking disabled (`config.py:66-72`), and every shipped surface now uses `cross-encoder/ettin-reranker-32m-v1` (ADR-0001).
- Sentence-boundary truncation (no more mid-sentence cuts)
- 3-pattern follow-up query detection (anaphora, short non-WH, continuation keywords)
- Expanded conversation history (2 turns, 4 messages)
- Strengthened system prompt (5 rules)

### Security Hardening
- Control character detection in validate_url (\x00-\x08, \x0a-\x0d, \x0e-\x1f)
- Userinfo detection regex (urlparse only catches non-empty usernames)
- Proper ValueError on unresolvable hostnames (not silent return)
- Centralized security.py module with validate_device()

### API Improvements
- StatsResponse now returns documents field
- validate_device() for device string command injection protection
- Centralized config.py with Pydantic validation

## [1.1.1] - 2026-04-12

### Summary
Pipeline optimization: wired three dead features, fixed page citation, improved answer quality.

### Phase 1 — Dead Feature Activation

#### Reranker Wiring
- **Wired CrossEncoderReranker** into `RAGEngine.query()` — was fully implemented but never connected
- **Switched to TinyBERT** (`ms-marco-TinyBERT-L-2`, ~85MB) from MiniLM (~500MB) — safe for 8GB RAM minimum spec
> Correction + history (2026-09, #89): the shipped reranker on every surface is now `cross-encoder/ettin-reranker-32m-v1` (ADR-0001); this MiniLM→TinyBERT swap records the April 2026 state and was later superseded.
- Reranking now **enabled by default** (`reranking_enabled=True`)
- Lazy initialization — model loads on first query, not at startup

#### Retrieval Window
- **Wired `retrieval_window`** from config through to `vector_store.get_context()`
- Neighbor expansion (`_expand_chunks_with_neighbors`) was already implemented — was never called
- Default window of 1 now works: retrieved chunks are expanded ±1 neighbor from the same source document

#### Query Transformation
- Kept disabled (step-back LLM call adds 2-5s latency on CPU — unacceptable for minimum spec)
- Keyword-only extraction available when enabled

### Phase 2 — Ingestion Quality

#### Page Number Assignment
- **`_find_page()` helper** added to `chunk_text()` — maps chunk text to PDF page via longest-prefix matching against `para_page_map`
- All three `DocumentChunk` creation sites now set `page=_find_page(chunk_text)`
- PDF pages now carry through to metadata — enables page-level citations
- Fixed `_split_sentences()` Python 3.13 compatibility: replaced invalid `r'\1\x00'` replacement string with callback function

### Phase 3 — QA Output Quality

#### Sentence-Boundary Truncation
- **`_truncate_at_sentence()`** helper replaces raw char-level truncation
- Scans backward from cutoff for last complete sentence (`.` `!` `?` followed by space/newline)
- Fallback to word boundary — no more mid-sentence cuts sent to the LLM

#### System Prompt
- Strengthened with 5 rules: no speculation, full context inclusion, conflict handling (all perspectives), inline citations `[filename.pdf]`, bullet points for multi-step answers

#### Follow-Up Detection
- Replaced brittle keyword+length check with 3-pattern detection:
  - Pronoun/anaphora (`it`, `this`, `that`, `these`, `those`)
  - Short non-WH questions (≤4 words not starting with what/who/when/where/which/how/why)
  - Continuation keywords (`more`, `elaborate`, `compare`, `vs`, etc.)

#### Conversation History
- Expanded from 1 turn to 2 turns (last 2 user + 2 assistant messages)
- Increased char limit to 250 (display at 100 chars per line)

### Documentation Updates
- ARCHITECTURE.md: Updated reranking defaults (True / TinyBERT), added retrieval_window, fixed reranking code example
- CONFIGURATION.md: Updated `RAG_RERANKING_ENABLED` default to `True`, `RAG_RERANKER_MODEL` to TinyBERT
- README.md: Updated reranker description (TinyBERT, default ON), clarified step-back is not wired
> Correction + history (2026-09, #89): the doc updates this entry describes did land (CONFIGURATION, USAGE and ARCHITECTURE carried the TinyBERT defaults until #89 replaced them; README had already dropped the token before #89); what never landed was any shipped surface using the TinyBERT default — the corrections and the ARCHITECTURE rewrite are #89's.
- USAGE.md: Updated reranking default to ON

## [1.1.0] - 2026-04-09

### Summary
Comprehensive QA remediation addressing 79 findings (6 CRITICAL, 32 HIGH, 33 MEDIUM, 8 LOW) across security, reliability, test quality, documentation, and code quality.

### P0 Critical Fixes — Security & Reliability

#### Security
- **Consolidated SSRF protection** — Created shared `security.py` module with context-aware `validate_url(allow_local=False/True)`
- **Added API authentication** — Implemented FastAPI OAuth2PasswordBearer with JWT + API-Key fallback, controlled by `ENABLE_AUTH` env var (default: False)
- **Removed hardcoded credentials** — Cleaned up placeholder values in build scripts

#### Reliability
- **Fixed Python 3.10/3.11 compatibility** — Replaced `Path.walk()` with `os.walk()` in bundle_embedding_model.py
- **Added chunk_overlap validation** — Prevent infinite loops with chunk_overlap=0
- **Fixed document processor validation** — Added proper error handling for invalid inputs

### P1 High Priority — Configuration & Infrastructure

#### Configuration Management
- **Created centralized config system** — Implemented Pydantic BaseSettings in `config.py` with strict validation
- **Added environment variable validation** — RAG_MIN_SIMILARITY, RAG_CHUNK_SIZE, RAG_MAX_TOKENS, etc.
- **Fixed version bump script** — Added path validation and regex fixes

#### Build & CI/CD
- **Fixed model name consistency** — Standardized on Qwen3-1.7B across all documentation
- **Updated GitHub Actions** — Removed deprecated versions (v3→v4), fixed Windows-specific paths
- **Fixed subprocess handling** — Added capture_output and check parameters

### P2 Medium Priority — API Contract & Documentation

#### API Improvements
- **Fixed /search endpoint documentation** — Aligned USAGE.md with actual response format
- **Added CORS configuration** — Restricted to localhost in development
- **Fixed /stats information leakage** — Removed internal path exposure
- **Consolidated URL validation** — Single source of truth in security.py

#### Documentation
- **Fixed PyInstaller support claim** — Updated docstrings to reflect actual implementation
- **Fixed OpenVINO references** — Updated to GGUF terminology
- **Added explicit CHANGE_ME placeholders** — Inno Setup script now shows required customization points
- **Qualified performance claims** — Added measurement conditions to token/sec specifications
- **Made context_truncation configurable** — Added RAG_CONTEXT_TRUNCATION environment variable

### P2 Medium Priority — Validation & Ranges

#### GUI Improvements
- **Added shared constants** — MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, DEFAULT_CHUNK_SIZE in config.py
- **Added max_tokens constants** — MIN_MAX_TOKENS, MAX_MAX_TOKENS, DEFAULT_MAX_TOKENS
- **Fixed AFOMIS branding** — Updated to Document Q&A Assistant consistently
- **Synchronized version numbers** — All files now show 1.1.0

### P2 Medium Priority — Code Quality

#### Code Cleanup
- **Fixed unbound variable documentation** — Documented false positive in verify_remediation.py
- **Fixed duplicate thread start** — Removed duplicate `after()` call in app_gui.py
- **Added path validation** — version_bump.py now checks file existence
- **Fixed subprocess.run** — Added capture_output and check parameters
- **Fixed path comparison** — Using Path.is_relative_to() instead of substring matching
- **Consolidated lazy imports** — Created cached helper function in engine_factory.py
- **Added LOCALAPPDATA caching** — Module-level cache for user data directory
- **Fixed log level** — Changed WARN to WARNING (standard Python logging)
- **Documented magic numbers** — Added inline comments for token/temperature values
- **Improved RRF docstring** — Added formula explanation and example
- **Fixed file encoding** — Added explicit encoding='utf-8' to write_text
- **Made STOP_WORDS constant** — Module-level constant instead of inline recreation
- **Added error recovery** — User-friendly messages for RAGEngine initialization failures
- **Added file size limits** — RAG_MAX_FILE_SIZE env var (default 100MB) for directory ingestion

### P2 Low Priority — Cleanup

#### Final Polish
- **Removed dead imports** — Cleaned up unused create_engine import
- **Fixed BM25 deletion** — Using exact match instead of startswith
- **Fixed exception logging** — Added exception details to all logger.error() calls
- **Cleaned up GitHub workflows** — Removed redundant token passing, fixed cross-platform issues
- **Fixed docstring escaping** — Escaped percent signs in app_paths.py

### Test Improvements

#### Test Quality
- **Created integration tests** — Real RAG pipeline tests in tests/integration/
- **Added GGUF wiring tests** — Verify path propagation from env to engine
- **Fixed mocked tests** — Proper assertions instead of dummy True assertions
- **Added adversarial tests** — SSRF, path traversal, and injection attempt coverage
- **Fixed Pydantic v2 compatibility** — Updated .dict() to .model_dump() where needed

### Migration Guide

#### Authentication (New in 1.1.0)
To enable API authentication:
1. Set `ENABLE_AUTH=true` in your environment
2. Configure `API_KEY` for simple authentication
3. Or use JWT tokens for programmatic access
4. See USAGE.md for detailed setup instructions

#### Environment Variables
New optional environment variables:
- `RAG_MAX_FILE_SIZE` — Maximum file size for directory ingestion (default: 100MB)
- `RAG_CONTEXT_TRUNCATION` — Max context length in characters (default: 6000)
- `ENABLE_AUTH` — Enable API authentication (default: false)
- `API_KEY` — API key for authentication when ENABLE_AUTH=true

### Statistics
- **Total Findings Addressed**: 79
- **Files Modified**: 40+
- **Tests Added**: 50+
- **Test Pass Rate**: 88% (658/745)

### Known Issues
- Integration tests require actual GGUF model files to pass
- Some edge case URL validation tests need refinement

---

## [1.0.0] - 2026-02-28

### Initial Release
- Document Q&A Assistant with RAG pipeline
- Support for GGUF, Ollama, and API LLM backends
- Web API and GUI interfaces
- Document ingestion and search
