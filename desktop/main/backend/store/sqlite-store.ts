// sqlite-store.ts — Node-side store module for the shared per-profile SQLite
// store (issue #63 / workstream B5).
//
// Opens a better-sqlite3 connection, loads the pinned sqlite-vec extension,
// applies the AUTHORITATIVE schema (contracts/store.schema.sql — loaded from
// disk, never copied), verifies meta.schema_version, and runs the no-op
// migrate() ladder. Ingestion/retrieval wiring over this store arrives with
// B6 (#64)/B7 (#65); the NodeBackendHost start path opens (and stop path
// closes) the store so the contract is exercised from a real production
// entry point.
//
// Native note (docs/adr/0005): better-sqlite3 is a Node-ABI native addon and
// sqlite-vec a platform DLL — this module works under plain Node (dev-server,
// vitest, CI) and in unpacked-Electron layouts; packaged-asar loading is
// owned by #84. Electron-free: safe to import from the headless dev-server.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { migrate } from './migrate.js';
import { consumeAuditJournal, defaultAuditJournalPath, ensureAuditOutboxSchema, type AuditStoreLike } from '../audit-outbox.js';

/** The authoritative schema file, relative to the repository root. */
export const SCHEMA_RELATIVE_PATH = 'contracts/store.schema.sql';

/**
 * Embedding dimension used when a caller does not pin one. 384 matches the
 * current Python-side embedder (BAAI/bge-small-en-v1.5, vector_store.py);
 * the production value is decided by ADR-0001 (#55, still open) and is
 * recorded per-store in meta.embedding_dims — never hardcode a width into
 * the schema itself.
 */
export const DEFAULT_EMBEDDING_DIMS = 384;

/** The DDL token the schema uses for the parameterized embedding width. */
export const EMBEDDING_DIMS_TOKEN = '__EMBEDDING_DIMS__';

const require = createRequire(import.meta.url);

// Native addons resolve LAZILY on first openStore call, never at module
// import: a machine without staged native deps must still be able to
// IMPORT this module (and everything that transitively imports it), so
// gated suites can evaluate their skip/fail policy before any native
// require happens (issue #193 D2 — a top-level require made that gate
// unreachable: the suite died at import with MODULE_NOT_FOUND instead of
// skipping with the staging instruction).
let nativeAddons: {
  Database: new (path: string, options?: { readonly?: boolean; fileMustExist?: boolean }) => BetterSqlite3Db;
  sqliteVec: { load(db: BetterSqlite3Db): void; getLoadablePath(): string };
} | null = null;

function loadNativeAddons(): NonNullable<typeof nativeAddons> {
  if (nativeAddons === null) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- native addons resolved at runtime (see file header)
    const Database = require('better-sqlite3') as new (
      path: string,
      options?: { readonly?: boolean; fileMustExist?: boolean },
    ) => BetterSqlite3Db;
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- see above
    const sqliteVec = require('sqlite-vec') as {
      load(db: BetterSqlite3Db): void;
      getLoadablePath(): string;
    };
    nativeAddons = { Database, sqliteVec };
  }
  return nativeAddons;
}

/** Structural subset of a better-sqlite3 Database this module uses. */
interface BetterSqlite3Db {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
  /** issue #100 item 2: connection pragmas (journal_mode/busy_timeout). */
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  /** issue #100 item 5b: open-state probe used by the closeStore pin. */
  readonly open: boolean;
  readonly inTransaction: boolean;
  loadExtension(path: string): void;
  close(): void;
}

/**
 * Rewrite an in-asar native path to its app.asar.unpacked twin (issue #133).
 * `require.resolve` inside a packaged app yields paths inside the virtual
 * app.asar archive, but native loaders (better-sqlite3 loadExtension →
 * SQLite LoadLibrary) can only open real files; electron-builder keeps the
 * physical copy in app.asar.unpacked. Existence-checked so dev/plain-node
 * (and an asar build without the twin) is a no-op passthrough.
 */
