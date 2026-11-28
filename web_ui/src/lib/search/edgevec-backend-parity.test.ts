/**
 * Pins the edgevec backend contract the app actually ships.
 *
 * The published edgevec@0.6.0 tarball omits the whole `snippets/` directory its
 * own `edgevec.js` imports, so the Vite `edgevecSnippetPlugin` stub is what
 * makes the module graph resolvable in the build and under vitest. This spec
 * pins:
 *
 *  - the stub is what the built bundle ships, and it keeps the app-owned
 *    schema (DB 'edgevec-db', store 'data') that the Clear Cache
 *    (src/pages/SettingsPage.tsx) and the profile storage
 *    (src/lib/storage/profile.ts) address;
 *  - `read()` REJECTS on a miss, so a fresh boot takes the benign "no index
 *    yet" path instead of ERR_CORRUPTION;
 *  - the installed edgevec is 0.6.x. edgevec 0.9.0 is deliberately not
 *    shipped: its `EdgeVec.save()` persists bytes that its own
 *    `EdgeVec.load()` rejects with ERR_CORRUPTION ("corrupted data:
 *    Deserialization failed"). That breaks VectorIndex.save()'s baseline
 *    merge — document deletion then fails closed ("Could not fully remove ...
 *    from the search index") and the persisted corpus cannot be reloaded
 *    after a restart. Re-pinning 0.9 requires an upstream fix, so this
 *    assertion fails loudly instead of shipping a broken index.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const stubSource = readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
const edgevecDir = path.join(ROOT, 'node_modules/edgevec');
const edgevecEntry = readFileSync(path.join(edgevecDir, 'edgevec.js'), 'utf8');
const edgevecManifest = JSON.parse(
  readFileSync(path.join(edgevecDir, 'package.json'), 'utf8')
) as { version: string };

const assetsDir = path.join(ROOT, 'dist/assets');

describe('built edgevec backend contract', () => {
  // Fail closed: the required web-ui lane builds before testing, so a missing
  // or empty bundle set means the build did not run — never a pass.
  test('bundles contain the app stub and not the shipped EdgeVecDB schema', () => {
    expect(existsSync(assetsDir), 'web_ui must be built before this spec runs').toBe(true);
    const bundles = readdirSync(assetsDir)
      .filter((file) => file.endsWith('.js'))
      .map((file) => readFileSync(path.join(assetsDir, file), 'utf8'));
    expect(bundles.length, 'expected built JS bundles in dist/assets').toBeGreaterThan(0);
    expect(bundles.some((bundle) => bundle.includes('EdgeVec index not found'))).toBe(true);
    expect(bundles.every((bundle) => !bundle.includes('EdgeVecDB'))).toBe(true);
  });
});

describe('edgevec snippet stub contract', () => {
  test('the installed edgevec imports a snippet path the package does not ship', () => {
    const imported = /\.\/snippets\/(edgevec-[0-9a-f]+)\/src\/js\/storage\.js/.exec(edgevecEntry);
    expect(imported, 'edgevec.js must import a content-addressed snippet').not.toBeNull();
    const snippetPath = path.join(edgevecDir, 'snippets', imported![1], 'src', 'js', 'storage.js');
    expect(
      existsSync(snippetPath),
      'the stub is only needed while the published tarball omits snippets/'
    ).toBe(false);
  });

  test('the repo stub uses the app-owned schema, not a shipped schema', () => {
    expect(stubSource).toContain("indexedDB.open('edgevec-db', 1)");
    expect(stubSource).toContain("createObjectStore('data')");
    expect(stubSource).not.toContain("indexedDB.open('EdgeVecDB'");
  });

  test('the stub rejects on a missing index so boot treats it as "no index yet"', () => {
    expect(stubSource).toContain("reject(new Error('EdgeVec index not found: ' + dbName))");
  });
});

describe('shipped edgevec version', () => {
  test('edgevec stays on 0.6.x while 0.9.0 persistence is broken upstream', () => {
    expect(
      edgevecManifest.version,
      'edgevec 0.9.0 saves bytes its own loader rejects (ERR_CORRUPTION); ' +
        're-pin it only after an upstream release fixes the save/load cycle'
    ).toMatch(/^0\.6\./);
  });
});
