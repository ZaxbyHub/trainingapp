# Portable guest attempt contract

A portable archive is a candidate until a Windows guest run produces a validated `portable-attempt.json`. The receipt schema version is `1`; it binds the current 40-character Git head and joined archive SHA-256 to a clean Windows guest identity, observed Fast or Quality profile, both knowledge-pack identities and hashes, five passing wizard/first-use/returning step results, the installed path, and an independent broken-copy digest plus recorded startup rejection. `scripts/qualify-portable-guest.mjs` exports `validatePortableAttempt(record, { expectedDigest, expectedHead })` and supports a guest-only `--run` mode; incomplete or mismatched evidence is rejected with a tagged error.

Attempt classifications are `targeted-windows`, `full-windows`, `ci-only`, and `blocked`. A targeted or CI-only record cannot be used to imply a full supported Windows qualification. `blocked` records retain the failed prerequisites or remote admission outcome without a positive verdict.

## Promotion sequence

1. `scripts/build-portable-release.mjs` builds an offline archive into `desktop/desktop-release/staging/`, checks every joined archive part and checksum record, and marks it `CANDIDATE — NOT QUALIFIED`.
2. Rejoin and checksum the candidate in the Windows guest; run the documented qualification flow and retain `portable-attempt.json`.
3. Run the builder's `--emit-distribution` promotion-only mode. It rechecks the joined digest and both checksum files, validates the attempt against that digest and the current head, and moves the same archive bytes to the distribution directory.
4. Use `--allow-unqualified` only for staging a candidate; it cannot be combined with `--emit-distribution` and never promotes bytes.

The unsupported-checks lane is `desktop-build.yml / Electron shell (unsigned NSIS x64)`. It records CI build evidence, not a Windows guest qualification or distribution promotion.