export function unpackAsarPath(loadablePath: string): string {
  const marker = `${path.sep}app.asar${path.sep}`;
  const idx = loadablePath.lastIndexOf(marker);
  if (idx === -1) return loadablePath;
  const twin =
    loadablePath.slice(0, idx) + path.sep + 'app.asar.unpacked' + loadablePath.slice(idx + marker.length - 1);
  try {
    return fs.existsSync(twin) ? twin : loadablePath;
  } catch {
    return loadablePath;
  }
}

export interface StoreOptions {
  /** Absolute path of the store file (created on first open). */
  dbPath: string;
  /** Embedding width for the vec0 table; defaults to DEFAULT_EMBEDDING_DIMS. */
  dims?: number;
  /** Repository root (where contracts/ lives). Auto-discovered by default. */
  repoRoot?: string;
}

export interface StoreHandle {
  db: BetterSqlite3Db;
  /** Absolute path of the store file (backup/restore and recovery need it). */
  dbPath: string;
  dims: number;
  schemaVersion: number;
  close(): void;
}

/** Live current handle used by production sinks across clear/recovery rebinds. */
export class StoreUnavailableError extends Error {
  constructor() {
    super('The document store is unavailable. Retry when it is ready.');
    this.name = 'StoreUnavailableError';
  }
}

let currentStoreHandle: StoreHandle | null = null;
export function getCurrentStore(): StoreHandle | null { return currentStoreHandle; }
export function setCurrentStore(handle: StoreHandle | null): void { currentStoreHandle = handle; }

/** Read-only audit snapshot for restore, reusing the module's native loader. */
export function openReadOnlyAuditSnapshot(dbPath: string): (AuditStoreLike & { close(): void }) | null {
  let db: BetterSqlite3Db | null = null;
  try {
    const { Database } = loadNativeAddons();
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const hasOutbox = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_outbox'",
    ).get();
    if (hasOutbox === undefined) {
      db.close();
      return null;
    }
    const opened = db;
    return { db: opened, dbPath, close: () => opened.close() };
  } catch {
    db?.close();
    return null;
  }
}

/** Locate the repository root by walking up to the authoritative schema. */
export function findRepoRoot(startDir: string = path.dirname(fileURLToPath(import.meta.url))): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    if (fs.existsSync(path.join(dir, SCHEMA_RELATIVE_PATH))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate ${SCHEMA_RELATIVE_PATH} above ${startDir}`);
}

function assertValidDims(dims: number): void {
  if (!Number.isInteger(dims) || dims <= 0) {
    throw new Error(`embedding dims must be a positive integer, got ${String(dims)}`);
  }
}

/** Read the schema file and substitute the parameterized embedding width. */
export function loadSchemaSql(repoRoot: string, dims: number): string {
  assertValidDims(dims);
  const raw = fs.readFileSync(path.join(repoRoot, SCHEMA_RELATIVE_PATH), 'utf8');
  // issue #100 item 5c: the former `if (sql.includes(EMBEDDING_DIMS_TOKEN))
  // throw` guard here was unreachable by construction — the split/join above
  // removes every occurrence before the check could run. Deleted (frozen
  // check C5(c) pins its absence); the substitution itself is pinned directly
  // by the loadSchemaSql test.
  return raw.split(EMBEDDING_DIMS_TOKEN).join(String(dims));
}

/** Close a store handle returned by openStore (host stop path). */
export function closeStore(handle: StoreHandle): void {
  handle.close();
}

/**
 * Open (creating if needed) and initialize the store: load sqlite-vec, apply
 * the authoritative schema (idempotent — an existing store at the current
 * schema_version is left untouched), run the migrate() ladder, and return a
 * handle. Throws on any failure; callers that treat the store as optional
 * (NodeBackendHost start) wrap this in failure isolation.
 */
