# Contributing to TrainingApp (trainingapp)

How to file issues for verifiable work in this hybrid Python/Node/Electron repository.

<!-- CANONICAL-VERSION: ZaxbyHub/opencode-swarm@78a4c546bb (PR #3185, follow-up section from PRs #3371 and #3377). Verbatim-copy core; repo notes are repo-specific. Update by re-copying from the canonical and bumping this stamp. -->
<!-- ZAXBYGRAPH-TRIAGE-SOURCE: ZaxbyHub/opencode-swarm@1d65aee0de6ec2bfa903bd3a68aada43032d32d2. The shared triage section and shared-PR wording are copied from this source. -->


The issue-format contract below is the canonical version (see the stamp). The "Repo notes" section at the end is specific to this repository.

## Filing issues — issues are executable contracts

Issues in this repository are not prose requests: they are **executable contracts**. A well-formed issue can be frozen into acceptance checks, proven RED at the base commit, and proven GREEN at the head of its PR, with independent reviewer and critic gates in between. Every criterion that can be executable must be bound to a check — a criterion with a fake or missing binding is miswritten. Criteria that genuinely cannot be executable take the NON-EXECUTABLE path below instead. This section defines the contract; the tracer workflow consumes this shape. Existing issues filed before this contract are grandfathered; it governs new issues.

**Where this sits in the field.** The acceptance-criteria grammar below is [EARS](https://alistairmavin.com/ears/) (Easy Approach to Requirements Syntax — Mavin/Rolls-Royce, 2009; used across aerospace and heavyweight systems engineering). The overall shape — specification before plan, plan before tasks, human gates around implementation — is the same family as [GitHub Spec Kit](https://github.com/github/spec-kit)'s constitution → specify → plan → tasks → implement → converge. Our differentiator: the specification lives in the tracker (the issue itself), and acceptance is **proven executably** (frozen checks run RED at base, GREEN at head) rather than by implementation review alone. The one-AC-one-check rule is classical requirements traceability: every requirement gets exactly one chosen verification method.

### Two issue types

1. **Standalone issues** (feature, bug, investigation): the required core below, no title convention beyond a clear outcome-oriented statement.
2. **Workstream program issues**: when a program spans multiple PRs, give each issue one accountable PR slot and use the title ``[Workstream <letter>] PR <n> of <m>: <outcome statement>`` — workstreams are parallel-capable tracks, PRs within a workstream are sequential, and related issues may share a reviewable PR when the maintainer authorizes it. Each body carries a `## Sequence` section naming the full chain (`#A -> #B -> ...`) and its depends-on/blocks relationships. The umbrella tracker/epic issue (workstream table, closure ledger, maintainer-gated items, checklist) is repo-specific; see the repo notes at the end of this file.

### Issue triage with ZaxbyGraph

Include the affected area, observed impact, target branch, and any real prerequisites in the issue body. Link related issues, findings, and pull requests. Issue authors can leave the tagging to their authorized coding harness.

Before selecting work, refresh the existing ZaxbyGraph cache incrementally. Use the repository's configured queue query when it has one. Otherwise use `zaxbygraph triage` with the repository's open issues and PRs. Check the live issue comments for active claims and inspect open PRs for overlaps. Prioritize demonstrated impact and work that unblocks other issues. If a required tool fails or returns inconsistent results, report the failure and pause the affected workflow.

Apply the label families the repository already uses. Record the issue type, severity for impact, scheduling priority, relevant areas and platforms, and target branch or workstream where applicable. Keep one severity and one priority when those label families exist. Record unavailable label metadata in the issue body or claim comment. Where a managed queue is configured, give each lead one active stage. Keep leads with unresolved decisions, missing acceptance evidence, or open prerequisites held. Related issues and duplicates should not compete for dispatch.

Use native GitHub **Blocked by** links for genuine prerequisites and explain why each must land first. If a prerequisite closes without delivery, keep its successors held until the dependency is replaced or shown to be unnecessary. After changing dispatch labels or blockers, refresh the same graph and verify the updated issue. If the repository has a managed queue, also verify that the issue appears at the expected stage or is excluded while held.

Recheck live comments and assignees immediately before claiming. Claim each issue you take on by posting a comment with the harness session ID and intended scope. Skip issues another session already owns. When the maintainer authorizes a shared PR, claim each included issue and keep separate acceptance evidence for each. Share a PR only when the combined change is reviewable.

### Body anatomy (required core)

Every verifiable issue has, in this order:

1. **Provenance preamble** (italic, first line): where the issue was generated from (audit run, session, plan), the exact commit every claim was re-checked against (full SHA), the one-issue-one-PR statement, and a disclaimer for any referenced local artifacts that are not in this repository.
2. `## Summary` — what will be true after this PR that is not true today. Outcome-framed, not task-framed.
3. `## Problem (claims to verify)` or `## Current state (evidence)` — numbered claims, each carrying:
   - a file:line reference, as a permalink anchored to the full SHA named in the preamble;
   - a code excerpt for load-bearing lines (the lines a fix will touch or a check will read);
   - an **epistemic label** — `VERIFIED` (re-checked at the anchor commit; say how) or `INFERENCE` (motivating but unproven) — so the implementer knows which premises still need proving;
   - a **prior-art reconciliation** note when a claim overlaps existing implementations (name them and state which one this PR extends rather than duplicates);
   - corrections discovered during review are **preserved inline** (`CORRECTED during review: ...`), never silently rewritten — the issue is a living record of what was claimed and what was verified.
4. `## Scope` — `In:` and `Out:` (out-of-scope items reference their owning issue when they have one).
5. `## Acceptance criteria` — the contract (next subsection). Non-negotiable.
6. `## Sequence` — programs only (above).

### The acceptance-criteria contract

Each criterion is a checkbox line in **EARS grammar**:

```
- [ ] ACn: WHEN <trigger>, THE SYSTEM SHALL <observable response>
```

- Sequential from `AC1`, nothing between the id and the colon, each AC appears exactly once. One AC binds to exactly **one** frozen check — never share a check across ACs.
- EARS patterns, in order of preference for this repo: **event-driven** (`WHEN <trigger>, THE SYSTEM SHALL <response>` — the default), **ubiquitous** (`THE SYSTEM SHALL <response>` — always-true properties; the natural shape for PRESERVING criteria), **unwanted-behavior** (`IF <undesired trigger>, THEN THE SYSTEM SHALL <response>` — error paths), **state-driven** (`WHILE <state>, THE SYSTEM SHALL <response>`), **optional-feature** (`WHERE <feature>, THE SYSTEM SHALL <response>`).
- The response must be **observable** — a test can assert it. "The system shall be more robust" is not a response.

Each AC carries exactly five sub-bullets:

```
- [ ] AC1: WHEN <trigger>, THE SYSTEM SHALL <observable response>.
  - class: DISCRIMINATING | NEW-SURFACE | PRESERVING
  - argv: <one runnable command from the repository root — the frozen check driver>
  - expect: <the signature the BASE leg shows before the fix>
  - files: <files the check reads or creates>
  - why: <why this is red at base — or green at both ends for PRESERVING>
```

| class | meaning | base leg | head leg |
|---|---|---|---|
| `DISCRIMINATING` | the defect exists today | **RED** (the failure signature) | GREEN |
| `NEW-SURFACE` | the fix creates a surface that cannot exist at base (new spec, new tool) | deterministic **absence** signature — the runner's literal no-matches output (e.g. vitest's `No test files found`, bun's `The following filters did not match any test files:`) | GREEN |
| `PRESERVING` | a regression floor | GREEN | GREEN |

Honest-class rules:

- Do not label an AC `DISCRIMINATING` unless it is genuinely red at the anchor commit — run the check mentally (or for real) against base before claiming it.
- A `NEW-SURFACE` AC must fail at base with a **deterministic** absence signature, never an environmental error (missing runtime, network). If the driver cannot exist at base, the driver itself prints a sentinel line and exits nonzero.
- `PRESERVING` criteria are regression floors: they must be green at base and stay green at head. A PRESERVING check that regresses at head is a fix bug, not a check bug.
- **No vacuous checks.** An AC shaped "do X and observe failure" that cannot fail on the primary dev/test runtime is a false contract — route the probe through a context where it can genuinely fail, or reshape the AC.

**NON-EXECUTABLE criteria.** Some criteria have no meaningful executable check — docs-only changes, host-only behavior (GUI/TUI surfaces a check cannot drive), maintainer product decisions, unavailable external services. For those, write `class: NON-EXECUTABLE(<reason>)` with the closed reason enum `DOCS_ONLY | HOST_ONLY | PRODUCT_DECISION | EXTERNAL_SERVICE_UNAVAILABLE`, replace `argv`/`expect` with **named substitute evidence** (a review artifact, a decision recorded on the issue, a captured external state), and get plan-critic approval for the substitution — never force an artificial executable check; that is the vacuous shape the rule above forbids.
- `argv` is one command, runnable from the repository root, POSIX-safe, deterministic (use the repo's test-runner flags for hermetic runs — see repo notes). `expect` describes what the **base** leg shows; the head leg's pass condition lives in the check's own exit logic.

### Evidence rules

- Every claim is anchored: permalinks embed the full SHA; before filing, re-verify each claim at that commit and say so in the preamble.
- Quotes and excerpts must exist verbatim in the cited file at the cited lines — grep each one before filing (a fabricated quote propagates into every downstream ledger).
- When line numbers matter, confirm the cited file is unchanged between the anchor commit and filing (or re-anchor).
- Label every non-trivial claim `VERIFIED` or `INFERENCE`.

### Extended-section menu (recommended for design-heavy and program issues)

The core is the required minimum. For issues whose fix has real design surface, add any of these (they **inform**, the ACs **bind** — if a Design section and an AC disagree, the AC wins and the Design section gets corrected):

`## Why (evidence)` · `## Current behaviour` · `## Dependencies` (`Depends on:` / `Gated on:` / `Blocks:`) · `## Design` (numbered, with exact signatures) · `## Files to change` · `## Tests` (named spec files) · `## Fixtures to add` · `## Local verification recipe` (commands) · `## Release rules` · `## Definition of done`

### Filing checklist (self-review before Create)

- [ ] Preamble names the source, the anchor SHA, and re-verification
- [ ] Every claim has a full-SHA permalink; every quote greps clean at that SHA; VERIFIED/INFERENCE labeled
- [ ] Scope has both In and Out
- [ ] ACs sequential, each exactly five sub-bullets, one-AC-one-check
- [ ] Classes honest (DISCRIMINATING genuinely red at base; NEW-SURFACE deterministic absence; PRESERVING green-both-ends)
- [ ] No vacuous checks; argv runnable from repo root; expect describes the base leg
- [ ] Program issues: title `[Workstream <letter>] PR n of m`, Sequence section, and one accountable PR slot per issue
- [ ] Any NON-EXECUTABLE criterion carries a closed-enum reason and named substitute evidence (not a forced check)
- [ ] Follow-up issues: passed the necessity gate below, collated into at most two issues per source PR (more needs the maintainer's go-ahead, Priority items excepted), titled `Follow-up from PR #N: <theme>`

### Filing follow-up issues

This section covers work found during a PR review or a PR-feedback round that the PR does not fix. Agents and contributors handle it the same way. Issue-tracer closeouts keep their own full-resolution contract (the issue-tracer skill's `references/full-resolution-contract.md`): a separable concern there is fixed or filed with the user's acknowledgment, and this section does not waive any of its clauses. Collation and the title convention below still apply to issues filed from a trace. Anything the PR introduced is fixed in the PR, not routed here; a small pre-existing item inside the PR's files and scope is fixed only with the maintainer's go-ahead. Nothing is silently dropped. Equally, not every leftover becomes an issue: most review findings are never acted on, and filing all of them turns review noise into backlog noise.

**1. Give every unfixed item exactly one disposition.**

| Disposition | When |
|---|---|
| `ABSORB` | An open issue already covers it. Comment on that issue with the new evidence instead of opening a new one. |
| `FILE` | It passes the necessity gate (step 2) and is Priority, or the maintainer approved it. |
| `RECORD` | It fails gate 1 or gate 2, or the maintainer declined it. Add a row to the PR body's "Considered, not filed" table (inside `## Summary`) with: the item, the reason, which gate test failed, and a re-evaluation trigger. This is a complete closure. |
| `ASK` | It needs a product or maintainer decision, it fails only gate 3, or it is an Improvement item awaiting approval. Ask before filing anything; a decline makes it `RECORD` (quote it); an approval makes a gate-3 or Improvement item `FILE`, lands a gate-4 fix in the PR, and sends an unverified item back to investigation. |

`ASK` takes precedence over fixing in the PR when the fix itself needs a product or compatibility decision. `ABSORB` takes precedence over `RECORD` when an open issue already covers the item.

**2. Apply the necessity gate.** `FILE` only when all four hold, or when the maintainer approves an `ASK` proposal. Failing gate 1 or 2 is `RECORD`, except that an unverified item claiming a wedge, fail-open gate, security, or data-loss consequence is `ASK`. Failing only gate 3 makes the item an Improvement proposal (`ASK`). Failing gate 4 means `ABSORB` (already tracked) or `ASK` to fix it in the PR (fixable here), never `RECORD` without the maintainer's decline. A wedge, fail-open gate, security, or data-loss consequence satisfies gate 3.

1. **Verified.** An executed probe or an exact `path:line` source trace proves it on the current head. An `INFERENCE` is never filed.
2. **Consequential.** There is a concrete, reachable trigger with a correctness, safety or security, data-loss, or workflow-blocking consequence. Coverage gaps, docs, wording, and "could harden" items fail unless they hide a real defect.
3. **Material.** It is on a hot path, invalidates a gate or contract, or blocks planned work.
4. **Untracked and not fixable here.** No open issue covers it, and it cannot be fixed in the PR without leaving the PR's files or scope.

**3. Collate the survivors.**

- All `FILE` items from one PR go into one issue titled `Follow-up from PR #<N>: <theme>`, in the executable-contract format above, with at least one acceptance criterion per item, each bound to its own check.
- Split into a second issue only when the items genuinely need separate PRs. A HIGH-severity item (fail-open gate, security, data loss) may stand alone.
- More than two follow-up issues from one PR needs the maintainer's go-ahead before filing (Priority items excepted). A standalone HIGH item counts toward the two. Priority items over the budget are still filed, and the overflow is reported.

**4. Respect the two tiers.**

- **Priority** items (a wedge, fail-open gate, security, or data loss) are filed after the closeout review, once the push is published.
- **Improvement** items that pass the gate are proposed as a list in the final response to the maintainer and filed only once the maintainer approves.
- Findings about how the review or feedback round was conducted, such as an incomplete ledger or a missed disposition, are `RECORD` unless they block a workflow. This never covers defects in any code, skill text, or gate, changed by the PR or not: PR-introduced ones are fixed in the PR, and a fail-open gate is Priority.

**5. Keep the record true.** A disposition is planned before the closeout review and executed after the push. The published record states it only after it is true on the live artifact: the issue is filed, the comment is posted, or the table row is in the PR body. The swarm-pr-feedback ledger form of this rule is the swarm-pr-feedback skill's `references/followup-dispositions.md`.

### Repo notes (trainingapp)

- **argv conventions for this repo**: python checks as `cd tests && python -m pytest <file> -q`; web_ui checks as `cd web_ui && npx vitest run <file>`; desktop checks as `npm --prefix desktop test`.
- **Contract triplication**: any issue that adds or changes a REST route touches the frozen three-way contract (contracts/api.openapi.yaml + desktop Node CONTRACT_ROUTES + FastAPI) and fans out to four CI workflows — such issues MUST say so in Scope and budget the parity work.
- **CI is path-scoped with fail-open buckets** — a new top-level tree runs everything on first touch.
- A `NEW-SURFACE` argv naming a spec absent at base fails with vitest's `No test files found` or pytest's file-not-found — write the real signature verbatim in `expect`.
- **Testers releases are full offline bundles, not notes or CI ZIPs** (maintainer rule 2026-11-27). Use the canonical recipe in [docs/releases/offline-bundle-contract.md](docs/releases/offline-bundle-contract.md): `node scripts/build-portable-release.mjs`, then `node scripts/check-portable-bundle.mjs <win-unpacked>` and upload every split part plus both checksum files and `README-portable.txt`. The `build.yml` ZIP and a notes-only release are not usable by testers; `tests/test_release_bundle_contract.py` guards the recipe/asset contract.

## Dependency currency policy

Enforced by the required `dependency-audit` context (`.github/workflows/security.yml`
→ `scripts/audit_gate.py` against `.github/audit-allowlist.json`) and the
`python-conformance` pip-audit step (`.github/workflows/conformance.yml`
→ `scripts/pip_audit_gate.py` against `.github/pip-audit-ignore.json` — on pull requests that job stays bucket-scoped to the conformance bucket, and it runs on EVERY push to `master` regardless of the diff (issue #319 AC3 — the advisory gate must never be skipped by a docs-only or web-only master push); the JavaScript graphs are covered on EVERY PR by the unfiltered `dependency-audit` context); the
guardrail files under `tests/` are rostered in the required `security` job's
`Audit guards` step (issue #277):

- **Supported Electron majors**: the desktop `electron` spec stays on the
  current supported major at or past its newest patch line (issue #276 moved
  the floor to 44.9.1); an Electron bump must keep `b2-security-config` and
  the desktop unit suite green and the packaged smoke's GPU-probe leg (step 8)
  reporting a real child report.
- **One-week patch-or-allowlist rule for HIGH advisories**: a new HIGH or
  CRITICAL advisory in any shipped JavaScript graph (web_ui, desktop,
  packtool) is cleared within one week by a non-major refresh, or carried by
  an `.github/audit-allowlist.json` entry naming the advisory id, package,
  owner, owner issue and an expiry of at most 90 days. Expired entries fail
  the required context; the expiry is what forces the upgrade decision.
- **One exact version per extractor twin**: `mammoth` and `pdfjs-dist` resolve
  to identical versions in all three lockfiles — a pack built by packtool and
  a desktop upload of the same file must extract the same text (ADR-0004
  chunk ids derive from it). `tests/test_extractor_twins.py` fails on drift.
- **SheetJS CDN check at release**: `xlsx` ships only as the committed
  `vendor/sheetjs/*.tgz` tarball (the npm registry has no fixed version);
  every release re-checks cdn.sheetjs.com for a newer 0.20.x and updates the
  tarball + lockfile integrity together (`tests/test_vendored_xlsx.py`). The
  Python manifest follows the same owned-expiring-ignore discipline for
  advisories whose fix the maintainer has not yet accepted.

### Triaging Dependabot update PRs

Standing policy, highest precedence first: T1 > T2 > T3 > PIN > T5 > T4. Every open
`app/dependabot` PR is triaged by the first class below that matches, and each disposition
names the contract it applies.

- **T1, extractor-twin break (`mammoth`, `pdfjs-dist`) → close.** A single-sided bump moves
  one package's copy of an extractor twin and breaks `tests/test_extractor_twins.py` (one
  exact version per twin across the three lockfiles, because ADR-0004 chunk ids derive from
  the extracted text). Close with a comment naming that contract. A paired bump of all three
  lockfiles in one maintainer PR is the way to upgrade a twin.
- **T2, Node runtime mismatch above the baseline (`@types/node`) → close.** A `@types/node`
  major beyond the maintainer-established baseline would type-check against APIs that are
  absent at runtime. `tests/test_runtime_pins.py` does not inspect `@types/node` today — this
  rule is policy, not an existing test. The baseline is @types/node 26 (desktop and packtool),
  established by maintainer merge on 2026-11-07 (PRs #302/#317): bumps to 26.x are compatible
  and bumps above it close, with a comment naming the Node-pin contract (`.nvmrc` 24 and
  `engines.node` <25 — the Node major the desktop's Electron line bundles).
- **T3, epic-#284 reserved majors (`@huggingface/transformers`, `vitest`, `sentence-transformers`) → stay open.** Label
  `epic-284-decision` and comment linking epic #284. Two of epic #284's ASK items own these
  families: **ASK 6 owns the two JavaScript advisory families** (`@huggingface/transformers`,
  `vitest`), and **ASK 5 owns the Python ML family** (`sentence-transformers`, the
  `requirements.txt` range). An agent never merges these; the maintainer decides, and closing
  the transformers PRs would re-open `.github/audit-allowlist.json` findings.
- **PIN, action bump without a pins.json entry → close.** A GitHub-Actions action bump whose
  new @sha is not recorded in `.github/workflows/pins.json` must add the pins.json entry in
  the same PR; otherwise close with a comment naming the pin-record contract
  (`.github/workflows/pins.json`, enforced by `acceptance-precision-contract.test.ts`).
  Adding the entry repairs the prerequisite; it is not itself merge authorization — merge
  authority comes from this policy's default disposition or from an explicit maintainer
  instruction (see Wave merges below).
- **T5, any other semver-major with no owning epic decision — electron, typescript,
  toolchain majors → stay open.** Class comment and label `deps:major-review`. No epic-#284
  decision owns these (ASK 6 covers the transformers and vitest families, ASK 5 the Python ML
  family). The maintainer decides each one.
- **T4, contract-compatible minor/patch/digest → stay open.** Class comment and stay open
  for normal review with the required checks; no agent merges or closes these, and the
  maintainer decides.

Recurrence: `.github/dependabot.yml` updates the three npm directories independently, so
Dependabot recreates single-sided twin bumps after every close. Close-with-comment each time
is the standing mechanism; an `ignore` rule cannot express "only if all three lockfiles move".

### Wave merges (explicit maintainer instruction only)

The triage defaults above govern agent behavior when no maintainer instruction is in force.
When the maintainer issues a single, batch-scoped instruction that explicitly directs
review-and-disposition of Dependabot PRs (verdicts of the form "good to merge / needs work /
can be closed"), the executing agent may merge the PRs that instruction covers under this
wave-mode exception, bounded by ALL of:

- **Class bounds**: T4 minor/patch/digest PRs only, plus PIN-class PRs whose pins.json
  prerequisite has been repaired in the same PR. The exception never covers T1, T2, T3 or
  T5 — those stay exactly as their classes dictate, wave or no wave.
- **Acceptance evidence**: each merge requires a head CI rollup that is non-empty, fully
  completed (zero pending), and failure-free; the agent verifies post-merge CI on master
  before recording the disposition. Post-merge green is the compensating control, never a
  substitute for the pre-merge rollup.
- **Authorization record**: the executing agent's wave ledger records the instruction's
  verbatim text and every merge's SHA + acceptance evidence. Satisfying the PIN
  prerequisite is a repair, not merge authorization; merge authority comes from the
  instruction alone.
- **Scope**: one instruction, one batch. The exception dies with the instruction; the next
  batch needs its own. Satisfying PIN by itself does not create merge authority, and a
  prior wave never carries forward as standing permission.

### Local quality harness

`node scripts/quality-harness.mjs` runs the repo's health gates in dependency
order (packtool build, the two web_ui typechecks, the contract battery, the
store-interop battery, the desktop suite, the web_ui suite) and emits a
per-gate verdict + duration JSON report with `--report <path>`. It fail-fasts
at the first red gate and names it in the report; `--list` prints the roster;
`--only`/`--fail-at` exist for scoped runs and testability. This is the LOCAL
twin of what CI's required checks already enforce — it adds no gates CI does
not run, and it is the expected pre-merge command for any local validation
claim.

## Trace evidence and acceptance-check conventions

Two conventions govern how this repository keeps issue-tracer evidence honest
(established by the `packaged-smoke-cdp` batch; issue #219 AC5 records them
in-repo so they are not tribal knowledge):

1. **`.agents/issue-traces/` evidence is local-only by convention.** Trace
   directories hold frozen check drivers, red-checkpoint manifests, anchor
   receipts, and replay logs. They are git-excluded (`.gitignore`) and are NOT
   reproducible from a clone. Issues and PR bodies that cite trace files carry
   a local-artifact disclaimer; anything a reviewer must be able to re-run or
   verify from the repo itself — acceptance specs, pin records, guard scripts —
   is committed to the repository, and the external anchor receipt is
   published in the issue/PR thread (outside the writable trace) precisely so
   the trace cannot self-attest.

2. **The packaged-smoke contract spec's extras-outside-frozen-set split is a
   deliberate design decision.** `desktop/src/__tests__/packaged-smoke-contract.test.ts`
   publishes `TEST_INVENTORY`, and its test names are a frozen contract: the
   acceptance battery's `-t` filters (the "closed set") select exactly one test
   each **within that spec file** — the battery's frozen checks invoke `-t`
   file-scoped, enforced by `acceptance-precision-contract.test.ts` `-t
   filter-uniqueness` — while the remaining tests are an explicit "declared
   extras" list (enforced by `-t inventory`). Suite-wide `-t` filters are
   substring matches and may also select the harness contract family (the
   frozen `harness-kill-guard` filter intentionally contains `kill-guard`);
   the closed-set guarantee is the file-scoped one. The rationale: the frozen
   battery must stay name-stable (its checks select tests by filter), yet
   precision probes that strengthen the same surface should not be blocked from
   landing — so they are declared, inventoried, and covered by the full suite
   instead of silently riding a filter or silently sitting outside every check.

3. **Trace check-wrapper hygiene is guarded by committed code, not folklore**
   (issue #183). Future traces' check wrappers run in disposable worktrees and
   must use the committed guard instead of re-deriving root/junction logic per
   trace: `scripts/trace-hygiene.mjs` exports
   `assertStubPlantAllowed({ repoRoot, packagePath })` (refuses — named
   `TRACE_HYGIENE_REFUSED_STUB_MAIN_CHECKOUT`, nonzero exit — planting any
   stub when the wrapper root resolves to the main checkout or anything inside
   it and the target package is absent; the realized 2026-10-13 incident
   replaced the main checkout's real `@playwright/test` through exactly this
   hole), and the journaled junction pair
   `createJunction(link, target, journal)` / `removeJournaledJunctions(journal)`
   (create records the intent before creation; removal unlinks links ONLY —
   never recurses a real tree — and verifies absence with lstat semantics,
   throwing `TRACE_HYGIENE_JUNCTION_LEFT` on any survivor). Run
   `node scripts/trace-hygiene.mjs selfcheck` after authoring wrappers; it
   drives the real main-checkout refusal and the full lifecycle end-to-end.
   The hazard census at guard-installation time: 133 local trace scripts
   create junctions, 97 remove them, 36 never do, 0 verify removal, and 2
   plant the `@playwright/test` stub behind an existence-only guard — all
   frozen by contract and counted here rather than amended; NEW wrappers use
   the guard.
