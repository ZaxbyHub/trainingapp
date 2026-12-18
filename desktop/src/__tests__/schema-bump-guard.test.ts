// schema-bump-guard.test.ts — the SCHEMA-BUMP-CONTRACT made mechanical
// (issue #100 item 3; acknowledgment of the same-commit ladder rule: item 4).
//
// Keep the shared bootstrap DDL pinned. Desktop live stores may extend it
// through matched Node and Python migrations. Embedded pack indexes apply
// only the bootstrap and preserve their existing artifact version.
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURRENT_SCHEMA_VERSION } from '../../main/backend/store/migrate.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(dir: string): string {
  let current = dir;
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(current, 'contracts', 'api.openapi.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error('repo root not found (marker contracts/api.openapi.yaml)');
}
const REPO_ROOT = findRepoRoot(path.join(THIS_DIR, '..', '..', '..'));

const SCHEMA_PATH = path.join(REPO_ROOT, 'contracts', 'store.schema.sql');
const MIGRATE_PY_PATH = path.join(REPO_ROOT, 'contracts', 'tests', 'store-interop', 'migrate.py');

/**
 * sha256 of the DDL body (from the first CREATE TABLE to EOF, CRLF-normalized)
 * per schema version. Keyed BY VERSION on purpose: editing the current
 * version's entry instead of bumping is a visible tamper with a frozen pin,
 * while the correct path (seed bump + both ladders + new entry) is exactly
 * what SCHEMA-BUMP-CONTRACT demands.
 */
const DDL_SHA_BY_VERSION: Record<number, string> = {
  3: '745dc3c54a3c661dc6a9573a26d5f72f6d4b1f5c6814672d14c68f3e85296497',
  // v4 (#278): doc_claims added after links; seed 3 -> 4 with both ladders
  // extended in the same commit (#100).
  4: 'c9561472d6951c067bff25a04373131721dd16e5499c5b38e671e2575b3d1427',
  // v5 (#281): chunks_fts comment documents the normalizeForSearch mirror;
  // seed 4 -> 5 with both ladders extended in the same commit (#100).
  5: '82537e78dd3256e59a394d1c625b6c7bfc009744bbdccd1873951cd423eaa46d',
  6: '13b0250567811fab942b8f2c50b6e4308b8ea20639b58dcc0a00b3216ad44f47',
};

function schemaText(): string {
  return fs.readFileSync(SCHEMA_PATH, 'utf8');
}