export function openStore(options: StoreOptions): StoreHandle {
  const dims = options.dims ?? DEFAULT_EMBEDDING_DIMS;
  assertValidDims(dims);
  // issue #100 item 6: the docstring contract "Absolute path" is now
  // enforced fail-loud BEFORE any mkdir/IO — a relative dbPath would
  // silently materialize cwd-relative directories (reproduced at R6).
  if (!path.isAbsolute(options.dbPath)) {
    throw new Error(
      `openStore requires an absolute dbPath (issue #100); got: ${options.dbPath}`,
    );
  }
  const repoRoot = options.repoRoot ?? findRepoRoot();
  const schemaSql = loadSchemaSql(repoRoot, dims);

  // issue #210 (PRR-043): the lazy native load runs BEFORE the mkdir, so an
  // addon LOAD failure (MODULE_NOT_FOUND / ABI mismatch) degrades to the
  // caller's failure isolation WITHOUT openStore having already created the
  // store's parent directory on disk.
  const { Database, sqliteVec } = loadNativeAddons();
  fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
  const db = new Database(options.dbPath);
  try {
    // issue #100 item 2: explicit connection pragmas, then READ BACK the
    // journal mode. SQLite's WAL conversion is best-effort: with a foreign
    // connection holding a non-WAL file open it is silently refused and the
    // pragma returns the unchanged mode — without the read-back the hardening
    // would vanish exactly in the shared-file case it exists for. Refusal now
    // fails loud (openStore throws; the host degrades via its failure
    // isolation). busy_timeout FIRST (swarm-pr-review PRR-008) so the
    // handler covers the conversion itself, matching the interop mirrors;
    // busy_timeout=5000 matches both drivers' previous implicit defaults,
    // made explicit.
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    const journalMode = String(db.pragma('journal_mode', { simple: true })).toLowerCase();
    if (journalMode !== 'wal') {
      throw new Error(
        `PRAGMA journal_mode could not be set to wal (got ${journalMode}); ` +
          'close other connections to the store file and retry',
      );
    }
    // Asar-safe native load (#133): the resolved vec0 path points inside the
    // virtual app.asar in packaged builds; unpackAsarPath redirects to the
    // real app.asar.unpacked twin (no-op in dev/plain node).
    db.loadExtension(unpackAsarPath(sqliteVec.getLoadablePath())); // must precede any vec0 DDL/DML
    // Probe table EXISTENCE (not a meta read): on a fresh file the meta table
    // does not exist yet, and a SELECT against it would throw.
    const existing = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .get() as { name: string } | undefined;
    if (existing === undefined) {
      // Transactional apply: SQLite auto-commits each DDL statement outside a
      // transaction, so a mid-script failure (e.g. vec0 rejecting the dims
      // width after the plain tables committed) would leave a poisoned file —
      // the meta probe below would then re-apply on every launch and fail
      // forever with "table docs already exists".
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(schemaSql);
        db.exec('COMMIT');
      } catch (applyErr) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Connection is closed in the outer catch anyway.
        }
        throw applyErr;
      }
    } else {
      // Re-open: fail loud when the requested width contradicts the physical
      // vec0 table width recorded at creation time.
      const storedDims = db
        .prepare("SELECT value FROM meta WHERE key = 'embedding_dims'")
        .get() as { value: unknown } | undefined;
      const stored = storedDims === undefined ? undefined : Number(storedDims.value);
      if (stored !== undefined && stored !== dims) {
        throw new Error(
          `store was created with embedding_dims=${String(storedDims?.value)} but opened with dims=${dims}; ` +
            'delete the store file or reopen with the original embedding width',
        );
      }
    }
    const schemaVersion = migrate(db);
    // #373: additive outbox tables and open-time journal watermark install.
    // This deliberately does not bump the authoritative schema_version.
    ensureAuditOutboxSchema(db);
    consumeAuditJournal({ db, dbPath: options.dbPath }, defaultAuditJournalPath(options.dbPath));
    let closed = false;
    const handle: StoreHandle = {
      db,
      dbPath: options.dbPath,
      dims,
      schemaVersion,
      close: () => {
        if (closed) return;
        closed = true;
        db.close();
        if (currentStoreHandle === handle) currentStoreHandle = null;
      },
    };
    setCurrentStore(handle);
    return handle;
  } catch (err) {
    db.close();
    throw err;
  }
}
