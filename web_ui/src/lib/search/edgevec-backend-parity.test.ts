/**
 * Pins the documented edgevec 0.9 backend divergence (ASK-D3).
 *
 * The repo intentionally keeps the Vite `edgevecSnippetPlugin` stub instead of
 * edgevec 0.9's shipped snippet so the app's Clear-Cache and profile code keep
 * one IndexedDB schema. This spec does not claim parity: it pins the exact
 * difference so an owner decision cannot be made on an undocumented assumption.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const stubSource = readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
const edgevecEntry = readFileSync(
  path.join(ROOT, 'node_modules/edgevec/edgevec.js'),
  'utf8'
);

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

describe('edgevec 0.9 backend divergence (ASK-D3)', () => {
  test('the shipped 0.9 entry imports its own content-addressed snippet', () => {
    expect(edgevecEntry).toMatch(
      /\.\/snippets\/edgevec-[0-9a-f]+\/src\/js\/storage\.js/
    );
    expect(edgevecEntry).not.toContain('edgevec-98e271a617b3aceb');
  });

  test('the repo stub uses the legacy app-owned schema, not the shipped schema', () => {
    expect(stubSource).toContain("indexedDB.open('edgevec-db', 1)");
    expect(stubSource).toContain("createObjectStore('data')");
    expect(stubSource).not.toContain("indexedDB.open('EdgeVecDB'");
  });

  test('the stub rejects on a missing index so boot treats it as "no index yet"', () => {
    expect(stubSource).toContain("reject(new Error('EdgeVec index not found: ' + dbName))");
  });
});