function ddlBodyHash(text: string): string {
  const body = text.slice(text.indexOf('CREATE TABLE'));
  return crypto.createHash('sha256').update(body.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function schemaSeed(text: string): number {
  const m = text.match(/\('schema_version',\s*'(\d+)'\)/);
  if (m === null) throw new Error('SCHEMA-BUMP-CONTRACT: meta.schema_version seed not found in contracts/store.schema.sql');
  return Number(m[1]);
}

function pythonConst(): number {
  const src = fs.readFileSync(MIGRATE_PY_PATH, 'utf8');
  const m = src.match(/^CURRENT_SCHEMA_VERSION = (\d+)$/m);
  if (m === null) throw new Error('SCHEMA-BUMP-CONTRACT: CURRENT_SCHEMA_VERSION not found in migrate.py');
  return Number(m[1]);
}

describe('SCHEMA-BUMP-CONTRACT (issue #100 item 3)', () => {
  it('preserves the shared bootstrap and agrees on the current live version', () => {
    expect(schemaSeed(schemaText())).toBe(6);
    expect(CURRENT_SCHEMA_VERSION).toBe(7);
    expect(pythonConst()).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('DDL body hash matches the pin frozen for the current seed', () => {
    const text = schemaText();
    const seed = schemaSeed(text);
    const pinned = DDL_SHA_BY_VERSION[seed];
    expect(pinned, `SCHEMA-BUMP-CONTRACT: no DDL hash pinned for schema version ${seed}`).toBeDefined();
    const actual = ddlBodyHash(text);
    expect(
      actual,
      `SCHEMA-BUMP-CONTRACT: DDL body changed under schema version ${seed} — bump the ` +
        'meta.schema_version seed, extend migrate.ts AND migrate.py in the same commit (#100), ' +
        `and pin the new version's DDL hash (actual=${actual})`,
    ).toBe(pinned);
  });

  it('both ladders include the current live migration', () => {
    // swarm-pr-review PRR-002: agreeing constants are not enough — a bump to
    // seed 4 in all three files with no `if version < 4` step would leave
    // existing v3 stores silently un-migrated. Pin the step's textual form in
    // both ladders for the current live version.
    const liveVersion = CURRENT_SCHEMA_VERSION;
    const migrateTs = fs.readFileSync(
      path.join(REPO_ROOT, 'desktop', 'main', 'backend', 'store', 'migrate.ts'),
      'utf8',
    );
    const migratePy = fs.readFileSync(MIGRATE_PY_PATH, 'utf8');
    expect(
      migrateTs,
      `SCHEMA-BUMP-CONTRACT: desktop/main/backend/store/migrate.ts has no ladder step for schema version ${liveVersion} — add the step in the same commit as the bump (#100)`,
    ).toContain(`if (version < ${liveVersion})`);
    expect(
      migratePy,
      `SCHEMA-BUMP-CONTRACT: contracts/tests/store-interop/migrate.py has no ladder step for schema version ${liveVersion} — add the step in the same commit as the bump (#100)`,
    ).toContain(`if version < ${liveVersion}:`);
  });

  it('both ladders pin the same v7 document-generation SQL', () => {
    const node = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'main', 'backend', 'store', 'migrate.ts'), 'utf8');
    const python = fs.readFileSync(MIGRATE_PY_PATH, 'utf8');
    function literalHash(source: string, opening: string, closing: string): string {
      const expression = source.split(opening);
      expect(expression).toHaveLength(2);
      const value = expression[1]?.split(closing)[0]?.replace(/\r\n/g, '\n').trim();
      expect(value).toBeTruthy();
      return crypto.createHash('sha256').update(value ?? '', 'utf8').digest('hex');
    }
    const uuid4 = 'bd542b69aedd794e04b418bf6a16e36adf86d0d4808b09b9f30eb9eb7caa2c96';
    const migration = '45b445c17f3126c97280922ad2bd3821d39ae5014bc7151f1c2d9f2a567453cd';
    expect(literalHash(node, 'const V7_UUID4_SQL = `', '`;')).toBe(uuid4);
    expect(literalHash(python, '_V7_UUID4_SQL = """', '"""')).toBe(uuid4);
    expect(literalHash(node, 'const V7_DOCUMENT_GENERATIONS_DDL = `', '`;')).toBe(migration);
    expect(literalHash(python, '_V7_DOCUMENT_GENERATIONS_DDL = """', '"""')).toBe(migration);
  });

  it('both bootstrap-only interop drivers stamp the shared seed version', () => {
    // PR #347 swarm-pr-review F2 (CAND-intent-architecture-1 et al.): the
    // interop stamps are hand-maintained literals compared only
    // writer-vs-reader — mutually matching but STALE stamps (both left at
    // store-schema-v4 under seed 5) left every check green (executed
    // probe). Both drivers apply only the shared bootstrap DDL, so their
    // stamps are tied to its seed rather than later live-only migrations.
    const seed = schemaSeed(schemaText());
    const expected = `store-schema-v${seed}`;
    const runInterop = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'tests', 'store-interop', 'run_interop.py'),
      'utf8',
    );
    const interopNode = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'tests', 'store-interop', 'interop_node.mjs'),
      'utf8',
    );
    expect(
      runInterop,
      `SCHEMA-BUMP-CONTRACT: run_interop.py's CONTRACT_STAMP does not name the current schema seed ${seed} — bump it to ${expected} in the same commit as the schema bump (#100, #325)`,
    ).toContain(`CONTRACT_STAMP = "${expected}"`);
    expect(
      interopNode,
      `SCHEMA-BUMP-CONTRACT: interop_node.mjs's CONTRACT_STAMP does not name the current schema seed ${seed} — bump it to ${expected} in the same commit as the schema bump (#100, #325)`,
    ).toContain(`CONTRACT_STAMP = '${expected}'`);
  });
});
