// store/pack-manager.ts — Node PackManager lifecycle (issue #70, C3).
//
// Ports the Python reference semantics (pack_manager.py, C2/#69) onto the
// shared SQLite store: install / supersede / rollback / remove / listInstalled
// with ADR-0004 content-hash identity — doc id = sha256(raw doc bytes),
// chunk id = sha256(`${docSha}:${chunkIndex}:${normalizedText}`). Identity is
// NEVER path-derived, so a pack installed here produces the same chunk ids as
// the Python implementation (cross-backend parity: contracts/tests/
// test_pack_parity.py + desktop/src/__tests__/c3-pack-parity.test.ts).
//
// Deliberate divergences from the B6 ingest pipeline (both sanctioned):
//   - chunking uses the pack manifest's fixed-words strategy (naive whitespace
//     word windows, pack_manager.py:152-169) — NOT TextChunker, which is the
//     semantic ad-hoc-ingestion chunker and would break cross-backend parity
//     for any multi-chunk doc;
//   - manifests are validated against the AUTHORITATIVE
//     contracts/pack.schema.json (Ajv 2020-12, loaded from disk — never
//     copied) plus the C2 semantic checks (doc-bytes re-hash, safe paths).
//
// Atomicity (plan D7): the embedder runs BEFORE any write; every mutation is
// one BEGIN IMMEDIATE..COMMIT with ROLLBACK preserving the original error
// (repo pattern). supersedes rows are carried as JSON arrays of "id@version"
// strings, exactly like the C2 registry rows.
//
// Link maintenance composes the D4 store-layer helpers (#80 named #70 as the
// caller): removeLinksForPack / pruneOrphanLinks / recomputeLinksForDocs run
// inside the same transactions that remove or add chunks.
//
// Claimant-aware lifetime (#278): every doc write stamps a doc_claims row for
// the acting claimant ('pack:<id>' here, 'user' in the ingest pipeline), and
// every doc deletion releases only that claimant — content shared with
// another pack or the user survives the lifecycle event. While
// meta.doc_claims_reconciled is 'pending' (an active pack's manifest was
// unreadable at migration), the destructive verbs refuse outright.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { type DesktopAuditEnvelope } from '../audit-outbox.js';
import { createRequire } from 'node:module';
import type { StoreHandle } from './sqlite-store.js';
import {
  recomputeLinksForDocs,
  removeLinksForPack,
  pruneOrphanLinks,
  slideIdFromDocPath,
  type LinksDb,
} from './links.js';
import type { EmbeddingSurface } from '../ingest/embedder.js';
import { normalizeForSearch } from '../ingest/normalize.js';
import { modelSpaceMatches } from '../packs/pack-model-id.js';
import { findRepoRoot, unpackAsarPath } from './sqlite-store.js';
import {
  modelIdMatches,
  resolvePacksSecurity,
  verifyPackSignature,
  type PacksSecurityOverrides,
  type ResolvedPacksSecurity,
} from '../packs/pack-extract.js';

// Ajv's 2020-12 compiler and the format pack are CJS without an exports map;
// they resolve through createRequire exactly like the native addons in
// sqlite-store.ts (same ESM/CJS seam, typed structurally below).
const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020') as new (opts?: {
  allErrors?: boolean;
  strict?: boolean;
}) => { compile(schema: object): (data: unknown) => boolean };
const addFormats = require('ajv-formats') as (ajv: unknown) => unknown;

// Issue #73 (C6): the prebuilt-index install path opens a pack's shipped
// index.sqlite read-only through the same native stack as the live store.
type ReadonlyIndexDb = {
  prepare(sql: string): { get(...params: unknown[]): unknown; all(...params: unknown[]): unknown[] };
  loadExtension(path: string): void;
  close(): void;
};
// Lazy (first prebuilt-index read, never import): importing this module must
// stay safe on machines without the staged native addon (issue #193 D2 gate
// wiring — server.ts imports this module for PackManagerError alone).
let nativeIndexAddons: {
  IndexDatabase: new (path: string, options?: { readonly?: boolean }) => ReadonlyIndexDb;
  indexSqliteVec: { getLoadablePath(): string };
} | null = null;
function loadNativeIndexAddons(): NonNullable<typeof nativeIndexAddons> {
  if (nativeIndexAddons === null) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- native addons resolved at runtime
    const IndexDatabase = require('better-sqlite3') as new (
      path: string,
      options?: { readonly?: boolean },
    ) => ReadonlyIndexDb;
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- see above
    const indexSqliteVec = require('sqlite-vec') as { getLoadablePath(): string };
    nativeIndexAddons = { IndexDatabase, indexSqliteVec };
  }
  return nativeIndexAddons;
}

/** One doc->slide link row as shipped inside a prebuilt pack index. */
interface PrebuiltLinkRow {
  chunk_id: string;
  slide_id: string;
  pack_id: string | null;
  score: number;
  rank: number;
  computed_at: string;
}

/** Rows imported wholesale from a pack's prebuilt index.sqlite (issue #73).
 * Zero embedder involvement: the vectors arrive as the JSON strings the
 * store already persists (packtool's index-writer writes the same shape). */
interface ImportedPrebuilt {
  chunks: ChunkPayload[];
  vectors: number[][];
  links: PrebuiltLinkRow[];
  /** The embedding model the shipped index was built with (meta). */
  modelId: string;
}

/** The authoritative pack manifest schema, relative to the repository root. */
export const PACK_SCHEMA_RELATIVE_PATH = 'contracts/pack.schema.json';

/**
 * The sqlite-vec runtime pin packs' shipped indexes must match (issue #75 C6;
 * mirrors requirements.txt and packtool's SQLITE_VEC_PIN). Carried by the
 * manifest's index block since C1 but first CONSUMED here.
 */
export const PACKS_SQLITE_VEC_PIN = '0.1.9';

/**
 * The pack ARTIFACT index format version installs are gated against: the
 * schema_version stamped inside a pack's embedded index.sqlite by packtool's
 * STORE_SCHEMA_VERSION (packtool/build/pack-json.ts). Deliberately NOT the
 * live store's schemaVersion — the store ladder moved to v4 for doc_claims
 * (#278) and to v5 for the normalized lexical mirror (#281) while the
 * SHIPPED-ARTIFACT format stayed at v3 (doc_claims is a
 * store-side table the desktop stamps at install time), and gating against
 * the store version would refuse every existing v3 artifact. Same domain in
 * the verify.ts / pack_extract.py / browser PACK_STORE_SCHEMA_VERSION
 * readers of the artifact version.
 */
const ARTIFACT_INDEX_SCHEMA_VERSION = 3;

/** Raised for refused or failed pack lifecycle operations (C2 parity name). */
export class PackManagerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackManagerError';
  }
}

/** One installed pack version row, as stored in the packs table (v3). */
export interface PackRecord {
  packId: string;
  version: string;
  active: boolean;
  installPath: string | null;
  supersedes: string[];
  docs: Record<string, { doc_sha256: string; doc_id: string }>;
  /**
   * C7 (issue #74): manifest display fields surfaced for GET /packs. Nullable
   * mirrors of the packs-table columns (NOT NULL in the v3 schema, so live
   * rows always carry them) to keep literal-construction sites honest about
   * the additive widening; the Python registry rows use the same Optional
   * pattern for pre-existing rows (pack_manager.py published_at precedent).
   */
  name: string | null;
  sourceClass: string | null;
  publishedAt: string | null;
}

export interface InstallResult {
  packId: string;
  version: string;
  sourcePath: string;
  installPath: string;
  docsInstalled: number;
  chunksAdded: number;
  replacedDocIds: string[];
  superseded: string[];
  warnings: string[];
}

interface PackManifestDoc {
  path: string;
  sha256: string;
  title: string;
  mime: string;
}

interface PackManifest {
  id: string;
  name: string;
  version: string;
  published_at: string;
  source_class: string;
  embedding: { model_id: string; dims: number; normalize: boolean };
  chunking: { strategy?: string; size?: number; overlap?: number };
  docs: PackManifestDoc[];
  supersedes?: string[];
  index?: { path: string; schema_version: number; sqlite_vec_version: string; sha256?: string };
  signature?: unknown;
}

interface PacksRow {
  id: string;
  version: string;
  name: string;
  published_at: string | null;
  source_class: string;
  active: number;
  install_path: string | null;
  supersedes: string | null;
}

interface ChunkPayload {
  chunkId: string;
  docId: string;
  chunkIndex: number;
  text: string;
  contentHash: string;
}

/** Structural subset of better-sqlite3's statement API this module uses. */
interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** chunk id -> rowids of its chunks_fts rows. */
type FtsRowids = Map<string, Array<number | bigint>>;

// --- identity helpers (byte-match twins of ingest/pipeline.ts and
// pack_manager.py:89-107; pinned by the cross-backend parity test) ---

