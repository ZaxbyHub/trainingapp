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
  ? [
      'storyline/__tests__/**/*.test.ts',
      'docs/__tests__/**/*.test.ts',
      'links/__tests__/**/*.test.ts',
      'build/__tests__/**/*.test.ts',
    ]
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
    // Suite-wide deadline ceiling, matching the per-test budget the
    // store-heavy packtool specs already use (60_000 - the dominant value
    // in this package) and the same reasoning the desktop config records:
    // "a local run at the 5s default was green. CI disagreed, and CI is
    // the authority ... the ceiling is what they depend on when the machine
    // is loaded."
    //
    // This config previously set NO testTimeout, so every spec without an
    // explicit per-test budget ran at vitest's 5000ms default - the only
    // package of the three that did. The specs that do real store work
    // (openStoreWithSchema + installPackRows against a temp SQLite file)
    // blow past 5000ms on a loaded Windows runner while passing in ~400ms
    // locally, and they blew past a 30000ms ceiling too: measured per-spec
    // elapsed on the CI runner reached 38580ms
    // (`storyline/__tests__/links-verify-integrity.test.ts`, "writePackIndex
    // carries links; installPackRows copies them into a store") and 38110ms
    // (`docs/__tests__/build-docs.test.ts`, "diff of identical packs reports
    // the zero summary") in the failing run, against 3044ms / 2605ms for the
    // same specs in a passing run of the SAME code and the SAME dependency
    // versions. 60000 covers the measured worst case with headroom, and a
    // sibling spec carrying an explicit 60000 budget already absorbed
    // 37293ms and passed.
    //
    // Per-test budgets already declared in these specs (20000 / 30000 /
    // 60000) are unaffected: they override this default, and they remain
    // the tighter bound.
    testTimeout: 60_000,
  },
});
