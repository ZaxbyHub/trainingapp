import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Root is pinned to the packtool package directory so the config works both
// from inside packtool (`npm test`) and from the repo root (acceptance driver).
const root = fileURLToPath(new URL('.', import.meta.url));

// The acceptance driver runs ONE AC's test file per invocation by setting
// PACKTOOL_AC (e.g. "ac8"). Without the variable, all tests run.
// Both suites share the ac1..ac8 numbering (D1 extract + D3 build-storyline),
// so a selector runs every file that exists for that AC — never silently
// only the D1 file (PR-review finding: PACKTOOL_AC=ac2 used to skip
// build-storyline.ac2 entirely).
const ac = process.env.PACKTOOL_AC ?? '';
if (ac !== '' && !/^ac[1-8]$/.test(ac)) {
  throw new Error(`invalid PACKTOOL_AC "${ac}" (expected ac1..ac8 or unset)`);
}
const include = ac === ''
  ? ['storyline/__tests__/**/*.test.ts', 'docs/__tests__/**/*.test.ts']
  : [
      `storyline/__tests__/extract.${ac}.test.ts`,
      `storyline/__tests__/build-storyline.${ac}.test.ts`,
    ];

export default defineConfig({
  root,
  test: {
    environment: 'node',
    include,
    // SheetJS ESM file I/O needs XLSX.set_fs(fs) (issue #276; see the file).
    setupFiles: ['./vitest.setup.ts'],
    // Suite-wide deadline ceiling, matching web_ui (30000) and desktop (30_000).
    // This config previously set NO testTimeout, so every spec without an
    // explicit per-test budget ran at vitest's 5000ms default - the only
    // package of the three that did. The specs that do real store work
    // (openStoreWithSchema + installPackRows against a temp SQLite file)
    // exceed 5000ms on a loaded Windows runner while passing in ~400ms
    // locally: `storyline/__tests__/links-verify-integrity.test.ts`
    // ("writePackIndex carries links; installPackRows copies them into a
    // store") timed out at 5000ms in four separate CI runs across the
    // 2026-11-29 Dependabot wave, on three different PR heads plus a
    // post-merge master push, and
    // `docs/__tests__/index-writer-normalization.test.ts` ("compose
    // normalizes mirror rows copied from a pre-normalization pack") timed
    // out the same way. Both suites are untouched by any dependency bump -
    // the ceiling is what they depend on when the machine is loaded, which
    // is the same finding the desktop config recorded when its own 5000ms
    // default was rejected by CI. Per-test budgets already declared in
    // these specs (20000 / 30000) are unaffected: they override this
    // default, and they remain the tighter bound.
    testTimeout: 30_000,
  },
});