/** ADR-0004 normalization: CRLF -> LF, trailing horizontal whitespace
 * stripped per line. Bare CR is intentionally NOT normalized. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '');
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Hash large prebuilt indexes with fixed memory before opening their SQLite bytes. */
function sha256FileSync(file: string): string {
  const handle = fs.openSync(file, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    let count: number;
    while ((count = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(handle);
  }
  return hash.digest('hex');
}

/** ADR-0004 chunk identity; the ':' separators are part of the formula. */
export function chunkIdFor(docSha256: string, chunkIndex: number, normalized: string): string {
  return sha256Hex(`${docSha256}:${chunkIndex}:${normalized}`);
}

// --- semver 2.0.0 precedence (pack_manager.py:110-129 port) ---

type PreId = [number, number, string];

/**
 * Mirrors _version_key: numeric triple, then pre-release (a pre-release sorts
 * BELOW its release; numeric identifiers compare numerically and sort below
 * alphanumeric ones). Compared with compareVersionKeys — JS arrays do not
 * compare lexicographically the way Python tuples do.
 */
export function versionKey(version: string): {
  major: number;
  minor: number;
  patch: number;
  pre: number;
  ids: PreId[];
} {
  let core = version;
  const plus = core.indexOf('+');
  if (plus >= 0) core = core.slice(0, plus);
  let pre = '';
  const dash = core.indexOf('-');
  if (dash >= 0) {
    pre = core.slice(dash + 1);
    core = core.slice(0, dash);
  }
  const segments = core.split('.');
  if (segments.length !== 3 || segments.some((s) => !/^\d+$/.test(s))) {
    throw new PackManagerError(`unsupported pack version (semver 2.0.0 expected): ${version}`);
  }
  const ids: PreId[] =
    pre === ''
      ? []
      : pre.split('.').map((part) =>
          /^\d+$/.test(part) ? [0, Number.parseInt(part, 10), ''] : [1, 0, part],
        );
  return {
    major: Number.parseInt(segments[0] ?? '0', 10),
    minor: Number.parseInt(segments[1] ?? '0', 10),
    patch: Number.parseInt(segments[2] ?? '0', 10),
    pre: pre === '' ? 1 : 0,
    ids,
  };
}

function compareIds(a: PreId, b: PreId): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return 0;
}

function compareIdArrays(a: PreId[], b: PreId[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const c = compareIds(a[i] as PreId, b[i] as PreId);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

/** -1 when a < b, 0 when equal, 1 when a > b (Python tuple semantics). */
export function compareVersionKeys(
  a: ReturnType<typeof versionKey>,
  b: ReturnType<typeof versionKey>,
): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre !== b.pre) return a.pre - b.pre;
  return compareIdArrays(a.ids, b.ids);
}

// --- manifest doc text extraction (pack_manager.py:132-149 port) ---

export function extractDocText(raw: Buffer, mime: string): string {
  if (mime === 'application/json') {
    let data: unknown;
    try {
      data = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new PackManagerError(
        `doc is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (typeof data !== 'object' || data === null || typeof (data as { text?: unknown }).text !== 'string') {
      throw new PackManagerError("JSON doc must be an object with a string 'text'");
    }
    return (data as { text: string }).text;
  }
  if (mime.startsWith('text/')) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new PackManagerError('text doc is not valid UTF-8');
    }
  }
  throw new PackManagerError(
    `unsupported doc mime ${JSON.stringify(mime)}; prebuilt-index packs are the C6 path`,
  );
}

// --- fixed-words chunking (pack_manager.py:152-169 port; NOT TextChunker) ---

/**
 * fixed-words windows over whitespace-separated words. The under-size case
 * returns the ORIGINAL text un-normalized (single chunk); windowed pieces are
 * normalized as they are built — the chunk builder then normalizes EVERY piece
 * uniformly, reproducing C2's two-layer structure byte-for-byte.
 */
export function splitWords(text: string, size: number, overlap: number): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 0);
  if (words.length <= size) return [text];
  if (overlap >= size) {
    throw new PackManagerError('chunking overlap must be smaller than size');
  }
  const pieces: string[] = [];
  const step = size - overlap;
  let start = 0;
  while (start < words.length) {
    const window = words.slice(start, start + size);
    pieces.push(normalizeText(window.join(' ')));
    if (start + size >= words.length) break;
    start += step;
  }
  return pieces;
}

// --- safe doc path guard (validate_pack.py:121-140 semantics) ---

/** Refuse absolute paths, backslashes, dot segments, NUL and control chars. */
export function assertSafeDocPath(value: string): void {
  if (value.length === 0) throw new PackManagerError('doc path is empty');
  if (value.includes('\\')) throw new PackManagerError(`doc path has a backslash: ${value}`);
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw new PackManagerError(`doc path is absolute: ${value}`);
  }
  for (const segment of value.split('/')) {
    if (segment === '..' || segment === '.') {
      throw new PackManagerError(`doc path has a dot segment: ${value}`);
    }
  }
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code === 0 || code < 32 || code === 127) {
      throw new PackManagerError(`doc path has a control character: ${JSON.stringify(value)}`);
    }
  }
}

export interface PackManagerOptions {
  store: StoreHandle;
  embedder: EmbeddingSurface;
  /** Managed pack copies live under <packsRoot>/<packId>/<version>/. */
  packsRoot: string;
  /** Repository root (where contracts/ lives); auto-discovered by default. */
  repoRoot?: string;
  /**
   * Issue #75 (C8): pack-installation security overrides — the embedding-
   * model gate target, extraction limits, and the opt-in signature policy.
   * Unset fields fall back to the TRAININGAPP_PACKS_* env seam and then the
   * pinned defaults (see packs/pack-extract.ts). The hosts pass the
   * fully-resolved config; tests declare the model their fixtures were built
   * with.
   */
  packsSecurity?: PacksSecurityOverrides;
  /** #373: commit-faithful governance sink, invoked inside the same tx. */
  auditSink?: { emit(envelope: DesktopAuditEnvelope): void };
}

export class PackManager {
  /**
   * The bound store handle. REBINDABLE: store-swap paths (clear cache /
   * recovery) close and reopen the connection, so the host calls
   * `rebindStore` with the fresh handle — mirrors the StoreDocumentSurface
   * get/set accessor contract (PRR-003).
   */
  private storeHandle: StoreHandle | null;
  private readonly embedder: EmbeddingSurface;
  readonly packsRoot: string;
  private readonly repoRoot: string;
  private readonly auditSink: PackManagerOptions['auditSink'];
  /**
   * Issue #75 (C8): the resolved pack-installation security config (public —
   * the packs surface passes the extraction limits from the SAME resolution,
   * so the zip-upload path and the install gates cannot drift).
   */
  readonly packsSecurity: ResolvedPacksSecurity;
  private validateManifestSchema: ((data: unknown) => boolean) | null = null;
  /**
   * C2 parity for `pack_manager.py:82 _registry_lock`: every public lifecycle
   * operation serializes behind this promise chain (PRR-005). Node's event
   * loop prevents true intra-call concurrency but NOT cross-surface
   * interleaving at await points (embed runs between the policy checks and
   * the write transaction); the queue restores C2's one-operation-at-a-time
   * contract.
   */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: PackManagerOptions) {
    this.storeHandle = opts.store;
    this.embedder = opts.embedder;
    this.packsRoot = opts.packsRoot;
    this.repoRoot = opts.repoRoot ?? findRepoRoot();
    this.auditSink = opts.auditSink;
    this.packsSecurity = resolvePacksSecurity(process.env, opts.packsSecurity);
  }

  /** Rebind after a store swap (host clear-cache / recovery paths). */
  rebindStore(handle: StoreHandle | null): void {
    this.storeHandle = handle;
  }

  private get store(): StoreHandle {
    if (this.storeHandle === null) {
      throw new PackManagerError(
        'store handle unavailable (swapped by a clear-cache/recovery operation); retry after the host reopens the store',
      );
    }
    return this.storeHandle;
  }

  /** Refuse to apply work prepared against a store that clear-cache/recovery replaced. */
  private assertStoreHandleUnchanged(startingStore: StoreHandle): void {
    if (this.storeHandle !== startingStore) {
      throw new PackManagerError(
        'store handle changed while a pack operation was preparing (clear-cache/recovery); retry after the host reopens the store',
      );
    }
  }

  /** Serialize every public lifecycle operation (C2 _registry_lock parity). */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  private get db(): LinksDb {
    return this.store.db as unknown as LinksDb;
  }

  private stmt(sql: string): Statement {
    return this.store.db.prepare(sql) as unknown as Statement;
  }

  // ------------------------------------------------------------- #
  // public lifecycle API (external contract mirrors pack_manager.py)
  // ------------------------------------------------------------- #

  install(packPath: string): Promise<InstallResult> {
    return this.enqueue(() => this.installLocked(packPath));
  }

  private async installLocked(packPath: string): Promise<InstallResult> {
    // #278: the destructive verbs refuse while claims reconciliation is
    // pending — install composes delete-before-reingest over docsMap-derived
    // maps, which an unreadable manifest cannot vouch for.
    this.assertClaimsReconciled();
    const startingStore = this.store;
    const source = path.resolve(packPath);
    const stat = fs.statSync(source, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isDirectory()) {
      // PackSource would validate a zip fine, but install/ingest below
      // require a folder on disk; refuse cleanly instead of crashing.
      throw new PackManagerError(
        `${source}: folder-form packs only; zip ingestion (and prebuilt indexes) land with C6 packtool / C8 hardening`,
      );
    }
    const sourceIdentity = fs.statSync(source, { bigint: true });
    const manifest = this.validatedManifest(source);
    const packId = manifest.id;
    const version = manifest.version;

    const rows = this.readPackRows();
    const ownActive = rows.filter((r) => r.id === packId && r.active === 1);
    if (ownActive.length > 0) {
      const activeVersion = ownActive[0]!.version;
      if (compareVersionKeys(versionKey(version), versionKey(activeVersion)) < 0) {
        throw new PackManagerError(
          `refusing downgrade of ${packId}: ${activeVersion} is installed and active; use rollback`,
        );
      }
      if (compareVersionKeys(versionKey(version), versionKey(activeVersion)) === 0) {
        throw new PackManagerError(
          `${packId}@${version} is already installed and active; remove it first`,
        );
      }
    }

    // Resolve supersedes targets; absent targets warn and are recorded on the
    // new row only.
    const targets: PacksRow[] = [];
    const warnings: string[] = [];
    for (const entry of manifest.supersedes ?? []) {
      const at = entry.indexOf('@');
      const targetId = at === -1 ? entry : entry.slice(0, at);
      const targetVersion = at === -1 ? '' : entry.slice(at + 1);
      const target = rows.find((r) => r.id === targetId && r.version === targetVersion);
      if (target === undefined) {
        warnings.push(
          `supersedes entry ${entry} names no installed pack version; recorded on the new row only`,
        );
      } else if (!targets.includes(target)) {
        targets.push(target);
      }
    }
    // Outgoing rows: the prior same-id active version (any transition
    // direction — implicit upgrade is the common case) + supersede targets.
    const outgoing: PacksRow[] = [...ownActive];
    for (const target of targets) {
      if (!outgoing.includes(target)) outgoing.push(target);
    }

    // Managed copy; the source path is never referenced again.
    const existingVersion = rows.find((row) => row.id === packId && row.version === version);
    const canonicalManaged = path.join(this.packsRoot, packId, version);
    const isAtOrBelow = (parent: string, candidate: string): boolean => {
      const relative = path.relative(parent, candidate);
      return (
        relative === '' ||
        (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
      );
    };
    const isSamePath = (left: string, right: string): boolean =>
      path.relative(left, right) === '' && path.relative(right, left) === '';
    const resolveCanonicalPath = (candidate: string): string => {
      const missingParts: string[] = [];
      let existingAncestor = path.resolve(candidate);
      while (!fs.existsSync(existingAncestor)) {
        const parent = path.dirname(existingAncestor);
        if (parent === existingAncestor) return existingAncestor;
        missingParts.unshift(path.basename(existingAncestor));
        existingAncestor = parent;
      }
      return path.resolve(fs.realpathSync(existingAncestor), ...missingParts);
    };
    const canonicalSource = fs.realpathSync(source);
    const canonicalManagedTarget = resolveCanonicalPath(canonicalManaged);
    const canonicalManagedStat = fs.lstatSync(canonicalManaged, { throwIfNoEntry: false });
    const canonicalManagedIsLink = canonicalManagedStat?.isSymbolicLink() === true;
    const canonicalManagedIsDirectory = canonicalManagedStat?.isDirectory() === true && !canonicalManagedIsLink;
    if (canonicalManagedIsLink && existingVersion === undefined) {
      throw new PackManagerError('managed staging path is not a real directory');
    }
    let managed = canonicalManaged;
    // Even an unregistered source already at the canonical managed path must
    // pass through the link-rejecting copy below. Reusing it in place would
    // skip that check and allow linked document paths to be read.
    if (
      existingVersion !== undefined ||
      canonicalManagedIsDirectory ||
      (!canonicalManagedIsLink && isSamePath(canonicalManagedTarget, canonicalSource))
    ) {
      do {
        managed = path.join(this.packsRoot, packId, `${version}.generation-${randomUUID()}`);
      } while (fs.existsSync(managed));
    }

    const canonicalManagedPath = resolveCanonicalPath(managed);
    const managedStat = fs.lstatSync(managed, { throwIfNoEntry: false });
    const managedIsLink = managedStat?.isSymbolicLink() === true;
    const sourceIsPhysicalAncestorOf = (candidate: string): boolean => {
      let current = path.resolve(candidate);
      while (true) {
        const currentStat = fs.statSync(current, { bigint: true, throwIfNoEntry: false });
        if (
          currentStat !== undefined &&
          currentStat.dev === sourceIdentity.dev &&
          currentStat.ino === sourceIdentity.ino
        ) {
          return true;
        }
        const parent = path.dirname(current);
        if (parent === current) return false;
        current = parent;
      }
    };
    if (
      isAtOrBelow(managed, source) ||
      isAtOrBelow(source, managed) ||
      (!managedIsLink &&
        (isAtOrBelow(canonicalManagedPath, canonicalSource) ||
          isAtOrBelow(canonicalSource, canonicalManagedPath) ||
          sourceIsPhysicalAncestorOf(managed) ||
          sourceIsPhysicalAncestorOf(canonicalManagedPath)))
    ) {
      throw new PackManagerError('refusing to stage a pack from a path that overlaps its managed destination');
    }

    let stagingCreated = false;
    let installCommitted = false;
    const isSafeManagedPath = (candidate: string): boolean => {
      const packsRoot = path.resolve(this.packsRoot);
      const resolved = path.resolve(candidate);
      const packDir = path.join(packsRoot, packId);
      const relativeToRoot = path.relative(packsRoot, resolved);
      const relativeToPack = path.relative(packDir, resolved);
      const rootStat = fs.lstatSync(packsRoot, { throwIfNoEntry: false });
      const packDirStat = fs.lstatSync(packDir, { throwIfNoEntry: false });
      const candidateStat = fs.lstatSync(resolved, { throwIfNoEntry: false });
      const canonicalRoot = fs.realpathSync(packsRoot);
      const canonicalPackDir = fs.realpathSync(packDir);
      const canonicalCandidate =
        candidateStat === undefined
          ? path.join(canonicalPackDir, path.basename(resolved))
          : fs.realpathSync(resolved);
      const isDirectChild = (parent: string, child: string): boolean => {
        const relative = path.relative(parent, child);
        return (
          relative !== '' &&
          relative !== '.' &&
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative) &&
          path.dirname(relative) === '.'
        );
      };
      return (
        relativeToRoot !== '' &&
        relativeToRoot !== '..' &&
        !relativeToRoot.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relativeToRoot) &&
        relativeToPack !== '' &&
        relativeToPack !== '.' &&
        path.dirname(relativeToPack) === '.' &&
        isDirectChild(canonicalRoot, canonicalPackDir) &&
        isDirectChild(canonicalPackDir, canonicalCandidate) &&
        rootStat?.isDirectory() === true &&
        !rootStat.isSymbolicLink() &&
        packDirStat?.isDirectory() === true &&
        !packDirStat.isSymbolicLink() &&
        (candidateStat === undefined || (candidateStat.isDirectory() && !candidateStat.isSymbolicLink()))
      );
    };
    try {
      try {
        fs.mkdirSync(path.dirname(managed), { recursive: true });
        if (!isSafeManagedPath(managed)) {
          throw new PackManagerError('managed staging path is not a real directory under the packs root');
        }
        this.copyPackTreeRejectingLinks(source, managed, undefined, () => {
          stagingCreated = true;
        });
      } catch (error) {
        throw new PackManagerError(
          `failed to stage managed copy of ${packId}@${version}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      // Build chunks + embed BEFORE any write: an embedder that cannot produce
      // one correctly-sized vector per chunk fails the install explicitly, so a
      // pack is never recorded as complete with borrowed or missing vectors.
      // Issue #73: a pack that SHIPS a prebuilt index (manifest.index pointing
      // at an index file that is actually present) imports its rows wholesale
      // instead — zero client-side re-embedding. A declared-but-absent index
      // falls back to the classic rebuild path (existing C3 fixtures set the
      // index block while carrying no index file and must keep installing).
      let imported: ImportedPrebuilt | null = null;
      let chunks: ChunkPayload[];
      let vectors: number[][];
      const declaredIndex = this.resolveContainedPrebuiltIndex(managed, manifest);
      if (declaredIndex !== null) {
        imported = this.readPrebuiltIndex(declaredIndex, manifest);
        chunks = imported.chunks;
        vectors = imported.vectors;
      } else {
        this.resolveEffectiveModelId(manifest.embedding.model_id, this.embedder.modelId);
        chunks = this.buildChunks(managed, manifest);
        vectors = await this.embedChecked(chunks);
      }

      // The embedder may yield while clear-cache/recovery swaps the live store.
      // Check before deriving rows or entering the synchronous mutation.
      this.assertStoreHandleUnchanged(startingStore);

      // Outgoing docs maps (derived from each row's retained managed manifest —
      // sha values are the install-validated ones).
      const outgoingDocs = outgoing.map((row) => ({ row, docs: this.docsMapForRow(row) }));

      const replacedDocIds: string[] = [];
      const retainedOutgoingDocIds = new Set<string>();
      const supersededNames: string[] = outgoing.map((r) => `${r.id}@${r.version}`);

      this.assertStoreHandleUnchanged(startingStore);
      this.inTransaction(() => {
        // Check provenance before replacing outgoing documents. If this pack is
        // the store's only owner, deleting its old chunks first would make an
        // incompatible model look like an empty-store adoption.
        this.assertIncomingModelMatchesPopulatedStoreLocked(
          imported?.modelId ?? this.resolveEffectiveModelId(manifest.embedding.model_id, this.embedder.modelId),
        );

        // delete-before-reingest: for each outgoing row, drop docs whose content
        // changed at the same manifest path, or which the new manifest no longer
        // carries. Content-identical docs keep their chunks (same ids as the
        // incoming inserts; the delete-then-insert below dedupes). #278: the
        // deletion releases only the OUTGOING pack's claim — a doc another pack
        // or the user still claims keeps its content and is NOT "replaced".
        const ftsRowids: FtsRowids = outgoingDocs.length > 0 ? this.liveFtsRowidsLocked() : new Map();
        for (const { row, docs } of outgoingDocs) {
          for (const [relPath, info] of Object.entries(docs)) {
            const incoming = manifest.docs.find((entry) => entry.path === relPath);
            if (incoming === undefined || incoming.sha256 !== info.doc_sha256) {
              const outcome = this.deleteDocumentLocked(info.doc_id, `pack:${row.id}`, ftsRowids);
              if (outcome === 'deleted') {
                replacedDocIds.push(info.doc_id);
              } else if (outcome === 'kept-for-claimant') {
                retainedOutgoingDocIds.add(info.doc_id);
              }
            }
          }
        }

        // Deactivate outgoing rows (files retained on disk).
        for (const row of outgoing) {
          this.stmt('UPDATE packs SET active = 0 WHERE id = ? AND version = ?').run(row.id, row.version);
        }
        // Retained docs may still be claimed by another pack or the user.
        // Transfer only links owned by the outgoing packs before pack-wide
        // cleanup; links already owned by a surviving pack stay untouched.
        const survivingSlideIds = this.survivingTrainingSlideIdsLocked(
          manifest.source_class === 'training' ? manifest.docs.map((doc) => doc.path) : [],
        );
        for (const docId of retainedOutgoingDocIds) {
          this.reconcileDocPackOwnerLocked(docId, outgoing.map((row) => row.id), survivingSlideIds);
        }
        for (const row of outgoing) {
          removeLinksForPack(this.db, row.id);
        }

        const storeDocIds = this.writeLiveOrImportedChunksLocked(manifest, chunks, vectors, imported);

        // Drop any residue row for this exact id@version (failed attempt), then
        // record the new row active. install_path stays the managed dir for
        // prebuilt rows too (NOT packtool's wholesale NULL): deactivate and
        // activate are managed-dir-based and must keep working.
        this.stmt('DELETE FROM packs WHERE id = ? AND version = ?').run(packId, version);
        this.stmt(
          'INSERT INTO packs (id, version, name, published_at, source_class, active, install_path, supersedes) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
        ).run(
          packId,
          version,
          manifest.name,
          manifest.published_at ?? null,
          manifest.source_class,
          managed,
          JSON.stringify(manifest.supersedes ?? []),
        );

        // D4 contract: link maintenance inside the same transaction — prune the
        // orphans the deletions left, recompute for the incoming docs. A
        // prebuilt index ships AUTHORITATIVE links; recomputing would clobber
        // them, so recompute runs only for the rebuild path (issue #73).
        // recompute keys on the resolved store doc ids (#278 PC2-5).
        pruneOrphanLinks(this.db);
        if (imported === null && storeDocIds.size > 0) {
          recomputeLinksForDocs(this.db, [...storeDocIds.values()]);
        }
        this.auditSink?.emit({
          eventId: randomUUID(),
          event: 'pack_install',
          subject: packId,
          occurredAt: Date.now(),
        });
      });

      installCommitted = true;

      if (existingVersion?.install_path != null) {
        try {
          const oldPath = path.resolve(existingVersion.install_path);
          const newPath = path.resolve(managed);
          const samePath = (left: string, right: string): boolean => path.relative(left, right) === '';
          const stillReferenced = this.readPackRows().some((row) =>
            row.install_path !== null && samePath(path.resolve(row.install_path), oldPath),
          );
          const packsRoot = path.resolve(this.packsRoot);
          const relativeToRoot = path.relative(packsRoot, oldPath);
          const relativeToPack = path.relative(path.join(packsRoot, packId), oldPath);
          const oldName = path.basename(oldPath);
          const generationPrefix = `${version}.generation-`;
          const generationSuffix = oldName.startsWith(generationPrefix)
            ? oldName.slice(generationPrefix.length)
            : '';
          const isGenerationName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            generationSuffix,
          );
          const rootStat = fs.lstatSync(packsRoot, { throwIfNoEntry: false });
          const packDir = path.join(packsRoot, packId);
          const packDirStat = fs.lstatSync(packDir, { throwIfNoEntry: false });
          const contained =
            relativeToRoot !== '' &&
            relativeToRoot !== '..' &&
            !relativeToRoot.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relativeToRoot);
          const knownManagedPath =
            relativeToPack !== '' &&
            relativeToPack !== '.' &&
            path.dirname(relativeToPack) === '.' &&
            (oldName === version || isGenerationName);

          if (
            !samePath(oldPath, newPath) &&
            !stillReferenced &&
            contained &&
            knownManagedPath &&
            isSafeManagedPath(oldPath) &&
            rootStat?.isDirectory() &&
            !rootStat.isSymbolicLink() &&
            packDirStat?.isDirectory() &&
            !packDirStat.isSymbolicLink()
          ) {
            fs.rmSync(oldPath, { recursive: true, force: true });
          }
        } catch (error) {
          console.warn(
            `[pack-manager] install ${packId}@${version}: failed to clean the retired managed generation: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      for (const warning of warnings) {
        console.warn(`[pack-manager] install ${packId}@${version}: ${warning}`);
      }
      return {
        packId,
        version,
        sourcePath: source,
        installPath: managed,
        docsInstalled: manifest.docs.length,
        chunksAdded: chunks.length,
        replacedDocIds,
        superseded: supersededNames,
        warnings,
      };
    } catch (error) {
      if (stagingCreated && !installCommitted) {
        try {
          if (isSafeManagedPath(managed)) {
            fs.rmSync(managed, { recursive: true, force: true });
          }
        } catch (cleanupError) {
          console.warn(
            `[pack-manager] install ${packId}@${version}: failed to remove rejected staging directory: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        }
      }
      throw error;
    }
  }

  supersede(packId: string, fromVersion: string, toVersion: string): Promise<void> {
    return this.enqueue(() => this.supersedeLocked(packId, fromVersion, toVersion));
  }

  private async supersedeLocked(packId: string, fromVersion: string, toVersion: string): Promise<void> {
    // #278: deactivation deletes claimant-scoped content from docsMap-derived
    // maps — refuse while reconciliation is pending.
    this.assertClaimsReconciled();
    const startingStore = this.store;
    const rows = this.readPackRows();
    const fromRow = rows.find((r) => r.id === packId && r.version === fromVersion);
    const toRow = rows.find((r) => r.id === packId && r.version === toVersion);
    if (fromRow === undefined || toRow === undefined) {
      throw new PackManagerError(
        `supersede requires both versions installed: ${packId}@${fromVersion}, ${packId}@${toVersion}`,
      );
    }
    // Prepare the activation payload BEFORE the transaction (embed is async;
    // the transaction itself stays synchronous, per the single-writer rule).
    const activation =
      toRow.active === 1 ? null : await this.prepareActivation(toRow);
    // prepareActivation may await the embedder; do not apply its old-store
    // decision to a replacement connection.
    this.assertStoreHandleUnchanged(startingStore);
    this.inTransaction(() => {
      if (activation !== null) {
        this.assertIncomingModelMatchesPopulatedStoreLocked(
          activation.imported?.modelId ??
            this.resolveEffectiveModelId(activation.manifest.embedding.model_id, this.embedder.modelId),
        );
      }
      // Deactivate the from-version first, then activate the to-version. C2's
      // registry model applies the same two transitions in the opposite order
      // against in-memory rows saved once; on SQLite the deactivate-first
      // order keeps shared-content chunk ids live (identical bytes across the
      // two versions share ids — activate-after-delete re-inserts them,
      // activate-before-delete would remove the just-inserted rows).
      if (fromRow.active === 1) this.deactivateLocked(fromRow);
      if (activation !== null) this.applyActivationLocked(activation);
      this.stmt('UPDATE packs SET active = 0 WHERE id = ? AND version = ?').run(packId, fromVersion);
      this.stmt('UPDATE packs SET active = 1 WHERE id = ? AND version = ?').run(packId, toVersion);
      this.reconcilePackOwnerLinksLocked([fromRow, toRow]);
    });
  }

  rollback(packId: string, toVersion: string): Promise<void> {
    return this.enqueue(() => this.rollbackLocked(packId, toVersion));
  }

  private async rollbackLocked(packId: string, toVersion: string): Promise<void> {
    // #278: same pending guard as supersede (deactivation + reactivation).
    this.assertClaimsReconciled();
    const startingStore = this.store;
    const rows = this.readPackRows();
    const toRow = rows.find((r) => r.id === packId && r.version === toVersion);
    if (toRow === undefined) {
      throw new PackManagerError(`${packId}@${toVersion} is not installed`);
    }
    if (toRow.active === 1) {
      throw new PackManagerError(`${packId}@${toVersion} is already the active version`);
    }
    const actives = rows.filter((r) => r.id === packId && r.active === 1);
    const activation = await this.prepareActivation(toRow);
    // prepareActivation may await the embedder; refuse before opening a
    // transaction against a replacement store.
    this.assertStoreHandleUnchanged(startingStore);
    this.inTransaction(() => {
      this.assertIncomingModelMatchesPopulatedStoreLocked(
        activation.imported?.modelId ??
          this.resolveEffectiveModelId(activation.manifest.embedding.model_id, this.embedder.modelId),
      );
      for (const row of actives) this.deactivateLocked(row);
      this.applyActivationLocked(activation);
      for (const row of actives) {
        this.stmt('UPDATE packs SET active = 0 WHERE id = ? AND version = ?').run(row.id, row.version);
      }
      this.stmt('UPDATE packs SET active = 1 WHERE id = ? AND version = ?').run(packId, toVersion);
      this.reconcilePackOwnerLinksLocked([...actives, toRow]);
    });
  }

  remove(packId: string, version?: string): Promise<number> {
    return this.enqueue(() => this.removeLocked(packId, version));
  }

  private async removeLocked(packId: string, version?: string): Promise<number> {
    // #278: removal releases claimant-scoped deletes from docsMap-derived
    // maps — refuse while reconciliation is pending.
    this.assertClaimsReconciled();
    const rows = this.readPackRows().filter(
      (r) => r.id === packId && (version === undefined || r.version === version),
    );
    if (rows.length === 0) {
      throw new PackManagerError(
        `nothing installed matches ${packId}${version === undefined ? '' : `@${version}`}`,
      );
    }
    // Derive the docs maps FIRST — they come from the managed manifests, and
    // the managed dirs are removed after the transaction below (C2's registry
    // kept the map in the row; this store derives it, so the read must precede
    // the delete). The transaction is idempotent on retry either way.
    const docMaps = rows.map((row) => ({ row, docs: this.docsMapForRow(row) }));
    const remainingActiveRows = this.readPackRows().filter(
      (row) => row.id === packId && row.active === 1 && !rows.some(
        (removed) => removed.id === row.id && removed.version === row.version,
      ),
    );
    const activeVersionRemains = remainingActiveRows.length > 0;
    const remainingActiveDocIds = new Set(
      remainingActiveRows.flatMap((row) => Object.values(this.docsMapForRow(row)).map((info) => info.doc_id)),
    );
    // Rows FIRST, files after (#278 Fix A2): a failed directory delete must
    // never leave the store holding rows whose managed manifests are gone
    // (that is exactly the unreadable-manifest state the pending guard
    // exists to refuse). The claimant-scoped deletes below release this
    // pack's claims; docs another claimant holds keep their content.
    this.inTransaction(() => {
      // Make rows being removed invisible to owner reconciliation before it
      // selects a surviving active claimant for shared documents.
      for (const { row } of docMaps) {
        this.stmt('UPDATE packs SET active = 0 WHERE id = ? AND version = ?').run(row.id, row.version);
      }
      const ftsRowids = this.liveFtsRowidsLocked();
      for (const { row, docs } of docMaps) {
        for (const info of Object.values(docs)) {
          if (!remainingActiveDocIds.has(info.doc_id)) {
            this.deleteDocumentLocked(info.doc_id, `pack:${row.id}`, ftsRowids);
          }
        }
      }
      // doc_claims can retain shared content after this pack is removed.
      // Transfer departing-pack links to the surviving document owner before
      // pack-wide cleanup, leaving other packs' links untouched.
      const affectedDocIds = new Set(
        docMaps.flatMap(({ docs }) => Object.values(docs).map((info) => info.doc_id)),
      );
      const survivingSlideIds = this.survivingTrainingSlideIdsLocked();
      for (const docId of affectedDocIds) {
        this.reconcileDocPackOwnerLocked(
          docId,
          docMaps.map(({ row }) => row.id),
          survivingSlideIds,
        );
      }
      for (const { row } of docMaps) {
        if (!activeVersionRemains) removeLinksForPack(this.db, row.id);
        this.stmt('DELETE FROM packs WHERE id = ? AND version = ?').run(row.id, row.version);
      }
      pruneOrphanLinks(this.db);
      this.auditSink?.emit({
        eventId: randomUUID(),
        event: 'pack_remove',
        subject: packId,
        occurredAt: Date.now(),
      });
    });
    // Best-effort managed-dir removal AFTER the rows are gone: collect every
    // failure and throw ONE error listing them. The registry rows are already
    // deleted, so cleanup must be performed manually at the reported path.
    const failedDirs: string[] = [];
    for (const { row } of docMaps) {
      if (row.install_path !== null) {
        try {
          fs.rmSync(row.install_path, { recursive: true, force: true });
        } catch (error) {
          failedDirs.push(
            `${row.install_path} (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      }
    }
    if (failedDirs.length > 0) {
      throw new PackManagerError(
        `removed ${rows.length} pack row(s) but failed to delete managed dir(s): ${failedDirs.join('; ')}; ` +
          'the registry rows are already removed; after closing any process holding these paths, remove the listed managed directories manually',
      );
    }
    return rows.length;
  }

  listInstalled(): Promise<PackRecord[]> {
    return this.enqueue(async () =>
      this.readPackRows().map((row) => {
      let supersedes: string[] = [];
      if (row.supersedes !== null) {
        try {
          const parsed: unknown = JSON.parse(row.supersedes);
          if (!Array.isArray(parsed)) throw new Error('not an array');
          supersedes = parsed.map(String);
        } catch {
          throw new PackManagerError(
            `pack registry row ${row.id}@${row.version} has malformed supersedes: ${row.supersedes}`,
          );
        }
      }
      return {
        packId: row.id,
        version: row.version,
        active: row.active === 1,
        installPath: row.install_path,
        supersedes,
        docs: this.docsMapForRow(row),
        name: row.name,
        sourceClass: row.source_class,
        publishedAt: row.published_at,
      };
      }),
    );
  }

  // ------------------------------------------------------------- #
  // validation
  // ------------------------------------------------------------- #

  private schemaValidator(): (data: unknown) => boolean {
    if (this.validateManifestSchema === null) {
      const schemaPath = path.join(this.repoRoot, PACK_SCHEMA_RELATIVE_PATH);
      let schemaJson: unknown;
      try {
        schemaJson = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
      } catch (error) {
        throw new PackManagerError(
          `pack manifest schema unreadable at ${schemaPath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      addFormats(ajv);
      this.validateManifestSchema = ajv.compile(schemaJson as object) as (data: unknown) => boolean;
    }
    return this.validateManifestSchema;
  }

  /** Activation paths (rollback/supersede) re-validate an ALREADY-INSTALLED
   * pack, so they run the pre-existing C1/C3 gates only. The C8 policy gates
   * (embedding model, sqlite-vec stamp, opt-in signature) evaluate CURRENT
   * config against a pack whose content was already validated at install
   * time — re-running them here would let a later config flip brick rollback
   * of a previously accepted pack (PRR-001), and the Python twin gates only
   * in install(). */
  private validatedManifest(
    packPath: string,
    options: { activation?: boolean } = {},
  ): PackManifest {
    const manifestPath = path.join(packPath, 'pack.json');
    let raw: Buffer;
    try {
      raw = fs.readFileSync(manifestPath);
    } catch {
      throw new PackManagerError(`${packPath}: pack.json is missing from the pack`);
    }
    let manifest: PackManifest;
    try {
      manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as PackManifest;
    } catch (error) {
      throw new PackManagerError(
        `${packPath}: pack.json is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const isValid = this.schemaValidator()(manifest);
    if (!isValid) {
      throw new PackManagerError(`pack failed validation: pack.json does not satisfy ${PACK_SCHEMA_RELATIVE_PATH}`);
    }

    // Semantic checks (validate_pack.py ports): safe paths, doc-bytes re-hash,
    // duplicate paths. The schema pins field shapes; these pin content.
    const seen = new Set<string>();
    for (const entry of manifest.docs) {
      assertSafeDocPath(entry.path);
      if (seen.has(entry.path)) {
        throw new PackManagerError(`${packPath}: duplicate docs[].path entries in manifest`);
      }
      seen.add(entry.path);
      let docBytes: Buffer;
      try {
        docBytes = fs.readFileSync(path.join(packPath, entry.path));
      } catch (error) {
        throw new PackManagerError(
          `doc unreadable: ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const actual = sha256Hex(docBytes);
      if (actual !== entry.sha256.toLowerCase()) {
        throw new PackManagerError(
          `doc sha256 mismatch for ${entry.path}: manifest ${entry.sha256}, actual ${actual}`,
        );
      }
    }

    // PRR-120-F6: a manifest-declared index path is pack-controlled — pin it
    // to the same path-safety rules as docs[] entries (the C1 JSON schema
    // alone does not constrain it).
    if (manifest.index !== undefined) {
      assertSafeDocPath(manifest.index.path);
    }

    // AC4: a pack that carries a prebuilt index block must match the ARTIFACT
    // index format version — a mismatch is an explicit refusal, never silent.
    // #278: the gate compares against ARTIFACT_INDEX_SCHEMA_VERSION, not the
    // live store's schemaVersion (store v5 / artifact v3 — see the constant).
    if (manifest.index !== undefined && manifest.index.schema_version !== ARTIFACT_INDEX_SCHEMA_VERSION) {
      throw new PackManagerError(
        `pack index schema_version ${manifest.index.schema_version} does not match the pack artifact index schema version ${ARTIFACT_INDEX_SCHEMA_VERSION}; refusing install`,
      );
    }

    // Issue #75 C6: the shipped-index sqlite-vec stamp must match the runtime
    // pin — under the SAME index-block qualifier as the schema gate (packs
    // without an index block take the rebuild path and are not stamp-gated).
    // The field was schema-required-when-present since C1 with zero
    // consumers; this is that consumer.
    if (!options.activation && manifest.index !== undefined && manifest.index.sqlite_vec_version !== PACKS_SQLITE_VEC_PIN) {
      throw new PackManagerError(
        `pack index sqlite_vec_version ${manifest.index.sqlite_vec_version} does not match the pinned ${PACKS_SQLITE_VEC_PIN}; refusing install (rebuild the pack with the current toolchain)`,
      );
    }

    // Issue #75 C5: embedding-model gate for EVERY manifest (the rebuild path
    // never compared the declared model; a wrong-model pack would silently
    // mis-align the index). The gate target is the resolved packs-security
    // config — never the attached embedder instance — so the pin default
    // ('bge-small-en-v1.5', ADR-0006) holds even in embedder-less harnesses.
    // Canonical comparison (basename + casefold): packtool stamps basenames,
    // full ids like 'BAAI/bge-small-en-v1.5' agree with them.
    if (!options.activation && !modelIdMatches(manifest.embedding.model_id, this.packsSecurity.embeddingModelId)) {
      throw new PackManagerError(
        `refusing to mix embedding spaces: ${manifest.id}@${manifest.version} was built with embedding model '${manifest.embedding.model_id}' but '${this.packsSecurity.embeddingModelId}' is configured; rebuild the pack via packtool build-docs --embedding-model`,
      );
    }

    // Issue #75 C7: opt-in detached-signature gate. When requireSignature is
    // enabled, a pack without a valid trusted ed25519 signature over the
    // canonical manifest bytes is refused; unsigned installs stay fine when
    // the policy is off (the default).
    if (this.packsSecurity.requireSignature) {
      const verification = verifyPackSignature(raw, manifest.signature, this.packsSecurity.trustedKeys);
      if (!verification.ok) {
        throw new PackManagerError(
          `${manifest.id}@${manifest.version} failed signature verification (${verification.detail ?? 'unknown reason'}); a trusted ed25519 pack signature is required`,
        );
      }
    }
    return manifest;
  }

  // ------------------------------------------------------------- #
  // chunking / embedding
  // ------------------------------------------------------------- #

  private buildChunks(installDir: string, manifest: PackManifest): ChunkPayload[] {
    const strategy = manifest.chunking.strategy ?? 'fixed-words';
    const size = manifest.chunking.size ?? 256;
    const overlap = manifest.chunking.overlap ?? 0;
    const chunks: ChunkPayload[] = [];
    for (const entry of manifest.docs) {
      let raw: Buffer;
      try {
        raw = fs.readFileSync(path.join(installDir, entry.path));
      } catch (error) {
        throw new PackManagerError(
          `doc unreadable: ${entry.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const docSha = sha256Hex(raw);
      const text = extractDocText(raw, entry.mime);
      let pieces: string[];
      if (strategy === 'fixed-words') {
        pieces = splitWords(text, size, overlap);
      } else if (text.split(/\s+/).filter((w) => w.length > 0).length <= size) {
        // Under-size docs are one chunk regardless of strategy.
        pieces = [normalizeText(text)];
      } else {
        throw new PackManagerError(
          `chunking strategy ${JSON.stringify(strategy)} over size is not built here; ship a prebuilt index (C6 packtool) for this pack`,
        );
      }
      for (let index = 0; index < pieces.length; index += 1) {
        const chunkText = normalizeText(pieces[index] ?? '');
        // docId carries the doc SHA (chunk-id derivation input); the write
        // path binds chunks.doc_id to the SELECTED store doc id (#278 PC2-5).
        chunks.push({
          chunkId: chunkIdFor(docSha, index, chunkText),
          docId: docSha,
          chunkIndex: index,
          text: chunkText,
          contentHash: sha256Hex(chunkText),
        });
      }
    }
    return chunks;
  }

  private async embedChecked(chunks: ChunkPayload[]): Promise<number[][]> {
    const vectors = await this.embedder.embed(chunks.map((c) => c.text));
    if (vectors.length !== chunks.length) {
      throw new PackManagerError(
        `embedder returned ${vectors.length} vectors for ${chunks.length} chunks; refusing partial install`,
      );
    }
    for (const vector of vectors) {
      if (vector.length !== this.store.dims) {
        throw new PackManagerError(
          `embedding width ${vector.length} does not match store dims ${this.store.dims}`,
        );
      }
    }
    return vectors;
  }

  // ------------------------------------------------------------- #
  // SQLite helpers (all *_Locked helpers run inside the caller's transaction)
  // ------------------------------------------------------------- #

  private readPackRows(): PacksRow[] {
    try {
      return this.stmt(
        'SELECT id, version, name, published_at, source_class, active, install_path, supersedes FROM packs ORDER BY id, version',
      ).all() as unknown as PacksRow[];
    } catch (error) {
      if (error instanceof PackManagerError) throw error;
      throw new PackManagerError(
        `pack registry read failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Doc map for an installed row, derived from its retained managed manifest
   * (the sha values are the install-validated ones; the managed dir is
   * app-owned). Prebuilt wholesale rows (install_path NULL) have none.
   * #278 (PC2-5): doc_id is the STORE row id resolved by content sha (id and
   * sha are equal in stores written by this code; a migrated v3 store can
   * carry id != sha rows, and claim/delete writes key on the store id). */
  private docsMapForRow(row: PacksRow): Record<string, { doc_sha256: string; doc_id: string }> {
    if (row.install_path === null) return {};
    const manifestPath = path.join(row.install_path, 'pack.json');
    let raw: Buffer;
    try {
      raw = fs.readFileSync(manifestPath);
    } catch {
      console.warn(
        `[pack-manager] ${row.id}@${row.version}: managed manifest unreadable at ${manifestPath}; treating as no docs`,
      );
      return {};
    }
    try {
      const manifest = JSON.parse(raw.toString('utf8')) as PackManifest;
      const docs: Record<string, { doc_sha256: string; doc_id: string }> = {};
      for (const entry of manifest.docs) {
        const stored = this.stmt('SELECT id FROM docs WHERE sha256 = ?').get(entry.sha256) as
          | { id: string }
          | undefined;
        docs[entry.path] = { doc_sha256: entry.sha256, doc_id: stored?.id ?? entry.sha256 };
      }
      return docs;
    } catch {
      console.warn(
        `[pack-manager] ${row.id}@${row.version}: managed manifest unparseable at ${manifestPath}; treating as no docs`,
      );
      return {};
    }
  }

  /**
   * #278 (PC3-4, fail closed): while meta.doc_claims_reconciled is 'pending'
   * at least one ACTIVE pack's manifest was unreadable at the last
   * reconciliation pass, so docsMapForRow-derived claim maps cannot vouch
   * for what a destructive verb would delete. Refuse, naming the unreadable
   * manifest(s) and the resolution (restore/read the manifest and restart so
   * migration re-attempts reconciliation).
   */
  private assertClaimsReconciled(): void {
    const row = this.stmt("SELECT value FROM meta WHERE key = 'doc_claims_reconciled'").get() as
      | { value: string }
      | undefined;
    if (row === undefined || row.value !== 'pending') return;
    const unreadable: string[] = [];
    for (const packRow of this.readPackRows()) {
      if (packRow.active !== 1 || packRow.install_path === null) continue;
      const manifestPath = path.join(packRow.install_path, 'pack.json');
      let readable = true;
      try {
        JSON.parse(fs.readFileSync(manifestPath).toString('utf8')) as PackManifest;
      } catch {
        readable = false;
      }
      if (!readable) unreadable.push(`${packRow.id}@${packRow.version}: ${manifestPath}`);
    }
    throw new PackManagerError(
      'pack claims reconciliation is pending: an active pack manifest was unreadable at migration ' +
        `(${unreadable.length > 0 ? unreadable.join('; ') : 'no unreadable active manifest found since the marker was set'}); ` +
        'restore the manifest and restart so migration reconciles claims, then retry remove/supersede/rollback/install',
    );
  }

  private resolveEffectiveModelId(manifestModelId: string, vectorModelId: string): string {
    if (!modelSpaceMatches(vectorModelId, manifestModelId)) {
      throw new PackManagerError(
        `embedding model '${vectorModelId}' does not match manifest model '${manifestModelId}'`,
      );
    }
    // Classic installs always rebuild vectors with this embedder. A qualified
    // manifest ID can alias its bare physical model, but it cannot establish
    // namespace provenance for vectors the embedder actually produced.
    return vectorModelId;
  }

  /** Check the live vector space before a lifecycle transition can delete the
   * outgoing version or write replacement vectors. An empty store may adopt
   * the incoming model; a populated unstamped or different-model store may not. */
  private assertIncomingModelMatchesPopulatedStoreLocked(incomingModel: string): void {
    const storedModel = this.stmt("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as
      | { value: string }
      | undefined;
    const storedChunkCount = this.stmt('SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
    if (storedChunkCount.n === 0) {
      // This gate runs at the start of the lifecycle transaction. A stale
      // qualified stamp can remain after the last pack is removed, so an
      // empty store must adopt the incoming model before any new vectors are
      // written (and before stampIncomingModelLocked preserves a bare alias).
      this.stmt("INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_model_id', ?)").run(incomingModel);
      return;
    }
    if (storedChunkCount.n > 0 && !(storedModel?.value ?? '').trim()) {
      throw new PackManagerError('populated library has no embedding model stamp; clear and rebuild the library before installing a pack');
    }
    // Once vectors are populated, a bare stamp cannot establish which qualified
    // namespace produced them. Require the complete persisted identity to match;
    // basename aliases remain valid only between an incoming manifest and its
    // own prebuilt index, before comparing that pack to the live store.
    if (
      storedChunkCount.n > 0 &&
      (storedModel?.value ?? '').trim().toLowerCase() !== incomingModel.trim().toLowerCase()
    ) {
      throw new PackManagerError(`embedding model '${incomingModel}' does not match the populated store model '${storedModel?.value ?? ''}'`);
    }
  }

  /** Preserve the store's existing spelling for a bare/qualified alias. A
   * bare stamp cannot prove a namespace, and a qualified stamp must not be
   * erased by an incoming bare alias. */
  private stampIncomingModelLocked(incomingModel: string): void {
    const stored = this.stmt("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as
      | { value: string }
      | undefined;
    if (
      stored?.value.trim() &&
      stored.value.includes('/') !== incomingModel.includes('/') &&
      modelSpaceMatches(stored.value, incomingModel)
    ) return;
    this.stmt("UPDATE meta SET value = ? WHERE key = 'embedding_model_id'").run(incomingModel);
  }

  /** Release `claimant`'s claim on a doc and delete its live content only
   * when NO other claimant remains (#278): chunks + embeddings + fts + links
   * + the docs row (chunk cascade mirrors ingest/pipeline.ts; the docs row is
   * re-created on reactivation). Outcomes: 'deleted' (content removed),
   * 'kept-for-claimant' (another claimant holds the doc — content untouched),
   * 'nothing-live' (the C2 delete_document contract: deactivation proceeds
   * and logs). The claim row is deleted FIRST so a kept doc immediately
   * reflects the reduced claimant set even though its content rows are
   * untouched. */
  private deleteDocumentLocked(
    docId: string,
    claimant: string,
    ftsRowids: FtsRowids,
  ): 'deleted' | 'kept-for-claimant' | 'nothing-live' {
    this.stmt('DELETE FROM doc_claims WHERE doc_id = ? AND claimant = ?').run(docId, claimant);
    const remaining = this.stmt('SELECT COUNT(*) AS n FROM doc_claims WHERE doc_id = ?').get(docId) as
      | { n: number }
      | undefined;
    if ((remaining?.n ?? 0) > 0) return 'kept-for-claimant';
    const chunkIds = (
      this.stmt('SELECT id FROM chunks WHERE doc_id = ?').all(docId) as Array<{ id: string }>
    ).map((r) => r.id);
    const docsRow = this.stmt('SELECT id FROM docs WHERE id = ?').get(docId) as
      | { id: string }
      | undefined;
    if (chunkIds.length === 0 && docsRow === undefined) return 'nothing-live';
    for (const chunkId of chunkIds) {
      this.stmt('DELETE FROM embeddings WHERE chunk_id = ?').run(chunkId);
      this.deleteFtsRowsLocked(ftsRowids, chunkId);
      this.stmt('DELETE FROM links WHERE chunk_id = ?').run(chunkId);
    }
    this.stmt('DELETE FROM chunks WHERE doc_id = ?').run(docId);
    this.stmt('DELETE FROM docs WHERE id = ?').run(docId);
    // Residue-safe: no claim may outlive its doc (the DDL is FK-free by
    // design; this delete is the ordering guarantee).
    this.stmt('DELETE FROM doc_claims WHERE doc_id = ?').run(docId);
    return 'deleted';
  }

  /** Collect live target IDs once per lifecycle transaction, using the same
   * slide-path parser as link generation and Learn result assembly. */
  private survivingTrainingSlideIdsLocked(additionalSlidePaths: readonly string[] = []): Set<string> {
    const slideIds = new Set<string>();
    const rows = this.stmt("SELECT path FROM docs WHERE source_class = 'training'").all() as Array<{
      path: string;
    }>;
    for (const { path: docPath } of rows) {
      const slideId = slideIdFromDocPath(docPath);
      if (slideId !== null) slideIds.add(slideId);
    }
    for (const docPath of additionalSlidePaths) {
      const slideId = slideIdFromDocPath(docPath);
      if (slideId !== null) slideIds.add(slideId);
    }
    return slideIds;
  }

  /** Keep scalar document ownership aligned with surviving active claims.
   * Inactive pack versions have no doc_claims row: deactivation releases the
   * old version's claim and activation adds the selected version's claims in
   * the same transaction. Only links attributed to departing packs are
   * transferred; links of a different surviving publisher remain theirs.
   * Link targets must also still resolve to a training slide after removal. */
  private reconcileDocPackOwnerLocked(
    docId: string,
    departingPackIds: readonly string[],
    survivingSlideIds: ReadonlySet<string>,
  ): void {
    const doc = this.stmt('SELECT pack_id FROM docs WHERE id = ?').get(docId) as
      | { pack_id: string | null }
      | undefined;
    if (doc === undefined) return;

    const activePackOwners = this.stmt(
      "SELECT p.id FROM packs p JOIN doc_claims c ON c.claimant = 'pack:' || p.id WHERE c.doc_id = ? AND p.active = 1 ORDER BY p.id",
    ).all(docId) as Array<{ id: string }>;
    const owner = activePackOwners.some((candidate) => candidate.id === doc.pack_id)
      ? doc.pack_id
      : (activePackOwners[0]?.id ?? null);

    this.stmt('UPDATE docs SET pack_id = ? WHERE id = ?').run(owner, docId);
    const departingIds = [...new Set(departingPackIds)].filter(
      (departingId) => !activePackOwners.some((candidate) => candidate.id === departingId),
    );
    if (departingIds.length === 0) return;

    // Snapshot each outgoing link before changing ownership. The preceding
    // active claimant check determines whether this pack still owns the doc;
    // an active version of the same pack may no longer claim this particular
    // doc after rollback.
    const eligibleLinksByPack = new Map<string, Array<{ chunk_id: string; slide_id: string }>>();
    for (const departingId of departingIds) {
      const candidates = this.stmt(
        `SELECT DISTINCT outgoing.chunk_id AS chunk_id, outgoing.slide_id AS slide_id
         FROM links AS outgoing
         JOIN chunks AS c ON c.id = outgoing.chunk_id
         WHERE outgoing.pack_id = ? AND c.doc_id = ?`,
      ).all(departingId, docId) as Array<{ chunk_id: string; slide_id: string }>;
      const eligible: Array<{ chunk_id: string; slide_id: string }> = [];
      for (const link of candidates) {
        if (survivingSlideIds.has(link.slide_id)) eligible.push(link);
      }
      eligibleLinksByPack.set(departingId, eligible);
    }

    // Update only links whose target survived. Batch row predicates below the
    // SQLite bind-variable limit so large retained documents stay bounded.
    const linkBatchSize = 400;
    for (const departingId of departingIds) {
      const eligible = eligibleLinksByPack.get(departingId) ?? [];
      for (let offset = 0; offset < eligible.length; offset += linkBatchSize) {
        const batch = eligible.slice(offset, offset + linkBatchSize);
        const pairPredicates = batch.map(() => '(chunk_id = ? AND slide_id = ?)').join(' OR ');
        this.stmt(
          `UPDATE links SET pack_id = ? WHERE pack_id = ? AND (${pairPredicates})`,
        ).run(
          owner,
          departingId,
          ...batch.flatMap(({ chunk_id, slide_id }) => [chunk_id, slide_id]),
        );
      }
    }
  }

  /** Reconcile retained documents after a version transition has settled its active rows. */
  private reconcilePackOwnerLinksLocked(rows: readonly PacksRow[]): void {
    if (rows.length === 0) return;
    const affectedDocIds = new Set(
      rows.flatMap((row) => Object.values(this.docsMapForRow(row)).map((info) => info.doc_id)),
    );
    if (affectedDocIds.size === 0) return;

    const survivingSlideIds = this.survivingTrainingSlideIdsLocked();
    const packIds = [...new Set(rows.map((row) => row.id))];
    for (const docId of affectedDocIds) {
      this.reconcileDocPackOwnerLocked(docId, packIds, survivingSlideIds);
    }
  }

  /**
   * Docs rows FIRST: chunks.doc_id references docs(id). Foreign keys are OFF
   * by default (SQLite's default; better-sqlite3 issues no pragma) — except
   * on a connection that has run the v2->v3 migration ladder, which leaves
   * them ON (store/migrate.ts). Inserting docs before their chunks is what
   * keeps those connections legal and every other connection orphan-free; do
   * not reorder it. #278: after each INSERT OR IGNORE the row's STORE id is
   * selected by content sha (PC2-5 — id equals the sha in stores written by
   * this code, but a migrated v3 store can carry id != sha rows, and claims
   * and chunk rows key on the store id), and the installing pack CLAIMS the
   * doc (a doc another pack or the user already claimed gains a second claim
   * row; content is shared, not replaced). Returns sha -> store doc id.
   */
  private insertDocsAndClaimLocked(manifest: PackManifest): Map<string, string> {
    const storeDocIdBySha = new Map<string, string>();
    for (const entry of manifest.docs) {
      this.stmt(
        'INSERT OR IGNORE INTO docs (id, source_class, path, sha256, title, published_at, pack_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(entry.sha256, manifest.source_class, entry.path, entry.sha256, entry.title, manifest.published_at ?? null, manifest.id);
      const stored = this.stmt('SELECT id FROM docs WHERE sha256 = ?').get(entry.sha256) as
        | { id: string }
        | undefined;
      const storeDocId = stored?.id ?? entry.sha256;
      this.stmt('INSERT OR IGNORE INTO doc_claims (doc_id, claimant) VALUES (?, ?)').run(
        storeDocId,
        `pack:${manifest.id}`,
      );
      storeDocIdBySha.set(entry.sha256, storeDocId);
    }
    return storeDocIdBySha;
  }

  /** Rowids of the live fts rows for each chunk id. chunks_fts.chunk_id is
   * UNINDEXED, so each DELETE by chunk_id scans the whole table and a pack
   * change becomes quadratic. Read the rowids once for each transaction step
   * and delete by rowid. fts5 permits duplicate chunk ids, thus the array. */
  private liveFtsRowidsLocked(): FtsRowids {
    const rowids: FtsRowids = new Map();
    const rows = this.stmt('SELECT rowid AS rowid, chunk_id FROM chunks_fts').all() as Array<{
      rowid: number | bigint;
      chunk_id: string;
    }>;
    for (const row of rows) {
      const known = rowids.get(row.chunk_id);
      if (known === undefined) rowids.set(row.chunk_id, [row.rowid]);
      else known.push(row.rowid);
    }
    return rowids;
  }

  private deleteFtsRowsLocked(ftsRowids: FtsRowids, chunkId: string): void {
    for (const rowid of ftsRowids.get(chunkId) ?? []) {
      this.stmt('DELETE FROM chunks_fts WHERE rowid = ?').run(rowid);
    }
    ftsRowids.delete(chunkId);
  }

  private replaceFtsRowLocked(ftsRowids: FtsRowids, chunkId: string, text: string): void {
    this.deleteFtsRowsLocked(ftsRowids, chunkId);
    const inserted = this.stmt('INSERT INTO chunks_fts (chunk_id, text) VALUES (?, ?)').run(
      chunkId,
      normalizeForSearch(text),
    );
    ftsRowids.set(chunkId, [inserted.lastInsertRowid]);
  }

  /** Write (or rewrite) a version's live chunk rows. Identity is content-hash,
   * so identical content elsewhere in the store is intentionally REPLACED by
   * the same rows (the single live copy C2's replace mode produces). fts5 has
   * no uniqueness on chunk_id, so leftovers are deleted before insert instead
   * of relying on any upsert. Chunk payloads carry the doc SHA (chunk ids are
   * sha-derived); chunks.doc_id binds to the SELECTED store doc id. */
  private writeLiveChunksLocked(manifest: PackManifest, chunks: ChunkPayload[], vectors: number[][]): Map<string, string> {
    const storeDocIdBySha = this.insertDocsAndClaimLocked(manifest);
    const ftsRowids = this.liveFtsRowidsLocked();
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const docId = storeDocIdBySha.get(chunk.docId) ?? chunk.docId;
      this.stmt('DELETE FROM embeddings WHERE chunk_id = ?').run(chunk.chunkId);
      this.stmt('DELETE FROM links WHERE chunk_id = ?').run(chunk.chunkId);
      this.stmt('DELETE FROM chunks WHERE id = ?').run(chunk.chunkId);
      this.stmt('INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?)').run(
        chunk.chunkId,
        docId,
        chunk.chunkIndex,
        chunk.text,
        chunk.contentHash,
      );
      this.stmt('INSERT INTO embeddings (chunk_id, embedding) VALUES (?, ?)').run(
        chunk.chunkId,
        JSON.stringify(vectors[i]),
      );
      this.replaceFtsRowLocked(ftsRowids, chunk.chunkId, chunk.text);
    }
    this.stampIncomingModelLocked(this.resolveEffectiveModelId(manifest.embedding.model_id, this.embedder.modelId));
    return storeDocIdBySha;
  }

  /** Issue #73: dispatch between the classic rebuild write and the wholesale
   * prebuilt-index import. Kept as one call site so the install and
   * activation transactions cannot drift apart. Returns sha -> store doc id
   * so callers (link recomputation) key on the store id. */
  private writeLiveOrImportedChunksLocked(
    manifest: PackManifest,
    chunks: ChunkPayload[],
    vectors: number[][],
    imported: ImportedPrebuilt | null,
  ): Map<string, string> {
    if (imported === null) {
      return this.writeLiveChunksLocked(manifest, chunks, vectors);
    }
    // Docs rows FIRST (chunks.doc_id references docs(id); foreign keys are
    // OFF by default except on a connection that ran the v2->v3 ladder —
    // store/migrate.ts — so this ordering is load-bearing in both worlds).
    // Claims + store-id selection as in the rebuild path (#278, PC2-5).
    const storeDocIdBySha = this.insertDocsAndClaimLocked(manifest);
    const ftsRowids = this.liveFtsRowidsLocked();
    for (let i = 0; i < imported.chunks.length; i += 1) {
      const chunk = imported.chunks[i]!;
      const docId = storeDocIdBySha.get(chunk.docId) ?? chunk.docId;
      this.stmt('DELETE FROM embeddings WHERE chunk_id = ?').run(chunk.chunkId);
      this.stmt('DELETE FROM links WHERE chunk_id = ?').run(chunk.chunkId);
      this.stmt('DELETE FROM chunks WHERE id = ?').run(chunk.chunkId);
      this.stmt('INSERT INTO chunks (id, doc_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?)').run(
        chunk.chunkId,
        docId,
        chunk.chunkIndex,
        chunk.text,
        chunk.contentHash,
      );
      this.stmt('INSERT INTO embeddings (chunk_id, embedding) VALUES (?, ?)').run(
        chunk.chunkId,
        JSON.stringify(imported.vectors[i]),
      );
      this.replaceFtsRowLocked(ftsRowids, chunk.chunkId, chunk.text);
    }
    // Only links validated as belonging to this imported pack are authoritative.
    for (const link of imported.links) {
      this.stmt(
        'INSERT OR REPLACE INTO links (chunk_id, slide_id, pack_id, score, rank, computed_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(link.chunk_id, link.slide_id, manifest.id, link.score, link.rank, link.computed_at);
    }
    // Stamp the model the SHIPPED index was built with (never this.embedder's):
    // meta must describe where the stored vectors came from.
    this.stampIncomingModelLocked(imported.modelId);
    return storeDocIdBySha;
  }

  /** Issue #73 / PRR-120-F6: resolve a pack's shipped index path with
   * containment. The manifest-declared path is pack-controlled: it is
   * assertSafeDocPath-checked, and the existing file is realpath-resolved so
   * a symlinked index.sqlite cannot be followed outside the managed dir.
   * Returns null when the pack declares no index or the file is absent (the
   * classic rebuild path). */
  private resolveContainedPrebuiltIndex(managedDir: string, manifest: PackManifest): string | null {
    if (manifest.index === undefined) return null;
    assertSafeDocPath(manifest.index.path);
    const declared = path.join(managedDir, ...manifest.index.path.split('/'));
    if (!fs.existsSync(declared)) return null;
    const real = fs.realpathSync(declared);
    const managedReal = fs.realpathSync(managedDir);
    const rel = path.relative(managedReal, real);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new PackManagerError(
        `${manifest.id}@${manifest.version}: prebuilt index resolves outside the managed pack directory (refusing): ${manifest.index.path}`,
      );
    }
    return real;
  }

  /** PRR-120-F6 (round 4): recursive copy that REFUSES symlinks and Windows
   * junctions instead of following them. fs.cpSync cannot be used here: on
   * Windows it dereferences directory junctions even with dereference:false
   * (dropping file junctions entirely), so a junctioned subdirectory would
   * pull outside files into the managed pack copy as regular files — invisible
   * to the realpath containment check downstream. Same stance as packtool's
   * copyTreeRejectingLinks (build/compose.ts). */
  private copyPackTreeRejectingLinks(
    src: string,
    dest: string,
    destinationIdentity?: { dev: bigint; ino: bigint },
    onStagingRootCreated?: () => void,
  ): void {
    const stat = fs.lstatSync(src, { bigint: true });
    if (stat.isSymbolicLink()) {
      throw new PackManagerError(`refusing symlink/junction in pack source: ${src}`);
    }
    if (
      destinationIdentity !== undefined &&
      stat.dev === destinationIdentity.dev &&
      stat.ino === destinationIdentity.ino
    ) {
      throw new PackManagerError('refusing to copy a pack tree into its own staging destination');
    }
    if (stat.isDirectory()) {
      if (destinationIdentity === undefined) {
        // The staging root must be new. Exclusive mkdir prevents a physical
        // alias to an existing source directory from being deleted on failure.
        fs.mkdirSync(dest);
        onStagingRootCreated?.();
        const destinationStat = fs.lstatSync(dest, { bigint: true });
        if (destinationStat.isSymbolicLink() || !destinationStat.isDirectory()) {
          throw new PackManagerError('refusing a linked staging destination');
        }
        destinationIdentity = { dev: destinationStat.dev, ino: destinationStat.ino };
        if (stat.dev === destinationIdentity.dev && stat.ino === destinationIdentity.ino) {
          throw new PackManagerError('refusing to copy a pack tree into its own staging destination');
        }
      } else {
        fs.mkdirSync(dest);
      }
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        this.copyPackTreeRejectingLinks(
          path.join(src, entry.name),
          path.join(dest, entry.name),
          destinationIdentity,
        );
      }
    } else if (stat.isFile()) {
      fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
    } else {
      throw new PackManagerError(`refusing non-regular pack source entry: ${src}`);
    }
  }

  /** Issue #73 (C6 consumption, ADR-0004): read a pack's shipped index.sqlite
   * wholesale. Guards refuse a mismatched embedding space BEFORE any write:
   * vec dims must equal the live store's, and a store already holding chunks
   * under a different model must never silently mix embedding spaces (an
   * empty store adopts the pack's model). */
  private readPrebuiltIndex(indexPath: string, manifest: PackManifest): ImportedPrebuilt {
    if (this.packsSecurity.requireSignature && manifest.index?.sha256 === undefined) {
      throw new PackManagerError('signed prebuilt index requires index.sha256 in the signed manifest');
    }
    if (manifest.index?.sha256 !== undefined && sha256FileSync(indexPath) !== manifest.index.sha256) {
      throw new PackManagerError('prebuilt index sha256 mismatch: index bytes differ from the manifest');
    }
    const { IndexDatabase, indexSqliteVec } = loadNativeIndexAddons();
    const db = new IndexDatabase(indexPath, { readonly: true });
    try {
      // Asar-safe native load (#133): same redirect as the live store — the
      // resolved vec0 path lives inside the virtual app.asar when packaged.
      db.loadExtension(unpackAsarPath(indexSqliteVec.getLoadablePath()));
      const meta = (key: string): string | undefined => {
        const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
          | { value: string }
          | undefined;
        return row?.value;
      };
      const dimsRaw = meta('embedding_dims');
      if (dimsRaw === undefined || Number(dimsRaw) !== this.store.dims) {
        throw new PackManagerError(
          `prebuilt index embedding_dims ${String(dimsRaw)} does not match store dims ${this.store.dims}; refusing install`,
        );
      }
      const indexModelId = meta('embedding_model_id') ?? '';
      if (indexModelId.trim().length === 0 || !modelSpaceMatches(indexModelId, manifest.embedding.model_id)) {
        throw new PackManagerError(`prebuilt index embedding model '${indexModelId}' does not match manifest model '${manifest.embedding.model_id}'`);
      }
      // A basename in either source may alias a qualified id in the other.
      // Retain the qualified spelling in ImportedPrebuilt so store gates and
      // provenance stamps do not discard the namespace that identifies vectors.
      const modelId = indexModelId.includes('/') ? indexModelId : manifest.embedding.model_id;
      const storeModelRow = this.stmt("SELECT value FROM meta WHERE key = 'embedding_model_id'").get() as
        | { value: string }
        | undefined;
      const storeModel = storeModelRow?.value ?? '';
      const storeChunkRow = this.stmt('SELECT COUNT(*) AS n FROM chunks').get() as { n: number };
      if (storeChunkRow.n > 0 && !storeModel.trim()) {
        throw new PackManagerError('populated library has no embedding model stamp; clear and rebuild the library before installing a pack');
      }
      if (storeChunkRow.n > 0 && !modelSpaceMatches(storeModel, modelId)) {
        throw new PackManagerError(
          `prebuilt index was built with embedding model '${modelId}' but the store already holds chunks for '${storeModel}'; refusing to mix embedding spaces`,
        );
      }
      const chunkRows = db
        .prepare('SELECT id, doc_id, chunk_index, text, content_hash FROM chunks ORDER BY doc_id, chunk_index')
        .all() as Array<{
        id: string;
        doc_id: string;
        chunk_index: number;
        text: string;
        content_hash: string;
      }>;
      const vectorRows = db
        .prepare('SELECT chunk_id, embedding FROM embeddings')
        .all() as Array<{ chunk_id: string; embedding: unknown }>;
      // vec0 returns stored vectors as float32 blobs (links.ts decodeVector
      // semantics), even though writers insert JSON strings — handle both.
      const decodeVector = (value: unknown): number[] => {
        if (value instanceof Uint8Array) {
          if (value.byteLength % 4 !== 0) {
            throw new PackManagerError('prebuilt index embedding blob is not a float32 vector');
          }
          const floats = new Float32Array(value.buffer, value.byteOffset, value.byteLength / 4);
          return Array.from(floats);
        }
        if (typeof value === 'string') {
          const parsed: unknown = JSON.parse(value);
          if (!Array.isArray(parsed)) {
            throw new PackManagerError('prebuilt index embedding JSON is not a vector');
          }
          return parsed.map((component) => Number(component));
        }
        throw new PackManagerError(`prebuilt index embedding has unsupported type ${typeof value}`);
      };
      const vectorsByChunk = new Map<string, number[]>();
      for (const row of vectorRows) {
        const vector = decodeVector(row.embedding);
        if (vector.length !== this.store.dims) {
          throw new PackManagerError(
            `prebuilt index embedding width ${vector.length} does not match store dims ${this.store.dims}`,
          );
        }
        vectorsByChunk.set(row.chunk_id, vector);
      }
      const chunks: ChunkPayload[] = [];
      const vectors: number[][] = [];
      for (const row of chunkRows) {
        const vector = vectorsByChunk.get(row.id);
        if (vector === undefined) {
          throw new PackManagerError(`prebuilt index has no embedding for chunk ${row.id}`);
        }
        chunks.push({
          chunkId: row.id,
          docId: row.doc_id,
          chunkIndex: row.chunk_index,
          text: row.text,
          contentHash: row.content_hash,
        });
        vectors.push(vector);
      }
      const links = db
        .prepare('SELECT chunk_id, slide_id, pack_id, score, rank, computed_at FROM links')
        .all() as PrebuiltLinkRow[];
      const importedChunkIds = new Set(chunkRows.map((row) => row.id));
      // PRR-120-F2: imported link rows must satisfy the same per-row bounds
      // verify.ts enforces — a tampered/malformed index must be refused, not
      // imported into the live store where learn.ts consumes score directly.
      for (const link of links) {
        if (!importedChunkIds.has(link.chunk_id) || link.pack_id !== manifest.id) {
          throw new PackManagerError(
            `prebuilt index link row (${link.chunk_id} -> ${link.slide_id}) is not owned by pack ${manifest.id}`,
          );
        }
        const score = Number(link.score);
        if (!Number.isFinite(score) || score < -1 || score > 1) {
          throw new PackManagerError(
            `prebuilt index link row (${link.chunk_id} -> ${link.slide_id}): score ${String(link.score)} is not a finite cosine in [-1, 1]`,
          );
        }
        const rank = Number(link.rank);
        if (!Number.isInteger(rank) || rank < 1) {
          throw new PackManagerError(
            `prebuilt index link row (${link.chunk_id} -> ${link.slide_id}): rank ${String(link.rank)} is not a positive integer`,
          );
        }
        if (typeof link.computed_at !== 'string' || Number.isNaN(Date.parse(link.computed_at))) {
          throw new PackManagerError(
            `prebuilt index link row (${link.chunk_id} -> ${link.slide_id}): computed_at is not a parseable timestamp`,
          );
        }
      }
      // PRR-120-F7: chunk identity is content-derived (ADR-0004) — re-derive
      // each chunk's id and content hash from its stored text instead of
      // trusting the shipped rows, and bind every chunk to a doc the manifest
      // actually carries. Without this, a crafted index could claim an
      // already-installed pack's chunk ids and silently overwrite its text.
      const manifestDocShas = new Set(manifest.docs.map((entry) => entry.sha256.toLowerCase()));
      for (const row of chunkRows) {
        if (!manifestDocShas.has(row.doc_id.toLowerCase())) {
          throw new PackManagerError(
            `prebuilt index chunk ${row.id} references doc ${row.doc_id}, which the manifest does not carry; refusing install`,
          );
        }
        const expectedId = chunkIdFor(row.doc_id, row.chunk_index, normalizeText(row.text));
        if (row.id !== expectedId) {
          throw new PackManagerError(
            `prebuilt index chunk ${row.id} identity does not match its content (want ${expectedId}); refusing install`,
          );
        }
        const expectedHash = sha256Hex(normalizeText(row.text));
        if (row.content_hash !== expectedHash) {
          throw new PackManagerError(
            `prebuilt index chunk ${row.id} content_hash does not match its text; refusing install`,
          );
        }
      }
      return { chunks, vectors, links, modelId };
    } finally {
      try {
        db.close();
      } catch {
        // A close failure must not mask the import result.
      }
    }
  }

  /** Deactivate inside a transaction: release this pack's claims and delete
   * the version's live chunks when no other claimant holds them; the packs
   * row and managed files stay (C2 _deactivate contract, #278 claimant-aware:
   * a doc another pack or the user still claims keeps its content). */
  private deactivateLocked(row: PacksRow): void {
    const ftsRowids = this.liveFtsRowidsLocked();
    for (const info of Object.values(this.docsMapForRow(row))) {
      const outcome = this.deleteDocumentLocked(info.doc_id, `pack:${row.id}`, ftsRowids);
      if (outcome === 'deleted') continue;
      // Deactivate proceeds: the content is either kept for another claimant
      // (#278) or nothing was live — the next reactivation of this version
      // re-ingests byte-identical rows (content-hash ids).
      console.warn(
        outcome === 'kept-for-claimant'
          ? `[pack-manager] ${row.id}@${row.version}: content kept for another claimant for doc ${info.doc_id}; row deactivated`
          : `[pack-manager] ${row.id}@${row.version}: no live chunks for doc ${info.doc_id}; row deactivated`,
      );
    }
  }

  /** Activation payload prepared OUTSIDE any transaction (async embed — or,
   * for a prebuilt-index row (issue #73), the wholesale import read). */
  private async prepareActivation(row: PacksRow): Promise<{
    row: PacksRow;
    manifest: PackManifest;
    chunks: ChunkPayload[];
    vectors: number[][];
    imported: ImportedPrebuilt | null;
  }> {
    if (row.install_path === null) {
      throw new PackManagerError(
        `${row.id}@${row.version} has no managed folder (prebuilt-index rows cannot be activated by the folder-form PackManager)`,
      );
    }
    const manifest = this.validatedManifest(row.install_path, { activation: true });
    const declaredIndex = this.resolveContainedPrebuiltIndex(row.install_path, manifest);
    if (declaredIndex !== null) {
      const imported = this.readPrebuiltIndex(declaredIndex, manifest);
      return { row, manifest, chunks: imported.chunks, vectors: imported.vectors, imported };
    }
    this.resolveEffectiveModelId(manifest.embedding.model_id, this.embedder.modelId);
    const chunks = this.buildChunks(row.install_path, manifest);
    const vectors = await this.embedChecked(chunks);
    return { row, manifest, chunks, vectors, imported: null };
  }

  /** Apply a prepared activation inside the caller's transaction. */
  private applyActivationLocked(activation: {
    row: PacksRow;
    manifest: PackManifest;
    chunks: ChunkPayload[];
    vectors: number[][];
    imported: ImportedPrebuilt | null;
  }): void {
    const storeDocIdBySha = this.writeLiveOrImportedChunksLocked(
      activation.manifest,
      activation.chunks,
      activation.vectors,
      activation.imported,
    );
    // Recompute only for the rebuild path: a shipped prebuilt index carries
    // authoritative links that the import already restored (issue #73). The
    // recompute keys on the resolved store doc ids (#278 PC2-5).
    if (activation.imported === null) {
      recomputeLinksForDocs(this.db, [...storeDocIdBySha.values()]);
    }
  }

  /** Run `work` inside one BEGIN IMMEDIATE..COMMIT; ROLLBACK preserves the
   * original error (repo pattern from pipeline.ts / migrate.ts). */
  private inTransaction(work: () => void): void {
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.store.db.exec('COMMIT');
    } catch (error) {
      try {
        this.store.db.exec('ROLLBACK');
      } catch {
        // The connection may be unusable after some failures; surface the cause.
      }
      if (error instanceof PackManagerError) throw error;
      throw new PackManagerError(
        `pack lifecycle operation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
